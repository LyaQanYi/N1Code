import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@n1code/shared/HostProcess";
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
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  StepRpcError,
  StepRpcTimeoutError,
  makeStepJsonlFramer,
  makeStepRpcConnection,
  type StepRpcRecord,
} from "./rpc.ts";

const encoder = new TextEncoder();
const decodeJson = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isStepRpcError = Schema.is(StepRpcError);
const isStepRpcTimeoutError = Schema.is(StepRpcTimeoutError);

function makeInMemoryStepProcess(options: {
  readonly onMessage?: (
    message: StepRpcRecord,
    pushLine: (line: string) => Effect.Effect<void>,
    closeStdout: (exitCode: number) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
}) {
  return Effect.gen(function* () {
    const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const exitCodeDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
    let closed = false;
    let stdinBuffer = "";

    const pushLine = (line: string) =>
      Queue.offer(stdout, encoder.encode(`${line}\n`)).pipe(Effect.asVoid);
    const closeStdout = (code: number) =>
      Effect.gen(function* () {
        if (closed) return;
        closed = true;
        yield* Deferred.succeed(exitCodeDeferred, ChildProcessSpawner.ExitCode(code));
        yield* Queue.end(stdout);
      });

    const stdin = Sink.forEach((chunk: Uint8Array) =>
      Effect.gen(function* () {
        stdinBuffer += new TextDecoder().decode(chunk);
        while (true) {
          const nl = stdinBuffer.indexOf("\n");
          if (nl < 0) return;
          const line = stdinBuffer.slice(0, nl).trim();
          stdinBuffer = stdinBuffer.slice(nl + 1);
          if (!line || !options.onMessage) continue;
          yield* options.onMessage(decodeJson(line), pushLine, closeStdout);
        }
      }),
    );

    const handle = ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(900_000_031),
      exitCode: Deferred.await(exitCodeDeferred),
      exitStatus: Deferred.await(exitCodeDeferred).pipe(
        Effect.map((code) => ({ _tag: "Exited" as const, code })),
      ),
      isRunning: Effect.sync(() => !closed),
      kill: () => closeStdout(0),
      unref: Effect.succeed(Effect.void),
      stdin,
      stdout: Stream.fromQueue(stdout),
      stderr: Stream.empty,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
    });

    return { handle, pushLine, closeStdout };
  });
}

describe("provider-step RPC transport", () => {
  it("frames split LF/CRLF chunks, drops oversized records, and flushes trailing lines", () => {
    const frame = makeStepJsonlFramer(24);
    expect(frame('{"a":1}\r')).toEqual({ lines: [], droppedLengths: [] });
    expect(frame('\n{"b":')).toEqual({ lines: ['{"a":1}'], droppedLengths: [] });
    expect(frame("2}\n")).toEqual({ lines: ['{"b":2}'], droppedLengths: [] });

    const oversized = frame(`${"x".repeat(30)}\n{"ok":true}`);
    expect(oversized.lines).toEqual([]);
    expect(oversized.droppedLengths).toEqual([30]);
    expect(frame("\n")).toEqual({ lines: ['{"ok":true}'], droppedLengths: [] });
  });

  it.effect("correlates request responses, ignores non-JSON stdout lines, and routes events", () =>
    Effect.gen(function* () {
      const proc = yield* makeInMemoryStepProcess({
        onMessage: (message, pushLine) =>
          Effect.gen(function* () {
            yield* pushLine("non-json startup banner");
            yield* pushLine(encodeJson({ type: "agent_start" }));
            yield* pushLine(
              encodeJson({
                type: "response",
                id: message["id"],
                command: message["type"],
                success: true,
                data: { models: [{ provider: "step", id: "step-5" }] },
              }),
            );
          }),
      });
      const spawner = ChildProcessSpawner.make(() => Effect.succeed(proc.handle));

      const connection = yield* makeStepRpcConnection({
        command: "/fake/step",
        args: ["--mode", "rpc"],
        cwd: "/tmp",
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const response = yield* connection.request({ type: "get_available_models" });
      expect(response).toEqual({ models: [{ provider: "step", id: "step-5" }] });

      const event = yield* Queue.take(connection.events);
      expect(event).toEqual({ type: "agent_start" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("maps RPC error responses to StepRpcError with bounded error details", () =>
    Effect.gen(function* () {
      const longError = "E".repeat(400);
      const proc = yield* makeInMemoryStepProcess({
        onMessage: (message, pushLine) =>
          pushLine(
            encodeJson({
              type: "response",
              id: message["id"],
              command: "set_model",
              success: false,
              error: longError,
            }),
          ),
      });
      const spawner = ChildProcessSpawner.make(() => Effect.succeed(proc.handle));

      const connection = yield* makeStepRpcConnection({
        command: "/fake/step",
        args: ["--mode", "rpc"],
        cwd: "/tmp",
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const exit = yield* connection
        .request({ type: "set_model", provider: "step", modelId: "bad" })
        .pipe(Effect.exit);

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.squash(exit.cause);
        expect(isStepRpcError(failure)).toBe(true);
        if (isStepRpcError(failure)) {
          expect(failure.operation).toBe("set_model");
          expect(failure.detail).toBe(`${"E".repeat(240)}…`);
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails unanswered requests with StepRpcTimeoutError when TestClock advances", () =>
    Effect.gen(function* () {
      const requestReceived = yield* Deferred.make<void>();
      const proc = yield* makeInMemoryStepProcess({
        onMessage: () => Deferred.succeed(requestReceived, undefined).pipe(Effect.asVoid),
      });
      const spawner = ChildProcessSpawner.make(() => Effect.succeed(proc.handle));

      const connection = yield* makeStepRpcConnection({
        command: "/fake/step",
        args: ["--mode", "rpc"],
        cwd: "/tmp",
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const fiber = yield* connection
        .request({ type: "prompt", message: "hi" }, 500)
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(requestReceived);
      yield* TestClock.adjust("500 millis");

      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.squash(exit.cause);
        expect(isStepRpcTimeoutError(failure)).toBe(true);
        if (isStepRpcTimeoutError(failure)) {
          expect(failure.operation).toBe("prompt");
          expect(failure.timeoutMs).toBe(500);
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails pending requests and events queue when the child exits unexpectedly", () =>
    Effect.gen(function* () {
      const proc = yield* makeInMemoryStepProcess({
        onMessage: (_message, _pushLine, closeStdout) => closeStdout(7),
      });
      const spawner = ChildProcessSpawner.make(() => Effect.succeed(proc.handle));

      const connection = yield* makeStepRpcConnection({
        command: "/fake/step",
        args: ["--mode", "rpc"],
        cwd: "/tmp",
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const exit = yield* connection.request({ type: "get_state" }).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.squash(exit.cause);
        expect(isStepRpcError(failure)).toBe(true);
        if (isStepRpcError(failure)) {
          expect(failure.detail).toContain("exited with code 7");
        }
      }

      const eventExit = yield* Queue.take(connection.events).pipe(Effect.exit);
      expect(Exit.isFailure(eventExit)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "terminates a SIGTERM-ignoring RPC child process under TestClock without stalling",
    () =>
      Effect.gen(function* () {
        const cwd = yield* HostProcess.WorkingDirectory;
        const env = yield* HostProcess.Environment;
        const connection = yield* makeStepRpcConnection({
          command: process.execPath,
          args: [
            "-e",
            [
              "process.on('SIGTERM', () => {});",
              "process.stdout.write(JSON.stringify({ type: 'ready' }) + '\\n');",
              "setInterval(() => {}, 10_000);",
            ].join(" "),
          ],
          cwd,
          env,
        });

        const ready = yield* Queue.take(connection.events);
        expect(ready).toEqual({ type: "ready" });

        // Must escalate SIGTERM -> SIGKILL via wall-clock polling without advancing TestClock.
        yield* connection.terminate;
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
