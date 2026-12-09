import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import type { DraftId } from "./composerDraftStore";
import type { ThreadRouteTarget } from "./threadRoutes";

export type WorkspaceSplitTarget = ThreadRouteTarget;

export type GridRow = 0 | 1;

export const MAX_COLUMNS = 5;
export const MAX_ROWS = 2;
export const MAX_PANES = MAX_COLUMNS * MAX_ROWS;
export const MIN_COLUMN_WIDTH_PX = 240;
export const MIN_NEW_COLUMN_WIDTH_PX = 280;
export const MIN_ROW_HEIGHT_PX = 220;
export const MIN_COL_WEIGHT = 0.01;
export const DEFAULT_ROW_SPLIT = 0.5;
export const MIN_ROW_SPLIT = 0.15;
export const MAX_ROW_SPLIT = 0.85;
export const SIDEBAR_DRAG_DEADZONE_PX = 16;
export const PRIMARY_PANE_ID = "pane-primary";

export interface WorkspaceGridPosition {
  readonly col: number;
  readonly row: GridRow;
}

export interface WorkspaceExtraPane {
  readonly id: string;
  readonly target: WorkspaceSplitTarget;
  readonly pos: WorkspaceGridPosition;
}

export interface WorkspaceSplitGridState {
  readonly extraPanes: ReadonlyArray<WorkspaceExtraPane>;
  readonly colWeights: ReadonlyArray<number>;
  readonly rowSplit: number;
}

export interface WorkspaceGridPane {
  readonly id: string;
  readonly target: WorkspaceSplitTarget;
  readonly paneIndex: number;
  readonly col: number;
  readonly row: GridRow;
  readonly isPrimary: boolean;
  readonly isLastCol: boolean;
  readonly isTopRow: boolean;
  readonly isTopLeft: boolean;
  readonly isTopRight: boolean;
  readonly colHasTwoRows: boolean;
  readonly totalCols: number;
}

export type SplitOpenPlacement =
  | "auto"
  | "right"
  | "below"
  | "insert_left"
  | "insert_right"
  | "insert_above_primary"
  | "replace"
  | WorkspaceGridPosition;

export type SplitPaneMoveDirection =
  | "top_left"
  | "left"
  | "right"
  | "up"
  | "down"
  | "bottom_left"
  | "new_column";

export type SplitFocusDirection = "left" | "right" | "up" | "down";

export interface SplitViewMenuState {
  readonly split: boolean;
  readonly canSplitRight: boolean;
  readonly canSplitBelow: boolean;
  readonly moveLeft: boolean;
  readonly moveRight: boolean;
  readonly moveUp: boolean;
  readonly moveDown: boolean;
  readonly isSecondaryWindow?: boolean;
}

export interface WorkspaceGridMutationResult {
  readonly state: WorkspaceSplitGridState;
  readonly primaryTarget: WorkspaceSplitTarget;
  readonly primaryChanged: boolean;
  readonly focusedPaneIndex: number;
  readonly changed: boolean;
}

export interface ClosePaneMutationResult extends WorkspaceGridMutationResult {
  readonly closedTarget: WorkspaceSplitTarget | null;
}

export interface GridNormalizeOptions {
  readonly hostHeight?: number | undefined;
  readonly createPaneId?: (() => string) | undefined;
}

export interface OpenInSplitGridOptions extends GridNormalizeOptions {
  readonly maxColumns?: number | undefined;
  readonly placement?: SplitOpenPlacement | undefined;
  readonly focusedPaneIndex?: number | undefined;
}

export interface OpenInSplitGridForTransferOptions extends GridNormalizeOptions {
  readonly maxColumns?: number | undefined;
  readonly originSlot?: WorkspaceGridPosition | undefined;
}

export type OpenInSplitGridForTransferResult =
  | {
      readonly status: "inserted" | "focused_existing";
      readonly state: WorkspaceSplitGridState;
      readonly primaryTarget: WorkspaceSplitTarget;
      readonly primaryChanged: boolean;
      readonly focusedPaneIndex: number;
    }
  | {
      readonly status: "target_full";
    };

export interface WorkspacePoint {
  readonly x: number;
  readonly y: number;
}

export interface WorkspaceRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export type SidebarDropAction =
  | { readonly type: "insert_left" }
  | { readonly type: "insert_right" }
  | { readonly type: "insert_above_primary" }
  | { readonly type: "split_cell"; readonly col: number; readonly row: GridRow }
  | {
      readonly type: "open_here";
      readonly col: number;
      readonly row: GridRow;
      readonly targetPaneIndex: number;
    };

export interface SidebarDropHit {
  /** Overlay bounds in host-relative coordinates (`left: 0, top: 0` = top-left of `hostRect`). */
  readonly rect: WorkspaceRect;
  readonly kind: "split_view" | "open_here";
  readonly isHint: boolean;
  readonly onExistingPane: boolean;
  readonly action: SidebarDropAction;
}

export type PaneDropAction =
  | { readonly type: "insert_left" }
  | { readonly type: "insert_right" }
  | { readonly type: "insert_above"; readonly col: number }
  | { readonly type: "split_below"; readonly col: number }
  | { readonly type: "swap"; readonly targetPaneIndex: number };

export interface PaneDropHit {
  /** Overlay bounds in host-relative coordinates (`left: 0, top: 0` = top-left of `hostRect`). */
  readonly rect: WorkspaceRect;
  readonly kind: "move_here" | "swap";
  readonly onExistingPane: boolean;
  readonly action: PaneDropAction;
}

interface InternalGridEntry {
  id: string;
  target: WorkspaceSplitTarget;
  col: number;
  row: GridRow;
}

let fallbackPaneIdCounter = 1;

function defaultCreatePaneId(): string {
  const id = `pane-${fallbackPaneIdCounter}`;
  fallbackPaneIdCounter += 1;
  return id;
}

export function createEmptyGridState(): WorkspaceSplitGridState {
  return {
    extraPanes: [],
    colWeights: [1],
    rowSplit: DEFAULT_ROW_SPLIT,
  };
}

export function getSplitTargetKey(target: WorkspaceSplitTarget): string {
  return target.kind === "server"
    ? `server:${scopedThreadKey(target.threadRef)}`
    : `draft:${target.draftId}`;
}

/** Backward-compatible alias for `getSplitTargetKey`. */
export const splitTargetKey = getSplitTargetKey;

export function isDraftSplitTarget(target: WorkspaceSplitTarget): boolean {
  return target.kind === "draft";
}

export function threadRouteTargetToPath(target: WorkspaceSplitTarget): string {
  if (target.kind === "server") {
    return `/${encodeURIComponent(target.threadRef.environmentId)}/${encodeURIComponent(target.threadRef.threadId)}`;
  }
  return `/draft/${encodeURIComponent(target.draftId)}`;
}

export function computeMaxColumns(hostWidth: number): number {
  if (!Number.isFinite(hostWidth) || hostWidth <= 0) {
    return 1;
  }
  const raw = Math.floor(hostWidth / MIN_NEW_COLUMN_WIDTH_PX) || 1;
  return Math.min(MAX_COLUMNS, Math.max(1, raw));
}

export function clampRowSplit(ratio: number, hostHeight?: number): number {
  if (!Number.isFinite(ratio)) {
    return DEFAULT_ROW_SPLIT;
  }
  if (hostHeight !== undefined && Number.isFinite(hostHeight) && hostHeight > 0) {
    const minFrac = MIN_ROW_HEIGHT_PX / hostHeight;
    if (minFrac >= 0.5) {
      return DEFAULT_ROW_SPLIT;
    }
    const min = Math.max(MIN_ROW_SPLIT, minFrac);
    const max = Math.min(MAX_ROW_SPLIT, 1 - minFrac);
    return Math.min(max, Math.max(min, ratio));
  }
  return Math.min(MAX_ROW_SPLIT, Math.max(MIN_ROW_SPLIT, ratio));
}

export function isValidWorkspaceSplitTarget(value: unknown): value is WorkspaceSplitTarget {
  if (typeof value !== "object" || value === null || !("kind" in value)) return false;
  if (value.kind === "draft") {
    return (
      "draftId" in value &&
      typeof value.draftId === "string" &&
      (value.draftId as DraftId).length > 0
    );
  }
  if (value.kind === "server") {
    if (
      !("threadRef" in value) ||
      typeof value.threadRef !== "object" ||
      value.threadRef === null
    ) {
      return false;
    }
    const ref = value.threadRef as { environmentId?: unknown; threadId?: unknown };
    return (
      typeof ref.environmentId === "string" &&
      (ref.environmentId as EnvironmentId).length > 0 &&
      typeof ref.threadId === "string" &&
      (ref.threadId as ThreadId).length > 0
    );
  }
  return false;
}

export function isValidWorkspaceExtraPane(value: unknown): value is WorkspaceExtraPane {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { id?: unknown; target?: unknown; pos?: unknown };
  if (
    typeof candidate.id !== "string" ||
    candidate.id.length === 0 ||
    candidate.id === PRIMARY_PANE_ID
  ) {
    return false;
  }
  if (!isValidWorkspaceSplitTarget(candidate.target)) return false;
  if (typeof candidate.pos !== "object" || candidate.pos === null) return false;
  const pos = candidate.pos as { col?: unknown; row?: unknown };
  if (
    typeof pos.col !== "number" ||
    !Number.isInteger(pos.col) ||
    pos.col < 0 ||
    pos.col >= MAX_COLUMNS
  ) {
    return false;
  }
  if (pos.row !== 0 && pos.row !== 1) return false;
  if (pos.col === 0 && pos.row === 0) return false;
  return true;
}

export function isValidWorkspaceSplitGridState(value: unknown): value is WorkspaceSplitGridState {
  if (typeof value !== "object" || value === null) return false;
  const record = value as { extraPanes?: unknown; colWeights?: unknown; rowSplit?: unknown };
  if (!Array.isArray(record.extraPanes) || !record.extraPanes.every(isValidWorkspaceExtraPane)) {
    return false;
  }
  if (
    !Array.isArray(record.colWeights) ||
    !record.colWeights.every((w) => typeof w === "number" && Number.isFinite(w) && w > 0)
  ) {
    return false;
  }
  if (typeof record.rowSplit !== "number" || !Number.isFinite(record.rowSplit)) {
    return false;
  }
  return true;
}

export function collectMaxExtraPaneNumericId(
  extraPanes: ReadonlyArray<WorkspaceExtraPane>,
): number {
  let max = 0;
  for (const pane of extraPanes) {
    const match = /-(\d+)$/.exec(pane.id);
    if (match) {
      const value = Number.parseInt(match[1] ?? "0", 10);
      if (value > max) max = value;
    }
  }
  return max;
}

function comparePositions(a: WorkspaceGridPosition, b: WorkspaceGridPosition): number {
  return a.col !== b.col ? a.col - b.col : a.row - b.row;
}

export function getColumnCount(state: Pick<WorkspaceSplitGridState, "extraPanes">): number {
  if (state.extraPanes.length === 0) return 1;
  let maxCol = 0;
  for (const pane of state.extraPanes) {
    if (pane.pos.col > maxCol) {
      maxCol = pane.pos.col;
    }
  }
  return maxCol + 1;
}

export function hasSecondRow(state: Pick<WorkspaceSplitGridState, "extraPanes">): boolean {
  return state.extraPanes.some((pane) => pane.pos.row === 1);
}

export function createEqualColWeights(colCount: number): ReadonlyArray<number> {
  const count = Math.max(1, Math.min(MAX_COLUMNS, Math.floor(colCount)));
  return Array.from({ length: count }, () => 1);
}

function sanitizeColWeights(
  colWeights: ReadonlyArray<number>,
  colCount: number,
): ReadonlyArray<number> {
  if (colWeights.length !== colCount) {
    return createEqualColWeights(colCount);
  }
  return colWeights.map((weight) =>
    Number.isFinite(weight) ? Math.max(MIN_COL_WEIGHT, weight) : 1,
  );
}

/**
 * Deduplicates targets (primary wins), promotes orphan `row: 1` panes, collapses empty columns
 * left, sorts in reading order, and resets `colWeights`/`rowSplit` when topology changes.
 */
export function normalizeGridState(
  state: WorkspaceSplitGridState,
  primaryTarget: WorkspaceSplitTarget | null,
  options?: GridNormalizeOptions,
): WorkspaceSplitGridState {
  const createId = options?.createPaneId ?? defaultCreatePaneId;
  const seenTargets = new Set<string>();
  if (primaryTarget !== null) {
    seenTargets.add(getSplitTargetKey(primaryTarget));
  }

  // Track occupied cells to reject coordinate collisions cleanly (first wins).
  const cellMap = new Map<string, WorkspaceExtraPane>();
  const usedIds = new Set<string>([PRIMARY_PANE_ID]);

  for (const pane of state.extraPanes) {
    const col = Math.floor(pane.pos.col);
    const row: GridRow = pane.pos.row === 1 ? 1 : 0;
    if (!Number.isFinite(col) || col < 0) continue;
    if (col === 0 && row === 0) continue;

    const targetKey = getSplitTargetKey(pane.target);
    if (seenTargets.has(targetKey)) continue;

    const cellKey = `${col}:${row}`;
    if (cellMap.has(cellKey)) continue;

    seenTargets.add(targetKey);
    let id = pane.id;
    if (!id || usedIds.has(id)) {
      id = createId();
    }
    usedIds.add(id);

    cellMap.set(cellKey, {
      id,
      target: pane.target,
      pos: { col, row },
    });
  }

  // Group kept extra panes by column. Column 0 always has primary at (0, 0).
  const byCol = new Map<
    number,
    { top: WorkspaceExtraPane | null; bottom: WorkspaceExtraPane | null }
  >();
  for (const pane of cellMap.values()) {
    const bucket = byCol.get(pane.pos.col) ?? { top: null, bottom: null };
    if (pane.pos.row === 0) {
      bucket.top = pane;
    } else {
      bucket.bottom = pane;
    }
    byCol.set(pane.pos.col, bucket);
  }

  const normalizedExtras: WorkspaceExtraPane[] = [];

  // Column 0 can only hold row 1 (primary owns row 0).
  const col0 = byCol.get(0);
  if (col0?.bottom) {
    normalizedExtras.push({
      ...col0.bottom,
      pos: { col: 0, row: 1 },
    });
  }

  // Compact columns >= 1 left and promote orphan row 1 panes to row 0.
  const otherCols = [...byCol.keys()].filter((c) => c >= 1).sort((a, b) => a - b);
  let nextCol = 1;
  for (const oldCol of otherCols) {
    const bucket = byCol.get(oldCol);
    if (!bucket || (!bucket.top && !bucket.bottom)) continue;
    if (nextCol >= MAX_COLUMNS) break;

    if (bucket.top && bucket.bottom) {
      normalizedExtras.push({ ...bucket.top, pos: { col: nextCol, row: 0 } });
      normalizedExtras.push({ ...bucket.bottom, pos: { col: nextCol, row: 1 } });
    } else if (bucket.top) {
      normalizedExtras.push({ ...bucket.top, pos: { col: nextCol, row: 0 } });
    } else if (bucket.bottom) {
      // Orphan row 1 promotes to row 0.
      normalizedExtras.push({ ...bucket.bottom, pos: { col: nextCol, row: 0 } });
    }
    nextCol += 1;
  }

  normalizedExtras.sort((a, b) => comparePositions(a.pos, b.pos));

  const colCount =
    normalizedExtras.length === 0 ? 1 : Math.max(1, ...normalizedExtras.map((p) => p.pos.col + 1));
  const nextColWeights = sanitizeColWeights(state.colWeights, colCount);
  const hasRow1 = normalizedExtras.some((p) => p.pos.row === 1);
  const nextRowSplit = hasRow1
    ? clampRowSplit(state.rowSplit, options?.hostHeight)
    : DEFAULT_ROW_SPLIT;

  return {
    extraPanes: normalizedExtras,
    colWeights: nextColWeights,
    rowSplit: nextRowSplit,
  };
}

export function getGridPanes(
  state: WorkspaceSplitGridState,
  primaryTarget: WorkspaceSplitTarget,
): ReadonlyArray<WorkspaceGridPane> {
  const sortedExtras = [...state.extraPanes].sort((a, b) => comparePositions(a.pos, b.pos));
  const totalCols = getColumnCount({ extraPanes: sortedExtras });
  const colsWithTwoRows = new Set<number>();
  for (const extra of sortedExtras) {
    if (extra.pos.row === 1) {
      colsWithTwoRows.add(extra.pos.col);
    }
  }

  const panes: WorkspaceGridPane[] = [
    {
      id: PRIMARY_PANE_ID,
      target: primaryTarget,
      paneIndex: 0,
      col: 0,
      row: 0,
      isPrimary: true,
      isLastCol: totalCols === 1,
      isTopRow: true,
      isTopLeft: true,
      isTopRight: totalCols === 1,
      colHasTwoRows: colsWithTwoRows.has(0),
      totalCols,
    },
  ];

  for (let index = 0; index < sortedExtras.length; index += 1) {
    const extra = sortedExtras[index]!;
    const isLastCol = extra.pos.col === totalCols - 1;
    const isTopRow = extra.pos.row === 0;
    panes.push({
      id: extra.id,
      target: extra.target,
      paneIndex: index + 1,
      col: extra.pos.col,
      row: extra.pos.row,
      isPrimary: false,
      isLastCol,
      isTopRow,
      isTopLeft: false,
      isTopRight: isLastCol && isTopRow,
      colHasTwoRows: colsWithTwoRows.has(extra.pos.col),
      totalCols,
    });
  }

  return panes;
}

export function findPaneIndexByTarget(
  state: WorkspaceSplitGridState,
  primaryTarget: WorkspaceSplitTarget,
  target: WorkspaceSplitTarget,
): number {
  const key = getSplitTargetKey(target);
  if (getSplitTargetKey(primaryTarget) === key) {
    return 0;
  }
  const sortedExtras = [...state.extraPanes].sort((a, b) => comparePositions(a.pos, b.pos));
  const idx = sortedExtras.findIndex((pane) => getSplitTargetKey(pane.target) === key);
  return idx === -1 ? -1 : idx + 1;
}

export function findPaneByIdInGrid(
  state: WorkspaceSplitGridState,
  primaryTarget: WorkspaceSplitTarget,
  paneId: string,
): WorkspaceGridPane | null {
  return getGridPanes(state, primaryTarget).find((pane) => pane.id === paneId) ?? null;
}

export function getPaneAtPosition(
  state: WorkspaceSplitGridState,
  primaryTarget: WorkspaceSplitTarget,
  col: number,
  row: GridRow,
): WorkspaceGridPane | null {
  return getGridPanes(state, primaryTarget).find((p) => p.col === col && p.row === row) ?? null;
}

function findFirstUnsplitCol(
  panes: ReadonlyArray<WorkspaceGridPane>,
  totalCols: number,
  startCol = 0,
): number {
  const twoRowCols = new Set<number>();
  for (const pane of panes) {
    if (pane.row === 1) twoRowCols.add(pane.col);
  }
  for (let offset = 0; offset < totalCols; offset += 1) {
    const col = (startCol + offset) % totalCols;
    if (!twoRowCols.has(col)) return col;
  }
  return -1;
}

function toInternalEntries(
  state: WorkspaceSplitGridState,
  primaryTarget: WorkspaceSplitTarget,
): InternalGridEntry[] {
  return getGridPanes(state, primaryTarget).map((pane) => ({
    id: pane.id,
    target: pane.target,
    col: pane.col,
    row: pane.row,
  }));
}

/**
 * Compacts an arbitrary set of grid entries (where columns may have gaps or orphan `row: 1`
 * entries after removing/moving a pane), extracts the resulting `(0, 0)` entry as the new
 * primary target, and normalizes the remaining entries into `WorkspaceSplitGridState`.
 */
function finalizeGridEntries(
  entries: ReadonlyArray<InternalGridEntry>,
  previousState: WorkspaceSplitGridState,
  previousPrimary: WorkspaceSplitTarget,
  focusTargetKey: string,
  options?: GridNormalizeOptions,
): WorkspaceGridMutationResult {
  const createId = options?.createPaneId ?? defaultCreatePaneId;
  const byCol = new Map<
    number,
    { top: InternalGridEntry | null; bottom: InternalGridEntry | null }
  >();
  for (const entry of entries) {
    const bucket = byCol.get(entry.col) ?? { top: null, bottom: null };
    if (entry.row === 0) {
      bucket.top = entry;
    } else {
      bucket.bottom = entry;
    }
    byCol.set(entry.col, bucket);
  }

  const sortedCols = [...byCol.keys()].sort((a, b) => a - b);
  const compacted: InternalGridEntry[] = [];
  let nextCol = 0;
  for (const col of sortedCols) {
    const bucket = byCol.get(col);
    if (!bucket || (!bucket.top && !bucket.bottom)) continue;
    if (nextCol >= MAX_COLUMNS) break;

    if (bucket.top && bucket.bottom) {
      compacted.push({ ...bucket.top, col: nextCol, row: 0 });
      compacted.push({ ...bucket.bottom, col: nextCol, row: 1 });
    } else if (bucket.top) {
      compacted.push({ ...bucket.top, col: nextCol, row: 0 });
    } else if (bucket.bottom) {
      compacted.push({ ...bucket.bottom, col: nextCol, row: 0 });
    }
    nextCol += 1;
  }

  const primaryEntry = compacted.find((e) => e.col === 0 && e.row === 0) ?? compacted[0];
  const nextPrimary = primaryEntry ? primaryEntry.target : previousPrimary;
  const extraPanes: WorkspaceExtraPane[] = compacted
    .filter((e) => !(e.col === 0 && e.row === 0))
    .map((e) => ({
      id: e.id === PRIMARY_PANE_ID ? createId() : e.id,
      target: e.target,
      pos: { col: e.col, row: e.row },
    }));

  const normalized = normalizeGridState(
    {
      extraPanes,
      colWeights: previousState.colWeights,
      rowSplit: previousState.rowSplit,
    },
    nextPrimary,
    { hostHeight: options?.hostHeight, createPaneId: createId },
  );

  const primaryChanged = getSplitTargetKey(nextPrimary) !== getSplitTargetKey(previousPrimary);
  const nextPanes = getGridPanes(normalized, nextPrimary);
  const focusedIdx = nextPanes.findIndex((p) => getSplitTargetKey(p.target) === focusTargetKey);

  return {
    state: normalized,
    primaryTarget: nextPrimary,
    primaryChanged,
    focusedPaneIndex: focusedIdx >= 0 ? focusedIdx : 0,
    changed: true,
  };
}

function normalizeMaxColumns(maxColumns?: number): number {
  if (maxColumns === undefined || !Number.isFinite(maxColumns)) {
    return MAX_COLUMNS;
  }
  return Math.min(MAX_COLUMNS, Math.max(1, Math.floor(maxColumns)));
}

export function openInSplitGrid(
  state: WorkspaceSplitGridState,
  primaryTarget: WorkspaceSplitTarget,
  target: WorkspaceSplitTarget,
  options?: OpenInSplitGridOptions,
): WorkspaceGridMutationResult {
  const createId = options?.createPaneId ?? defaultCreatePaneId;
  const normalized = normalizeGridState(state, primaryTarget, {
    hostHeight: options?.hostHeight,
    createPaneId: createId,
  });
  const effectiveMaxCols = normalizeMaxColumns(options?.maxColumns);
  const placement: SplitOpenPlacement = options?.placement ?? "auto";
  const panes = getGridPanes(normalized, primaryTarget);
  const targetKey = getSplitTargetKey(target);

  // Strict deduplication: if target is already open in any pane, focus that pane instead.
  const existingIndex = findPaneIndexByTarget(normalized, primaryTarget, target);
  if (existingIndex !== -1) {
    return {
      state: normalized,
      primaryTarget,
      primaryChanged: false,
      focusedPaneIndex: existingIndex,
      changed: false,
    };
  }

  const totalCols = getColumnCount(normalized);
  const clampedFocus = Math.max(0, Math.min(options?.focusedPaneIndex ?? 0, panes.length - 1));
  const focusedPane = panes[clampedFocus] ?? panes[0]!;
  const entries = toInternalEntries(normalized, primaryTarget);
  const newEntryId = createId();

  const placeAutoOrRight = (): WorkspaceGridMutationResult => {
    if (totalCols < effectiveMaxCols) {
      entries.push({ id: newEntryId, target, col: totalCols, row: 0 });
      return finalizeGridEntries(entries, normalized, primaryTarget, targetKey, {
        hostHeight: options?.hostHeight,
        createPaneId: createId,
      });
    }
    const unsplitCol = findFirstUnsplitCol(panes, totalCols);
    if (unsplitCol !== -1) {
      entries.push({ id: newEntryId, target, col: unsplitCol, row: 1 });
      return finalizeGridEntries(entries, normalized, primaryTarget, targetKey, {
        hostHeight: options?.hostHeight,
        createPaneId: createId,
      });
    }
    // Grid is completely full: replace the last extra pane (or primary if somehow 0 extras).
    const replaceIdx = entries.length - 1;
    if (replaceIdx >= 0) {
      entries[replaceIdx] = { ...entries[replaceIdx]!, target };
    }
    return finalizeGridEntries(entries, normalized, primaryTarget, targetKey, {
      hostHeight: options?.hostHeight,
      createPaneId: createId,
    });
  };

  if (placement === "auto" || placement === "right" || placement === "insert_right") {
    return placeAutoOrRight();
  }

  if (placement === "below") {
    const focusedCol = focusedPane.col;
    const existingBottom = entries.find((e) => e.col === focusedCol && e.row === 1);
    if (!existingBottom) {
      entries.push({ id: newEntryId, target, col: focusedCol, row: 1 });
    } else {
      const nextUnsplit = findFirstUnsplitCol(panes, totalCols, (focusedCol + 1) % totalCols);
      if (nextUnsplit !== -1) {
        entries.push({ id: newEntryId, target, col: nextUnsplit, row: 1 });
      } else {
        // All columns have 2 rows: replace row 1 of the focused column.
        const idx = entries.findIndex((e) => e.col === focusedCol && e.row === 1);
        if (idx !== -1) {
          entries[idx] = { ...entries[idx]!, target };
        }
      }
    }
    return finalizeGridEntries(entries, normalized, primaryTarget, targetKey, {
      hostHeight: options?.hostHeight,
      createPaneId: createId,
    });
  }

  if (placement === "insert_left") {
    if (totalCols >= effectiveMaxCols) {
      return placeAutoOrRight();
    }
    const shifted = entries.map((entry) => ({
      ...entry,
      id: entry.id === PRIMARY_PANE_ID ? createId() : entry.id,
      col: entry.col + 1,
    }));
    shifted.unshift({ id: PRIMARY_PANE_ID, target, col: 0, row: 0 });
    return finalizeGridEntries(shifted, normalized, primaryTarget, targetKey, {
      hostHeight: options?.hostHeight,
      createPaneId: createId,
    });
  }

  if (placement === "insert_above_primary") {
    const primaryEntry = entries.find((e) => e.col === 0 && e.row === 0)!;
    const existingCol0Bottom = entries.find((e) => e.col === 0 && e.row === 1) ?? null;
    const nextEntries = entries.filter((e) => !(e.col === 0 && (e.row === 0 || e.row === 1)));
    nextEntries.push({ id: PRIMARY_PANE_ID, target, col: 0, row: 0 });
    nextEntries.push({ id: createId(), target: primaryEntry.target, col: 0, row: 1 });
    if (existingCol0Bottom !== null) {
      // Rescue displaced (0, 1) pane if there is free capacity in the grid.
      if (totalCols < effectiveMaxCols) {
        nextEntries.push({ ...existingCol0Bottom, col: totalCols, row: 0 });
      } else {
        const unsplitCol = findFirstUnsplitCol(panes, totalCols);
        if (unsplitCol !== -1 && unsplitCol !== 0) {
          nextEntries.push({ ...existingCol0Bottom, col: unsplitCol, row: 1 });
        }
      }
    }
    return finalizeGridEntries(nextEntries, normalized, primaryTarget, targetKey, {
      hostHeight: options?.hostHeight,
      createPaneId: createId,
    });
  }

  if (placement === "replace") {
    const replaceIdx = entries.findIndex(
      (e) => e.col === focusedPane.col && e.row === focusedPane.row,
    );
    if (replaceIdx !== -1) {
      entries[replaceIdx] = { ...entries[replaceIdx]!, target };
    }
    return finalizeGridEntries(entries, normalized, primaryTarget, targetKey, {
      hostHeight: options?.hostHeight,
      createPaneId: createId,
    });
  }

  // Explicit { col, row } position placement.
  const targetCol = Math.max(0, Math.min(effectiveMaxCols - 1, Math.floor(placement.col)));
  const targetRow: GridRow = placement.row === 1 ? 1 : 0;
  const occupiedIdx = entries.findIndex((e) => e.col === targetCol && e.row === targetRow);
  if (occupiedIdx !== -1) {
    entries[occupiedIdx] = { ...entries[occupiedIdx]!, target };
  } else {
    entries.push({ id: newEntryId, target, col: targetCol, row: targetRow });
  }
  return finalizeGridEntries(entries, normalized, primaryTarget, targetKey, {
    hostHeight: options?.hostHeight,
    createPaneId: createId,
  });
}

/**
 * Non-replacing insertion used by cross-window pane transfers (e.g. "Return to origin window").
 * Prefers restoring near `originSlot` when available and NEVER silently overwrites an existing pane;
 * returns `{ status: "target_full" }` when no free slot exists in the grid.
 */
export function openInSplitGridForTransfer(
  state: WorkspaceSplitGridState,
  primaryTarget: WorkspaceSplitTarget,
  target: WorkspaceSplitTarget,
  options?: OpenInSplitGridForTransferOptions,
): OpenInSplitGridForTransferResult {
  const createId = options?.createPaneId ?? defaultCreatePaneId;
  const normalized = normalizeGridState(state, primaryTarget, {
    hostHeight: options?.hostHeight,
    createPaneId: createId,
  });
  const effectiveMaxCols = normalizeMaxColumns(options?.maxColumns);
  const panes = getGridPanes(normalized, primaryTarget);
  const targetKey = getSplitTargetKey(target);

  const existingIndex = findPaneIndexByTarget(normalized, primaryTarget, target);
  if (existingIndex !== -1) {
    return {
      status: "focused_existing",
      state: normalized,
      primaryTarget,
      primaryChanged: false,
      focusedPaneIndex: existingIndex,
    };
  }

  const totalCols = getColumnCount(normalized);
  const entries = toInternalEntries(normalized, primaryTarget);
  const newEntryId = createId();

  const twoRowCols = new Set<number>();
  for (const pane of panes) {
    if (pane.row === 1) twoRowCols.add(pane.col);
  }

  const finalize = (
    nextEntries: ReadonlyArray<InternalGridEntry>,
  ): OpenInSplitGridForTransferResult => {
    const finalized = finalizeGridEntries(nextEntries, normalized, primaryTarget, targetKey, {
      hostHeight: options?.hostHeight,
      createPaneId: createId,
    });
    return {
      status: "inserted",
      state: finalized.state,
      primaryTarget: finalized.primaryTarget,
      primaryChanged: finalized.primaryChanged,
      focusedPaneIndex: finalized.focusedPaneIndex,
    };
  };

  const originSlot = options?.originSlot;
  if (originSlot !== undefined) {
    const clampedCol = Math.max(0, Math.min(originSlot.col, totalCols));
    // 1. If original slot was row 1 in an existing unsplit column, restore right there.
    if (originSlot.row === 1 && clampedCol < totalCols && !twoRowCols.has(clampedCol)) {
      entries.push({ id: newEntryId, target, col: clampedCol, row: 1 });
      return finalize(entries);
    }
    // 2. If room for another column, insert a column at the original column index (shifting right).
    if (totalCols < effectiveMaxCols) {
      const insertCol = Math.max(0, Math.min(originSlot.col, totalCols));
      const shifted: InternalGridEntry[] = entries.map((entry) =>
        entry.col >= insertCol ? { ...entry, col: entry.col + 1 } : entry,
      );
      shifted.push({ id: newEntryId, target, col: insertCol, row: 0 });
      return finalize(shifted);
    }
    // 3. Columns are at max capacity: look for the nearest unsplit column (searching outward from originCol).
    let nearestUnsplit = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let col = 0; col < totalCols; col += 1) {
      if (twoRowCols.has(col)) continue;
      const dist = Math.abs(col - Math.min(originSlot.col, totalCols - 1));
      if (dist < bestDistance) {
        bestDistance = dist;
        nearestUnsplit = col;
      }
    }
    if (nearestUnsplit !== -1) {
      entries.push({ id: newEntryId, target, col: nearestUnsplit, row: 1 });
      return finalize(entries);
    }
    return { status: "target_full" };
  }

  // No origin slot hint: open a new column on the right if room, else first unsplit column row 1.
  if (totalCols < effectiveMaxCols) {
    entries.push({ id: newEntryId, target, col: totalCols, row: 0 });
    return finalize(entries);
  }
  const unsplitCol = findFirstUnsplitCol(panes, totalCols);
  if (unsplitCol !== -1) {
    entries.push({ id: newEntryId, target, col: unsplitCol, row: 1 });
    return finalize(entries);
  }
  return { status: "target_full" };
}

export function closePaneInGrid(
  state: WorkspaceSplitGridState,
  primaryTarget: WorkspaceSplitTarget,
  paneIndex: number,
  options?: GridNormalizeOptions,
): ClosePaneMutationResult {
  const createId = options?.createPaneId ?? defaultCreatePaneId;
  const normalized = normalizeGridState(state, primaryTarget, {
    hostHeight: options?.hostHeight,
    createPaneId: createId,
  });
  const panes = getGridPanes(normalized, primaryTarget);
  if (panes.length <= 1 || paneIndex < 0 || paneIndex >= panes.length) {
    return {
      state: normalized,
      primaryTarget,
      primaryChanged: false,
      focusedPaneIndex: 0,
      changed: false,
      closedTarget: null,
    };
  }

  if (paneIndex === 0) {
    // Closing primary pane promotes the first extra pane in reading order to primary.
    const promoted = normalized.extraPanes[0]!;
    const remainingExtras = normalized.extraPanes.slice(1);
    const nextState = normalizeGridState(
      {
        extraPanes: remainingExtras,
        colWeights: normalized.colWeights,
        rowSplit: normalized.rowSplit,
      },
      promoted.target,
      { hostHeight: options?.hostHeight, createPaneId: createId },
    );
    return {
      state: nextState,
      primaryTarget: promoted.target,
      primaryChanged: getSplitTargetKey(promoted.target) !== getSplitTargetKey(primaryTarget),
      focusedPaneIndex: 0,
      changed: true,
      closedTarget: primaryTarget,
    };
  }

  const extraIdx = paneIndex - 1;
  const closedPane = normalized.extraPanes[extraIdx]!;
  const remainingExtras = normalized.extraPanes.filter((_, idx) => idx !== extraIdx);
  const nextState = normalizeGridState(
    {
      extraPanes: remainingExtras,
      colWeights: normalized.colWeights,
      rowSplit: normalized.rowSplit,
    },
    primaryTarget,
    { hostHeight: options?.hostHeight, createPaneId: createId },
  );
  const nextPaneCount = nextState.extraPanes.length + 1;
  const nextFocused = Math.min(paneIndex, nextPaneCount - 1);

  return {
    state: nextState,
    primaryTarget,
    primaryChanged: false,
    focusedPaneIndex: nextFocused,
    changed: true,
    closedTarget: closedPane.target,
  };
}

function findAdjacentUnsplitCol(
  panes: ReadonlyArray<WorkspaceGridPane>,
  col: number,
  totalCols: number,
): number {
  const colHasRow1 = (c: number) => panes.some((p) => p.col === c && p.row === 1);
  if (col - 1 >= 0 && !colHasRow1(col - 1)) return col - 1;
  if (col + 1 < totalCols && !colHasRow1(col + 1)) return col + 1;
  return -1;
}

export function movePaneByDirection(
  state: WorkspaceSplitGridState,
  primaryTarget: WorkspaceSplitTarget,
  paneIndex: number,
  direction: SplitPaneMoveDirection,
  maxColumns: number = MAX_COLUMNS,
  options?: GridNormalizeOptions,
): WorkspaceGridMutationResult {
  const createId = options?.createPaneId ?? defaultCreatePaneId;
  const normalized = normalizeGridState(state, primaryTarget, {
    hostHeight: options?.hostHeight,
    createPaneId: createId,
  });
  const panes = getGridPanes(normalized, primaryTarget);
  const noop = (): WorkspaceGridMutationResult => ({
    state: normalized,
    primaryTarget,
    primaryChanged: false,
    focusedPaneIndex: Math.max(0, Math.min(paneIndex, panes.length - 1)),
    changed: false,
  });

  if (panes.length <= 1 || paneIndex < 0 || paneIndex >= panes.length) {
    return noop();
  }

  const effectiveMaxCols = normalizeMaxColumns(maxColumns);
  const source = panes[paneIndex]!;
  const sourceKey = getSplitTargetKey(source.target);
  const totalCols = source.totalCols;
  const entries = toInternalEntries(normalized, primaryTarget);

  const swapCoords = (colA: number, rowA: GridRow, colB: number, rowB: GridRow) => {
    const a = entries.find((e) => e.col === colA && e.row === rowA);
    const b = entries.find((e) => e.col === colB && e.row === rowB);
    if (!a || !b) return noop();
    a.col = colB;
    a.row = rowB;
    b.col = colA;
    b.row = rowA;
    return finalizeGridEntries(entries, normalized, primaryTarget, sourceKey, {
      hostHeight: options?.hostHeight,
      createPaneId: createId,
    });
  };

  switch (direction) {
    case "top_left": {
      if (source.col === 0 && source.row === 0) return noop();
      return swapCoords(source.col, source.row, 0, 0);
    }

    case "bottom_left": {
      if (source.col === 0 && source.row === 1) return noop();
      const occupant = entries.find((e) => e.col === 0 && e.row === 1);
      if (occupant) {
        return swapCoords(source.col, source.row, 0, 1);
      }
      if (source.col === 0 && source.row === 0) {
        // Promote first extra pane to (0, 0) and put primary at (0, 1).
        const firstExtra = panes[1]!;
        const sourceEntry = entries.find((e) => e.col === 0 && e.row === 0)!;
        const promotedEntry = entries.find(
          (e) => e.col === firstExtra.col && e.row === firstExtra.row,
        )!;
        promotedEntry.col = 0;
        promotedEntry.row = 0;
        sourceEntry.col = 0;
        sourceEntry.row = 1;
        return finalizeGridEntries(entries, normalized, primaryTarget, sourceKey, {
          hostHeight: options?.hostHeight,
          createPaneId: createId,
        });
      }
      const sourceEntry = entries.find((e) => e.col === source.col && e.row === source.row)!;
      sourceEntry.col = 0;
      sourceEntry.row = 1;
      return finalizeGridEntries(entries, normalized, primaryTarget, sourceKey, {
        hostHeight: options?.hostHeight,
        createPaneId: createId,
      });
    }

    case "up": {
      if (source.row === 0) return noop();
      return swapCoords(source.col, 1, source.col, 0);
    }

    case "down": {
      if (source.row === 1) return noop();
      if (source.colHasTwoRows) {
        return swapCoords(source.col, 0, source.col, 1);
      }
      const targetCol = findAdjacentUnsplitCol(panes, source.col, totalCols);
      if (targetCol === -1) return noop();
      const sourceEntry = entries.find((e) => e.col === source.col && e.row === 0)!;
      sourceEntry.col = targetCol;
      sourceEntry.row = 1;
      return finalizeGridEntries(entries, normalized, primaryTarget, sourceKey, {
        hostHeight: options?.hostHeight,
        createPaneId: createId,
      });
    }

    case "left": {
      if (source.col === 0) return noop();
      const targetCol = source.col - 1;
      const occupant = entries.find((e) => e.col === targetCol && e.row === source.row);
      if (occupant) {
        return swapCoords(source.col, source.row, targetCol, source.row);
      }
      const sourceEntry = entries.find((e) => e.col === source.col && e.row === source.row)!;
      sourceEntry.col = targetCol;
      return finalizeGridEntries(entries, normalized, primaryTarget, sourceKey, {
        hostHeight: options?.hostHeight,
        createPaneId: createId,
      });
    }

    case "right": {
      if (source.col < totalCols - 1) {
        const targetCol = source.col + 1;
        const occupant = entries.find((e) => e.col === targetCol && e.row === source.row);
        if (occupant) {
          return swapCoords(source.col, source.row, targetCol, source.row);
        }
        const sourceEntry = entries.find((e) => e.col === source.col && e.row === source.row)!;
        sourceEntry.col = targetCol;
        return finalizeGridEntries(entries, normalized, primaryTarget, sourceKey, {
          hostHeight: options?.hostHeight,
          createPaneId: createId,
        });
      }
      if (source.colHasTwoRows && totalCols < effectiveMaxCols) {
        const sourceEntry = entries.find((e) => e.col === source.col && e.row === source.row)!;
        sourceEntry.col = totalCols;
        sourceEntry.row = 0;
        return finalizeGridEntries(entries, normalized, primaryTarget, sourceKey, {
          hostHeight: options?.hostHeight,
          createPaneId: createId,
        });
      }
      return noop();
    }

    case "new_column": {
      if (!source.colHasTwoRows || totalCols >= effectiveMaxCols) {
        return noop();
      }
      const sourceEntry = entries.find((e) => e.col === source.col && e.row === source.row)!;
      sourceEntry.col = totalCols;
      sourceEntry.row = 0;
      return finalizeGridEntries(entries, normalized, primaryTarget, sourceKey, {
        hostHeight: options?.hostHeight,
        createPaneId: createId,
      });
    }
  }
}

export function getAvailableMoveDirections(
  state: WorkspaceSplitGridState,
  primaryTarget: WorkspaceSplitTarget,
  paneIndex: number,
  maxColumns: number = MAX_COLUMNS,
): ReadonlyArray<SplitPaneMoveDirection> {
  const normalized = normalizeGridState(state, primaryTarget);
  const panes = getGridPanes(normalized, primaryTarget);
  if (panes.length <= 1 || paneIndex < 0 || paneIndex >= panes.length) {
    return [];
  }

  const effectiveMaxCols = normalizeMaxColumns(maxColumns);
  const pane = panes[paneIndex]!;
  const totalCols = pane.totalCols;
  const col0HasTwoRows = panes.some((p) => p.col === 0 && p.row === 1);
  const directions: SplitPaneMoveDirection[] = [];

  // "Top left": jumps diagonally or across >= 2 columns straight to (0, 0).
  if (pane.col > 0 && (pane.row === 1 || pane.col >= 2)) {
    directions.push("top_left");
  }

  if (pane.col > 0) {
    directions.push("left");
  }

  if (pane.col < totalCols - 1 || (pane.colHasTwoRows && totalCols < effectiveMaxCols)) {
    directions.push("right");
  }

  if (pane.row === 1) {
    directions.push("up");
  }

  const canMoveDown =
    pane.row === 0 &&
    (pane.colHasTwoRows || findAdjacentUnsplitCol(panes, pane.col, totalCols) !== -1);
  if (canMoveDown) {
    directions.push("down");
  }

  // "Bottom left": jumps to (0, 1) when neither already there nor trivially handled by "left"/"down".
  const canJumpBottomLeft =
    !(pane.col === 0 && pane.row === 1) &&
    !(pane.col === 0 && pane.row === 0) &&
    !(pane.col === 1 && pane.row === 1) &&
    (pane.col >= 2 || (pane.col === 1 && pane.row === 0 && (col0HasTwoRows || pane.colHasTwoRows)));
  if (canJumpBottomLeft) {
    directions.push("bottom_left");
  }

  if (pane.colHasTwoRows && totalCols < effectiveMaxCols) {
    directions.push("new_column");
  }

  return directions;
}

export function computeSplitViewMenuState(
  state: WorkspaceSplitGridState,
  focusedPaneIndex: number,
  maxColumns: number,
  isSecondaryWindow = false,
): SplitViewMenuState {
  const sortedExtras = [...state.extraPanes].sort((a, b) => comparePositions(a.pos, b.pos));
  const split = sortedExtras.length > 0;
  const totalCols = getColumnCount({ extraPanes: sortedExtras });
  const effectiveMaxCols = normalizeMaxColumns(maxColumns);
  const clampedFocus = Math.max(0, Math.min(focusedPaneIndex, sortedExtras.length));
  const focusedPos: WorkspaceGridPosition =
    clampedFocus === 0 ? { col: 0, row: 0 } : sortedExtras[clampedFocus - 1]!.pos;

  const twoRowCols = new Set<number>();
  for (const extra of sortedExtras) {
    if (extra.pos.row === 1) twoRowCols.add(extra.pos.col);
  }
  const focusedColHasTwoRows = twoRowCols.has(focusedPos.col);

  const canSplitRight = totalCols < effectiveMaxCols;
  const canSplitBelow = !focusedColHasTwoRows;

  if (!split) {
    return {
      split: false,
      canSplitRight,
      canSplitBelow,
      moveLeft: false,
      moveRight: false,
      moveUp: false,
      moveDown: false,
      isSecondaryWindow,
    };
  }

  const hasAdjacentUnsplit =
    (focusedPos.col - 1 >= 0 && !twoRowCols.has(focusedPos.col - 1)) ||
    (focusedPos.col + 1 < totalCols && !twoRowCols.has(focusedPos.col + 1));

  return {
    split: true,
    canSplitRight,
    canSplitBelow,
    moveLeft: focusedPos.col > 0,
    moveRight:
      focusedPos.col < totalCols - 1 || (focusedColHasTwoRows && totalCols < effectiveMaxCols),
    moveUp: focusedPos.row === 1,
    moveDown: focusedPos.row === 0 && (focusedColHasTwoRows || hasAdjacentUnsplit),
    isSecondaryWindow,
  };
}

export function applyPaneDrop(
  state: WorkspaceSplitGridState,
  primaryTarget: WorkspaceSplitTarget,
  sourcePaneIndex: number,
  dropTarget: PaneDropAction | PaneDropHit,
  options?: GridNormalizeOptions & {
    readonly maxColumns?: number | undefined;
    readonly focusedPaneIndex?: number | undefined;
  },
): WorkspaceGridMutationResult {
  const action: PaneDropAction = "action" in dropTarget ? dropTarget.action : dropTarget;
  const createId = options?.createPaneId ?? defaultCreatePaneId;
  const normalized = normalizeGridState(state, primaryTarget, {
    hostHeight: options?.hostHeight,
    createPaneId: createId,
  });
  const panes = getGridPanes(normalized, primaryTarget);
  const noop = (): WorkspaceGridMutationResult => {
    const fallbackFocus = options?.focusedPaneIndex ?? sourcePaneIndex;
    return {
      state: normalized,
      primaryTarget,
      primaryChanged: false,
      focusedPaneIndex: Math.max(0, Math.min(Math.floor(fallbackFocus), panes.length - 1)),
      changed: false,
    };
  };

  if (panes.length <= 1 || sourcePaneIndex < 0 || sourcePaneIndex >= panes.length) {
    return noop();
  }

  const effectiveMaxCols = normalizeMaxColumns(options?.maxColumns);
  const source = panes[sourcePaneIndex]!;
  const sourceKey = getSplitTargetKey(source.target);
  const totalCols = source.totalCols;
  const entries = toInternalEntries(normalized, primaryTarget);

  switch (action.type) {
    case "swap": {
      if (
        action.targetPaneIndex === sourcePaneIndex ||
        action.targetPaneIndex < 0 ||
        action.targetPaneIndex >= panes.length
      ) {
        return noop();
      }
      const target = panes[action.targetPaneIndex]!;
      const sourceEntry = entries.find((e) => e.col === source.col && e.row === source.row)!;
      const targetEntry = entries.find((e) => e.col === target.col && e.row === target.row)!;
      sourceEntry.col = target.col;
      sourceEntry.row = target.row;
      targetEntry.col = source.col;
      targetEntry.row = source.row;
      return finalizeGridEntries(entries, normalized, primaryTarget, sourceKey, {
        hostHeight: options?.hostHeight,
        createPaneId: createId,
      });
    }

    case "insert_left": {
      const canInsert = source.colHasTwoRows ? totalCols < effectiveMaxCols : source.col > 0;
      if (!canInsert) return noop();
      const remaining = entries.filter((e) => !(e.col === source.col && e.row === source.row));
      // Promote any orphan row 1 in source's original column before shifting columns right.
      for (const entry of remaining) {
        if (entry.col === source.col && entry.row === 1 && source.row === 0) {
          entry.row = 0;
        }
      }
      const shifted = remaining.map((entry) => ({
        ...entry,
        id: entry.id === PRIMARY_PANE_ID ? createId() : entry.id,
        col: entry.col + 1,
      }));
      shifted.unshift({
        id: PRIMARY_PANE_ID,
        target: source.target,
        col: 0,
        row: 0,
      });
      return finalizeGridEntries(shifted, normalized, primaryTarget, sourceKey, {
        hostHeight: options?.hostHeight,
        createPaneId: createId,
      });
    }

    case "insert_right": {
      const canInsert = source.colHasTwoRows
        ? totalCols < effectiveMaxCols
        : source.col < totalCols - 1;
      if (!canInsert) return noop();
      const sourceEntry = entries.find((e) => e.col === source.col && e.row === source.row)!;
      sourceEntry.col = totalCols;
      sourceEntry.row = 0;
      return finalizeGridEntries(entries, normalized, primaryTarget, sourceKey, {
        hostHeight: options?.hostHeight,
        createPaneId: createId,
      });
    }

    case "insert_above": {
      const targetCol = action.col;
      const occupantTop = entries.find((e) => e.col === targetCol && e.row === 0);
      const occupantBottom = entries.find((e) => e.col === targetCol && e.row === 1);
      if (!occupantTop || occupantBottom) return noop();
      if (targetCol === source.col && source.row === 0) return noop();
      const sourceEntry = entries.find((e) => e.col === source.col && e.row === source.row)!;
      occupantTop.row = 1;
      sourceEntry.col = targetCol;
      sourceEntry.row = 0;
      return finalizeGridEntries(entries, normalized, primaryTarget, sourceKey, {
        hostHeight: options?.hostHeight,
        createPaneId: createId,
      });
    }

    case "split_below": {
      const targetCol = action.col;
      const occupantTop = entries.find((e) => e.col === targetCol && e.row === 0);
      const occupantBottom = entries.find((e) => e.col === targetCol && e.row === 1);
      if (!occupantTop || occupantBottom) return noop();
      if (targetCol === source.col && source.row === 0) return noop();
      const sourceEntry = entries.find((e) => e.col === source.col && e.row === source.row)!;
      sourceEntry.col = targetCol;
      sourceEntry.row = 1;
      return finalizeGridEntries(entries, normalized, primaryTarget, sourceKey, {
        hostHeight: options?.hostHeight,
        createPaneId: createId,
      });
    }
  }
}

export function applySidebarDrop(
  state: WorkspaceSplitGridState,
  primaryTarget: WorkspaceSplitTarget,
  target: WorkspaceSplitTarget,
  dropTarget: SidebarDropAction | SidebarDropHit,
  options?: GridNormalizeOptions & {
    readonly maxColumns?: number | undefined;
    readonly focusedPaneIndex?: number | undefined;
  },
): WorkspaceGridMutationResult {
  if ("isHint" in dropTarget && dropTarget.isHint) {
    const normalized = normalizeGridState(state, primaryTarget, {
      hostHeight: options?.hostHeight,
      createPaneId: options?.createPaneId,
    });
    const paneCount = normalized.extraPanes.length + 1;
    const preservedFocus =
      options?.focusedPaneIndex !== undefined
        ? Math.max(0, Math.min(Math.floor(options.focusedPaneIndex), paneCount - 1))
        : 0;
    return {
      state: normalized,
      primaryTarget,
      primaryChanged: false,
      focusedPaneIndex: preservedFocus,
      changed: false,
    };
  }
  const action: SidebarDropAction = "action" in dropTarget ? dropTarget.action : dropTarget;
  switch (action.type) {
    case "insert_left":
      return openInSplitGrid(state, primaryTarget, target, {
        ...options,
        placement: "insert_left",
      });
    case "insert_right":
      return openInSplitGrid(state, primaryTarget, target, {
        ...options,
        placement: "insert_right",
      });
    case "insert_above_primary":
      return openInSplitGrid(state, primaryTarget, target, {
        ...options,
        placement: "insert_above_primary",
      });
    case "split_cell":
    case "open_here":
      return openInSplitGrid(state, primaryTarget, target, {
        ...options,
        placement: { col: action.col, row: action.row },
      });
  }
}

export function focusNextPaneIndex(paneCount: number, focusedIndex: number): number {
  if (paneCount <= 1) return 0;
  const normalized = ((focusedIndex % paneCount) + paneCount) % paneCount;
  return (normalized + 1) % paneCount;
}

export function focusPrevPaneIndex(paneCount: number, focusedIndex: number): number {
  if (paneCount <= 1) return 0;
  const normalized = ((focusedIndex % paneCount) + paneCount) % paneCount;
  return (normalized - 1 + paneCount) % paneCount;
}

export function focusPaneInDirection(
  panes: ReadonlyArray<WorkspaceGridPane>,
  focusedIndex: number,
  direction: SplitFocusDirection,
): number {
  if (panes.length <= 1) return 0;
  const clamped = Math.max(0, Math.min(focusedIndex, panes.length - 1));
  const current = panes[clamped] ?? panes[0]!;

  switch (direction) {
    case "up": {
      if (current.row === 0) return current.paneIndex;
      const above = panes.find((p) => p.col === current.col && p.row === 0);
      return above ? above.paneIndex : current.paneIndex;
    }
    case "down": {
      if (current.row === 1) return current.paneIndex;
      const below = panes.find((p) => p.col === current.col && p.row === 1);
      return below ? below.paneIndex : current.paneIndex;
    }
    case "left": {
      if (current.col === 0) return current.paneIndex;
      const sameRow = panes.find((p) => p.col === current.col - 1 && p.row === current.row);
      if (sameRow) return sameRow.paneIndex;
      const topFallback = panes.find((p) => p.col === current.col - 1 && p.row === 0);
      return topFallback ? topFallback.paneIndex : current.paneIndex;
    }
    case "right": {
      if (current.col >= current.totalCols - 1) return current.paneIndex;
      const sameRow = panes.find((p) => p.col === current.col + 1 && p.row === current.row);
      if (sameRow) return sameRow.paneIndex;
      const topFallback = panes.find((p) => p.col === current.col + 1 && p.row === 0);
      return topFallback ? topFallback.paneIndex : current.paneIndex;
    }
  }
}

export function computeColResizeWeights(
  colWeights: ReadonlyArray<number>,
  colIndex: number,
  deltaPx: number,
  hostWidth: number,
  options?: {
    readonly symmetric?: boolean | undefined;
    readonly minColWidthPx?: number | undefined;
  },
): ReadonlyArray<number> {
  const n = colWeights.length;
  if (
    n < 2 ||
    colIndex < 0 ||
    colIndex >= n - 1 ||
    !Number.isFinite(hostWidth) ||
    hostWidth <= 0 ||
    !Number.isFinite(deltaPx)
  ) {
    return [...colWeights];
  }

  const sanitized = colWeights.map((w) => (Number.isFinite(w) ? Math.max(MIN_COL_WEIGHT, w) : 1));
  const totalWeight = sanitized.reduce((sum, w) => sum + w, 0);
  if (totalWeight <= 0) {
    return createEqualColWeights(n);
  }

  const widths = sanitized.map((w) => (w / totalWeight) * hostWidth);
  const requestedMin = options?.minColWidthPx ?? MIN_COLUMN_WIDTH_PX;
  const minColPx = Math.min(requestedMin, hostWidth / n);

  const mirrorIndex = n - 2 - colIndex;
  const useSymmetric = options?.symmetric === true && n >= 3 && mirrorIndex !== colIndex;

  let nextWidths: number[];
  if (useSymmetric) {
    const coeffs = Array.from({ length: n }, () => 0);
    coeffs[colIndex] = (coeffs[colIndex] ?? 0) + 1;
    coeffs[colIndex + 1] = (coeffs[colIndex + 1] ?? 0) - 1;
    coeffs[mirrorIndex] = (coeffs[mirrorIndex] ?? 0) - 1;
    coeffs[mirrorIndex + 1] = (coeffs[mirrorIndex + 1] ?? 0) + 1;

    let minDelta = -Infinity;
    let maxDelta = Infinity;
    for (let i = 0; i < n; i += 1) {
      const coeff = coeffs[i]!;
      if (coeff === 0) continue;
      if (coeff > 0) {
        minDelta = Math.max(minDelta, (minColPx - widths[i]!) / coeff);
      } else {
        maxDelta = Math.min(maxDelta, (widths[i]! - minColPx) / -coeff);
      }
    }
    const clampedDelta = minDelta > maxDelta ? 0 : Math.min(maxDelta, Math.max(minDelta, deltaPx));
    nextWidths = widths.map((w, i) => w + coeffs[i]! * clampedDelta);
  } else {
    const leftIdx = colIndex;
    const rightIdx = colIndex + 1;
    const pairWidth = widths[leftIdx]! + widths[rightIdx]!;
    const effectiveMin = Math.min(minColPx, pairWidth / 2);
    const nextLeft = Math.min(
      pairWidth - effectiveMin,
      Math.max(effectiveMin, widths[leftIdx]! + deltaPx),
    );
    const nextRight = pairWidth - nextLeft;
    nextWidths = [...widths];
    nextWidths[leftIdx] = nextLeft;
    nextWidths[rightIdx] = nextRight;
  }

  return nextWidths.map((w) => Math.max(MIN_COL_WEIGHT, (w / hostWidth) * totalWeight));
}

function formatTrackWeight(weight: number): string {
  const safe = Number.isFinite(weight) ? Math.max(MIN_COL_WEIGHT, weight) : 1;
  return `${Number(safe.toFixed(4))}fr`;
}

/**
 * Formats column weights into safe CSS Grid `grid-template-columns` tracks (`minmax(0, wfr)`),
 * preventing wide content from blowing out column proportions.
 */
export function formatColumnTracks(colWeights: ReadonlyArray<number>): string {
  if (colWeights.length === 0) {
    return "minmax(0, 1fr)";
  }
  return colWeights.map((w) => `minmax(0, ${formatTrackWeight(w)})`).join(" ");
}

/**
 * Formats row tracks for CSS Grid `grid-template-rows`.
 */
export function formatRowTracks(
  rowSplit: number,
  hasTwoRows: boolean,
  hostHeight?: number,
): string {
  if (!hasTwoRows) {
    return "minmax(0, 1fr)";
  }
  const clamped = clampRowSplit(rowSplit, hostHeight);
  return `minmax(0, ${Number((clamped * 100).toFixed(4))}%) minmax(0, 1fr)`;
}

function resolveColumnRects(
  hostRect: WorkspaceRect,
  colRects: ReadonlyArray<WorkspaceRect>,
  totalCols: number,
): ReadonlyArray<WorkspaceRect> {
  if (
    colRects.length === totalCols &&
    colRects.every((r) => Number.isFinite(r.width) && r.width > 0)
  ) {
    return colRects;
  }
  const colWidth = hostRect.width / totalCols;
  return Array.from({ length: totalCols }, (_, i) => ({
    left: hostRect.left + i * colWidth,
    top: hostRect.top,
    width: colWidth,
    height: hostRect.height,
  }));
}

function findColumnIndexForX(colRects: ReadonlyArray<WorkspaceRect>, x: number): number {
  for (let i = 0; i < colRects.length; i += 1) {
    const rect = colRects[i]!;
    if (x < rect.left + rect.width || i === colRects.length - 1) {
      return i;
    }
  }
  return Math.max(0, colRects.length - 1);
}

function toHostRelativeRect(
  hostRect: WorkspaceRect,
  left: number,
  top: number,
  width: number,
  height: number,
): WorkspaceRect {
  return {
    left: left - hostRect.left,
    top: top - hostRect.top,
    width,
    height,
  };
}

function isPointInsideRect(point: WorkspacePoint, rect: WorkspaceRect): boolean {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    point.x >= rect.left &&
    point.x <= rect.left + rect.width &&
    point.y >= rect.top &&
    point.y <= rect.top + rect.height
  );
}

/**
 * Hit-tests a sidebar drag point against the split host and returns host-relative overlay bounds.
 * Enforces the 16px deadzone hint, top-25% primary insert, outer column edges, and cell split fallback.
 */
export function hitTestSidebarDrop(
  point: WorkspacePoint,
  hostRect: WorkspaceRect,
  panes: ReadonlyArray<WorkspaceGridPane>,
  colRects: ReadonlyArray<WorkspaceRect>,
  rowSplit: number,
  maxColumns: number,
): SidebarDropHit | null {
  if (!isPointInsideRect(point, hostRect) || panes.length === 0) {
    return null;
  }

  const totalCols = Math.max(1, panes[0]!.totalCols);
  const effectiveMaxCols = normalizeMaxColumns(maxColumns);
  const canAddColumn = totalCols < effectiveMaxCols;
  const resolvedCols = resolveColumnRects(hostRect, colRects, totalCols);
  const colIdx = findColumnIndexForX(resolvedCols, point.x);
  const colRect = resolvedCols[colIdx]!;

  const relX = point.x - hostRect.left;
  const isHint = relX < SIDEBAR_DRAG_DEADZONE_PX;
  const colRelX = Math.max(0, Math.min(1, (point.x - colRect.left) / colRect.width));
  const colRelY = Math.max(0, Math.min(1, (point.y - hostRect.top) / hostRect.height));

  const topPane = panes.find((p) => p.col === colIdx && p.row === 0) ?? null;
  const bottomPane = panes.find((p) => p.col === colIdx && p.row === 1) ?? null;
  const colHasTwoRows = bottomPane !== null;
  const effectiveRowSplit = clampRowSplit(rowSplit, hostRect.height);

  const leftFrac = totalCols === 1 ? 0.5 : 1 / 3;
  const rightFrac = 0.5;
  const topFrac = 0.25;

  const inLeft = colIdx === 0 && canAddColumn && colRelX < leftFrac;
  const inRight = colIdx === totalCols - 1 && canAddColumn && 1 - colRelX <= rightFrac;
  const inTop = colIdx === 0 && !colHasTwoRows && colRelY < topFrac;

  const dLeft = inLeft ? colRelX / leftFrac : Infinity;
  const dRight = inRight ? (1 - colRelX) / rightFrac : Infinity;
  const dTop = inTop ? colRelY / topFrac : Infinity;

  const newColWidth = Math.min(colRect.width, hostRect.width / (totalCols + 1));

  if (inTop && dTop < dLeft && dTop < dRight) {
    return {
      rect: toHostRelativeRect(
        hostRect,
        colRect.left,
        hostRect.top,
        colRect.width,
        hostRect.height * effectiveRowSplit,
      ),
      kind: "split_view",
      isHint,
      onExistingPane: false,
      action: { type: "insert_above_primary" },
    };
  }

  if (inLeft && dLeft <= dRight) {
    return {
      rect: toHostRelativeRect(hostRect, hostRect.left, hostRect.top, newColWidth, hostRect.height),
      kind: "split_view",
      isHint,
      onExistingPane: false,
      action: { type: "insert_left" },
    };
  }

  if (inRight) {
    return {
      rect: toHostRelativeRect(
        hostRect,
        hostRect.left + hostRect.width - newColWidth,
        hostRect.top,
        newColWidth,
        hostRect.height,
      ),
      kind: "split_view",
      isHint,
      onExistingPane: false,
      action: { type: "insert_right" },
    };
  }

  const splitY = hostRect.top + hostRect.height * effectiveRowSplit;
  const row: GridRow = point.y < splitY ? 0 : 1;

  if (row === 0 && topPane) {
    const height = colHasTwoRows ? hostRect.height * effectiveRowSplit : hostRect.height;
    return {
      rect: toHostRelativeRect(hostRect, colRect.left, hostRect.top, colRect.width, height),
      kind: "open_here",
      isHint,
      onExistingPane: true,
      action: {
        type: "open_here",
        col: colIdx,
        row: 0,
        targetPaneIndex: topPane.paneIndex,
      },
    };
  }

  const bottomTop = hostRect.top + hostRect.height * effectiveRowSplit;
  const bottomHeight = hostRect.height * (1 - effectiveRowSplit);

  if (bottomPane) {
    return {
      rect: toHostRelativeRect(hostRect, colRect.left, bottomTop, colRect.width, bottomHeight),
      kind: "open_here",
      isHint,
      onExistingPane: true,
      action: {
        type: "open_here",
        col: colIdx,
        row: 1,
        targetPaneIndex: bottomPane.paneIndex,
      },
    };
  }

  return {
    rect: toHostRelativeRect(hostRect, colRect.left, bottomTop, colRect.width, bottomHeight),
    kind: "split_view",
    isHint,
    onExistingPane: false,
    action: { type: "split_cell", col: colIdx, row: 1 },
  };
}

/**
 * Hit-tests an existing pane drag against the split host and returns host-relative overlay bounds.
 * Uses outer-25% column edges, 3-band single-row zones with corner tie-breaking, and null self-drop.
 */
export function hitTestPaneDrop(
  point: WorkspacePoint,
  hostRect: WorkspaceRect,
  sourcePaneIndex: number,
  panes: ReadonlyArray<WorkspaceGridPane>,
  colRects: ReadonlyArray<WorkspaceRect>,
  rowSplit: number,
  maxColumns: number,
): PaneDropHit | null {
  if (!isPointInsideRect(point, hostRect) || panes.length <= 1) {
    return null;
  }

  const sourcePane = panes.find((p) => p.paneIndex === sourcePaneIndex);
  if (!sourcePane) return null;

  const totalCols = Math.max(1, panes[0]!.totalCols);
  const effectiveMaxCols = normalizeMaxColumns(maxColumns);
  const resolvedCols = resolveColumnRects(hostRect, colRects, totalCols);
  const colIdx = findColumnIndexForX(resolvedCols, point.x);
  const colRect = resolvedCols[colIdx]!;

  const colRelX = Math.max(0, Math.min(1, (point.x - colRect.left) / colRect.width));
  const colRelY = Math.max(0, Math.min(1, (point.y - hostRect.top) / hostRect.height));

  const topPane = panes.find((p) => p.col === colIdx && p.row === 0) ?? null;
  const bottomPane = panes.find((p) => p.col === colIdx && p.row === 1) ?? null;
  const colHasTwoRows = bottomPane !== null;
  const effectiveRowSplit = clampRowSplit(rowSplit, hostRect.height);

  const canInsertLeft = sourcePane.colHasTwoRows
    ? totalCols < effectiveMaxCols
    : sourcePane.col > 0;
  const canInsertRight = sourcePane.colHasTwoRows
    ? totalCols < effectiveMaxCols
    : sourcePane.col < totalCols - 1;

  const EDGE_FRAC = 0.25;
  const BAND_FRAC = 1 / 3;

  const inOuterLeft = colIdx === 0 && canInsertLeft && colRelX < EDGE_FRAC;
  const inOuterRight = colIdx === totalCols - 1 && canInsertRight && 1 - colRelX < EDGE_FRAC;
  const hNormLeft = inOuterLeft ? colRelX / EDGE_FRAC : Infinity;
  const hNormRight = inOuterRight ? (1 - colRelX) / EDGE_FRAC : Infinity;
  const inOuterEdge = inOuterLeft || inOuterRight;
  const hNorm = Math.min(hNormLeft, hNormRight);

  const outerColPreviewWidth = Math.min(
    colRect.width * 0.5,
    hostRect.width / Math.max(2, sourcePane.colHasTwoRows ? totalCols + 1 : totalCols),
  );

  const makeOuterHit = (): PaneDropHit => {
    if (inOuterLeft && hNormLeft <= hNormRight) {
      return {
        rect: toHostRelativeRect(
          hostRect,
          hostRect.left,
          hostRect.top,
          outerColPreviewWidth,
          hostRect.height,
        ),
        kind: "move_here",
        onExistingPane: false,
        action: { type: "insert_left" },
      };
    }
    return {
      rect: toHostRelativeRect(
        hostRect,
        hostRect.left + hostRect.width - outerColPreviewWidth,
        hostRect.top,
        outerColPreviewWidth,
        hostRect.height,
      ),
      kind: "move_here",
      onExistingPane: false,
      action: { type: "insert_right" },
    };
  };

  if (colHasTwoRows) {
    if (inOuterEdge) {
      return makeOuterHit();
    }
    const targetPane = colRelY < effectiveRowSplit ? topPane : bottomPane;
    if (!targetPane || targetPane.paneIndex === sourcePaneIndex) {
      return null;
    }
    const cellTop =
      targetPane.row === 0 ? hostRect.top : hostRect.top + hostRect.height * effectiveRowSplit;
    const cellHeight =
      targetPane.row === 0
        ? hostRect.height * effectiveRowSplit
        : hostRect.height * (1 - effectiveRowSplit);
    return {
      rect: toHostRelativeRect(hostRect, colRect.left, cellTop, colRect.width, cellHeight),
      kind: "swap",
      onExistingPane: true,
      action: { type: "swap", targetPaneIndex: targetPane.paneIndex },
    };
  }

  // Single-row column: top 33.3% = insert_above, middle 33.3% = swap, bottom 33.3% = split_below.
  const isOwnSingleRowCol = topPane !== null && topPane.paneIndex === sourcePaneIndex;
  const inTopBand = colRelY < BAND_FRAC;
  const inBottomBand = colRelY > 1 - BAND_FRAC;

  if (inOuterEdge) {
    if (isOwnSingleRowCol) {
      return makeOuterHit();
    }
    if (inTopBand) {
      const vNorm = colRelY / BAND_FRAC;
      if (vNorm <= hNorm) {
        return {
          rect: toHostRelativeRect(
            hostRect,
            colRect.left,
            hostRect.top,
            colRect.width,
            hostRect.height * effectiveRowSplit,
          ),
          kind: "move_here",
          onExistingPane: false,
          action: { type: "insert_above", col: colIdx },
        };
      }
      return makeOuterHit();
    }
    if (inBottomBand) {
      const vNorm = (1 - colRelY) / BAND_FRAC;
      if (vNorm <= hNorm) {
        return {
          rect: toHostRelativeRect(
            hostRect,
            colRect.left,
            hostRect.top + hostRect.height * effectiveRowSplit,
            colRect.width,
            hostRect.height * (1 - effectiveRowSplit),
          ),
          kind: "move_here",
          onExistingPane: false,
          action: { type: "split_below", col: colIdx },
        };
      }
      return makeOuterHit();
    }
    return makeOuterHit();
  }

  if (isOwnSingleRowCol || !topPane) {
    return null;
  }

  if (inTopBand) {
    return {
      rect: toHostRelativeRect(
        hostRect,
        colRect.left,
        hostRect.top,
        colRect.width,
        hostRect.height * effectiveRowSplit,
      ),
      kind: "move_here",
      onExistingPane: false,
      action: { type: "insert_above", col: colIdx },
    };
  }

  if (inBottomBand) {
    return {
      rect: toHostRelativeRect(
        hostRect,
        colRect.left,
        hostRect.top + hostRect.height * effectiveRowSplit,
        colRect.width,
        hostRect.height * (1 - effectiveRowSplit),
      ),
      kind: "move_here",
      onExistingPane: false,
      action: { type: "split_below", col: colIdx },
    };
  }

  return {
    rect: toHostRelativeRect(hostRect, colRect.left, hostRect.top, colRect.width, hostRect.height),
    kind: "swap",
    onExistingPane: true,
    action: { type: "swap", targetPaneIndex: topPane.paneIndex },
  };
}

export function isPointOutsideWindow(
  clientX: number,
  clientY: number,
  viewportWidth: number,
  viewportHeight: number,
): boolean {
  return clientX < 0 || clientY < 0 || clientX >= viewportWidth || clientY >= viewportHeight;
}
