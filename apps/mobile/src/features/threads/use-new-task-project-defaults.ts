import { resolveFilesystemReadAccess } from "@n1code/client-runtime/state/filesystem";
import { isScratchProject } from "@n1code/client-runtime/state/projects";
import type { EnvironmentProject } from "@n1code/client-runtime/state/shell";
import type { ProjectResolveConfigResult, ServerConfig } from "@n1code/contracts";
import { DEFAULT_SERVER_SETTINGS, N1_PROJECT_FILE_NAME } from "@n1code/contracts";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@n1code/shared/projectSettings";
import { msg, useMessages } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useProjectHasThreads } from "../../state/project-has-threads";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSession } from "../../state/session";

export function resolveNewTaskProjectDefaults(
  input: {
    readonly serverConfig: ServerConfig | null;
    readonly project: EnvironmentProject | null;
    readonly resolvedConfig: ProjectResolveConfigResult | null;
    readonly resolvedConfigPending: boolean;
    readonly projectHasThreads: boolean;
  },
  resolve: MessageResolver = m,
) {
  const { serverConfig, project, resolvedConfig, resolvedConfigPending, projectHasThreads } = input;
  const isScratch =
    project !== null && isScratchProject(project, serverConfig?.scratchWorkspaceRoot);
  const projectConfigError =
    !isScratch && resolvedConfig?.status === "invalid"
      ? resolvedConfig.error?.message.trim() ||
        resolve(msg`Could not read '${{ name: resolvedConfig.fileName ?? N1_PROJECT_FILE_NAME }}'.`)
      : null;
  const projectFile = resolvedConfig?.status === "valid" ? resolvedConfig.file : null;
  const projectFileSource = resolvedConfig?.status === "valid" ? resolvedConfig.fileName : null;
  const projectSettings = resolveProjectSettings(
    serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
    project?.id ?? null,
    project,
    projectFile,
    projectFileSource,
  );
  const defaultWorkspaceMode = isScratch
    ? "local"
    : resolveNewThreadEnvMode({
        projectSettings,
        workspaceRoot: project?.workspaceRoot ?? null,
        newProjectsRoot: serverConfig?.newProjectsRoot,
        projectHasThreads,
      });
  // While the server resolves n1.json/t3.json, the environment default is provisional.
  const defaultWorkspaceModeSettled =
    projectSettings.sources.defaultThreadEnvMode !== "environment" || !resolvedConfigPending;
  return {
    serverConfig,
    isScratch,
    projectSettings,
    projectConfig: resolvedConfig,
    projectConfigError,
    projectConfigPending: !isScratch && resolvedConfigPending,
    defaultWorkspaceMode,
    defaultWorkspaceModeSettled,
  };
}

/**
 * A project's new-task defaults: server settings merged with its server-resolved n1.json/t3.json.
 * The new-task flow and the home pending-drafts list both read the default workspace mode here,
 * so a draft that never picked one shows what it sends.
 * Every read is a shared per-environment or per-project atom.
 */
export function useNewTaskProjectDefaults(project: EnvironmentProject | null) {
  const messages = useMessages();
  const serverConfig = useEnvironmentServerConfig(project?.environmentId ?? null);
  const hasWorkspace = project !== null && project.workspaceRoot !== "";
  const fileAccessSession = useEnvironmentQuery(
    hasWorkspace ? environmentSession.sessionStateAtom(project.environmentId) : null,
  );
  const fileEnvironment = useEnvironmentPresentation(project?.environmentId ?? null);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.presentation?.connection ?? null,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    messages,
  );
  const fileAccessPending = hasWorkspace && fileAccess.isPending;
  const projectConfigQuery = useEnvironmentQuery(
    fileAccess.canReadFiles && hasWorkspace
      ? projectEnvironment.resolveConfig({
          environmentId: project.environmentId,
          input: {
            cwd: project.workspaceRoot,
            projectId: project.id,
          },
        })
      : null,
  );
  const projectHasThreads = useProjectHasThreads(project);
  return {
    ...resolveNewTaskProjectDefaults(
      {
        serverConfig,
        project,
        resolvedConfig: projectConfigQuery.data,
        resolvedConfigPending: projectConfigQuery.isPending || fileAccessPending,
        projectHasThreads,
      },
      messages,
    ),
    refreshProjectConfig: projectConfigQuery.refresh,
  };
}
