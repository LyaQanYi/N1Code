import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProjectId } from "@n1code/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as T3ProjectFileLoader from "./T3ProjectFileLoader.ts";

const layerTest = T3ProjectFileLoader.layer.pipe(Layer.provideMerge(NodeServices.layer));
const projectId = ProjectId.make("project-config-fixture");

it.layer(layerTest)("T3ProjectFileLoader", (it) => {
  describe("authoritative n1.json / t3.json resolution", () => {
    it.effect("1. loads n1.json only with source 'n1.json'", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const loader = yield* T3ProjectFileLoader.T3ProjectFileLoader;
        const repo = yield* fs.makeTempDirectoryScoped({ prefix: "n1-config-only-" });

        yield* fs.writeFileString(
          path.join(repo, "n1.json"),
          JSON.stringify({
            defaultThreadEnvMode: "worktree",
            worktreeSubmodules: "top-level",
            scripts: [{ name: "Test", command: "vp test" }],
          }),
        );

        const strict = yield* loader.loadStrict(repo);
        expect(Option.isSome(strict)).toBe(true);
        if (Option.isSome(strict)) {
          expect(strict.value.fileName).toBe("n1.json");
          expect(strict.value.filePath).toBe(path.join(repo, "n1.json"));
          expect(strict.value.file.defaultThreadEnvMode).toBe("worktree");
        }

        const resolved = yield* loader.resolveConfig({
          cwd: repo,
          projectId,
          settings: DEFAULT_SERVER_SETTINGS,
        });
        expect(resolved.status).toBe("valid");
        expect(resolved.fileName).toBe("n1.json");
        expect(resolved.filePath).toBe(path.join(repo, "n1.json"));
        expect(resolved.effectiveSettings.defaultThreadEnvMode).toBe("worktree");
        expect(resolved.sources.defaultThreadEnvMode).toBe("n1.json");
        expect(resolved.effectiveSettings.worktreeSubmodules).toBe("top-level");
        expect(resolved.sources.worktreeSubmodules).toBe("n1.json");
        expect(resolved.scripts).toEqual([{ name: "Test", command: "vp test" }]);
        expect(resolved.error).toBeNull();
      }),
    );

    it.effect("2. falls back to t3.json only when n1.json is absent with source 't3.json'", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const loader = yield* T3ProjectFileLoader.T3ProjectFileLoader;
        const repo = yield* fs.makeTempDirectoryScoped({ prefix: "t3-config-only-" });

        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            defaultThreadEnvMode: "worktree",
            scripts: [{ name: "Build", command: "vp build" }],
          }),
        );

        const resolved = yield* loader.resolveConfig({
          cwd: repo,
          projectId,
          settings: DEFAULT_SERVER_SETTINGS,
        });
        expect(resolved.status).toBe("valid");
        expect(resolved.fileName).toBe("t3.json");
        expect(resolved.filePath).toBe(path.join(repo, "t3.json"));
        expect(resolved.effectiveSettings.defaultThreadEnvMode).toBe("worktree");
        expect(resolved.sources.defaultThreadEnvMode).toBe("t3.json");
        expect(resolved.scripts).toEqual([{ name: "Build", command: "vp build" }]);
        expect(resolved.error).toBeNull();
      }),
    );

    it.effect("3. prefers n1.json over t3.json when both exist with conflicting values", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const loader = yield* T3ProjectFileLoader.T3ProjectFileLoader;
        const repo = yield* fs.makeTempDirectoryScoped({ prefix: "n1-over-t3-" });

        yield* fs.writeFileString(
          path.join(repo, "n1.json"),
          JSON.stringify({
            defaultThreadEnvMode: "worktree",
            scripts: [{ name: "N1 Script", command: "echo n1" }],
          }),
        );
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            defaultThreadEnvMode: "local",
            scripts: [{ name: "T3 Script", command: "echo t3" }],
          }),
        );

        const resolved = yield* loader.resolveConfig({
          cwd: repo,
          projectId,
          settings: DEFAULT_SERVER_SETTINGS,
        });
        expect(resolved.status).toBe("valid");
        expect(resolved.fileName).toBe("n1.json");
        expect(resolved.effectiveSettings.defaultThreadEnvMode).toBe("worktree");
        expect(resolved.sources.defaultThreadEnvMode).toBe("n1.json");
        expect(resolved.scripts).toEqual([{ name: "N1 Script", command: "echo n1" }]);
        expect(resolved.error).toBeNull();
      }),
    );

    it.effect(
      "4. fails explicitly on corrupted n1.json (syntax or schema) without falling back to t3.json",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const loader = yield* T3ProjectFileLoader.T3ProjectFileLoader;

          for (const [label, brokenContents] of [
            ["invalid JSON syntax", "{ broken json"],
            ["invalid schema field", JSON.stringify({ defaultThreadEnvMode: "not-a-mode" })],
          ] as const) {
            const repo = yield* fs.makeTempDirectoryScoped({ prefix: "n1-corrupted-" });
            const n1Path = path.join(repo, "n1.json");
            yield* fs.writeFileString(n1Path, brokenContents);
            yield* fs.writeFileString(
              path.join(repo, "t3.json"),
              JSON.stringify({
                defaultThreadEnvMode: "worktree",
                scripts: [{ name: "Legacy", command: "echo legacy" }],
              }),
            );

            const loadError = yield* loader.loadStrict(repo).pipe(Effect.flip);
            expect(loadError._tag, label).toBe("T3ProjectFileLoadError");
            expect(loadError.operation, label).toBe("decode");
            expect(loadError.fileName, label).toBe("n1.json");
            expect(loadError.filePath, label).toBe(n1Path);
            expect(loadError.message, label).toContain(n1Path);
            expect(loadError.reason?.length ?? 0, label).toBeGreaterThan(0);

            // Non-throwing load also refuses to fall back to t3.json.
            expect(Option.isNone(yield* loader.load(repo)), label).toBe(true);

            // resolveConfig explicitly surfaces invalid status + path + error and never falls back to t3.json.
            const resolved = yield* loader.resolveConfig({
              cwd: repo,
              projectId,
              settings: DEFAULT_SERVER_SETTINGS,
            });
            expect(resolved.status, label).toBe("invalid");
            expect(resolved.fileName, label).toBe("n1.json");
            expect(resolved.filePath, label).toBe(n1Path);
            expect(resolved.file, label).toBeNull();
            expect(resolved.scripts, label).toEqual([]);
            expect(resolved.effectiveSettings.defaultThreadEnvMode, label).toBe("local");
            expect(resolved.sources.defaultThreadEnvMode, label).toBe("environment");
            expect(resolved.error, label).toMatchObject({
              operation: "decode",
              fileName: "n1.json",
              filePath: n1Path,
            });
            expect(resolved.error?.message, label).toContain(n1Path);
          }
        }),
    );

    it.effect("5. lets explicit project/environment overrides take precedence over n1.json", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const loader = yield* T3ProjectFileLoader.T3ProjectFileLoader;
        const repo = yield* fs.makeTempDirectoryScoped({ prefix: "n1-override-" });

        yield* fs.writeFileString(
          path.join(repo, "n1.json"),
          JSON.stringify({ defaultThreadEnvMode: "worktree" }),
        );

        const projectOverride = yield* loader.resolveConfig({
          cwd: repo,
          projectId,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            projectSettingsOverrides: {
              [projectId]: { defaultThreadEnvMode: "local" },
            },
          },
        });
        expect(projectOverride.status).toBe("valid");
        expect(projectOverride.fileName).toBe("n1.json");
        expect(projectOverride.effectiveSettings.defaultThreadEnvMode).toBe("local");
        expect(projectOverride.sources.defaultThreadEnvMode).toBe("project");

        const envOverride = yield* loader.resolveConfig({
          cwd: repo,
          projectId,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            defaultThreadEnvMode: "local",
          },
        });
        expect(envOverride.effectiveSettings.defaultThreadEnvMode).toBe("local");
        expect(envOverride.sources.defaultThreadEnvMode).toBe("environment");
      }),
    );

    it.effect("6. reflects updated n1.json contents immediately on reload", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const loader = yield* T3ProjectFileLoader.T3ProjectFileLoader;
        const repo = yield* fs.makeTempDirectoryScoped({ prefix: "n1-reload-" });
        const n1Path = path.join(repo, "n1.json");

        yield* fs.writeFileString(n1Path, JSON.stringify({ defaultThreadEnvMode: "local" }));
        const first = yield* loader.resolveConfig({
          cwd: repo,
          projectId,
          settings: DEFAULT_SERVER_SETTINGS,
        });
        expect(first.effectiveSettings.defaultThreadEnvMode).toBe("local");
        expect(first.sources.defaultThreadEnvMode).toBe("n1.json");

        yield* fs.writeFileString(
          n1Path,
          JSON.stringify({
            defaultThreadEnvMode: "worktree",
            scripts: [{ name: "Lint", command: "vp lint" }],
          }),
        );
        const reloaded = yield* loader.resolveConfig({
          cwd: repo,
          projectId,
          settings: DEFAULT_SERVER_SETTINGS,
        });
        expect(reloaded.status).toBe("valid");
        expect(reloaded.effectiveSettings.defaultThreadEnvMode).toBe("worktree");
        expect(reloaded.sources.defaultThreadEnvMode).toBe("n1.json");
        expect(reloaded.scripts).toEqual([{ name: "Lint", command: "vp lint" }]);
      }),
    );
  });
});
