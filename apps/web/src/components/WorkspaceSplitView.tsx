import { useGT } from "gt-react";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";

import { useComposerDraftStore } from "../composerDraftStore";
import { ComposerHandleContext, useComposerHandleContext } from "../composerHandleContext";
import { isElectron } from "../env";
import { observeResize } from "../lib/observeResize";
import { consumePendingTransferFocusRestore } from "../lib/paneTransfer";
import { cn, isMacPlatform } from "../lib/utils";
import {
  clearSplitDragVisual,
  getEmptySplitDragVisualSnapshot,
  getSplitDragVisualSnapshot,
  readSplitHostGeometry,
  registerSplitHostElement,
  setSplitDragVisual,
  subscribeSplitDragVisual,
  updateTearOffHalo,
  type SplitDropOverlayLabelKind,
} from "../lib/workspaceSplitDrag";
import { readThreadShell } from "../state/entities";
import type { ThreadRouteTarget } from "../threadRoutes";
import {
  clampRowSplit,
  computeColResizeWeights,
  computeMaxColumns,
  DEFAULT_ROW_SPLIT,
  formatColumnTracks,
  getColumnCount,
  getGridPanes,
  getSplitTargetKey,
  hasSecondRow,
  hitTestPaneDrop,
  isPointOutsideWindow,
  MAX_COLUMNS,
  type PaneDropHit,
  type SplitOpenPlacement,
  type WorkspaceGridPane,
  type WorkspaceSplitTarget,
} from "../workspaceSplitLayout";
import {
  isPopoutWindowLocation,
  useWorkspaceSplitStore,
  type SplitDropPayload,
} from "../workspaceSplitStore";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import type { ChatSplitPaneContext, SplitPaneDragStartEvent } from "./chat/splitPaneTypes";
import { ThreadRouteView } from "./ThreadRouteView";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

interface WorkspaceSplitViewProps {
  readonly primaryTarget: ThreadRouteTarget;
  readonly background: boolean;
  readonly onSplitPane: (
    paneIndex: number,
    placement: Extract<SplitOpenPlacement, "right" | "below">,
  ) => void;
  readonly onPopOutPane: (
    paneIndex: number,
    target: WorkspaceSplitTarget,
    position?: { readonly x: number; readonly y: number },
  ) => void;
  readonly onDockToMainWindow?:
    | ((paneIndex: number, target: WorkspaceSplitTarget) => void)
    | undefined;
  readonly onClosePane: (paneIndex: number) => void;
  readonly onNavigatePaneTarget: (paneIndex: number, target: WorkspaceSplitTarget) => void;
  readonly onApplyDrop: (payload: SplitDropPayload) => void;
}

const RESIZE_DRAG_THRESHOLD_PX = 3;
const PANE_DRAG_THRESHOLD_PX = 4;
const RESIZE_KEYBOARD_PX = 36;
const ROW_RESIZE_KEYBOARD_STEP = 0.05;

const NON_DRAGGABLE_SELECTOR =
  "button, a, input, textarea, select, [contenteditable='true'], [role='button'], [role='menuitem'], [role='tab'], [role='separator'], [data-split-sash], [data-n1-pane-grip]";

function setDocumentSplitResizing(active: boolean) {
  if (typeof document === "undefined") return;
  if (active) {
    document.documentElement.dataset.splitResizing = "true";
  } else {
    delete document.documentElement.dataset.splitResizing;
  }
}

function readTargetTitle(target: WorkspaceSplitTarget, fallback: string): string {
  if (target.kind === "server") {
    const title = readThreadShell(target.threadRef)?.title.trim();
    return title && title.length > 0 ? title : fallback;
  }
  const composer = useComposerDraftStore.getState().getComposerDraft(target.draftId);
  const firstLine = composer?.prompt.trim().split("\n", 1)[0]?.trim();
  return firstLine && firstLine.length > 0 ? firstLine : fallback;
}

interface ActiveResizeDrag {
  readonly kind: "col" | "row" | "corner";
  readonly colIndex: number;
  readonly startX: number;
  readonly startY: number;
  readonly hostWidth: number;
  readonly hostHeight: number;
  readonly startColWeights: ReadonlyArray<number>;
  readonly startRowSplit: number;
  latestColWeights: ReadonlyArray<number>;
  latestRowSplit: number;
  movedPastThreshold: boolean;
}

const SplitGridPaneCell = memo(function SplitGridPaneCell({
  pane,
  isSplitMode,
  isFocused,
  isDragging,
  isPopoutWindow,
  isTransferring,
  hasOriginWindow,
  canSplitRight,
  canSplitBelow,
  background,
  onFocusPane,
  onClosePane,
  onPopOutPane,
  onDockToMainWindow,
  onSplitPane,
  onNavigateTarget,
  onStartPaneDrag,
}: {
  readonly pane: WorkspaceGridPane;
  readonly isSplitMode: boolean;
  readonly isFocused: boolean;
  readonly isDragging: boolean;
  readonly isPopoutWindow: boolean;
  readonly isTransferring: boolean;
  readonly hasOriginWindow: boolean;
  readonly canSplitRight: boolean;
  readonly canSplitBelow: boolean;
  readonly background: boolean;
  readonly onFocusPane: (paneIndex: number) => void;
  readonly onClosePane: (paneIndex: number) => void;
  readonly onPopOutPane: (paneIndex: number, target: WorkspaceSplitTarget) => void;
  readonly onDockToMainWindow?:
    | ((paneIndex: number, target: WorkspaceSplitTarget) => void)
    | undefined;
  readonly onSplitPane: (
    paneIndex: number,
    placement: Extract<SplitOpenPlacement, "right" | "below">,
  ) => void;
  readonly onNavigateTarget: (paneIndex: number, target: WorkspaceSplitTarget) => void;
  readonly onStartPaneDrag: (
    pane: WorkspaceGridPane,
    event: SplitPaneDragStartEvent,
  ) => void;
}) {
  const gt = useGT();
  const outerComposerRef = useComposerHandleContext();
  const localComposerRef = useRef<ChatComposerHandle | null>(null);
  const composerRef = isFocused && outerComposerRef ? outerComposerRef : localComposerRef;
  const cellRef = useRef<HTMLDivElement | null>(null);
  const [paneWidth, setPaneWidth] = useState<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks rendered pane width via ResizeObserver for narrow-pane overlay drawer and unified diff fallback
  useEffect(() => {
    const node = cellRef.current;
    if (!node) return;
    const measure = () => {
      const next = Math.round(node.getBoundingClientRect().width);
      if (next > 0) {
        setPaneWidth((prev) => (prev === next ? prev : next));
      }
    };
    measure();
    return observeResize(node, measure);
  }, []);

  const handlePanePointerDownCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (isSplitMode && !isFocused) {
      onFocusPane(pane.paneIndex);
    }
    if (!isSplitMode || event.button !== 0 || !event.isPrimary) return;
    const isMac = isMacPlatform(navigator.platform);
    const modHeld = isMac
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey;
    if (!modHeld || event.altKey || event.shiftKey) return;
    if (
      event.target instanceof HTMLElement &&
      event.target.closest(NON_DRAGGABLE_SELECTOR) !== null
    ) {
      return;
    }
    event.preventDefault();
    onStartPaneDrag(pane, {
      clientX: event.clientX,
      clientY: event.clientY,
      pointerId: event.pointerId,
    });
  };

  const handleGripPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    event.stopPropagation();
    if (!isFocused) onFocusPane(pane.paneIndex);
    onStartPaneDrag(pane, {
      clientX: event.clientX,
      clientY: event.clientY,
      pointerId: event.pointerId,
    });
  };

  // Restore composer focus & cursor offset once after a cross-window pane transfer if the source
  // pane had focus inside its composer (never steal focus when user was reading scroll history).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores one-shot composer focus/cursor state after cross-window panel transfer
  useEffect(() => {
    const pendingFocus = consumePendingTransferFocusRestore(pane.target);
    if (!pendingFocus?.composerFocused) return;
    const rafId = requestAnimationFrame(() => {
      if (pendingFocus.cursorOffset !== undefined) {
        composerRef.current?.focusAt(pendingFocus.cursorOffset);
      } else {
        composerRef.current?.focusAtEnd();
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [composerRef, pane.target]);

  const splitContext: ChatSplitPaneContext = {
    paneId: pane.id,
    paneIndex: pane.paneIndex,
    col: pane.col,
    row: pane.row,
    totalCols: pane.totalCols,
    isPrimary: pane.isPrimary,
    isLastCol: pane.isLastCol,
    isTopRow: pane.isTopRow,
    isFocused,
    isSplitMode,
    isPopoutWindow,
    isTransferring,
    hasOriginWindow,
    canSplitRight,
    canSplitBelow,
    paneWidth,
    onFocusPane: () => onFocusPane(pane.paneIndex),
    onClosePane: () => onClosePane(pane.paneIndex),
    onPopOutPane: () => onPopOutPane(pane.paneIndex, pane.target),
    ...(onDockToMainWindow
      ? { onDockToMainWindow: () => onDockToMainWindow(pane.paneIndex, pane.target) }
      : {}),
    onStartPaneDrag: (event) => onStartPaneDrag(pane, event),
    onSplitPane: (placement) => onSplitPane(pane.paneIndex, placement),
    onNavigateTarget: (target) => onNavigateTarget(pane.paneIndex, target),
  };

  const cellStyle: CSSProperties = {
    gridColumn: pane.col + 1,
    gridRow: pane.colHasTwoRows ? pane.row + 1 : "1 / -1",
  };

  return (
    <div
      ref={cellRef}
      data-n1-pane={pane.id}
      data-pane-index={pane.paneIndex}
      data-col={pane.col}
      data-row={pane.row}
      data-col-last={pane.isLastCol ? "true" : undefined}
      data-focused={isFocused ? "true" : undefined}
      data-dragging={isDragging ? "true" : undefined}
      data-transferring={isTransferring ? "true" : undefined}
      data-split-pane={pane.id}
      data-split-pane-active={isFocused ? "true" : "false"}
      inert={isTransferring || undefined}
      tabIndex={isSplitMode ? -1 : undefined}
      style={cellStyle}
      className={cn(
        "n1-pane relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background outline-none",
        !pane.isPrimary && "n1-pane-extra",
        isTransferring && "pointer-events-none opacity-75",
      )}
      onPointerDownCapture={handlePanePointerDownCapture}
      onFocusCapture={() => {
        if (isSplitMode && !isFocused) {
          onFocusPane(pane.paneIndex);
        }
      }}
    >
      {isSplitMode ? (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              tabIndex={-1}
              data-n1-pane-grip=""
              data-row={pane.row}
              aria-label={gt`Move`}
              className="n1-pane-grip"
              onPointerDown={handleGripPointerDown}
            >
              <span aria-hidden="true" className="n1-pane-grip-pill" />
            </button>
          }
          label={gt`Move`}
          side="bottom"
        />
      ) : null}
      <ComposerHandleContext value={composerRef}>
        <ThreadRouteView
          target={pane.target}
          background={background}
          insideSplitHost
          splitPane={splitContext}
        />
      </ComposerHandleContext>
    </div>
  );
});

function DropOverlayLabel({ kind }: { readonly kind: SplitDropOverlayLabelKind }) {
  const gt = useGT();
  switch (kind) {
    case "split_view":
      return <>{gt`Split view`}</>;
    case "open_here":
      return <>{gt`Open here`}</>;
    case "move_here":
      return <>{gt`Move here`}</>;
    case "swap":
      return <>{gt`Swap`}</>;
  }
}

export const WorkspaceSplitView = memo(function WorkspaceSplitView(props: WorkspaceSplitViewProps) {
  const gt = useGT();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const primaryTargetRef = useRef<WorkspaceSplitTarget>(props.primaryTarget);
  const [isPopoutWindow] = useState(() => isPopoutWindowLocation());

  const extraPanes = useWorkspaceSplitStore((store) => store.extraPanes);
  const colWeights = useWorkspaceSplitStore((store) => store.colWeights);
  const rowSplit = useWorkspaceSplitStore((store) => store.rowSplit);
  const focusedPaneIndex = useWorkspaceSplitStore((store) => store.focusedPaneIndex);
  const hostWidth = useWorkspaceSplitStore((store) => store.hostWidth);
  const constrained = useWorkspaceSplitStore((store) => store.constrained);
  const parkedPanes = useWorkspaceSplitStore((store) => store.parkedPanes);
  const paneOrigins = useWorkspaceSplitStore((store) => store.paneOrigins);
  const transferringThreadKeys = useWorkspaceSplitStore((store) => store.transferringThreadKeys);
  const focusPane = useWorkspaceSplitStore((store) => store.focusPane);
  const setColWeights = useWorkspaceSplitStore((store) => store.setColWeights);
  const resetColWeights = useWorkspaceSplitStore((store) => store.resetColWeights);
  const setRowSplit = useWorkspaceSplitStore((store) => store.setRowSplit);
  const resetRowSplit = useWorkspaceSplitStore((store) => store.resetRowSplit);
  const setHostSize = useWorkspaceSplitStore((store) => store.setHostSize);
  const setActiveDrag = useWorkspaceSplitStore((store) => store.setActiveDrag);

  const dragVisual = useSyncExternalStore(
    subscribeSplitDragVisual,
    getSplitDragVisualSnapshot,
    getEmptySplitDragVisualSnapshot,
  );

  const [activeCursorShield, setActiveCursorShield] = useState<string | null>(null);
  const [draggingSashKey, setDraggingSashKey] = useState<string | null>(null);
  const activeResizeRef = useRef<ActiveResizeDrag | null>(null);
  const activeWindowDragCleanupRef = useRef<(() => void) | null>(null);

  const gridState = { extraPanes, colWeights, rowSplit };
  const panes = getGridPanes(gridState, props.primaryTarget);
  const isSplitMode = panes.length > 1;
  const totalCols = getColumnCount(gridState);
  const maxColumns = hostWidth > 0 ? computeMaxColumns(hostWidth) : MAX_COLUMNS;
  const hasTwoRows = hasSecondRow(gridState);
  const clampedFocus = Math.max(0, Math.min(focusedPaneIndex, panes.length - 1));

  const colsWithTwoRows = new Set<number>();
  for (const pane of panes) {
    if (pane.row === 1) colsWithTwoRows.add(pane.col);
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest primaryTarget accessible to ResizeObserver without re-attaching observer on route swaps
  useLayoutEffect(() => {
    primaryTargetRef.current = props.primaryTarget;
  }, [props.primaryTarget]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes .n1-pane-host dimensions for dynamic maxColumns and responsive pane parking
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    registerSplitHostElement(host);
    const measure = () => {
      const rect = host.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setHostSize(rect.width, rect.height, primaryTargetRef.current);
      }
    };
    measure();
    const stop = observeResize(host, measure);
    return () => {
      stop();
      registerSplitHostElement(null);
    };
  }, [setHostSize]);

  // Keep CSS Grid track custom properties in sync when store values change (outside active live resize).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes CSS Grid custom properties on host element
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || activeResizeRef.current !== null) return;
    host.style.setProperty("--n1-col-tracks", formatColumnTracks(colWeights));
    host.style.setProperty("--n1-pane-row", String(hasTwoRows ? rowSplit : DEFAULT_ROW_SPLIT));
  }, [colWeights, hasTwoRows, rowSplit]);

  // Track Cmd (macOS) / Ctrl (Win/Linux) hold state in split mode to expose grab-anywhere pane reordering.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks modifier key hold state on .n1-pane-host for Cmd/Ctrl-drag affordance
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !isSplitMode || props.background) {
      if (host) delete host.dataset.cmdHeld;
      return;
    }
    const isMac = isMacPlatform(navigator.platform);
    const setHeld = (held: boolean) => {
      if (held) {
        host.dataset.cmdHeld = "true";
      } else {
        delete host.dataset.cmdHeld;
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const pureMod = isMac
        ? event.key === "Meta" && !event.ctrlKey && !event.altKey && !event.shiftKey
        : event.key === "Control" && !event.metaKey && !event.altKey && !event.shiftKey;
      setHeld(pureMod);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      const stillHeld = isMac
        ? event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
        : event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
      setHeld(stillHeld);
    };
    const clearHeld = () => setHeld(false);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", clearHeld);
    document.addEventListener("visibilitychange", clearHeld);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", clearHeld);
      document.removeEventListener("visibilitychange", clearHeld);
      delete host.dataset.cmdHeld;
    };
  }, [isSplitMode, props.background]);

  // Clean up any in-flight resize/pane-drag window listeners, cursor shield, and halo on unmount.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ensures active drag listeners, document resize guard, and tear-off halo clean up if host unmounts mid-drag
  useEffect(() => {
    return () => {
      activeWindowDragCleanupRef.current?.();
      setDocumentSplitResizing(false);
      clearSplitDragVisual();
    };
  }, []);

  const setCornerHighlight = (colIndex: number | null) => {
    const host = hostRef.current;
    if (!host) return;
    if (colIndex === null) {
      delete host.dataset.resizeCorner;
    } else {
      host.dataset.resizeCorner = String(colIndex);
    }
  };

  const startResizeDrag = (
    kind: "col" | "row" | "corner",
    colIndex: number,
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (event.button !== 0 || !event.isPrimary) return;
    const host = hostRef.current;
    if (!host) return;
    const rect = host.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    event.preventDefault();
    event.stopPropagation();
    activeWindowDragCleanupRef.current?.();

    const current = useWorkspaceSplitStore.getState();
    const startWeights =
      current.colWeights.length === totalCols
        ? [...current.colWeights]
        : Array.from({ length: totalCols }, () => 1);
    const startSplit = current.rowSplit;

    const drag: ActiveResizeDrag = {
      kind,
      colIndex,
      startX: event.clientX,
      startY: event.clientY,
      hostWidth: rect.width,
      hostHeight: rect.height,
      startColWeights: startWeights,
      startRowSplit: startSplit,
      latestColWeights: startWeights,
      latestRowSplit: startSplit,
      movedPastThreshold: false,
    };
    activeResizeRef.current = drag;

    const cursor = kind === "col" ? "col-resize" : kind === "row" ? "row-resize" : "move";
    const sashKey = `${kind}:${colIndex}`;
    setDraggingSashKey(sashKey);
    setActiveCursorShield(cursor);
    setDocumentSplitResizing(true);
    if (kind === "corner") {
      setCornerHighlight(colIndex);
    }

    const restoreOriginals = () => {
      host.style.setProperty("--n1-col-tracks", formatColumnTracks(drag.startColWeights));
      host.style.setProperty("--n1-pane-row", String(drag.startRowSplit));
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onCancel, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onCancel);
      if (activeWindowDragCleanupRef.current === onCancel) {
        activeWindowDragCleanupRef.current = null;
      }
      activeResizeRef.current = null;
      setDraggingSashKey(null);
      setActiveCursorShield(null);
      setDocumentSplitResizing(false);
      if (kind === "corner") {
        setCornerHighlight(null);
      }
    };

    const onPointerMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== event.pointerId) return;
      const dx = moveEvent.clientX - drag.startX;
      const dy = moveEvent.clientY - drag.startY;
      if (!drag.movedPastThreshold && Math.hypot(dx, dy) > RESIZE_DRAG_THRESHOLD_PX) {
        drag.movedPastThreshold = true;
      }
      if (!drag.movedPastThreshold) return;
      if (moveEvent.cancelable) moveEvent.preventDefault();

      if (drag.kind === "col" || drag.kind === "corner") {
        const symmetric =
          drag.kind === "col" && moveEvent.altKey && drag.startColWeights.length >= 3;
        const nextWeights = computeColResizeWeights(
          drag.startColWeights,
          drag.colIndex,
          dx,
          drag.hostWidth,
          { symmetric },
        );
        drag.latestColWeights = nextWeights;
        host.style.setProperty("--n1-col-tracks", formatColumnTracks(nextWeights));
      }

      if (drag.kind === "row" || drag.kind === "corner") {
        const nextSplit = clampRowSplit(drag.startRowSplit + dy / drag.hostHeight, drag.hostHeight);
        drag.latestRowSplit = nextSplit;
        host.style.setProperty("--n1-pane-row", String(nextSplit));
      }
    };

    const onPointerUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== event.pointerId) return;
      const shouldCommit = drag.movedPastThreshold;
      const committedWeights = drag.latestColWeights;
      const committedRowSplit = drag.latestRowSplit;
      cleanup();
      if (!shouldCommit) return;
      if (drag.kind === "col" || drag.kind === "corner") {
        setColWeights(committedWeights);
      }
      if (drag.kind === "row" || drag.kind === "corner") {
        setRowSplit(committedRowSplit);
      }
    };

    const onCancel = () => {
      restoreOriginals();
      cleanup();
    };

    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== "Escape") return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      restoreOriginals();
      cleanup();
    };

    activeWindowDragCleanupRef.current = onCancel;
    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onCancel, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onCancel);
  };

  const handleColSashKeyDown = (colIndex: number, event: ReactKeyboardEvent<HTMLDivElement>) => {
    const hostWidth = hostRef.current?.getBoundingClientRect().width ?? 1200;
    const symmetric = event.altKey && colWeights.length >= 3;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setColWeights(
        computeColResizeWeights(colWeights, colIndex, -RESIZE_KEYBOARD_PX, hostWidth, {
          symmetric,
        }),
      );
      return;
    }
    if (event.key === "ArrowRight") {
      event.preventDefault();
      setColWeights(
        computeColResizeWeights(colWeights, colIndex, RESIZE_KEYBOARD_PX, hostWidth, {
          symmetric,
        }),
      );
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      setColWeights(
        computeColResizeWeights(colWeights, colIndex, -hostWidth, hostWidth, { symmetric }),
      );
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      setColWeights(
        computeColResizeWeights(colWeights, colIndex, hostWidth, hostWidth, { symmetric }),
      );
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      resetColWeights();
    }
  };

  const handleRowSashKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const hostHeight = hostRef.current?.getBoundingClientRect().height ?? 800;
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setRowSplit(clampRowSplit(rowSplit - ROW_RESIZE_KEYBOARD_STEP, hostHeight));
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setRowSplit(clampRowSplit(rowSplit + ROW_RESIZE_KEYBOARD_STEP, hostHeight));
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      setRowSplit(clampRowSplit(0, hostHeight));
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      setRowSplit(clampRowSplit(1, hostHeight));
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      resetRowSplit();
    }
  };

  const handleCornerSashKeyDown = (colIndex: number, event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      handleColSashKeyDown(colIndex, event);
      return;
    }
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      handleRowSashKeyDown(event);
      return;
    }
    if (event.key === "Home" || event.key === "End" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      resetColWeights();
      resetRowSplit();
    }
  };

  const handleStartPaneDrag = (pane: WorkspaceGridPane, startEvent: SplitPaneDragStartEvent) => {
    if (!isSplitMode) return;
    activeWindowDragCleanupRef.current?.();
    const startX = startEvent.clientX;
    const startY = startEvent.clientY;
    const title = readTargetTitle(pane.target, gt`Thread`);
    let active = false;
    let lastHit: PaneDropHit | null = null;
    let lastOutside = false;

    const cleanup = () => {
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onCancel, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onCancel);
      if (activeWindowDragCleanupRef.current === onCancel) {
        activeWindowDragCleanupRef.current = null;
      }
      setActiveCursorShield(null);
      setDocumentSplitResizing(false);
      setActiveDrag(null);
      clearSplitDragVisual();
    };

    const onPointerMove = (moveEvent: PointerEvent) => {
      if (startEvent.pointerId !== undefined && moveEvent.pointerId !== startEvent.pointerId) {
        return;
      }
      if (!active) {
        if (
          Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) <
          PANE_DRAG_THRESHOLD_PX
        ) {
          return;
        }
        active = true;
        setActiveCursorShield("grabbing");
        setDocumentSplitResizing(true);
        setActiveDrag({
          kind: "pane",
          sourcePaneIndex: pane.paneIndex,
          sourcePaneId: pane.id,
          target: pane.target,
          title,
        });
      }

      if (moveEvent.cancelable) moveEvent.preventDefault();
      const outside = isPointOutsideWindow(
        moveEvent.clientX,
        moveEvent.clientY,
        window.innerWidth,
        window.innerHeight,
      );
      lastOutside = outside;

      if (outside) {
        lastHit = null;
        updateTearOffHalo({
          active: true,
          armed: true,
          title,
          screenX: moveEvent.screenX,
          screenY: moveEvent.screenY,
        });
        setSplitDragVisual({
          overlay: null,
          draggingPaneId: pane.id,
          ghost: isElectron
            ? null
            : {
                mode: "tearoff",
                clientX: moveEvent.clientX,
                clientY: moveEvent.clientY,
                title,
                armed: true,
              },
        });
        return;
      }

      updateTearOffHalo({ active: false, armed: false, title });
      const geometry = readSplitHostGeometry();
      const currentState = useWorkspaceSplitStore.getState();
      const currentPanes = getGridPanes(currentState, primaryTargetRef.current);
      const hit = geometry
        ? hitTestPaneDrop(
            { x: moveEvent.clientX, y: moveEvent.clientY },
            geometry.hostRect,
            pane.paneIndex,
            currentPanes,
            geometry.colRects,
            currentState.rowSplit,
            computeMaxColumns(geometry.hostRect.width),
          )
        : null;
      lastHit = hit;
      setSplitDragVisual({
        draggingPaneId: pane.id,
        overlay: hit
          ? {
              rect: hit.rect,
              labelKind: hit.kind,
              isHint: false,
              onExistingPane: hit.onExistingPane,
            }
          : null,
        ghost: {
          mode: "pill",
          clientX: moveEvent.clientX,
          clientY: moveEvent.clientY,
          title,
          armed: false,
        },
      });
    };

    const onPointerUp = (upEvent: PointerEvent) => {
      if (startEvent.pointerId !== undefined && upEvent.pointerId !== startEvent.pointerId) {
        return;
      }
      const wasActive = active;
      const shouldTearOff =
        wasActive &&
        (lastOutside ||
          isPointOutsideWindow(
            upEvent.clientX,
            upEvent.clientY,
            window.innerWidth,
            window.innerHeight,
          ));
      const dropHit = lastHit;
      const dropX = upEvent.screenX - 120;
      const dropY = upEvent.screenY - 14;
      cleanup();

      if (!wasActive) return;
      if (shouldTearOff) {
        props.onPopOutPane(pane.paneIndex, pane.target, { x: dropX, y: dropY });
        return;
      }
      if (dropHit !== null) {
        props.onApplyDrop({
          kind: "pane",
          sourcePaneIndex: pane.paneIndex,
          drop: dropHit,
        });
      }
    };

    const onCancel = () => {
      cleanup();
    };

    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== "Escape") return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      cleanup();
    };

    activeWindowDragCleanupRef.current = onCancel;
    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onCancel, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onCancel);
  };

  const hostStyle = {
    "--n1-col-tracks": formatColumnTracks(colWeights),
    "--n1-pane-row": String(hasTwoRows ? rowSplit : DEFAULT_ROW_SPLIT),
  } as CSSProperties;

  return (
    <div
      ref={hostRef}
      data-workspace-split-view=""
      data-split-mode={isSplitMode ? "true" : "false"}
      data-has-second-row={hasTwoRows ? "true" : "false"}
      className="n1-pane-host"
      style={hostStyle}
    >
      {panes.map((pane) => {
        const paneKey = getSplitTargetKey(pane.target);
        const paneIsTransferring = transferringThreadKeys.includes(paneKey);
        const paneHasOrigin = paneKey in paneOrigins;
        const paneCanSplitRight = !constrained && totalCols < maxColumns;
        const paneCanSplitBelow = !pane.colHasTwoRows && (!constrained || parkedPanes.length === 0);
        return (
          <SplitGridPaneCell
            key={pane.id}
            pane={pane}
            isSplitMode={isSplitMode}
            isFocused={pane.paneIndex === clampedFocus}
            isDragging={dragVisual.draggingPaneId === pane.id}
            isPopoutWindow={isPopoutWindow}
            isTransferring={paneIsTransferring}
            hasOriginWindow={paneHasOrigin}
            canSplitRight={paneCanSplitRight}
            canSplitBelow={paneCanSplitBelow}
            background={props.background}
            onFocusPane={focusPane}
            onClosePane={props.onClosePane}
            onPopOutPane={(idx, target) => props.onPopOutPane(idx, target)}
            onDockToMainWindow={props.onDockToMainWindow}
            onSplitPane={props.onSplitPane}
            onNavigateTarget={props.onNavigatePaneTarget}
            onStartPaneDrag={handleStartPaneDrag}
          />
        );
      })}

      {/* Per-column resize overlays glued to exact grid tracks so live CSS-var drags need zero re-renders. */}
      {isSplitMode
        ? Array.from({ length: totalCols }, (_, colIndex) => {
            const hasColDivider = colIndex < totalCols - 1;
            const colHasTwoRows = colsWithTwoRows.has(colIndex);
            const hasCornerHandle =
              hasColDivider && (colHasTwoRows || colsWithTwoRows.has(colIndex + 1));
            if (!hasColDivider && !colHasTwoRows) return null;
            return (
              <div
                key={`sash-col-${colIndex}`}
                aria-hidden="false"
                className="pointer-events-none relative"
                style={{ gridColumn: colIndex + 1, gridRow: "1 / -1" }}
              >
                {colHasTwoRows ? (
                  <div
                    role="separator"
                    tabIndex={0}
                    data-split-sash="row"
                    data-col={colIndex}
                    data-dragging={draggingSashKey === `row:${colIndex}` ? "true" : undefined}
                    aria-label={gt`Resize split panes vertically`}
                    aria-orientation="horizontal"
                    aria-valuemin={15}
                    aria-valuemax={85}
                    aria-valuenow={Math.round(rowSplit * 100)}
                    className="n1-pane-resize-row"
                    onPointerDown={(event) => startResizeDrag("row", colIndex, event)}
                    onDoubleClick={(event) => {
                      event.preventDefault();
                      resetRowSplit();
                    }}
                    onKeyDown={handleRowSashKeyDown}
                  />
                ) : null}
                {hasColDivider ? (
                  <div
                    role="separator"
                    tabIndex={0}
                    data-split-sash="col"
                    data-col={colIndex}
                    data-dragging={draggingSashKey === `col:${colIndex}` ? "true" : undefined}
                    aria-label={gt`Resize split panes horizontally`}
                    aria-orientation="vertical"
                    aria-valuemin={10}
                    aria-valuemax={90}
                    aria-valuenow={Math.round(
                      ((colWeights[colIndex] ?? 1) /
                        Math.max(
                          0.01,
                          colWeights.reduce((sum, w) => sum + w, 0),
                        )) *
                        100,
                    )}
                    className="n1-pane-resize-col"
                    onPointerDown={(event) => startResizeDrag("col", colIndex, event)}
                    onDoubleClick={(event) => {
                      event.preventDefault();
                      resetColWeights();
                    }}
                    onKeyDown={(event) => handleColSashKeyDown(colIndex, event)}
                  />
                ) : null}
                {hasCornerHandle ? (
                  <div
                    role="separator"
                    tabIndex={0}
                    data-split-sash="corner"
                    data-col={colIndex}
                    data-dragging={draggingSashKey === `corner:${colIndex}` ? "true" : undefined}
                    aria-label={gt`Resize split grid intersection`}
                    className="n1-pane-resize-corner"
                    onPointerEnter={() => setCornerHighlight(colIndex)}
                    onPointerLeave={() => {
                      if (draggingSashKey !== `corner:${colIndex}`) {
                        setCornerHighlight(null);
                      }
                    }}
                    onPointerDown={(event) => startResizeDrag("corner", colIndex, event)}
                    onDoubleClick={(event) => {
                      event.preventDefault();
                      resetColWeights();
                      resetRowSplit();
                    }}
                    onKeyDown={(event) => handleCornerSashKeyDown(colIndex, event)}
                  />
                ) : null}
              </div>
            );
          })
        : null}

      {/* Smooth morphing drop-zone overlay shared by sidebar drag-to-split and pane reorder. */}
      {dragVisual.overlay !== null ? (
        <div
          aria-hidden="true"
          data-n1-drop-overlay=""
          data-hint={dragVisual.overlay.isHint ? "true" : "false"}
          data-on-pane={dragVisual.overlay.onExistingPane ? "true" : "false"}
          className="n1-drop-overlay"
          style={{
            left: `${dragVisual.overlay.rect.left}px`,
            top: `${dragVisual.overlay.rect.top}px`,
            width: `${dragVisual.overlay.rect.width}px`,
            height: `${dragVisual.overlay.rect.height}px`,
          }}
        >
          <span className="n1-drop-overlay-badge">
            <DropOverlayLabel kind={dragVisual.overlay.labelKind} />
          </span>
        </div>
      ) : null}

      {/* Full-screen transparent cursor shield during live resize or pane drag. */}
      {activeCursorShield !== null && typeof document !== "undefined"
        ? createPortal(
            <div
              aria-hidden="true"
              className="n1-cursor-shield"
              style={{ cursor: activeCursorShield }}
            />,
            document.body,
          )
        : null}

      {/* Floating drag ghost (title pill inside window, or 224x148 frosted tear-off window card). */}
      {dragVisual.ghost !== null && typeof document !== "undefined"
        ? createPortal(
            dragVisual.ghost.mode === "tearoff" ? (
              <div
                aria-hidden="true"
                data-n1-tearoff-card=""
                data-armed={dragVisual.ghost.armed ? "true" : "false"}
                className="n1-tearoff-card"
                style={{
                  transform: `translate3d(${Math.round(dragVisual.ghost.clientX - 112)}px, ${Math.round(dragVisual.ghost.clientY - 14)}px, 0)`,
                }}
              >
                <div className="n1-tearoff-card-bar">
                  <span className="n1-tearoff-dot" />
                  <span className="n1-tearoff-dot" />
                  <span className="n1-tearoff-dot" />
                  <span className="n1-tearoff-title">{dragVisual.ghost.title}</span>
                </div>
                <div className="n1-tearoff-card-body">
                  <span className="n1-tearoff-line w-3/4" />
                  <span className="n1-tearoff-line w-1/2" />
                  <span className="n1-tearoff-line w-2/3" />
                </div>
              </div>
            ) : (
              <div
                aria-hidden="true"
                data-n1-pane-drag-ghost=""
                className="n1-pane-drag-ghost"
                style={{
                  transform: `translate3d(${Math.round(dragVisual.ghost.clientX + 12)}px, ${Math.round(dragVisual.ghost.clientY + 12)}px, 0)`,
                }}
              >
                <span className="truncate">{dragVisual.ghost.title}</span>
              </div>
            ),
            document.body,
          )
        : null}
    </div>
  );
});
