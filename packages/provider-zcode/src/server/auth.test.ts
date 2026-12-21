import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, type ProviderAuthState } from "@n1code/contracts";
import { writeFakeCli } from "@n1code/provider-testing/fakeCli";
import * as HostProcess from "@n1code/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ZcodeSettings } from "../settings.ts";
import {
  extractZcodeAuthorizeUrl,
  hasZcodeEnvCredentials,
  makeZcodeAuth,
  normalizeZcodeAuthUrl,
  parseZcodeLoginStdoutStatus,
  resolveZcodeDefaultAuthMethodId,
  sanitizeZcodeAuthError,
} from "./auth.ts";

const decodeZcodeSettings = Schema.decodeSync(ZcodeSettings);
const INSTANCE_ID = ProviderInstanceId.make("zcode_test");
const testLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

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

const FAKE_ZCODE_AUTH_CLI_SOURCE = `
import * as fs from "node:fs";

const args = process.argv.slice(2);
if (args[0] === "login") {
  const provider = args[1] || "bigmodel";
  const mode = process.env.FAKE_ZCODE_LOGIN_MODE || "succeed";
  const gateFile = process.env.FAKE_ZCODE_GATE_FILE;
  const pidFile = process.env.FAKE_ZCODE_PID_FILE;
  if (pidFile) {
    fs.writeFileSync(pidFile, String(process.pid), "utf8");
  }
  const url = provider === "zai"
    ? "https://z.ai/login?appId=zcode&state=zai-123"
    : "https://bigmodel.cn/login?appId=zcode&state=bm-456";
  process.stderr.write("Open this URL to sign in:\\n" + url + "\\n");
  if (mode === "fail") {
    process.stderr.write("Error: Authorization failed for " + url + "\\n");
    process.exit(1);
  }
  if (mode === "hang") {
    setInterval(() => {}, 1000);
  } else {
    const finish = () => {
      process.stdout.write(JSON.stringify({
        status: "ready",
        provider,
        user: { user_id: "u1", name: "ZUser" },
        model: provider + "/GLM-5.4",
        browserOpened: false,
      }) + "\\n");
      process.exit(0);
    };
    if (gateFile) {
      const timer = setInterval(() => {
        if (fs.existsSync(gateFile)) {
          clearInterval(timer);
          finish();
        }
      }, 25);
    } else {
      setTimeout(finish, 40);
    }
  }
} else if (args[0] === "logout") {
  if (process.env.FAKE_ZCODE_LOGOUT_FAIL === "1") {
    process.stderr.write("Error: System credential storage is unavailable.\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    status: "logged_out",
    provider: "zai",
    credentialsPath: "/tmp/credentials.json",
  }) + "\\n");
  process.exit(0);
}
`;

describe("provider-zcode auth helpers", () => {
  it("detects env credentials and resolves default auth method by domain", () => {
    assert.isFalse(hasZcodeEnvCredentials({}));
    assert.isTrue(hasZcodeEnvCredentials({ BIGMODEL_API_KEY: "bm-key" }));
    assert.isTrue(hasZcodeEnvCredentials({ ZAI_API_KEY: "zai-key" }));

    assert.strictEqual(resolveZcodeDefaultAuthMethodId(undefined), "bigmodel");
    assert.strictEqual(resolveZcodeDefaultAuthMethodId("bigmodel"), "bigmodel");
    assert.strictEqual(resolveZcodeDefaultAuthMethodId("zai"), "zai");
  });

  it("extracts and validates OAuth URLs, stdout status, and sanitizes stderr errors", () => {
    assert.strictEqual(
      normalizeZcodeAuthUrl("https://bigmodel.cn/login?appId=zcode&state=abc"),
      "https://bigmodel.cn/login?appId=zcode&state=abc",
    );
    assert.isUndefined(normalizeZcodeAuthUrl("javascript:alert(1)"));
    assert.strictEqual(
      extractZcodeAuthorizeUrl("  https://z.ai/login?state=xyz). "),
      "https://z.ai/login?state=xyz",
    );
    assert.isUndefined(extractZcodeAuthorizeUrl("Open this URL to sign in:"));

    assert.strictEqual(
      parseZcodeLoginStdoutStatus('{"status":"ready","provider":"bigmodel"}\n'),
      "ready",
    );
    assert.strictEqual(parseZcodeLoginStdoutStatus('{"status":"failed"}\n'), "error");
    assert.strictEqual(parseZcodeLoginStdoutStatus("plain text"), "unknown");

    const sanitized = sanitizeZcodeAuthError(
      [
        "Open this URL to sign in:",
        "https://bigmodel.cn/login?state=secret-state-token",
        "\u001b[31mError: Authorization timed out at https://bigmodel.cn/login?state=secret\u001b[0m",
        "    at Object.get (/zcode.cjs:10:5)",
      ].join("\n"),
      "Fallback error",
    );
    assert.strictEqual(sanitized, "Authorization timed out at [link]");
    assert.notInclude(sanitized, "secret");
  });
});

describe("makeZcodeAuth", () => {
  it.live(
    "lists methods, streams OAuth URL from zcode login --no-browser --json, and completes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const hostEnv = yield* HostProcess.Environment;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "zcode-auth-ok-" });
        const gateFile = pathService.join(tempDir, "complete.flag");
        const binaryPath = writeFakeCli({
          directory: tempDir,
          name: "zcode",
          source: FAKE_ZCODE_AUTH_CLI_SOURCE,
        });

        let signedInState: boolean | undefined;
        const controller = yield* makeZcodeAuth({
          instanceId: INSTANCE_ID,
          settings: decodeZcodeSettings({ enabled: true, binaryPath }),
          environment: {
            PATH: hostEnv.PATH,
            HOME: tempDir,
            ZCODE_DATA_BASE_DIR: tempDir,
            FAKE_ZCODE_GATE_FILE: gateFile,
          },
          homeDirectory: tempDir,
          cwd: tempDir,
          dataBaseDir: tempDir,
          defaultDomain: "bigmodel",
          onChanged: (signedIn) =>
            Effect.sync(() => {
              signedInState = signedIn;
            }),
        });

        const initial = yield* waitForPhase(
          controller.subscribe("client-1"),
          (state) => (state.methods?.length ?? 0) === 2,
        );
        assert.deepStrictEqual(
          initial.methods?.map((m) => m.id),
          ["bigmodel", "zai"],
        );
        assert.strictEqual(initial.credentialOwner, "provider");

        const started = yield* controller.start("client-1", Effect.void, "zai");
        assert.strictEqual(started.phase, "starting");

        const waiting = yield* waitForPhase(
          controller.subscribe("client-1"),
          (state) => state.phase === "waiting",
        );
        assert.strictEqual(
          waiting.authorizationUrl,
          "https://z.ai/login?appId=zcode&state=zai-123",
        );
        assert.deepStrictEqual(waiting.interaction, {
          type: "browser",
          id: `${started.flowId}:browser`,
          url: "https://z.ai/login?appId=zcode&state=zai-123",
          requiresConsent: false,
        });

        yield* fs.writeFileString(gateFile, "done");
        const succeeded = yield* waitForPhase(
          controller.subscribe("client-1"),
          (state) => state.phase === "succeeded",
        );
        assert.strictEqual(succeeded.phase, "succeeded");
        assert.strictEqual(signedInState, true);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("cancels an active login and terminates the child process cleanly", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const hostEnv = yield* HostProcess.Environment;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "zcode-auth-cancel-" });
      const pidFile = pathService.join(tempDir, "login.pid");
      const binaryPath = writeFakeCli({
        directory: tempDir,
        name: "zcode",
        source: FAKE_ZCODE_AUTH_CLI_SOURCE,
      });

      const controller = yield* makeZcodeAuth({
        instanceId: INSTANCE_ID,
        settings: decodeZcodeSettings({ enabled: true, binaryPath }),
        environment: {
          PATH: hostEnv.PATH,
          HOME: tempDir,
          ZCODE_DATA_BASE_DIR: tempDir,
          FAKE_ZCODE_LOGIN_MODE: "hang",
          FAKE_ZCODE_PID_FILE: pidFile,
        },
        homeDirectory: tempDir,
        cwd: tempDir,
        dataBaseDir: tempDir,
        onChanged: () => Effect.void,
      });

      const started = yield* controller.start("client-1");
      yield* waitForPhase(controller.subscribe("client-1"), (state) => state.phase === "waiting");

      const pid = Number((yield* fs.readFileString(pidFile)).trim());
      assert.isAbove(pid, 0);

      const cancelled = yield* controller.cancel("client-1", started.flowId!);
      assert.strictEqual(cancelled.phase, "cancelled");

      // Confirm child process is gone after cancellation.
      assert.isFalse(isPidAlive(pid));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "surfaces sanitized login failures, performs CLI logout, and blocks when env API key is set",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const hostEnv = yield* HostProcess.Environment;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "zcode-auth-err-" });
        const binaryPath = writeFakeCli({
          directory: tempDir,
          name: "zcode",
          source: FAKE_ZCODE_AUTH_CLI_SOURCE,
        });

        // 1. Failing login sanitizes URL from stderr error message
        const failingController = yield* makeZcodeAuth({
          instanceId: INSTANCE_ID,
          settings: decodeZcodeSettings({ enabled: true, binaryPath }),
          environment: {
            PATH: hostEnv.PATH,
            HOME: tempDir,
            ZCODE_DATA_BASE_DIR: tempDir,
            FAKE_ZCODE_LOGIN_MODE: "fail",
          },
          homeDirectory: tempDir,
          cwd: tempDir,
          dataBaseDir: tempDir,
          onChanged: () => Effect.void,
        });
        yield* failingController.start("client-1");
        const failed = yield* waitForPhase(
          failingController.subscribe("client-1"),
          (state) => state.phase === "failed",
        );
        assert.include(failed.message ?? "", "Authorization failed");
        assert.notInclude(failed.message ?? "", "https://");

        // 2. Successful logout via `zcode logout --json`
        let signedInState: boolean | undefined;
        const okController = yield* makeZcodeAuth({
          instanceId: INSTANCE_ID,
          settings: decodeZcodeSettings({ enabled: true, binaryPath }),
          environment: { PATH: hostEnv.PATH, HOME: tempDir, ZCODE_DATA_BASE_DIR: tempDir },
          homeDirectory: tempDir,
          cwd: tempDir,
          dataBaseDir: tempDir,
          onChanged: (signedIn) =>
            Effect.sync(() => {
              signedInState = signedIn;
            }),
        });
        const loggedOut = yield* okController.logout(Effect.void);
        assert.strictEqual(loggedOut.phase, "idle");
        assert.strictEqual(loggedOut.message, "Signed out of ZCode.");
        assert.strictEqual(signedInState, false);

        // 3. Env API key blocks browser login and logout
        const envKeyController = yield* makeZcodeAuth({
          instanceId: INSTANCE_ID,
          settings: decodeZcodeSettings({ enabled: true, binaryPath }),
          environment: {
            PATH: hostEnv.PATH,
            HOME: tempDir,
            ZCODE_DATA_BASE_DIR: tempDir,
            BIGMODEL_API_KEY: "bm-env-key",
          },
          homeDirectory: tempDir,
          cwd: tempDir,
          dataBaseDir: tempDir,
          onChanged: () => Effect.void,
        });
        yield* envKeyController.start("client-1");
        const blocked = yield* waitForPhase(
          envKeyController.subscribe("client-1"),
          (state) => state.phase === "failed",
        );
        assert.include(blocked.message ?? "", "BIGMODEL_API_KEY");

        const logoutExit = yield* envKeyController.logout(Effect.void).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(logoutExit));
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
