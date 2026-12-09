import {
  scopedProjectKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@n1code/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@n1code/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  DraftId,
  exportComposerTransferSnapshot,
  importComposerTransferSnapshot,
  useComposerDraftStore,
} from "../composerDraftStore";
import {
  readTimelinePosition,
  rememberTimelinePosition,
  restoreTimelinePosition,
} from "../components/chat/timelineScrollAnchoring";
import {
  createEmptyGridState,
  openInSplitGrid,
  openInSplitGridForTransfer,
  type WorkspaceSplitTarget,
} from "../workspaceSplitLayout";
import { createWorkspaceSplitStore } from "../workspaceSplitStore";

const ENV_ID = EnvironmentId.make("env-local");
const PROJECT_REF = scopeProjectRef(ENV_ID, ProjectId.make("proj-1"));

function serverTarget(id: string): WorkspaceSplitTarget {
  return { kind: "server", threadRef: scopeThreadRef(ENV_ID, ThreadId.make(id)) };
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

describe("pane transfer state & non-replacing grid placement", () => {
  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    });
  });

  it("never silently replaces existing panes when target grid is full", () => {
    const t1 = serverTarget("t-1");
    const t2 = serverTarget("t-2");
    const t3 = serverTarget("t-3");
    const t4 = serverTarget("t-4");
    const t5 = serverTarget("t-5");

    // Fill a 2-column × 2-row grid completely (4 panes at maxColumns = 2)
    let state = createEmptyGridState();
    state = openInSplitGrid(state, t1, t2, { maxColumns: 2 }).state;
    state = openInSplitGrid(state, t1, t3, {
      maxColumns: 2,
      placement: "below",
      focusedPaneIndex: 0,
    }).state;
    state = openInSplitGrid(state, t1, t4, {
      maxColumns: 2,
      placement: "below",
      focusedPaneIndex: 2,
    }).state;

    const fullResult = openInSplitGridForTransfer(state, t1, t5, {
      maxColumns: 2,
      originSlot: { col: 1, row: 0 },
    });
    expect(fullResult).toEqual({ status: "target_full" });
  });

  it("restores near originSlot without overwriting occupants and focuses already-open threads", () => {
    const t1 = serverTarget("t-1");
    const t2 = serverTarget("t-2");
    const t3 = serverTarget("t-3");

    // Single pane window: returning a panel with originSlot (1, 0) opens side-by-side instead of replacing t1.
    const placed = openInSplitGridForTransfer(createEmptyGridState(), t1, t2, {
      maxColumns: 3,
      originSlot: { col: 1, row: 0 },
    });
    expect(placed.status).toBe("inserted");
    if (placed.status !== "inserted") return;
    expect(placed.primaryTarget).toEqual(t1);
    expect(placed.state.extraPanes).toHaveLength(1);
    expect(placed.state.extraPanes[0]?.pos).toEqual({ col: 1, row: 0 });

    // Returning t3 with originSlot (1, 1) restores into column 1 row 1.
    const placedRow1 = openInSplitGridForTransfer(placed.state, t1, t3, {
      maxColumns: 3,
      originSlot: { col: 1, row: 1 },
    });
    expect(placedRow1.status).toBe("inserted");
    if (placedRow1.status !== "inserted") return;
    expect(
      placedRow1.state.extraPanes.find(
        (p) => p.target.kind === "server" && p.target.threadRef.threadId === ThreadId.make("t-3"),
      )?.pos,
    ).toEqual({
      col: 1,
      row: 1,
    });

    // Returning an already-open thread focuses it without duplicating.
    const dup = openInSplitGridForTransfer(placedRow1.state, t1, t2, { maxColumns: 3 });
    expect(dup.status).toBe("focused_existing");
  });

  it("detects unrecoverable uploading/failed attachments and protects against draft conflicts with rollback", () => {
    const draftId = DraftId.make("draft-tx-1");
    const threadId = ThreadId.make("thread-tx-1");
    const store = useComposerDraftStore.getState();

    store.createStandaloneDraftThread(scopedProjectKey(PROJECT_REF), PROJECT_REF, draftId, {
      threadId,
    });
    store.setPrompt(draftId, "unsent prompt in source");
    useComposerDraftStore.setState((current) => ({
      draftsByThreadKey: {
        ...current.draftsByThreadKey,
        [draftId]: {
          ...current.draftsByThreadKey[draftId]!,
          files: [
            {
              type: "file",
              id: "file-uploading",
              name: "spec.pdf",
              mimeType: "application/pdf",
              sizeBytes: 1200,
              file: new File(["hello"], "spec.pdf", { type: "application/pdf" }),
            },
          ],
        },
      },
    }));

    // Still uploading -> unrecoverable
    const uploadingExport = exportComposerTransferSnapshot(draftId, () => ({
      status: "uploading",
    }));
    expect(uploadingExport.unrecoverableAttachments).toEqual([
      { id: "file-uploading", name: "spec.pdf", kind: "file", reason: "uploading" },
    ]);

    // Upload failed -> unrecoverable with failed reason
    const failedExport = exportComposerTransferSnapshot(draftId, () => ({
      status: "failed",
    }));
    expect(failedExport.unrecoverableAttachments).toEqual([
      { id: "file-uploading", name: "spec.pdf", kind: "file", reason: "failed" },
    ]);

    // Upload ready -> recoverable with server attachmentId injected!
    const readyExport = exportComposerTransferSnapshot(draftId, () => ({
      status: "ready",
      attachmentId: "att-123",
      environmentId: ENV_ID,
    }));
    expect(readyExport.unrecoverableAttachments).toEqual([]);
    expect(readyExport.draft?.files?.[0]?.attachmentId).toBe("att-123");

    // Simulate a different unsent draft already existing in target -> must reject as draft_conflict!
    store.setPrompt(draftId, "different local edits in target");
    const conflict = importComposerTransferSnapshot(draftId, {
      draft: readyExport.draft,
      draftSession: readyExport.draftSession,
    });
    expect(conflict).toEqual({ ok: false, reason: "draft_conflict" });
    expect(useComposerDraftStore.getState().draftsByThreadKey[draftId]?.prompt).toBe(
      "different local edits in target",
    );

    // Importing into a clean target succeeds and rollback restores the exact prior state.
    useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
    const imported = importComposerTransferSnapshot(draftId, {
      draft: readyExport.draft,
      draftSession: readyExport.draftSession,
    });
    expect(imported.ok).toBe(true);
    expect(useComposerDraftStore.getState().draftsByThreadKey[draftId]?.prompt).toContain(
      "unsent prompt in source",
    );
    expect(
      useComposerDraftStore.getState().draftsByThreadKey[draftId]?.files[0]?.uploadedAttachmentId,
    ).toBe("att-123");
    if (imported.ok) {
      imported.rollback();
    }
    expect(useComposerDraftStore.getState().draftsByThreadKey[draftId]).toBeUndefined();
    expect(useComposerDraftStore.getState().draftThreadsByThreadKey[draftId]).toBeUndefined();
  });

  it("removes pane for transfer without pushing reopenClosedStack and supports grid receive rollback", () => {
    const splitStore = createWorkspaceSplitStore({ storage: createMemoryStorage() });
    const t1 = serverTarget("t-1");
    const t2 = serverTarget("t-2");
    const t3 = serverTarget("t-3");

    splitStore.getState().setHostSize(1200, 900, t1);
    splitStore.getState().openInSplit(t1, t2);
    expect(splitStore.getState().extraPanes).toHaveLength(1);

    // Transfer removal does NOT enter reopenClosedStack.
    splitStore.getState().removePaneForTransfer(t1, 1);
    expect(splitStore.getState().extraPanes).toHaveLength(0);
    expect(splitStore.getState().reopenClosedStack).toEqual([]);

    // Receiving a transferred pane can be cleanly rolled back on late ACK / timeout.
    const received = splitStore.getState().receiveTransferredPane(t1, t3, {
      originWindowId: "win-popout",
      originSlot: { col: 1, row: 0 },
    });
    expect(received.ok).toBe(true);
    expect(splitStore.getState().extraPanes).toHaveLength(1);
    if (received.ok) {
      received.rollback();
    }
    expect(splitStore.getState().extraPanes).toHaveLength(0);
  });

  it("restores previous timeline position on rollback", () => {
    const key = "env-local:thread-scroll";
    restoreTimelinePosition(key, undefined);
    rememberTimelinePosition(
      key,
      { rowId: "msg-4", offsetWithinRow: 12, scrollOffset: 420, atEnd: false },
      false,
    );
    expect(readTimelinePosition(key)?.rowId).toBe("msg-4");
    expect(readTimelinePosition(key)?.atEnd).toBe(false);
    restoreTimelinePosition(key, undefined);
    expect(readTimelinePosition(key)).toBeUndefined();
  });
});
