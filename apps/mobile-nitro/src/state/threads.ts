import { errorDisplayMessage } from "@n1code/client-runtime/errors";
import {
  type ActiveTurnComposerAction,
  resolveComposerDispatchMode,
} from "@n1code/client-runtime/state/composer-dispatch";
import { createEnvironmentProjectAtoms } from "@n1code/client-runtime/state/projects";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@n1code/client-runtime/state/shell";
import { createChildThreadApprovalsAtom } from "@n1code/client-runtime/state/thread-requests";
import {
  createEnvironmentThreadDetailAtoms,
  createEnvironmentThreadShellAtoms,
  createEnvironmentThreadStateAtoms,
  createThreadEnvironmentAtoms,
  createThreadFamilyAtoms,
} from "@n1code/client-runtime/state/threads";
import { runAtomCommand, squashAtomCommandFailure } from "@n1code/client-runtime/state/runtime";
import {
  type ChatAttachment,
  DEFAULT_ORCHESTRATION_MODE,
  type EnvironmentId,
  MessageId,
  type ModelSelection,
  type OrchestrationMessageContext,
  type OrchestrationMode,
  type ProjectId,
  resolveOrchestrationMode,
  type RuntimeMode,
  type ThreadId,
} from "@n1code/contracts";
import { restoreAttachmentOnlyBootstrapPrompt } from "@n1code/shared/composerContextReferences";
import { modelSelectionsEqual } from "@n1code/shared/model";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { m as mNow } from "../i18n/messages.ts";
import { randomUUID } from "../platform/native.ts";
import { environmentCatalog, environmentPresentations, environmentShell } from "./environments.ts";
import { readPreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";

export const environmentThreads = createEnvironmentThreadStateAtoms(connectionAtomRuntime);
export const environmentThreadDetails = createEnvironmentThreadDetailAtoms(
  environmentThreads.stateAtom,
);

const threadFamilies = createThreadFamilyAtoms(connectionAtomRuntime, environmentShell.stateAtom);
export const threadEnvironment = createThreadEnvironmentAtoms(
  connectionAtomRuntime,
  threadFamilies.snapshotAtom,
  environmentShell.statusAtom,
  environmentShell.commandHistoryAtom,
);

// The trial has no thread-tag filter setting, so no tag hides a thread.
const NO_HIDDEN_TAGS = Atom.make<ReadonlyArray<string> | null>(null);

/** Threads across every connected environment, with run and request state for list rows. */
export const environmentThreadShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  hiddenThreadTagsAtom: () => NO_HIDDEN_TAGS,
});

export const environmentProjects = createEnvironmentProjectAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
});

export const childThreadApprovalsAtom = createChildThreadApprovalsAtom({
  childThreadInputsAtom: environmentThreadShells.childThreadInputsAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
});

const NO_PROJECT = Atom.make<EnvironmentProject | null>(null);

/** A project's atom, or a null one while its id is unknown (an empty id fails validation). */
export function projectAtomOrNone(
  environmentId: EnvironmentId,
  projectId: ProjectId | null | undefined,
) {
  return projectId == null
    ? NO_PROJECT
    : environmentProjects.projectAtom({ environmentId, projectId });
}

type ThreadRef = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

export type OrchestrationModeSyncStatus = "idle" | "syncing" | "pending" | "error";

/** The composer's pending picks for a thread, as apps/mobile keeps them in its draft settings. */
export type ComposerSettings = {
  readonly modelSelection?: ModelSelection;
  readonly runtimeMode?: RuntimeMode;
  readonly orchestrationMode?: OrchestrationMode;
  readonly orchestrationModeRevision?: number;
  readonly orchestrationModeSyncStatus?: OrchestrationModeSyncStatus;
  readonly orchestrationModeError?: string | null;
};

function composerSettingsKey(ref: ThreadRef): string {
  return `${ref.environmentId}:${ref.threadId}`;
}

const composerSettingsFamily = Atom.family((_key: string) =>
  Atom.make<ComposerSettings>({}).pipe(Atom.keepAlive),
);

export const composerSettingsAtom = (ref: ThreadRef) =>
  composerSettingsFamily(composerSettingsKey(ref));

function updateComposerSettings(
  ref: ThreadRef,
  patch: (current: ComposerSettings) => ComposerSettings,
) {
  const atom = composerSettingsAtom(ref);
  appAtomRegistry.set(atom, patch(appAtomRegistry.get(atom)));
}

/** Resolves the effective preferred orchestration mode from optimistic settings and server shell. */
export function resolveThreadOrchestrationMode(
  settings: ComposerSettings,
  shell: Pick<EnvironmentThreadShell, "orchestrationMode"> | null | undefined,
): OrchestrationMode {
  return (
    settings.orchestrationMode ??
    (shell ? resolveOrchestrationMode(shell.orchestrationMode) : DEFAULT_ORCHESTRATION_MODE)
  );
}

// Monotonic per-thread revisions prevent stale RPC replies from overwriting newer switches.
const orchestrationModeRevisions = new Map<string, number>();
const orchestrationModeReconcilers = new Map<string, () => void>();

function nextOrchestrationModeRevision(key: string): number {
  const next = (orchestrationModeRevisions.get(key) ?? 0) + 1;
  orchestrationModeRevisions.set(key, next);
  return next;
}

function disposeOrchestrationModeReconciler(key: string): void {
  const stop = orchestrationModeReconcilers.get(key);
  if (stop !== undefined) {
    orchestrationModeReconcilers.delete(key);
    stop();
  }
}

function formatOrchestrationModeFailure(result: { readonly cause: unknown }): string {
  const failure = squashAtomCommandFailure(
    result as Parameters<typeof squashAtomCommandFailure>[0],
  );
  if (failure instanceof Error) {
    const localized = errorDisplayMessage(failure, mNow);
    if (localized !== null && localized.trim().length > 0) return localized;
    if (failure.message.trim().length > 0) return failure.message;
  }
  return mNow(msg("The request failed. Try again."));
}

type OrchestrationReconcileMode =
  | { readonly kind: "offline" }
  | { readonly kind: "draft" }
  | {
      readonly kind: "after-success";
      readonly expectedMode: OrchestrationMode;
      readonly settledShell: EnvironmentThreadShell | null;
    };

function watchOrchestrationModeReconcile(
  ref: ThreadRef,
  revision: number,
  mode: OrchestrationReconcileMode,
): void {
  const key = composerSettingsKey(ref);
  disposeOrchestrationModeReconciler(key);

  let currentMode: OrchestrationReconcileMode = mode;
  let sawNonLive = false;
  const statusAtom = environmentShell.statusAtom(ref.environmentId);
  const shellAtom = environmentThreadShells.threadShellAtom(ref);

  const check = () => {
    if (orchestrationModeRevisions.get(key) !== revision) {
      disposeOrchestrationModeReconciler(key);
      return;
    }
    const status = appAtomRegistry.get(statusAtom);
    const shell = appAtomRegistry.get(shellAtom);
    if (status !== "live") {
      sawNonLive = true;
      return;
    }

    if (currentMode.kind === "offline") {
      if (shell !== null) {
        disposeOrchestrationModeReconciler(key);
        updateComposerSettings(ref, ({ orchestrationMode: _dropped, ...rest }) => ({
          ...rest,
          orchestrationModeRevision: revision,
          orchestrationModeSyncStatus: "idle",
          orchestrationModeError: null,
        }));
        return;
      }
      // Reconnected while this ref is still an uncreated draft: keep the draft pick until its shell lands.
      currentMode = { kind: "draft" };
      updateComposerSettings(ref, (current) => ({
        ...current,
        orchestrationModeRevision: revision,
        orchestrationModeSyncStatus: "idle",
        orchestrationModeError: null,
      }));
      return;
    }

    if (currentMode.kind === "draft") {
      if (shell !== null) {
        disposeOrchestrationModeReconciler(key);
        updateComposerSettings(ref, ({ orchestrationMode: _dropped, ...rest }) => ({
          ...rest,
          orchestrationModeRevision: revision,
          orchestrationModeSyncStatus: "idle",
          orchestrationModeError: null,
        }));
      }
      return;
    }

    if (
      shell !== null &&
      (sawNonLive ||
        shell !== currentMode.settledShell ||
        resolveOrchestrationMode(shell.orchestrationMode) === currentMode.expectedMode)
    ) {
      disposeOrchestrationModeReconciler(key);
      updateComposerSettings(ref, ({ orchestrationMode: _dropped, ...rest }) => ({
        ...rest,
        orchestrationModeRevision: revision,
        orchestrationModeSyncStatus: "idle",
        orchestrationModeError: null,
      }));
    }
  };

  const stopStatus = appAtomRegistry.subscribe(statusAtom, check);
  const stopShell = appAtomRegistry.subscribe(shellAtom, check);
  orchestrationModeReconcilers.set(key, () => {
    stopStatus();
    stopShell();
  });
}

/**
 * Sets the thread's model, as apps/mobile's selectThreadModel does: a pick on the thread's own
 * provider instance is saved on the thread at once; one on another instance replaces the live
 * session, so it waits in the composer for the next message.
 */
export function selectThreadModel(ref: ThreadRef, modelSelection: ModelSelection) {
  const pick = { ...modelSelection };
  updateComposerSettings(ref, (current) => ({ ...current, modelSelection: pick }));
  const thread = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  if (thread?.modelSelection.instanceId !== pick.instanceId) return;
  void runAtomCommand(appAtomRegistry, threadEnvironment.setModelSelection, {
    environmentId: ref.environmentId,
    input: { threadId: ref.threadId, modelSelection: pick },
  }).then((result) => {
    // Released on the reply, so a later pick from another client shows.
    if (result._tag !== "Success") return;
    updateComposerSettings(ref, ({ modelSelection: current, ...rest }) =>
      current === pick ? rest : { ...rest, ...(current ? { modelSelection: current } : {}) },
    );
  });
}

/** The permissions the next message runs with; the server records them on the turn. */
export function setComposerRuntimeMode(ref: ThreadRef, runtimeMode: RuntimeMode) {
  updateComposerSettings(ref, (current) => ({ ...current, runtimeMode }));
}

/** Updates a draft's orchestration mode or persists it immediately on an existing server thread. */
export function setComposerOrchestrationMode(
  ref: ThreadRef,
  orchestrationMode: OrchestrationMode,
): Promise<void> {
  const key = composerSettingsKey(ref);
  const revision = nextOrchestrationModeRevision(key);
  disposeOrchestrationModeReconciler(key);

  const previousSettings = appAtomRegistry.get(composerSettingsAtom(ref));
  const priorConfirmedMode =
    previousSettings.orchestrationModeSyncStatus === "idle"
      ? previousSettings.orchestrationMode
      : undefined;
  const thread = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  const shellStatus = appAtomRegistry.get(environmentShell.statusAtom(ref.environmentId));

  if (shellStatus !== "live") {
    updateComposerSettings(ref, (current) => ({
      ...current,
      orchestrationMode,
      orchestrationModeRevision: revision,
      orchestrationModeSyncStatus: "pending",
      orchestrationModeError: null,
    }));
    watchOrchestrationModeReconcile(ref, revision, { kind: "offline" });
    return Promise.resolve();
  }

  if (thread === null) {
    updateComposerSettings(ref, (current) => ({
      ...current,
      orchestrationMode,
      orchestrationModeRevision: revision,
      orchestrationModeSyncStatus: "idle",
      orchestrationModeError: null,
    }));
    watchOrchestrationModeReconcile(ref, revision, { kind: "draft" });
    return Promise.resolve();
  }

  updateComposerSettings(ref, (current) => ({
    ...current,
    orchestrationMode,
    orchestrationModeRevision: revision,
    orchestrationModeSyncStatus: "syncing",
    orchestrationModeError: null,
  }));

  return runAtomCommand(appAtomRegistry, threadEnvironment.setOrchestrationMode, {
    environmentId: ref.environmentId,
    input: {
      threadId: ref.threadId,
      orchestrationMode,
      createdAt: new Date().toISOString(),
    },
  }).then((result) => {
    if (orchestrationModeRevisions.get(key) !== revision) return;

    const latestShell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
    const latestStatus = appAtomRegistry.get(environmentShell.statusAtom(ref.environmentId));

    if (result._tag === "Success") {
      if (
        latestShell !== null &&
        latestStatus === "live" &&
        resolveOrchestrationMode(latestShell.orchestrationMode) === orchestrationMode
      ) {
        updateComposerSettings(ref, ({ orchestrationMode: _dropped, ...rest }) => ({
          ...rest,
          orchestrationModeRevision: revision,
          orchestrationModeSyncStatus: "idle",
          orchestrationModeError: null,
        }));
      } else {
        updateComposerSettings(ref, (current) => ({
          ...current,
          orchestrationMode,
          orchestrationModeRevision: revision,
          orchestrationModeSyncStatus: "idle",
          orchestrationModeError: null,
        }));
        watchOrchestrationModeReconcile(ref, revision, {
          kind: "after-success",
          expectedMode: orchestrationMode,
          settledShell: latestShell,
        });
      }
      return;
    }

    const errorMessage = formatOrchestrationModeFailure(result);
    const keepConfirmedFallback =
      priorConfirmedMode !== undefined &&
      (latestShell === null ||
        resolveOrchestrationMode(latestShell.orchestrationMode) !== priorConfirmedMode);

    updateComposerSettings(ref, ({ orchestrationMode: _optimistic, ...rest }) => ({
      ...rest,
      ...(keepConfirmedFallback ? { orchestrationMode: priorConfirmedMode } : {}),
      orchestrationModeRevision: revision,
      orchestrationModeSyncStatus: "error",
      orchestrationModeError: errorMessage,
    }));

    if (keepConfirmedFallback) {
      watchOrchestrationModeReconcile(ref, revision, {
        kind: "after-success",
        expectedMode: priorConfirmedMode,
        settledShell: latestShell,
      });
    }
  });
}

const BUSY_THREAD_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

/**
 * Sends `text` into an existing thread with the composer's picks, else the thread's own; a busy
 * thread gets the follow-up setting (queue or steer).
 */
export function sendMessage(
  input: ThreadRef & {
    readonly text: string;
    /** Uploaded attachment references, in composer order. */
    readonly attachments?: ReadonlyArray<ChatAttachment>;
    /** Records the text's context chips name, such as review comments. */
    readonly context?: OrchestrationMessageContext;
    /** The send-mode menu's pick while a turn runs; else the follow-up setting. */
    readonly followUp?: ActiveTurnComposerAction;
    readonly canSteer?: boolean;
    /** `/clear`: starts a new provider session without the thread's earlier context. */
    readonly freshContext?: boolean;
    /** apps/mobile's compact-before-send: `/compact` the idle thread's history, then send. */
    readonly compactFirst?: boolean;
  },
) {
  const thread = appAtomRegistry.get(environmentThreadDetails.threadAtom(input));
  if (thread === null) return Promise.resolve(null);
  const settings = appAtomRegistry.get(composerSettingsAtom(input));
  const pick = settings.modelSelection;
  const modelSelection =
    pick && !modelSelectionsEqual(pick, thread.projection.thread.modelSelection) ? pick : undefined;
  const running = thread.projection.runs.some((run) => BUSY_THREAD_STATUSES.has(run.status));
  // Queued, since steering a running turn with a compaction is rejected.
  const dispatchMode = input.compactFirst
    ? ("queue" as const)
    : running && input.followUp !== undefined
      ? input.followUp
      : resolveComposerDispatchMode({
          running,
          alternateModifier: false,
          activeTurnDefault: readPreferences().followUpBehavior,
          ...(input.canSteer === undefined ? {} : { canSteer: input.canSteer }),
        });
  const runtimeMode = settings.runtimeMode ?? thread.projection.thread.runtimeMode;
  const interactionMode = thread.projection.thread.interactionMode;
  const compaction = input.compactFirst
    ? runAtomCommand(appAtomRegistry, threadEnvironment.startTurn, {
        environmentId: input.environmentId,
        input: {
          threadId: input.threadId,
          message: {
            messageId: MessageId.make(randomUUID()),
            role: "user",
            text: "/compact",
            attachments: [],
            idleCompaction: "onReturn",
          },
          ...(modelSelection ? { modelSelection } : {}),
          runtimeMode,
          interactionMode,
          dispatchMode: "queue",
        },
      })
    : null;
  const send = () =>
    runAtomCommand(appAtomRegistry, threadEnvironment.startTurn, {
      environmentId: input.environmentId,
      input: {
        threadId: input.threadId,
        message: {
          messageId: MessageId.make(randomUUID()),
          role: "user",
          text: restoreAttachmentOnlyBootstrapPrompt(
            input.text,
            (input.attachments ?? []).length > 0,
          ),
          attachments: input.attachments ?? [],
          ...(input.context === undefined ? {} : { context: input.context }),
        },
        ...(modelSelection ? { modelSelection } : {}),
        runtimeMode,
        interactionMode,
        dispatchMode,
        ...(input.freshContext ? { freshContext: true } : {}),
      },
    });
  return (
    compaction === null
      ? send()
      : compaction.then((result) => (result._tag === "Success" ? send() : result))
  ).then((result) => {
    if (result._tag === "Success" && pick !== undefined) {
      updateComposerSettings(input, ({ modelSelection: current, ...rest }) =>
        current === pick ? rest : { ...rest, ...(current ? { modelSelection: current } : {}) },
      );
    }
    return result;
  });
}

/** Marks the thread seen so its row stops showing an unseen completion. */
export function visitThread(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  return runAtomCommand(
    appAtomRegistry,
    threadEnvironment.visit,
    {
      environmentId: input.environmentId,
      input: { threadId: input.threadId, visitedAt: new Date().toISOString(), opened: true },
    },
    { reportFailure: false },
  );
}

/**
 * Starts a thread's subscription before its screen mounts, so the first page is on its way while
 * the push animates. Returns the release; the screen's own readers keep it alive once mounted.
 */
export function warmThread(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): () => void {
  return appAtomRegistry.mount(environmentThreads.stateAtom(input.environmentId, input.threadId));
}
