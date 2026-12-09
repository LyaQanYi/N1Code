import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  ProviderSetupError,
  type ProviderAuthState,
} from "@n1code/contracts";
import * as IdAllocator from "@n1code/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@n1code/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@n1code/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@n1code/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@n1code/provider-core/server/ProviderLatestVersions";
import * as HostProcess from "@n1code/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { MinimaxSettings } from "../settings.ts";
import {
  MINIMAX_AUTH_METHODS,
  MINIMAX_AUTH_METHOD_CN,
  MINIMAX_AUTH_METHOD_GLOBAL,
  classifyMinimaxLoginFailure,
  makeMinimaxAuth,
  parseMinimaxLoginInteraction,
  resolveMinimaxDefaultRegion,
} from "./auth.ts";
import { MinimaxDriver } from "./driver.ts";

const encoder = new TextEncoder();

const INSTANCE_ID = ProviderInstanceId.make("minimax-auth-test");

const BASE_SETTINGS: MinimaxSettings = {
  enabled: true,
  binaryPath: "/usr/local/bin/mcode",
  launchArgs: "",
  customModels: [],
};

const baseLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

interface SpawnRecord {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | undefined>> | undefined;
}

function stringifyWords(words: ReadonlyArray<unknown>): ReadonlyArray<string> {
  return words.map((word) => String(word));
}

function stringifyEnv(
  env: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, string | undefined>> | undefined {
  if (env === undefined) return undefined;
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    out[key] = value === undefined ? undefined : String(value);
  }
  return out;
}

function makeControlledProcess() {
  return Effect.gen(function* () {
    const stdoutQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const stderrQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const exitDeferred = yield* Deferred.make<number>();
    let killed = false;
    let exited = false;

    const finish = (code: number) =>
      Effect.gen(function* () {
        exited = true;
        yield* Queue.end(stdoutQueue);
        yield* Queue.end(stderrQueue);
        yield* Deferred.succeed(exitDeferred, code);
      });

    const handle = ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(900_003_001),
      exitCode: Deferred.await(exitDeferred).pipe(Effect.map(ChildProcessSpawner.ExitCode)),
      exitStatus: Deferred.await(exitDeferred).pipe(
        Effect.map((code) => ({
          _tag: "Exited" as const,
          code: ChildProcessSpawner.ExitCode(code),
        })),
      ),
      isRunning: Effect.sync(() => !exited),
      kill: () =>
        Effect.gen(function* () {
          killed = true;
          yield* finish(143);
        }),
      unref: Effect.succeed(Effect.void),
      stdin: Sink.drain,
      stdout: Stream.fromQueue(stdoutQueue),
      stderr: Stream.fromQueue(stderrQueue),
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
    });

    return {
      handle,
      pushStdout: (text: string) =>
        Queue.offer(stdoutQueue, encoder.encode(text)).pipe(Effect.asVoid),
      pushStderr: (text: string) =>
        Queue.offer(stderrQueue, encoder.encode(text)).pipe(Effect.asVoid),
      finish,
      isKilled: () => killed,
    };
  });
}

function staticProcess(input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_004_001),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
    exitStatus: Effect.succeed({
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(input.exitCode ?? 0),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: input.stdout ? Stream.succeed(encoder.encode(input.stdout)) : Stream.empty,
    stderr: input.stderr ? Stream.succeed(encoder.encode(input.stderr)) : Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function waitForAuthState(
  stream: Stream.Stream<ProviderAuthState>,
  predicate: (state: ProviderAuthState) => boolean,
) {
  return stream.pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow));
}

describe("parseMinimaxLoginInteraction", () => {
  it("parses real mcode login --no-browser --region cn device-code output", () => {
    const raw = [
      "\u001b[1mOpen:\u001b[0m https://account.minimax.cn/oauth-authorize?user_code=SUU6-YE2B&client_surface=tui&download_source=mcode-internal",
      "Code: SUU6-YE2B",
      "Waiting for authorization…",
    ].join("\n");

    const parsed = parseMinimaxLoginInteraction(raw);
    assert.deepStrictEqual(parsed, {
      kind: "deviceCode",
      url: "https://account.minimax.cn/oauth-authorize?user_code=SUU6-YE2B&client_surface=tui&download_source=mcode-internal",
      userCode: "SUU6-YE2B",
    });
  });

  it("parses real mcode login --no-browser --region global output", () => {
    const raw = [
      "Open: https://account.minimax.io/oauth-authorize?user_code=J7JR-Q6Q7&client_surface=tui",
      "Code: J7JR-Q6Q7",
      "Waiting for authorization…",
    ].join("\n");

    const parsed = parseMinimaxLoginInteraction(raw);
    assert.deepStrictEqual(parsed, {
      kind: "deviceCode",
      url: "https://account.minimax.io/oauth-authorize?user_code=J7JR-Q6Q7&client_surface=tui",
      userCode: "J7JR-Q6Q7",
    });
  });

  it("emits browser interaction when only an authorization URL is printed", () => {
    const parsed = parseMinimaxLoginInteraction(
      "Open: https://account.minimax.io/oauth/authorize?state=xyz.",
    );
    assert.deepStrictEqual(parsed, {
      kind: "browser",
      url: "https://account.minimax.io/oauth/authorize?state=xyz",
    });
  });

  it("rejects non-http(s) URLs and never leaks URLs or codes in failure messages", () => {
    assert.isUndefined(parseMinimaxLoginInteraction("javascript:alert(1)"));
    assert.isUndefined(parseMinimaxLoginInteraction("Waiting for authorization…"));

    const detail = classifyMinimaxLoginFailure(
      "Open: https://account.minimax.cn/oauth-authorize?user_code=SECRET-123\nAuthorization failed.",
    );
    assert.strictEqual(detail.includes("SECRET-123"), false);
    assert.strictEqual(detail.includes("https://"), false);
    assert.strictEqual(classifyMinimaxLoginFailure("access_denied").includes("declined"), true);
    assert.strictEqual(classifyMinimaxLoginFailure("Request timed out").includes("expired"), true);
  });
});

describe("resolveMinimaxDefaultRegion", () => {
  it.effect("reads stored OAuth credential region, auth-state, and MINIMAX_REGION env", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "minimax-region-" });

      assert.strictEqual(
        yield* resolveMinimaxDefaultRegion({
          environment: { MINIMAX_DATA_DIR: dataDir },
          homeDirectory: dataDir,
        }),
        MINIMAX_AUTH_METHOD_CN,
      );

      const globalDir = path.join(dataDir, "auth", "prod", "global", "mcode-public");
      yield* fs.makeDirectory(globalDir, { recursive: true });
      const nowMs = yield* Clock.currentTimeMillis;
      yield* fs.writeFileString(
        path.join(globalDir, "auth.json"),
        JSON.stringify({
          records: {
            primary: { accessToken: "tok-123", expiresAtMs: nowMs + 60_000 },
          },
        }),
      );

      assert.strictEqual(
        yield* resolveMinimaxDefaultRegion({
          environment: { MINIMAX_DATA_DIR: dataDir },
          homeDirectory: dataDir,
        }),
        MINIMAX_AUTH_METHOD_GLOBAL,
      );

      assert.strictEqual(
        yield* resolveMinimaxDefaultRegion({
          environment: { MINIMAX_DATA_DIR: dataDir, MINIMAX_REGION: "cn" },
          homeDirectory: dataDir,
        }),
        MINIMAX_AUTH_METHOD_CN,
      );
    }).pipe(Effect.provide(baseLayer)),
  );
});

describe("makeMinimaxAuth", () => {
  it.effect(
    "spawns mcode login --no-browser --region <region>, publishes deviceCode, verifies, and refreshes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "minimax-auth-ok-" });
        const spawned: SpawnRecord[] = [];
        const proc = yield* makeControlledProcess();
        const changed: boolean[] = [];

        const spawner = ChildProcessSpawner.make((cmd) => {
          if (ChildProcess.isStandardCommand(cmd)) {
            spawned.push({
              command: cmd.command,
              args: stringifyWords(cmd.args),
              env: stringifyEnv(cmd.options.env),
            });
          }
          return Effect.succeed(proc.handle);
        });

        const auth = yield* makeMinimaxAuth({
          instanceId: INSTANCE_ID,
          settings: BASE_SETTINGS,
          environment: { MINIMAX_DATA_DIR: tmp },
          homeDirectory: tmp,
          cwd: tmp,
          credentialBindingKey: `minimax:data:${tmp}`,
          onChanged: (signedIn) =>
            Effect.sync(() => {
              changed.push(signedIn);
            }),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        assert.deepStrictEqual(auth.controller.credentialBinding, {
          owner: "provider",
          key: `minimax:data:${tmp}`,
        });

        const initial = yield* waitForAuthState(
          auth.controller.subscribe("client-1"),
          (state) => (state.methods?.length ?? 0) === MINIMAX_AUTH_METHODS.length,
        );
        assert.deepStrictEqual(
          initial.methods?.map((m) => m.id),
          [MINIMAX_AUTH_METHOD_CN, MINIMAX_AUTH_METHOD_GLOBAL],
        );

        const started = yield* auth.controller.start(
          "client-1",
          Effect.void,
          MINIMAX_AUTH_METHOD_GLOBAL,
        );
        assert.strictEqual(started.phase, "starting");

        yield* proc.pushStderr(
          [
            "Open: https://account.minimax.io/oauth-authorize?user_code=MM-9876&client_surface=tui",
            "Code: MM-9876",
            "Waiting for authorization…",
          ].join("\n"),
        );

        const waiting = yield* waitForAuthState(
          auth.controller.subscribe("client-1"),
          (state) => state.phase === "waiting" && state.interaction?.type === "deviceCode",
        );
        assert.deepStrictEqual(waiting.interaction, {
          type: "deviceCode",
          id: `${started.flowId}:device`,
          url: "https://account.minimax.io/oauth-authorize?user_code=MM-9876&client_surface=tui",
          userCode: "MM-9876",
        });

        yield* proc.finish(0);

        const succeeded = yield* waitForAuthState(
          auth.controller.subscribe("client-1"),
          (state) => state.phase === "succeeded",
        );
        assert.strictEqual(succeeded.interaction, null);
        assert.deepStrictEqual(changed, [true]);
        assert.strictEqual(spawned.length, 1);
        assert.deepStrictEqual(spawned[0]!.args, ["login", "--no-browser", "--region", "global"]);
      }).pipe(Effect.provide(baseLayer)),
  );

  it.effect(
    "emits browser interaction when no code is printed and upgrades if code arrives later",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "minimax-auth-browser-" });
        const proc = yield* makeControlledProcess();
        const spawner = ChildProcessSpawner.make(() => Effect.succeed(proc.handle));

        const auth = yield* makeMinimaxAuth({
          instanceId: INSTANCE_ID,
          settings: BASE_SETTINGS,
          environment: { MINIMAX_DATA_DIR: tmp },
          homeDirectory: tmp,
          cwd: tmp,
          credentialBindingKey: "minimax",
          onChanged: () => Effect.void,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const started = yield* auth.controller.start("client-1");
        yield* proc.pushStdout("Open: https://account.minimax.cn/oauth/authorize?state=123\n");

        const browserState = yield* waitForAuthState(
          auth.controller.subscribe("client-1"),
          (state) => state.phase === "waiting" && state.interaction?.type === "browser",
        );
        assert.deepStrictEqual(browserState.interaction, {
          type: "browser",
          id: `${started.flowId}:browser`,
          url: "https://account.minimax.cn/oauth/authorize?state=123",
          requiresConsent: false,
        });

        yield* proc.pushStdout("Code: LATE-4455\n");
        const deviceState = yield* waitForAuthState(
          auth.controller.subscribe("client-1"),
          (state) => state.phase === "waiting" && state.interaction?.type === "deviceCode",
        );
        assert.deepStrictEqual(deviceState.interaction, {
          type: "deviceCode",
          id: `${started.flowId}:device`,
          url: "https://account.minimax.cn/oauth/authorize?state=123",
          userCode: "LATE-4455",
        });

        yield* proc.finish(0);
        yield* waitForAuthState(
          auth.controller.subscribe("client-1"),
          (state) => state.phase === "succeeded",
        );
      }).pipe(Effect.provide(baseLayer)),
  );

  it.effect("kills child process cleanly on cancel and on scope exit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "minimax-auth-cancel-" });
      const proc1 = yield* makeControlledProcess();
      const spawner1 = ChildProcessSpawner.make(() => Effect.succeed(proc1.handle));

      const auth1 = yield* makeMinimaxAuth({
        instanceId: INSTANCE_ID,
        settings: BASE_SETTINGS,
        environment: { MINIMAX_DATA_DIR: tmp },
        homeDirectory: tmp,
        cwd: tmp,
        credentialBindingKey: "minimax",
        onChanged: () => Effect.void,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner1));

      const started1 = yield* auth1.controller.start("client-1");
      yield* proc1.pushStderr(
        "Open: https://account.minimax.cn/oauth-authorize?user_code=STOP-1111\n",
      );
      yield* waitForAuthState(
        auth1.controller.subscribe("client-1"),
        (state) => state.phase === "waiting",
      );
      const cancelled = yield* auth1.controller.cancel("client-1", started1.flowId!);
      assert.strictEqual(cancelled.phase, "cancelled");
      assert.strictEqual(proc1.isKilled(), true);

      const proc2 = yield* makeControlledProcess();
      const spawner2 = ChildProcessSpawner.make(() => Effect.succeed(proc2.handle));
      const innerScope = yield* Scope.make();
      const auth2 = yield* makeMinimaxAuth({
        instanceId: INSTANCE_ID,
        settings: BASE_SETTINGS,
        environment: { MINIMAX_DATA_DIR: tmp },
        homeDirectory: tmp,
        cwd: tmp,
        credentialBindingKey: "minimax",
        onChanged: () => Effect.void,
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner2),
        Effect.provideService(Scope.Scope, innerScope),
      );
      yield* auth2.controller.start("client-1");
      yield* proc2.pushStderr(
        "Open: https://account.minimax.cn/oauth-authorize?user_code=STOP-2222\n",
      );
      yield* waitForAuthState(
        auth2.controller.subscribe("client-1"),
        (state) => state.phase === "waiting",
      );
      yield* Scope.close(innerScope, Exit.void);
      assert.strictEqual(proc2.isKilled(), true);
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect(
    "runs mcode logout with active region, handles failures, and rejects when MINIMAX_API_KEY is set",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "minimax-auth-logout-" });
        const globalDir = path.join(tmp, "auth", "prod", "global", "mcode-public");
        yield* fs.makeDirectory(globalDir, { recursive: true });
        const nowMs = yield* Clock.currentTimeMillis;
        yield* fs.writeFileString(
          path.join(globalDir, "auth.json"),
          JSON.stringify({
            records: { primary: { accessToken: "tok-global", expiresAtMs: nowMs + 60_000 } },
          }),
        );

        const spawned: SpawnRecord[] = [];
        let logoutExitCode = 0;
        const spawner = ChildProcessSpawner.make((cmd) => {
          if (ChildProcess.isStandardCommand(cmd)) {
            spawned.push({
              command: cmd.command,
              args: stringifyWords(cmd.args),
              env: stringifyEnv(cmd.options.env),
            });
          }
          return Effect.succeed(
            staticProcess({ stdout: "Signed out.\n", exitCode: logoutExitCode }),
          );
        });

        const changed: boolean[] = [];
        const auth = yield* makeMinimaxAuth({
          instanceId: INSTANCE_ID,
          settings: BASE_SETTINGS,
          environment: { MINIMAX_DATA_DIR: tmp },
          homeDirectory: tmp,
          cwd: tmp,
          credentialBindingKey: `minimax:data:${tmp}`,
          onChanged: (signedIn) =>
            Effect.sync(() => {
              changed.push(signedIn);
            }),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const loggedOut = yield* auth.controller.logout(Effect.void);
        assert.strictEqual(loggedOut.phase, "idle");
        assert.deepStrictEqual(changed, [false]);
        assert.deepStrictEqual(spawned[0]!.args, ["logout", "--region", "global"]);

        // Non-zero exit from mcode logout fails with ProviderSetupError.
        logoutExitCode = 1;
        const failedLogout = yield* Effect.exit(auth.controller.logout(Effect.void));
        assert.strictEqual(Exit.isFailure(failedLogout), true);

        // Login non-zero exit produces safe error detail without leaking OAuth URL/code.
        const failProc = yield* makeControlledProcess();
        const failSpawner = ChildProcessSpawner.make(() => Effect.succeed(failProc.handle));
        const failAuth = yield* makeMinimaxAuth({
          instanceId: INSTANCE_ID,
          settings: BASE_SETTINGS,
          environment: { MINIMAX_DATA_DIR: tmp },
          homeDirectory: tmp,
          cwd: tmp,
          credentialBindingKey: "minimax",
          onChanged: () => Effect.void,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, failSpawner));

        yield* failAuth.controller.start("client-1");
        yield* failProc.pushStderr(
          "Open: https://account.minimax.cn/oauth-authorize?user_code=NOLEAK-77\nError: access_denied\n",
        );
        yield* failProc.finish(1);
        const failedState = yield* waitForAuthState(
          failAuth.controller.subscribe("client-1"),
          (state) => state.phase === "failed",
        );
        assert.strictEqual(failedState.message?.includes("NOLEAK-77"), false);
        assert.strictEqual(failedState.message?.includes("https://"), false);
        assert.strictEqual(failedState.message?.includes("declined"), true);

        // API key env blocks sign-in and sign-out.
        const apiKeyAuth = yield* makeMinimaxAuth({
          instanceId: INSTANCE_ID,
          settings: BASE_SETTINGS,
          environment: { MINIMAX_API_KEY: "sk-minimax-secret", MINIMAX_DATA_DIR: tmp },
          homeDirectory: tmp,
          cwd: tmp,
          credentialBindingKey: "minimax",
          onChanged: () => Effect.void,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        assert.strictEqual(apiKeyAuth.usesApiKey, true);
        yield* apiKeyAuth.controller.start("client-1");
        const apiKeyFailed = yield* waitForAuthState(
          apiKeyAuth.controller.subscribe("client-1"),
          (state) => state.phase === "failed",
        );
        assert.strictEqual(apiKeyFailed.message?.includes("MINIMAX_API_KEY"), true);
        assert.strictEqual(
          Exit.isFailure(yield* Effect.exit(apiKeyAuth.controller.logout(Effect.void))),
          true,
        );
      }).pipe(Effect.provide(baseLayer)),
  );
});

describe("MinimaxDriver setup.canAuthenticate & auth wiring", () => {
  it.live(
    "toggles setup.canAuthenticate and auth.canLogout based on MINIMAX_API_KEY and installed state",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "minimax-driver-state-" });
        const cacheDir = path.join(stateDir, "cache");

        const testSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          enableProviderUpdateChecks: false,
        };
        const hostLayer = Layer.mergeAll(
          baseLayer,
          IdAllocator.layer,
          McpProviderSessions.layer,
          Layer.succeed(
            ProviderHost.ProviderHost,
            ProviderHost.ProviderHost.of({
              paths: {
                cwd: stateDir,
                baseDir: stateDir,
                stateDir,
                providerStatusCacheDir: cacheDir,
                attachmentsDir: path.join(stateDir, "attachments"),
              },
              settings: {
                get: Effect.succeed(testSettings),
                withSnapshot: (use) => use(testSettings),
                changes: Stream.empty,
                subscribe: Effect.succeed(Stream.empty),
              },
              shouldRunBackgroundWork: () => Effect.succeed(false),
              resolveAttachmentPath: () => null,
              credentials: (namespace, bindingId) =>
                Effect.succeed({
                  binding: { owner: "t3" as const, key: `${namespace}:${bindingId}` },
                  get: Effect.succeedNone,
                  set: () => Effect.void,
                  remove: Effect.void,
                }),
              compatibility: () => Effect.undefined,
            }),
          ),
          Layer.succeed(
            ProviderEventLoggers.ProviderEventLoggers,
            ProviderEventLoggers.NoOpProviderEventLoggers,
          ),
          ProviderLatestVersions.layer,
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })),
              ),
            ),
          ),
          Layer.succeed(HostProcess.Environment, {}),
          Layer.succeed(HostProcess.HomeDirectory, stateDir),
        );

        const installedSpawner = ChildProcessSpawner.make((cmd) => {
          if (ChildProcess.isStandardCommand(cmd) && cmd.args[0] === "--version") {
            return Effect.succeed(staticProcess({ stdout: "0.8.5\n", exitCode: 0 }));
          }
          if (ChildProcess.isStandardCommand(cmd) && cmd.args[0] === "provider") {
            return Effect.succeed(
              staticProcess({
                stdout: "minimax_oauth  inactive  not signed in\n",
                exitCode: 0,
              }),
            );
          }
          if (ChildProcess.isStandardCommand(cmd) && cmd.args[0] === "acp") {
            return Effect.succeed(staticProcess({ stderr: "acp unavailable\n", exitCode: 1 }));
          }
          return Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
              pathOrDescriptor: "mcode",
            }),
          );
        });

        const missingSpawner = ChildProcessSpawner.make(() =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
              pathOrDescriptor: "mcode",
            }),
          ),
        );

        // 1. Installed, no MINIMAX_API_KEY -> canAuthenticate: true, canLogout: true.
        const oauthInstance = yield* MinimaxDriver.create({
          instanceId: ProviderInstanceId.make("minimax-oauth"),
          displayName: "MiniMax Code",
          environment: [{ name: "MINIMAX_DATA_DIR", value: stateDir, sensitive: false }],
          enabled: true,
          config: { ...BASE_SETTINGS, enabled: true },
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, installedSpawner),
          Effect.provide(hostLayer),
        );

        assert.isDefined(oauthInstance.auth);
        const oauthSnap = yield* oauthInstance.snapshot.refresh;
        assert.strictEqual(oauthSnap.installed, true);
        assert.deepStrictEqual(oauthSnap.setup, { canAuthenticate: true, canInstall: false });
        assert.strictEqual(oauthSnap.auth.canLogout, true);

        // 2. Installed, with MINIMAX_API_KEY -> canAuthenticate: false, canLogout: false.
        const apiKeyInstance = yield* MinimaxDriver.create({
          instanceId: ProviderInstanceId.make("minimax-apikey"),
          displayName: "MiniMax Code",
          environment: [
            { name: "MINIMAX_DATA_DIR", value: stateDir, sensitive: false },
            { name: "MINIMAX_API_KEY", value: "sk-mm-test", sensitive: true },
          ],
          enabled: true,
          config: { ...BASE_SETTINGS, enabled: true },
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, installedSpawner),
          Effect.provide(hostLayer),
        );

        const apiKeySnap = yield* apiKeyInstance.snapshot.refresh;
        assert.strictEqual(apiKeySnap.installed, true);
        assert.deepStrictEqual(apiKeySnap.setup, { canAuthenticate: false, canInstall: false });
        assert.strictEqual(apiKeySnap.auth.canLogout, false);

        // 3. Missing binary -> canAuthenticate: false, canLogout: false.
        const missingInstance = yield* MinimaxDriver.create({
          instanceId: ProviderInstanceId.make("minimax-missing"),
          displayName: "MiniMax Code",
          environment: [{ name: "MINIMAX_DATA_DIR", value: stateDir, sensitive: false }],
          enabled: true,
          config: { ...BASE_SETTINGS, enabled: true },
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, missingSpawner),
          Effect.provide(hostLayer),
        );

        const missingSnap = yield* missingInstance.snapshot.refresh;
        assert.strictEqual(missingSnap.installed, false);
        assert.deepStrictEqual(missingSnap.setup, { canAuthenticate: false, canInstall: false });
        assert.strictEqual(missingSnap.auth.canLogout, false);
      }).pipe(Effect.provide(baseLayer)),
  );
});

assert.isFunction(ProviderSetupError);
