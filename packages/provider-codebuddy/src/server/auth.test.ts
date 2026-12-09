import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, ProviderSetupError, type ProviderAuthState } from "@n1code/contracts";
import * as IdAllocator from "@n1code/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@n1code/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@n1code/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@n1code/provider-core/server/ProviderLatestVersions";
import * as TestProviderHost from "@n1code/provider-testing/TestProviderHost";
import { writeFakeCli } from "@n1code/provider-testing/fakeCli";
import * as HostProcess from "@n1code/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { CodebuddySettings } from "../settings.ts";
import {
  CODEBUDDY_AUTH_METHODS,
  CODEBUDDY_AUTH_URL_EXT_NOTIFICATION,
  extractCodebuddyAuthUrlFromParams,
  hasCodebuddyEnvCredentials,
  makeCodebuddyAuth,
  normalizeCodebuddyAuthUrl,
  parseCodebuddyLogoutControlResponse,
  resolveCodebuddyDefaultAuthMethodId,
  runCodebuddySdkLogout,
  type CodebuddyAuthRuntime,
} from "./auth.ts";
import { CodebuddyDriver } from "./driver.ts";
import { parseCodebuddyUserInfo } from "./status.ts";

const decodeCodebuddySettings = Schema.decodeSync(CodebuddySettings);
const isProviderSetupError = Schema.is(ProviderSetupError);
const INSTANCE_ID = ProviderInstanceId.make("codebuddy_test");

const waitForPhase = (
  stream: Stream.Stream<ProviderAuthState>,
  predicate: (state: ProviderAuthState) => boolean,
) =>
  stream.pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.flatMap((state) =>
      Option.isSome(state) ? Effect.succeed(state.value) : Effect.die("Auth stream ended early"),
    ),
  );

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const mockQuotaHttpClientLayer = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(
          JSON.stringify({
            code: 0,
            data: {
              creditsTotal: 1000,
              creditsLeft: 750,
              expireAt: "2026-12-31T00:00:00.000Z",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    ),
  ),
);

const driverTestLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  ),
  Layer.effect(ProviderLatestVersions.ProviderLatestVersions, ProviderLatestVersions.make()),
  mockQuotaHttpClientLayer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const FAKE_CODEBUDDY_CLI_SOURCE = `
import * as readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("2.181.0\\n");
  process.exit(0);
}
if (args.includes("--print") && args.includes("stream-json")) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (raw) => {
    const line = raw.trim();
    if (!line) return;
    const msg = JSON.parse(line);
    if (msg.type === "control_request" && msg.request?.subtype === "logout") {
      process.stdout.write(JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: { success: true },
        },
      }) + "\\n");
      process.exit(0);
    }
  });
} else if (args.includes("--acp")) {
  const unauth = process.env.FAKE_CB_UNAUTH === "1";
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  rl.on("close", () => process.exit(0));
  rl.on("line", (raw) => {
    const line = raw.trim();
    if (!line) return;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "codebuddy", version: "2.181.0" },
          agentCapabilities: {},
          authMethods: [
            { id: "internal", name: "Login with WeChat", description: null },
            { id: "external", name: "Login with Google/Github", description: null },
            { id: "iOA", name: "Login with iOA", description: null },
            { id: "selfhosted", name: "Login with Enterprise Domain", description: null },
          ],
        },
      });
    } else if (msg.method === "session/new") {
      if (unauth) {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: "Authentication required", data: { category: "auth" } },
        });
      } else {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            sessionId: "sess-cb-1",
            models: {
              currentModelId: "auto",
              availableModels: [{ modelId: "auto", name: "Auto" }],
            },
          },
        });
      }
    } else if (msg.method === "_codebuddy.ai/getUserInfo") {
      if (unauth) {
        send({ jsonrpc: "2.0", id: msg.id, result: {} });
      } else {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            userInfo: {
              userId: "uid-42",
              userNickname: "TestBuddy",
              authType: "personal",
              accessToken: "ephemeral-acp-token",
            },
          },
        });
      }
    }
  });
}
`;

describe("provider-codebuddy auth helpers", () => {
  it("resolves default auth method from CODEBUDDY_INTERNET_ENVIRONMENT and bundle type", () => {
    assert.strictEqual(resolveCodebuddyDefaultAuthMethodId({}, false), "external");
    assert.strictEqual(resolveCodebuddyDefaultAuthMethodId({}, true), "internal");
    assert.strictEqual(
      resolveCodebuddyDefaultAuthMethodId({ CODEBUDDY_INTERNET_ENVIRONMENT: "internal" }, false),
      "internal",
    );
    assert.strictEqual(
      resolveCodebuddyDefaultAuthMethodId({ CODEBUDDY_INTERNET_ENVIRONMENT: "cn" }, false),
      "internal",
    );
    assert.strictEqual(
      resolveCodebuddyDefaultAuthMethodId({ CODEBUDDY_INTERNET_ENVIRONMENT: "external" }, true),
      "external",
    );
    assert.strictEqual(
      resolveCodebuddyDefaultAuthMethodId({ CODEBUDDY_INTERNET_ENVIRONMENT: "iOA" }, true),
      "iOA",
    );
    assert.strictEqual(
      resolveCodebuddyDefaultAuthMethodId({ CODEBUDDY_INTERNET_ENVIRONMENT: "selfhosted" }, true),
      "selfhosted",
    );
  });

  it("detects env credentials and validates auth URLs, logout frames, and userInfo", () => {
    assert.isFalse(hasCodebuddyEnvCredentials({}));
    assert.isTrue(hasCodebuddyEnvCredentials({ CODEBUDDY_API_KEY: "sk-1" }));
    assert.isTrue(hasCodebuddyEnvCredentials({ CODEBUDDY_AUTH_TOKEN: "tok-1" }));

    assert.strictEqual(
      normalizeCodebuddyAuthUrl("https://www.workbuddy.cn/login?state=abc"),
      "https://www.workbuddy.cn/login?state=abc",
    );
    assert.isUndefined(normalizeCodebuddyAuthUrl("javascript:alert(1)"));
    assert.isUndefined(normalizeCodebuddyAuthUrl("not-a-url"));
    assert.strictEqual(
      extractCodebuddyAuthUrlFromParams({ authUrl: "https://www.codebuddy.ai/login?state=1" }),
      "https://www.codebuddy.ai/login?state=1",
    );

    assert.deepStrictEqual(
      parseCodebuddyLogoutControlResponse(
        JSON.stringify({
          type: "control_response",
          response: { subtype: "success", request_id: "req-1", response: { success: true } },
        }),
        "req-1",
      ),
      { ok: true },
    );
    assert.deepStrictEqual(
      parseCodebuddyLogoutControlResponse(
        JSON.stringify({
          type: "control_response",
          response: { subtype: "error", request_id: "req-1", error: "logout failed" },
        }),
        "req-1",
      ),
      { ok: false, message: "logout failed" },
    );
    assert.isUndefined(parseCodebuddyLogoutControlResponse("not json", "req-1"));

    assert.deepStrictEqual(
      parseCodebuddyUserInfo({
        userInfo: {
          userId: "u1",
          userNickname: "Alice",
          authType: "personal",
          accessToken: "tok-secret",
        },
      }),
      {
        userId: "u1",
        label: "Alice",
        authType: "personal",
        accessToken: "tok-secret",
      },
    );
    assert.isUndefined(parseCodebuddyUserInfo({}));
  });
});

describe("makeCodebuddyAuth", () => {
  it.live(
    "advertises methods, emits browser interaction via _codebuddy.ai/authUrl, and completes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "cb-auth-unit-" });
        const authDone = yield* Deferred.make<void>();
        let observedMethodId: string | undefined;
        let changedSignedIn: boolean | undefined;

        const controller = yield* makeCodebuddyAuth({
          instanceId: INSTANCE_ID,
          settings: decodeCodebuddySettings({ enabled: true }),
          environment: { CODEBUDDY_INTERNET_ENVIRONMENT: "internal" },
          homeDirectory: tempDir,
          cwd: tempDir,
          isWorkbuddyLiteBundle: true,
          onChanged: (signedIn) =>
            Effect.sync(() => {
              changedSignedIn = signedIn;
            }),
          makeRuntime: () =>
            Effect.sync(() => {
              let extHandler: ((payload: unknown) => Effect.Effect<void, never>) | undefined;
              const runtime: CodebuddyAuthRuntime = {
                handleExtNotification: (method, _schema, handler) =>
                  Effect.sync(() => {
                    if (method === CODEBUDDY_AUTH_URL_EXT_NOTIFICATION) {
                      extHandler = (payload) => handler(payload as never).pipe(Effect.orDie);
                    }
                  }),
                initialize: () =>
                  Effect.succeed({
                    protocolVersion: 1,
                    authMethods: CODEBUDDY_AUTH_METHODS.map((m) => ({
                      id: m.id,
                      name: m.name,
                      description: m.description,
                    })),
                  }),
                authenticate: (methodId) =>
                  Effect.gen(function* () {
                    observedMethodId = methodId;
                    if (extHandler) {
                      yield* extHandler({
                        authUrl: "https://www.workbuddy.cn/login?platform=workbuddy&state=test",
                        provider: "external",
                      });
                    }
                    yield* Deferred.await(authDone);
                  }),
              };
              return runtime;
            }),
        });

        const initial = yield* waitForPhase(
          controller.subscribe("client-1"),
          (state) => (state.methods?.length ?? 0) === 4,
        );
        assert.deepStrictEqual(
          initial.methods?.map((m) => m.id),
          ["internal", "external", "iOA", "selfhosted"],
        );
        assert.strictEqual(initial.credentialOwner, "provider");

        const started = yield* controller.start("client-1");
        assert.strictEqual(started.phase, "starting");

        const waiting = yield* waitForPhase(
          controller.subscribe("client-1"),
          (state) => state.phase === "waiting",
        );
        assert.strictEqual(observedMethodId, "internal");
        assert.strictEqual(
          waiting.authorizationUrl,
          "https://www.workbuddy.cn/login?platform=workbuddy&state=test",
        );
        assert.deepStrictEqual(waiting.interaction, {
          type: "browser",
          id: `${started.flowId}:browser`,
          url: "https://www.workbuddy.cn/login?platform=workbuddy&state=test",
          requiresConsent: false,
        });

        yield* Deferred.succeed(authDone, undefined);
        const succeeded = yield* waitForPhase(
          controller.subscribe("client-1"),
          (state) => state.phase === "succeeded",
        );
        assert.strictEqual(succeeded.phase, "succeeded");
        assert.strictEqual(changedSignedIn, true);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("cancels an active sign-in flow and releases the ACP runtime scope", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "cb-auth-cancel-" });
      const scopeClosed = yield* Deferred.make<void>();
      const waitingStarted = yield* Deferred.make<void>();

      const controller = yield* makeCodebuddyAuth({
        instanceId: INSTANCE_ID,
        settings: decodeCodebuddySettings({ enabled: true }),
        environment: {},
        homeDirectory: tempDir,
        cwd: tempDir,
        isWorkbuddyLiteBundle: false,
        onChanged: () => Effect.void,
        makeRuntime: () =>
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
              Deferred.succeed(scopeClosed, undefined).pipe(Effect.asVoid),
            );
            let extHandler: ((payload: unknown) => Effect.Effect<void, never>) | undefined;
            return {
              handleExtNotification: (method, _schema, handler) =>
                Effect.sync(() => {
                  if (method === CODEBUDDY_AUTH_URL_EXT_NOTIFICATION) {
                    extHandler = (payload) => handler(payload as never).pipe(Effect.orDie);
                  }
                }),
              initialize: () => Effect.succeed({ protocolVersion: 1 }),
              authenticate: () =>
                Effect.gen(function* () {
                  if (extHandler) {
                    yield* extHandler({ authUrl: "https://www.codebuddy.ai/login?state=cancel" });
                  }
                  yield* Deferred.succeed(waitingStarted, undefined);
                  return yield* Effect.never;
                }),
            } satisfies CodebuddyAuthRuntime;
          }),
      });

      const started = yield* controller.start("client-1", Effect.void, "external");
      yield* Deferred.await(waitingStarted);

      const cancelled = yield* controller.cancel("client-1", started.flowId!);
      assert.strictEqual(cancelled.phase, "cancelled");
      yield* Deferred.await(scopeClosed);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "runs SDK control logout against CLI and rejects start/logout when env API key is set",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "cb-auth-logout-" });
        const binaryPath = writeFakeCli({
          directory: tempDir,
          name: "codebuddy",
          source: FAKE_CODEBUDDY_CLI_SOURCE,
        });

        const hostEnv = yield* HostProcess.Environment;
        // Verify real runCodebuddySdkLogout against fake CLI control_request/control_response
        yield* runCodebuddySdkLogout({
          instanceId: INSTANCE_ID,
          settings: { binaryPath },
          environment: { HOME: tempDir, PATH: hostEnv.PATH },
          homeDirectory: tempDir,
          cwd: tempDir,
        });

        let signedInState: boolean | undefined;
        const controller = yield* makeCodebuddyAuth({
          instanceId: INSTANCE_ID,
          settings: decodeCodebuddySettings({ enabled: true, binaryPath }),
          environment: { HOME: tempDir, PATH: hostEnv.PATH },
          homeDirectory: tempDir,
          cwd: tempDir,
          isWorkbuddyLiteBundle: false,
          onChanged: (signedIn) =>
            Effect.sync(() => {
              signedInState = signedIn;
            }),
        });

        const afterLogout = yield* controller.logout(Effect.void);
        assert.strictEqual(afterLogout.phase, "idle");
        assert.strictEqual(afterLogout.message, "Signed out of CodeBuddy.");
        assert.strictEqual(signedInState, false);

        // Env API key blocks browser sign-in and logout
        const envKeyController = yield* makeCodebuddyAuth({
          instanceId: INSTANCE_ID,
          settings: decodeCodebuddySettings({ enabled: true, binaryPath }),
          environment: { HOME: tempDir, CODEBUDDY_API_KEY: "sk-env-key" },
          homeDirectory: tempDir,
          cwd: tempDir,
          isWorkbuddyLiteBundle: false,
          onChanged: () => Effect.void,
        });
        yield* envKeyController.start("client-1");
        const failed = yield* waitForPhase(
          envKeyController.subscribe("client-1"),
          (state) => state.phase === "failed",
        );
        assert.include(failed.message ?? "", "CODEBUDDY_API_KEY");

        const logoutExit = yield* envKeyController.logout(Effect.void).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(logoutExit));
        if (Exit.isFailure(logoutExit)) {
          const failure = Cause.findErrorOption(logoutExit.cause);
          assert.isTrue(Option.isSome(failure) && isProviderSetupError(failure.value));
        }
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

describe("CodebuddyDriver auth and setup capabilities", () => {
  it.live(
    "wires auth controller, setup.canAuthenticate, userInfo quota token, and unauthenticated detection",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "cb-driver-auth-" });
        const binaryPath = writeFakeCli({
          directory: tempDir,
          name: "codebuddy",
          source: FAKE_CODEBUDDY_CLI_SOURCE,
        });

        // 1. Authenticated via ACP OAuth -> canAuthenticate: true, canLogout: true, quota probed via _codebuddy.ai/getUserInfo token
        const oauthInstance = yield* CodebuddyDriver.create({
          instanceId: ProviderInstanceId.make("codebuddy_oauth"),
          displayName: "CodeBuddy",
          accentColor: "#00C853",
          environment: [{ name: "HOME", value: tempDir, sensitive: false }],
          enabled: true,
          config: decodeCodebuddySettings({ enabled: true, binaryPath }),
        });

        assert.isDefined(oauthInstance.auth);
        const oauthSnap = yield* oauthInstance.snapshot.refresh;
        assert.strictEqual(oauthSnap.status, "ready");
        assert.strictEqual(oauthSnap.installed, true);
        assert.deepStrictEqual(oauthSnap.setup, { canAuthenticate: true, canInstall: false });
        assert.strictEqual(oauthSnap.auth.status, "authenticated");
        assert.strictEqual(oauthSnap.auth.label, "TestBuddy");
        assert.strictEqual(oauthSnap.auth.canLogout, true);
        assert.strictEqual(oauthSnap.usageLimits?.windows[0]?.usedPercent, 25);

        // 2. Unauthenticated via ACP -> auth.status: "unauthenticated", setup.canAuthenticate: true
        const unauthInstance = yield* CodebuddyDriver.create({
          instanceId: ProviderInstanceId.make("codebuddy_unauth"),
          displayName: "CodeBuddy",
          accentColor: "#00C853",
          environment: [
            { name: "HOME", value: tempDir, sensitive: false },
            { name: "FAKE_CB_UNAUTH", value: "1", sensitive: false },
          ],
          enabled: true,
          config: decodeCodebuddySettings({ enabled: true, binaryPath }),
        });
        const unauthSnap = yield* unauthInstance.snapshot.refresh;
        assert.strictEqual(unauthSnap.installed, true);
        assert.strictEqual(unauthSnap.auth.status, "unauthenticated");
        assert.deepStrictEqual(unauthSnap.setup, { canAuthenticate: true, canInstall: false });

        // 3. API key in env -> setup.canAuthenticate: false, auth.canLogout: false
        const apiKeyInstance = yield* CodebuddyDriver.create({
          instanceId: ProviderInstanceId.make("codebuddy_apikey"),
          displayName: "CodeBuddy",
          accentColor: "#00C853",
          environment: [
            { name: "HOME", value: tempDir, sensitive: false },
            { name: "CODEBUDDY_API_KEY", value: "sk-test", sensitive: true },
          ],
          enabled: true,
          config: decodeCodebuddySettings({ enabled: true, binaryPath }),
        });
        const apiKeySnap = yield* apiKeyInstance.snapshot.refresh;
        assert.deepStrictEqual(apiKeySnap.setup, { canAuthenticate: false, canInstall: false });
        assert.strictEqual(apiKeySnap.auth.canLogout, false);

        // 4. Missing binary -> installed: false, setup.canAuthenticate: false
        const missingInstance = yield* CodebuddyDriver.create({
          instanceId: ProviderInstanceId.make("codebuddy_missing"),
          displayName: "CodeBuddy",
          accentColor: "#00C853",
          environment: [{ name: "HOME", value: tempDir, sensitive: false }],
          enabled: true,
          config: decodeCodebuddySettings({
            enabled: true,
            binaryPath: `${tempDir}/does-not-exist-codebuddy`,
          }),
        });
        const missingSnap = yield* missingInstance.snapshot.refresh;
        assert.strictEqual(missingSnap.installed, false);
        assert.deepStrictEqual(missingSnap.setup, { canAuthenticate: false, canInstall: false });
      }).pipe(Effect.scoped, Effect.provide(driverTestLayer)),
  );
});
