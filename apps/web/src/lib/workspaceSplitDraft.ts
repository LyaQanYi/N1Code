import { scopedProjectKey, scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ThreadId,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import type { AnyRouter } from "@tanstack/react-router";

import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { readLastUsedProjectKey, resolveDefaultProjectRef } from "../hooks/useHandleNewThread";
import { getClientSettings } from "../hooks/useSettings";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProjects, readThreadShell, readThreadShells } from "../state/entities";
import { readUnloadedThreadCount } from "../state/olderSettledShelf";
import { environmentServerConfigsAtom } from "../state/server";
import { useUiStateStore } from "../uiStateStore";
import type { SplitOpenPlacement, WorkspaceSplitTarget } from "../workspaceSplitLayout";
import {
  resolveNewDraftStartFromOrigin,
  resolveNewThreadModelSelectionOverride,
} from "./chatThreadActions";
import { newDraftId, newThreadId } from "./utils";
import { openThreadTargetInSplit } from "./workspaceOpenIn";

export function parseThreadRoutePath(routePath: string): WorkspaceSplitTarget | null {
  const cleaned = routePath.trim().replace(/^#/, "").split(/[?#]/, 1)[0] ?? "";
  const segments = cleaned.split("/").filter((part) => part.length > 0);
  if (segments.length === 2 && segments[0] === "draft") {
    try {
      const draftId = decodeURIComponent(segments[1]!);
      if (draftId.length > 0) {
        return { kind: "draft", draftId: DraftId.make(draftId) };
      }
    } catch {
      return null;
    }
  }
  if (segments.length === 2 && segments[0] !== "settings" && segments[0] !== "projects") {
    try {
      const environmentId = decodeURIComponent(segments[0]!);
      const threadId = decodeURIComponent(segments[1]!);
      if (environmentId.length > 0 && threadId.length > 0) {
        return {
          kind: "server",
          threadRef: scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(threadId)),
        };
      }
    } catch {
      return null;
    }
  }
  return null;
}

function resolveProjectRefForTarget(target: WorkspaceSplitTarget | null): ScopedProjectRef | null {
  const projects = readProjects();
  if (target?.kind === "server") {
    const shell = readThreadShell(target.threadRef);
    if (shell) {
      return scopeProjectRef(shell.environmentId, shell.projectId);
    }
  } else if (target?.kind === "draft") {
    const session = useComposerDraftStore.getState().getDraftSession(target.draftId);
    if (session) {
      return scopeProjectRef(session.environmentId, session.projectId);
    }
  }
  const projectGroupingSettings = selectProjectGroupingSettings(getClientSettings());
  return resolveDefaultProjectRef(
    projects,
    useUiStateStore.getState().projectOrder,
    readLastUsedProjectKey(),
    true,
    projectGroupingSettings,
  );
}

/**
 * Creates a fresh draft thread target without navigating the main router so it can be placed
 * directly into a new split pane (`new_right` / `new_below`).
 */
export function createFreshDraftTargetForSplit(
  referenceTarget: WorkspaceSplitTarget | null,
): WorkspaceSplitTarget | null {
  const projectRef = resolveProjectRefForTarget(referenceTarget);
  if (!projectRef) return null;

  const projects = readProjects();
  const project = projects.find(
    (candidate) =>
      candidate.id === projectRef.projectId &&
      candidate.environmentId === projectRef.environmentId,
  );
  const projectGroupingSettings = selectProjectGroupingSettings(getClientSettings());
  const logicalProjectKey = project
    ? deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings)
    : scopedProjectKey(projectRef);

  const environmentServerConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
  const targetServerConfig = environmentServerConfigs.get(projectRef.environmentId);
  const targetServerSettings = targetServerConfig?.settings ?? DEFAULT_SERVER_SETTINGS;
  const projectSettings = resolveProjectSettings(
    targetServerSettings,
    project?.id ?? null,
    project,
  );
  const envMode = resolveNewThreadEnvMode({
    projectSettings: resolveProjectSettings(
      targetServerSettings,
      project?.id ?? null,
      project,
      null,
    ),
    workspaceRoot: project?.workspaceRoot ?? null,
    newProjectsRoot: targetServerConfig?.newProjectsRoot,
    projectHasThreads:
      readThreadShells().some(
        (thread) =>
          thread.environmentId === projectRef.environmentId &&
          thread.projectId === projectRef.projectId,
      ) ||
      readUnloadedThreadCount(
        [{ environmentId: projectRef.environmentId, id: projectRef.projectId }],
        [],
      ) > 0,
  });
  const startFromOrigin = resolveNewDraftStartFromOrigin({
    envMode,
    newWorktreesStartFromOrigin: projectSettings.settings.newWorktreesStartFromOrigin,
  });

  const draftId = newDraftId();
  const threadId = newThreadId();
  const createdAt = new Date().toISOString();
  const store = useComposerDraftStore.getState();

  // Create a standalone draft session so splitting an empty "New conversation" draft does NOT
  // overwrite the project's logical draft mapping and garbage-collect the primary pane's draft.
  store.createStandaloneDraftThread(logicalProjectKey, projectRef, draftId, {
    threadId,
    createdAt,
    branch: null,
    worktreePath: null,
    envMode,
    startFromOrigin,
    runtimeMode: projectSettings.settings.defaultRuntimeMode,
  });
  store.applyStickyState(draftId);

  const configuredDefaultModel = projectSettings.settings.defaultModelSelection ?? null;
  const fallbackResolution = resolveNewThreadModelSelection({
    defaultSelection:
      configuredDefaultModel ??
      (store.stickyActiveProvider !== null
        ? null
        : resolveProjectDefaultProviderModelSelection(
            targetServerConfig?.providers ?? [],
            targetServerSettings,
            projectRef.projectId,
          )),
    fallbackSelection: targetServerSettings.fallbackModelSelection ?? null,
    providers: targetServerConfig?.providers ?? [],
    settings: targetServerSettings,
    projectId: projectRef.projectId,
    now: Date.now(),
  });
  const projectDefaultModelSelection = fallbackResolution.fallback
    ? fallbackResolution.selection
    : configuredDefaultModel;
  const modelSelectionOverride = resolveNewThreadModelSelectionOverride({
    projectDefaultSelection: projectDefaultModelSelection ?? null,
    carrySelection: null,
    carrySourceDraftId: null,
    destinationDraftId: draftId,
  });
  if (modelSelectionOverride) {
    store.setModelSelection(draftId, modelSelectionOverride, { replaceOptions: true });
  }

  return { kind: "draft", draftId };
}

export function cleanupUnusedEmptySplitDraft(target: WorkspaceSplitTarget | null): void {
  if (!target || target.kind !== "draft") return;
  const store = useComposerDraftStore.getState();
  const draftId = target.draftId;
  const session = store.draftThreadsByThreadKey[draftId];
  if (!session || session.promotedTo != null) return;
  const isMappedDefault = Object.values(store.logicalProjectDraftThreadKeyByLogicalProjectKey).includes(
    draftId,
  );
  if (isMappedDefault) return;
  if (composerDraftHasUserContent(store.draftsByThreadKey[draftId])) return;
  store.clearDraftThread(draftId);
}

export function splitWorkspacePaneWithNewDraft(
  router: AnyRouter,
  primaryTarget: WorkspaceSplitTarget,
  placement: Extract<SplitOpenPlacement, "right" | "below">,
  focusedPaneIndex?: number,
  referenceTarget?: WorkspaceSplitTarget | null,
): boolean {
  const freshDraft = createFreshDraftTargetForSplit(referenceTarget ?? primaryTarget);
  if (!freshDraft) return false;
  openThreadTargetInSplit(router, primaryTarget, freshDraft, {
    placement,
    ...(focusedPaneIndex !== undefined ? { focusedPaneIndex } : {}),
  });
  return true;
}
