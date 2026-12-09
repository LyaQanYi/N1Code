import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  buildRemoteOpenUrl,
  type EditorId,
  type EnvironmentId,
  type OpenNewWindowOptions,
} from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { msg } from "gt-react";

import {
  composerDraftHasUserContent,
  flushComposerDraftStorage,
  useComposerDraftStore,
} from "../composerDraftStore";
import { editorIconOptions } from "../components/editorIcons";
import { parseSplitMoveMenuAction } from "../components/threadActionMenu.logic";
import { toastManager } from "../components/ui/toast";
import { editorLabelForPlatform } from "../editorLabels";
import { m, type MessageResolver } from "../i18n/messages";
import { readLocalApi } from "../localApi";
import {
  openRemoteEditorUrl,
  readRemoteCapableEditors,
  readRemoteOpenState,
} from "../remoteOpen";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { readEnvironmentScope } from "../state/session";
import { shellEnvironment } from "../state/shell";
import { buildThreadRouteParams, type ThreadRouteTarget } from "../threadRoutes";
import {
  computeMaxColumns,
  findPaneIndexByTarget,
  getAvailableMoveDirections,
  getSplitTargetKey,
  MAX_COLUMNS,
  threadRouteTargetToPath,
  type SplitOpenPlacement,
  type SplitPaneMoveDirection,
  type WorkspaceSplitTarget,
} from "../workspaceSplitLayout";
import { useWorkspaceSplitStore } from "../workspaceSplitStore";

export interface OpenInEditorMenuEntry {
  readonly id: EditorId;
  readonly label: string;
}

export function navigateRouterToThreadTarget(router: AnyRouter, target: ThreadRouteTarget) {
  if (target.kind === "server") {
    return router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(target.threadRef),
    });
  }
  return router.navigate({
    to: "/draft/$draftId",
    params: { draftId: target.draftId },
  });
}

export function openThreadTargetInSplit(
  router: AnyRouter,
  primaryTarget: ThreadRouteTarget | null,
  newTarget: ThreadRouteTarget,
  options?: {
    readonly placement?: SplitOpenPlacement | undefined;
    readonly focusedPaneIndex?: number | undefined;
  },
) {
  if (!primaryTarget) {
    void navigateRouterToThreadTarget(router, newTarget);
    return;
  }
  const result = useWorkspaceSplitStore.getState().openInSplit(primaryTarget, newTarget, options);
  if (result.primaryChanged) {
    void navigateRouterToThreadTarget(router, result.primaryTarget);
  }
}

export async function openThreadTargetInNewWindow(
  target: ThreadRouteTarget,
  options?: {
    readonly popout?: boolean | undefined;
    readonly sidebarCollapsed?: boolean | undefined;
    readonly x?: number | undefined;
    readonly y?: number | undefined;
    readonly width?: number | undefined;
    readonly height?: number | undefined;
  },
): Promise<{ readonly focusedExisting?: boolean } | void> {
  const api = readLocalApi();
  if (!api) return;
  flushComposerDraftStorage();
  let routePath = threadRouteTargetToPath(target);
  let threadKey: string | undefined = getSplitTargetKey(target);
  if (target.kind === "draft") {
    const draftStore = useComposerDraftStore.getState();
    const isMappedDefault = Object.values(
      draftStore.logicalProjectDraftThreadKeyByLogicalProjectKey,
    ).includes(target.draftId);
    const hasContent = composerDraftHasUserContent(draftStore.draftsByThreadKey[target.draftId]);
    if (!isMappedDefault && !hasContent) {
      // Unmapped empty split drafts are not persisted across windows; open a clean fresh draft.
      routePath = "/";
      threadKey = undefined;
    }
  }
  const payload: OpenNewWindowOptions = {
    routePath,
    popout: options?.popout ?? true,
    sidebarCollapsed: options?.sidebarCollapsed ?? true,
    ...(threadKey !== undefined ? { threadKey } : {}),
    ...(options?.x !== undefined ? { x: Math.round(options.x) } : {}),
    ...(options?.y !== undefined ? { y: Math.round(options.y) } : {}),
    ...(options?.width !== undefined ? { width: Math.round(options.width) } : {}),
    ...(options?.height !== undefined ? { height: Math.round(options.height) } : {}),
  };
  return api.window.openNewWindow(payload);
}

export function resolveThreadSplitContextMenuState(
  primaryTarget: WorkspaceSplitTarget | null,
  target: WorkspaceSplitTarget,
): {
  readonly paneIndex: number;
  readonly isOpenInSplit: boolean;
  readonly availableMoveDirections: ReadonlyArray<SplitPaneMoveDirection>;
  readonly canCloseSplit: boolean;
  readonly canOpenInSplit: boolean;
} {
  const state = useWorkspaceSplitStore.getState();
  const paneIndex =
    primaryTarget !== null ? findPaneIndexByTarget(state, primaryTarget, target) : -1;
  const isSplitActive = state.extraPanes.length > 0;
  const isOpenInSplit = isSplitActive && paneIndex !== -1;
  const maxCols = state.hostWidth > 0 ? computeMaxColumns(state.hostWidth) : MAX_COLUMNS;
  const availableMoveDirections =
    isOpenInSplit && primaryTarget !== null
      ? getAvailableMoveDirections(state, primaryTarget, paneIndex, maxCols)
      : [];
  const isCurrentSingleTarget =
    !isSplitActive &&
    primaryTarget !== null &&
    getSplitTargetKey(primaryTarget) === getSplitTargetKey(target);
  return {
    paneIndex,
    isOpenInSplit,
    availableMoveDirections,
    canCloseSplit: isOpenInSplit,
    canOpenInSplit: !isOpenInSplit && !isCurrentSingleTarget && !state.constrained,
  };
}

export function handleSplitContextMenuAction(
  router: AnyRouter,
  primaryTarget: WorkspaceSplitTarget | null,
  target: WorkspaceSplitTarget,
  action: string,
): boolean {
  if (action === "open-in:split-right" || action === "open-in:split-down") {
    openThreadTargetInSplit(router, primaryTarget, target, {
      placement: action === "open-in:split-down" ? "below" : "auto",
    });
    return true;
  }
  if (action === "open-in:new-window") {
    void openThreadTargetInNewWindow(target, { popout: true });
    return true;
  }
  const moveDirection = parseSplitMoveMenuAction(action);
  if (moveDirection !== null) {
    if (!primaryTarget) return true;
    const state = useWorkspaceSplitStore.getState();
    const paneIndex = findPaneIndexByTarget(state, primaryTarget, target);
    if (paneIndex !== -1) {
      const result = state.movePane(primaryTarget, paneIndex, moveDirection);
      if (result.primaryChanged) {
        void navigateRouterToThreadTarget(router, result.primaryTarget);
      }
    }
    return true;
  }
  if (action === "split-close") {
    if (!primaryTarget) return true;
    const state = useWorkspaceSplitStore.getState();
    const paneIndex = findPaneIndexByTarget(state, primaryTarget, target);
    if (paneIndex !== -1) {
      const result = state.closePane(primaryTarget, paneIndex);
      if (result.primaryChanged) {
        void navigateRouterToThreadTarget(router, result.primaryTarget);
      }
    }
    return true;
  }
  return false;
}

export function resolveOpenInEditorMenuEntries(input: {
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly platform?: string;
  readonly resolve?: MessageResolver;
}): ReadonlyArray<OpenInEditorMenuEntry> {
  const platform = input.platform ?? navigator.platform;
  const resolve = input.resolve ?? m;
  const availableSet = new Set(input.availableEditors);
  return editorIconOptions(platform)
    .filter((option) => availableSet.has(option.value))
    .map((option) => ({
      id: option.value,
      label: editorLabelForPlatform(option.value, platform, resolve),
    }));
}

export function resolveOpenInOptionsForThread(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  readonly availableEditors?: ReadonlyArray<EditorId> | undefined;
  readonly platform?: string;
  readonly resolve?: MessageResolver;
}) {
  const remote = readRemoteOpenState(input.environmentId);
  const canOperateHost = readEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope);
  const serverAvailableEditors =
    input.availableEditors ??
    appAtomRegistry.get(serverEnvironment.configValueAtom(input.environmentId))?.availableEditors ??
    [];
  const effectiveEditors =
    remote.mode === "local-exec"
      ? serverAvailableEditors
      : remote.mode === "remote-links"
        ? readRemoteCapableEditors()
        : [];
  const editors = resolveOpenInEditorMenuEntries({
    availableEditors: effectiveEditors,
    ...(input.platform !== undefined ? { platform: input.platform } : {}),
    ...(input.resolve !== undefined ? { resolve: input.resolve } : {}),
  });
  const canOpenEditor =
    Boolean(input.cwd) &&
    remote.mode !== "remote-unavailable" &&
    !(remote.mode === "local-exec" && !canOperateHost);
  return {
    editors,
    canOpenEditor,
  };
}

export async function openWorkspacePathInEditor(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  readonly editor: EditorId;
}): Promise<boolean> {
  if (!input.cwd) {
    toastManager.add({
      type: "error",
      title: m(msg("Path unavailable")),
      description: m(msg("This thread does not have a workspace path to open.")),
    });
    return false;
  }
  const remote = readRemoteOpenState(input.environmentId);
  if (remote.mode === "remote-unavailable") {
    toastManager.add({
      type: "error",
      title: m(msg("Unable to open editor")),
      description: m(msg("No SSH route is configured for this machine.")),
    });
    return false;
  }
  if (remote.mode === "remote-links") {
    const url = buildRemoteOpenUrl({
      editor: input.editor,
      ...remote.host,
      absolutePath: input.cwd,
      isFile: false,
    });
    if (url === undefined) return false;
    return openRemoteEditorUrl(url);
  }
  if (!readEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope)) {
    return false;
  }
  const result = await runAtomCommand(
    appAtomRegistry,
    shellEnvironment.openInEditor,
    {
      environmentId: input.environmentId,
      input: { cwd: input.cwd, editor: input.editor },
    },
    { reportFailure: true },
  );
  return result._tag === "Success";
}
