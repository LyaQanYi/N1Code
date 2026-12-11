import { Outlet, createFileRoute, redirect, useRouter } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useRef } from "react";

import { WorkspaceSplitView } from "../components/WorkspaceSplitView";
import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import { retainThreadFindForRoute } from "../components/chat/threadFindStore";
import { ThreadLinkPrompt } from "../components/promptLinks/ThreadLinkPrompt";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { SidebarInset } from "../components/ui/sidebar";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import { useStableCallback } from "../hooks/useStableCallback";
import {
  executePaneTransfer,
  handleIncomingPaneTransfer,
  handleIncomingPaneTransferRollback,
} from "../lib/paneTransfer";
import { isTerminalFocused } from "../lib/terminalFocus";
import { isMacPlatform } from "../lib/utils";
import { navigateRouterToThreadTarget } from "../lib/workspaceOpenIn";
import {
  cleanupUnusedEmptySplitDraft,
  parseThreadRoutePath,
  splitWorkspacePaneWithNewDraft,
} from "../lib/workspaceSplitDraft";
import { readLocalApi } from "../localApi";
import { resolveThreadRouteTarget } from "../threadRoutes";
import {
  computeMaxColumns,
  computeSplitViewMenuState,
  findPaneIndexByTarget,
  getGridPanes,
  getSplitTargetKey,
  MAX_COLUMNS,
  type SplitFocusDirection,
  type SplitOpenPlacement,
  type WorkspaceSplitTarget,
} from "../workspaceSplitLayout";
import {
  isPopoutWindowLocation,
  useWorkspaceSplitStore,
  type SplitDropPayload,
} from "../workspaceSplitStore";

function focusSplitPaneDomElement(paneIndex: number) {
  if (typeof document === "undefined") return;
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLElement>(
      `[data-n1-pane][data-pane-index="${paneIndex}"]`,
    );
    el?.focus({ preventScroll: true });
  });
}

function ChatRouteLayout() {
  const router = useRouter();
  // Render both routes here so draft promotion keeps the same ChatView mounted.
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  const shownTargetRef = useRef<WorkspaceSplitTarget | null>(shownTarget);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest shownTarget readable from persistent Electron transfer IPC listener
  useLayoutEffect(() => {
    shownTargetRef.current = shownTarget;
  }, [shownTarget]);

  const extraPanes = useWorkspaceSplitStore((store) => store.extraPanes);
  const colWeights = useWorkspaceSplitStore((store) => store.colWeights);
  const rowSplit = useWorkspaceSplitStore((store) => store.rowSplit);
  const focusedPaneIndex = useWorkspaceSplitStore((store) => store.focusedPaneIndex);
  const hostWidth = useWorkspaceSplitStore((store) => store.hostWidth);
  const constrained = useWorkspaceSplitStore((store) => store.constrained);
  const parkedPanesCount = useWorkspaceSplitStore((store) => store.parkedPanes.length);
  const isSecondaryWindow = useWorkspaceSplitStore((store) => store.isSecondaryWindow);
  const syncPrimaryTarget = useWorkspaceSplitStore((store) => store.syncPrimaryTarget);
  const openInPane = useWorkspaceSplitStore((store) => store.openInPane);
  const closePane = useWorkspaceSplitStore((store) => store.closePane);
  const movePane = useWorkspaceSplitStore((store) => store.movePane);
  const applyDrop = useWorkspaceSplitStore((store) => store.applyDrop);
  const focusPane = useWorkspaceSplitStore((store) => store.focusPane);
  const focusNextPane = useWorkspaceSplitStore((store) => store.focusNextPane);
  const focusPrevPane = useWorkspaceSplitStore((store) => store.focusPrevPane);
  const focusDirection = useWorkspaceSplitStore((store) => store.focusDirection);

  // Sync primary URL target into the split grid store (deduplicates any extra pane matching primary).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconciles primary URL route target into the split-pane grid store
  useEffect(() => {
    if (!shownTarget) return;
    syncPrimaryTarget(shownTarget);
  }, [shownTarget, syncPrimaryTarget]);

  // Keep Electron application menu's Split View & Close Pane items synchronized with grid state.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes split-view menu enablement state to Electron main process
  useEffect(() => {
    const api = readLocalApi();
    if (!api) return;
    const isPopout = isPopoutWindowLocation();
    const maxCols = hostWidth > 0 ? computeMaxColumns(hostWidth) : MAX_COLUMNS;
    const rawMenuState = computeSplitViewMenuState(
      { extraPanes, colWeights, rowSplit },
      focusedPaneIndex,
      maxCols,
      isSecondaryWindow || isPopout,
    );
    const menuState = constrained
      ? {
          ...rawMenuState,
          canSplitRight: false,
          canSplitBelow: parkedPanesCount === 0 && rawMenuState.canSplitBelow,
        }
      : rawMenuState;
    api.window.reportSplitViewMenuState(menuState);
  }, [
    colWeights,
    constrained,
    extraPanes,
    focusedPaneIndex,
    hostWidth,
    isSecondaryWindow,
    parkedPanesCount,
    rowSplit,
  ]);

  // Keep Electron main's cross-window thread registry updated for pop-out focus deduplication.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes open thread keys for this window to Electron main process
  useEffect(() => {
    const api = readLocalApi();
    if (!api) return;
    const openKeys = shownTarget
      ? getGridPanes({ extraPanes, colWeights, rowSplit }, shownTarget).map((pane) =>
          getSplitTargetKey(pane.target),
        )
      : [];
    api.window.reportOpenThreads(openKeys);
  }, [colWeights, extraPanes, rowSplit, shownTarget]);

  const handleClosePane = useStableCallback((paneIndex: number) => {
    if (!shownTarget) return;
    const result = closePane(shownTarget, paneIndex);
    cleanupUnusedEmptySplitDraft(result.closedTarget);
    if (result.primaryChanged) {
      void navigateRouterToThreadTarget(router, result.primaryTarget);
    }
  });

  const canSplitInDirection = useStableCallback(
    (placement: Extract<SplitOpenPlacement, "right" | "below">, paneIndex?: number) => {
      const state = useWorkspaceSplitStore.getState();
      if (state.constrained && (placement === "right" || state.parkedPanes.length > 0)) {
        return false;
      }
      const maxCols = state.hostWidth > 0 ? computeMaxColumns(state.hostWidth) : MAX_COLUMNS;
      const menuState = computeSplitViewMenuState(
        state,
        paneIndex ?? state.focusedPaneIndex,
        maxCols,
        state.isSecondaryWindow,
      );
      return placement === "right" ? menuState.canSplitRight : menuState.canSplitBelow;
    },
  );

  const handleSplitPane = useStableCallback(
    (paneIndex: number, placement: Extract<SplitOpenPlacement, "right" | "below">) => {
      if (!shownTarget || !canSplitInDirection(placement, paneIndex)) return;
      const panes = getGridPanes(useWorkspaceSplitStore.getState(), shownTarget);
      const sourceTarget = panes[paneIndex]?.target ?? shownTarget;
      splitWorkspacePaneWithNewDraft(router, shownTarget, placement, paneIndex, sourceTarget);
    },
  );

  const handlePopOutPane = useStableCallback(
    (
      paneIndex: number,
      target: WorkspaceSplitTarget,
      position?: { readonly x: number; readonly y: number },
    ) => {
      if (!shownTarget) return;
      void executePaneTransfer({
        router,
        mode: "new_window",
        primaryTarget: shownTarget,
        paneIndex,
        target,
        ...(position ? { windowBounds: { x: position.x, y: position.y } } : {}),
      });
    },
  );

  const handleDockToMainWindow = useStableCallback(
    (paneIndex: number, target: WorkspaceSplitTarget) => {
      if (!shownTarget) return;
      void executePaneTransfer({
        router,
        mode: "return_to_origin",
        primaryTarget: shownTarget,
        paneIndex,
        target,
      });
    },
  );

  const handleNavigatePaneTarget = useStableCallback(
    (paneIndex: number, target: WorkspaceSplitTarget) => {
      if (!shownTarget || paneIndex === 0) {
        void navigateRouterToThreadTarget(router, target);
        return;
      }
      const result = openInPane(shownTarget, paneIndex, target);
      if (result.primaryChanged) {
        void navigateRouterToThreadTarget(router, result.primaryTarget);
      }
    },
  );

  const handleApplyDrop = useStableCallback((payload: SplitDropPayload) => {
    if (!shownTarget) return;
    const result = applyDrop(shownTarget, payload);
    if (result.primaryChanged) {
      void navigateRouterToThreadTarget(router, result.primaryTarget);
    }
  });

  const handleMoveFocusedPane = useStableCallback((direction: "left" | "right" | "up" | "down") => {
    if (!shownTarget) return;
    const state = useWorkspaceSplitStore.getState();
    if (state.extraPanes.length === 0) return;
    const result = movePane(shownTarget, state.focusedPaneIndex, direction);
    if (result.primaryChanged) {
      void navigateRouterToThreadTarget(router, result.primaryTarget);
    }
  });

  const handleFocusNextPane = useStableCallback(() => {
    if (useWorkspaceSplitStore.getState().extraPanes.length === 0) return;
    focusNextPane();
    focusSplitPaneDomElement(useWorkspaceSplitStore.getState().focusedPaneIndex);
  });

  const handleFocusPrevPane = useStableCallback(() => {
    if (useWorkspaceSplitStore.getState().extraPanes.length === 0) return;
    focusPrevPane();
    focusSplitPaneDomElement(useWorkspaceSplitStore.getState().focusedPaneIndex);
  });

  const handleFocusDirection = useStableCallback((direction: SplitFocusDirection) => {
    if (!shownTarget) return;
    if (useWorkspaceSplitStore.getState().extraPanes.length === 0) return;
    focusDirection(shownTarget, direction);
    focusSplitPaneDomElement(useWorkspaceSplitStore.getState().focusedPaneIndex);
  });

  // Wire all 9 Electron Split View menu commands.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Electron Split View application menu IPC commands
  useEffect(() => {
    const api = readLocalApi();
    if (!api) return;
    return api.window.onSplitViewCommand((command) => {
      if (modalOpen) return;
      const state = useWorkspaceSplitStore.getState();
      switch (command) {
        case "new_right":
          handleSplitPane(state.focusedPaneIndex, "right");
          return;
        case "new_below":
          handleSplitPane(state.focusedPaneIndex, "below");
          return;
        case "focus_next":
          handleFocusNextPane();
          return;
        case "focus_previous":
          handleFocusPrevPane();
          return;
        case "move_left":
          handleMoveFocusedPane("left");
          return;
        case "move_right":
          handleMoveFocusedPane("right");
          return;
        case "move_up":
          handleMoveFocusedPane("up");
          return;
        case "move_down":
          handleMoveFocusedPane("down");
          return;
        case "close_pane":
          if (state.extraPanes.length > 0) {
            handleClosePane(state.focusedPaneIndex);
          }
          return;
      }
    });
  }, [
    handleClosePane,
    handleFocusNextPane,
    handleFocusPrevPane,
    handleMoveFocusedPane,
    handleSplitPane,
    modalOpen,
  ]);

  // Subscribe to reliable two-phase cross-window pane transfers (receive + rollback) and claim
  // any pending delivery queued for this window before React mounted.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Electron cross-window pane transfer IPC channels
  useEffect(() => {
    const api = readLocalApi();
    if (!api) return;

    const processIncoming = (payload: Parameters<typeof handleIncomingPaneTransfer>[0]) => {
      const currentPrimary = shownTargetRef.current;
      const splitState = useWorkspaceSplitStore.getState();
      const isBrandNewWindow =
        splitState.extraPanes.length === 0 &&
        (currentPrimary === null || getSplitTargetKey(currentPrimary) === payload.threadKey);
      void handleIncomingPaneTransfer(payload, {
        router,
        currentPrimaryTarget: currentPrimary,
        isBrandNewWindow,
      });
    };

    const unsubReceive = api.window.onPaneTransferReceive(processIncoming);
    const unsubRollback = api.window.onPaneTransferRollback((payload) => {
      handleIncomingPaneTransferRollback(payload);
    });

    void api.window.claimPendingPaneTransfers().then((pending) => {
      for (const payload of pending) {
        processIncoming(payload);
      }
    });

    return () => {
      unsubReceive();
      unsubRollback();
    };
  }, [router]);

  // Legacy pop-out docking fallback (non-replacing): opens side-by-side instead of clobbering.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to legacy pop-out dock IPC events
  useEffect(() => {
    const api = readLocalApi();
    if (!api) return;
    return api.window.onDockThreadFromPopout((payload) => {
      const target = parseThreadRoutePath(payload.routePath);
      if (!target) return;
      const currentPrimary = shownTargetRef.current;
      if (!currentPrimary) {
        void navigateRouterToThreadTarget(router, target);
        return;
      }
      const state = useWorkspaceSplitStore.getState();
      const existingIndex = findPaneIndexByTarget(state, currentPrimary, target);
      if (existingIndex !== -1) {
        focusPane(existingIndex);
        return;
      }
      const received = state.receiveTransferredPane(currentPrimary, target);
      if (received.ok && received.primaryChanged) {
        void navigateRouterToThreadTarget(router, received.primaryTarget);
      }
    });
  }, [focusPane, router]);

  // Global split-view keyboard shortcuts:
  // - Ctrl+Cmd+\ (macOS) / Ctrl+Alt+\ (Win/Linux): new split right
  // - Ctrl+Cmd+- (macOS) / Ctrl+Alt+- (Win/Linux): new split below
  // - Ctrl+] / Ctrl+[: focus next / previous split pane
  // - Ctrl+Cmd+Arrow* (macOS) / Ctrl+Alt+Arrow* (Win/Linux): 2D directional pane focus
  // - Ctrl+Cmd+W (macOS) / Ctrl+Alt+W (Win/Linux): close focused split pane
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- global workspace split-view keyboard shortcut listener
  useEffect(() => {
    if (modalOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("[data-keybinding-capture]")
      ) {
        return;
      }

      const isMac = isMacPlatform(navigator.platform);
      const isSplitChord = isMac
        ? event.ctrlKey && event.metaKey && !event.altKey && !event.shiftKey
        : event.ctrlKey && event.altKey && !event.metaKey && !event.shiftKey;
      const isCtrlOnly = event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
      const storeState = useWorkspaceSplitStore.getState();

      if (isSplitChord) {
        if (event.code === "Backslash" || event.key === "\\") {
          if (!shownTarget || !canSplitInDirection("right")) return;
          event.preventDefault();
          event.stopPropagation();
          handleSplitPane(storeState.focusedPaneIndex, "right");
          return;
        }
        if (event.code === "Minus" || event.key === "-") {
          if (!shownTarget || !canSplitInDirection("below")) return;
          event.preventDefault();
          event.stopPropagation();
          handleSplitPane(storeState.focusedPaneIndex, "below");
          return;
        }
        if (
          (event.code === "KeyW" || event.key.toLowerCase() === "w") &&
          storeState.extraPanes.length > 0
        ) {
          event.preventDefault();
          event.stopPropagation();
          handleClosePane(storeState.focusedPaneIndex);
          return;
        }
        if (storeState.extraPanes.length > 0) {
          const arrowDir: SplitFocusDirection | null =
            event.key === "ArrowLeft"
              ? "left"
              : event.key === "ArrowRight"
                ? "right"
                : event.key === "ArrowUp"
                  ? "up"
                  : event.key === "ArrowDown"
                    ? "down"
                    : null;
          if (arrowDir !== null) {
            event.preventDefault();
            event.stopPropagation();
            handleFocusDirection(arrowDir);
            return;
          }
        }
      }

      if (isCtrlOnly && storeState.extraPanes.length > 0 && !isTerminalFocused()) {
        if (event.code === "BracketRight" || event.key === "]") {
          event.preventDefault();
          event.stopPropagation();
          handleFocusNextPane();
          return;
        }
        if (event.code === "BracketLeft" || event.key === "[") {
          event.preventDefault();
          event.stopPropagation();
          handleFocusPrevPane();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    canSplitInDirection,
    handleClosePane,
    handleFocusDirection,
    handleFocusNextPane,
    handleFocusPrevPane,
    handleSplitPane,
    modalOpen,
    shownTarget,
  ]);

  return (
    <>
      {shownTarget?.kind === "server" && !modalOpen ? (
        <ThreadLinkPrompt threadRef={shownTarget.threadRef} />
      ) : null}
      {shownTarget ? (
        <SidebarInset
          className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh"
          inert={modalOpen}
        >
          <WorkspaceSplitView
            primaryTarget={shownTarget}
            background={modalOpen}
            onSplitPane={handleSplitPane}
            onPopOutPane={handlePopOutPane}
            onDockToMainWindow={handleDockToMainWindow}
            onClosePane={handleClosePane}
            onNavigatePaneTarget={handleNavigatePaneTarget}
            onApplyDrop={handleApplyDrop}
          />
        </SidebarInset>
      ) : modalOpen ? (
        <SidebarInset className="h-dvh" />
      ) : (
        <Outlet />
      )}
      {modalOpen ? <Outlet /> : null}
      <GlobalVoiceInputIndicator hidden={modalOpen} />
    </>
  );
}

export const Route = createFileRoute("/_chat")({
  beforeLoad: async ({ context, location }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
    return { appModalPage: isAppModalPage(location.pathname) };
  },
  component: ChatRouteLayout,
  // Every match carries the whole location's params, so this layout sees the thread route's too.
  onEnter: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onStay: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onLeave: () => retainThreadFindForRoute({ modalPage: false, threadRef: null }),
});

function retainThreadFindForRouteMatch(
  modalPage: boolean,
  params: Partial<Record<"environmentId" | "threadId", string>>,
) {
  const target = resolveThreadRouteTarget(params);
  retainThreadFindForRoute({
    modalPage,
    threadRef: target?.kind === "server" ? target.threadRef : null,
  });
}
