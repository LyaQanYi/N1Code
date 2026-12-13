import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@n1code/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ComposerDraft } from "./use-composer-drafts";

const state = vi.hoisted(() => ({
  draft: {
    text: "Ship it",
    attachments: [],
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    orchestrationMode: "orchestrate" as const,
  } as ComposerDraft,
  enqueueThreadOutboxMessage: vi.fn(async () => undefined),
  clearComposerDraftContent: vi.fn(),
  clearThreadComposerError: vi.fn(),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: (values: { readonly ios?: unknown }) => values.ios },
}));

vi.mock("gt-react-native", () => ({
  msg: (value: string) => value,
  useLocale: () => "en",
  useMessages: () => (value: string) => value,
  plural: () => "",
  part: () => "",
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: <T>(initial: T | (() => T)) => [
    typeof initial === "function" ? (initial as () => T)() : initial,
    vi.fn(),
  ],
  useRef: <T>(initial: T) => ({ current: initial }),
  useEffect: vi.fn(),
}));

vi.mock("@effect/atom-react", async () => {
  const { appAtomRegistry } = await import("./atom-registry");
  return {
    useAtomValue: (atom: Parameters<typeof appAtomRegistry.get>[0]) => appAtomRegistry.get(atom),
  };
});

vi.mock("../components/ui/Dialog", () => ({
  alert: vi.fn(),
}));

vi.mock("./use-composer-attachment-actions", () => ({
  useComposerAttachmentActions: () => ({
    onPickDraftMedia: vi.fn(),
    onPickDraftFiles: vi.fn(),
    onNativePasteImages: vi.fn(),
    onNativePasteText: vi.fn(),
    onAttachPreviewFile: vi.fn(),
  }),
}));

vi.mock("./session", () => ({
  readEnvironmentScope: (_envId: unknown, scope: string) => scope === AuthOrchestrationOperateScope,
}));

vi.mock("../lib/clock", () => ({
  useNowMinuteMs: () => 0,
}));

vi.mock("../lib/uuid", () => ({
  uuidv4: () => "00000000-0000-4000-8000-000000000010",
}));

vi.mock("../lib/commandMetadata", () => ({
  makeQueuedMessageMetadata: () => ({
    messageId: "message-1",
    commandId: "command-1",
    createdAt: "2026-12-13T09:00:00.000Z",
  }),
}));

vi.mock("../lib/modelOptions", () => ({
  describeUnavailableModelSelection: () => ({ title: "", detail: "" }),
  isModelSelectionUnavailable: () => false,
}));

vi.mock("../lib/composerAttachmentPreviewRetention", () => ({
  retainComposerAttachmentFileForPreview: () => () => {},
}));

vi.mock("../lib/attachmentUpload", () => ({
  prepareTurnAttachments: vi.fn(),
}));

vi.mock("../lib/composerImages", () => ({
  isFileBackedComposerAttachment: () => false,
}));

vi.mock("../i18n/messages", () => ({
  m: (value: string) => value,
}));

vi.mock("./acknowledged-thread-messages", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    acknowledgedThreadMessagesAtom: Atom.make([]),
    pruneCaughtUpAcknowledgedThreadMessages: vi.fn(),
  };
});

vi.mock("./composer-attachment-uploads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    composerAttachmentUploadBlockReason: () => null,
    composerAttachmentUploadsAtom: Atom.make({}),
    uploadComposerAttachmentShared: vi.fn(),
  };
});

vi.mock("./use-composer-drafts", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    appendComposerDraftAttachments: vi.fn(),
    insertComposerDraftContext: vi.fn(),
    clearComposerDraft: vi.fn(),
    clearComposerDraftContent: state.clearComposerDraftContent,
    composerContextImportsAtom: Atom.make<Record<string, boolean>>({}),
    getComposerDraftSnapshot: () => state.draft,
    isFreshSessionPending: () => false,
    mergeComposerDraftContent: vi.fn(),
    removeComposerDraftAttachment: vi.fn(),
    scheduleUnusedComposerAttachmentCleanup: vi.fn(),
    setComposerDraftText: vi.fn(),
    setFreshSessionPending: vi.fn(),
    useComposerDraft: () => state.draft,
    useComposerDraftSettings: () => ({
      modelSelection: state.draft.modelSelection,
      runtimeMode: state.draft.runtimeMode,
      interactionMode: state.draft.interactionMode,
      orchestrationMode: state.draft.orchestrationMode,
      freshContext: state.draft.freshContext,
    }),
  };
});

vi.mock("./preferences", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    mobilePreferencesAtom: Atom.make(AsyncResult.initial()),
  };
});

vi.mock("./threads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentThreadDetails: {
      sequenceAtom: () => Atom.make(0),
      queueWorkflowAtom: () => Atom.make(null),
    },
    threadEnvironment: {
      uploadFeedback: {},
      editQueuedRun: {},
    },
  };
});

vi.mock("./queued-run-edit", () => ({
  endQueuedRunEdit: vi.fn(),
  getQueuedRunEdit: () => null,
  isQueuedRunEditSaving: () => false,
  keptQueuedEditAttachments: () => [],
  queuedEditDraftKey: (k: string, r: string) => `${k}:${r}`,
  removeQueuedRunEditAttachment: vi.fn(),
  resolveQueuedEditPayload: vi.fn(),
  startQueuedRunEditSave: vi.fn(),
  useQueuedRunEdit: () => null,
}));

vi.mock("./use-remote-environment-registry", () => ({
  setPendingConnectionError: vi.fn(),
}));

vi.mock("./thread-composer-error", () => ({
  clearThreadComposerError: state.clearThreadComposerError,
  setThreadComposerError: vi.fn(),
}));

vi.mock("./use-thread-detail", () => ({
  useSelectedThreadProjection: () => null,
  useSelectedThreadVisibleTurnItems: () => [],
}));

vi.mock("./use-thread-selection", () => ({
  useThreadSelection: () => ({
    selectedThread: {
      id: ThreadId.make("thread-1"),
      environmentId: EnvironmentId.make("env-1"),
      projectId: "project-1",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      },
      runtimeMode: "full-access",
      latestRun: null,
      runtime: null,
      activeProviderThreadId: null,
      lineage: { sideChat: false, relationshipToParent: null },
      worktreePath: null,
    },
    selectedThreadCreation: null,
    selectedThreadDetailRef: null,
    selectedEnvironmentRuntime: {
      connectionState: "connected",
      serverConfig: {
        providers: [],
        settings: {},
        environment: { capabilities: { freshContext: false, sideChats: false } },
      },
    },
  }),
}));

vi.mock("./thread-outbox", () => ({
  enqueueThreadOutboxMessage: state.enqueueThreadOutboxMessage,
}));

vi.mock("./use-thread-outbox", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    dispatchingQueuedMessageIdsAtom: Atom.make({}),
    useThreadOutboxMessages: () => ({}),
  };
});

vi.mock("./use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
}));

import {
  hasComposerDraftChangedSinceBeforeDispatch,
  useThreadComposerState,
} from "./use-thread-composer-state";

describe("use-thread-composer-state beforeDispatch orchestrationMode drift check", () => {
  beforeEach(() => {
    state.draft = {
      text: "Ship it",
      attachments: [],
      runtimeMode: "full-access",
      interactionMode: "default",
      orchestrationMode: "orchestrate",
    };
    state.enqueueThreadOutboxMessage.mockClear();
    state.clearComposerDraftContent.mockClear();
    state.clearThreadComposerError.mockClear();
  });

  it("detects orchestrationMode drift alongside runtimeMode and interactionMode", () => {
    const base: ComposerDraft = {
      text: "Hello",
      attachments: [],
      runtimeMode: "full-access",
      interactionMode: "default",
      orchestrationMode: "orchestrate",
    };

    expect(hasComposerDraftChangedSinceBeforeDispatch(base, { ...base })).toBe(false);
    expect(
      hasComposerDraftChangedSinceBeforeDispatch(base, { ...base, orchestrationMode: "solo" }),
    ).toBe(true);
    expect(
      hasComposerDraftChangedSinceBeforeDispatch(base, { ...base, orchestrationMode: undefined }),
    ).toBe(true);
    expect(hasComposerDraftChangedSinceBeforeDispatch(base, { ...base, runtimeMode: "auto" })).toBe(
      true,
    );
  });

  it("aborts onSendMessage when orchestrationMode changes during beforeDispatch", async () => {
    const composer = useThreadComposerState({ startSideChat: vi.fn(async () => false) });

    const abortedId = await composer.onSendMessage(undefined, async () => {
      state.draft = { ...state.draft, orchestrationMode: "solo" };
      return true;
    });

    expect(abortedId).toBeNull();
    expect(state.enqueueThreadOutboxMessage).not.toHaveBeenCalled();

    // When orchestrationMode stays unchanged during beforeDispatch, dispatch proceeds.
    const sentId = await composer.onSendMessage(undefined, async () => true);
    expect(sentId).toBe("message-1");
    expect(state.enqueueThreadOutboxMessage).toHaveBeenCalledOnce();
  });
});
