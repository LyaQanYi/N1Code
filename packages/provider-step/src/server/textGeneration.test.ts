import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId, TextGenerationError } from "@n1code/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { StepSettings } from "../settings.ts";
import { makeStepTextGeneration } from "./textGeneration.ts";

const encoder = new TextEncoder();
const decodeSettings = Schema.decodeSync(StepSettings);
const decodeJson = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isTextGenerationError = Schema.is(TextGenerationError);

const MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make("step"),
  model: "step/step-3.7-flash",
  options: [{ id: "thinking", value: "medium" }],
};

function makeFakeStepTextGenSpawner(input: {
  readonly onPrompt?: (
    promptMessage: string,
    push: (record: unknown) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
  readonly assistantText?: string;
  readonly onSpawn?: (command: ChildProcess.StandardCommand) => void;
}) {
  const receivedCommands: Array<Record<string, unknown>> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (!ChildProcess.isStandardCommand(command)) {
        return yield* Effect.die("Expected standard command");
      }
      input.onSpawn?.(command);
      const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exitCodeDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      let closed = false;
      let buffer = "";

      const push = (record: unknown) =>
        Queue.offer(stdout, encoder.encode(`${encodeJson(record)}\n`)).pipe(Effect.asVoid);

      const close = Effect.gen(function* () {
        if (closed) return;
        closed = true;
        yield* Deferred.succeed(exitCodeDeferred, ChildProcessSpawner.ExitCode(0));
        yield* Queue.end(stdout);
      });

      const stdin = Sink.forEach((chunk: Uint8Array) =>
        Effect.gen(function* () {
          buffer += new TextDecoder().decode(chunk);
          while (true) {
            const nl = buffer.indexOf("\n");
            if (nl < 0) return;
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line) continue;
            const msg = decodeJson(line);
            receivedCommands.push(msg);
            const id = msg["id"];
            const type = String(msg["type"] ?? "");
            if (type === "get_available_models") {
              yield* push({
                type: "response",
                id,
                command: type,
                success: true,
                data: {
                  models: [{ provider: "step", id: "step-3.7-flash" }],
                },
              });
            } else if (type === "set_model" || type === "set_thinking_level") {
              yield* push({
                type: "response",
                id,
                command: type,
                success: true,
                data: {},
              });
            } else if (type === "prompt") {
              yield* push({
                type: "response",
                id,
                command: type,
                success: true,
                data: {},
              });
              if (input.onPrompt) {
                yield* input.onPrompt(String(msg["message"] ?? ""), push);
              } else {
                yield* push({
                  type: "message_end",
                  message: { role: "assistant", stopReason: "end_turn" },
                });
                yield* push({ type: "agent_settled" });
              }
            } else if (type === "get_last_assistant_text") {
              yield* push({
                type: "response",
                id,
                command: type,
                success: true,
                data: { text: input.assistantText ?? JSON.stringify({ transcription: "cleaned" }) },
              });
            }
          }
        }),
      );

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(900_000_032),
        exitCode: Deferred.await(exitCodeDeferred),
        exitStatus: Deferred.await(exitCodeDeferred).pipe(
          Effect.map((code) => ({ _tag: "Exited" as const, code })),
        ),
        isRunning: Effect.sync(() => !closed),
        kill: () => close,
        unref: Effect.succeed(Effect.void),
        stdin,
        stdout: Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { spawner, receivedCommands };
}

describe("makeStepTextGeneration", () => {
  it.effect("generates structured JSON via Step RPC with selected model and thinking level", () =>
    Effect.gen(function* () {
      let spawned: ChildProcess.StandardCommand | undefined;
      const { spawner, receivedCommands } = makeFakeStepTextGenSpawner({
        assistantText: JSON.stringify({ transcription: "Fixed text" }),
        onSpawn: (cmd) => {
          spawned = cmd;
        },
      });

      const settings = decodeSettings({
        enabled: true,
        binaryPath: "/fake/step",
        launchArgs: "--extra-flag value",
      });
      const textGen = yield* makeStepTextGeneration(settings, { HOME: "/tmp" }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      const result = yield* textGen.generateTranscriptionPostProcessing({
        cwd: "/tmp",
        prompt: "raw speech",
        modelSelection: MODEL_SELECTION,
      });

      expect(result).toEqual({ transcription: "Fixed text" });
      expect(spawned?.command).toBe("/fake/step");
      expect(spawned?.args.map(String)).toEqual([
        "--mode",
        "rpc",
        "--no-session",
        "--no-tools",
        "--no-update-check",
        "--extra-flag",
        "value",
      ]);
      expect(
        receivedCommands.some(
          (c) => c["type"] === "set_model" && c["modelId"] === "step-3.7-flash",
        ),
      ).toBe(true);
      expect(
        receivedCommands.some((c) => c["type"] === "set_thinking_level" && c["level"] === "medium"),
      ).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects invalid or unclosed-quote launchArgs without spawning a child process", () =>
    Effect.gen(function* () {
      let spawnCount = 0;
      const spawner = ChildProcessSpawner.make(() => {
        spawnCount += 1;
        return Effect.die("spawner should not be called");
      });

      for (const launchArgs of ["--print", '--flag "unclosed']) {
        const textGen = yield* makeStepTextGeneration(
          decodeSettings({ enabled: true, binaryPath: "/fake/step", launchArgs }),
          {},
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const exit = yield* textGen
          .generateTranscriptionPostProcessing({
            cwd: "/tmp",
            prompt: "hello",
            modelSelection: MODEL_SELECTION,
          })
          .pipe(Effect.exit);

        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const failure = Cause.squash(exit.cause);
          expect(isTextGenerationError(failure)).toBe(true);
        }
      }
      expect(spawnCount).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "surfaces assistant stopReason error with normalized HTTP status or generic detail",
    () =>
      Effect.gen(function* () {
        for (const [errorMessage, expectedDetail] of [
          [
            "429 Too Many Requests",
            "Step Code could not generate text: the model provider returned HTTP 429.",
          ],
          [
            "upstream disconnect",
            "Step Code could not generate text: the model provider reported an error.",
          ],
        ] as const) {
          const { spawner } = makeFakeStepTextGenSpawner({
            onPrompt: (_prompt, push) =>
              Effect.gen(function* () {
                yield* push({
                  type: "message_end",
                  message: { role: "assistant", stopReason: "error", errorMessage },
                });
                yield* push({ type: "agent_settled" });
              }),
          });
          const textGen = yield* makeStepTextGeneration(
            decodeSettings({ enabled: true, binaryPath: "/fake/step" }),
            {},
          ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

          const exit = yield* textGen
            .generateTranscriptionPostProcessing({
              cwd: "/tmp",
              prompt: "hello",
              modelSelection: MODEL_SELECTION,
            })
            .pipe(Effect.exit);

          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const failure = Cause.squash(exit.cause);
            expect(isTextGenerationError(failure)).toBe(true);
            if (isTextGenerationError(failure)) {
              expect(failure.detail).toBe(expectedDetail);
            }
          }
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("fails with TextGenerationError when Step Code returns empty output", () =>
    Effect.gen(function* () {
      const { spawner } = makeFakeStepTextGenSpawner({ assistantText: "   " });
      const textGen = yield* makeStepTextGeneration(
        decodeSettings({ enabled: true, binaryPath: "/fake/step" }),
        {},
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const exit = yield* textGen
        .generateTranscriptionPostProcessing({
          cwd: "/tmp",
          prompt: "hello",
          modelSelection: MODEL_SELECTION,
        })
        .pipe(Effect.exit);

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.squash(exit.cause);
        expect(isTextGenerationError(failure)).toBe(true);
        if (isTextGenerationError(failure)) {
          expect(failure.detail).toBe("Step Code returned empty output.");
        }
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("fails with TextGenerationError on timeout via TestClock", () =>
    Effect.gen(function* () {
      const promptSent = yield* Deferred.make<void>();
      const { spawner } = makeFakeStepTextGenSpawner({
        onPrompt: () => Deferred.succeed(promptSent, undefined).pipe(Effect.asVoid),
      });
      const textGen = yield* makeStepTextGeneration(
        decodeSettings({ enabled: true, binaryPath: "/fake/step" }),
        {},
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const fiber = yield* textGen
        .generateTranscriptionPostProcessing({
          cwd: "/tmp",
          prompt: "hang forever",
          modelSelection: MODEL_SELECTION,
        })
        .pipe(Effect.exit, Effect.forkScoped);

      yield* Deferred.await(promptSent);
      yield* TestClock.adjust("180 seconds");

      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.squash(exit.cause);
        expect(isTextGenerationError(failure)).toBe(true);
        if (isTextGenerationError(failure)) {
          expect(failure.detail).toBe("Step Code request timed out.");
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
