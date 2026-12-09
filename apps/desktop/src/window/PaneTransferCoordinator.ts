import type {
  OpenNewWindowOptions,
  PaneTransferAckReason,
  PaneTransferIncomingPayload,
  PaneTransferRequest,
  PaneTransferResult,
  PaneTransferRollbackPayload,
  PaneTransferTargetAck,
} from "@n1code/contracts";

export const DEFAULT_PANE_TRANSFER_TIMEOUT_MS = 8_000;
const SETTLED_TRANSFER_RETENTION_MS = 60_000;

export interface PaneTransferWindowLike {
  readonly isDestroyed: () => boolean;
}

export interface PaneTransferCoordinatorHost<TWindow extends PaneTransferWindowLike> {
  readonly getWindowId: (window: TWindow) => string;
  readonly getWindowById: (windowId: string) => TWindow | undefined;
  readonly listLiveWindows: () => ReadonlyArray<TWindow>;
  readonly getMainWindow: () => TWindow | undefined;
  readonly isPopoutWindow: (window: TWindow) => boolean;
  readonly findOtherWindowWithThread: (
    threadKey: string,
    excludeWindow: TWindow,
  ) => TWindow | undefined;
  readonly createTargetWindow: (options: {
    readonly isPrimary: boolean;
    readonly openOptions: OpenNewWindowOptions;
  }) => Promise<TWindow | undefined>;
  readonly revealWindow: (window: TWindow) => Promise<void>;
  readonly closeWindowSafely: (window: TWindow) => Promise<void>;
  readonly sendReceive: (window: TWindow, payload: PaneTransferIncomingPayload) => void;
  readonly sendRollback: (window: TWindow, payload: PaneTransferRollbackPayload) => void;
  readonly markThreadOpenInWindow: (window: TWindow, threadKey: string) => void;
  readonly onTargetWindowUnavailable?: (window: TWindow, onUnavailable: () => void) => () => void;
  readonly scheduleTimeout: (ms: number, onTimeout: () => void) => () => void;
  readonly now: () => number;
  readonly timeoutMs?: number;
}

interface ActiveTransfer<TWindow extends PaneTransferWindowLike> {
  readonly request: PaneTransferRequest;
  readonly callerWindow: TWindow;
  readonly targetWindow: TWindow;
  readonly targetWindowId: string;
  readonly createdByTransfer: boolean;
  readonly sourceThreadKey: string;
  status: "pending" | "committed" | "aborted";
  readonly resolve: (result: PaneTransferResult) => void;
  readonly cancelTimeout: () => void;
  readonly detachUnavailableListener: () => void;
}

interface SettledTransferRecord {
  readonly status: "committed" | "aborted";
  readonly settledAt: number;
}

export interface PaneTransferCoordinator<TWindow extends PaneTransferWindowLike> {
  readonly startTransfer: (
    callerWindow: TWindow,
    request: PaneTransferRequest,
  ) => Promise<PaneTransferResult>;
  readonly claimPendingDeliveries: (window: TWindow) => ReadonlyArray<PaneTransferIncomingPayload>;
  readonly acknowledgeTransfer: (
    senderWindow: TWindow,
    ack: PaneTransferTargetAck,
  ) => Promise<boolean>;
  readonly handleWindowClosed: (windowId: string) => void;
  readonly dispose: () => void;
}

export function createPaneTransferCoordinator<TWindow extends PaneTransferWindowLike>(
  host: PaneTransferCoordinatorHost<TWindow>,
): PaneTransferCoordinator<TWindow> {
  const timeoutMs = host.timeoutMs ?? DEFAULT_PANE_TRANSFER_TIMEOUT_MS;
  const now = host.now;

  const pendingTransfers = new Map<string, ActiveTransfer<TWindow>>();
  const settledTransfers = new Map<string, SettledTransferRecord>();
  const inFlightBySourceThread = new Map<string, string>();
  const queuedDeliveriesByWindowId = new Map<string, Map<string, PaneTransferIncomingPayload>>();

  const pruneSettledTransfers = () => {
    const cutoff = now() - SETTLED_TRANSFER_RETENTION_MS;
    for (const [transferId, record] of settledTransfers) {
      if (record.settledAt < cutoff) {
        settledTransfers.delete(transferId);
      }
    }
  };

  const removeQueuedDelivery = (targetWindowId: string, transferId: string) => {
    const queue = queuedDeliveriesByWindowId.get(targetWindowId);
    if (!queue) return;
    queue.delete(transferId);
    if (queue.size === 0) {
      queuedDeliveriesByWindowId.delete(targetWindowId);
    }
  };

  const cleanupActiveTransfer = (
    transfer: ActiveTransfer<TWindow>,
    finalStatus: "committed" | "aborted",
  ) => {
    transfer.status = finalStatus;
    transfer.cancelTimeout();
    transfer.detachUnavailableListener();
    pendingTransfers.delete(transfer.request.transferId);
    if (inFlightBySourceThread.get(transfer.sourceThreadKey) === transfer.request.transferId) {
      inFlightBySourceThread.delete(transfer.sourceThreadKey);
    }
    removeQueuedDelivery(transfer.targetWindowId, transfer.request.transferId);
    settledTransfers.set(transfer.request.transferId, {
      status: finalStatus,
      settledAt: now(),
    });
    pruneSettledTransfers();
  };

  const abortTransfer = (
    transferId: string,
    reason: PaneTransferAckReason,
    options?: {
      readonly message?: string | undefined;
      readonly sendRollbackToTarget?: boolean | undefined;
    },
  ) => {
    const transfer = pendingTransfers.get(transferId);
    if (!transfer || transfer.status !== "pending") return;

    cleanupActiveTransfer(transfer, "aborted");

    if (!transfer.targetWindow.isDestroyed()) {
      if (options?.sendRollbackToTarget !== false) {
        host.sendRollback(transfer.targetWindow, { transferId, reason });
      }
      if (transfer.createdByTransfer) {
        void host.closeWindowSafely(transfer.targetWindow);
      }
    }

    transfer.resolve({
      transferId,
      ok: false,
      targetWindowId: transfer.targetWindowId,
      reason,
      ...(options?.message !== undefined ? { message: options.message } : {}),
    });
  };

  const resolveTargetForTransfer = async (
    callerWindow: TWindow,
    request: PaneTransferRequest,
  ): Promise<{ readonly window: TWindow; readonly createdByTransfer: boolean } | null> => {
    if (request.mode === "new_window") {
      const existing = host.findOtherWindowWithThread(request.threadKey, callerWindow);
      if (existing && !existing.isDestroyed()) {
        return { window: existing, createdByTransfer: false };
      }
      const created = await host.createTargetWindow({
        isPrimary: false,
        openOptions: {
          routePath: request.routePath,
          popout: true,
          sidebarCollapsed: true,
          ...(request.windowBounds?.x !== undefined ? { x: request.windowBounds.x } : {}),
          ...(request.windowBounds?.y !== undefined ? { y: request.windowBounds.y } : {}),
          ...(request.windowBounds?.width !== undefined
            ? { width: request.windowBounds.width }
            : {}),
          ...(request.windowBounds?.height !== undefined
            ? { height: request.windowBounds.height }
            : {}),
        },
      });
      if (!created || created.isDestroyed()) return null;
      return { window: created, createdByTransfer: true };
    }

    // return_to_origin: prefer explicit origin window, then primary main window, then sole/first other live window,
    // or spawn a fresh primary window if every other workbench window was closed.
    const requestedTargetId = request.targetWindowId?.trim();
    if (requestedTargetId && requestedTargetId.length > 0) {
      const origin = host.getWindowById(requestedTargetId);
      if (origin && origin !== callerWindow && !origin.isDestroyed()) {
        return { window: origin, createdByTransfer: false };
      }
    }

    const mainWindow = host.getMainWindow();
    if (mainWindow && mainWindow !== callerWindow && !mainWindow.isDestroyed()) {
      return { window: mainWindow, createdByTransfer: false };
    }

    const otherLive = host
      .listLiveWindows()
      .find((candidate) => candidate !== callerWindow && !candidate.isDestroyed());
    if (otherLive) {
      return { window: otherLive, createdByTransfer: false };
    }

    const createdPrimary = await host.createTargetWindow({
      isPrimary: true,
      openOptions: {
        routePath: request.routePath,
      },
    });
    if (!createdPrimary || createdPrimary.isDestroyed()) return null;
    return { window: createdPrimary, createdByTransfer: true };
  };

  const startTransfer = async (
    callerWindow: TWindow,
    request: PaneTransferRequest,
  ): Promise<PaneTransferResult> => {
    pruneSettledTransfers();
    const transferId = request.transferId.trim();
    const callerWindowId = host.getWindowId(callerWindow);
    const sourceThreadKey = `${callerWindowId}:${request.threadKey}`;

    if (
      transferId.length === 0 ||
      pendingTransfers.has(transferId) ||
      settledTransfers.has(transferId) ||
      inFlightBySourceThread.has(sourceThreadKey)
    ) {
      return {
        transferId: request.transferId,
        ok: false,
        reason: "duplicate_transfer",
      };
    }

    // Reserve the slot immediately before awaiting async window creation so rapid double-clicks cannot race.
    inFlightBySourceThread.set(sourceThreadKey, transferId);

    let resolved: { readonly window: TWindow; readonly createdByTransfer: boolean } | null = null;
    try {
      resolved = await resolveTargetForTransfer(callerWindow, request);
    } catch {
      resolved = null;
    }

    if (!resolved || resolved.window.isDestroyed()) {
      if (inFlightBySourceThread.get(sourceThreadKey) === transferId) {
        inFlightBySourceThread.delete(sourceThreadKey);
      }
      return {
        transferId,
        ok: false,
        reason: "target_unavailable",
      };
    }

    if (callerWindow.isDestroyed()) {
      if (inFlightBySourceThread.get(sourceThreadKey) === transferId) {
        inFlightBySourceThread.delete(sourceThreadKey);
      }
      if (resolved.createdByTransfer && !resolved.window.isDestroyed()) {
        void host.closeWindowSafely(resolved.window);
      }
      return {
        transferId,
        ok: false,
        reason: "aborted",
      };
    }

    const targetWindow = resolved.window;
    const targetWindowId = host.getWindowId(targetWindow);
    const incomingPayload: PaneTransferIncomingPayload = {
      transferId,
      mode: request.mode,
      routePath: request.routePath,
      threadKey: request.threadKey,
      originWindowId: callerWindowId,
      ...(request.originSlot !== undefined ? { originSlot: request.originSlot } : {}),
      ...(request.state !== undefined ? { state: request.state } : {}),
    };

    return await new Promise<PaneTransferResult>((resolve) => {
      const cancelTimeout = host.scheduleTimeout(timeoutMs, () => {
        abortTransfer(transferId, "timeout", { sendRollbackToTarget: true });
      });

      const detachUnavailableListener =
        host.onTargetWindowUnavailable?.(targetWindow, () => {
          abortTransfer(transferId, "target_closed", { sendRollbackToTarget: false });
        }) ?? (() => {});

      const active: ActiveTransfer<TWindow> = {
        request,
        callerWindow,
        targetWindow,
        targetWindowId,
        createdByTransfer: resolved.createdByTransfer,
        sourceThreadKey,
        status: "pending",
        resolve,
        cancelTimeout,
        detachUnavailableListener,
      };
      pendingTransfers.set(transferId, active);

      const queue =
        queuedDeliveriesByWindowId.get(targetWindowId) ??
        new Map<string, PaneTransferIncomingPayload>();
      queue.set(transferId, incomingPayload);
      queuedDeliveriesByWindowId.set(targetWindowId, queue);

      // Existing live windows already have their renderer subscribed; push right away.
      // Newly created windows claim queued deliveries as soon as their renderer mounts.
      if (!resolved.createdByTransfer) {
        host.sendReceive(targetWindow, incomingPayload);
      }
    });
  };

  const claimPendingDeliveries = (window: TWindow): ReadonlyArray<PaneTransferIncomingPayload> => {
    const windowId = host.getWindowId(window);
    const queue = queuedDeliveriesByWindowId.get(windowId);
    if (!queue || queue.size === 0) return [];
    const payloads: PaneTransferIncomingPayload[] = [];
    for (const [transferId, payload] of queue) {
      const active = pendingTransfers.get(transferId);
      if (active && active.status === "pending") {
        payloads.push(payload);
      }
    }
    queuedDeliveriesByWindowId.delete(windowId);
    return payloads;
  };

  const acknowledgeTransfer = async (
    senderWindow: TWindow,
    ack: PaneTransferTargetAck,
  ): Promise<boolean> => {
    const transfer = pendingTransfers.get(ack.transferId);
    if (!transfer || transfer.status !== "pending") {
      // Late or unknown ACK after timeout/abort: reject so target rolls back any temporary pane.
      return false;
    }
    const senderWindowId = host.getWindowId(senderWindow);
    if (senderWindowId !== transfer.targetWindowId) {
      return false;
    }

    if (!ack.ok) {
      abortTransfer(ack.transferId, ack.reason ?? "aborted", {
        ...(ack.message !== undefined ? { message: ack.message } : {}),
        sendRollbackToTarget: false,
      });
      return true;
    }

    cleanupActiveTransfer(transfer, "committed");
    host.markThreadOpenInWindow(transfer.targetWindow, transfer.request.threadKey);
    if (!transfer.targetWindow.isDestroyed()) {
      await host.revealWindow(transfer.targetWindow);
    }

    const shouldCloseSourceWindow =
      !transfer.request.sourceHasOtherPanes && host.isPopoutWindow(transfer.callerWindow);

    transfer.resolve({
      transferId: ack.transferId,
      ok: true,
      targetWindowId: transfer.targetWindowId,
      ...(ack.focusedExisting !== undefined ? { focusedExisting: ack.focusedExisting } : {}),
      shouldCloseSourceWindow,
    });
    return true;
  };

  const handleWindowClosed = (windowId: string) => {
    queuedDeliveriesByWindowId.delete(windowId);
    for (const [transferId, transfer] of Array.from(pendingTransfers)) {
      if (transfer.targetWindowId === windowId) {
        abortTransfer(transferId, "target_closed", { sendRollbackToTarget: false });
      } else if (host.getWindowId(transfer.callerWindow) === windowId) {
        abortTransfer(transferId, "aborted", { sendRollbackToTarget: true });
      }
    }
  };

  const dispose = () => {
    for (const transferId of Array.from(pendingTransfers.keys())) {
      abortTransfer(transferId, "aborted", { sendRollbackToTarget: true });
    }
    queuedDeliveriesByWindowId.clear();
    inFlightBySourceThread.clear();
  };

  return {
    startTransfer,
    claimPendingDeliveries,
    acknowledgeTransfer,
    handleWindowClosed,
    dispose,
  };
}
