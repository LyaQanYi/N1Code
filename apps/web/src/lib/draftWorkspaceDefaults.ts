import { scopeProjectRef } from "@n1code/client-runtime/environment";
import { isScratchProject } from "@n1code/client-runtime/state/projects";
import type { EnvironmentProject } from "@n1code/client-runtime/state/shell";
import {
  AuthFilesystemReadScope,
  DEFAULT_SERVER_SETTINGS,
  type ProjectResolveConfigResult,
  type ScopedProjectRef,
  type ServerConfig,
} from "@n1code/contracts";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@n1code/shared/projectSettings";
import { msg } from "gt-react";
import { flushSync } from "react-dom";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { type DraftId, type DraftSessionState, useComposerDraftStore } from "../composerDraftStore";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShells } from "../state/entities";
import { readUnloadedThreadCount } from "../state/olderSettledShelf";
import { environmentSummaries } from "../state/presentation";
import { environmentServerConfigsAtom } from "../state/server";
import { readEnvironmentScope } from "../state/session";
import { resolveNewDraftStartFromOrigin } from "./chatThreadActions";
import { peekResolvedProjectConfig, readResolvedProjectConfig } from "./t3ProjectFileDefaults";

type DraftWorkspaceDefault = Pick<DraftSessionState, "envMode" | "startFromOrigin">;
type InvalidConfig = Pick<ProjectResolveConfigResult, "fileName" | "error">;

interface PendingWorkspaceDefault {
  readonly projectRef: ScopedProjectRef;
  readonly workspace: DraftWorkspaceDefault;
  readonly openedManual: boolean;
  readonly settled: Promise<false | void>;
}

const pendingDefaults = new Map<DraftId, PendingWorkspaceDefault>();

/** Open immediately; a server-reported config error must never confirm a provisional workspace. */
export function resolveNewDraftWorkspace(
  projectRef: ScopedProjectRef,
  project: EnvironmentProject | undefined,
  serverConfig: ServerConfig | undefined,
  sending?: DraftWorkspaceDefault,
) {
  const settings = serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS;
  const projectSettings = resolveProjectSettings(settings, project?.id ?? null, project);
  const workspaceFor = (config: ProjectResolveConfigResult | null): DraftWorkspaceDefault => {
    // A retry can recover the intended worktree, but must not demote one to the local checkout.
    if (
      sending &&
      (sending.envMode === "worktree" || config?.file?.defaultThreadEnvMode !== "worktree")
    )
      return sending;
    const envMode = resolveNewThreadEnvMode({
      projectSettings: resolveProjectSettings(
        settings,
        project?.id ?? null,
        project,
        config?.file ?? null,
        config?.fileName ?? null,
      ),
      workspaceRoot: project?.workspaceRoot ?? null,
      newProjectsRoot: serverConfig?.newProjectsRoot,
      projectHasThreads:
        serverConfig?.newProjectsRoot != null &&
        (readThreadShells().some(
          (thread) =>
            thread.environmentId === projectRef.environmentId &&
            thread.projectId === projectRef.projectId,
        ) ||
          readUnloadedThreadCount(
            [{ environmentId: projectRef.environmentId, id: projectRef.projectId }],
            [],
          ) > 0),
    });
    return {
      envMode,
      startFromOrigin: resolveNewDraftStartFromOrigin({
        envMode,
        newWorktreesStartFromOrigin: projectSettings.settings.newWorktreesStartFromOrigin,
      }),
    };
  };
  if (
    !project ||
    projectSettings.settings.defaultThreadEnvMode !== null ||
    isScratchProject(project, serverConfig?.scratchWorkspaceRoot) ||
    !appAtomRegistry
      .get(environmentSummaries.connectedEnvironmentIdsAtom)
      .includes(project.environmentId) ||
    !readEnvironmentScope(project.environmentId, AuthFilesystemReadScope)
  ) {
    return { workspace: sending ?? workspaceFor(null), pending: null };
  }
  const { environmentId, workspaceRoot, id: projectId } = project;
  const read = () =>
    readResolvedProjectConfig(environmentId, workspaceRoot, {
      projectId,
      signal: AbortSignal.timeout(5_000),
    });
  // Mounting revalidates a stale cache. Sending can reuse a settled answer, except an invalid
  // one: the user may have repaired the file outside the app since opening this draft.
  const loading = sending ? null : read();
  const cached = peekResolvedProjectConfig(environmentId, workspaceRoot, projectId);
  if (cached != null && cached.status !== "invalid") {
    const workspace = workspaceFor(cached);
    return {
      workspace,
      pending: sending && sending.envMode !== workspace.envMode ? Promise.resolve(workspace) : null,
    };
  }
  return {
    workspace: sending ?? workspaceFor(null),
    pending: (loading ?? read()).then((config) =>
      config === null || config.status === "invalid" ? config : workspaceFor(config),
    ),
  };
}

function isInProject(
  draft: DraftSessionState | null,
  projectRef: ScopedProjectRef,
): draft is DraftSessionState {
  return (
    draft !== null &&
    draft.promotedTo == null &&
    draft.environmentId === projectRef.environmentId &&
    draft.projectId === projectRef.projectId
  );
}

function acceptsWorkspaceDefault(
  draft: DraftSessionState | null,
  pending: PendingWorkspaceDefault,
): draft is DraftSessionState {
  return (
    isInProject(draft, pending.projectRef) &&
    draft.envMode === pending.workspace.envMode &&
    !draft.workspaceExplicit &&
    !draft.checkoutPullRequest &&
    draft.worktreePath === null &&
    (pending.openedManual || draft.environmentSelection !== "manual")
  );
}

type CheckoutOutcome = boolean | "moved";

const pendingCheckouts = new Map<DraftId, Promise<CheckoutOutcome>>();

/**
 * A waiting send can resume only after the current checkout has been applied. Moving the draft
 * to another project drops the checkout, even if the draft moves back before it finishes.
 */
export function trackPendingDraftCheckout(
  draftId: DraftId,
  projectRef: ScopedProjectRef,
  checkoutReady: Promise<boolean>,
) {
  const { promise: settled, resolve } = Promise.withResolvers<CheckoutOutcome>();
  const isCurrent = () => pendingCheckouts.get(draftId) === settled;
  const release = (outcome: CheckoutOutcome) => {
    unsubscribe();
    if (isCurrent()) pendingCheckouts.delete(draftId);
    resolve(outcome);
  };
  const unsubscribe = useComposerDraftStore.subscribe((state) => {
    if (!isInProject(state.getDraftSession(draftId), projectRef)) release("moved");
  });
  pendingCheckouts.set(draftId, settled);
  checkoutReady.then(release, () => release(false));
  return isCurrent;
}

/** Check in-flight work first. Pass the final project to also validate a settled or restored draft. */
export function readPendingWorkspaceDefault(
  draftId: DraftId,
  project?: EnvironmentProject | null,
): Promise<CheckoutOutcome | void> | null {
  const checkout = pendingCheckouts.get(draftId);
  if (checkout) return checkout;
  const pending = pendingDefaults.get(draftId);
  if (!pending && !project) return null;
  const draft = useComposerDraftStore.getState().getDraftSession(draftId);
  if (pending && acceptsWorkspaceDefault(draft, pending)) return pending.settled;
  if (
    !project ||
    !draft ||
    draft.workspaceExplicit ||
    draft.worktreePath !== null ||
    draft.checkoutPullRequest ||
    (draft.environmentSelection === "manual" && draft.branch !== null)
  )
    return null;
  const projectRef = scopeProjectRef(project.environmentId, project.id);
  if (!isInProject(draft, projectRef)) return null;
  const serverConfig = appAtomRegistry.get(environmentServerConfigsAtom).get(project.environmentId);
  const { envMode, startFromOrigin } = draft;
  const resolution = resolveNewDraftWorkspace(projectRef, project, serverConfig, {
    envMode,
    startFromOrigin,
  });
  return resolution.pending
    ? trackPendingWorkspaceDefault(draftId, projectRef, draft, resolution.pending)
    : null;
}

/** A visible draft can use a provisional workspace while its project file loads. */
export function trackPendingWorkspaceDefault(
  draftId: DraftId,
  projectRef: ScopedProjectRef,
  workspace: DraftWorkspaceDefault,
  resolution: Promise<DraftWorkspaceDefault | InvalidConfig | null>,
) {
  const { getDraftSession, setDraftThreadContext } = useComposerDraftStore.getState();
  const settled = resolution
    .then((resolved): false | void => {
      const draft = getDraftSession(draftId);
      if (pendingDefaults.get(draftId) !== pending || !acceptsWorkspaceDefault(draft, pending))
        return;
      if (resolved === null || "error" in resolved) {
        if (!readEnvironmentScope(projectRef.environmentId, AuthFilesystemReadScope)) return;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title:
              resolved === null
                ? m(msg("Could not read settings"))
                : m(msg`${{ fileName: resolved.fileName ?? "n1.json" }} is invalid`),
            description: resolved?.error?.message ?? m(msg("Could not start thread")),
          }),
        );
        return false;
      }
      if (
        resolved.envMode === workspace.envMode &&
        resolved.startFromOrigin === workspace.startFromOrigin
      )
        return;
      // A send waiting on this promise must see the resolved workspace when it resumes.
      flushSync(() =>
        setDraftThreadContext(draftId, {
          envMode: resolved.envMode,
          ...(draft.startFromOrigin === workspace.startFromOrigin
            ? { startFromOrigin: resolved.startFromOrigin }
            : {}),
        }),
      );
    })
    .finally(() => {
      if (pendingDefaults.get(draftId) === pending) pendingDefaults.delete(draftId);
    });
  const pending = {
    projectRef,
    workspace,
    openedManual: getDraftSession(draftId)?.environmentSelection === "manual",
    settled,
  };
  pendingDefaults.set(draftId, pending);
  return settled;
}
