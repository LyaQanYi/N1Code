import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { DraftId } from "./composerDraftStore";
import {
  applyPaneDrop,
  applySidebarDrop,
  clampRowSplit,
  closePaneInGrid,
  computeColResizeWeights,
  computeMaxColumns,
  computeSplitViewMenuState,
  createEmptyGridState,
  DEFAULT_ROW_SPLIT,
  findPaneIndexByTarget,
  focusNextPaneIndex,
  focusPaneInDirection,
  focusPrevPaneIndex,
  formatColumnTracks,
  formatRowTracks,
  getAvailableMoveDirections,
  getGridPanes,
  getSplitTargetKey,
  hitTestPaneDrop,
  hitTestSidebarDrop,
  isPointOutsideWindow,
  isValidWorkspaceSplitGridState,
  MAX_COLUMNS,
  MIN_COLUMN_WIDTH_PX,
  movePaneByDirection,
  normalizeGridState,
  openInSplitGrid,
  PRIMARY_PANE_ID,
  threadRouteTargetToPath,
  type WorkspaceRect,
  type WorkspaceSplitGridState,
  type WorkspaceSplitTarget,
} from "./workspaceSplitLayout";

const serverTarget = (threadId: string, environmentId = "local"): WorkspaceSplitTarget => ({
  kind: "server",
  threadRef: {
    environmentId: environmentId as EnvironmentId,
    threadId: threadId as ThreadId,
  },
});

const draftTarget = (draftId: string): WorkspaceSplitTarget => ({
  kind: "draft",
  draftId: draftId as DraftId,
});

function makeIdGenerator() {
  let n = 1;
  return () => `p-${n++}`;
}

describe("workspaceSplitLayout", () => {
  describe("grid limits, clamping, and track formatting", () => {
    it("computes dynamic max columns using 280px per column clamped to [1, 5]", () => {
      expect(computeMaxColumns(0)).toBe(1);
      expect(computeMaxColumns(-100)).toBe(1);
      expect(computeMaxColumns(Number.NaN)).toBe(1);
      expect(computeMaxColumns(279)).toBe(1);
      expect(computeMaxColumns(559)).toBe(1);
      expect(computeMaxColumns(560)).toBe(2);
      expect(computeMaxColumns(839)).toBe(2);
      expect(computeMaxColumns(840)).toBe(3);
      expect(computeMaxColumns(1120)).toBe(4);
      expect(computeMaxColumns(1400)).toBe(5);
      expect(computeMaxColumns(3600)).toBe(MAX_COLUMNS);
    });

    it("clamps rowSplit with 220px floor and locks to 0.5 on short hosts", () => {
      expect(clampRowSplit(Number.NaN, 1000)).toBe(DEFAULT_ROW_SPLIT);
      expect(clampRowSplit(0.05)).toBe(0.15);
      expect(clampRowSplit(0.95)).toBe(0.85);
      // Host <= 440px cannot fit two 220px rows -> locked to 0.5
      expect(clampRowSplit(0.2, 400)).toBe(0.5);
      expect(clampRowSplit(0.8, 440)).toBe(0.5);
      // Host 880px -> 220/880 = 0.25 -> [0.25, 0.75]
      expect(clampRowSplit(0.1, 880)).toBeCloseTo(0.25);
      expect(clampRowSplit(0.9, 880)).toBeCloseTo(0.75);
      expect(clampRowSplit(0.52, 880)).toBeCloseTo(0.52);
      // Host 3000px -> 220/3000 = 0.0733 < 0.15 -> [0.15, 0.85]
      expect(clampRowSplit(0.05, 3000)).toBe(0.15);
      expect(clampRowSplit(0.95, 3000)).toBe(0.85);
    });

    it("formats safe CSS grid tracks and URL paths", () => {
      expect(formatColumnTracks([])).toBe("minmax(0, 1fr)");
      expect(formatColumnTracks([1, 1])).toBe("minmax(0, 1fr) minmax(0, 1fr)");
      expect(formatColumnTracks([1.5, 0.5, 1])).toBe(
        "minmax(0, 1.5fr) minmax(0, 0.5fr) minmax(0, 1fr)",
      );
      expect(formatRowTracks(0.4, false)).toBe("minmax(0, 1fr)");
      expect(formatRowTracks(0.4, true, 1000)).toBe("minmax(0, 40%) minmax(0, 1fr)");

      expect(threadRouteTargetToPath(serverTarget("thread/1", "env 1"))).toBe(
        "/env%201/thread%2F1",
      );
      expect(threadRouteTargetToPath(draftTarget("draft-1"))).toBe("/draft/draft-1");
    });
  });

  describe("normalization and strict deduplication", () => {
    it("collapses empty columns left, promotes orphan row 1, strips (0,0), and deduplicates targets", () => {
      const primary = serverTarget("t-1");
      const raw: WorkspaceSplitGridState = {
        extraPanes: [
          { id: "bad-00", target: serverTarget("t-bad"), pos: { col: 0, row: 0 } },
          { id: "dup-primary", target: serverTarget("t-1"), pos: { col: 1, row: 0 } },
          { id: "orphan-col1", target: serverTarget("t-2"), pos: { col: 1, row: 1 } },
          { id: "dup-extra", target: serverTarget("t-2"), pos: { col: 2, row: 0 } },
          // Column 2 becomes empty -> col 3 collapses to col 2
          { id: "col3-bottom", target: serverTarget("t-3"), pos: { col: 3, row: 1 } },
        ],
        colWeights: [2, 1, 1, 1],
        rowSplit: 0.35,
      };

      const normalized = normalizeGridState(raw, primary);
      expect(normalized.extraPanes).toEqual([
        { id: "orphan-col1", target: serverTarget("t-2"), pos: { col: 1, row: 0 } },
        { id: "col3-bottom", target: serverTarget("t-3"), pos: { col: 2, row: 0 } },
      ]);
      // Column count changed from 4 weights -> 3 cols => reset to equal 1s
      expect(normalized.colWeights).toEqual([1, 1, 1]);
      // No row === 1 remains => rowSplit resets to 0.5
      expect(normalized.rowSplit).toBe(0.5);
    });

    it("preserves colWeights and rowSplit when column count and row 1 presence stay intact", () => {
      const primary = serverTarget("t-1");
      const state: WorkspaceSplitGridState = {
        extraPanes: [
          { id: "p-2", target: serverTarget("t-2"), pos: { col: 1, row: 0 } },
          { id: "p-1", target: serverTarget("t-3"), pos: { col: 0, row: 1 } },
        ],
        colWeights: [1.4, 0.6],
        rowSplit: 0.42,
      };
      const normalized = normalizeGridState(state, primary, { hostHeight: 1000 });
      // Sorted in reading order: (0,1) before (1,0)
      expect(normalized.extraPanes.map((p) => p.pos)).toEqual([
        { col: 0, row: 1 },
        { col: 1, row: 0 },
      ]);
      expect(normalized.colWeights).toEqual([1.4, 0.6]);
      expect(normalized.rowSplit).toBeCloseTo(0.42);

      const panes = getGridPanes(normalized, primary);
      expect(panes).toEqual([
        expect.objectContaining({
          id: PRIMARY_PANE_ID,
          paneIndex: 0,
          col: 0,
          row: 0,
          isPrimary: true,
          isLastCol: false,
          isTopRow: true,
          isTopLeft: true,
          isTopRight: false,
          colHasTwoRows: true,
          totalCols: 2,
        }),
        expect.objectContaining({
          id: "p-1",
          paneIndex: 1,
          col: 0,
          row: 1,
          isPrimary: false,
          isLastCol: false,
          isTopRow: false,
          isTopLeft: false,
          isTopRight: false,
          colHasTwoRows: true,
          totalCols: 2,
        }),
        expect.objectContaining({
          id: "p-2",
          paneIndex: 2,
          col: 1,
          row: 0,
          isPrimary: false,
          isLastCol: true,
          isTopRow: true,
          isTopLeft: false,
          isTopRight: true,
          colHasTwoRows: false,
          totalCols: 2,
        }),
      ]);
    });

    it("validates persisted grid states strictly", () => {
      const valid: WorkspaceSplitGridState = {
        extraPanes: [{ id: "pane-1", target: draftTarget("d-1"), pos: { col: 1, row: 0 } }],
        colWeights: [1, 1],
        rowSplit: 0.5,
      };
      expect(isValidWorkspaceSplitGridState(valid)).toBe(true);
      expect(
        isValidWorkspaceSplitGridState({
          ...valid,
          extraPanes: [{ id: "pane-1", target: draftTarget("d-1"), pos: { col: 0, row: 0 } }],
        }),
      ).toBe(false);
      expect(
        isValidWorkspaceSplitGridState({
          ...valid,
          extraPanes: [
            { id: PRIMARY_PANE_ID, target: draftTarget("d-1"), pos: { col: 1, row: 0 } },
          ],
        }),
      ).toBe(false);
      expect(isValidWorkspaceSplitGridState(null)).toBe(false);
    });
  });

  describe("openInSplitGrid and closePaneInGrid", () => {
    it("follows Claude Desktop smart auto placement and strict dedup", () => {
      const createPaneId = makeIdGenerator();
      const t1 = serverTarget("t-1");
      const t2 = serverTarget("t-2");
      const t3 = serverTarget("t-3");
      const t4 = serverTarget("t-4");
      const t5 = serverTarget("t-5");

      // maxColumns = 2 -> 2x2 = 4 max panes
      const r1 = openInSplitGrid(createEmptyGridState(), t1, t2, { maxColumns: 2, createPaneId });
      expect(getGridPanes(r1.state, r1.primaryTarget).map((p) => [p.col, p.row])).toEqual([
        [0, 0],
        [1, 0],
      ]);
      expect(r1.focusedPaneIndex).toBe(1);

      // Opening already-open target focuses it without duplicating
      const dup = openInSplitGrid(r1.state, r1.primaryTarget, t1, { maxColumns: 2, createPaneId });
      expect(dup.changed).toBe(false);
      expect(dup.focusedPaneIndex).toBe(0);
      expect(dup.state.extraPanes).toHaveLength(1);

      // Next auto open hits maxColumns (2) -> fills first unsplit col (col 0, row 1)
      const r2 = openInSplitGrid(r1.state, r1.primaryTarget, t3, { maxColumns: 2, createPaneId });
      expect(
        getGridPanes(r2.state, r2.primaryTarget).map((p) => [
          p.col,
          p.row,
          getSplitTargetKey(p.target),
        ]),
      ).toEqual([
        [0, 0, getSplitTargetKey(t1)],
        [0, 1, getSplitTargetKey(t3)],
        [1, 0, getSplitTargetKey(t2)],
      ]);
      expect(r2.focusedPaneIndex).toBe(1);

      // Next auto open fills (1, 1)
      const r3 = openInSplitGrid(r2.state, r2.primaryTarget, t4, { maxColumns: 2, createPaneId });
      expect(r3.state.extraPanes).toHaveLength(3);
      expect(r3.focusedPaneIndex).toBe(3);

      // Grid full (4/4) -> replaces last extra pane ((1, 1))
      const r4 = openInSplitGrid(r3.state, r3.primaryTarget, t5, { maxColumns: 2, createPaneId });
      expect(r4.state.extraPanes).toHaveLength(3);
      expect(findPaneIndexByTarget(r4.state, r4.primaryTarget, t5)).toBe(3);
      expect(findPaneIndexByTarget(r4.state, r4.primaryTarget, t4)).toBe(-1);
    });

    it("supports below, insert_left, and insert_above_primary placements", () => {
      const createPaneId = makeIdGenerator();
      const t1 = serverTarget("t-1");
      const t2 = serverTarget("t-2");
      const t3 = serverTarget("t-3");

      // insert_left shifts old primary to col 1 and makes new target primary at (0,0)
      const left = openInSplitGrid(createEmptyGridState(), t1, t2, {
        maxColumns: 3,
        placement: "insert_left",
        createPaneId,
      });
      expect(left.primaryChanged).toBe(true);
      expect(left.primaryTarget).toEqual(t2);
      expect(left.focusedPaneIndex).toBe(0);
      expect(left.state.extraPanes[0]?.target).toEqual(t1);
      expect(left.state.extraPanes[0]?.pos).toEqual({ col: 1, row: 0 });

      // insert_above_primary pushes primary down to (0,1)
      const above = openInSplitGrid(createEmptyGridState(), t1, t2, {
        maxColumns: 3,
        placement: "insert_above_primary",
        createPaneId,
      });
      expect(above.primaryChanged).toBe(true);
      expect(above.primaryTarget).toEqual(t2);
      expect(above.state.extraPanes[0]?.pos).toEqual({ col: 0, row: 1 });
      expect(above.state.extraPanes[0]?.target).toEqual(t1);

      // below on focused col 0 when (0,1) is occupied falls back to next unsplit col
      const twoCols = openInSplitGrid(above.state, above.primaryTarget, t3, {
        maxColumns: 3,
        placement: "right",
        createPaneId,
      });
      const t4 = serverTarget("t-4");
      const belowFallback = openInSplitGrid(twoCols.state, twoCols.primaryTarget, t4, {
        maxColumns: 3,
        placement: "below",
        focusedPaneIndex: 0,
        createPaneId,
      });
      expect(findPaneIndexByTarget(belowFallback.state, belowFallback.primaryTarget, t4)).toBe(3);
      expect(belowFallback.state.extraPanes[2]?.pos).toEqual({ col: 1, row: 1 });
    });

    it("promotes first extra pane in reading order when closing primary pane and compacts grid", () => {
      const createPaneId = makeIdGenerator();
      const t1 = serverTarget("t-1");
      const t2 = serverTarget("t-2");
      const t3 = serverTarget("t-3");

      const s1 = openInSplitGrid(createEmptyGridState(), t1, t2, { maxColumns: 3, createPaneId });
      const s2 = openInSplitGrid(s1.state, s1.primaryTarget, t3, { maxColumns: 3, createPaneId });

      // Close primary (0) -> t2 promotes to primary, t3 collapses from col 2 to col 1
      const closedPrimary = closePaneInGrid(s2.state, s2.primaryTarget, 0, { createPaneId });
      expect(closedPrimary.changed).toBe(true);
      expect(closedPrimary.primaryChanged).toBe(true);
      expect(closedPrimary.primaryTarget).toEqual(t2);
      expect(closedPrimary.closedTarget).toEqual(t1);
      expect(closedPrimary.state.extraPanes).toHaveLength(1);
      expect(closedPrimary.state.extraPanes[0]?.target).toEqual(t3);
      expect(closedPrimary.state.extraPanes[0]?.pos).toEqual({ col: 1, row: 0 });

      // Close remaining extra -> collapses back to single pane
      const closedExtra = closePaneInGrid(closedPrimary.state, closedPrimary.primaryTarget, 1, {
        createPaneId,
      });
      expect(closedExtra.state.extraPanes).toHaveLength(0);
      expect(closedExtra.primaryTarget).toEqual(t2);
      expect(closedExtra.closedTarget).toEqual(t3);

      // Closing the only remaining pane is a no-op
      const noop = closePaneInGrid(closedExtra.state, closedExtra.primaryTarget, 0);
      expect(noop.changed).toBe(false);
      expect(noop.closedTarget).toBeNull();
    });
  });

  describe("movePaneByDirection, getAvailableMoveDirections, and SplitViewMenuState", () => {
    it("moves panes in all 7 directions and keeps available directions consistent", () => {
      const createPaneId = makeIdGenerator();
      const t1 = serverTarget("t-1");
      const t2 = serverTarget("t-2");
      const t3 = serverTarget("t-3");
      const t4 = serverTarget("t-4");

      // Build 2x2 grid: (0,0)=t1, (0,1)=t3, (1,0)=t2, (1,1)=t4
      const s1 = openInSplitGrid(createEmptyGridState(), t1, t2, { maxColumns: 3, createPaneId });
      const s2 = openInSplitGrid(s1.state, s1.primaryTarget, t3, {
        maxColumns: 3,
        placement: { col: 0, row: 1 },
        createPaneId,
      });
      const s3 = openInSplitGrid(s2.state, s2.primaryTarget, t4, {
        maxColumns: 3,
        placement: { col: 1, row: 1 },
        createPaneId,
      });

      // Pane 3 is at (1, 1) = t4
      const avail = getAvailableMoveDirections(s3.state, s3.primaryTarget, 3, 3);
      expect(avail).toEqual(["top_left", "left", "right", "up", "new_column"]);

      // Verify every advertised direction mutates the layout cleanly
      for (const dir of avail) {
        const moved = movePaneByDirection(s3.state, s3.primaryTarget, 3, dir, 3, { createPaneId });
        expect(moved.changed).toBe(true);
      }

      // Moving (1, 1) to top_left swaps it with primary (0, 0)
      const toTopLeft = movePaneByDirection(s3.state, s3.primaryTarget, 3, "top_left", 3, {
        createPaneId,
      });
      expect(toTopLeft.primaryChanged).toBe(true);
      expect(toTopLeft.primaryTarget).toEqual(t4);
      expect(toTopLeft.focusedPaneIndex).toBe(0);

      // Moving (1, 0) to bottom_left swaps with (0, 1)
      const availCol1Top = getAvailableMoveDirections(s3.state, s3.primaryTarget, 2, 3);
      expect(availCol1Top).toContain("bottom_left");
      const toBottomLeft = movePaneByDirection(s3.state, s3.primaryTarget, 2, "bottom_left", 3, {
        createPaneId,
      });
      expect(toBottomLeft.changed).toBe(true);
      expect(findPaneIndexByTarget(toBottomLeft.state, toBottomLeft.primaryTarget, t2)).toBe(1);

      // Moving (1, 1) to new_column creates col 2
      const toNewCol = movePaneByDirection(s3.state, s3.primaryTarget, 3, "new_column", 3, {
        createPaneId,
      });
      expect(toNewCol.state.colWeights).toEqual([1, 1, 1]);
      expect(getGridPanes(toNewCol.state, toNewCol.primaryTarget).at(-1)?.col).toBe(2);
    });

    it("stacks side-by-side panes via down and unstacks 2-row column via right", () => {
      const createPaneId = makeIdGenerator();
      const t1 = serverTarget("t-1");
      const t2 = serverTarget("t-2");

      const twoCols = openInSplitGrid(createEmptyGridState(), t1, t2, {
        maxColumns: 3,
        createPaneId,
      });
      // Move right pane down -> stacks under col 0 at (0, 1)
      const stacked = movePaneByDirection(twoCols.state, twoCols.primaryTarget, 1, "down", 3, {
        createPaneId,
      });
      expect(getGridPanes(stacked.state, stacked.primaryTarget).map((p) => [p.col, p.row])).toEqual(
        [
          [0, 0],
          [0, 1],
        ],
      );

      // Move bottom pane right -> breaks out back into col 1
      const unstacked = movePaneByDirection(stacked.state, stacked.primaryTarget, 1, "right", 3, {
        createPaneId,
      });
      expect(
        getGridPanes(unstacked.state, unstacked.primaryTarget).map((p) => [p.col, p.row]),
      ).toEqual([
        [0, 0],
        [1, 0],
      ]);
    });

    it("computes accurate SplitViewMenuState for single, split, and secondary windows", () => {
      const singleMenu = computeSplitViewMenuState(createEmptyGridState(), 0, 3, false);
      expect(singleMenu).toEqual({
        split: false,
        canSplitRight: true,
        canSplitBelow: true,
        moveLeft: false,
        moveRight: false,
        moveUp: false,
        moveDown: false,
        isSecondaryWindow: false,
      });

      const narrowMenu = computeSplitViewMenuState(createEmptyGridState(), 0, 1, true);
      expect(narrowMenu.canSplitRight).toBe(false);
      // Vertical split down does not require 2 columns.
      expect(narrowMenu.canSplitBelow).toBe(true);
      expect(narrowMenu.isSecondaryWindow).toBe(true);

      const twoCols = openInSplitGrid(
        createEmptyGridState(),
        serverTarget("t-1"),
        serverTarget("t-2"),
        { maxColumns: 2 },
      );
      const focusedRight = computeSplitViewMenuState(twoCols.state, 1, 2, false);
      expect(focusedRight).toEqual({
        split: true,
        canSplitRight: false,
        canSplitBelow: true,
        moveLeft: true,
        moveRight: false,
        moveUp: false,
        moveDown: true,
        isSecondaryWindow: false,
      });
    });
  });

  describe("focus navigation and column resize weights", () => {
    it("cycles reading order and navigates in 2D with row-0 fallback", () => {
      expect(focusNextPaneIndex(3, 0)).toBe(1);
      expect(focusNextPaneIndex(3, 2)).toBe(0);
      expect(focusPrevPaneIndex(3, 0)).toBe(2);
      expect(focusPrevPaneIndex(1, 0)).toBe(0);

      // (0,0)=0, (0,1)=1, (1,0)=2
      const state: WorkspaceSplitGridState = {
        extraPanes: [
          { id: "p-1", target: serverTarget("t-2"), pos: { col: 0, row: 1 } },
          { id: "p-2", target: serverTarget("t-3"), pos: { col: 1, row: 0 } },
        ],
        colWeights: [1, 1],
        rowSplit: 0.5,
      };
      const panes = getGridPanes(state, serverTarget("t-1"));
      expect(focusPaneInDirection(panes, 0, "down")).toBe(1);
      expect(focusPaneInDirection(panes, 1, "up")).toBe(0);
      // From (0,1) going right falls back to (1,0) since col 1 has only row 0
      expect(focusPaneInDirection(panes, 1, "right")).toBe(2);
      expect(focusPaneInDirection(panes, 2, "left")).toBe(0);
    });

    it("resizes adjacent columns with minimum floor and symmetric Alt-drag for >=3 cols", () => {
      const hostWidth = 1000;
      // 2 cols: [500, 500], drag right by +300 -> clamped so right stays >= MIN_COLUMN_WIDTH_PX (240)
      const w2 = computeColResizeWeights([1, 1], 0, 300, hostWidth);
      const total2 = w2[0]! + w2[1]!;
      expect((w2[0]! / total2) * hostWidth).toBeCloseTo(hostWidth - MIN_COLUMN_WIDTH_PX);
      expect((w2[1]! / total2) * hostWidth).toBeCloseTo(MIN_COLUMN_WIDTH_PX);

      // 3 cols: [500, 500, 500] on 1500px, Alt-drag sash 0 right by +200 -> center clamps to 240 => [630, 240, 630]
      const host3 = 1500;
      const w3Sym = computeColResizeWeights([1, 1, 1], 0, 200, host3, { symmetric: true });
      const total3 = w3Sym.reduce((a, b) => a + b, 0);
      expect((w3Sym[0]! / total3) * host3).toBeCloseTo(630);
      expect((w3Sym[1]! / total3) * host3).toBeCloseTo(MIN_COLUMN_WIDTH_PX);
      expect((w3Sym[2]! / total3) * host3).toBeCloseTo(630);

      // 4 cols: [400, 400, 400, 400] on 1600px, Alt-drag sash 0 right by +50 -> [450, 350, 350, 450]
      const host4 = 1600;
      const w4Sym = computeColResizeWeights([1, 1, 1, 1], 0, 50, host4, { symmetric: true });
      const total4 = w4Sym.reduce((a, b) => a + b, 0);
      expect(w4Sym.map((w) => Math.round((w / total4) * host4))).toEqual([450, 350, 350, 450]);
    });
  });

  describe("drop-zone hit testing and drop application", () => {
    const hostRect: WorkspaceRect = { left: 260, top: 0, width: 1000, height: 800 };

    it("hit-tests sidebar drops with 16px deadzone hint, top 25%, left 50%/33.3%, right 50%, and cell fallback", () => {
      const singlePanes = getGridPanes(createEmptyGridState(), serverTarget("t-1"));
      const singleCols: WorkspaceRect[] = [{ left: 260, top: 0, width: 1000, height: 800 }];

      // Outside host (inside sidebar) -> null
      expect(
        hitTestSidebarDrop({ x: 200, y: 400 }, hostRect, singlePanes, singleCols, 0.5, 3),
      ).toBeNull();

      // Within 16px deadzone -> isHint: true, overlay coords host-relative
      const hint = hitTestSidebarDrop(
        { x: 268, y: 400 },
        hostRect,
        singlePanes,
        singleCols,
        0.5,
        3,
      );
      expect(hint?.isHint).toBe(true);
      expect(hint?.action).toEqual({ type: "insert_left" });
      expect(hint?.rect.left).toBe(0);
      expect(hint?.rect.width).toBe(500);

      // Top 25% center of col 0 -> insert_above_primary
      const top = hitTestSidebarDrop({ x: 760, y: 60 }, hostRect, singlePanes, singleCols, 0.5, 3);
      expect(top?.isHint).toBe(false);
      expect(top?.kind).toBe("split_view");
      expect(top?.action).toEqual({ type: "insert_above_primary" });
      expect(top?.rect).toEqual({ left: 0, top: 0, width: 1000, height: 400 });

      // Right 50% in 1-col mode -> insert_right
      const right = hitTestSidebarDrop(
        { x: 960, y: 400 },
        hostRect,
        singlePanes,
        singleCols,
        0.5,
        3,
      );
      expect(right?.action).toEqual({ type: "insert_right" });
      expect(right?.rect).toEqual({ left: 500, top: 0, width: 500, height: 800 });

      // Multi-col (2 cols, maxColumns = 3): middle of col 0 splits at rowSplit into open_here / split_cell
      const twoColState: WorkspaceSplitGridState = {
        extraPanes: [{ id: "p-1", target: serverTarget("t-2"), pos: { col: 1, row: 0 } }],
        colWeights: [1, 1],
        rowSplit: 0.5,
      };
      const twoPanes = getGridPanes(twoColState, serverTarget("t-1"));
      const twoCols: WorkspaceRect[] = [
        { left: 260, top: 0, width: 500, height: 800 },
        { left: 760, top: 0, width: 500, height: 800 },
      ];

      // Col 0 at x = 260 + 250 = 510 (past 33.3% = 166px), y = 300 (< 400) -> open_here on primary
      const openHere = hitTestSidebarDrop({ x: 510, y: 300 }, hostRect, twoPanes, twoCols, 0.5, 3);
      expect(openHere?.kind).toBe("open_here");
      expect(openHere?.onExistingPane).toBe(true);
      expect(openHere?.action).toEqual({
        type: "open_here",
        col: 0,
        row: 0,
        targetPaneIndex: 0,
      });

      // Col 0 at x = 510, y = 600 (> 400) -> empty bottom slot -> split_view
      const splitBottom = hitTestSidebarDrop(
        { x: 510, y: 600 },
        hostRect,
        twoPanes,
        twoCols,
        0.5,
        3,
      );
      expect(splitBottom?.kind).toBe("split_view");
      expect(splitBottom?.onExistingPane).toBe(false);
      expect(splitBottom?.action).toEqual({ type: "split_cell", col: 0, row: 1 });
      expect(splitBottom?.rect).toEqual({ left: 0, top: 400, width: 500, height: 400 });

      // Applying a hint hit is a safe no-op and preserves caller focusedPaneIndex
      const hintApplied = applySidebarDrop(
        twoColState,
        serverTarget("t-1"),
        serverTarget("t-9"),
        hint!,
        { focusedPaneIndex: 1 },
      );
      expect(hintApplied.changed).toBe(false);
      expect(hintApplied.focusedPaneIndex).toBe(1);

      // Applying splitBottom places t-9 at (0, 1)
      const dropped = applySidebarDrop(
        twoColState,
        serverTarget("t-1"),
        serverTarget("t-9"),
        splitBottom!,
        { maxColumns: 3 },
      );
      expect(dropped.changed).toBe(true);
      expect(findPaneIndexByTarget(dropped.state, dropped.primaryTarget, serverTarget("t-9"))).toBe(
        1,
      );
    });

    it("hit-tests pane drops with outer 25%, 3-band col zones, corner tie-breaker, and self no-op", () => {
      const state: WorkspaceSplitGridState = {
        extraPanes: [{ id: "p-1", target: serverTarget("t-2"), pos: { col: 1, row: 0 } }],
        colWeights: [1, 1],
        rowSplit: 0.5,
      };
      const panes = getGridPanes(state, serverTarget("t-1"));
      const cols: WorkspaceRect[] = [
        { left: 260, top: 0, width: 500, height: 800 },
        { left: 760, top: 0, width: 500, height: 800 },
      ];

      // Dragging pane 1 back onto its own 1-row column (rightmost col) -> null (no-op)
      expect(hitTestPaneDrop({ x: 1000, y: 400 }, hostRect, 1, panes, cols, 0.5, 3)).toBeNull();
      expect(hitTestPaneDrop({ x: 1250, y: 400 }, hostRect, 1, panes, cols, 0.5, 3)).toBeNull();

      // Dragging pane 1 to outer-left corner of col 0: closer to left edge (hNorm=0.2) than top (vNorm=0.5)
      const outerLeft = hitTestPaneDrop({ x: 260 + 25, y: 133 }, hostRect, 1, panes, cols, 0.5, 3);
      expect(outerLeft?.kind).toBe("move_here");
      expect(outerLeft?.action).toEqual({ type: "insert_left" });

      // Corner tie-breaker: closer to top (vNorm=0.1) than left edge (hNorm=0.8) -> insert_above wins
      const topWins = hitTestPaneDrop({ x: 260 + 100, y: 26 }, hostRect, 1, panes, cols, 0.5, 3);
      expect(topWins?.kind).toBe("move_here");
      expect(topWins?.action).toEqual({ type: "insert_above", col: 0 });

      // Middle band of col 0 -> swap with primary
      const swapHit = hitTestPaneDrop({ x: 510, y: 400 }, hostRect, 1, panes, cols, 0.5, 3);
      expect(swapHit?.kind).toBe("swap");
      expect(swapHit?.onExistingPane).toBe(true);
      expect(swapHit?.action).toEqual({ type: "swap", targetPaneIndex: 0 });

      // Bottom band of col 0 -> split_below col 0
      const belowHit = hitTestPaneDrop({ x: 510, y: 700 }, hostRect, 1, panes, cols, 0.5, 3);
      expect(belowHit?.action).toEqual({ type: "split_below", col: 0 });

      // Apply swap -> pane 1 becomes new primary, old primary moves to col 1
      const swapped = applyPaneDrop(state, serverTarget("t-1"), 1, swapHit!, { maxColumns: 3 });
      expect(swapped.primaryChanged).toBe(true);
      expect(swapped.primaryTarget).toEqual(serverTarget("t-2"));
      expect(swapped.focusedPaneIndex).toBe(0);
      expect(swapped.state.extraPanes[0]?.target).toEqual(serverTarget("t-1"));

      // Apply insert_above col 0 -> pane 1 becomes primary (0,0), old primary pushes to (0,1)
      const insertedAbove = applyPaneDrop(state, serverTarget("t-1"), 1, topWins!, {
        maxColumns: 3,
      });
      expect(insertedAbove.primaryTarget).toEqual(serverTarget("t-2"));
      expect(insertedAbove.state.extraPanes).toHaveLength(1);
      expect(insertedAbove.state.extraPanes[0]?.pos).toEqual({ col: 0, row: 1 });
      expect(insertedAbove.state.extraPanes[0]?.target).toEqual(serverTarget("t-1"));
    });

    it("detects points outside the window viewport for tear-off halo", () => {
      expect(isPointOutsideWindow(100, 100, 1200, 800)).toBe(false);
      expect(isPointOutsideWindow(0, 0, 1200, 800)).toBe(false);
      expect(isPointOutsideWindow(-1, 100, 1200, 800)).toBe(true);
      expect(isPointOutsideWindow(100, -1, 1200, 800)).toBe(true);
      expect(isPointOutsideWindow(1200, 100, 1200, 800)).toBe(true);
      expect(isPointOutsideWindow(100, 800, 1200, 800)).toBe(true);
    });
  });
});
