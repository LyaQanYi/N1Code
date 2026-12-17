import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ServerSettingsError } from "@n1code/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ModelManifest from "./ModelManifest.ts";

const REMOTE_UPDATED_AT = "2099-01-01T00:00:00Z";

const REMOTE_MANIFEST: ModelManifest.ModelManifestData = {
  version: 1,
  updatedAt: REMOTE_UPDATED_AT,
  currentModels: {
    codex: ["remote-model"],
    claudeAgent: ["remote-agent-model"],
  },
};

const REMOTE_CLAUDE_MANIFEST: ModelManifest.ModelManifestData = {
  version: 1,
  updatedAt: REMOTE_UPDATED_AT,
  currentModels: {},
  providers: {
    claudeAgent: {
      profiles: {
        synthetic: {
          adapter: { claudeCode: { effortMap: { extreme: "high" } } },
        },
      },
      models: [
        {
          slug: "remote-only-model",
          name: "Remote Only Model",
          status: "current",
          profile: "synthetic",
        },
      ],
    },
  },
};

const remoteClaudeManifestWithCompatibility = (
  compatibility: unknown,
): ModelManifest.ModelManifestData => ({
  ...REMOTE_CLAUDE_MANIFEST,
  providers: {
    claudeAgent: {
      profiles: REMOTE_CLAUDE_MANIFEST.providers!.claudeAgent!.profiles,
      models: REMOTE_CLAUDE_MANIFEST.providers!.claudeAgent!.models.map((model) => ({
        ...model,
        adapter: { claudeCode: compatibility },
      })),
    },
  },
});

const INVALID_REMOTE_MANIFESTS: ReadonlyArray<ModelManifest.ModelManifestData> = [
  {
    ...REMOTE_CLAUDE_MANIFEST,
    providers: {
      claudeAgent: {
        profiles: {
          synthetic: {
            adapter: { claudeCode: { effortMap: { extreme: 123 } } },
          },
        },
        models: REMOTE_CLAUDE_MANIFEST.providers!.claudeAgent!.models,
      },
    },
  },
  {
    ...REMOTE_CLAUDE_MANIFEST,
    providers: {
      claudeAgent: {
        profiles: {},
        models: REMOTE_CLAUDE_MANIFEST.providers!.claudeAgent!.models,
      },
    },
  },
  {
    ...REMOTE_CLAUDE_MANIFEST,
    providers: {
      claudeAgent: {
        profiles: REMOTE_CLAUDE_MANIFEST.providers!.claudeAgent!.profiles,
        models: [
          ...REMOTE_CLAUDE_MANIFEST.providers!.claudeAgent!.models,
          {
            slug: "remote-only-model",
            name: "Duplicate Remote Model",
            status: "current",
            profile: "synthetic",
          },
        ],
      },
    },
  },
  {
    ...REMOTE_CLAUDE_MANIFEST,
    providers: {
      claudeAgent: {
        defaults: { chat: "absent-model" },
        profiles: REMOTE_CLAUDE_MANIFEST.providers!.claudeAgent!.profiles,
        models: REMOTE_CLAUDE_MANIFEST.providers!.claudeAgent!.models,
      },
    },
  },
  remoteClaudeManifestWithCompatibility({ minVersion: "2.x" }),
  remoteClaudeManifestWithCompatibility({ maxVersionExclusive: "2.x" }),
  remoteClaudeManifestWithCompatibility({
    minVersion: "2.2",
    maxVersionExclusive: "2.1",
  }),
];

const layerHttpClient = (handler: () => Response) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, handler()))),
  );

const layerService = (input: {
  readonly prefix: string;
  readonly response: () => Response;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
}) =>
  ServerConfig.layerTest(process.cwd(), { prefix: input.prefix }).pipe(
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(ServerSettings.layerTest(input.settings ?? {})),
    Layer.provideMerge(layerHttpClient(input.response)),
  );

describe("ModelManifest service", () => {
  it.effect("prefers a fetched manifest over the bundle and caches it to disk", () =>
    Effect.gen(function* () {
      const service = yield* ModelManifest.make;
      const refreshed = yield* service.refresh;
      assert.deepStrictEqual(refreshed, REMOTE_MANIFEST);

      const rebooted = yield* ModelManifest.make;
      assert.deepStrictEqual(yield* rebooted.current, REMOTE_MANIFEST);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerService({
          prefix: "model-manifest-fetch-test",
          response: () => Response.json(REMOTE_MANIFEST),
        }),
      ),
    ),
  );

  it.effect(
    "ignores older remote edits without replacing the current manifest or disk cache",
    () => {
      let remote = { ...REMOTE_MANIFEST, updatedAt: "2000-01-01T00:00:00Z" };
      return Effect.gen(function* () {
        const service = yield* ModelManifest.make;
        assert.deepStrictEqual(yield* service.refresh, ModelManifest.BUNDLED_MODEL_MANIFEST);
        assert.deepStrictEqual(yield* service.current, ModelManifest.BUNDLED_MODEL_MANIFEST);

        remote = { ...REMOTE_MANIFEST, updatedAt: REMOTE_UPDATED_AT };
        assert.deepStrictEqual(yield* service.forceRefresh, REMOTE_MANIFEST);
        remote = { ...REMOTE_MANIFEST, updatedAt: ModelManifest.BUNDLED_MODEL_MANIFEST.updatedAt! };
        assert.deepStrictEqual(yield* service.forceRefresh, REMOTE_MANIFEST);
        const rebooted = yield* ModelManifest.make;
        assert.deepStrictEqual(yield* rebooted.current, REMOTE_MANIFEST);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "model-manifest-stale-fetch-test",
            response: () => Response.json(remote),
          }),
        ),
      );
    },
  );

  it.effect("preserves the last-good remote cache when later payloads are invalid", () => {
    let responseIndex = 0;
    const responses = [REMOTE_CLAUDE_MANIFEST, ...INVALID_REMOTE_MANIFESTS];

    return Effect.gen(function* () {
      const service = yield* ModelManifest.make;
      assert.deepStrictEqual(yield* service.refresh, REMOTE_CLAUDE_MANIFEST);

      for (const _invalid of INVALID_REMOTE_MANIFESTS) {
        yield* TestClock.adjust("1 hour");
        responseIndex += 1;
        assert.deepStrictEqual(yield* service.refresh, REMOTE_CLAUDE_MANIFEST);
      }

      const rebooted = yield* ModelManifest.make;
      assert.deepStrictEqual(yield* rebooted.current, REMOTE_CLAUDE_MANIFEST);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerService({
          prefix: "model-manifest-last-good-test",
          response: () => Response.json(responses[responseIndex]),
        }),
      ),
    );
  });

  it.effect("drops a disk cache of a manifest older than the bundled one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const cachePath = path.join(config.stateDir, "model-manifest.json");
      const { updatedAt: _undated, ...undatedManifest } = REMOTE_MANIFEST;
      for (const stale of [
        undatedManifest,
        { ...REMOTE_MANIFEST, updatedAt: "2000-01-01T00:00:00Z" },
        // The last bundle before Antigravity below 1.5 became broken.
        { ...REMOTE_MANIFEST, updatedAt: "2026-11-14T15:58:47Z" },
      ]) {
        yield* fs.writeFileString(
          cachePath,
          yield* ModelManifest.encodeManifestCache({ fetchedAtMs: 0, manifest: stale }),
        );
        const service = yield* ModelManifest.make;
        assert.deepStrictEqual(yield* service.current, ModelManifest.BUNDLED_MODEL_MANIFEST);
      }

      yield* fs.writeFileString(
        cachePath,
        yield* ModelManifest.encodeManifestCache({ fetchedAtMs: 0, manifest: REMOTE_MANIFEST }),
      );
      const later = yield* ModelManifest.make;
      assert.deepStrictEqual(yield* later.current, REMOTE_MANIFEST);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerService({
          prefix: "model-manifest-newer-bundle-test",
          response: () => Response.json(REMOTE_MANIFEST),
        }),
      ),
    ),
  );

  it.effect("does not fetch when provider update checks are disabled", () =>
    Effect.gen(function* () {
      let fetchCount = 0;
      const service = yield* ModelManifest.make.pipe(
        Effect.provide(
          layerHttpClient(() => {
            fetchCount += 1;
            return Response.json(REMOTE_MANIFEST);
          }),
        ),
      );
      assert.deepStrictEqual(yield* service.current, ModelManifest.BUNDLED_MODEL_MANIFEST);
      assert.deepStrictEqual(yield* service.refresh, ModelManifest.BUNDLED_MODEL_MANIFEST);
      assert.deepStrictEqual(yield* service.forceRefresh, ModelManifest.BUNDLED_MODEL_MANIFEST);
      assert.deepStrictEqual(yield* service.refreshOnDemand, ModelManifest.BUNDLED_MODEL_MANIFEST);
      assert.strictEqual(fetchCount, 0);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerService({
          prefix: "model-manifest-optout-test",
          response: () => Response.json(REMOTE_MANIFEST),
          settings: { enableProviderUpdateChecks: false },
        }),
      ),
    ),
  );

  it.effect(
    "fails closed with zero HTTP requests and logs a warning when reading server settings fails",
    () =>
      Effect.gen(function* () {
        let fetchCount = 0;
        const warnings: Array<unknown> = [];
        const warningLogger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(message);
        });
        for (const getSettings of [
          Effect.fail(
            new ServerSettingsError({
              settingsPath: "<test>",
              operation: "normalize",
              cause: new Error("corrupt settings.json"),
            }),
          ),
          Effect.die(new Error("unexpected settings defect")),
        ]) {
          const failingSettings = Layer.succeed(
            ServerSettings.ServerSettingsService,
            ServerSettings.ServerSettingsService.of({
              start: Effect.void,
              ready: Effect.void,
              getSettings,
              updateSettings: () => Effect.die("unused"),
              streamChanges: undefined as never,
              subscribeChanges: Effect.die("unused"),
              setManagedPolicySummary: () => Effect.void,
            } as unknown as ServerSettings.ServerSettingsService["Service"]),
          );
          const service = yield* ModelManifest.make.pipe(
            Effect.provide(
              Layer.mergeAll(
                failingSettings,
                layerHttpClient(() => {
                  fetchCount += 1;
                  return Response.json(REMOTE_MANIFEST);
                }),
              ),
            ),
          );
          assert.deepStrictEqual(
            yield* service.refresh.pipe(
              Effect.provide(Logger.layer([warningLogger], { mergeWithExisting: false })),
            ),
            ModelManifest.BUNDLED_MODEL_MANIFEST,
          );
          assert.deepStrictEqual(
            yield* service.forceRefresh.pipe(
              Effect.provide(Logger.layer([warningLogger], { mergeWithExisting: false })),
            ),
            ModelManifest.BUNDLED_MODEL_MANIFEST,
          );
          assert.deepStrictEqual(
            yield* service.refreshOnDemand.pipe(
              Effect.provide(Logger.layer([warningLogger], { mergeWithExisting: false })),
            ),
            ModelManifest.BUNDLED_MODEL_MANIFEST,
          );
        }
        assert.strictEqual(fetchCount, 0);
        assert.strictEqual(warnings.length, 6);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "model-manifest-settings-error-test",
            response: () => Response.json(REMOTE_MANIFEST),
          }),
        ),
      ),
  );

  it.effect("serves bundled manifest offline and backs off without repeated HTTP requests", () =>
    Effect.gen(function* () {
      let fetchCount = 0;
      const offlineHttpClient = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() =>
          Effect.suspend(() => {
            fetchCount += 1;
            return Effect.fail(new Error("ECONNREFUSED") as never);
          }),
        ),
      );
      const service = yield* ModelManifest.make.pipe(Effect.provide(offlineHttpClient));
      assert.deepStrictEqual(yield* service.current, ModelManifest.BUNDLED_MODEL_MANIFEST);
      assert.strictEqual(fetchCount, 0);

      // Initial online attempt fails offline and falls back cleanly to bundled manifest.
      assert.deepStrictEqual(yield* service.refresh, ModelManifest.BUNDLED_MODEL_MANIFEST);
      assert.strictEqual(fetchCount, 1);

      // Subsequent refreshes within the 5-minute retry window issue 0 additional requests.
      yield* TestClock.adjust("1 minute");
      assert.deepStrictEqual(yield* service.refresh, ModelManifest.BUNDLED_MODEL_MANIFEST);
      assert.deepStrictEqual(yield* service.refreshOnDemand, ModelManifest.BUNDLED_MODEL_MANIFEST);
      assert.strictEqual(fetchCount, 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerService({
          prefix: "model-manifest-offline-test",
          response: () => Response.json(REMOTE_MANIFEST),
        }),
      ),
    ),
  );
});
