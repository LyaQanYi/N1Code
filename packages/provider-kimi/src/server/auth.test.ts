// @effect-diagnostics-next-line nodeBuiltinImport:off - Mock local KAP HTTP server in unit tests.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, ProviderSetupError, type ProviderAuthState } from "@n1code/contracts";
import * as IdAllocator from "@n1code/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@n1code/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@n1code/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@n1code/provider-core/server/ProviderLatestVersions";
import * as TestProviderHost from "@n1code/provider-testing/TestProviderHost";
import * as HostProcess from "@n1code/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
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

import type { KimiSettings } from "../settings.ts";
import {
  KIMI_AUTH_METHODS,
  KIMI_AUTH_METHOD_GLOBAL,
  KIMI_AUTH_METHOD_MAINLAND_CN,
  classifyKimiLoginFailure,
  makeKimiAuth,
  parseKimiLoginInteraction,
  resolveKimiDefaultRegion,
} from "./auth.ts";
import { KimiDriver } from "./driver.ts";
import { KimiServerError } from "./serverClient.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const INSTANCE_ID = ProviderInstanceId.make("kimi-auth-test");

const BASE_SETTINGS: KimiSettings = {
  enabled: true,
  binaryPath: "kimi",
  homeDir: "",
  serverUrl: "",
  serverToken: "",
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
    const stdinReceived: string[] = [];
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
      pid: ChildProcessSpawner.ProcessId(900_001_001),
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
      stdin: Sink.forEach((chunk: Uint8Array) =>
        Effect.sync(() => {
          stdinReceived.push(decoder.decode(chunk));
        }),
      ),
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
      stdinReceived,
    };
  });
}

function waitForAuthState(
  stream: Stream.Stream<ProviderAuthState>,
  predicate: (state: ProviderAuthState) => boolean,
) {
  return stream.pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow));
}

describe("parseKimiLoginInteraction", () => {
  it("parses real kimi login --region mainland-cn device-code output", () => {
    const raw = [
      "\u001b[36mOpening browser for Kimi device login:\u001b[0m https://www.kimi.com/code/authorize_device?user_code=VASC-31OD",
      "If the browser did not open, paste the URL above and enter code: VASC-31OD",
      "Code expires in 1800s.",
      "Waiting for authorization to complete…",
    ].join("\n");

    const parsed = parseKimiLoginInteraction(raw);
    assert.deepStrictEqual(parsed, {
      kind: "deviceCode",
      url: "https://www.kimi.com/code/authorize_device?user_code=VASC-31OD",
      userCode: "VASC-31OD",
    });
  });

  it("parses kimi.ai global output and extracts user_code from URL when code line is absent", () => {
    const raw =
      "Opening browser for Kimi device login: https://www.kimi.ai/code/authorize_device?user_code=GLBL-7788.";
    const parsed = parseKimiLoginInteraction(raw);
    assert.deepStrictEqual(parsed, {
      kind: "deviceCode",
      url: "https://www.kimi.ai/code/authorize_device?user_code=GLBL-7788",
      userCode: "GLBL-7788",
    });
  });

  it("falls back to browser interaction when only a URL is printed", () => {
    const parsed = parseKimiLoginInteraction("Visit https://www.kimi.com/code/login?state=abc123)");
    assert.deepStrictEqual(parsed, {
      kind: "browser",
      url: "https://www.kimi.com/code/login?state=abc123",
    });
  });

  it("ignores non-http(s) URLs and returns undefined when no URL is present", () => {
    assert.isUndefined(parseKimiLoginInteraction("javascript:alert(1)"));
    assert.isUndefined(parseKimiLoginInteraction("Waiting for authorization…"));
  });

  it("classifies login failures without leaking OAuth URLs or user codes", () => {
    const raw = [
      "Opening browser for Kimi device login: https://www.kimi.com/code/authorize_device?user_code=SECRET-99",
      "Login failed: unexpected upstream error",
    ].join("\n");
    const detail = classifyKimiLoginFailure(raw);
    assert.strictEqual(detail.includes("SECRET-99"), false);
    assert.strictEqual(detail.includes("https://"), false);
    assert.strictEqual(classifyKimiLoginFailure("OAuth access_denied").includes("declined"), true);
    assert.strictEqual(classifyKimiLoginFailure("Login cancelled.").includes("cancelled"), true);
  });
});

describe("resolveKimiDefaultRegion", () => {
  it.effect("reads region marker file and respects env overrides", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "kimi-region-" });

      assert.strictEqual(
        yield* resolveKimiDefaultRegion({
          settings: { homeDir: tmp },
          environment: {},
          homeDirectory: tmp,
        }),
        KIMI_AUTH_METHOD_MAINLAND_CN,
      );

      yield* fs.writeFileString(path.join(tmp, "region"), "global\n");
      assert.strictEqual(
        yield* resolveKimiDefaultRegion({
          settings: { homeDir: tmp },
          environment: {},
          homeDirectory: tmp,
        }),
        KIMI_AUTH_METHOD_GLOBAL,
      );

      assert.strictEqual(
        yield* resolveKimiDefaultRegion({
          settings: { homeDir: tmp },
          environment: { KIMI_CODE_OAUTH_HOST: "https://api.kimi.com" },
          homeDirectory: tmp,
        }),
        KIMI_AUTH_METHOD_MAINLAND_CN,
      );

      assert.strictEqual(
        yield* resolveKimiDefaultRegion({
          settings: { homeDir: tmp },
          environment: { KIMI_CODE_REGION: "global" },
          homeDirectory: tmp,
        }),
        KIMI_AUTH_METHOD_GLOBAL,
      );
    }).pipe(Effect.provide(baseLayer)),
  );
});

describe("makeKimiAuth", () => {
  it.effect(
    "runs deviceCode OAuth flow, publishes URL + userCode, verifies, and refreshes snapshot",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "kimi-auth-ok-" });
        const spawned: SpawnRecord[] = [];
        const proc = yield* makeControlledProcess();
        const changedCalls: boolean[] = [];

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

        const auth = yield* makeKimiAuth({
          instanceId: INSTANCE_ID,
          settings: { ...BASE_SETTINGS, homeDir: tmp },
          environment: {},
          homeDirectory: tmp,
          cwd: tmp,
          credentialBindingKey: `kimi:home:${tmp}`,
          onChanged: (signedIn) =>
            Effect.sync(() => {
              changedCalls.push(signedIn);
            }),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        assert.deepStrictEqual(auth.controller.credentialBinding, {
          owner: "provider",
          key: `kimi:home:${tmp}`,
        });

        const initial = yield* waitForAuthState(
          auth.controller.subscribe("client-1"),
          (state) => (state.methods?.length ?? 0) === KIMI_AUTH_METHODS.length,
        );
        assert.deepStrictEqual(
          initial.methods?.map((m) => m.id),
          [KIMI_AUTH_METHOD_MAINLAND_CN, KIMI_AUTH_METHOD_GLOBAL],
        );

        const started = yield* auth.controller.start(
          "client-1",
          Effect.void,
          KIMI_AUTH_METHOD_GLOBAL,
        );
        assert.strictEqual(started.phase, "starting");

        yield* proc.pushStderr(
          [
            "Opening browser for Kimi device login: https://www.kimi.ai/code/authorize_device?user_code=KIMI-2026",
            "If the browser did not open, paste the URL above and enter code: KIMI-2026",
            "Waiting for authorization to complete…",
          ].join("\n"),
        );

        const waiting = yield* waitForAuthState(
          auth.controller.subscribe("client-1"),
          (state) => state.phase === "waiting" && state.interaction?.type === "deviceCode",
        );
        assert.deepStrictEqual(waiting.interaction, {
          type: "deviceCode",
          id: `${started.flowId}:device`,
          url: "https://www.kimi.ai/code/authorize_device?user_code=KIMI-2026",
          userCode: "KIMI-2026",
        });
        assert.strictEqual(
          waiting.authorizationUrl,
          "https://www.kimi.ai/code/authorize_device?user_code=KIMI-2026",
        );

        yield* proc.finish(0);

        const succeeded = yield* waitForAuthState(
          auth.controller.subscribe("client-1"),
          (state) => state.phase === "succeeded",
        );
        assert.strictEqual(succeeded.interaction, null);
        assert.deepStrictEqual(changedCalls, [true]);
        assert.strictEqual(spawned.length, 1);
        assert.deepStrictEqual(spawned[0]!.args, ["login", "--region", "global"]);
        assert.strictEqual(spawned[0]!.env?.KIMI_CODE_HOME, tmp);
      }).pipe(Effect.provide(baseLayer)),
  );

  it.effect(
    "falls back to browser interaction and upgrades to deviceCode when code arrives later",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "kimi-auth-upgrade-" });
        const proc = yield* makeControlledProcess();
        const spawner = ChildProcessSpawner.make(() => Effect.succeed(proc.handle));

        const auth = yield* makeKimiAuth({
          instanceId: INSTANCE_ID,
          settings: BASE_SETTINGS,
          environment: {},
          homeDirectory: tmp,
          cwd: tmp,
          credentialBindingKey: "kimi:default",
          onChanged: () => Effect.void,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const started = yield* auth.controller.start("client-1");
        yield* proc.pushStderr("Open: https://www.kimi.com/code/authorize_device\n");

        const browserState = yield* waitForAuthState(
          auth.controller.subscribe("client-1"),
          (state) => state.phase === "waiting" && state.interaction?.type === "browser",
        );
        assert.deepStrictEqual(browserState.interaction, {
          type: "browser",
          id: `${started.flowId}:browser`,
          url: "https://www.kimi.com/code/authorize_device",
          requiresConsent: false,
        });

        yield* proc.pushStderr("Enter code: UPGR-4321\n");
        const deviceState = yield* waitForAuthState(
          auth.controller.subscribe("client-1"),
          (state) => state.phase === "waiting" && state.interaction?.type === "deviceCode",
        );
        assert.deepStrictEqual(deviceState.interaction, {
          type: "deviceCode",
          id: `${started.flowId}:device`,
          url: "https://www.kimi.com/code/authorize_device",
          userCode: "UPGR-4321",
        });

        yield* proc.finish(0);
        yield* waitForAuthState(
          auth.controller.subscribe("client-1"),
          (state) => state.phase === "succeeded",
        );
      }).pipe(Effect.provide(baseLayer)),
  );

  it.live("falls back to terminal interaction when no URL appears and forwards stdin input", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "kimi-auth-term-" });
      const proc = yield* makeControlledProcess();
      const spawner = ChildProcessSpawner.make(() => Effect.succeed(proc.handle));

      const auth = yield* makeKimiAuth({
        instanceId: INSTANCE_ID,
        settings: BASE_SETTINGS,
        environment: {},
        homeDirectory: tmp,
        cwd: tmp,
        credentialBindingKey: "kimi:default",
        onChanged: () => Effect.void,
        terminalFallbackDelayMs: 25,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const started = yield* auth.controller.start("client-1");
      yield* proc.pushStderr("Select region [1/2]: ");

      const termState = yield* waitForAuthState(
        auth.controller.subscribe("client-1"),
        (state) => state.phase === "waiting" && state.interaction?.type === "terminal",
      );
      assert.strictEqual(termState.interaction?.type, "terminal");
      if (termState.interaction?.type === "terminal") {
        assert.strictEqual(termState.interaction.output.includes("Select region"), true);
      }

      yield* auth.controller.respond!("client-1", {
        instanceId: INSTANCE_ID,
        flowId: started.flowId!,
        interactionId: termState.interaction!.id,
        response: { type: "terminal", data: "1\n" },
      });

      yield* proc.finish(0);
      yield* waitForAuthState(
        auth.controller.subscribe("client-1"),
        (state) => state.phase === "succeeded",
      );
      assert.deepStrictEqual(proc.stdinReceived, ["1\n"]);
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect("kills child process cleanly on cancel and on scope exit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "kimi-auth-cancel-" });
      const proc1 = yield* makeControlledProcess();
      const spawner1 = ChildProcessSpawner.make(() => Effect.succeed(proc1.handle));

      const auth1 = yield* makeKimiAuth({
        instanceId: INSTANCE_ID,
        settings: BASE_SETTINGS,
        environment: {},
        homeDirectory: tmp,
        cwd: tmp,
        credentialBindingKey: "kimi:default",
        onChanged: () => Effect.void,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner1));

      const started1 = yield* auth1.controller.start("client-1");
      yield* proc1.pushStderr(
        "Opening browser for Kimi device login: https://www.kimi.com/code/authorize_device?user_code=CNCL-1111\n",
      );
      yield* waitForAuthState(
        auth1.controller.subscribe("client-1"),
        (state) => state.phase === "waiting",
      );
      const cancelled = yield* auth1.controller.cancel("client-1", started1.flowId!);
      assert.strictEqual(cancelled.phase, "cancelled");
      assert.strictEqual(proc1.isKilled(), true);

      // Verify scope exit kills any still-running login child process.
      const proc2 = yield* makeControlledProcess();
      const spawner2 = ChildProcessSpawner.make(() => Effect.succeed(proc2.handle));
      const innerScope = yield* Scope.make();
      const auth2 = yield* makeKimiAuth({
        instanceId: INSTANCE_ID,
        settings: BASE_SETTINGS,
        environment: {},
        homeDirectory: tmp,
        cwd: tmp,
        credentialBindingKey: "kimi:default",
        onChanged: () => Effect.void,
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner2),
        Effect.provideService(Scope.Scope, innerScope),
      );
      yield* auth2.controller.start("client-1");
      yield* proc2.pushStderr(
        "Opening browser for Kimi device login: https://www.kimi.com/code/authorize_device?user_code=SCPE-2222\n",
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
    "surfaces safe error on non-zero exit and blocks start/logout when KIMI_API_KEY is set",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "kimi-auth-err-" });
        const proc = yield* makeControlledProcess();
        const spawner = ChildProcessSpawner.make(() => Effect.succeed(proc.handle));

        const auth = yield* makeKimiAuth({
          instanceId: INSTANCE_ID,
          settings: BASE_SETTINGS,
          environment: {},
          homeDirectory: tmp,
          cwd: tmp,
          credentialBindingKey: "kimi:default",
          onChanged: () => Effect.void,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        yield* auth.controller.start("client-1");
        yield* proc.pushStderr(
          "Opening browser for Kimi device login: https://www.kimi.com/code/authorize_device?user_code=LEAK-0000\nLogin failed: network error\n",
        );
        yield* proc.finish(1);

        const failed = yield* waitForAuthState(
          auth.controller.subscribe("client-1"),
          (state) => state.phase === "failed",
        );
        assert.strictEqual(failed.message?.includes("LEAK-0000"), false);
        assert.strictEqual(failed.message?.includes("https://"), false);
        assert.strictEqual(failed.message?.includes("network"), true);

        // With KIMI_API_KEY set, start fails with ProviderSetupError and logout rejects.
        const apiKeyAuth = yield* makeKimiAuth({
          instanceId: INSTANCE_ID,
          settings: BASE_SETTINGS,
          environment: { KIMI_API_KEY: "sk-kimi-secret" },
          homeDirectory: tmp,
          cwd: tmp,
          credentialBindingKey: "kimi:default",
          onChanged: () => Effect.void,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        assert.strictEqual(apiKeyAuth.usesApiKey, true);
        yield* apiKeyAuth.controller.start("client-1");
        const apiKeyFailed = yield* waitForAuthState(
          apiKeyAuth.controller.subscribe("client-1"),
          (state) => state.phase === "failed",
        );
        assert.strictEqual(apiKeyFailed.message?.includes("KIMI_API_KEY"), true);

        const logoutExit = yield* Effect.exit(apiKeyAuth.controller.logout(Effect.void));
        assert.strictEqual(Exit.isFailure(logoutExit), true);
      }).pipe(Effect.provide(baseLayer)),
  );

  it.live(
    "logs out via KAP POST /api/v1/oauth/logout and falls back to local credential removal",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "kimi-auth-logout-" });

        // 1. Primary path: KAP POST /api/v1/oauth/logout against a mock server.
        let logoutCalled = 0;
        const server = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{ readonly origin: string; readonly close: () => Promise<void> }>(
                (resolve, reject) => {
                  const httpServer = NodeHttp.createServer((req, res) => {
                    if (req.method === "POST" && req.url === "/api/v1/oauth/logout") {
                      logoutCalled += 1;
                      req.resume();
                      res.writeHead(200, { "Content-Type": "application/json" });
                      res.end(
                        JSON.stringify({
                          code: 0,
                          msg: "success",
                          request_id: "req-logout-1",
                          data: { logged_out: true, provider: "managed:kimi-code" },
                        }),
                      );
                      return;
                    }
                    res.writeHead(404);
                    res.end();
                  });
                  httpServer.once("error", reject);
                  httpServer.listen(0, "127.0.0.1", () => {
                    const addr = httpServer.address() as NodeNet.AddressInfo;
                    resolve({
                      origin: `http://127.0.0.1:${addr.port}`,
                      close: () =>
                        new Promise<void>((done) => {
                          httpServer.close(() => done());
                        }),
                    });
                  });
                },
              ),
          ),
          (s) => Effect.promise(() => s.close()),
        );

        const changed1: boolean[] = [];
        const authServer = yield* makeKimiAuth({
          instanceId: INSTANCE_ID,
          settings: { ...BASE_SETTINGS, serverUrl: server.origin },
          environment: {},
          homeDirectory: tmp,
          cwd: tmp,
          credentialBindingKey: `kimi:server:${server.origin}`,
          onChanged: (signedIn) =>
            Effect.sync(() => {
              changed1.push(signedIn);
            }),
        });

        const loggedOut1 = yield* authServer.controller.logout(Effect.void);
        assert.strictEqual(loggedOut1.phase, "idle");
        assert.strictEqual(logoutCalled, 1);
        assert.deepStrictEqual(changed1, [false]);

        // 2. Fallback path: local mode removes credentials/kimi-code.json & oauth/kimi-code when KAP fails.
        const credDir = path.join(tmp, "credentials");
        const oauthDir = path.join(tmp, "oauth");
        yield* fs.makeDirectory(credDir, { recursive: true });
        yield* fs.makeDirectory(oauthDir, { recursive: true });
        const credFile = path.join(credDir, "kimi-code.json");
        const oauthFile = path.join(oauthDir, "kimi-code");
        yield* fs.writeFileString(credFile, '{"access_token":"dummy"}');
        yield* fs.writeFileString(oauthFile, "");

        const changed2: boolean[] = [];
        const authFallback = yield* makeKimiAuth({
          instanceId: INSTANCE_ID,
          settings: { ...BASE_SETTINGS, homeDir: tmp },
          environment: {},
          homeDirectory: tmp,
          cwd: tmp,
          credentialBindingKey: `kimi:home:${tmp}`,
          logoutViaServer: Effect.fail(
            new KimiServerError({ operation: "logoutOAuth", detail: "unavailable" }),
          ),
          onChanged: (signedIn) =>
            Effect.sync(() => {
              changed2.push(signedIn);
            }),
        });

        const loggedOut2 = yield* authFallback.controller.logout(Effect.void);
        assert.strictEqual(loggedOut2.phase, "idle");
        assert.deepStrictEqual(changed2, [false]);
        assert.strictEqual(yield* fs.exists(credFile), false);
        assert.strictEqual(yield* fs.exists(oauthFile), false);

        // Calling logout again when server fails and no local files remain surfaces ProviderSetupError.
        const failExit = yield* Effect.exit(authFallback.controller.logout(Effect.void));
        assert.strictEqual(Exit.isFailure(failExit), true);
      }).pipe(Effect.provide(baseLayer)),
  );
});

const driverTestLayer = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(baseLayer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Unexpected HTTP request in KimiDriver test")),
    ),
  ),
  Layer.provideMerge(Layer.succeed(HostProcess.Environment, {})),
);

it.layer(driverTestLayer)("KimiDriver setup.canAuthenticate & auth wiring", (it) => {
  it.effect(
    "toggles setup.canAuthenticate and auth.canLogout based on KIMI_API_KEY and installed state",
    () =>
      Effect.gen(function* () {
        const versionSpawner = ChildProcessSpawner.make((cmd) => {
          if (ChildProcess.isStandardCommand(cmd) && cmd.args[0] === "--version") {
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(900_002_001),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                exitStatus: Effect.succeed({
                  _tag: "Exited",
                  code: ChildProcessSpawner.ExitCode(0),
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.succeed(encoder.encode("2.9.1\n")),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            );
          }
          if (ChildProcess.isStandardCommand(cmd) && cmd.args[0] === "provider") {
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(900_002_002),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                exitStatus: Effect.succeed({
                  _tag: "Exited",
                  code: ChildProcessSpawner.ExitCode(0),
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.succeed(encoder.encode('{"providers":{},"models":{}}')),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            );
          }
          return Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
              pathOrDescriptor: "kimi",
            }),
          );
        });

        const missingSpawner = ChildProcessSpawner.make(() =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
              pathOrDescriptor: "kimi",
            }),
          ),
        );

        // 1. Installed, no KIMI_API_KEY -> canAuthenticate: true, canLogout: true.
        const oauthInstance = yield* KimiDriver.create({
          instanceId: ProviderInstanceId.make("kimi-oauth"),
          displayName: "Kimi Code",
          environment: [],
          enabled: true,
          config: { ...BASE_SETTINGS, enabled: true },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, versionSpawner));

        assert.isDefined(oauthInstance.auth);
        const oauthSnap = yield* oauthInstance.snapshot.refresh;
        assert.strictEqual(oauthSnap.installed, true);
        assert.deepStrictEqual(oauthSnap.setup, { canAuthenticate: true, canInstall: false });
        assert.strictEqual(oauthSnap.auth.canLogout, true);

        // 2. Installed, with KIMI_API_KEY -> canAuthenticate: false, canLogout: false.
        const apiKeyInstance = yield* KimiDriver.create({
          instanceId: ProviderInstanceId.make("kimi-apikey"),
          displayName: "Kimi Code",
          environment: [{ name: "KIMI_API_KEY", value: "sk-test-key", sensitive: true }],
          enabled: true,
          config: { ...BASE_SETTINGS, enabled: true },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, versionSpawner));

        const apiKeySnap = yield* apiKeyInstance.snapshot.refresh;
        assert.strictEqual(apiKeySnap.installed, true);
        assert.deepStrictEqual(apiKeySnap.setup, { canAuthenticate: false, canInstall: false });
        assert.strictEqual(apiKeySnap.auth.canLogout, false);

        // 3. Not installed, no KIMI_API_KEY -> canAuthenticate: false, canLogout: false.
        const missingInstance = yield* KimiDriver.create({
          instanceId: ProviderInstanceId.make("kimi-missing"),
          displayName: "Kimi Code",
          environment: [],
          enabled: true,
          config: { ...BASE_SETTINGS, enabled: true },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, missingSpawner));

        const missingSnap = yield* missingInstance.snapshot.refresh;
        assert.strictEqual(missingSnap.installed, false);
        assert.deepStrictEqual(missingSnap.setup, { canAuthenticate: false, canInstall: false });
        assert.strictEqual(missingSnap.auth.canLogout, false);
      }),
  );

  it.effect(
    "isolates independent homeDir Kimi instances from host KIMI_API_KEY unless inheritHostAuthEnv is enabled",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "kimi-dual-home-" });
        const defaultHome = path.join(fakeHome, ".kimi-code");
        const workHome = path.join(fakeHome, "kimi-work");
        const defaultCred = path.join(defaultHome, "credentials", "kimi-code.json");
        const workCred = path.join(workHome, "credentials", "kimi-code.json");
        yield* fs.makeDirectory(path.dirname(defaultCred), { recursive: true });
        yield* fs.makeDirectory(path.dirname(workCred), { recursive: true });
        yield* fs.writeFileString(defaultCred, '{"access_token":"default-oauth"}');
        yield* fs.writeFileString(workCred, '{"access_token":"work-oauth"}');

        const hostEnv = {
          HOME: fakeHome,
          KIMI_API_KEY: "sk-host-super-secret",
        };
        const spawnedLogins: SpawnRecord[] = [];

        const makeDualSpawner = () =>
          ChildProcessSpawner.make((cmd) => {
            if (!ChildProcess.isStandardCommand(cmd)) {
              return Effect.die("Expected standard command");
            }
            const args = stringifyWords(cmd.args);
            const env = stringifyEnv(cmd.options.env);
            if (args[0] === "--version") {
              return Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(900_003_001),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                  exitStatus: Effect.succeed({
                    _tag: "Exited",
                    code: ChildProcessSpawner.ExitCode(0),
                  }),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: Stream.succeed(encoder.encode("2.9.1\n")),
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                }),
              );
            }
            if (args[0] === "provider") {
              return Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(900_003_002),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                  exitStatus: Effect.succeed({
                    _tag: "Exited",
                    code: ChildProcessSpawner.ExitCode(0),
                  }),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: Stream.succeed(encoder.encode('{"providers":{},"models":{}}')),
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                }),
              );
            }
            if (args[0] === "login") {
              spawnedLogins.push({ command: cmd.command, args, env });
              return Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(900_003_003),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                  exitStatus: Effect.succeed({
                    _tag: "Exited",
                    code: ChildProcessSpawner.ExitCode(0),
                  }),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: Stream.empty,
                  stderr: Stream.succeed(
                    encoder.encode(
                      "Opening browser for Kimi device login: https://www.kimi.ai/code/authorize_device?user_code=WORK-2026\n",
                    ),
                  ),
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                }),
              );
            }
            return Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
                pathOrDescriptor: "kimi",
              }),
            );
          });

        const spawner = makeDualSpawner();

        // 1. Default instance (`kimi`, no custom homeDir) inherits host KIMI_API_KEY by default.
        const defaultInstance = yield* KimiDriver.create({
          instanceId: ProviderInstanceId.make("kimi"),
          displayName: "Kimi Code",
          environment: [],
          enabled: true,
          config: { ...BASE_SETTINGS, enabled: true },
        }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          Effect.provideService(HostProcess.Environment, hostEnv),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const defaultSnap = yield* defaultInstance.snapshot.refresh;
        assert.strictEqual(defaultSnap.setup?.canAuthenticate, false);
        assert.strictEqual(defaultSnap.auth.canLogout, false);
        assert.strictEqual(defaultSnap.auth.type, "apiKey");
        assert.strictEqual(defaultSnap.auth.label, "Host env (KIMI_API_KEY)");
        assert.strictEqual(defaultSnap.runtimePaths?.homePath, defaultHome);
        assert.strictEqual(JSON.stringify(defaultSnap).includes("sk-host-super-secret"), false);

        const defaultLogoutExit = yield* Effect.exit(defaultInstance.auth!.logout(Effect.void));
        assert.strictEqual(Exit.isFailure(defaultLogoutExit), true);

        // 2. Non-default custom-homeDir instance strips host KIMI_API_KEY by default so OAuth login/logout work independently.
        const isolatedInstance = yield* KimiDriver.create({
          instanceId: ProviderInstanceId.make("kimi-work"),
          displayName: "Kimi Work",
          environment: [],
          enabled: true,
          config: { ...BASE_SETTINGS, enabled: true, homeDir: workHome },
        }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          Effect.provideService(HostProcess.Environment, hostEnv),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const isolatedSnap = yield* isolatedInstance.snapshot.refresh;
        assert.strictEqual(isolatedSnap.setup?.canAuthenticate, true);
        assert.strictEqual(isolatedSnap.auth.canLogout, true);
        assert.strictEqual(isolatedSnap.runtimePaths?.homePath, workHome);
        assert.strictEqual(JSON.stringify(isolatedSnap).includes("sk-host-super-secret"), false);

        yield* isolatedInstance.auth!.start("client-work", Effect.void, KIMI_AUTH_METHOD_GLOBAL);
        yield* waitForAuthState(
          isolatedInstance.auth!.subscribe("client-work"),
          (state) => state.phase === "failed" || state.phase === "succeeded",
        );
        assert.strictEqual(spawnedLogins.length, 1);
        assert.strictEqual(spawnedLogins[0]!.env?.KIMI_CODE_HOME, workHome);
        assert.isUndefined(spawnedLogins[0]!.env?.KIMI_API_KEY);

        // Logging out isolated work instance falls back to removing ONLY workCred, leaving defaultCred intact.
        const workLoggedOut = yield* isolatedInstance.auth!.logout(Effect.void);
        assert.strictEqual(workLoggedOut.phase, "idle");
        assert.strictEqual(yield* fs.exists(workCred), false);
        assert.strictEqual(
          yield* fs.readFileString(defaultCred),
          '{"access_token":"default-oauth"}',
        );

        // 3. Explicit opt-in (`inheritHostAuthEnv: true`) on custom-homeDir instance inherits host KIMI_API_KEY.
        const optInInstance = yield* KimiDriver.create({
          instanceId: ProviderInstanceId.make("kimi-shared"),
          displayName: "Kimi Shared",
          environment: [],
          enabled: true,
          config: {
            ...BASE_SETTINGS,
            enabled: true,
            homeDir: workHome,
            inheritHostAuthEnv: true,
          },
        }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          Effect.provideService(HostProcess.Environment, hostEnv),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const optInSnap = yield* optInInstance.snapshot.refresh;
        assert.strictEqual(optInSnap.setup?.canAuthenticate, false);
        assert.strictEqual(optInSnap.auth.label, "Host env (KIMI_API_KEY)");
        assert.strictEqual(JSON.stringify(optInSnap).includes("sk-host-super-secret"), false);

        // 4. Explicit opt-out (`inheritHostAuthEnv: false`) on default instance strips host KIMI_API_KEY.
        const optOutDefault = yield* KimiDriver.create({
          instanceId: ProviderInstanceId.make("kimi"),
          displayName: "Kimi Code",
          environment: [],
          enabled: true,
          config: { ...BASE_SETTINGS, enabled: true, inheritHostAuthEnv: false },
        }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          Effect.provideService(HostProcess.Environment, hostEnv),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const optOutSnap = yield* optOutDefault.snapshot.refresh;
        assert.strictEqual(optOutSnap.setup?.canAuthenticate, true);
        assert.strictEqual(optOutSnap.auth.canLogout, true);

        // 5. Explicit per-instance KIMI_API_KEY on an isolated instance still overrides cleanly without leaking plaintext.
        const ownKeyInstance = yield* KimiDriver.create({
          instanceId: ProviderInstanceId.make("kimi-own-key"),
          displayName: "Kimi Own Key",
          environment: [
            { name: "KIMI_API_KEY", value: "sk-instance-only-secret", sensitive: true },
          ],
          enabled: true,
          config: { ...BASE_SETTINGS, enabled: true, homeDir: workHome },
        }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          Effect.provideService(HostProcess.Environment, hostEnv),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const ownKeySnap = yield* ownKeyInstance.snapshot.refresh;
        assert.strictEqual(ownKeySnap.setup?.canAuthenticate, false);
        assert.strictEqual(ownKeySnap.auth.label, "Instance env (KIMI_API_KEY)");
        assert.strictEqual(JSON.stringify(ownKeySnap).includes("sk-instance-only-secret"), false);
        assert.strictEqual(JSON.stringify(ownKeySnap).includes("sk-host-super-secret"), false);
      }),
  );
});

// Keep ProviderSetupError imported & exercised for failure typing verification.
assert.isFunction(ProviderSetupError);
