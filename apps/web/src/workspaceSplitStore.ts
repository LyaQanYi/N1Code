import { create, type StoreApi, type UseBoundStore } from "zustand";

import {
  applyPaneDrop as applyPaneDropPure,
  applySidebarDrop as applySidebarDropPure,
  clampRowSplit,
  closePaneInGrid,
  collectMaxExtraPaneNumericId,
  computeMaxColumns,
  createEmptyGridState,
  createEqualColWeights,
  DEFAULT_ROW_SPLIT,
  findPaneIndexByTarget,
  focusNextPaneIndex,
  focusPaneInDirection,
  focusPrevPaneIndex,
  getColumnCount,
  getGridPanes,
  getSplitTargetKey,
  hasSecondRow,
  isValidWorkspaceExtraPane,
  isValidWorkspaceSplitGridState,
  MAX_COLUMNS,
  MIN_COL_WEIGHT,
  movePaneByDirection,
  normalizeGridState,
  openInSplitGrid,
  openInSplitGridForTransfer,
  type ClosePaneMutationResult,
  type GridRow,
  type PaneDropAction,
  type PaneDropHit,
  type SidebarDropAction,
  type SidebarDropHit,
  type SplitFocusDirection,
  type SplitOpenPlacement,
  type SplitPaneMoveDirection,
  type WorkspaceExtraPane,
  type WorkspaceGridMutationResult,
  type WorkspaceGridPosition,
  type WorkspaceSplitGridState,
  type WorkspaceSplitTarget,
} from "./workspaceSplitLayout";

export const WORKSPACE_SPLIT_STORAGE_KEY = "n1code:workspace-split-grid:v1";
export const REOPEN_CLOSED_STACK_LIMIT = 20;

export type ActiveSplitDragState =
  | {
      readonly kind: "sidebar";
      readonly target: WorkspaceSplitTarget;
      readonly title?: string | undefined;
      readonly subtitle?: string | undefined;
      readonly alreadyOpenInSplit: boolean;
    }
  | {
      readonly kind: "pane";
      readonly sourcePaneIndex: number;
      readonly sourcePaneId: string;
      readonly target: WorkspaceSplitTarget;
      readonly title?: string | undefined;
      readonly subtitle?: string | undefined;
    };

export type SplitDropPayload =
  | {
      readonly kind: "sidebar";
      readonly target: WorkspaceSplitTarget;
      readonly drop: SidebarDropAction | SidebarDropHit;
    }
  | {
      readonly kind: "pane";
      readonly sourcePaneIndex: number;
      readonly drop: PaneDropAction | PaneDropHit;
    };

export type SidebarThreadClickResolution =
  | { readonly action: "focus"; readonly paneIndex: number }
  | { readonly action: "open_in_focused_pane"; readonly paneIndex: number }
  | { readonly action: "navigate_primary" };

interface PersistedWorkspaceSplitGrid {
  readonly extraPanes: ReadonlyArray<WorkspaceExtraPane>;
  readonly colWeights: ReadonlyArray<number>;
  readonly rowSplit: number;
  readonly parkedPanes?: ReadonlyArray<WorkspaceExtraPane>;
}

export interface PaneTransferOrigin {
  readonly windowId: string;
  readonly slot?: { readonly col: number; readonly row: GridRow } | undefined;
}

export type ReceiveTransferredPaneResult =
  | {
      readonly ok: true;
      readonly focusedExisting: boolean;
      readonly primaryTarget: WorkspaceSplitTarget;
      readonly primaryChanged: boolean;
      readonly focusedPaneIndex: number;
      readonly rollback: () => void;
    }
  | {
      readonly ok: false;
      readonly reason: "target_full" | "target_constrained";
    };

export interface WorkspaceSplitStoreState extends WorkspaceSplitGridState {
  readonly focusedPaneIndex: number;
  readonly hostWidth: number;
  readonly hostHeight: number;
  readonly constrained: boolean;
  readonly parkedPanes: ReadonlyArray<WorkspaceExtraPane>;
  readonly reopenClosedStack: ReadonlyArray<WorkspaceSplitTarget>;
  readonly activeDrag: ActiveSplitDragState | null;
  readonly isSecondaryWindow: boolean;
  /** Runtime-only origin window/slot per threadKey so detached panes can return to their origin window. */
  readonly paneOrigins: Readonly<Record<string, PaneTransferOrigin>>;
  /** Runtime-only threadKeys currently mid-transfer (locks only that pane against concurrent edits/transfers). */
  readonly transferringThreadKeys: ReadonlyArray<string>;

  readonly openInSplit: (
    primaryTarget: WorkspaceSplitTarget,
    target: WorkspaceSplitTarget,
    options?: {
      readonly placement?: SplitOpenPlacement | undefined;
      readonly focusedPaneIndex?: number | undefined;
    },
  ) => WorkspaceGridMutationResult;
  readonly openInPane: (
    primaryTarget: WorkspaceSplitTarget,
    paneIndex: number,
    target: WorkspaceSplitTarget,
  ) => WorkspaceGridMutationResult;
  readonly closePane: (
    primaryTarget: WorkspaceSplitTarget,
    paneIndex: number,
  ) => ClosePaneMutationResult;
  readonly removePaneForTransfer: (
    primaryTarget: WorkspaceSplitTarget,
    paneIndex: number,
  ) => ClosePaneMutationResult;
  readonly receiveTransferredPane: (
    primaryTarget: WorkspaceSplitTarget | null,
    target: WorkspaceSplitTarget,
    options?: {
      readonly originWindowId?: string | undefined;
      readonly originSlot?: WorkspaceGridPosition | undefined;
      readonly isBrandNewWindow?: boolean | undefined;
    },
  ) => ReceiveTransferredPaneResult;
  readonly setPaneOrigin: (threadKey: string, origin: PaneTransferOrigin) => void;
  readonly clearPaneOrigin: (threadKey: string) => void;
  readonly setThreadTransferring: (threadKey: string, transferring: boolean) => void;
  readonly movePane: (
    primaryTarget: WorkspaceSplitTarget,
    paneIndex: number,
    direction: SplitPaneMoveDirection,
  ) => WorkspaceGridMutationResult;
  readonly applyDrop: (
    primaryTarget: WorkspaceSplitTarget,
    payload: SplitDropPayload,
  ) => WorkspaceGridMutationResult;
  readonly focusPane: (paneIndex: number) => void;
  readonly focusNextPane: () => void;
  readonly focusPrevPane: () => void;
  readonly focusDirection: (
    primaryTarget: WorkspaceSplitTarget,
    direction: SplitFocusDirection,
  ) => void;
  readonly setColWeights: (weights: ReadonlyArray<number>) => void;
  readonly resetColWeights: () => void;
  readonly setRowSplit: (ratio: number) => void;
  readonly resetRowSplit: () => void;
  readonly reopenClosedPane: (
    primaryTarget: WorkspaceSplitTarget,
  ) => WorkspaceGridMutationResult | null;
  readonly clearSplits: () => void;
  readonly setHostSize: (
    width: number,
    height: number,
    primaryTarget?: WorkspaceSplitTarget | null,
  ) => void;
  readonly syncPrimaryTarget: (primaryTarget: WorkspaceSplitTarget) => void;
  readonly setActiveDrag: (drag: ActiveSplitDragState | null) => void;
}

export interface CreateWorkspaceSplitStoreOptions {
  readonly storage?: Storage | null | undefined;
  readonly storageKey?: string | undefined;
  readonly isSecondaryWindow?: boolean | undefined;
}

function readSearchParams(search?: string, hash?: string): URLSearchParams {
  const effectiveSearch =
    search !== undefined ? search : typeof window !== "undefined" ? window.location.search : "";
  const primaryParams = new URLSearchParams(effectiveSearch);
  if (primaryParams.has("popout") || primaryParams.has("sidebar")) {
    return primaryParams;
  }
  const effectiveHash =
    hash !== undefined ? hash : typeof window !== "undefined" ? window.location.hash : "";
  const queryStart = effectiveHash.indexOf("?");
  if (queryStart !== -1) {
    return new URLSearchParams(effectiveHash.slice(queryStart + 1));
  }
  return primaryParams;
}

export function isPopoutWindowLocation(search?: string, hash?: string): boolean {
  const params = readSearchParams(search, hash);
  return params.get("popout") === "1" || params.get("popout") === "true";
}

export function isSecondaryWindowLocation(search?: string, hash?: string): boolean {
  const params = readSearchParams(search, hash);
  return (
    params.get("popout") === "1" ||
    params.get("popout") === "true" ||
    params.get("sidebar") === "collapsed"
  );
}

function resolveDefaultStorage(isSecondary: boolean): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return isSecondary ? window.sessionStorage : window.localStorage;
  } catch {
    return null;
  }
}

export function resolveSidebarThreadClickAction(
  state: Pick<
    WorkspaceSplitStoreState,
    "extraPanes" | "colWeights" | "rowSplit" | "focusedPaneIndex"
  >,
  primaryTarget: WorkspaceSplitTarget | null,
  clickedTarget: WorkspaceSplitTarget,
): SidebarThreadClickResolution {
  if (primaryTarget !== null) {
    const existingIndex = findPaneIndexByTarget(state, primaryTarget, clickedTarget);
    if (existingIndex !== -1) {
      return { action: "focus", paneIndex: existingIndex };
    }
  } else {
    const clickedKey = getSplitTargetKey(clickedTarget);
    const sortedExtras = [...state.extraPanes].sort((a, b) =>
      a.pos.col !== b.pos.col ? a.pos.col - b.pos.col : a.pos.row - b.pos.row,
    );
    const extraIdx = sortedExtras.findIndex((p) => getSplitTargetKey(p.target) === clickedKey);
    if (extraIdx !== -1) {
      return { action: "focus", paneIndex: extraIdx + 1 };
    }
  }

  const clampedFocus = Math.max(0, Math.min(state.focusedPaneIndex, state.extraPanes.length));
  if (clampedFocus > 0) {
    return { action: "open_in_focused_pane", paneIndex: clampedFocus };
  }
  return { action: "navigate_primary" };
}

function readPersistedGrid(
  storage: Storage | null,
  storageKey: string,
  createPaneId: () => string,
): {
  readonly grid: WorkspaceSplitGridState;
  readonly parkedPanes: ReadonlyArray<WorkspaceExtraPane>;
  readonly maxNumericId: number;
} {
  const empty = createEmptyGridState();
  if (!storage) {
    return { grid: empty, parkedPanes: [], maxNumericId: 0 };
  }
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) {
      return { grid: empty, parkedPanes: [], maxNumericId: 0 };
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isValidWorkspaceSplitGridState(parsed)) {
      return { grid: empty, parkedPanes: [], maxNumericId: 0 };
    }
    const rawParked = (parsed as { parkedPanes?: unknown }).parkedPanes;
    const validParked =
      Array.isArray(rawParked) && rawParked.every(isValidWorkspaceExtraPane) ? rawParked : [];
    const normalized = normalizeGridState(parsed, null, { createPaneId });
    const normalizedParked =
      validParked.length > 0
        ? normalizeGridState(
            { extraPanes: validParked, colWeights: [], rowSplit: DEFAULT_ROW_SPLIT },
            null,
            { createPaneId },
          ).extraPanes
        : [];
    const maxNumericId = Math.max(
      collectMaxExtraPaneNumericId(normalized.extraPanes),
      collectMaxExtraPaneNumericId(normalizedParked),
    );
    return {
      grid: normalized,
      parkedPanes: normalizedParked,
      maxNumericId,
    };
  } catch {
    return { grid: empty, parkedPanes: [], maxNumericId: 0 };
  }
}

function persistGrid(
  storage: Storage | null,
  storageKey: string,
  state: Pick<WorkspaceSplitStoreState, "extraPanes" | "colWeights" | "rowSplit" | "parkedPanes">,
): void {
  if (!storage) return;
  try {
    if (state.extraPanes.length === 0 && state.parkedPanes.length === 0) {
      storage.removeItem(storageKey);
      return;
    }
    const payload: PersistedWorkspaceSplitGrid = {
      extraPanes: state.extraPanes,
      colWeights: state.colWeights,
      rowSplit: state.rowSplit,
      ...(state.parkedPanes.length > 0 ? { parkedPanes: state.parkedPanes } : {}),
    };
    storage.setItem(storageKey, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

function pushReopenClosed(
  stack: ReadonlyArray<WorkspaceSplitTarget>,
  closedTarget: WorkspaceSplitTarget | null,
): ReadonlyArray<WorkspaceSplitTarget> {
  if (!closedTarget) return stack;
  const closedKey = getSplitTargetKey(closedTarget);
  const filtered = stack.filter((item) => getSplitTargetKey(item) !== closedKey);
  return [...filtered, closedTarget].slice(-REOPEN_CLOSED_STACK_LIMIT);
}

export function createWorkspaceSplitStore(
  options?: CreateWorkspaceSplitStoreOptions,
): UseBoundStore<StoreApi<WorkspaceSplitStoreState>> {
  const isSecondaryWindow = options?.isSecondaryWindow ?? isSecondaryWindowLocation();
  const storage =
    options && "storage" in options
      ? (options.storage ?? null)
      : resolveDefaultStorage(isSecondaryWindow);
  const storageKey = options?.storageKey ?? WORKSPACE_SPLIT_STORAGE_KEY;

  let paneCounter = 1;
  const createPaneId = () => {
    const id = `pane-${paneCounter}`;
    paneCounter += 1;
    return id;
  };

  const initial = readPersistedGrid(storage, storageKey, createPaneId);
  paneCounter = Math.max(paneCounter, initial.maxNumericId + 1);

  return create<WorkspaceSplitStoreState>((set, get) => {
    const resolveMaxColumns = (hostWidth: number) =>
      hostWidth > 0 ? computeMaxColumns(hostWidth) : MAX_COLUMNS;

    const resolveHostHeight = (hostHeight: number) => (hostHeight > 0 ? hostHeight : undefined);

    const commitGrid = (
      patch: Partial<
        Pick<
          WorkspaceSplitStoreState,
          | "extraPanes"
          | "colWeights"
          | "rowSplit"
          | "focusedPaneIndex"
          | "hostWidth"
          | "hostHeight"
          | "constrained"
          | "parkedPanes"
          | "reopenClosedStack"
          | "activeDrag"
        >
      >,
      shouldPersist = true,
    ) => {
      const prev = get();
      const next = { ...prev, ...patch };
      if (shouldPersist) {
        persistGrid(storage, storageKey, next);
      }
      set(patch);
    };

    return {
      extraPanes: initial.grid.extraPanes,
      colWeights: initial.grid.colWeights,
      rowSplit: initial.grid.rowSplit,
      focusedPaneIndex: 0,
      hostWidth: 0,
      hostHeight: 0,
      constrained: initial.grid.extraPanes.length === 0 && initial.parkedPanes.length > 0,
      parkedPanes: initial.parkedPanes,
      reopenClosedStack: [],
      activeDrag: null,
      isSecondaryWindow,
      paneOrigins: {},
      transferringThreadKeys: [],

      openInSplit: (primaryTarget, target, openOptions) => {
        const current = get();
        const placement = openOptions?.placement ?? "auto";
        if (current.constrained && (current.parkedPanes.length > 0 || placement !== "below")) {
          return {
            state: {
              extraPanes: current.extraPanes,
              colWeights: current.colWeights,
              rowSplit: current.rowSplit,
            },
            primaryTarget,
            primaryChanged: false,
            focusedPaneIndex: current.focusedPaneIndex,
            changed: false,
          };
        }
        const maxColumns = resolveMaxColumns(current.hostWidth);
        const result = openInSplitGrid(current, primaryTarget, target, {
          maxColumns,
          placement,
          focusedPaneIndex: openOptions?.focusedPaneIndex ?? current.focusedPaneIndex,
          ...(resolveHostHeight(current.hostHeight) !== undefined
            ? { hostHeight: resolveHostHeight(current.hostHeight) }
            : {}),
          createPaneId,
        });
        commitGrid(
          {
            extraPanes: result.state.extraPanes,
            colWeights: result.state.colWeights,
            rowSplit: result.state.rowSplit,
            focusedPaneIndex: result.focusedPaneIndex,
          },
          result.changed,
        );
        return result;
      },

      openInPane: (primaryTarget, paneIndex, target) => {
        const current = get();
        const hostHeight = resolveHostHeight(current.hostHeight);
        const normalized = normalizeGridState(current, primaryTarget, {
          ...(hostHeight !== undefined ? { hostHeight } : {}),
          createPaneId,
        });
        const existingIndex = findPaneIndexByTarget(normalized, primaryTarget, target);
        if (existingIndex !== -1) {
          commitGrid({ focusedPaneIndex: existingIndex }, false);
          return {
            state: normalized,
            primaryTarget,
            primaryChanged: false,
            focusedPaneIndex: existingIndex,
            changed: false,
          };
        }

        if (paneIndex <= 0 || normalized.extraPanes.length === 0) {
          const nextState = normalizeGridState(normalized, target, {
            ...(hostHeight !== undefined ? { hostHeight } : {}),
            createPaneId,
          });
          const primaryChanged = getSplitTargetKey(target) !== getSplitTargetKey(primaryTarget);
          commitGrid({
            extraPanes: nextState.extraPanes,
            colWeights: nextState.colWeights,
            rowSplit: nextState.rowSplit,
            focusedPaneIndex: 0,
          });
          return {
            state: nextState,
            primaryTarget: target,
            primaryChanged,
            focusedPaneIndex: 0,
            changed: primaryChanged,
          };
        }

        const clampedExtraIdx = Math.min(paneIndex - 1, normalized.extraPanes.length - 1);
        const targetPos = normalized.extraPanes[clampedExtraIdx]!.pos;
        const result = openInSplitGrid(normalized, primaryTarget, target, {
          maxColumns: resolveMaxColumns(current.hostWidth),
          placement: targetPos,
          ...(hostHeight !== undefined ? { hostHeight } : {}),
          createPaneId,
        });
        commitGrid({
          extraPanes: result.state.extraPanes,
          colWeights: result.state.colWeights,
          rowSplit: result.state.rowSplit,
          focusedPaneIndex: result.focusedPaneIndex,
        });
        return result;
      },

      closePane: (primaryTarget, paneIndex) => {
        const current = get();
        const hostHeight = resolveHostHeight(current.hostHeight);
        const beforePanes = getGridPanes(current, primaryTarget);
        const previouslyFocusedTarget =
          current.focusedPaneIndex !== paneIndex
            ? (beforePanes[current.focusedPaneIndex]?.target ?? null)
            : null;

        const result = closePaneInGrid(current, primaryTarget, paneIndex, {
          ...(hostHeight !== undefined ? { hostHeight } : {}),
          createPaneId,
        });
        if (!result.changed) {
          return result;
        }

        let nextFocused = result.focusedPaneIndex;
        if (previouslyFocusedTarget !== null) {
          const preservedIdx = findPaneIndexByTarget(
            result.state,
            result.primaryTarget,
            previouslyFocusedTarget,
          );
          if (preservedIdx !== -1) {
            nextFocused = preservedIdx;
          }
        }

        const nextReopenStack = pushReopenClosed(current.reopenClosedStack, result.closedTarget);
        commitGrid({
          extraPanes: result.state.extraPanes,
          colWeights: result.state.colWeights,
          rowSplit: result.state.rowSplit,
          focusedPaneIndex: nextFocused,
          reopenClosedStack: nextReopenStack,
        });

        return {
          ...result,
          focusedPaneIndex: nextFocused,
        };
      },

      removePaneForTransfer: (primaryTarget, paneIndex) => {
        const current = get();
        const hostHeight = resolveHostHeight(current.hostHeight);
        const beforePanes = getGridPanes(current, primaryTarget);
        const previouslyFocusedTarget =
          current.focusedPaneIndex !== paneIndex
            ? (beforePanes[current.focusedPaneIndex]?.target ?? null)
            : null;

        const result = closePaneInGrid(current, primaryTarget, paneIndex, {
          ...(hostHeight !== undefined ? { hostHeight } : {}),
          createPaneId,
        });
        if (!result.changed) {
          return result;
        }

        let nextFocused = result.focusedPaneIndex;
        if (previouslyFocusedTarget !== null) {
          const preservedIdx = findPaneIndexByTarget(
            result.state,
            result.primaryTarget,
            previouslyFocusedTarget,
          );
          if (preservedIdx !== -1) {
            nextFocused = preservedIdx;
          }
        }

        // Deliberately do NOT push to reopenClosedStack: a transfer moves the view, not a user close.
        commitGrid({
          extraPanes: result.state.extraPanes,
          colWeights: result.state.colWeights,
          rowSplit: result.state.rowSplit,
          focusedPaneIndex: nextFocused,
        });

        return {
          ...result,
          focusedPaneIndex: nextFocused,
        };
      },

      receiveTransferredPane: (primaryTarget, target, receiveOptions) => {
        const current = get();
        const targetKey = getSplitTargetKey(target);
        const prevOrigins = current.paneOrigins;
        const nextOrigins: Record<string, PaneTransferOrigin> =
          receiveOptions?.originWindowId !== undefined
            ? {
                ...current.paneOrigins,
                [targetKey]: {
                  windowId: receiveOptions.originWindowId,
                  ...(receiveOptions.originSlot !== undefined
                    ? { slot: receiveOptions.originSlot }
                    : {}),
                },
              }
            : { ...current.paneOrigins };

        if (receiveOptions?.isBrandNewWindow || primaryTarget === null) {
          set({ paneOrigins: nextOrigins });
          return {
            ok: true,
            focusedExisting: false,
            primaryTarget: target,
            primaryChanged:
              primaryTarget === null || getSplitTargetKey(primaryTarget) !== targetKey,
            focusedPaneIndex: 0,
            rollback: () => {
              set({ paneOrigins: prevOrigins });
            },
          };
        }

        const existingIndex = findPaneIndexByTarget(current, primaryTarget, target);
        if (existingIndex !== -1) {
          const prevFocus = current.focusedPaneIndex;
          commitGrid({ focusedPaneIndex: existingIndex }, false);
          return {
            ok: true,
            focusedExisting: true,
            primaryTarget,
            primaryChanged: false,
            focusedPaneIndex: existingIndex,
            rollback: () => {
              commitGrid({ focusedPaneIndex: prevFocus }, false);
            },
          };
        }

        if (current.constrained && current.parkedPanes.length > 0) {
          return { ok: false, reason: "target_constrained" };
        }

        const maxColumns = resolveMaxColumns(current.hostWidth);
        const hostHeight = resolveHostHeight(current.hostHeight);
        const inserted = openInSplitGridForTransfer(current, primaryTarget, target, {
          maxColumns,
          ...(hostHeight !== undefined ? { hostHeight } : {}),
          ...(receiveOptions?.originSlot !== undefined
            ? { originSlot: receiveOptions.originSlot }
            : {}),
          createPaneId,
        });
        if (inserted.status === "target_full") {
          return { ok: false, reason: "target_full" };
        }

        const prevSnapshot = {
          extraPanes: current.extraPanes,
          colWeights: current.colWeights,
          rowSplit: current.rowSplit,
          focusedPaneIndex: current.focusedPaneIndex,
        };
        commitGrid({
          extraPanes: inserted.state.extraPanes,
          colWeights: inserted.state.colWeights,
          rowSplit: inserted.state.rowSplit,
          focusedPaneIndex: inserted.focusedPaneIndex,
        });
        return {
          ok: true,
          focusedExisting: inserted.status === "focused_existing",
          primaryTarget: inserted.primaryTarget,
          primaryChanged: inserted.primaryChanged,
          focusedPaneIndex: inserted.focusedPaneIndex,
          rollback: () => {
            commitGrid(prevSnapshot);
          },
        };
      },

      setPaneOrigin: (threadKey, origin) => {
        if (threadKey.length === 0) return;
        set((state) => ({
          paneOrigins: {
            ...state.paneOrigins,
            [threadKey]: origin,
          },
        }));
      },

      clearPaneOrigin: (threadKey) => {
        set((state) => {
          if (!(threadKey in state.paneOrigins)) return state;
          const next = { ...state.paneOrigins };
          delete next[threadKey];
          return { paneOrigins: next };
        });
      },

      setThreadTransferring: (threadKey, transferring) => {
        if (threadKey.length === 0) return;
        set((state) => {
          const exists = state.transferringThreadKeys.includes(threadKey);
          if (transferring) {
            if (exists) return state;
            return { transferringThreadKeys: [...state.transferringThreadKeys, threadKey] };
          }
          if (!exists) return state;
          return {
            transferringThreadKeys: state.transferringThreadKeys.filter((k) => k !== threadKey),
          };
        });
      },

      movePane: (primaryTarget, paneIndex, direction) => {
        const current = get();
        const hostHeight = resolveHostHeight(current.hostHeight);
        const result = movePaneByDirection(
          current,
          primaryTarget,
          paneIndex,
          direction,
          resolveMaxColumns(current.hostWidth),
          {
            ...(hostHeight !== undefined ? { hostHeight } : {}),
            createPaneId,
          },
        );
        if (!result.changed) {
          return result;
        }
        commitGrid({
          extraPanes: result.state.extraPanes,
          colWeights: result.state.colWeights,
          rowSplit: result.state.rowSplit,
          focusedPaneIndex: result.focusedPaneIndex,
        });
        return result;
      },

      applyDrop: (primaryTarget, payload) => {
        const current = get();
        if (current.constrained) {
          if (current.activeDrag !== null) {
            commitGrid({ activeDrag: null }, false);
          }
          return {
            state: {
              extraPanes: current.extraPanes,
              colWeights: current.colWeights,
              rowSplit: current.rowSplit,
            },
            primaryTarget,
            primaryChanged: false,
            focusedPaneIndex: current.focusedPaneIndex,
            changed: false,
          };
        }
        const hostHeight = resolveHostHeight(current.hostHeight);
        const dropOptions = {
          maxColumns: resolveMaxColumns(current.hostWidth),
          focusedPaneIndex: current.focusedPaneIndex,
          ...(hostHeight !== undefined ? { hostHeight } : {}),
          createPaneId,
        };
        const result =
          payload.kind === "sidebar"
            ? applySidebarDropPure(
                current,
                primaryTarget,
                payload.target,
                payload.drop,
                dropOptions,
              )
            : applyPaneDropPure(
                current,
                primaryTarget,
                payload.sourcePaneIndex,
                payload.drop,
                dropOptions,
              );
        commitGrid(
          {
            extraPanes: result.state.extraPanes,
            colWeights: result.state.colWeights,
            rowSplit: result.state.rowSplit,
            focusedPaneIndex: result.focusedPaneIndex,
            activeDrag: null,
          },
          result.changed,
        );
        return result;
      },

      focusPane: (paneIndex) => {
        const current = get();
        const clamped = Math.max(0, Math.min(Math.floor(paneIndex), current.extraPanes.length));
        if (clamped !== current.focusedPaneIndex) {
          commitGrid({ focusedPaneIndex: clamped }, false);
        }
      },

      focusNextPane: () => {
        const current = get();
        const paneCount = current.extraPanes.length + 1;
        const nextIdx = focusNextPaneIndex(paneCount, current.focusedPaneIndex);
        if (nextIdx !== current.focusedPaneIndex) {
          commitGrid({ focusedPaneIndex: nextIdx }, false);
        }
      },

      focusPrevPane: () => {
        const current = get();
        const paneCount = current.extraPanes.length + 1;
        const prevIdx = focusPrevPaneIndex(paneCount, current.focusedPaneIndex);
        if (prevIdx !== current.focusedPaneIndex) {
          commitGrid({ focusedPaneIndex: prevIdx }, false);
        }
      },

      focusDirection: (primaryTarget, direction) => {
        const current = get();
        const panes = getGridPanes(current, primaryTarget);
        const nextIdx = focusPaneInDirection(panes, current.focusedPaneIndex, direction);
        if (nextIdx !== current.focusedPaneIndex) {
          commitGrid({ focusedPaneIndex: nextIdx }, false);
        }
      },

      setColWeights: (weights) => {
        const current = get();
        const colCount = getColumnCount(current);
        if (weights.length !== colCount) return;
        const sanitized = weights.map((w) =>
          Number.isFinite(w) ? Math.max(MIN_COL_WEIGHT, w) : 1,
        );
        commitGrid({ colWeights: sanitized });
      },

      resetColWeights: () => {
        const current = get();
        const colCount = getColumnCount(current);
        commitGrid({ colWeights: createEqualColWeights(colCount) });
      },

      setRowSplit: (ratio) => {
        const current = get();
        if (!hasSecondRow(current)) {
          if (current.rowSplit !== DEFAULT_ROW_SPLIT) {
            commitGrid({ rowSplit: DEFAULT_ROW_SPLIT });
          }
          return;
        }
        const nextSplit = clampRowSplit(ratio, resolveHostHeight(current.hostHeight));
        if (nextSplit !== current.rowSplit) {
          commitGrid({ rowSplit: nextSplit });
        }
      },

      resetRowSplit: () => {
        const current = get();
        if (current.rowSplit !== DEFAULT_ROW_SPLIT) {
          commitGrid({ rowSplit: DEFAULT_ROW_SPLIT });
        }
      },

      reopenClosedPane: (primaryTarget) => {
        const current = get();
        if (current.constrained || current.reopenClosedStack.length === 0) return null;

        let candidate: WorkspaceSplitTarget | null = null;
        let remainingStack = [...current.reopenClosedStack];
        while (remainingStack.length > 0) {
          const popped = remainingStack.pop()!;
          if (findPaneIndexByTarget(current, primaryTarget, popped) === -1) {
            candidate = popped;
            break;
          }
        }

        if (!candidate) {
          commitGrid({ reopenClosedStack: remainingStack }, false);
          return null;
        }

        const hostHeight = resolveHostHeight(current.hostHeight);
        const result = openInSplitGrid(current, primaryTarget, candidate, {
          maxColumns: resolveMaxColumns(current.hostWidth),
          placement: "auto",
          focusedPaneIndex: current.focusedPaneIndex,
          ...(hostHeight !== undefined ? { hostHeight } : {}),
          createPaneId,
        });
        commitGrid({
          extraPanes: result.state.extraPanes,
          colWeights: result.state.colWeights,
          rowSplit: result.state.rowSplit,
          focusedPaneIndex: result.focusedPaneIndex,
          reopenClosedStack: remainingStack,
        });
        return result;
      },

      clearSplits: () => {
        const current = get();
        if (
          current.extraPanes.length === 0 &&
          current.parkedPanes.length === 0 &&
          current.focusedPaneIndex === 0 &&
          current.rowSplit === DEFAULT_ROW_SPLIT &&
          !current.constrained &&
          current.activeDrag === null
        ) {
          return;
        }
        commitGrid({
          extraPanes: [],
          colWeights: [1],
          rowSplit: DEFAULT_ROW_SPLIT,
          focusedPaneIndex: 0,
          constrained: false,
          parkedPanes: [],
          activeDrag: null,
        });
      },

      setHostSize: (width, height, primaryTarget = null) => {
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
          return;
        }
        const current = get();
        const maxCols = computeMaxColumns(width);

        if (maxCols <= 1) {
          const hasMultiColumnExtras = current.extraPanes.some((pane) => pane.pos.col > 0);
          if (hasMultiColumnExtras) {
            commitGrid({
              extraPanes: [],
              colWeights: [1],
              rowSplit: DEFAULT_ROW_SPLIT,
              focusedPaneIndex: 0,
              hostWidth: width,
              hostHeight: height,
              constrained: true,
              parkedPanes: current.extraPanes,
            });
            return;
          }
          const nextRowSplit = hasSecondRow(current)
            ? clampRowSplit(current.rowSplit, height)
            : DEFAULT_ROW_SPLIT;
          const rowSplitChanged = nextRowSplit !== current.rowSplit;
          if (
            current.hostWidth !== width ||
            current.hostHeight !== height ||
            !current.constrained ||
            rowSplitChanged
          ) {
            commitGrid(
              {
                hostWidth: width,
                hostHeight: height,
                constrained: true,
                rowSplit: nextRowSplit,
              },
              rowSplitChanged,
            );
          }
          return;
        }

        // Sufficient width (>= 2 columns): restore parked panes if previously constrained.
        if (current.parkedPanes.length > 0 && current.extraPanes.length === 0) {
          const restored = normalizeGridState(
            {
              extraPanes: current.parkedPanes,
              colWeights: [],
              rowSplit: DEFAULT_ROW_SPLIT,
            },
            primaryTarget,
            { hostHeight: height, createPaneId },
          );
          commitGrid({
            extraPanes: restored.extraPanes,
            colWeights: restored.colWeights,
            rowSplit: restored.rowSplit,
            focusedPaneIndex: 0,
            hostWidth: width,
            hostHeight: height,
            constrained: false,
            parkedPanes: [],
          });
          return;
        }

        const nextRowSplit = hasSecondRow(current)
          ? clampRowSplit(current.rowSplit, height)
          : DEFAULT_ROW_SPLIT;
        const rowSplitChanged = nextRowSplit !== current.rowSplit;
        if (
          current.hostWidth !== width ||
          current.hostHeight !== height ||
          current.constrained ||
          rowSplitChanged
        ) {
          commitGrid(
            {
              hostWidth: width,
              hostHeight: height,
              constrained: false,
              rowSplit: nextRowSplit,
            },
            rowSplitChanged,
          );
        }
      },

      syncPrimaryTarget: (primaryTarget) => {
        const current = get();
        if (current.extraPanes.length === 0) {
          if (current.focusedPaneIndex !== 0) {
            commitGrid({ focusedPaneIndex: 0 }, false);
          }
          return;
        }
        const hostHeight = resolveHostHeight(current.hostHeight);
        const normalized = normalizeGridState(current, primaryTarget, {
          ...(hostHeight !== undefined ? { hostHeight } : {}),
          createPaneId,
        });
        const clampedFocus = Math.max(
          0,
          Math.min(current.focusedPaneIndex, normalized.extraPanes.length),
        );
        const extrasChanged =
          normalized.extraPanes.length !== current.extraPanes.length ||
          normalized.extraPanes.some((pane, i) => {
            const prev = current.extraPanes[i];
            return (
              !prev ||
              prev.id !== pane.id ||
              prev.pos.col !== pane.pos.col ||
              prev.pos.row !== pane.pos.row ||
              getSplitTargetKey(prev.target) !== getSplitTargetKey(pane.target)
            );
          }) ||
          normalized.rowSplit !== current.rowSplit ||
          normalized.colWeights.length !== current.colWeights.length;

        if (extrasChanged || clampedFocus !== current.focusedPaneIndex) {
          commitGrid(
            {
              extraPanes: normalized.extraPanes,
              colWeights: normalized.colWeights,
              rowSplit: normalized.rowSplit,
              focusedPaneIndex: clampedFocus,
            },
            extrasChanged,
          );
        }
      },

      setActiveDrag: (drag) => {
        if (get().activeDrag === drag) return;
        commitGrid({ activeDrag: drag }, false);
      },
    };
  });
}

export const useWorkspaceSplitStore = createWorkspaceSplitStore();
