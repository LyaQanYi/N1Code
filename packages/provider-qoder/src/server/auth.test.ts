import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, ProviderSetupError, type ProviderAuthState } from "@n1code/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { QoderSettings } from "../settings.ts";
import {
  isQoderAlreadyLoggedInOutput,
  makeQoderAuth,
  parseQoderLoginUrl,
  resolveQoderCredentialFilePath,
} from "./auth.ts";
import { checkQoderProviderStatus } from "./status.ts";

const INSTANCE_ID = ProviderInstanceId.make("qoder-test");
const isSetupError = Schema.is(ProviderSetupError);
const encoder = new TextEncoder();

const GLOBAL_SETTINGS: QoderSettings = {
  enabled: true,
  edition: "global",
  binaryPath: "",
  configDir: "",
  launchArgs: "",
  customModels: [],
};

const CN_SETTINGS: QoderSettings = {
  ...GLOBAL_SETTINGS,
  edition: "cn",
};

const testServicesLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

function makeSimpleProcessHandle(input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}) {
  const toStream = (value: string | undefined) =>
    value && value.length > 0 ? Stream.succeed(encoder.encode(value)) : Stream.empty;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(903_001),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
    exitStatus: Effect.succeed({
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(input.exitCode ?? 0),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: toStream(input.stdout),
    stderr: toStream(input.stderr),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function awaitPhase(
  subscribe: (owner: string) => Stream.Stream<ProviderAuthState>,
  phase: ProviderAuthState["phase"],
  owner = "owner",
) {
  return subscribe(owner).pipe(
    Stream.filter((state) => state.phase === phase),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
}

describe("provider-qoder auth URL parsing and credential path resolution", () => {
  it("extracts Global and CN OAuth URLs from qodercli login output and strips ANSI", () => {
    const globalOutput = [
      "Starting browser login...",
      "",
      "Please open the following URL in your browser to sign in:",
      "",
      "  \u001b[36mhttps://qoder.com/device/selectAccounts?sourceType=CLI&challenge=abc123&nonce=xyz\u001b[0m",
      "",
      "Waiting for browser authorization...",
    ].join("\n");

    assert.equal(
      parseQoderLoginUrl(globalOutput),
      "https://qoder.com/device/selectAccounts?sourceType=CLI&challenge=abc123&nonce=xyz",
    );

    const cnOutput =
      "Open https://qoder.cn/device/selectAccounts?sourceType=CLI&nonce=cn123. Waiting...";
    assert.equal(
      parseQoderLoginUrl(cnOutput),
      "https://qoder.cn/device/selectAccounts?sourceType=CLI&nonce=cn123",
    );

    assert.isUndefined(parseQoderLoginUrl("Open javascript:alert(1)"));
    assert.isTrue(isQoderAlreadyLoggedInOutput("Already logged in as LyaQanYi."));
  });

  it.effect(
    "resolves credential file paths for Global, CN, custom configDir, and non-prod env",
    () =>
      Effect.gen(function* () {
        const pathService = yield* Path.Path;
        assert.equal(
          resolveQoderCredentialFilePath({
            settings: GLOBAL_SETTINGS,
            environment: { HOME: "/home/alice" },
            homeDirectory: "/home/alice",
            pathService,
          }),
          pathService.join("/home/alice", ".qoder", ".auth", "user"),
        );

        assert.equal(
          resolveQoderCredentialFilePath({
            settings: CN_SETTINGS,
            environment: { HOME: "/home/alice" },
            homeDirectory: "/home/alice",
            pathService,
          }),
          pathService.join("/home/alice", ".qoder-cn", ".auth", "user"),
        );

        assert.equal(
          resolveQoderCredentialFilePath({
            settings: { ...CN_SETTINGS, configDir: "~/custom-qoder-cn" },
            environment: { HOME: "/home/alice", QODERCN_ENV: "staging" },
            homeDirectory: "/home/alice",
            pathService,
          }),
          pathService.join("/home/alice", "custom-qoder-cn", ".auth", "user.staging"),
        );
      }).pipe(Effect.provide(testServicesLayer)),
  );
});

describe("makeQoderAuth", () => {
  it.effect(
    "spawns qodercli login for Global and qoderclicn login for CN with BROWSER suppression",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "qoder-auth-test-" });
        const seenCommands: Array<{
          readonly command: string;
          readonly args: ReadonlyArray<string>;
          readonly browserEnv: string | undefined;
        }> = [];
        const changed: boolean[] = [];

        const makeLoginSpawner = (url: string, releaseExit: Deferred.Deferred<void>) =>
          ChildProcessSpawner.make((command) => {
            if (!ChildProcess.isStandardCommand(command))
              return Effect.die("Expected standard command");
            const browserRaw = command.options.env?.BROWSER;
            seenCommands.push({
              command: command.command,
              args: command.args.map((arg) => (typeof arg === "string" ? arg : String(arg))),
              browserEnv: typeof browserRaw === "string" ? browserRaw : undefined,
            });
            return Effect.gen(function* () {
              const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
              const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
              yield* Queue.offer(
                stdout,
                encoder.encode(
                  `Starting browser login...\n\nPlease open the following URL:\n  ${url}\nWaiting...\n`,
                ),
              );
              yield* Deferred.await(releaseExit).pipe(
                Effect.andThen(Queue.end(stdout)),
                Effect.andThen(Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(0))),
                Effect.forkChild,
              );

              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(903_100),
                exitCode: Deferred.await(exitDeferred),
                exitStatus: Deferred.await(exitDeferred).pipe(
                  Effect.map((code) => ({ _tag: "Exited" as const, code })),
                ),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.fromQueue(stdout),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              });
            });
          });

        const releaseGlobal = yield* Deferred.make<void>();
        const globalAuth = yield* makeQoderAuth({
          instanceId: INSTANCE_ID,
          settings: { ...GLOBAL_SETTINGS, configDir: tempDir },
          environment: {},
          cwd: tempDir,
          credentialBindingKey: "qoder:edition:global",
          onChanged: (signedIn) =>
            Effect.sync(() => {
              changed.push(signedIn);
            }),
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            makeLoginSpawner(
              "https://qoder.com/device/selectAccounts?nonce=global-1",
              releaseGlobal,
            ),
          ),
        );

        const waitingFiber = yield* awaitPhase(globalAuth.controller.subscribe, "waiting").pipe(
          Effect.forkChild,
        );
        const succeededFiber = yield* awaitPhase(globalAuth.controller.subscribe, "succeeded").pipe(
          Effect.forkChild,
        );
        yield* globalAuth.controller.start("owner");
        const waiting = yield* Fiber.join(waitingFiber);
        assert.deepEqual(waiting.interaction, {
          type: "browser",
          id: waiting.flowId!,
          url: "https://qoder.com/device/selectAccounts?nonce=global-1",
          requiresConsent: false,
        });
        yield* Deferred.succeed(releaseGlobal, undefined);
        yield* Fiber.join(succeededFiber);
        assert.equal(seenCommands[0]?.command, "qodercli");
        assert.deepEqual(seenCommands[0]?.args, ["--config-dir", tempDir, "login"]);
        assert.equal(seenCommands[0]?.browserEnv, "www-browser");

        // CN edition uses qoderclicn and qoder.cn URL.
        const releaseCn = yield* Deferred.make<void>();
        const cnAuth = yield* makeQoderAuth({
          instanceId: INSTANCE_ID,
          settings: { ...CN_SETTINGS, configDir: tempDir },
          environment: {},
          cwd: tempDir,
          credentialBindingKey: "qoder:edition:cn",
          onChanged: (signedIn) =>
            Effect.sync(() => {
              changed.push(signedIn);
            }),
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            makeLoginSpawner("https://qoder.cn/device/selectAccounts?nonce=cn-1", releaseCn),
          ),
        );
        const cnWaiting = yield* awaitPhase(cnAuth.controller.subscribe, "waiting").pipe(
          Effect.forkChild,
        );
        const cnDone = yield* awaitPhase(cnAuth.controller.subscribe, "succeeded").pipe(
          Effect.forkChild,
        );
        yield* cnAuth.controller.start("owner");
        const cnWaitState = yield* Fiber.join(cnWaiting);
        assert.equal(
          cnWaitState.authorizationUrl,
          "https://qoder.cn/device/selectAccounts?nonce=cn-1",
        );
        yield* Deferred.succeed(releaseCn, undefined);
        yield* Fiber.join(cnDone);
        assert.equal(seenCommands[1]?.command, "qoderclicn");
        assert.deepEqual(seenCommands[1]?.args, ["--config-dir", tempDir, "login"]);
        assert.deepEqual(changed, [true, true]);
      }).pipe(Effect.scoped, Effect.provide(testServicesLayer)),
  );

  it.effect("cancels login cleanly, kills child process, and restores backed-up credential", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "qoder-cancel-test-" });
      const authDir = pathService.join(tempDir, ".auth");
      const credPath = pathService.join(authDir, "user");
      yield* fs.makeDirectory(authDir, { recursive: true });
      yield* fs.writeFileString(credPath, "existing-encrypted-credential");

      const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      let killed = false;
      let onChangedCalled = false;

      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(903_200),
            exitCode: Deferred.await(exitDeferred),
            exitStatus: Deferred.await(exitDeferred).pipe(
              Effect.map((code) => ({ _tag: "Exited" as const, code })),
            ),
            isRunning: Effect.succeed(true),
            kill: () =>
              Effect.sync(() => {
                killed = true;
              }),
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.fromQueue(stdout),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );

      const auth = yield* makeQoderAuth({
        instanceId: INSTANCE_ID,
        settings: { ...GLOBAL_SETTINGS, configDir: tempDir },
        environment: {},
        cwd: tempDir,
        credentialBindingKey: "qoder:edition:global",
        onChanged: () =>
          Effect.sync(() => {
            onChangedCalled = true;
          }),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const waitingFiber = yield* awaitPhase(auth.controller.subscribe, "waiting").pipe(
        Effect.forkChild,
      );
      const started = yield* auth.controller.start("owner");
      yield* Queue.offer(
        stdout,
        encoder.encode("https://qoder.com/device/selectAccounts?nonce=cancel-1\n"),
      );
      yield* Fiber.join(waitingFiber);

      // Existing credential should have been temporarily parked while login runs.
      assert.isFalse(yield* fs.exists(credPath));

      const cancelled = yield* auth.controller.cancel("owner", started.flowId!);
      assert.equal(cancelled.phase, "cancelled");
      assert.isTrue(killed);
      assert.isFalse(onChangedCalled);

      // After cancellation, original credential must be restored.
      assert.isTrue(yield* fs.exists(credPath));
      assert.equal(yield* fs.readFileString(credPath), "existing-encrypted-credential");
    }).pipe(Effect.scoped, Effect.provide(testServicesLayer)),
  );

  it.effect("handles login failure safely and clears cached credentials on logout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "qoder-logout-test-" });
      const authDir = pathService.join(tempDir, ".auth");
      const credPath = pathService.join(authDir, "user");
      yield* fs.makeDirectory(authDir, { recursive: true });
      yield* fs.writeFileString(credPath, "cached-user-token");

      const changed: boolean[] = [];
      const failingSpawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          makeSimpleProcessHandle({
            stdout: "https://qoder.com/device/selectAccounts?nonce=secret-nonce\n",
            stderr: "Login failed: timed out waiting for browser\n",
            exitCode: 1,
          }),
        ),
      );

      const auth = yield* makeQoderAuth({
        instanceId: INSTANCE_ID,
        settings: { ...GLOBAL_SETTINGS, configDir: tempDir },
        environment: {},
        cwd: tempDir,
        credentialBindingKey: "qoder:edition:global",
        onChanged: (signedIn) =>
          Effect.sync(() => {
            changed.push(signedIn);
          }),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, failingSpawner));

      const failedFiber = yield* awaitPhase(auth.controller.subscribe, "failed").pipe(
        Effect.forkChild,
      );
      yield* auth.controller.start("owner");
      const failed = yield* Fiber.join(failedFiber);
      assert.include(failed.message ?? "", "timed out");
      assert.notInclude(failed.message ?? "", "secret-nonce");
      // Existing credential should still be preserved after failed login.
      assert.isTrue(yield* fs.exists(credPath));

      // Logout deletes the cached credential file and refreshes status.
      const loggedOut = yield* auth.controller.logout(Effect.void);
      assert.equal(loggedOut.phase, "idle");
      assert.equal(loggedOut.message, "Signed out of Qoder.");
      assert.isFalse(yield* fs.exists(credPath));
      assert.deepEqual(changed, [false]);

      // Idempotent second logout succeeds when credential file is already absent.
      const loggedOutAgain = yield* auth.controller.logout(Effect.void);
      assert.equal(loggedOutAgain.phase, "idle");

      // PAT env rejects browser login and logout.
      const patAuth = yield* makeQoderAuth({
        instanceId: INSTANCE_ID,
        settings: { ...CN_SETTINGS, configDir: tempDir },
        environment: { QODERCN_PERSONAL_ACCESS_TOKEN: "pat-secret" },
        cwd: tempDir,
        credentialBindingKey: "qoder:edition:cn",
        onChanged: () => Effect.void,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, failingSpawner));
      assert.isTrue(patAuth.usesApiKey);

      const patFailed = yield* awaitPhase(patAuth.controller.subscribe, "failed").pipe(
        Effect.forkChild,
      );
      yield* patAuth.controller.start("owner");
      const patState = yield* Fiber.join(patFailed);
      assert.include(patState.message ?? "", "QODERCN_PERSONAL_ACCESS_TOKEN");

      const patLogout = yield* patAuth.controller.logout(Effect.void).pipe(Effect.result);
      assert.equal(patLogout._tag, "Failure");
      if (patLogout._tag === "Failure") {
        assert.isTrue(isSetupError(patLogout.failure));
      }
    }).pipe(Effect.scoped, Effect.provide(testServicesLayer)),
  );
});

describe("Qoder provider setup.canAuthenticate toggling", () => {
  it.effect(
    "toggles setup.canAuthenticate and auth.canLogout based on install status and PAT env",
    () =>
      Effect.gen(function* () {
        const installedSpawner = ChildProcessSpawner.make((command) => {
          const args = ChildProcess.isStandardCommand(command) ? command.args : [];
          if (args.includes("--version")) {
            return Effect.succeed(makeSimpleProcessHandle({ stdout: "1.1.108\n" }));
          }
          if (args.includes("status")) {
            return Effect.succeed(
              makeSimpleProcessHandle({ stdout: JSON.stringify({ logged_in: false }) }),
            );
          }
          return Effect.succeed(makeSimpleProcessHandle({ exitCode: 1 }));
        });

        const noPat = yield* checkQoderProviderStatus(GLOBAL_SETTINGS, {}).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, installedSpawner),
        );
        assert.deepEqual(noPat.setup, { canAuthenticate: true, canInstall: false });
        assert.equal(noPat.auth.canLogout, true);

        const withPat = yield* checkQoderProviderStatus(GLOBAL_SETTINGS, {
          QODER_PERSONAL_ACCESS_TOKEN: "pat-global",
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, installedSpawner));
        assert.deepEqual(withPat.setup, { canAuthenticate: false, canInstall: false });
        assert.equal(withPat.auth.canLogout, false);

        const missingSpawner = ChildProcessSpawner.make(() =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
            }),
          ),
        );
        const missingBinary = yield* checkQoderProviderStatus(CN_SETTINGS, {}).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, missingSpawner),
        );
        assert.equal(missingBinary.installed, false);
        assert.deepEqual(missingBinary.setup, { canAuthenticate: false, canInstall: false });
        assert.equal(missingBinary.auth.canLogout, false);
      }).pipe(Effect.provide(testServicesLayer)),
  );
});
