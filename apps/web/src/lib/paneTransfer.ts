import { scopedThreadKey, scopeThreadRef } from "@n1code/client-runtime/environment";
import type {
  EnvironmentId,
  PaneTransferAckReason,
  PaneTransferFocusSnapshot,
  PaneTransferIncomingPayload,
  PaneTransferRequest,
  PaneTransferResult,
  PaneTransferRollbackPayload,
  PaneTransferStateSnapshot,
  PaneTransferWindowBounds,
  ThreadId,
} from "@n1code/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { msg } from "gt-react";

import {
  exportComposerTransferSnapshot,
  flushComposerDraftStorage,
  importComposerTransferSnapshot,
  useComposerDraftStore,
  type UnrecoverableTransferAttachment,
} from "../composerDraftStore";
import {
  readTimelinePosition,
  rememberTimelinePosition,
  restoreTimelinePosition,
} from "../components/chat/timelineScrollAnchoring";
import { toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import { readLocalApi } from "../localApi";
import { exportThreadRightPanelSnapshot, importThreadRightPanelSnapshot } from "../rightPanelStore";
import {
  exportThreadTerminalUiSnapshot,
  importThreadTerminalUiSnapshot,
} from "../terminalUiStateStore";
import {
  getGridPanes,
  getSplitTargetKey,
  threadRouteTargetToPath,
  type WorkspaceGridPosition,
  type WorkspaceSplitTarget,
} from "../workspaceSplitLayout";
import { useWorkspaceSplitStore } from "../workspaceSplitStore";
import { readAttachmentUpload, retryAttachmentUpload } from "./attachmentUploadQueue";
import { navigateRouterToThreadTarget } from "./workspaceOpenIn";
import { createFreshDraftTargetForSplit, parseThreadRoutePath } from "./workspaceSplitDraft";

const ROLLBACK_RETENTION_MS = 60_000;

interface ActiveRollbackEntry {
  readonly rollback: () => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

const activeRollbacksByTransferId = new Map<string, ActiveRollbackEntry>();
const processedTransferIds = new Set<string>();
const pendingFocusRestoreByTargetKey = new Map<string, PaneTransferFocusSnapshot>();
let transferSequence = 0;

function generateTransferId(): string {
  transferSequence += 1;
  return `pane-tx-${Date.now()}-${transferSequence}`;
}

export function resolveDraftStoreKeyForTarget(target: WorkspaceSplitTarget): string {
  return target.kind === "draft" ? target.draftId : scopedThreadKey(target.threadRef);
}

export function resolveScopedThreadKeyForTarget(
  target: WorkspaceSplitTarget,
  fallbackDraftSession?: unknown,
): string | null {
  if (target.kind === "server") {
    return scopedThreadKey(target.threadRef);
  }
  const liveSession = useComposerDraftStore.getState().getDraftSession(target.draftId);
  if (liveSession) {
    return scopedThreadKey(scopeThreadRef(liveSession.environmentId, liveSession.threadId));
  }
  if (fallbackDraftSession && typeof fallbackDraftSession === "object") {
    const candidate = fallbackDraftSession as { environmentId?: unknown; threadId?: unknown };
    if (
      typeof candidate.environmentId === "string" &&
      candidate.environmentId.length > 0 &&
      typeof candidate.threadId === "string" &&
      candidate.threadId.length > 0
    ) {
      return scopedThreadKey(
        scopeThreadRef(candidate.environmentId as EnvironmentId, candidate.threadId as ThreadId),
      );
    }
  }
  return null;
}

function captureComposerFocusInPane(paneIndex: number): PaneTransferFocusSnapshot | undefined {
  if (typeof document === "undefined") return undefined;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return undefined;
  const paneEl = document.querySelector<HTMLElement>(
    `[data-n1-pane][data-pane-index="${paneIndex}"]`,
  );
  if (!paneEl || !paneEl.contains(active)) {
    return { composerFocused: false };
  }
  const composerEl = active.closest<HTMLElement>(
    '[data-chat-composer-editor="true"], [contenteditable="true"], textarea',
  );
  if (!composerEl || !paneEl.contains(composerEl)) {
    return { composerFocused: false };
  }
  if (composerEl instanceof HTMLTextAreaElement || composerEl instanceof HTMLInputElement) {
    const cursor =
      typeof composerEl.selectionStart === "number"
        ? Math.max(0, composerEl.selectionStart)
        : undefined;
    return {
      composerFocused: true,
      ...(cursor !== undefined ? { cursorOffset: cursor } : {}),
    };
  }
  // ContentEditable / Lexical editor: estimate plain-text cursor offset from the selection range.
  const selection = window.getSelection();
  if (selection && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0);
    if (composerEl.contains(range.endContainer)) {
      try {
        const prefixRange = document.createRange();
        prefixRange.selectNodeContents(composerEl);
        prefixRange.setEnd(range.endContainer, range.endOffset);
        const offset = Math.max(0, prefixRange.toString().length);
        return { composerFocused: true, cursorOffset: offset };
      } catch {
        // Fall through to focused without cursor offset.
      }
    }
  }
  return { composerFocused: true };
}

export function consumePendingTransferFocusRestore(
  target: WorkspaceSplitTarget,
): PaneTransferFocusSnapshot | null {
  const key = getSplitTargetKey(target);
  const pending = pendingFocusRestoreByTargetKey.get(key) ?? null;
  if (pending !== null) {
    pendingFocusRestoreByTargetKey.delete(key);
  }
  return pending;
}

export interface CapturedPaneTransferState {
  readonly state: PaneTransferStateSnapshot;
  readonly unrecoverableAttachments: ReadonlyArray<UnrecoverableTransferAttachment>;
}

export function capturePaneTransferState(
  target: WorkspaceSplitTarget,
  paneIndex: number,
): CapturedPaneTransferState {
  const draftKey = resolveDraftStoreKeyForTarget(target);
  const exportedDraft = exportComposerTransferSnapshot(draftKey, (id) => {
    const upload = readAttachmentUpload(id);
    if (!upload) return undefined;
    if (upload.status === "ready") {
      return {
        status: "ready",
        attachmentId: upload.attachmentId,
        environmentId: upload.environmentId,
      };
    }
    return { status: upload.status };
  });

  const scopedKey = resolveScopedThreadKeyForTarget(target, exportedDraft.draftSession);
  const timelinePos = scopedKey ? readTimelinePosition(scopedKey) : undefined;
  const terminalUi = scopedKey ? exportThreadTerminalUiSnapshot(scopedKey) : undefined;
  const rightPanel = scopedKey ? exportThreadRightPanelSnapshot(scopedKey) : undefined;
  const focus = captureComposerFocusInPane(paneIndex);

  const state: PaneTransferStateSnapshot = {
    ...(exportedDraft.draft !== null ? { draft: exportedDraft.draft } : {}),
    ...(exportedDraft.draftSession !== null ? { draftSession: exportedDraft.draftSession } : {}),
    ...(timelinePos !== undefined
      ? {
          timelinePosition: {
            rowId: timelinePos.rowId,
            offsetWithinRow: timelinePos.offsetWithinRow,
            scrollOffset: timelinePos.scrollOffset,
            atEnd: timelinePos.atEnd,
          },
        }
      : {}),
    ...(focus !== undefined ? { focus } : {}),
    ...(terminalUi !== undefined ? { terminalUi } : {}),
    ...(rightPanel !== undefined ? { rightPanel } : {}),
  };

  return {
    state,
    unrecoverableAttachments: exportedDraft.unrecoverableAttachments,
  };
}

function registerActiveRollback(transferId: string, rollback: () => void) {
  const existing = activeRollbacksByTransferId.get(transferId);
  if (existing) {
    clearTimeout(existing.timer);
  }
  const timer = setTimeout(() => {
    activeRollbacksByTransferId.delete(transferId);
  }, ROLLBACK_RETENTION_MS);
  activeRollbacksByTransferId.set(transferId, { rollback, timer });
}

export function handleIncomingPaneTransferRollback(payload: PaneTransferRollbackPayload): void {
  const entry = activeRollbacksByTransferId.get(payload.transferId);
  if (!entry) return;
  clearTimeout(entry.timer);
  activeRollbacksByTransferId.delete(payload.transferId);
  entry.rollback();
}

export function describeTransferFailure(
  reason: PaneTransferAckReason | undefined,
  customMessage?: string,
): { readonly title: string; readonly description: string } {
  if (customMessage && customMessage.trim().length > 0) {
    return {
      title: m(msg("Could not move panel")),
      description: customMessage,
    };
  }
  switch (reason) {
    case "target_full":
      return {
        title: m(msg("Target window is full")),
        description: m(
          msg("Close a split view or widen the target window first. The original panel was kept."),
        ),
      };
    case "target_constrained":
      return {
        title: m(msg("Target window is too narrow")),
        description: m(
          msg("Widen the target window to accept split views. The original panel was kept."),
        ),
      };
    case "draft_conflict":
      return {
        title: m(msg("Unsent draft conflict")),
        description: m(
          msg(
            "Both windows have different unsent drafts for this conversation. Kept both unchanged.",
          ),
        ),
      };
    case "timeout":
      return {
        title: m(msg("Panel move timed out")),
        description: m(msg("The target window did not respond in time. Try moving it again.")),
      };
    case "target_closed":
      return {
        title: m(msg("Target window closed")),
        description: m(
          msg("The target window closed before accepting the panel. The original panel was kept."),
        ),
      };
    case "duplicate_transfer":
      return {
        title: m(msg("Panel move already in progress")),
        description: m(msg("Wait for the current move to finish.")),
      };
    default:
      return {
        title: m(msg("Could not move panel")),
        description: m(msg("The original panel was kept unchanged. Try again.")),
      };
  }
}

export async function handleIncomingPaneTransfer(
  payload: PaneTransferIncomingPayload,
  context: {
    readonly router: AnyRouter;
    readonly currentPrimaryTarget: WorkspaceSplitTarget | null;
    readonly isBrandNewWindow: boolean;
  },
): Promise<void> {
  if (processedTransferIds.has(payload.transferId)) {
    return;
  }
  processedTransferIds.add(payload.transferId);

  const api = readLocalApi();
  const target = parseThreadRoutePath(payload.routePath);
  if (!target) {
    if (api) {
      await api.window.acknowledgePaneTransfer({
        transferId: payload.transferId,
        ok: false,
        reason: "invalid_target",
      });
    }
    return;
  }

  const rollbacks: Array<() => void> = [];
  const runAllRollbacks = () => {
    for (let i = rollbacks.length - 1; i >= 0; i -= 1) {
      rollbacks[i]!();
    }
  };

  // 1. Hydrate explicit draft + draftSession snapshot first (checks for unsent draft conflicts).
  const draftKey = resolveDraftStoreKeyForTarget(target);
  if (payload.state?.draft !== undefined || payload.state?.draftSession !== undefined) {
    const draftImport = importComposerTransferSnapshot(draftKey, {
      draft: payload.state.draft,
      draftSession: payload.state.draftSession,
    });
    if (!draftImport.ok) {
      if (api) {
        await api.window.acknowledgePaneTransfer({
          transferId: payload.transferId,
          ok: false,
          reason: draftImport.reason,
        });
      }
      return;
    }
    rollbacks.push(draftImport.rollback);
  }

  // 2. Seed timeline scroll anchor, terminal UI refs, right panel active tab, and optional composer focus.
  const scopedKey = resolveScopedThreadKeyForTarget(target, payload.state?.draftSession);
  if (scopedKey && payload.state?.timelinePosition) {
    const previousTimeline = readTimelinePosition(scopedKey);
    const pos = payload.state.timelinePosition;
    rememberTimelinePosition(
      scopedKey,
      {
        rowId: pos.rowId,
        offsetWithinRow: pos.offsetWithinRow,
        scrollOffset: pos.scrollOffset,
        atEnd: pos.atEnd,
      },
      pos.atEnd,
    );
    rollbacks.push(() => restoreTimelinePosition(scopedKey, previousTimeline));
  }
  if (scopedKey && payload.state?.terminalUi !== undefined) {
    const terminalImport = importThreadTerminalUiSnapshot(scopedKey, payload.state.terminalUi);
    rollbacks.push(terminalImport.rollback);
  }
  if (scopedKey && payload.state?.rightPanel !== undefined) {
    const panelImport = importThreadRightPanelSnapshot(scopedKey, payload.state.rightPanel);
    rollbacks.push(panelImport.rollback);
  }
  const targetKey = getSplitTargetKey(target);
  if (payload.state?.focus?.composerFocused) {
    const prevFocus = pendingFocusRestoreByTargetKey.get(targetKey);
    pendingFocusRestoreByTargetKey.set(targetKey, payload.state.focus);
    rollbacks.push(() => {
      if (prevFocus === undefined) {
        pendingFocusRestoreByTargetKey.delete(targetKey);
      } else {
        pendingFocusRestoreByTargetKey.set(targetKey, prevFocus);
      }
    });
  }

  // 3. Place the pane into this window's split grid without replacing any existing pane.
  const store = useWorkspaceSplitStore.getState();
  const placed = store.receiveTransferredPane(context.currentPrimaryTarget, target, {
    originWindowId: payload.originWindowId,
    ...(payload.originSlot !== undefined ? { originSlot: payload.originSlot } : {}),
    isBrandNewWindow: context.isBrandNewWindow,
  });

  if (!placed.ok) {
    runAllRollbacks();
    if (api) {
      await api.window.acknowledgePaneTransfer({
        transferId: payload.transferId,
        ok: false,
        reason: placed.reason,
      });
    }
    return;
  }

  const prevPrimaryTarget = context.currentPrimaryTarget;
  rollbacks.push(() => {
    placed.rollback();
    if (placed.primaryChanged && prevPrimaryTarget) {
      void navigateRouterToThreadTarget(context.router, prevPrimaryTarget);
    }
  });

  if (placed.primaryChanged) {
    await navigateRouterToThreadTarget(context.router, placed.primaryTarget);
  }

  // Register rollback before sending ACK so an immediate rollback signal is never missed.
  registerActiveRollback(payload.transferId, runAllRollbacks);

  if (api) {
    const accepted = await api.window.acknowledgePaneTransfer({
      transferId: payload.transferId,
      ok: true,
      focusedExisting: placed.focusedExisting,
    });
    if (!accepted) {
      // Main already aborted/timed out this transfer — undo temporary target state immediately.
      handleIncomingPaneTransferRollback({ transferId: payload.transferId, reason: "timeout" });
    }
  }
}

export async function executePaneTransfer(input: {
  readonly router: AnyRouter;
  readonly mode: "new_window" | "return_to_origin";
  readonly primaryTarget: WorkspaceSplitTarget;
  readonly paneIndex: number;
  readonly target: WorkspaceSplitTarget;
  readonly originSlot?: WorkspaceGridPosition | undefined;
  readonly targetWindowId?: string | undefined;
  readonly windowBounds?: PaneTransferWindowBounds | undefined;
}): Promise<PaneTransferResult | null> {
  const api = readLocalApi();
  if (!api) return null;

  const targetKey = getSplitTargetKey(input.target);
  const splitStore = useWorkspaceSplitStore.getState();
  if (splitStore.transferringThreadKeys.includes(targetKey)) {
    return null;
  }

  // Capture latest working state and validate that every attachment is recoverable in the target window.
  const captured = capturePaneTransferState(input.target, input.paneIndex);
  if (captured.unrecoverableAttachments.length > 0) {
    const failedAttachments = captured.unrecoverableAttachments.filter(
      (item) => item.reason === "failed",
    );
    const uploadingAttachments = captured.unrecoverableAttachments.filter(
      (item) => item.reason === "uploading",
    );
    if (failedAttachments.length > 0) {
      toastManager.add({
        type: "error",
        title: m(msg("Attachment upload failed")),
        description: m(
          msg("Retry failed attachment uploads before moving this panel so files are not lost."),
        ),
        actionProps: {
          children: m(msg("Retry uploads")),
          onClick: () => {
            const draftStore = useComposerDraftStore.getState();
            const draftKey = resolveDraftStoreKeyForTarget(input.target);
            const currentDraft = draftStore.draftsByThreadKey[draftKey];
            const environmentId =
              input.target.kind === "server"
                ? input.target.threadRef.environmentId
                : draftStore.getDraftSession(input.target.draftId)?.environmentId;
            if (!currentDraft || !environmentId) return;
            const draftTarget =
              input.target.kind === "draft" ? input.target.draftId : input.target.threadRef;
            for (const item of failedAttachments) {
              const attachment =
                item.kind === "image"
                  ? currentDraft.images.find((entry) => entry.id === item.id)
                  : currentDraft.files.find((entry) => entry.id === item.id);
              if (attachment) {
                retryAttachmentUpload({ environmentId, image: attachment, draftTarget });
              }
            }
          },
        },
      });
    } else if (uploadingAttachments.length > 0) {
      toastManager.add({
        type: "info",
        title: m(msg("Waiting for attachments")),
        description: m(
          msg("Attachments are still uploading. Try moving this panel once uploads finish."),
        ),
      });
    } else {
      toastManager.add({
        type: "warning",
        title: m(msg("Attachments not ready to move")),
        description: m(
          msg("Some local attachments have not finished preparing. The original panel was kept."),
        ),
      });
    }
    return null;
  }

  // Flush debounced draft storage as a secondary safety belt alongside the explicit transfer snapshot.
  flushComposerDraftStorage();

  const windowIdentity = api.window.getWindowIdentity();
  const panes = getGridPanes(splitStore, input.primaryTarget);
  const resolvedPane = panes[input.paneIndex];
  const originSlot: WorkspaceGridPosition | undefined =
    input.originSlot ??
    (resolvedPane ? { col: resolvedPane.col, row: resolvedPane.row } : undefined);
  const sourceHasOtherPanes = splitStore.extraPanes.length > 0 || splitStore.parkedPanes.length > 0;

  const storedOrigin = splitStore.paneOrigins[targetKey];
  const resolvedTargetWindowId =
    input.mode === "return_to_origin"
      ? (input.targetWindowId ?? storedOrigin?.windowId)
      : undefined;
  const resolvedOriginSlot =
    input.mode === "return_to_origin" ? (storedOrigin?.slot ?? input.originSlot) : originSlot;

  const request: PaneTransferRequest = {
    transferId: generateTransferId(),
    mode: input.mode,
    routePath: threadRouteTargetToPath(input.target),
    threadKey: targetKey,
    sourceWindowId: windowIdentity.windowId,
    sourcePaneIndex: input.paneIndex,
    sourceHasOtherPanes,
    ...(resolvedTargetWindowId !== undefined ? { targetWindowId: resolvedTargetWindowId } : {}),
    ...(resolvedOriginSlot !== undefined ? { originSlot: resolvedOriginSlot } : {}),
    ...(input.windowBounds !== undefined ? { windowBounds: input.windowBounds } : {}),
    state: captured.state,
  };

  splitStore.setThreadTransferring(targetKey, true);
  try {
    const result = await api.window.transferPane(request);
    if (!result.ok) {
      const failure = describeTransferFailure(result.reason, result.message);
      toastManager.add({
        type: result.reason === "duplicate_transfer" ? "info" : "warning",
        title: failure.title,
        description: failure.description,
      });
      return result;
    }

    // Target confirmed receipt! Now safely remove the pane from this source window.
    const latestState = useWorkspaceSplitStore.getState();
    latestState.clearPaneOrigin(targetKey);
    const hasSplitExtras = latestState.extraPanes.length > 0;
    const hasParked = latestState.parkedPanes.length > 0;

    if (hasSplitExtras) {
      const currentPaneIndex = getGridPanes(latestState, input.primaryTarget).findIndex(
        (pane) => getSplitTargetKey(pane.target) === targetKey,
      );
      if (currentPaneIndex !== -1) {
        const removed = latestState.removePaneForTransfer(input.primaryTarget, currentPaneIndex);
        if (removed.primaryChanged) {
          void navigateRouterToThreadTarget(input.router, removed.primaryTarget);
        }
      }
      return result;
    }

    // This pane was the sole visible pane in the source window.
    if (result.shouldCloseSourceWindow && !hasParked) {
      await api.window.closeCurrentWindow();
      return result;
    }

    // Main window (or window with parked panes) moved its sole visible pane: preserve strict Move
    // semantics by switching the source window to a fresh empty draft rather than leaving a copy.
    if (!result.focusedExisting || windowIdentity.isPrimary) {
      const freshDraft = createFreshDraftTargetForSplit(input.target);
      if (freshDraft) {
        void navigateRouterToThreadTarget(input.router, freshDraft);
      } else {
        void input.router.navigate({ to: "/" });
      }
    }
    return result;
  } finally {
    useWorkspaceSplitStore.getState().setThreadTransferring(targetKey, false);
  }
}

export function __resetPaneTransferRuntimeForTests(): void {
  for (const entry of activeRollbacksByTransferId.values()) {
    clearTimeout(entry.timer);
  }
  activeRollbacksByTransferId.clear();
  processedTransferIds.clear();
  pendingFocusRestoreByTargetKey.clear();
}
