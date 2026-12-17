import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type ProjectFileName,
  type ProjectReadFileResult,
  type ProjectResolveConfigResult,
  type T3ProjectFile,
} from "@n1code/contracts";
import { resolveProjectSettings } from "@n1code/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const projectConfig = vi.hoisted(async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const defaultQuery = Atom.make<AsyncResult.AsyncResult<ProjectResolveConfigResult, never>>(
    AsyncResult.initial(),
  );
  const queriesByKey = new Map<
    string,
    ReturnType<typeof Atom.make<AsyncResult.AsyncResult<ProjectResolveConfigResult, never>>>
  >();
  const fileQueriesByKey = new Map<
    string,
    ReturnType<typeof Atom.make<AsyncResult.AsyncResult<ProjectReadFileResult, never>>>
  >();
  const optimisticByKey = new Map<
    string,
    ReturnType<typeof Atom.make<{ data: ProjectReadFileResult; saved: boolean } | null>>
  >();
  return {
    query: defaultQuery,
    queriesByKey,
    fileQueriesByKey,
    optimisticByKey,
    resolveConfig: (target: {
      environmentId: EnvironmentId;
      input: { cwd: string; projectId?: ProjectId };
    }) => {
      if (target.input.projectId === undefined && target.input.cwd === "/repo") {
        return defaultQuery;
      }
      const key = JSON.stringify([target.environmentId, target.input.cwd, target.input.projectId]);
      let atom = queriesByKey.get(key);
      if (atom === undefined) {
        atom = Atom.make<AsyncResult.AsyncResult<ProjectResolveConfigResult, never>>(
          AsyncResult.initial(),
        );
        queriesByKey.set(key, atom);
      }
      return atom;
    },
    readFile: (target: {
      environmentId: EnvironmentId;
      input: { cwd: string; relativePath: string };
    }) => {
      const key = JSON.stringify([
        target.environmentId,
        target.input.cwd,
        target.input.relativePath,
      ]);
      let atom = fileQueriesByKey.get(key);
      if (atom === undefined) {
        atom = Atom.make<AsyncResult.AsyncResult<ProjectReadFileResult, never>>(
          AsyncResult.initial(),
        );
        fileQueriesByKey.set(key, atom);
      }
      return atom;
    },
    optimisticFile: (target: {
      environmentId: EnvironmentId;
      cwd: string;
      relativePath: string;
    }) => {
      const key = JSON.stringify([target.environmentId, target.cwd, target.relativePath]);
      let atom = optimisticByKey.get(key);
      if (atom === undefined) {
        atom = Atom.make<{ data: ProjectReadFileResult; saved: boolean } | null>(null);
        optimisticByKey.set(key, atom);
      }
      return atom;
    },
  };
});

vi.mock("~/state/projects", async () => {
  const { resolveConfig, readFile, optimisticFile } = await projectConfig;
  return {
    projectEnvironment: {
      resolveConfig,
      readFile,
      optimisticFile,
    },
  };
});

import {
  confirmProjectFileQueryData,
  getProjectConfigQueryAtom,
  setProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  peekResolvedProjectConfig,
  peekT3ProjectFile,
  readResolvedProjectConfig,
  readT3ProjectFile,
} from "./t3ProjectFileDefaults";

const environmentId = EnvironmentId.make("environment-1");
const projectId = ProjectId.make("project-1");

function resolvedConfig(input: {
  readonly status: "missing" | "valid" | "invalid";
  readonly fileName?: ProjectFileName | null;
  readonly file?: T3ProjectFile | null;
  readonly errorMessage?: string;
}): ProjectResolveConfigResult {
  const file = input.status === "valid" ? (input.file ?? null) : null;
  const fileName = input.fileName ?? null;
  const resolved = resolveProjectSettings(
    DEFAULT_SERVER_SETTINGS,
    null,
    null,
    file,
    input.status === "valid" ? fileName : null,
  );
  const filePath = fileName ? `/repo/${fileName}` : null;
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

describe("peekT3ProjectFile & peekResolvedProjectConfig", () => {
  it.each([
    [
      "after a valid n1.json read",
      AsyncResult.success(
        resolvedConfig({
          status: "valid",
          fileName: "n1.json",
          file: { defaultThreadEnvMode: "worktree" },
        }),
      ),
      { defaultThreadEnvMode: "worktree" },
      "n1.json",
    ],
    [
      "after a valid t3.json read",
      AsyncResult.success(
        resolvedConfig({
          status: "valid",
          fileName: "t3.json",
          file: { defaultThreadEnvMode: "local" },
        }),
      ),
      { defaultThreadEnvMode: "local" },
      "t3.json",
    ],
    [
      "for an invalid n1.json without falling back to t3.json",
      AsyncResult.success(
        resolvedConfig({
          status: "invalid",
          fileName: "n1.json",
          errorMessage: "Failed to decode project config at /repo/n1.json: Unexpected token",
        }),
      ),
      null,
      "n1.json",
    ],
    [
      "while a refresh is in flight",
      AsyncResult.waiting(
        AsyncResult.success(
          resolvedConfig({
            status: "valid",
            fileName: "n1.json",
            file: { defaultThreadEnvMode: "local" },
          }),
        ),
      ),
      undefined,
      undefined,
    ],
  ])("returns the cached state %s", async (_, result, expectedFile, expectedFileName) => {
    appAtomRegistry.set((await projectConfig).query, result);
    expect(peekT3ProjectFile(environmentId, "/repo")).toEqual(expectedFile);
    expect(peekResolvedProjectConfig(environmentId, "/repo")?.fileName).toBe(expectedFileName);
  });
});

describe("readT3ProjectFile & readResolvedProjectConfig", () => {
  const cached = resolvedConfig({
    status: "valid",
    fileName: "n1.json",
    file: { defaultThreadEnvMode: "worktree" },
  });

  it.each([
    [
      "takes a refresh that finds no file",
      AsyncResult.success(resolvedConfig({ status: "missing" })),
      null,
    ],
    [
      "reflects updated n1.json config on reload",
      AsyncResult.success(
        resolvedConfig({
          status: "valid",
          fileName: "n1.json",
          file: { defaultThreadEnvMode: "local" },
        }),
      ),
      { defaultThreadEnvMode: "local" },
    ],
    [
      "keeps the last file when a refresh fails",
      AsyncResult.failure<ProjectResolveConfigResult, never>(Cause.die("read failed"), {
        previousSuccess: Option.some(AsyncResult.success(cached)),
      }),
      { defaultThreadEnvMode: "worktree" },
    ],
  ])("%s", async (_, settled, expected) => {
    const { query } = await projectConfig;
    appAtomRegistry.set(query, AsyncResult.waiting(AsyncResult.success(cached)));
    const read = readT3ProjectFile(environmentId, "/repo");
    appAtomRegistry.set(query, settled);
    await expect(read).resolves.toEqual(expected);
  });

  it("preserves explicit invalid n1.json error metadata from the server", async () => {
    const { query } = await projectConfig;
    const invalid = resolvedConfig({
      status: "invalid",
      fileName: "n1.json",
      errorMessage: "Failed to decode project config at /repo/n1.json: bad JSON",
    });
    appAtomRegistry.set(query, AsyncResult.success(invalid));
    const result = await readResolvedProjectConfig(environmentId, "/repo");
    expect(result?.status).toBe("invalid");
    expect(result?.fileName).toBe("n1.json");
    expect(result?.error?.filePath).toBe("/repo/n1.json");
    expect(result?.error?.message).toContain("bad JSON");
  });
});

describe("confirmProjectFileQueryData project config invalidation", () => {
  it("refreshes both projectId-keyed and unkeyed config atoms when n1.json or t3.json is saved", () => {
    const keyedAtom = getProjectConfigQueryAtom(environmentId, "/repo-save", projectId);
    const unkeyedAtom = getProjectConfigQueryAtom(environmentId, "/repo-save");
    expect(keyedAtom).not.toBe(unkeyedAtom);

    const refreshSpy = vi.spyOn(appAtomRegistry, "refresh");
    try {
      const contents = JSON.stringify({ defaultThreadEnvMode: "worktree" });
      setProjectFileQueryData(environmentId, "/repo-save", "n1.json", contents);
      expect(confirmProjectFileQueryData(environmentId, "/repo-save", "n1.json", contents)).toBe(
        true,
      );
      expect(refreshSpy).toHaveBeenCalledWith(keyedAtom);
      expect(refreshSpy).toHaveBeenCalledWith(unkeyedAtom);

      refreshSpy.mockClear();
      const t3Contents = JSON.stringify({ defaultThreadEnvMode: "local" });
      setProjectFileQueryData(environmentId, "/repo-save", "t3.json", t3Contents);
      expect(confirmProjectFileQueryData(environmentId, "/repo-save", "t3.json", t3Contents)).toBe(
        true,
      );
      expect(refreshSpy).toHaveBeenCalledWith(keyedAtom);
      expect(refreshSpy).toHaveBeenCalledWith(unkeyedAtom);
    } finally {
      refreshSpy.mockRestore();
    }
  });
});
