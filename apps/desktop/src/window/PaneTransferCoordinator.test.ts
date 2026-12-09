import type {
  OpenNewWindowOptions,
  PaneTransferIncomingPayload,
  PaneTransferRequest,
  PaneTransferRollbackPayload,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  createPaneTransferCoordinator,
  type PaneTransferWindowLike,
} from "./PaneTransferCoordinator.ts";

interface FakeWindow extends PaneTransferWindowLike {
  readonly id: string;
  destroyed: boolean;
  readonly popout: boolean;
  readonly unavailableListeners: Set<() => void>;
}

function makeFakeWindow(id: string, options?: { popout?: boolean }): FakeWindow {
  const win: FakeWindow = {
    id,
    destroyed: false,
    popout: options?.popout === true,
    unavailableListeners: new Set(),
    isDestroyed: () => win.destroyed,
  };
  return win;
}

function makeHarness(initialWindows: ReadonlyArray<FakeWindow>, timeoutMs = 200) {
  const windows = new Map<string, FakeWindow>(initialWindows.map((w) => [w.id, w]));
  let mainWindow: FakeWindow | undefined = initialWindows.find((w) => !w.popout);
  const openThreads = new Map<string, Set<string>>();
  const received: Array<{ windowId: string; payload: PaneTransferIncomingPayload }> = [];
  const rollbacks: Array<{ windowId: string; payload: PaneTransferRollbackPayload }> = [];
  const revealed: string[] = [];
  const closed: string[] = [];
  const pendingTimeouts = new Set<() => void>();
  let clockMs = 1_000;
  let createdSeq = 1;

  const coordinator = createPaneTransferCoordinator<FakeWindow>({
    timeoutMs,
    now: () => clockMs,
    scheduleTimeout: (_ms, onTimeout) => {
      pendingTimeouts.add(onTimeout);
      return () => {
        pendingTimeouts.delete(onTimeout);
      };
    },
    getWindowId: (w) => w.id,
    getWindowById: (id) => {
      const candidate = windows.get(id);
      return candidate && !candidate.destroyed ? candidate : undefined;
    },
    listLiveWindows: () => [...windows.values()].filter((w) => !w.destroyed),
    getMainWindow: () => (mainWindow && !mainWindow.destroyed ? mainWindow : undefined),
    isPopoutWindow: (w) => w.popout,
    findOtherWindowWithThread: (threadKey, exclude) => {
      for (const [id, keys] of openThreads) {
        const candidate = windows.get(id);
        if (candidate && candidate !== exclude && !candidate.destroyed && keys.has(threadKey)) {
          return candidate;
        }
      }
      return undefined;
    },
    createTargetWindow: async (options: {
      readonly isPrimary: boolean;
      readonly openOptions: OpenNewWindowOptions;
    }) => {
      const next = makeFakeWindow(`win-created-${createdSeq++}`, {
        popout: options.openOptions.popout === true,
      });
      windows.set(next.id, next);
      if (options.isPrimary) {
        mainWindow = next;
      }
      return next;
    },
    revealWindow: async (w) => {
      revealed.push(w.id);
    },
    closeWindowSafely: async (w) => {
      closed.push(w.id);
      w.destroyed = true;
      for (const listener of w.unavailableListeners) {
        listener();
      }
    },
    sendReceive: (w, payload) => {
      received.push({ windowId: w.id, payload });
    },
    sendRollback: (w, payload) => {
      rollbacks.push({ windowId: w.id, payload });
    },
    markThreadOpenInWindow: (w, threadKey) => {
      const set = openThreads.get(w.id) ?? new Set<string>();
      set.add(threadKey);
      openThreads.set(w.id, set);
    },
    onTargetWindowUnavailable: (w, cb) => {
      w.unavailableListeners.add(cb);
      return () => {
        w.unavailableListeners.delete(cb);
      };
    },
  });

  return {
    coordinator,
    windows,
    openThreads,
    received,
    rollbacks,
    revealed,
    closed,
    fireTimeouts: () => {
      clockMs += timeoutMs + 10;
      for (const cb of Array.from(pendingTimeouts)) {
        pendingTimeouts.delete(cb);
        cb();
      }
    },
    setMainWindow: (w: FakeWindow | undefined) => {
      mainWindow = w;
    },
  };
}

function makeRequest(overrides?: Partial<PaneTransferRequest>): PaneTransferRequest {
  return {
    transferId: "tx-1",
    mode: "new_window",
    routePath: "/local/thread-1",
    threadKey: "server:local:thread-1",
    sourceWindowId: "win-main",
    sourcePaneIndex: 1,
    sourceHasOtherPanes: true,
    originSlot: { col: 1, row: 0 },
    ...overrides,
  };
}

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

describe("PaneTransferCoordinator", () => {
  it("completes a new-window transfer only after the new window claims and ACKs", async () => {
    const main = makeFakeWindow("win-main");
    const harness = makeHarness([main]);

    const transferPromise = harness.coordinator.startTransfer(main, makeRequest());
    await flushMicrotasks();

    const created = harness.windows.get("win-created-1");
    expect(created).toBeDefined();
    // Newly created windows claim their queued delivery on mount instead of racing did-finish-load.
    expect(harness.received).toEqual([]);
    const claimed = harness.coordinator.claimPendingDeliveries(created!);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.transferId).toBe("tx-1");
    expect(claimed[0]?.originWindowId).toBe("win-main");
    expect(claimed[0]?.originSlot).toEqual({ col: 1, row: 0 });
    // Claiming twice returns empty (idempotent).
    expect(harness.coordinator.claimPendingDeliveries(created!)).toEqual([]);

    const accepted = await harness.coordinator.acknowledgeTransfer(created!, {
      transferId: "tx-1",
      ok: true,
    });
    expect(accepted).toBe(true);

    const result = await transferPromise;
    expect(result).toEqual({
      transferId: "tx-1",
      ok: true,
      targetWindowId: "win-created-1",
      shouldCloseSourceWindow: false,
    });
    expect(harness.revealed).toEqual(["win-created-1"]);
    expect(harness.closed).toEqual([]);
  });

  it("returns to origin window, pushes immediately, and never closes multi-pane popout", async () => {
    const main = makeFakeWindow("win-main");
    const popout = makeFakeWindow("win-popout", { popout: true });
    const harness = makeHarness([main, popout]);

    const multiPanePromise = harness.coordinator.startTransfer(
      popout,
      makeRequest({
        transferId: "tx-dock-multi",
        mode: "return_to_origin",
        sourceWindowId: "win-popout",
        targetWindowId: "win-main",
        sourceHasOtherPanes: true,
      }),
    );
    await Promise.resolve();

    expect(harness.received).toHaveLength(1);
    expect(harness.received[0]?.windowId).toBe("win-main");

    expect(
      await harness.coordinator.acknowledgeTransfer(main, {
        transferId: "tx-dock-multi",
        ok: true,
      }),
    ).toBe(true);

    const multiResult = await multiPanePromise;
    expect(multiResult.ok).toBe(true);
    expect(multiResult.shouldCloseSourceWindow).toBe(false);

    // Single-pane popout (no other panes or parked panes) signals shouldCloseSourceWindow: true.
    const singlePanePromise = harness.coordinator.startTransfer(
      popout,
      makeRequest({
        transferId: "tx-dock-single",
        mode: "return_to_origin",
        sourceWindowId: "win-popout",
        targetWindowId: "win-main",
        sourceHasOtherPanes: false,
      }),
    );
    await Promise.resolve();
    expect(
      await harness.coordinator.acknowledgeTransfer(main, {
        transferId: "tx-dock-single",
        ok: true,
      }),
    ).toBe(true);

    const singleResult = await singlePanePromise;
    expect(singleResult.ok).toBe(true);
    expect(singleResult.shouldCloseSourceWindow).toBe(true);
  });

  it("aborts on timeout, rolls back target, closes temporary window, and rejects late ACK", async () => {
    const main = makeFakeWindow("win-main");
    const harness = makeHarness([main], 100);

    const transferPromise = harness.coordinator.startTransfer(
      main,
      makeRequest({ transferId: "tx-timeout" }),
    );
    await flushMicrotasks();

    const created = harness.windows.get("win-created-1")!;
    expect(created).toBeDefined();

    harness.fireTimeouts();
    const result = await transferPromise;
    expect(result).toEqual({
      transferId: "tx-timeout",
      ok: false,
      targetWindowId: "win-created-1",
      reason: "timeout",
    });
    expect(harness.rollbacks).toEqual([
      { windowId: "win-created-1", payload: { transferId: "tx-timeout", reason: "timeout" } },
    ]);
    expect(harness.closed).toEqual(["win-created-1"]);

    // Late ACK after timeout must be rejected (returns false) so target rolls back instead of committing.
    const lateAckAccepted = await harness.coordinator.acknowledgeTransfer(created, {
      transferId: "tx-timeout",
      ok: true,
    });
    expect(lateAckAccepted).toBe(false);
  });

  it("keeps source intact and does not close origin window when target rejects with target_full or draft_conflict", async () => {
    const main = makeFakeWindow("win-main");
    const popout = makeFakeWindow("win-popout", { popout: true });
    const harness = makeHarness([main, popout]);

    const transferPromise = harness.coordinator.startTransfer(
      popout,
      makeRequest({
        transferId: "tx-full",
        mode: "return_to_origin",
        sourceWindowId: "win-popout",
        targetWindowId: "win-main",
        sourceHasOtherPanes: false,
      }),
    );
    await Promise.resolve();

    expect(
      await harness.coordinator.acknowledgeTransfer(main, {
        transferId: "tx-full",
        ok: false,
        reason: "target_full",
        message: "Target grid is full",
      }),
    ).toBe(true);

    const result = await transferPromise;
    expect(result).toEqual({
      transferId: "tx-full",
      ok: false,
      targetWindowId: "win-main",
      reason: "target_full",
      message: "Target grid is full",
    });
    expect(harness.closed).toEqual([]);
  });

  it("deduplicates repeated transferId and concurrent transfers for the same source pane", async () => {
    const main = makeFakeWindow("win-main");
    const harness = makeHarness([main]);

    const first = harness.coordinator.startTransfer(main, makeRequest({ transferId: "tx-dup-1" }));
    const concurrentSameThread = await harness.coordinator.startTransfer(
      main,
      makeRequest({ transferId: "tx-dup-2" }),
    );
    expect(concurrentSameThread).toEqual({
      transferId: "tx-dup-2",
      ok: false,
      reason: "duplicate_transfer",
    });

    await flushMicrotasks();
    const created = harness.windows.get("win-created-1")!;
    await harness.coordinator.acknowledgeTransfer(created, { transferId: "tx-dup-1", ok: true });
    expect((await first).ok).toBe(true);

    // Replaying an already-settled transferId is rejected.
    const replay = await harness.coordinator.startTransfer(
      main,
      makeRequest({ transferId: "tx-dup-1" }),
    );
    expect(replay.ok).toBe(false);
    expect(replay.reason).toBe("duplicate_transfer");
  });

  it("aborts cleanly when target closes mid-transfer and falls back to creating a primary window when origin is gone", async () => {
    const popout = makeFakeWindow("win-popout", { popout: true });
    const harness = makeHarness([popout]);

    // Origin window is missing and no other live window exists -> creates a fresh primary window.
    const transferPromise = harness.coordinator.startTransfer(
      popout,
      makeRequest({
        transferId: "tx-origin-gone",
        mode: "return_to_origin",
        sourceWindowId: "win-popout",
        targetWindowId: "win-closed-origin",
        sourceHasOtherPanes: false,
      }),
    );
    await flushMicrotasks();

    const createdPrimary = harness.windows.get("win-created-1")!;
    expect(createdPrimary).toBeDefined();
    expect(createdPrimary.popout).toBe(false);

    // Simulate user closing the newly created window before it ACKs.
    createdPrimary.destroyed = true;
    harness.coordinator.handleWindowClosed(createdPrimary.id);

    const result = await transferPromise;
    expect(result).toEqual({
      transferId: "tx-origin-gone",
      ok: false,
      targetWindowId: "win-created-1",
      reason: "target_closed",
    });
  });
});
