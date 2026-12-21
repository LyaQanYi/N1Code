import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@n1code/contracts";
import { makeManagedServerProvider } from "@n1code/provider-core/server/managedProvider";
import * as ProviderHost from "@n1code/provider-core/server/ProviderHost";
import { withInstanceIdentity } from "@n1code/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@n1code/provider-core/server/maintenanceResolver";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveCodebuddyLaunchArgs, type CodebuddySettings } from "../settings.ts";
import {
  buildCodebuddyAcpArgs,
  codebuddyModeValue,
  makeCodebuddyAcpRuntime,
  stripCodebuddyStdoutNoise,
} from "./acpSupport.ts";
import { codebuddyContinuationIdentity } from "./driver.ts";
import {
  checkCodebuddyProviderStatus,
  makePendingCodebuddyProvider,
  parseCodebuddyAcpCommandsAndSkills,
  parseCodebuddyAcpModels,
  resolveCodebuddyAuth,
} from "./status.ts";

const encoder = new TextEncoder();
const decodeJson = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const BASE_SETTINGS: CodebuddySettings = {
  enabled: true,
  binaryPath: "/fake/codebuddy",
  launchArgs: "",
  customModels: [],
};

const emptyHttpClient = HttpClient.make((request) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}", { status: 404 }))),
);

function processHandle(input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}) {
  const bytes = (value: string | undefined) =>
    value === undefined || value.length === 0
      ? Stream.empty
      : Stream.succeed(encoder.encode(value));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_021),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
    exitStatus: Effect.succeed({
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(input.exitCode ?? 0),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: bytes(input.stdout),
    stderr: bytes(input.stderr),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeFakeCodebuddyAcpHandle(onMethod: (method: string) => void) {
  return Effect.gen(function* () {
    const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    let buffer = "";
    const push = (record: unknown) =>
      Queue.offer(stdout, encoder.encode(`${encodeJson(record)}\n`));

    const stdin = Sink.forEach((chunk: Uint8Array) =>
      Effect.gen(function* () {
        buffer += new TextDecoder().decode(chunk);
        while (true) {
          const nl = buffer.indexOf("\n");
          if (nl === -1) return;
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          const msg = decodeJson(line);
          const id = msg["id"];
          const method = String(msg["method"] ?? "");
          onMethod(method);
          if (method === "initialize") {
            yield* push({
              jsonrpc: "2.0",
              id,
              result: {
                protocolVersion: 1,
                agentCapabilities: {},
                agentInfo: { name: "codebuddy", version: "2.181.0" },
              },
            });
          } else if (method === "session/new") {
            yield* push({
              jsonrpc: "2.0",
              id,
              result: {
                sessionId: "cb-probe-1",
                models: {
                  currentModelId: "auto",
                  availableModels: [
                    { modelId: "auto", name: "Auto" },
                    { modelId: "glm-5.1", name: "GLM-5.1" },
                  ],
                },
              },
            });
            yield* push({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "cb-probe-1",
                update: {
                  sessionUpdate: "available_commands_update",
                  availableCommands: [{ name: "review", description: "Review changes" }],
                },
              },
            });
          } else if (method === "_codebuddy.ai/getUserInfo") {
            yield* push({
              jsonrpc: "2.0",
              id,
              result: {
                userInfo: {
                  userId: "uid-1",
                  userNickname: "BuddyUser",
                  authType: "personal",
                },
              },
            });
          }
        }
      }),
    );

    return ChildProcessSpawner.makeHandle({
      ...processHandle({}),
      exitCode: Effect.never,
      exitStatus: Effect.never,
      isRunning: Effect.succeed(true),
      stdin,
      stdout: Stream.fromQueue(stdout),
    });
  });
}

describe("provider-codebuddy settings, ACP support, and status parsing", () => {
  it("validates launch args and blocks reserved ACP/serve flags", () => {
    expect(resolveCodebuddyLaunchArgs("")).toEqual({ ok: true, args: [] });
    expect(resolveCodebuddyLaunchArgs("--verbose --max-turns 8")).toEqual({
      ok: true,
      args: ["--verbose", "--max-turns", "8"],
    });
    expect(resolveCodebuddyLaunchArgs("--acp").ok).toBe(false);
    expect(resolveCodebuddyLaunchArgs("--serve").ok).toBe(false);
    expect(resolveCodebuddyLaunchArgs("-- positional").ok).toBe(false);
  });

  it("maps runtimeMode and plan interactionMode to CodeBuddy mode values", () => {
    expect(codebuddyModeValue({ runtimeMode: "approval-required" })).toBe("default");
    expect(codebuddyModeValue({ runtimeMode: "auto-accept-edits" })).toBe("acceptEdits");
    expect(codebuddyModeValue({ runtimeMode: "auto" })).toBe("auto");
    expect(codebuddyModeValue({ runtimeMode: "full-access" })).toBe("bypassPermissions");
    expect(codebuddyModeValue({ runtimeMode: "full-access", interactionMode: "plan" })).toBe(
      "plan",
    );
  });

  it("builds distinct ACP args for standalone CodeBuddy vs WorkBuddy lite-wb bundle", () => {
    expect(buildCodebuddyAcpArgs({ isWorkbuddyLiteBundle: false }, ["--verbose"])).toEqual([
      "--acp",
      "--acp-transport",
      "stdio",
      "--verbose",
    ]);
    expect(buildCodebuddyAcpArgs({ isWorkbuddyLiteBundle: true }, [])).toEqual([
      "--serve",
      "--acp",
      "--acp-transport",
      "stdio",
      "--port",
      "0",
      "--auth",
      "none",
    ]);
  });

  it.effect("strips non-JSON banner lines while preserving JSON-RPC stdout frames", () =>
    Effect.gen(function* () {
      const raw = Stream.make(
        encoder.encode(
          '\n  CodeBuddy Code HTTP Server\n\n  Endpoint  http://127.0.0.1:65325\n\n{"jsonrpc":"2.0","id":1,"result":{}}\n',
        ),
      );
      const chunks = yield* stripCodebuddyStdoutNoise(raw).pipe(
        Stream.decodeText(),
        Stream.runCollect,
      );
      expect([...chunks].join("")).toBe('{"jsonrpc":"2.0","id":1,"result":{}}\n');
    }),
  );

  it("parses CodeBuddy ACP models, per-model effort options, commands, and skills", () => {
    const models = parseCodebuddyAcpModels({
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "auto",
          options: [
            { value: "auto", name: "Auto" },
            { value: "glm-5.1", name: "GLM-5.1" },
          ],
        },
        {
          id: "thought_level",
          name: "Deep Thinking",
          category: "thought_level",
          type: "select",
          currentValue: "enabled",
          options: [
            { value: "disabled", name: "Off" },
            { value: "high", name: "High" },
            { value: "enabled", name: "On (default)" },
          ],
        },
      ],
      models: {
        currentModelId: "auto",
        availableModels: [
          {
            modelId: "glm-5.1",
            name: "GLM-5.1",
            _meta: {
              effortOptions: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            },
          } as never,
        ],
      },
    });
    expect(models.map((m) => m.slug)).toEqual(["auto", "glm-5.1"]);
    expect(models[0]?.isDefault).toBe(true);
    expect(models[1]?.capabilities?.optionDescriptors?.[0]?.id).toBe("reasoningEffort");

    const { slashCommands, skills } = parseCodebuddyAcpCommandsAndSkills([
      { name: "review", description: "Review changes" },
      { name: "theme", description: "TUI only" },
      { name: "skill-demo", description: "[Skill] Demo skill" },
    ]);
    expect(slashCommands.map((c) => c.name)).toEqual(["compact", "review"]);
    expect(skills).toHaveLength(1);
    expect(skills[0]?.name).toBe("skill-demo");
  });

  it("resolves auth state and isolates continuation identity by config directory", () => {
    expect(resolveCodebuddyAuth({ CODEBUDDY_API_KEY: "sk-test" }, 0)).toEqual({
      status: "authenticated",
      type: "apiKey",
      label: "CodeBuddy API key",
    });
    expect(resolveCodebuddyAuth({}, 5)).toEqual({
      status: "authenticated",
      type: "oauth",
      label: "CodeBuddy account",
    });
    expect(codebuddyContinuationIdentity({ configDir: "/tmp/.workbuddy" })).toEqual({
      driverKind: "codebuddy",
      continuationKey: "codebuddy:config:/tmp/.workbuddy",
    });
  });

  it.effect(
    "performs zero ACP spawns or session/new calls on startup and periodic background refresh, and probes only on explicit refresh",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-cb-bg-status-" });
        let versionSpawns = 0;
        let acpSpawns = 0;
        let sessionNewCalls = 0;
        const startupChecked = yield* Deferred.make<void>();
        const intervalChecked = yield* Deferred.make<void>();
        let checkCount = 0;

        const spawner = ChildProcessSpawner.make((command) => {
          const args = ChildProcess.isStandardCommand(command) ? command.args : [];
          if (args.includes("--version")) {
            versionSpawns += 1;
            return Effect.succeed(processHandle({ stdout: "2.181.0\n" }));
          }
          if (args.includes("--acp")) {
            acpSpawns += 1;
            return makeFakeCodebuddyAcpHandle((method) => {
              if (method === "session/new") sessionNewCalls += 1;
            });
          }
          return Effect.die(`Unexpected CodeBuddy CLI invocation: ${args.join(" ")}`);
        });

        const stamp = withInstanceIdentity({
          instanceId: ProviderInstanceId.make("codebuddy_bg"),
          driverKind: "codebuddy" as never,
          displayName: "CodeBuddy",
          accentColor: undefined,
          continuationGroupKey: "codebuddy",
        });

        const hostLayer = Layer.succeed(
          ProviderHost.ProviderHost,
          ProviderHost.ProviderHost.of({
            paths: {
              cwd: tempDir,
              baseDir: tempDir,
              stateDir: tempDir,
              providerStatusCacheDir: tempDir,
              attachmentsDir: tempDir,
            },
            settings: {
              get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
              withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
              changes: Stream.empty,
              subscribe: Effect.succeed(Stream.empty),
            },
            shouldRunBackgroundWork: () => Effect.succeed(true),
            resolveAttachmentPath: () => null,
            credentials: (namespace, bindingId) =>
              Effect.succeed({
                binding: { owner: "t3", key: `${namespace}:${bindingId}` },
                get: Effect.succeedNone,
                set: () => Effect.void,
                remove: Effect.void,
              }),
            compatibility: () => Effect.undefined,
          }),
        );

        const managed = yield* makeManagedServerProvider({
          resolveMaintenance: () =>
            Effect.succeed(
              makeManualOnlyProviderMaintenanceCapabilities({
                provider: "codebuddy" as never,
                packageName: null,
                installPath: BASE_SETTINGS.binaryPath,
              }),
            ),
          getSettings: Effect.succeed(BASE_SETTINGS),
          streamSettings: Stream.empty,
          haveSettingsChanged: () => false,
          refreshInterval: "5 minutes",
          initialSnapshot: (settings) =>
            makePendingCodebuddyProvider(settings).pipe(Effect.map(stamp)),
          checkProvider: checkCodebuddyProviderStatus(
            BASE_SETTINGS,
            { PATH: "", HOME: tempDir },
            tempDir,
          ).pipe(
            Effect.map(stamp),
            Effect.tap(() =>
              Effect.suspend(() => {
                checkCount += 1;
                if (checkCount === 1) {
                  return Deferred.succeed(startupChecked, undefined).pipe(Effect.asVoid);
                }
                if (checkCount === 2) {
                  return Deferred.succeed(intervalChecked, undefined).pipe(Effect.asVoid);
                }
                return Effect.void;
              }),
            ),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, pathService),
            Effect.provideService(HttpClient.HttpClient, emptyHttpClient),
            Effect.provide(SecureRandom.layerWebCrypto),
          ),
        }).pipe(Effect.provide(hostLayer));

        const publishedSnapshots =
          yield* Queue.unbounded<Effect.Success<typeof managed.getSnapshot>>();
        yield* managed.streamChanges.pipe(
          Stream.runForEach((snap) => Queue.offer(publishedSnapshots, snap).pipe(Effect.asVoid)),
          Effect.forkScoped,
        );

        // 1. Startup check completes without spawning ACP or sending session/new.
        yield* Deferred.await(startupChecked);
        const startupSnapshot = yield* Queue.take(publishedSnapshots);
        expect(startupSnapshot.status).toBe("ready");
        expect(startupSnapshot.version).toBe("2.181.0");
        expect(acpSpawns).toBe(0);
        expect(sessionNewCalls).toBe(0);
        expect(versionSpawns).toBe(1);

        // 2. Periodic 5-minute background refresh also spawns 0 ACP runtimes / 0 session/new.
        yield* TestClock.adjust("5 minutes");
        yield* Deferred.await(intervalChecked);
        expect(acpSpawns).toBe(0);
        expect(sessionNewCalls).toBe(0);
        expect(versionSpawns).toBe(2);

        // 3. Explicit interactive refresh runs deep ACP discovery and caches models/commands.
        const refreshed = yield* managed.refresh;
        expect(acpSpawns).toBe(1);
        expect(sessionNewCalls).toBe(1);
        expect(refreshed.models.map((m) => m.slug)).toEqual(["auto", "glm-5.1"]);
        expect(refreshed.auth.status).toBe("authenticated");
        expect(refreshed.auth.label).toBe("BuddyUser");

        // 4. Subsequent lightweight check keeps cached models without spawning ACP again.
        const lightweight = (instanceId?: ProviderInstanceId) =>
          checkCodebuddyProviderStatus(
            BASE_SETTINGS,
            { PATH: "", HOME: tempDir },
            tempDir,
            undefined,
            undefined,
            { mode: "lightweight", ...(instanceId === undefined ? {} : { instanceId }) },
          ).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(HttpClient.HttpClient, emptyHttpClient),
            Effect.provide(SecureRandom.layerWebCrypto),
          );
        const afterRefreshLightweight = yield* lightweight();
        const otherInstance = yield* lightweight(ProviderInstanceId.make("codebuddy_other"));
        expect(otherInstance.models.map((m) => m.slug)).not.toEqual(["auto", "glm-5.1"]);
        expect(otherInstance.auth.status).toBe("unknown");
        expect(acpSpawns).toBe(1);
        expect(sessionNewCalls).toBe(1);
        expect(afterRefreshLightweight.models.map((m) => m.slug)).toEqual(["auto", "glm-5.1"]);
        expect(afterRefreshLightweight.auth.status).toBe("authenticated");

        // 5. Switching API key or auth token isolates discovery cache so prior credentials' models/account are not reused.
        const withDifferentApiKey = yield* checkCodebuddyProviderStatus(
          BASE_SETTINGS,
          { PATH: "", HOME: tempDir, CODEBUDDY_API_KEY: "cb-key-other" },
          tempDir,
          undefined,
          undefined,
          { mode: "lightweight" },
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(HttpClient.HttpClient, emptyHttpClient),
          Effect.provide(SecureRandom.layerWebCrypto),
        );
        expect(withDifferentApiKey.models.map((m) => m.slug)).not.toEqual(["auto", "glm-5.1"]);
        expect(withDifferentApiKey.auth.label).toBe("CodeBuddy API key");

        const withDifferentAuthToken = yield* checkCodebuddyProviderStatus(
          BASE_SETTINGS,
          { PATH: "", HOME: tempDir, CODEBUDDY_AUTH_TOKEN: "cb-token-other" },
          tempDir,
          undefined,
          undefined,
          { mode: "lightweight" },
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(HttpClient.HttpClient, emptyHttpClient),
          Effect.provide(SecureRandom.layerWebCrypto),
        );
        expect(withDifferentAuthToken.models.map((m) => m.slug)).not.toEqual(["auto", "glm-5.1"]);
        expect(withDifferentAuthToken.auth.label).toBe("CodeBuddy token");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails makeCodebuddyAcpRuntime with a structured error on invalid or unclosed-quote launchArgs instead of falling back to []",
    () =>
      Effect.gen(function* () {
        let spawns = 0;
        const spawner = ChildProcessSpawner.make(() => {
          spawns += 1;
          return Effect.succeed(processHandle({}));
        });

        for (const launchArgs of ["--acp", '--verbose "unclosed']) {
          const error = yield* Effect.flip(
            makeCodebuddyAcpRuntime({
              settings: { ...BASE_SETTINGS, launchArgs },
              environment: { PATH: "" },
              cwd: "/tmp",
              clientInfo: { name: "test", version: "0.0.0" },
            }),
          ).pipe(
            Effect.scoped,
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(SecureRandom.layerWebCrypto),
          );
          expect(error._tag).toBe("AcpSpawnError");
          expect((error.cause as { readonly _tag?: string })?._tag).toBe(
            "ProviderAdapterProtocolError",
          );
        }
        expect(spawns).toBe(0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
