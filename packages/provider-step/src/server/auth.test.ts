import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, ProviderSetupError, type ProviderAuthState } from "@n1code/contracts";
import * as PtyAdapter from "@n1code/shared/PtyAdapter";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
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

import type { StepSettings } from "../settings.ts";
import {
  isStepLoginMenuPrompt,
  isStepPlanRequiredPrompt,
  makeStepAuth,
  parseStepLoginInteraction,
  STEP_AUTH_METHOD_CN,
  STEP_AUTH_METHOD_OVERSEA,
} from "./auth.ts";
import { checkStepProviderStatus } from "./status.ts";

const INSTANCE_ID = ProviderInstanceId.make("step-test");
const isSetupError = Schema.is(ProviderSetupError);
const encoder = new TextEncoder();

const BASE_SETTINGS: StepSettings = {
  enabled: true,
  binaryPath: "/usr/local/bin/step",
  launchArgs: "",
  customModels: [],
};

const testServicesLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

interface FakePtyHarness {
  readonly adapter: PtyAdapter.PtyAdapter["Service"];
  readonly spawned: Array<{
    readonly shell: string;
    readonly args: ReadonlyArray<string>;
    readonly env: NodeJS.ProcessEnv;
  }>;
  readonly writes: Array<string>;
  readonly awaitSpawn: Effect.Effect<{
    readonly shell: string;
    readonly args: ReadonlyArray<string>;
    readonly env: NodeJS.ProcessEnv;
  }>;
  readonly awaitWrite: Effect.Effect<string>;
  readonly emitData: (chunk: string) => void;
  readonly emitExit: (exitCode: number) => void;
  readonly wasKilled: () => boolean;
}

const makeFakePtyHarness = Effect.gen(function* () {
  const spawned: FakePtyHarness["spawned"] = [];
  const writes: string[] = [];
  const spawnQueue = yield* Queue.unbounded<FakePtyHarness["spawned"][number]>();
  const writeQueue = yield* Queue.unbounded<string>();
  const dataListeners = new Set<(data: string) => void>();
  const exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
  let killed = false;

  const ptyProcess: PtyAdapter.PtyProcess = {
    pid: 901_234,
    write: (data) => {
      const text = typeof data === "string" ? data : data.toString("utf8");
      writes.push(text);
      Queue.offerUnsafe(writeQueue, text);
    },
    resize: () => {},
    kill: () => {
      killed = true;
    },
    onData: (cb) => {
      dataListeners.add(cb);
      return () => {
        dataListeners.delete(cb);
      };
    },
    onExit: (cb) => {
      exitListeners.add(cb);
      return () => {
        exitListeners.delete(cb);
      };
    },
  };

  const adapter = PtyAdapter.PtyAdapter.of({
    spawn: (input) =>
      Effect.sync(() => {
        const record = {
          shell: input.shell,
          args: input.args ?? [],
          env: input.env,
        };
        spawned.push(record);
        Queue.offerUnsafe(spawnQueue, record);
        return ptyProcess;
      }),
  });

  return {
    adapter,
    spawned,
    writes,
    awaitSpawn: Queue.take(spawnQueue),
    awaitWrite: Queue.take(writeQueue),
    emitData: (chunk) => {
      for (const listener of dataListeners) listener(chunk);
    },
    emitExit: (exitCode) => {
      for (const listener of exitListeners) listener({ exitCode, signal: null });
    },
    wasKilled: () => killed,
  } satisfies FakePtyHarness;
});

function makeSimpleProcessHandle(input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}) {
  const toStream = (value: string | undefined) =>
    value && value.length > 0 ? Stream.succeed(encoder.encode(value)) : Stream.empty;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(902_001),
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

describe("provider-step auth URL and terminal output parsing", () => {
  it("ignores onboarding menu links (including truncated URLs) until browser login screen renders", () => {
    const menuOutput = [
      "\u001b[36mSign in to use Step Plan, or connect an API key for usage-based billing\u001b[0m",
      "",
      "Select a login method:",
      "→ 1. Step Plan (https://platform.stepfun.com/step-plan)",
      "  2. Step Plan Oversea (https://platform.stepfun.ai/step-plan)",
      "  3. Step Platform (API key · https://platform.stepfun.com/interface-key)",
      "  4. Step Platform Oversea (API key · https://platform.stepfun.ai/interface-",
    ].join("\r\n");

    assert.isTrue(isStepLoginMenuPrompt(menuOutput));
    assert.isUndefined(parseStepLoginInteraction(menuOutput));
  });

  it("extracts wrapped cli-login-remote URLs with ANSI escapes after Continue sign-in banner", () => {
    const wrappedOutput = [
      "Select a login method:",
      "→ 1. Step Plan (https://platform.stepfun.com/step-plan)",
      "Continue sign-in in your browser:",
      "",
      "\u001b[36mhttps://platform.stepfun.com/cli-login-remote?flow_id=3f88c51b3f2eeb9efe9e01f189",
      "99fefd\u001b[0m",
      "",
      "If the browser does not open here, copy this URL into a browser on any device.",
      "  Esc cancel",
    ].join("\r\n");

    assert.deepEqual(parseStepLoginInteraction(wrappedOutput), {
      kind: "browser",
      url: "https://platform.stepfun.com/cli-login-remote?flow_id=3f88c51b3f2eeb9efe9e01f18999fefd",
    });
  });

  it("extracts deviceCode interaction when user code is emitted alongside a URL", () => {
    const deviceOutput = [
      "Open https://platform.stepfun.ai/device/verify in your browser.",
      "Enter code: ABCD-EF12",
    ].join("\n");

    assert.deepEqual(parseStepLoginInteraction(deviceOutput), {
      kind: "deviceCode",
      url: "https://platform.stepfun.ai/device/verify",
      userCode: "ABCD-EF12",
    });
  });

  it("detects plan-required prompt and rejects non-HTTP URLs", () => {
    assert.isTrue(
      isStepPlanRequiredPrompt("No active Step Plan subscription or usable top-up credits."),
    );
    assert.isUndefined(parseStepLoginInteraction("Open javascript:alert(1) to continue"));
  });
});

describe("makeStepAuth", () => {
  it.effect("completes PTY browser sign-in for CN and Oversea methods and refreshes state", () =>
    Effect.gen(function* () {
      const pty = yield* makeFakePtyHarness;
      const changedCalls: boolean[] = [];

      const auth = yield* makeStepAuth({
        instanceId: INSTANCE_ID,
        settings: BASE_SETTINGS,
        environment: {},
        cwd: "/tmp",
        credentialBindingKey: "step",
        onChanged: (signedIn) =>
          Effect.sync(() => {
            changedCalls.push(signedIn);
          }),
      }).pipe(
        Effect.provideService(PtyAdapter.PtyAdapter, pty.adapter),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("unexpected direct spawn")),
        ),
      );

      // Default method: step_plan (CN) -> selects "1"
      const waitingFiber = yield* awaitPhase(auth.controller.subscribe, "waiting").pipe(
        Effect.forkChild,
      );
      const succeededFiber = yield* awaitPhase(auth.controller.subscribe, "succeeded").pipe(
        Effect.forkChild,
      );

      yield* auth.controller.start("owner", Effect.void, STEP_AUTH_METHOD_CN);
      const firstSpawn = yield* pty.awaitSpawn;
      assert.equal(firstSpawn.shell, "/usr/local/bin/step");
      assert.deepEqual(firstSpawn.args, ["login", "--no-browser"]);

      pty.emitData(
        "Select a login method:\r\n1. Step Plan (https://platform.stepfun.com/step-plan)\r\n",
      );
      assert.equal(yield* pty.awaitWrite, "1");

      pty.emitData(
        "Continue sign-in in your browser:\r\nhttps://platform.stepfun.com/cli-login-remote?flow_id=abcdef123456\r\n",
      );
      const waiting = yield* Fiber.join(waitingFiber);
      assert.deepEqual(waiting.interaction, {
        type: "browser",
        id: waiting.flowId!,
        url: "https://platform.stepfun.com/cli-login-remote?flow_id=abcdef123456",
        requiresConsent: false,
      });

      pty.emitExit(0);
      const succeeded = yield* Fiber.join(succeededFiber);
      assert.equal(succeeded.phase, "succeeded");
      assert.deepEqual(changedCalls, [true]);

      // Second sign-in using Oversea method -> selects "2"
      const overseaSucceeded = yield* awaitPhase(auth.controller.subscribe, "succeeded").pipe(
        Effect.forkChild,
      );
      yield* auth.controller.start("owner", Effect.void, STEP_AUTH_METHOD_OVERSEA);
      yield* pty.awaitSpawn;
      pty.emitData("Select a login method:\r\n");
      assert.equal(yield* pty.awaitWrite, "2");
      pty.emitData(
        "Continue sign-in in your browser:\r\nhttps://platform.stepfun.ai/cli-login-remote?flow_id=oversea999\r\n",
      );
      pty.emitExit(0);
      yield* Fiber.join(overseaSucceeded);
      assert.deepEqual(changedCalls, [true, true]);
    }).pipe(Effect.scoped, Effect.provide(testServicesLayer)),
  );

  it.effect("supports bundled step.js launch target via node prefixArgs", () =>
    Effect.gen(function* () {
      const pty = yield* makeFakePtyHarness;
      const auth = yield* makeStepAuth({
        instanceId: INSTANCE_ID,
        settings: {
          ...BASE_SETTINGS,
          binaryPath: "/Applications/StepCode.app/Contents/Resources/bundle/step.js",
        },
        environment: { PATH: "/usr/bin:/bin" },
        cwd: "/tmp",
        credentialBindingKey: "step",
        onChanged: () => Effect.void,
      }).pipe(
        Effect.provideService(PtyAdapter.PtyAdapter, pty.adapter),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("unexpected direct spawn")),
        ),
      );

      const doneFiber = yield* awaitPhase(auth.controller.subscribe, "succeeded").pipe(
        Effect.forkChild,
      );
      yield* auth.controller.start("owner");
      const spawn = yield* pty.awaitSpawn;
      assert.deepEqual(spawn.args, [
        "/Applications/StepCode.app/Contents/Resources/bundle/step.js",
        "login",
        "--no-browser",
      ]);
      pty.emitData("https://platform.stepfun.com/cli-login-remote?flow_id=bundled001\n");
      pty.emitExit(0);
      yield* Fiber.join(doneFiber);
    }).pipe(Effect.scoped, Effect.provide(testServicesLayer)),
  );

  it.effect(
    "cancels active PTY login and terminates child process without refreshing snapshot",
    () =>
      Effect.gen(function* () {
        const pty = yield* makeFakePtyHarness;
        let onChangedCalled = false;
        const auth = yield* makeStepAuth({
          instanceId: INSTANCE_ID,
          settings: BASE_SETTINGS,
          environment: {},
          cwd: "/tmp",
          credentialBindingKey: "step",
          onChanged: () =>
            Effect.sync(() => {
              onChangedCalled = true;
            }),
        }).pipe(
          Effect.provideService(PtyAdapter.PtyAdapter, pty.adapter),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.die("unexpected direct spawn")),
          ),
        );

        const waitingFiber = yield* awaitPhase(auth.controller.subscribe, "waiting").pipe(
          Effect.forkChild,
        );
        const started = yield* auth.controller.start("owner");
        yield* pty.awaitSpawn;
        pty.emitData(
          "Continue sign-in in your browser:\r\nhttps://platform.stepfun.com/cli-login-remote?flow_id=cancel001\r\n",
        );
        yield* Fiber.join(waitingFiber);

        const cancelled = yield* auth.controller.cancel("owner", started.flowId!);
        assert.equal(cancelled.phase, "cancelled");
        assert.isTrue(pty.wasKilled());
        assert.isFalse(onChangedCalled);
      }).pipe(Effect.scoped, Effect.provide(testServicesLayer)),
  );

  it.effect(
    "falls back to ChildProcessSpawner when PtyAdapter is absent and cleans up on cancel",
    () =>
      Effect.gen(function* () {
        const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        let killed = false;

        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(902_777),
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

        const auth = yield* makeStepAuth({
          instanceId: INSTANCE_ID,
          settings: BASE_SETTINGS,
          environment: {},
          cwd: "/tmp",
          credentialBindingKey: "step",
          onChanged: () => Effect.void,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const waitingFiber = yield* awaitPhase(auth.controller.subscribe, "waiting").pipe(
          Effect.forkChild,
        );
        const started = yield* auth.controller.start("owner");
        yield* Queue.offer(
          stdout,
          encoder.encode(
            "Visit https://platform.stepfun.com/cli-login-remote?flow_id=subproc123\n",
          ),
        );
        const waiting = yield* Fiber.join(waitingFiber);
        assert.equal(
          waiting.authorizationUrl,
          "https://platform.stepfun.com/cli-login-remote?flow_id=subproc123",
        );

        yield* auth.controller.cancel("owner", started.flowId!);
        assert.isTrue(killed);
      }).pipe(Effect.scoped, Effect.provide(testServicesLayer)),
  );

  it.effect("fails safely when Step Plan subscription is missing or STEP_API_KEY is set", () =>
    Effect.gen(function* () {
      const pty = yield* makeFakePtyHarness;
      const auth = yield* makeStepAuth({
        instanceId: INSTANCE_ID,
        settings: BASE_SETTINGS,
        environment: {},
        cwd: "/tmp",
        credentialBindingKey: "step",
        onChanged: () => Effect.void,
      }).pipe(
        Effect.provideService(PtyAdapter.PtyAdapter, pty.adapter),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("unexpected")),
        ),
      );

      const failedFiber = yield* awaitPhase(auth.controller.subscribe, "failed").pipe(
        Effect.forkChild,
      );
      yield* auth.controller.start("owner");
      yield* pty.awaitSpawn;
      pty.emitData("No active Step Plan subscription or usable top-up credits.\r\n");
      assert.equal(yield* pty.awaitWrite, "q");
      pty.emitExit(1);
      const failed = yield* Fiber.join(failedFiber);
      assert.include(failed.message ?? "", "Step Plan");
      assert.notInclude(failed.message ?? "", "flow_id=");

      // With STEP_API_KEY configured, login and logout are rejected.
      const apiKeyAuth = yield* makeStepAuth({
        instanceId: INSTANCE_ID,
        settings: BASE_SETTINGS,
        environment: { STEP_API_KEY: "sk-step-secret" },
        cwd: "/tmp",
        credentialBindingKey: "step",
        onChanged: () => Effect.void,
      }).pipe(
        Effect.provideService(PtyAdapter.PtyAdapter, pty.adapter),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("unexpected")),
        ),
      );
      assert.isTrue(apiKeyAuth.usesApiKey);

      const apiKeyFailed = yield* awaitPhase(apiKeyAuth.controller.subscribe, "failed").pipe(
        Effect.forkChild,
      );
      yield* apiKeyAuth.controller.start("owner");
      const apiKeyFailureState = yield* Fiber.join(apiKeyFailed);
      assert.include(apiKeyFailureState.message ?? "", "STEP_API_KEY");

      const logoutResult = yield* apiKeyAuth.controller.logout(Effect.void).pipe(Effect.result);
      assert.equal(logoutResult._tag, "Failure");
    }).pipe(Effect.scoped, Effect.provide(testServicesLayer)),
  );

  it.effect("runs step logout, refreshes state, and reports logout errors cleanly", () =>
    Effect.gen(function* () {
      const seenArgs: Array<ReadonlyArray<string>> = [];
      const changed: boolean[] = [];
      let nextLogout = { stdout: "Signed out of Step.\n", stderr: "", exitCode: 0 };

      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command))
          return Effect.die("Expected standard command");
        seenArgs.push(command.args.map((arg) => (typeof arg === "string" ? arg : String(arg))));
        return Effect.succeed(makeSimpleProcessHandle(nextLogout));
      });

      const auth = yield* makeStepAuth({
        instanceId: INSTANCE_ID,
        settings: BASE_SETTINGS,
        environment: {},
        cwd: "/tmp",
        credentialBindingKey: "step",
        onChanged: (signedIn) =>
          Effect.sync(() => {
            changed.push(signedIn);
          }),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const state = yield* auth.controller.logout(Effect.void);
      assert.equal(state.phase, "idle");
      assert.equal(state.message, "Signed out of Step Code.");
      assert.deepEqual(seenArgs, [["logout"]]);
      assert.deepEqual(changed, [false]);

      nextLogout = { stdout: "", stderr: "permission denied", exitCode: 1 };
      const failExit = yield* auth.controller.logout(Effect.void).pipe(Effect.result);
      assert.equal(failExit._tag, "Failure");
      if (failExit._tag === "Failure") {
        assert.isTrue(isSetupError(failExit.failure));
      }
    }).pipe(Effect.scoped, Effect.provide(testServicesLayer)),
  );
});

describe("Step provider setup.canAuthenticate toggling", () => {
  it.effect(
    "toggles setup.canAuthenticate and auth.canLogout based on install status and STEP_API_KEY",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "step-status-setup-" });
        const fakeHttpClient = HttpClient.make(() => Effect.die("unexpected http"));

        const installedSpawner = ChildProcessSpawner.make((command) => {
          const args = ChildProcess.isStandardCommand(command) ? command.args : [];
          if (args.includes("--version")) {
            return Effect.succeed(makeSimpleProcessHandle({ stdout: "1.2.3\n" }));
          }
          if (args.includes("auth") && args.includes("check")) {
            return Effect.succeed(makeSimpleProcessHandle({ stdout: '{"status":"missing"}\n' }));
          }
          return Effect.succeed(makeSimpleProcessHandle({ exitCode: 1 }));
        });

        const noApiKey = yield* checkStepProviderStatus(
          BASE_SETTINGS,
          { HOME: tempHome },
          tempHome,
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, installedSpawner),
          Effect.provideService(HttpClient.HttpClient, fakeHttpClient),
        );
        assert.deepEqual(noApiKey.setup, { canAuthenticate: true, canInstall: false });
        assert.equal(noApiKey.auth.canLogout, true);

        const withApiKey = yield* checkStepProviderStatus(
          BASE_SETTINGS,
          { HOME: tempHome, STEP_API_KEY: "sk-test" },
          tempHome,
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, installedSpawner),
          Effect.provideService(HttpClient.HttpClient, fakeHttpClient),
        );
        assert.deepEqual(withApiKey.setup, { canAuthenticate: false, canInstall: false });
        assert.equal(withApiKey.auth.canLogout, false);

        const missingSpawner = ChildProcessSpawner.make(() =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
            }),
          ),
        );
        const missingBinary = yield* checkStepProviderStatus(
          { ...BASE_SETTINGS, binaryPath: pathService.join(tempHome, "missing-step") },
          { HOME: tempHome },
          tempHome,
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, missingSpawner),
          Effect.provideService(HttpClient.HttpClient, fakeHttpClient),
        );
        assert.equal(missingBinary.installed, false);
        assert.deepEqual(missingBinary.setup, { canAuthenticate: false, canInstall: false });
        assert.equal(missingBinary.auth.canLogout, false);
      }).pipe(Effect.scoped, Effect.provide(testServicesLayer)),
  );
});
