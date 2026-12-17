import type { EnvironmentProject } from "@n1code/client-runtime/state/shell";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ProjectFileName,
  type ProjectResolveConfigResult,
  type ServerConfig,
  type T3ProjectFile,
} from "@n1code/contracts";
import { resolveProjectSettings } from "@n1code/shared/projectSettings";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  resolveConfig: vi.fn(),
  configValueAtom: vi.fn(),
  composerSettingsAtom: vi.fn(),
  projectAtom: vi.fn(),
  enqueueNewChat: vi.fn(),
}));

vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "00000000-0000-4000-8000-000000000001",
}));
vi.mock("../features/notifications/pushRegistration.ts", () => ({
  armLiveActivityForLocalWork: vi.fn(),
}));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => ({
    useLastProjectForNewThreads: false,
    lastThreadProject: null,
  }),
  savePreferences: vi.fn(),
}));
vi.mock("./projects.ts", () => ({
  projectEnvironment: {
    resolveConfig: mocks.resolveConfig,
  },
}));
vi.mock("./server.ts", () => ({
  readEnvironmentScope: () => true,
  serverEnvironment: {
    configValueAtom: mocks.configValueAtom,
  },
}));
vi.mock("./reviewComments.ts", () => ({
  takeReviewComments: (_ref: unknown, text: string) => ({
    text,
    context: undefined,
    restore: vi.fn(),
  }),
}));
vi.mock("./threadOutbox.ts", () => ({
  enqueueNewChat: mocks.enqueueNewChat,
}));
vi.mock("./threads.ts", () => ({
  composerSettingsAtom: mocks.composerSettingsAtom,
  environmentProjects: {
    projectAtom: mocks.projectAtom,
  },
}));

import { defaultWorkspaceMode, resolvedProjectSettingsOf, startNewChat } from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";

const environmentId = EnvironmentId.make("env-nitro");
const projectId = ProjectId.make("project-nitro");

const project: EnvironmentProject = {
  id: projectId,
  environmentId,
  title: "Nitro Repo",
  workspaceRoot: "/repos/nitro",
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function makeServerConfig(settings = DEFAULT_SERVER_SETTINGS): ServerConfig {
  return {
    settings,
    newProjectsRoot: "/repos",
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
  const filePath = fileName ? `${project.workspaceRoot}/${fileName}` : null;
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

describe("Mobile Nitro newChat project config resolution", () => {
  it("1. respects n1.json only with source 'n1.json'", () => {
    const config = makeServerConfig();
    const n1 = makeResolvedConfig({
      status: "valid",
      fileName: "n1.json",
      file: { defaultThreadEnvMode: "worktree" },
    });
    expect(defaultWorkspaceMode(config, project, n1, { projectHasThreads: false })).toBe(
      "worktree",
    );
    expect(resolvedProjectSettingsOf(config, project, n1).sources.defaultThreadEnvMode).toBe(
      "n1.json",
    );
  });

  it("2. respects t3.json only with source 't3.json'", () => {
    const config = makeServerConfig();
    const t3 = makeResolvedConfig({
      status: "valid",
      fileName: "t3.json",
      file: { defaultThreadEnvMode: "worktree" },
    });
    expect(defaultWorkspaceMode(config, project, t3, { projectHasThreads: false })).toBe(
      "worktree",
    );
    expect(resolvedProjectSettingsOf(config, project, t3).sources.defaultThreadEnvMode).toBe(
      "t3.json",
    );
  });

  it("3. uses server-resolved n1.json when both n1.json and t3.json exist", () => {
    const config = makeServerConfig();
    const resolved = makeResolvedConfig({
      status: "valid",
      fileName: "n1.json",
      file: { defaultThreadEnvMode: "worktree" },
    });
    expect(defaultWorkspaceMode(config, project, resolved)).toBe("worktree");
    expect(resolvedProjectSettingsOf(config, project, resolved).sources.defaultThreadEnvMode).toBe(
      "n1.json",
    );
  });

  it("4. does not fall back to t3.json when n1.json is corrupted", () => {
    const config = makeServerConfig();
    const invalid = makeResolvedConfig({
      status: "invalid",
      fileName: "n1.json",
      errorMessage: "Failed to decode project config at /repos/nitro/n1.json: Unexpected token",
    });
    expect(defaultWorkspaceMode(config, project, invalid)).toBe("local");
    expect(resolvedProjectSettingsOf(config, project, invalid).sources.defaultThreadEnvMode).toBe(
      "environment",
    );
  });

  it("5. honors explicit project settings override over n1.json", () => {
    const config = makeServerConfig({
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: { defaultThreadEnvMode: "local" },
      },
    });
    const n1 = makeResolvedConfig({
      status: "valid",
      fileName: "n1.json",
      file: { defaultThreadEnvMode: "worktree" },
    });
    expect(defaultWorkspaceMode(config, project, n1)).toBe("local");
    expect(resolvedProjectSettingsOf(config, project, n1).sources.defaultThreadEnvMode).toBe(
      "project",
    );
  });

  it("6. reflects updated n1.json config on reload", () => {
    const config = makeServerConfig();
    const first = makeResolvedConfig({
      status: "valid",
      fileName: "n1.json",
      file: { defaultThreadEnvMode: "local" },
    });
    const reloaded = makeResolvedConfig({
      status: "valid",
      fileName: "n1.json",
      file: { defaultThreadEnvMode: "worktree" },
    });
    expect(defaultWorkspaceMode(config, project, first)).toBe("local");
    expect(defaultWorkspaceMode(config, project, reloaded)).toBe("worktree");
  });

  it("awaits projects.resolveConfig in startNewChat when workspaceMode is unsettled and reuses settled resolvedConfig", async () => {
    const serverConfig = makeServerConfig();
    const n1 = makeResolvedConfig({
      status: "valid",
      fileName: "n1.json",
      file: { defaultThreadEnvMode: "worktree" },
    });
    const configQueryAtom = Atom.make<AsyncResult.AsyncResult<ProjectResolveConfigResult, never>>(
      AsyncResult.initial(),
    );
    mocks.projectAtom.mockReturnValue(Atom.make(project));
    mocks.configValueAtom.mockReturnValue(Atom.make(serverConfig));
    mocks.composerSettingsAtom.mockReturnValue(
      Atom.make({
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      }),
    );
    mocks.resolveConfig.mockReset().mockReturnValue(configQueryAtom);
    mocks.enqueueNewChat.mockReset().mockResolvedValue({ outcome: "sent" });

    // Unsettled screen: draft.workspaceMode is null and resolvedConfig is omitted.
    const pendingSend = startNewChat({
      draft: {
        threadId: ThreadId.make("thread-unsettled"),
        environmentId,
        projectId,
        workspaceMode: null,
        baseBranch: "main",
        startFromOrigin: null,
        repositories: null,
      },
      text: "hello",
      attachments: [],
      currentBranch: "main",
      isGitRepo: true,
      tracksGitRepositories: false,
      projectHasThreads: false,
    });
    appAtomRegistry.set(configQueryAtom, AsyncResult.success(n1));
    const unsettledResult = await pendingSend;
    expect(unsettledResult).toEqual({ failure: null, queued: false });
    expect(mocks.resolveConfig).toHaveBeenCalledOnce();
    expect(mocks.enqueueNewChat).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceMode: "worktree",
      }),
    );

    // Settled screen: resolvedConfig is forwarded so no extra RPC query runs.
    mocks.resolveConfig.mockClear();
    mocks.enqueueNewChat.mockClear();
    const settledResult = await startNewChat({
      draft: {
        threadId: ThreadId.make("thread-settled"),
        environmentId,
        projectId,
        workspaceMode: null,
        baseBranch: "main",
        startFromOrigin: null,
        repositories: null,
      },
      text: "hello settled",
      attachments: [],
      currentBranch: "main",
      isGitRepo: true,
      tracksGitRepositories: false,
      projectHasThreads: false,
      resolvedConfig: n1,
    });
    expect(settledResult).toEqual({ failure: null, queued: false });
    expect(mocks.resolveConfig).not.toHaveBeenCalled();
    expect(mocks.enqueueNewChat).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceMode: "worktree",
      }),
    );
  });
});
