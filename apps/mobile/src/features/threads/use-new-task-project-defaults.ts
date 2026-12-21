import { resolveFilesystemReadAccess } from "@n1code/client-runtime/state/filesystem";
import { isScratchProject } from "@n1code/client-runtime/state/projects";
import { peekAtomQuery } from "@n1code/client-runtime/state/runtime";
import type { EnvironmentProject } from "@n1code/client-runtime/state/shell";
import type { ProjectResolveConfigResult, ServerConfig } from "@n1code/contracts";
import {
  AuthFilesystemReadScope,
  DEFAULT_SERVER_SETTINGS,
  N1_PROJECT_FILE_NAME,
} from "@n1code/contracts";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@n1code/shared/projectSettings";
import { msg, useMessages } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useProjectHasThreads } from "../../state/project-has-threads";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSession, useEnvironmentScopeDenied } from "../../state/session";

export function resolveNewTaskProjectDefaults(
  input: {
    readonly serverConfig: ServerConfig | null;
    readonly project: EnvironmentProject | null;
    readonly resolvedConfig: ProjectResolveConfigResult | null;
    readonly resolvedConfigPending: boolean;
    readonly resolvedConfigError?: string | null;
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
  // A cached answer (including "missing") still settles the default during a reconnect.
  const defaultWorkspaceModeSettled =
    isScratch ||
    resolvedConfig !== null ||
    projectSettings.sources.defaultThreadEnvMode !== "environment" ||
    (!resolvedConfigPending && !input.resolvedConfigError);
  return {
    serverConfig,
    isScratch,
    projectSettings,
    projectConfig: resolvedConfig,
    projectConfigError,
    projectConfigReadError: input.resolvedConfigError ?? null,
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
  const denied = useEnvironmentScopeDenied(project?.environmentId ?? null, AuthFilesystemReadScope);
  const configAtom =
    hasWorkspace && !denied
      ? projectEnvironment.resolveConfig({
          environmentId: project.environmentId,
          input: {
            cwd: project.workspaceRoot,
            projectId: project.id,
          },
        })
      : null;
  const canReadConfig = configAtom !== null && fileAccess.canReadFiles;
  const projectConfigQuery = useEnvironmentQuery(canReadConfig ? configAtom : null);
  const resolvedConfig =
    configAtom !== null && !canReadConfig
      ? peekAtomQuery(appAtomRegistry, configAtom)
      : projectConfigQuery.data;
  const projectHasThreads = useProjectHasThreads(project);
  return {
    ...resolveNewTaskProjectDefaults(
      {
        serverConfig,
        project,
        resolvedConfig,
        resolvedConfigPending: canReadConfig
          ? projectConfigQuery.isPending ||
            (!projectConfigQuery.isSuccess && projectConfigQuery.error === null)
          : hasWorkspace && fileAccess.isPending,
        resolvedConfigError: hasWorkspace ? (fileAccess.error ?? projectConfigQuery.error) : null,
        projectHasThreads,
      },
      messages,
    ),
    refreshProjectConfig: canReadConfig ? projectConfigQuery.refresh : fileAccessSession.refresh,
  };
}
