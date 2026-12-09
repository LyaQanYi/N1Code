import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { DraftId } from "./composerDraftStore";
import type { WorkspaceSplitTarget } from "./workspaceSplitLayout";
import {
  createWorkspaceSplitStore,
  isPopoutWindowLocation,
  isSecondaryWindowLocation,
  REOPEN_CLOSED_STACK_LIMIT,
  resolveSidebarThreadClickAction,
  WORKSPACE_SPLIT_STORAGE_KEY,
} from "./workspaceSplitStore";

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

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe("workspaceSplitStore", () => {
  it("detects popout and secondary window query parameters across search and hash", () => {
    expect(isPopoutWindowLocation("", "")).toBe(false);
    expect(isSecondaryWindowLocation("", "")).toBe(false);
    expect(isPopoutWindowLocation("?popout=1&sidebar=collapsed", "")).toBe(true);
    expect(isSecondaryWindowLocation("?popout=1&sidebar=collapsed", "")).toBe(true);
    expect(isPopoutWindowLocation("?sidebar=collapsed", "")).toBe(false);
    expect(isSecondaryWindowLocation("?sidebar=collapsed", "")).toBe(true);
    expect(isPopoutWindowLocation("", "#/local/t-1?popout=1")).toBe(true);
  });

  it("persists grid layout to storage, hydrates cleanly, and recovers from corrupt JSON", () => {
    const storage = createMemoryStorage();
    const storeA = createWorkspaceSplitStore({ storage, isSecondaryWindow: false });
    const t1 = serverTarget("t-1");
    const t2 = serverTarget("t-2");
    const t3 = serverTarget("t-3");

    storeA.getState().setHostSize(1200, 900, t1);
    storeA.getState().openInSplit(t1, t2);
    storeA.getState().openInSplit(t1, t3, { placement: "below", focusedPaneIndex: 0 });
    storeA.getState().setColWeights([1.3, 0.7]);
    storeA.getState().setRowSplit(0.45);

    expect(storage.getItem(WORKSPACE_SPLIT_STORAGE_KEY)).not.toBeNull();

    // Rehydrate in a fresh store instance
    const storeB = createWorkspaceSplitStore({ storage, isSecondaryWindow: false });
    expect(storeB.getState().extraPanes).toHaveLength(2);
    expect(storeB.getState().colWeights).toEqual([1.3, 0.7]);
    expect(storeB.getState().rowSplit).toBeCloseTo(0.45);

    // Next generated pane ID does not collide with hydrated IDs
    storeB.getState().setHostSize(1440, 900, t1);
    storeB.getState().openInSplit(t1, serverTarget("t-4"));
    const ids = storeB.getState().extraPanes.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);

    // Clearing splits removes persisted key
    storeB.getState().clearSplits();
    expect(storage.getItem(WORKSPACE_SPLIT_STORAGE_KEY)).toBeNull();

    // Corrupt JSON safely falls back to single pane
    storage.setItem(WORKSPACE_SPLIT_STORAGE_KEY, "{not valid json");
    const storeC = createWorkspaceSplitStore({ storage, isSecondaryWindow: false });
    expect(storeC.getState().extraPanes).toEqual([]);
    expect(storeC.getState().colWeights).toEqual([1]);
  });

  it("parks extra panes when host narrows below 720px and restores deduplicated panes when space returns", () => {
    const storage = createMemoryStorage();
    const store = createWorkspaceSplitStore({ storage, isSecondaryWindow: false });
    const t1 = serverTarget("t-1");
    const t2 = serverTarget("t-2");
    const t3 = serverTarget("t-3");

    store.getState().setHostSize(1200, 900, t1);
    store.getState().openInSplit(t1, t2);
    store.getState().openInSplit(t1, t3);
    const closedAdded = store.getState().openInSplit(t1, serverTarget("t-closed"));
    store.getState().closePane(t1, closedAdded.focusedPaneIndex);
    expect(store.getState().extraPanes).toHaveLength(2);
    expect(store.getState().reopenClosedStack).toHaveLength(1);

    // 0x0 detached ResizeObserver event is ignored (must not park)
    store.getState().setHostSize(0, 0, t1);
    expect(store.getState().extraPanes).toHaveLength(2);
    expect(store.getState().constrained).toBe(false);

    // Narrow below 2 * 280 = 560 -> parks multi-column extraPanes
    store.getState().setHostSize(500, 900, t1);
    expect(store.getState().constrained).toBe(true);
    expect(store.getState().extraPanes).toEqual([]);
    expect(store.getState().parkedPanes).toHaveLength(2);
    expect(store.getState().focusedPaneIndex).toBe(0);

    // While parkedPanes exist, openInSplit / applyDrop / reopenClosedPane must no-op and preserve parkedPanes
    const blockedOpen = store.getState().openInSplit(t1, serverTarget("t-9"), {
      placement: "below",
    });
    expect(blockedOpen.changed).toBe(false);
    expect(store.getState().extraPanes).toEqual([]);
    expect(store.getState().parkedPanes).toHaveLength(2);

    store.getState().setActiveDrag({
      kind: "sidebar",
      target: serverTarget("t-9"),
      alreadyOpenInSplit: false,
    });
    const blockedDrop = store.getState().applyDrop(t1, {
      kind: "sidebar",
      target: serverTarget("t-9"),
      drop: { type: "split_cell", col: 0, row: 1 },
    });
    expect(blockedDrop.changed).toBe(false);
    expect(store.getState().activeDrag).toBeNull();
    expect(store.getState().extraPanes).toEqual([]);
    expect(store.getState().parkedPanes).toHaveLength(2);

    // Subsequent narrow resize ticks and reopenClosedPane must not clobber parkedPanes
    expect(store.getState().reopenClosedPane(t1)).toBeNull();
    expect(store.getState().reopenClosedStack).toHaveLength(1);
    store.getState().setHostSize(499, 900, t1);
    expect(store.getState().parkedPanes).toHaveLength(2);

    // User navigates primary to t2 while narrow, then widens back to 1200px
    // Restored panes deduplicate t2 (now primary) and keep t3!
    store.getState().setHostSize(1200, 900, t2);
    expect(store.getState().constrained).toBe(false);
    expect(store.getState().parkedPanes).toEqual([]);
    expect(store.getState().extraPanes).toHaveLength(1);
    expect(store.getState().extraPanes[0]?.target).toEqual(t3);
    expect(store.getState().extraPanes[0]?.pos).toEqual({ col: 1, row: 0 });
  });

  it("allows single-column vertical split on narrow windows without parking it", () => {
    const store = createWorkspaceSplitStore({ storage: createMemoryStorage() });
    const t1 = serverTarget("t-1");
    const t2 = serverTarget("t-2");

    store.getState().setHostSize(500, 900, t1);
    expect(store.getState().constrained).toBe(true);

    const below = store.getState().openInSplit(t1, t2, { placement: "below" });
    expect(below.changed).toBe(true);
    expect(store.getState().extraPanes).toHaveLength(1);
    expect(store.getState().extraPanes[0]?.pos).toEqual({ col: 0, row: 1 });

    // Resizing narrow window still keeps the vertical-only split visible.
    store.getState().setHostSize(480, 900, t1);
    expect(store.getState().extraPanes).toHaveLength(1);
    expect(store.getState().parkedPanes).toEqual([]);
  });

  it("deduplicates via syncPrimaryTarget and routes sidebar clicks correctly", () => {
    const store = createWorkspaceSplitStore({ storage: createMemoryStorage() });
    const t1 = serverTarget("t-1");
    const t2 = serverTarget("t-2");
    const t3 = serverTarget("t-3");
    const t4 = serverTarget("t-4");

    store.getState().setHostSize(1200, 900, t1);
    store.getState().openInSplit(t1, t2);
    store.getState().openInSplit(t1, t3);

    // Currently focused on pane 2 (t3)
    expect(store.getState().focusedPaneIndex).toBe(2);

    // Clicking an already-open thread focuses its pane
    expect(resolveSidebarThreadClickAction(store.getState(), t1, t1)).toEqual({
      action: "focus",
      paneIndex: 0,
    });
    expect(resolveSidebarThreadClickAction(store.getState(), t1, t2)).toEqual({
      action: "focus",
      paneIndex: 1,
    });

    // Clicking an unopened thread while focusedPaneIndex > 0 opens in focused pane
    expect(resolveSidebarThreadClickAction(store.getState(), t1, t4)).toEqual({
      action: "open_in_focused_pane",
      paneIndex: 2,
    });

    // Clicking an unopened thread while focusedPaneIndex === 0 navigates primary
    store.getState().focusPane(0);
    expect(resolveSidebarThreadClickAction(store.getState(), t1, t4)).toEqual({
      action: "navigate_primary",
    });

    // Router navigates primary to t3 -> syncPrimaryTarget removes duplicate extra pane and clamps focus
    store.getState().focusPane(2);
    store.getState().syncPrimaryTarget(t3);
    expect(store.getState().extraPanes).toHaveLength(1);
    expect(store.getState().extraPanes[0]?.target).toEqual(t2);
    expect(store.getState().focusedPaneIndex).toBe(1);
  });

  it("tracks reopenClosedStack up to 20 items, preserves focus on non-focused close, and handles actions", () => {
    const store = createWorkspaceSplitStore({ storage: createMemoryStorage() });
    const t1 = serverTarget("t-1");
    const t2 = serverTarget("t-2");
    const t3 = serverTarget("t-3");

    store.getState().setHostSize(1440, 900, t1);
    store.getState().openInSplit(t1, t2);
    store.getState().openInSplit(t1, t3);
    expect(store.getState().focusedPaneIndex).toBe(2);

    // Closing unfocused pane 1 preserves focus on t3 (which shifts to index 1)
    const closed = store.getState().closePane(t1, 1);
    expect(closed.closedTarget).toEqual(t2);
    expect(store.getState().focusedPaneIndex).toBe(1);
    expect(store.getState().extraPanes[0]?.target).toEqual(t3);

    // Reopen closed pane restores t2
    const reopened = store.getState().reopenClosedPane(t1);
    expect(reopened?.changed).toBe(true);
    expect(store.getState().extraPanes).toHaveLength(2);
    expect(store.getState().reopenClosedStack).toEqual([]);

    // Cap reopenClosedStack at REOPEN_CLOSED_STACK_LIMIT (20)
    for (let i = 0; i < REOPEN_CLOSED_STACK_LIMIT + 5; i += 1) {
      const target = draftTarget(`d-${i}`);
      store.getState().openInSplit(t1, target, { placement: "right" });
      store.getState().closePane(t1, store.getState().extraPanes.length);
    }
    expect(store.getState().reopenClosedStack).toHaveLength(REOPEN_CLOSED_STACK_LIMIT);
  });

  it("supports openInPane, movePane, applyDrop, focus cycling, and transient activeDrag", () => {
    const storage = createMemoryStorage();
    const store = createWorkspaceSplitStore({ storage });
    const t1 = serverTarget("t-1");
    const t2 = serverTarget("t-2");
    const t3 = serverTarget("t-3");

    store.getState().setHostSize(1200, 900, t1);
    store.getState().openInSplit(t1, t2);

    // openInPane replaces pane 1 target
    store.getState().openInPane(t1, 1, t3);
    expect(store.getState().extraPanes[0]?.target).toEqual(t3);

    // openInPane with already-open primary focuses primary instead of duplicating
    const dedup = store.getState().openInPane(t1, 1, t1);
    expect(dedup.changed).toBe(false);
    expect(store.getState().focusedPaneIndex).toBe(0);

    // Focus cycling and directional focus
    store.getState().focusNextPane();
    expect(store.getState().focusedPaneIndex).toBe(1);
    store.getState().focusPrevPane();
    expect(store.getState().focusedPaneIndex).toBe(0);
    store.getState().focusDirection(t1, "right");
    expect(store.getState().focusedPaneIndex).toBe(1);

    // Move pane left swaps with primary
    const moved = store.getState().movePane(t1, 1, "left");
    expect(moved.primaryChanged).toBe(true);
    expect(moved.primaryTarget).toEqual(t3);

    // Transient activeDrag does not pollute persisted storage and clears on applyDrop
    store.getState().setActiveDrag({
      kind: "sidebar",
      target: t2,
      title: "Thread 2",
      alreadyOpenInSplit: false,
    });
    expect(store.getState().activeDrag?.kind).toBe("sidebar");
    expect(storage.getItem(WORKSPACE_SPLIT_STORAGE_KEY)).not.toContain("activeDrag");

    const dropped = store.getState().applyDrop(t3, {
      kind: "sidebar",
      target: t2,
      drop: { type: "insert_right" },
    });
    expect(dropped.changed).toBe(true);
    expect(store.getState().activeDrag).toBeNull();
    expect(store.getState().extraPanes).toHaveLength(2);

    // Dropping an already-open sidebar thread focuses that existing pane (even though changed=false)
    store.getState().focusPane(0);
    const dedupDrop = store.getState().applyDrop(t3, {
      kind: "sidebar",
      target: t2,
      drop: { type: "insert_right" },
    });
    expect(dedupDrop.changed).toBe(false);
    expect(dedupDrop.focusedPaneIndex).toBe(2);
    expect(store.getState().focusedPaneIndex).toBe(2);

    // Dropping an isHint sidebar hit preserves current focusedPaneIndex
    const hintDrop = store.getState().applyDrop(t3, {
      kind: "sidebar",
      target: serverTarget("t-99"),
      drop: {
        rect: { left: 0, top: 0, width: 300, height: 900 },
        kind: "split_view",
        isHint: true,
        onExistingPane: false,
        action: { type: "insert_left" },
      },
    });
    expect(hintDrop.changed).toBe(false);
    expect(hintDrop.focusedPaneIndex).toBe(2);
    expect(store.getState().focusedPaneIndex).toBe(2);

    // Reset weights & rowSplit
    store.getState().setColWeights([2, 1, 1]);
    store.getState().resetColWeights();
    expect(store.getState().colWeights).toEqual([1, 1, 1]);
  });
});
