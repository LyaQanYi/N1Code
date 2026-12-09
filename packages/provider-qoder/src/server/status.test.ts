import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@n1code/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { QoderSettings } from "../settings.ts";
import {
  checkQoderProviderStatus,
  discoverQoderCommandsForCwd,
  makePendingQoderProvider,
} from "./status.ts";
import { makeQoderTextGeneration } from "./textGeneration.ts";

const encoder = new TextEncoder();
const decodeJson = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const BASE_SETTINGS: QoderSettings = {
  enabled: true,
  edition: "global",
  binaryPath: "",
  configDir: "",
  launchArgs: "",
  customModels: [],
};

const CN_SETTINGS: QoderSettings = {
  ...BASE_SETTINGS,
  edition: "cn",
};

const BROKEN_ADVISORY = {
  status: "broken",
  message: null,
  recommendedVersion: null,
  recommendedRange: ">=1.2.0",
} as const;

function processHandle(input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly answered?: Effect.Effect<void>;
}) {
  const answered = input.answered ?? Effect.void;
  const bytes = (value: string | undefined) =>
    value === undefined || value.length === 0
      ? Stream.empty
      : Stream.succeed(encoder.encode(value));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_002),
    exitCode: Effect.as(answered, ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
    exitStatus: Effect.as(answered, {
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(input.exitCode ?? 0),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.unwrap(Effect.as(answered, bytes(input.stdout))),
    stderr: bytes(input.stderr),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeFakeDaemonHandle(options: {
  readonly models?: ReadonlyArray<unknown>;
  readonly commands?: ReadonlyArray<unknown>;
  readonly skills?: ReadonlyArray<unknown>;
  readonly account?: Record<string, unknown>;
  readonly usageInfo?: unknown;
  readonly usageError?: string;
  readonly onAuth?: (auth: unknown) => void;
}) {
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
          if (msg["type"] !== "control_request") continue;
          const requestId = String(msg["request_id"]);
          const req = (msg["request"] as Record<string, unknown> | undefined) ?? {};
          if (req["type"] === "daemon.initialize") {
            options.onAuth?.(req["auth"]);
            yield* push({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: requestId,
                response: {
                  daemon_protocol_version: 2,
                  daemon_version: "1.1.106",
                  capabilities: ["multi_session_v2"],
                },
              },
            });
          } else if (req["type"] === "daemon.open_session") {
            yield* push({
              type: "control_response",
              session_id: "probe-session-1",
              response: { subtype: "success", request_id: requestId },
            });
          } else if (req["type"] === "initialize") {
            yield* push({
              type: "control_response",
              session_id: "probe-session-1",
              response: {
                subtype: "success",
                request_id: requestId,
                response: {
                  models: options.models ?? [
                    {
                      value: "auto",
                      displayName: "Auto",
                      isDefault: true,
                      isEnabled: true,
                      availableContextWindows: [200_000, 400_000, 1_000_000],
                      defaultContextWindow: 200_000,
                    },
                    {
                      value: "ultimate",
                      displayName: "Ultimate",
                      isEnabled: true,
                      isReasoning: true,
                      efforts: ["xhigh", "high", "low", "max", "medium"],
                      defaultEffort: "high",
                      availableContextWindows: [200_000, 1_000_000],
                      defaultContextWindow: 200_000,
                    },
                  ],
                  commands: options.commands ?? [
                    { name: "review", description: "Review diff", argumentHint: "[scope]" },
                  ],
                  skills: options.skills ?? [
                    { name: "simplify", description: "Simplify code", source: "built-in" },
                  ],
                  agents: [],
                  ...(options.account ? { account: options.account } : {}),
                },
              },
            });
          } else if (req["type"] === "get_usage_info") {
            if (options.usageError !== undefined) {
              yield* push({
                type: "control_response",
                session_id: String(msg["session_id"] ?? ""),
                response: {
                  subtype: "error",
                  request_id: requestId,
                  error: options.usageError,
                },
              });
            } else {
              yield* push({
                type: "control_response",
                session_id: String(msg["session_id"] ?? ""),
                response: {
                  subtype: "success",
                  request_id: requestId,
                  response: options.usageInfo ?? {
                    usage: {
                      totalUsagePercentage: 9,
                      expiresAt: 1798819200000,
                      userQuota: {
                        total: 20000,
                        used: 1896,
                        remaining: 18104,
                        percentage: 9,
                        unit: "credits",
                      },
                    },
                  },
                },
              });
            }
          } else if (req["type"] === "daemon.close_session") {
            yield* push({
              type: "control_response",
              session_id: String(msg["session_id"] ?? ""),
              response: { subtype: "success", request_id: requestId },
            });
          } else if (req["type"] === "daemon.shutdown") {
            yield* push({
              type: "control_response",
              response: { subtype: "success", request_id: requestId },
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

describe("Qoder provider status probe", () => {
  it.effect("builds pending snapshots without T3 strings for Global and CN", () =>
    Effect.gen(function* () {
      const disabledGlobal = yield* makePendingQoderProvider({ ...BASE_SETTINGS, enabled: false });
      assert.equal(disabledGlobal.status, "disabled");
      assert.equal(disabledGlobal.displayName, "Qoder");
      assert.include(disabledGlobal.message ?? "", "N1 Code");
      assert.notInclude(disabledGlobal.message ?? "", "T3");

      const enabledCn = yield* makePendingQoderProvider(CN_SETTINGS);
      assert.equal(enabledCn.status, "warning");
      assert.equal(enabledCn.displayName, "Qoder CN");
      assert.include(enabledCn.message ?? "", "Qoder CN");
      assert.notInclude(enabledCn.message ?? "", "T3");
    }),
  );

  it.effect("reports missing binary with edition-specific install command", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
          }),
        ),
      );
      const snapshot = yield* checkQoderProviderStatus(CN_SETTINGS, {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.equal(snapshot.installed, false);
      assert.equal(snapshot.status, "error");
      assert.include(snapshot.message ?? "", "qoderclicn");
      assert.include(snapshot.message ?? "", "@qodercn-ai/qoderclicn");
      assert.notInclude(snapshot.message ?? "", "T3");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports version timeout and broken compatibility advisory", () =>
    Effect.gen(function* () {
      const hangingSpawner = ChildProcessSpawner.make(() =>
        Effect.succeed(processHandle({ stdout: "1.1.106\n", answered: Effect.never })),
      );
      const fiber = yield* checkQoderProviderStatus(BASE_SETTINGS, {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, hangingSpawner),
        Effect.forkChild,
      );
      yield* TestClock.adjust("10 seconds");
      const timedOut = yield* Fiber.join(fiber);
      assert.equal(timedOut.status, "error");
      assert.equal(timedOut.version, null);
      assert.include(timedOut.message ?? "", "timed out");

      const versionSpawner = ChildProcessSpawner.make(() =>
        Effect.succeed(processHandle({ stdout: "1.1.106\n" })),
      );
      const broken = yield* checkQoderProviderStatus(BASE_SETTINGS, {}, undefined, () =>
        Effect.succeed(BROKEN_ADVISORY),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, versionSpawner));
      assert.equal(broken.status, "error");
      assert.equal(broken.version, "1.1.106");
      assert.include(broken.message ?? "", "1.1.106");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports unauthenticated status when status -o json returns logged_in: false", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make((command) => {
        const args = ChildProcess.isStandardCommand(command) ? command.args : [];
        if (args.includes("--version")) {
          return Effect.succeed(processHandle({ stdout: "1.1.106\n" }));
        }
        if (args.includes("status")) {
          return Effect.succeed(
            processHandle({ stdout: JSON.stringify({ logged_in: false, version: "1.1.106" }) }),
          );
        }
        return Effect.die(`Unexpected command: ${args.join(" ")}`);
      });

      const snapshot = yield* checkQoderProviderStatus(BASE_SETTINGS, {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.equal(snapshot.status, "warning");
      assert.equal(snapshot.auth.status, "unauthenticated");
      assert.include(snapshot.message ?? "", "qodercli login");
      assert.include(snapshot.message ?? "", "QODER_PERSONAL_ACCESS_TOKEN");
      assert.include(snapshot.message ?? "", "N1 Code");
      assert.notInclude(snapshot.message ?? "", "T3");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("probes rich models, commands, and skills via daemon when authenticated", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make((command) => {
        const args = ChildProcess.isStandardCommand(command) ? command.args : [];
        if (args.includes("--version")) {
          return Effect.succeed(processHandle({ stdout: "1.1.106\n" }));
        }
        if (args.includes("status")) {
          return Effect.succeed(
            processHandle({
              stdout: JSON.stringify({
                logged_in: true,
                version: "1.1.106",
                username: "LyaQanYi",
                email: "user@example.com",
                user_type: "personal_ultra",
              }),
            }),
          );
        }
        if (args.includes("--sdk")) {
          return makeFakeDaemonHandle({});
        }
        return Effect.die(`Unexpected command: ${args.join(" ")}`);
      });

      const snapshot = yield* checkQoderProviderStatus(BASE_SETTINGS, {}, "/tmp").pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.equal(snapshot.status, "ready");
      assert.equal(snapshot.version, "1.1.106");
      assert.equal(snapshot.auth.status, "authenticated");
      assert.equal(snapshot.auth.email, "user@example.com");
      assert.equal(snapshot.auth.label, "LyaQanYi");
      assert.deepEqual(
        snapshot.models.map((m) => m.slug),
        ["auto", "ultimate"],
      );
      assert.deepEqual(
        snapshot.models[1]?.capabilities?.optionDescriptors?.map((d) => d.id),
        ["reasoningEffort", "contextWindow"],
      );
      assert.deepEqual(
        snapshot.slashCommands.map((c) => c.name),
        ["compact", "review"],
      );
      assert.equal(snapshot.skills[0]?.name, "simplify");
      assert.equal(snapshot.usageLimits?.windows[0]?.id, "qoder_plan");
      assert.equal(Number(snapshot.usageLimits?.windows[0]?.usedPercent.toFixed(2)), 9.48);

      // Workspace command discovery also works cleanly.
      const workspaceCommands = yield* discoverQoderCommandsForCwd(BASE_SETTINGS, {}, "/tmp").pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.equal(workspaceCommands.skills[0]?.name, "simplify");

      // Usage probe failure must not break model discovery.
      const noUsageSpawner = ChildProcessSpawner.make((command) => {
        const args = ChildProcess.isStandardCommand(command) ? command.args : [];
        if (args.includes("--version")) {
          return Effect.succeed(processHandle({ stdout: "1.1.106\n" }));
        }
        if (args.includes("status")) {
          return Effect.succeed(
            processHandle({
              stdout: JSON.stringify({ logged_in: true, version: "1.1.106", username: "Lya" }),
            }),
          );
        }
        if (args.includes("--sdk")) {
          return makeFakeDaemonHandle({ usageError: "usage endpoint unavailable" });
        }
        return Effect.die(`Unexpected command: ${args.join(" ")}`);
      });
      const noUsageSnapshot = yield* checkQoderProviderStatus(BASE_SETTINGS, {}, "/tmp").pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noUsageSpawner),
      );
      assert.equal(noUsageSnapshot.status, "ready");
      assert.equal(noUsageSnapshot.models.length, 2);
      assert.isUndefined(noUsageSnapshot.usageLimits);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "uses CN PAT auth payload directly and falls back to --list-models if daemon fails",
    () =>
      Effect.gen(function* () {
        let seenAuth: unknown;
        let sawStatusCommand = false;
        const seenCommands: string[] = [];

        const spawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command))
            return Effect.die("Expected standard command");
          seenCommands.push(command.command);
          const args = command.args;
          if (args.includes("--version")) {
            return Effect.succeed(processHandle({ stdout: "1.1.106\n" }));
          }
          if (args.includes("status")) {
            sawStatusCommand = true;
            return Effect.succeed(processHandle({ stdout: JSON.stringify({ logged_in: false }) }));
          }
          if (args.includes("--sdk")) {
            return makeFakeDaemonHandle({
              onAuth: (auth) => {
                seenAuth = auth;
              },
            });
          }
          return Effect.die(`Unexpected command: ${args.join(" ")}`);
        });

        const cnPatSnapshot = yield* checkQoderProviderStatus(
          CN_SETTINGS,
          { QODERCN_PERSONAL_ACCESS_TOKEN: "cn-secret-token" },
          "/tmp",
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
        assert.equal(cnPatSnapshot.status, "ready");
        assert.equal(cnPatSnapshot.auth.type, "accessToken");
        assert.isFalse(sawStatusCommand);
        assert.deepEqual(seenAuth, { type: "accessToken", accessToken: "cn-secret-token" });
        assert.isTrue(seenCommands.every((cmd) => cmd.includes("qoderclicn")));

        // Now test daemon failure -> --list-models fallback.
        const fallbackSpawner = ChildProcessSpawner.make((command) => {
          const args = ChildProcess.isStandardCommand(command) ? command.args : [];
          if (args.includes("--version")) {
            return Effect.succeed(processHandle({ stdout: "1.1.106\n" }));
          }
          if (args.includes("status")) {
            return Effect.succeed(
              processHandle({ stdout: JSON.stringify({ logged_in: true, username: "Lya" }) }),
            );
          }
          if (args.includes("--sdk")) {
            return Effect.succeed(processHandle({ stderr: "daemon unavailable", exitCode: 1 }));
          }
          if (args.includes("--list-models")) {
            return Effect.succeed(processHandle({ stdout: "MODEL\nAuto\nUltimate\nFast\n" }));
          }
          return Effect.die(`Unexpected command: ${args.join(" ")}`);
        });

        const fallbackSnapshot = yield* checkQoderProviderStatus(BASE_SETTINGS, {}, "/tmp").pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fallbackSpawner),
        );
        assert.equal(fallbackSnapshot.status, "ready");
        assert.equal(fallbackSnapshot.auth.status, "authenticated");
        assert.deepEqual(
          fallbackSnapshot.models.map((m) => m.slug),
          ["auto", "ultimate", "fast"],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("makeQoderTextGeneration", () => {
  it.effect("invokes qodercli --print --output-format json and supports all 6 operations", () =>
    Effect.gen(function* () {
      const capturedArgs: Array<ReadonlyArray<string>> = [];
      let nextReply = JSON.stringify({ title: "Fix daemon close session" });

      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command))
          return Effect.die("Expected standard command");
        capturedArgs.push(command.args.map((arg) => (typeof arg === "string" ? arg : String(arg))));
        return Effect.succeed(
          processHandle({
            stdout: JSON.stringify({
              type: "result",
              subtype: "success",
              is_error: false,
              result: nextReply,
            }),
          }),
        );
      });

      const textGen = yield* makeQoderTextGeneration(
        { ...BASE_SETTINGS, configDir: "/tmp/qoder-cfg" },
        {},
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const modelSelection = {
        instanceId: ProviderInstanceId.make("qoder"),
        model: "fast",
        options: [{ id: "reasoningEffort", value: "low" }],
      };

      const title = yield* textGen.generateThreadTitle({
        cwd: "/tmp",
        message: "Fix daemon close session bug",
        modelSelection,
      });
      assert.equal(title.title, "Fix daemon close session");
      assert.include(capturedArgs[0]!, "--print");
      assert.include(capturedArgs[0]!, "--output-format");
      assert.include(capturedArgs[0]!, "json");
      assert.include(capturedArgs[0]!, "--no-session-persistence");
      assert.include(capturedArgs[0]!, "--tools");
      assert.include(capturedArgs[0]!, "fast");
      assert.include(capturedArgs[0]!, "--config-dir");
      assert.include(capturedArgs[0]!, "/tmp/qoder-cfg");
      assert.include(capturedArgs[0]!, "--reasoning-effort");
      assert.include(capturedArgs[0]!, "low");

      nextReply = JSON.stringify({ subject: "Add Qoder native provider.", body: "Details here." });
      const commit = yield* textGen.generateCommitMessage({
        cwd: "/tmp",
        branch: "feat/qoder",
        stagedSummary: "1 file changed",
        stagedPatch: "+hello",
        modelSelection,
      });
      assert.equal(commit.subject, "Add Qoder native provider");
      assert.equal(commit.body, "Details here.");

      nextReply = JSON.stringify({ title: "Add Qoder support", body: "PR body" });
      const pr = yield* textGen.generatePrContent({
        cwd: "/tmp",
        baseBranch: "main",
        headBranch: "feat/qoder",
        commitSummary: "Add Qoder",
        diffSummary: "1 file",
        diffPatch: "+hello",
        modelSelection,
      });
      assert.equal(pr.title, "Add Qoder support");

      nextReply = JSON.stringify({ branch: "feat/add-qoder" });
      const branch = yield* textGen.generateBranchName({
        cwd: "/tmp",
        message: "Add Qoder provider",
        modelSelection,
      });
      assert.equal(branch.branch, "feat/add-qoder");

      nextReply = JSON.stringify({ transcription: "Cleaned speech text." });
      const transcription = yield* textGen.generateTranscriptionPostProcessing({
        cwd: "/tmp",
        prompt: "raw speech",
        modelSelection,
      });
      assert.equal(transcription.transcription, "Cleaned speech text.");

      const reviewExit = yield* textGen
        .generateReviewGuide({
          cwd: "/tmp",
          projectCwd: "/tmp",
          number: 1,
          title: "PR",
          description: "Desc",
          baseBranch: "main",
          baseCommit: "abc",
          settledReview: "",
          modelSelection,
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(reviewExit));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
