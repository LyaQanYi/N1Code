import type { EnvironmentProject } from "@n1code/client-runtime/state/shell";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type ProjectFileName,
  type ProjectResolveConfigResult,
  type ServerConfig,
  type T3ProjectFile,
} from "@n1code/contracts";
import { resolveProjectSettings } from "@n1code/shared/projectSettings";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../i18n/messages", () => ({ m: (text: unknown) => String(text) }));
vi.mock("../../state/entities", () => ({ useEnvironmentServerConfig: vi.fn() }));
vi.mock("../../state/presentation", () => ({ useEnvironmentPresentation: vi.fn() }));
vi.mock("../../state/project-has-threads", () => ({ useProjectHasThreads: vi.fn() }));
vi.mock("../../state/projects", () => ({ projectEnvironment: { resolveConfig: vi.fn() } }));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: vi.fn() }));
vi.mock("../../state/session", () => ({ environmentSession: { sessionStateAtom: vi.fn() } }));

import { resolveNewTaskProjectDefaults } from "./use-new-task-project-defaults";

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");

const baseProject: EnvironmentProject = {
  id: projectId,
  environmentId,
  title: "Demo",
  workspaceRoot: "/repos/demo",
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function makeServerConfig(
  settings = DEFAULT_SERVER_SETTINGS,
  newProjectsRoot = "/repos",
): ServerConfig {
  return {
    settings,
    newProjectsRoot,
    scratchWorkspaceRoot: "/scratch",
  } as unknown as ServerConfig;
}

function makeResolvedConfig(input: {
  readonly status: "missing" | "valid" | "invalid";
  readonly fileName?: ProjectFileName | null;
  readonly file?: T3ProjectFile | null;
  readonly errorMessage?: string;
}): ProjectResolveConfigResult {
  const file = input.status === "valid" ? (input.file ?? null) : null;
  const fileName = input.fileName ?? null;
  const filePath = fileName ? `${baseProject.workspaceRoot}/${fileName}` : null;
  const resolved = resolveProjectSettings(
    DEFAULT_SERVER_SETTINGS,
    projectId,
    null,
    file,
    input.status === "valid" ? fileName : null,
  );
  return {
    status: input.status,
    fileName,
    filePath,
    file,
    scripts: file?.scripts ?? [],
    effectiveSettings: {
      defaultThreadEnvMode: resolved.settings.defaultThreadEnvMode,
      worktreeSubmodules: resolved.settings.worktreeSubmodules,
      newWorktreesStartFromOrigin: resolved.settings.newWorktreesStartFromOrigin,
      defaultRuntimeMode: resolved.settings.defaultRuntimeMode,
      defaultModelSelection: resolved.settings.defaultModelSelection,
    },
    sources: {
      defaultThreadEnvMode: resolved.sources.defaultThreadEnvMode,
      worktreeSubmodules: resolved.sources.worktreeSubmodules,
      newWorktreesStartFromOrigin: resolved.sources.newWorktreesStartFromOrigin,
      defaultRuntimeMode: resolved.sources.defaultRuntimeMode,
      defaultModelSelection: resolved.sources.defaultModelSelection,
    },
    error:
      input.status === "invalid" && fileName && filePath
        ? {
            operation: "decode",
            fileName,
            filePath,
            message: input.errorMessage ?? `Failed to decode project config at ${filePath}.`,
          }
        : null,
  };
}

describe("resolveNewTaskProjectDefaults (Mobile RN)", () => {
  it("1. respects n1.json only with source 'n1.json'", () => {
    const result = resolveNewTaskProjectDefaults({
      serverConfig: makeServerConfig(),
      project: baseProject,
      resolvedConfig: makeResolvedConfig({
        status: "valid",
        fileName: "n1.json",
        file: { defaultThreadEnvMode: "worktree" },
      }),
      resolvedConfigPending: false,
      projectHasThreads: false,
    });
    expect(result.defaultWorkspaceMode).toBe("worktree");
    expect(result.projectSettings.sources.defaultThreadEnvMode).toBe("n1.json");
    expect(result.defaultWorkspaceModeSettled).toBe(true);
    expect(result.projectConfigError).toBeNull();
  });

  it("2. respects t3.json only with source 't3.json'", () => {
    const result = resolveNewTaskProjectDefaults({
      serverConfig: makeServerConfig(),
      project: baseProject,
      resolvedConfig: makeResolvedConfig({
        status: "valid",
        fileName: "t3.json",
        file: { defaultThreadEnvMode: "worktree" },
      }),
      resolvedConfigPending: false,
      projectHasThreads: false,
    });
    expect(result.defaultWorkspaceMode).toBe("worktree");
    expect(result.projectSettings.sources.defaultThreadEnvMode).toBe("t3.json");
  });

  it("3. uses server-resolved n1.json winner when both n1.json and t3.json exist", () => {
    const result = resolveNewTaskProjectDefaults({
      serverConfig: makeServerConfig(),
      project: baseProject,
      resolvedConfig: makeResolvedConfig({
        status: "valid",
        fileName: "n1.json",
        file: { defaultThreadEnvMode: "worktree" },
      }),
      resolvedConfigPending: false,
      projectHasThreads: true,
    });
    expect(result.defaultWorkspaceMode).toBe("worktree");
    expect(result.projectSettings.sources.defaultThreadEnvMode).toBe("n1.json");
  });

  it("4. surfaces corrupted n1.json error explicitly without falling back to t3.json", () => {
    const result = resolveNewTaskProjectDefaults({
      serverConfig: makeServerConfig(),
      project: baseProject,
      resolvedConfig: makeResolvedConfig({
        status: "invalid",
        fileName: "n1.json",
        errorMessage: "Failed to decode project config at /repos/demo/n1.json: Unexpected token",
      }),
      resolvedConfigPending: false,
      projectHasThreads: true,
    });
    expect(result.defaultWorkspaceMode).toBe("local");
    expect(result.projectSettings.sources.defaultThreadEnvMode).toBe("environment");
    expect(result.projectConfigError).toMatchObject({
      operation: "decode",
      fileName: "n1.json",
      filePath: "/repos/demo/n1.json",
    });
  });

  it("5. honors explicit project override over n1.json", () => {
    const result = resolveNewTaskProjectDefaults({
      serverConfig: makeServerConfig({
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: {
          [projectId]: { defaultThreadEnvMode: "local" },
        },
      }),
      project: baseProject,
      resolvedConfig: makeResolvedConfig({
        status: "valid",
        fileName: "n1.json",
        file: { defaultThreadEnvMode: "worktree" },
      }),
      resolvedConfigPending: false,
      projectHasThreads: true,
    });
    expect(result.defaultWorkspaceMode).toBe("local");
    expect(result.projectSettings.sources.defaultThreadEnvMode).toBe("project");
  });

  it("6. reflects updated n1.json config on reload", () => {
    const initial = resolveNewTaskProjectDefaults({
      serverConfig: makeServerConfig(),
      project: baseProject,
      resolvedConfig: makeResolvedConfig({
        status: "valid",
        fileName: "n1.json",
        file: { defaultThreadEnvMode: "local" },
      }),
      resolvedConfigPending: false,
      projectHasThreads: true,
    });
    const reloaded = resolveNewTaskProjectDefaults({
      serverConfig: makeServerConfig(),
      project: baseProject,
      resolvedConfig: makeResolvedConfig({
        status: "valid",
        fileName: "n1.json",
        file: { defaultThreadEnvMode: "worktree" },
      }),
      resolvedConfigPending: false,
      projectHasThreads: true,
    });
    expect(initial.defaultWorkspaceMode).toBe("local");
    expect(reloaded.defaultWorkspaceMode).toBe("worktree");
    expect(reloaded.projectSettings.sources.defaultThreadEnvMode).toBe("n1.json");
  });
});
