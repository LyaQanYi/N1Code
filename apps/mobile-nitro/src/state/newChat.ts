import type { EnvironmentProject } from "@n1code/client-runtime/state/shell";
import { managedRuntimeModeDenial } from "@n1code/client-runtime/contract-labels";
import { deriveThreadTitleSeed } from "@n1code/client-runtime/operations";
import { executeAtomQuery, peekAtomQuery } from "@n1code/client-runtime/state/runtime";
import { sessionDeniesScope } from "@n1code/client-runtime/state/session";
import {
  AuthFilesystemReadScope,
  CommandId,
  DEFAULT_ORCHESTRATION_MODE,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  N1_PROJECT_FILE_NAME,
  type OrchestrationMessageContext,
  ProjectId,
  type ProjectResolveConfigResult,
  type RuntimeMode,
  type ServerConfig,
  ThreadId,
} from "@n1code/contracts";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@n1code/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@n1code/shared/usageLimits";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";

import { buildModelOptions } from "../features/modelPicker/modelOptions.ts";
import { armLiveActivityForLocalWork } from "../features/notifications/pushRegistration.ts";
import { m as mNow, type MessageResolver } from "../i18n/messages.ts";
import { randomUUID } from "../platform/native.ts";
import type { DraftAttachment } from "./composerAttachments.ts";
import { isScratchProject } from "@n1code/client-runtime/state/projects";
import { readPreferences, savePreferences } from "./preferences.ts";
import { projectEnvironment } from "./projects.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, serverEnvironment } from "./server.ts";
import { takeReviewComments } from "./reviewComments.ts";
import { enqueueNewChat, readEnvironmentReady } from "./threadOutbox.ts";
import { composerSettingsAtom, environmentProjects } from "./threads.ts";

/**
 * The new-thread draft, like apps/mobile's new-task flow: where it runs and on which branch. The
 * model and permissions sit in the composer settings of `threadId`, the id the thread is created
 * with, so the composer's model picker edits them as it does for a thread.
 */
export type NewChatDraft = {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  /** null follows the project's default (`defaultThreadEnvMode`). */
  readonly workspaceMode: "local" | "worktree" | null;
  /** The new worktree's base branch; null takes the checkout's current branch. */
  readonly baseBranch: string | null;
  /** null follows the project's `newWorktreesStartFromOrigin`. */
  readonly startFromOrigin: boolean | null;
  /** Tracked repositories the new worktree takes, by path; null leaves the choice to the server. */
  readonly repositories: ReadonlyArray<string> | null;
  /** A pull request the thread starts from, in its own worktree at the PR's head. */
  readonly pullRequestReference?: string;
};

const freshDraft = (previous?: NewChatDraft): NewChatDraft => ({
  threadId: ThreadId.make(randomUUID()),
  environmentId: previous?.environmentId ?? null,
  projectId: previous?.projectId ?? null,
  workspaceMode: null,
  baseBranch: null,
  startFromOrigin: null,
  repositories: null,
});

/** Points the draft at another project; its branch and repository picks belonged to the old one. */
export function selectNewChatProject(environmentId: EnvironmentId, projectId: ProjectId): void {
  if (appAtomRegistry.get(newChatDraftAtom) === null) beginNewChat();
  updateNewChat({ environmentId, projectId, baseBranch: null, repositories: null });
}

export const newChatDraftAtom = Atom.make<NewChatDraft | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:new-chat-draft"),
);

/** Opens a draft: reuses the last project when `useLastProjectForNewThreads` is enabled. */
export function beginNewChat(): void {
  const preferences = readPreferences();
  if (!preferences.useLastProjectForNewThreads) {
    appAtomRegistry.set(newChatDraftAtom, freshDraft());
    return;
  }
  const previous = appAtomRegistry.get(newChatDraftAtom);
  const remembered = preferences.lastThreadProject;
  const seed =
    remembered !== null
      ? {
          environmentId: EnvironmentId.make(remembered.environmentId),
          projectId: ProjectId.make(remembered.projectId),
        }
      : previous !== null
        ? { environmentId: previous.environmentId, projectId: previous.projectId }
        : undefined;
  appAtomRegistry.set(newChatDraftAtom, {
    ...freshDraft(),
    ...(seed === undefined ? {} : seed),
  });
}

/** Opens a draft on the pull request's project, to run in the PR's worktree. */
export function beginNewChatFromPullRequest(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly pullRequestReference: string;
}): NewChatDraft {
  const draft: NewChatDraft = {
    ...freshDraft(),
    environmentId: input.environmentId,
    projectId: input.projectId,
    workspaceMode: "worktree",
    pullRequestReference: input.pullRequestReference,
  };
  appAtomRegistry.set(newChatDraftAtom, draft);
  return draft;
}

export function updateNewChat(patch: Partial<Omit<NewChatDraft, "threadId">>): void {
  const current = appAtomRegistry.get(newChatDraftAtom);
  if (current !== null) appAtomRegistry.set(newChatDraftAtom, { ...current, ...patch });
}

export function newChatProjectConfigError(
  config: ProjectResolveConfigResult | null,
  resolve: MessageResolver = mNow,
  readFailed = false,
): string | null {
  if (config === null ? !readFailed : config.status !== "invalid") return null;
  return (
    config?.error?.message.trim() ||
    resolve(msg`Could not read '${{ name: config?.fileName ?? N1_PROJECT_FILE_NAME }}'.`)
  );
}

export function resolvedProjectSettingsOf(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
  resolvedConfig?: ProjectResolveConfigResult | null,
) {
  const projectFile = resolvedConfig?.status === "valid" ? resolvedConfig.file : null;
  const projectFileSource = resolvedConfig?.status === "valid" ? resolvedConfig.fileName : null;
  return resolveProjectSettings(
    config?.settings ?? DEFAULT_SERVER_SETTINGS,
    project?.id ?? null,
    project,
    projectFile,
    projectFileSource,
  );
}

export function projectSettingsOf(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
  resolvedConfig?: ProjectResolveConfigResult | null,
) {
  return resolvedProjectSettingsOf(config, project, resolvedConfig).settings;
}

/**
 * The model a new thread starts on when the composer has no pick, as apps/mobile resolves it:
 * the project's default, else the provider default, swapped for the fallback while its limit is
 * spent.
 */
export function defaultNewThreadModel(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
): ModelSelection | null {
  const settings = projectSettingsOf(config, project);
  const options = buildModelOptions(config, null, project?.id ?? null);
  const projectDefault = settings.defaultModelSelection ?? null;
  const usableDefault =
    projectDefault !== null &&
    options.some(
      (option) =>
        option.selection.instanceId === projectDefault.instanceId &&
        option.selection.model === projectDefault.model,
    )
      ? projectDefault
      : null;
  const defaultSelection =
    usableDefault ??
    options.find((option) => option.isDefault)?.selection ??
    options[0]?.selection ??
    null;
  return resolveNewThreadModelSelection({
    defaultSelection,
    fallbackSelection: config?.settings.fallbackModelSelection ?? null,
    providers: config?.providers ?? [],
    now: Date.now(),
    ...(config ? { settings: config.settings } : {}),
    projectId: project?.id ?? null,
  }).selection;
}

export function defaultNewThreadRuntimeMode(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
): RuntimeMode {
  return projectSettingsOf(config, project).defaultRuntimeMode;
}

export function defaultWorkspaceMode(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
  resolvedConfig?: ProjectResolveConfigResult | null,
  options?: { readonly projectHasThreads?: boolean },
): "local" | "worktree" {
  if (project !== null && isScratchProject(project, config?.scratchWorkspaceRoot)) {
    return "local";
  }
  const resolved = resolvedProjectSettingsOf(config, project, resolvedConfig);
  if (options?.projectHasThreads !== undefined) {
    return resolveNewThreadEnvMode({
      projectSettings: resolved,
      workspaceRoot: project?.workspaceRoot ?? null,
      newProjectsRoot: config?.newProjectsRoot,
      projectHasThreads: options.projectHasThreads,
    });
  }
  return resolved.settings.defaultThreadEnvMode === "worktree" ? "worktree" : "local";
}

const RESOLVE_PROJECT_CONFIG_TIMEOUT_MS = 3_000;

export function needsNewChatProjectDefault(
  draft: NewChatDraft,
  canWorktree: boolean,
  config: ServerConfig | null,
  project: EnvironmentProject | null,
) {
  return (
    canWorktree &&
    draft.workspaceMode === null &&
    resolvedProjectSettingsOf(config, project).sources.defaultThreadEnvMode === "environment"
  );
}

async function readNitroProjectConfig(
  environmentId: EnvironmentId,
  project: EnvironmentProject,
  config: ServerConfig | null,
  needsDefault: boolean,
  resolvedConfig: ProjectResolveConfigResult | undefined,
): Promise<ProjectResolveConfigResult | null | "unavailable"> {
  if (project.workspaceRoot === "" || isScratchProject(project, config?.scratchWorkspaceRoot)) {
    return null;
  }
  const session = appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId));
  if (sessionDeniesScope(session, AuthFilesystemReadScope)) return null;
  if (resolvedConfig !== undefined) return resolvedConfig;
  const queryAtom = projectEnvironment.resolveConfig({
    environmentId,
    input: { cwd: project.workspaceRoot, projectId: project.id },
  });
  if (!AsyncResult.isSuccess(session)) {
    return peekAtomQuery(appAtomRegistry, queryAtom) ?? "unavailable";
  }
  const current = appAtomRegistry.get(queryAtom);
  const lastRead = AsyncResult.getOrElse(current, () => null);
  // An offline draft can use a previous answer or its own choice, but never an invalid file.
  if (lastRead?.status === "invalid" || (AsyncResult.isSuccess(current) && !current.waiting)) {
    return lastRead;
  }
  if (!needsDefault || !readEnvironmentReady(environmentId)) return lastRead ?? "unavailable";
  const result = await executeAtomQuery(appAtomRegistry, queryAtom, {
    refresh: AsyncResult.isFailure(current),
    reportDefect: false,
    reportFailure: false,
    signal: AbortSignal.timeout(RESOLVE_PROJECT_CONFIG_TIMEOUT_MS),
  });
  return result._tag === "Success" ? result.value : (lastRead ?? "unavailable");
}

/**
 * Saves the thread with its first message to the outbox, which creates it as apps/mobile's outbox
 * delivers a new task. Resolves why it could not be saved or the server refused it, else whether
 * it waits for its environment (`queued`) rather than being on the server already.
 */
export async function startNewChat(input: {
  readonly draft: NewChatDraft;
  readonly text: string;
  readonly attachments: ReadonlyArray<DraftAttachment>;
  /** The records the text's mention chips name. */
  readonly mentions?: OrchestrationMessageContext | undefined;
  readonly currentBranch: string | null;
  /** null while the project's refs are unread, as when its environment is offline. */
  readonly isGitRepo: boolean | null;
  /** A non-Git project folder whose tracked Git repositories can still get a worktree. */
  readonly tracksGitRepositories: boolean;
  /** Pre-resolved project config from the screen, avoiding an extra round-trip on send. */
  readonly resolvedConfig?: ProjectResolveConfigResult | undefined;
  /** Whether the project already has threads, matching `resolveNewThreadEnvMode` parity. */
  readonly projectHasThreads?: boolean | undefined;
}): Promise<{ readonly failure: string } | { readonly failure: null; readonly queued: boolean }> {
  const { draft, text } = input;
  if (draft.environmentId === null || draft.projectId === null) {
    return { failure: mNow(msg("Choose a project first.")) };
  }
  const environmentId = draft.environmentId;
  const project = appAtomRegistry.get(
    environmentProjects.projectAtom({ environmentId, projectId: draft.projectId }),
  );
  if (project === null) return { failure: mNow(msg("This project is not loaded yet.")) };
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const settings = appAtomRegistry.get(
    composerSettingsAtom({ environmentId, threadId: draft.threadId }),
  );
  const modelSelection = settings.modelSelection ?? defaultNewThreadModel(config, project);
  if (modelSelection === null) {
    return { failure: mNow(msg("No model is available on this environment.")) };
  }
  const runtimeMode =
    settings.runtimeMode !== undefined &&
    managedRuntimeModeDenial(config?.managedPolicy, settings.runtimeMode) === undefined
      ? settings.runtimeMode
      : defaultNewThreadRuntimeMode(config, project);
  const canWorktree = input.isGitRepo !== false || input.tracksGitRepositories;
  const needsDefault = needsNewChatProjectDefault(draft, canWorktree, config, project);
  const read = await readNitroProjectConfig(
    environmentId,
    project,
    config,
    needsDefault,
    input.resolvedConfig,
  );
  const resolvedConfig = read === "unavailable" ? null : read;
  const configError = newChatProjectConfigError(
    resolvedConfig,
    mNow,
    needsDefault && read === "unavailable",
  );
  if (configError !== null) return { failure: configError };
  const workspaceMode = canWorktree
    ? (draft.workspaceMode ??
      defaultWorkspaceMode(
        config,
        project,
        resolvedConfig,
        input.projectHasThreads === undefined
          ? undefined
          : { projectHasThreads: input.projectHasThreads },
      ))
    : "local";
  const branch =
    workspaceMode === "worktree" ? (draft.baseBranch ?? input.currentBranch) : input.currentBranch;
  const startFromOrigin =
    input.isGitRepo !== false &&
    (draft.startFromOrigin ??
      projectSettingsOf(config, project, resolvedConfig).newWorktreesStartFromOrigin);
  // Context chips added to the draft, such as the pull request it starts from.
  const chips = takeReviewComments({ environmentId, threadId: draft.threadId }, text);
  const records = [...(input.mentions?.records ?? []), ...(chips.context?.records ?? [])];
  const title = deriveThreadTitleSeed(
    {
      text,
      attachments: input.attachments.map((attachment) => ({
        type: attachment.kind === "image" ? "image" : "file",
        name: attachment.name,
      })),
    },
    mNow,
  );
  const outcome = await enqueueNewChat({
    environmentId,
    threadId: draft.threadId,
    messageId: MessageId.make(randomUUID()),
    commandId: CommandId.make(randomUUID()),
    text: chips.text,
    ...(records.length > 0 ? { context: { version: 1 as const, records } } : {}),
    ...(draft.pullRequestReference ? { pullRequestReference: draft.pullRequestReference } : {}),
    attachments: input.attachments,
    title,
    modelSelection,
    runtimeMode,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    orchestrationMode: settings.orchestrationMode ?? DEFAULT_ORCHESTRATION_MODE,
    projectId: project.id,
    projectTitle: project.title,
    projectCwd: project.workspaceRoot,
    workspaceMode,
    branch,
    startFromOrigin,
    ...(workspaceMode === "worktree" && draft.repositories !== null
      ? { repositories: draft.repositories }
      : {}),
    createdAt: new Date().toISOString(),
  });
  if (outcome._tag === "Failed") {
    chips.restore();
    return { failure: outcome.message };
  }
  armLiveActivityForLocalWork({
    environmentId,
    threadTitle: title,
    projectTitle: project.title,
  });
  if (!isScratchProject(project, config?.scratchWorkspaceRoot)) {
    const last = readPreferences().lastThreadProject;
    if (last?.environmentId !== environmentId || last?.projectId !== project.id) {
      void savePreferences({ lastThreadProject: { environmentId, projectId: project.id } });
    }
  }
  appAtomRegistry.set(
    newChatDraftAtom,
    readPreferences().useLastProjectForNewThreads ? freshDraft(draft) : freshDraft(),
  );
  return { failure: null, queued: outcome._tag === "Queued" };
}
