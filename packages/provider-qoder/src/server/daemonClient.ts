import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@n1code/shared/HostProcess";
import { resolveSpawnCommand } from "@n1code/shared/shell";
import { windowsSystem32Path } from "@n1code/shared/windowsSystem";
import { signalProcessGroup } from "@n1code/provider-core/server/processGroup";

import type { QoderAuthPayload } from "../settings.ts";
import {
  QODER_DAEMON_ENV_VAR,
  QODER_DAEMON_PROTOCOL_VERSION,
  buildControlErrorResponseEnvelope,
  buildControlRequestEnvelope,
  buildControlSuccessResponseEnvelope,
  buildDaemonInitializeRequest,
  buildDaemonOpenSessionRequest,
  buildSessionInitializeRequest,
  buildUserMessageFrame,
  encodeQoderJsonLine,
  extractSessionIdFromRecord,
  makeNdjsonFramer,
  parseControlResponse,
  parseDaemonInitializeResponse,
  parseQoderJsonRecord,
  parseSessionInitializeResponse,
  qoderRecordNonEmptyString,
  type QoderDaemonInitializeResult,
  type QoderRecord,
  type QoderSdkPermissionMode,
  type QoderSessionInitializeRequestOptions,
  type QoderSessionInitializeResult,
  type QoderUserContent,
} from "./protocol.ts";

export class QoderDaemonError extends Schema.TaggedError<
  QoderDaemonError,
  { readonly brand: unique symbol }
>()("QoderDaemonError", {
  operation: Schema.String,
  detail: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Qoder daemon ${this.operation} failed${this.detail === undefined ? "" : `: ${this.detail}`}.`;
  }
}

export class QoderDaemonTimeoutError extends Schema.TaggedError<
  QoderDaemonTimeoutError,
  { readonly brand: unique symbol }
>()("QoderDaemonTimeoutError", {
  operation: Schema.String,
  timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
}) {
  override get message(): string {
    return `Qoder daemon ${this.operation} failed: timed out after ${this.timeoutMs}ms.`;
  }
}

export interface QoderDaemonSpawnOptions {
  readonly binaryPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string | undefined;
  readonly authPayload?: QoderAuthPayload | undefined;
  readonly requestTimeoutMs?: number | undefined;
}

export interface QoderOpenSessionOptions {
  readonly cwd: string;
  readonly workerArgs: ReadonlyArray<string>;
  readonly configDir?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface QoderDaemonSession {
  readonly sessionId: string;
  readonly events: Queue.Queue<QoderRecord, QoderDaemonError>;
  readonly initialize: (
    options?: QoderSessionInitializeRequestOptions,
    timeoutMs?: number,
  ) => Effect.Effect<QoderSessionInitializeResult, QoderDaemonError | QoderDaemonTimeoutError>;
  readonly sendControlRequest: (
    request: QoderRecord,
    timeoutMs?: number,
  ) => Effect.Effect<unknown, QoderDaemonError | QoderDaemonTimeoutError>;
  readonly sendControlResponse: (
    requestId: string,
    response: unknown,
  ) => Effect.Effect<void, QoderDaemonError>;
  readonly sendControlErrorResponse: (
    requestId: string,
    error: string,
    code?: string,
  ) => Effect.Effect<void, QoderDaemonError>;
  readonly sendMessage: (record: QoderRecord) => Effect.Effect<void, QoderDaemonError>;
  readonly sendUserMessage: (input: {
    readonly content: QoderUserContent;
    readonly priority?: "next" | "now" | "later" | undefined;
    readonly uuid?: string | undefined;
  }) => Effect.Effect<void, QoderDaemonError>;
  readonly setModel: (
    model: string,
    options?: {
      readonly effort?: string | undefined;
      readonly contextWindow?: number | undefined;
      readonly timeoutMs?: number | undefined;
    },
  ) => Effect.Effect<unknown, QoderDaemonError | QoderDaemonTimeoutError>;
  readonly setPermissionMode: (
    mode: QoderSdkPermissionMode,
    timeoutMs?: number,
  ) => Effect.Effect<unknown, QoderDaemonError | QoderDaemonTimeoutError>;
  readonly setMaxThinkingTokens: (
    maxThinkingTokens: number | null,
    timeoutMs?: number,
  ) => Effect.Effect<unknown, QoderDaemonError | QoderDaemonTimeoutError>;
  readonly setContextWindow: (
    contextWindow: number,
    timeoutMs?: number,
  ) => Effect.Effect<unknown, QoderDaemonError | QoderDaemonTimeoutError>;
  readonly interrupt: (
    timeoutMs?: number,
  ) => Effect.Effect<unknown, QoderDaemonError | QoderDaemonTimeoutError>;
  readonly rewind: (
    input: { readonly userMessageId: string; readonly scope?: string | undefined },
    timeoutMs?: number,
  ) => Effect.Effect<unknown, QoderDaemonError | QoderDaemonTimeoutError>;
  readonly getUsageInfo: (
    timeoutMs?: number,
  ) => Effect.Effect<unknown, QoderDaemonError | QoderDaemonTimeoutError>;
  readonly getContextUsage: (
    timeoutMs?: number,
  ) => Effect.Effect<unknown, QoderDaemonError | QoderDaemonTimeoutError>;
  readonly close: (timeoutMs?: number) => Effect.Effect<void>;
}

export interface QoderDaemonClient {
  readonly info: QoderDaemonInitializeResult;
  readonly openSession: (
    options: QoderOpenSessionOptions,
  ) => Effect.Effect<QoderDaemonSession, QoderDaemonError | QoderDaemonTimeoutError>;
  readonly closeSession: (
    sessionId: string,
    timeoutMs?: number,
  ) => Effect.Effect<void, QoderDaemonError | QoderDaemonTimeoutError>;
  readonly sendControlRequest: (
    request: QoderRecord,
    options?: { readonly sessionId?: string | undefined; readonly timeoutMs?: number | undefined },
  ) => Effect.Effect<unknown, QoderDaemonError | QoderDaemonTimeoutError>;
  readonly sendControlResponse: (
    sessionId: string | undefined,
    requestId: string,
    response: unknown,
  ) => Effect.Effect<void, QoderDaemonError>;
  readonly sendControlErrorResponse: (
    sessionId: string | undefined,
    requestId: string,
    error: string,
    code?: string,
  ) => Effect.Effect<void, QoderDaemonError>;
  readonly sendRaw: (record: QoderRecord) => Effect.Effect<void, QoderDaemonError>;
  readonly globalEvents: Queue.Queue<QoderRecord, QoderDaemonError>;
  readonly exited: Effect.Effect<number, QoderDaemonError>;
  readonly shutdown: (timeoutMs?: number) => Effect.Effect<void>;
  readonly terminate: Effect.Effect<void>;
}

export interface QoderSingleSessionHandle {
  readonly client: QoderDaemonClient;
  readonly session: QoderDaemonSession;
  readonly initialized: QoderSessionInitializeResult;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 1_500;
const TERMINATION_GRACE = Duration.seconds(1);
const TERMINATION_POLL_INTERVAL = Duration.millis(20);
const ERROR_DETAIL_MAX_CHARS = 300;

interface ControlResponseOutcome {
  readonly sessionId?: string | undefined;
  readonly response?: unknown;
  readonly raw: QoderRecord;
}

interface PendingDaemonRequest {
  readonly operation: string;
  readonly deferred: Deferred.Deferred<ControlResponseOutcome, QoderDaemonError>;
  /** Synchronously registers a pre-allocated session queue before later lines in the same chunk route. */
  readonly sessionQueueToRegister?: Queue.Queue<QoderRecord, QoderDaemonError> | undefined;
}

function summarizeErrorDetail(detail: string | undefined): string | undefined {
  if (detail === undefined) return undefined;
  return detail.length > ERROR_DETAIL_MAX_CHARS
    ? `${detail.slice(0, ERROR_DETAIL_MAX_CHARS)}…`
    : detail;
}

function describeStdoutClosure(exitCode: number | undefined): string {
  if (exitCode === undefined || !Number.isFinite(exitCode)) {
    return "qoder daemon closed stdout";
  }
  return `qoder daemon exited with code ${exitCode}`;
}

const logDroppedQoderRecords = (droppedLengths: ReadonlyArray<number>) =>
  Effect.forEach(
    droppedLengths,
    (recordLength) =>
      Effect.logWarning("Dropping oversized qoder daemon stdout record.", {
        recordLength,
      }),
    { discard: true },
  );

/**
 * `hasExited` is checked before each signal so recycled OS pids never receive SIGKILL.
 */
const terminateQoderProcess = Effect.fn("QoderDaemon.terminateProcess")(function* (
  kill: (signal: NodeJS.Signals) => boolean,
  hasExited: () => boolean,
  groupGone: () => boolean,
) {
  if (hasExited()) return;
  if (!kill("SIGTERM")) return;
  yield* Effect.sleep(TERMINATION_POLL_INTERVAL).pipe(
    Effect.repeat({ until: groupGone }),
    Effect.timeoutOption(TERMINATION_GRACE),
    // Process teardown polls wall-clock time so TestClock tests never stall.
    Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
  );
  if (hasExited()) return;
  kill("SIGKILL");
});

export const makeQoderDaemonClient = Effect.fn("QoderDaemon.makeClient")(function* (
  options: QoderDaemonSpawnOptions,
): Effect.fn.Return<
  QoderDaemonClient,
  QoderDaemonError | QoderDaemonTimeoutError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;
  const defaultTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const childEnv: NodeJS.ProcessEnv = {
    ...options.env,
    [QODER_DAEMON_ENV_VAR]: "1",
  };
  const spawnCommand = yield* resolveSpawnCommand(options.binaryPath, ["--sdk"], {
    env: childEnv,
  }).pipe(Effect.mapError((cause) => new QoderDaemonError({ operation: "spawn", cause })));

  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: childEnv,
        extendEnv: false,
        shell: spawnCommand.shell,
        detached: platform !== "win32",
        stdin: { stream: "pipe", endOnDone: false },
      }),
    )
    .pipe(Effect.mapError((cause) => new QoderDaemonError({ operation: "spawn", cause })));

  let childExited = false;
  let diagnosingStdoutClose = false;

  const killProcessGroup = (signal: NodeJS.Signals): boolean => {
    try {
      if (platform === "win32") {
        process.kill(Number(child.pid), signal);
      } else {
        signalProcessGroup(Number(child.pid), signal);
      }
      return true;
    } catch {
      return false;
    }
  };

  const hasExited = (): boolean => {
    if (childExited) return true;
    try {
      if (platform === "win32") process.kill(Number(child.pid), 0);
      else signalProcessGroup(Number(child.pid), 0);
      return false;
    } catch {
      return true;
    }
  };

  const processGroupGone = (): boolean => {
    try {
      signalProcessGroup(Number(child.pid), 0);
      return false;
    } catch (cause) {
      return (cause as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
    }
  };

  const terminateWindowsTree = Effect.gen(function* () {
    if (hasExited()) return;
    const taskkill = yield* spawner.spawn(
      ChildProcess.make(windowsSystem32Path(yield* HostProcess.Environment, "taskkill.exe"), [
        "/PID",
        String(child.pid),
        "/T",
        "/F",
      ]),
    );
    yield* taskkill.exitCode;
  }).pipe(Effect.scoped, Effect.ignore);

  const terminateProcess =
    platform === "win32"
      ? terminateWindowsTree
      : terminateQoderProcess(killProcessGroup, hasExited, processGroupGone);

  // Register teardown immediately after spawn so interrupted initialization never leaks a daemon.
  yield* Scope.addFinalizer(scope, terminateProcess.pipe(Effect.ignore, Effect.uninterruptible));

  const pendingRequests = new Map<string, PendingDaemonRequest>();
  const sessionQueues = new Map<string, Queue.Queue<QoderRecord, QoderDaemonError>>();
  const globalEvents = yield* Queue.unbounded<QoderRecord, QoderDaemonError>();
  const outgoing = yield* Queue.unbounded<Uint8Array, QoderDaemonError>();
  const transportDown = yield* Deferred.make<never, QoderDaemonError>();
  const exitDeferred = yield* Deferred.make<number, QoderDaemonError>();
  let nextRequestId = 0;

  const failTransport = Effect.fn("QoderDaemon.failTransport")(function* (error: QoderDaemonError) {
    const claimed = yield* Deferred.fail(transportDown, error);
    if (!claimed) return;
    for (const [key, pending] of pendingRequests) {
      pendingRequests.delete(key);
      yield* Deferred.fail(pending.deferred, error);
    }
    yield* Queue.fail(outgoing, error);
    yield* Queue.fail(globalEvents, error);
    for (const [sessionId, sessionQueue] of sessionQueues) {
      sessionQueues.delete(sessionId);
      yield* Queue.fail(sessionQueue, error);
    }
  });

  const routeRecord =
    /* Avoid per-frame tracing spans on streaming stdout records. */
    Effect.fnUntraced(function* (record: QoderRecord) {
      const controlResponse = parseControlResponse(record);
      if (controlResponse !== undefined) {
        const pending = pendingRequests.get(controlResponse.requestId);
        if (pending !== undefined) {
          pendingRequests.delete(controlResponse.requestId);
          if (controlResponse.subtype === "success") {
            const sessionId =
              controlResponse.sessionId ?? extractSessionIdFromRecord(controlResponse.raw);
            if (pending.sessionQueueToRegister !== undefined && sessionId !== undefined) {
              sessionQueues.set(sessionId, pending.sessionQueueToRegister);
            }
            yield* Deferred.succeed(pending.deferred, {
              ...(sessionId !== undefined ? { sessionId } : {}),
              response: controlResponse.response,
              raw: controlResponse.raw,
            });
          } else {
            yield* Deferred.fail(
              pending.deferred,
              new QoderDaemonError({
                operation: pending.operation,
                detail: summarizeErrorDetail(controlResponse.error),
                ...(controlResponse.code !== undefined ? { code: controlResponse.code } : {}),
              }),
            );
          }
          return;
        }
      }

      const sessionId = qoderRecordNonEmptyString(record, "session_id");
      if (sessionId !== undefined) {
        const sessionQueue = sessionQueues.get(sessionId);
        if (sessionQueue !== undefined) {
          yield* Queue.offer(sessionQueue, record);
          return;
        }
      }

      yield* Queue.offer(globalEvents, record);
    });

  // Watch exit before reading stdout so immediate crashes populate exitDeferred for diagnosis.
  yield* child.exitCode.pipe(
    Effect.matchEffect({
      onFailure: (cause) =>
        Deferred.fail(exitDeferred, new QoderDaemonError({ operation: "exit", cause })),
      onSuccess: (code) =>
        Effect.suspend(() => {
          childExited = true;
          return Deferred.succeed(exitDeferred, Number(code));
        }),
    }),
    Effect.forkIn(scope),
  );

  yield* Effect.gen(function* () {
    const frame = makeNdjsonFramer();
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          const { lines, droppedLengths } = frame(chunk);
          yield* logDroppedQoderRecords(droppedLengths);
          for (const line of lines) {
            const record = parseQoderJsonRecord(line);
            if (record === undefined) {
              yield* Effect.logDebug("Dropping non-JSON qoder daemon stdout line.", {
                lineLength: line.length,
              });
              continue;
            }
            yield* routeRecord(record);
          }
        }),
      ),
    );
    const flushed = frame("\n");
    yield* logDroppedQoderRecords(flushed.droppedLengths);
    for (const line of flushed.lines) {
      const trailing = parseQoderJsonRecord(line);
      if (trailing !== undefined) yield* routeRecord(trailing);
    }
  }).pipe(
    Effect.matchCauseEffect({
      onFailure: (cause) => failTransport(new QoderDaemonError({ operation: "read", cause })),
      onSuccess: Effect.fnUntraced(function* () {
        diagnosingStdoutClose = true;
        const polled = yield* Deferred.poll(exitDeferred);
        const maybeExitCode = Option.isSome(polled)
          ? yield* polled.value.pipe(
              Effect.asSome,
              Effect.orElseSucceed(() => Option.none<number>()),
            )
          : yield* Deferred.await(exitDeferred).pipe(
              Effect.timeoutOption(Duration.millis(250)),
              Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
              Effect.orElseSucceed(() => Option.none<number>()),
            );
        return yield* failTransport(
          new QoderDaemonError({
            operation: "read",
            detail: describeStdoutClosure(
              Option.isSome(maybeExitCode) ? maybeExitCode.value : undefined,
            ),
          }),
        );
      }),
    }),
    Effect.forkIn(scope),
  );

  yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      chunk.trim().length === 0
        ? Effect.void
        : // Log stderr length only; raw stderr may carry tokens or prompts.
          Effect.logDebug("qoder daemon stderr", { stderrLength: chunk.length }),
    ),
    Effect.ignore,
    Effect.forkIn(scope),
  );

  yield* Stream.fromQueue(outgoing).pipe(
    Stream.run(child.stdin),
    Effect.catchCause((cause) =>
      diagnosingStdoutClose
        ? Effect.void
        : failTransport(new QoderDaemonError({ operation: "write", cause })),
    ),
    Effect.forkIn(scope),
  );

  const sendRaw =
    /* Avoid per-write spans on streaming frames. */
    Effect.fnUntraced(function* (record: QoderRecord): Effect.fn.Return<void, QoderDaemonError> {
      const accepted = yield* Queue.offer(
        outgoing,
        new TextEncoder().encode(`${encodeQoderJsonLine(record)}\n`),
      );
      if (!accepted) {
        return yield* Deferred.await(transportDown);
      }
    });

  const sendControlRequestRaw = Effect.fn("QoderDaemon.controlRequest")(function* (
    request: QoderRecord,
    requestOptions?: {
      readonly sessionId?: string | undefined;
      readonly timeoutMs?: number | undefined;
      readonly sessionQueueToRegister?: Queue.Queue<QoderRecord, QoderDaemonError> | undefined;
    },
  ): Effect.fn.Return<ControlResponseOutcome, QoderDaemonError | QoderDaemonTimeoutError> {
    const requestId = `qoder-${++nextRequestId}`;
    const operation = qoderRecordNonEmptyString(request, "type") ?? "control_request";
    const timeoutMs = requestOptions?.timeoutMs ?? defaultTimeoutMs;
    const deferred = yield* Deferred.make<ControlResponseOutcome, QoderDaemonError>();
    pendingRequests.set(requestId, {
      operation,
      deferred,
      ...(requestOptions?.sessionQueueToRegister !== undefined
        ? { sessionQueueToRegister: requestOptions.sessionQueueToRegister }
        : {}),
    });

    const envelope = buildControlRequestEnvelope({
      requestId,
      sessionId: requestOptions?.sessionId,
      request,
    });
    yield* sendRaw(envelope).pipe(
      Effect.tapError(() => Effect.sync(() => pendingRequests.delete(requestId))),
    );

    return yield* Effect.raceFirst(Deferred.await(deferred), Deferred.await(transportDown)).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () => Effect.fail(new QoderDaemonTimeoutError({ operation, timeoutMs })),
      }),
      Effect.onInterrupt(() => Effect.sync(() => pendingRequests.delete(requestId))),
      Effect.onError(() => Effect.sync(() => pendingRequests.delete(requestId))),
    );
  });

  const sendControlRequest: QoderDaemonClient["sendControlRequest"] = (request, requestOptions) =>
    sendControlRequestRaw(request, requestOptions).pipe(Effect.map((outcome) => outcome.response));

  const sendControlResponse: QoderDaemonClient["sendControlResponse"] = (
    sessionId,
    requestId,
    response,
  ) => sendRaw(buildControlSuccessResponseEnvelope({ sessionId, requestId, response }));

  const sendControlErrorResponse: QoderDaemonClient["sendControlErrorResponse"] = (
    sessionId,
    requestId,
    error,
    code,
  ) => sendRaw(buildControlErrorResponseEnvelope({ sessionId, requestId, error, code }));

  const closeSession: QoderDaemonClient["closeSession"] = Effect.fn("QoderDaemon.closeSession")(
    function* (sessionId: string, timeoutMs?: number) {
      const queue = sessionQueues.get(sessionId);
      sessionQueues.delete(sessionId);
      try {
        yield* sendControlRequestRaw({ type: "daemon.close_session" }, { sessionId, timeoutMs });
      } finally {
        if (queue !== undefined) {
          yield* Queue.shutdown(queue).pipe(Effect.ignore);
        }
      }
    },
  );

  const openSession: QoderDaemonClient["openSession"] = Effect.fn("QoderDaemon.openSession")(
    function* (sessionOptions: QoderOpenSessionOptions) {
      const sessionQueue = yield* Queue.unbounded<QoderRecord, QoderDaemonError>();
      const outcome = yield* sendControlRequestRaw(
        buildDaemonOpenSessionRequest({
          cwd: sessionOptions.cwd,
          workerArgs: sessionOptions.workerArgs,
          configDir: sessionOptions.configDir,
        }),
        {
          timeoutMs: sessionOptions.timeoutMs,
          sessionQueueToRegister: sessionQueue,
        },
      );
      const sessionId = outcome.sessionId ?? extractSessionIdFromRecord(outcome.raw);
      if (sessionId === undefined) {
        return yield* new QoderDaemonError({
          operation: "daemon.open_session",
          detail: "Daemon response did not include a session_id",
        });
      }
      // Ensure queue is registered even if a custom test stub returned session_id differently.
      if (!sessionQueues.has(sessionId)) {
        sessionQueues.set(sessionId, sessionQueue);
      }

      const sendSessionControlRequest: QoderDaemonSession["sendControlRequest"] = (
        request,
        timeoutMs,
      ) => sendControlRequest(request, { sessionId, timeoutMs });

      const session: QoderDaemonSession = {
        sessionId,
        events: sessionQueue,
        initialize: (initOptions, timeoutMs) =>
          sendSessionControlRequest(buildSessionInitializeRequest(initOptions), timeoutMs).pipe(
            Effect.map(parseSessionInitializeResponse),
          ),
        sendControlRequest: sendSessionControlRequest,
        sendControlResponse: (requestId, response) =>
          sendControlResponse(sessionId, requestId, response),
        sendControlErrorResponse: (requestId, error, code) =>
          sendControlErrorResponse(sessionId, requestId, error, code),
        sendMessage: (record) => sendRaw({ ...record, session_id: sessionId }),
        sendUserMessage: (input) =>
          sendRaw(
            buildUserMessageFrame({
              sessionId,
              content: input.content,
              priority: input.priority,
              uuid: input.uuid,
            }),
          ),
        setModel: (model, modelOptions) =>
          sendSessionControlRequest(
            {
              type: "set_model",
              model,
              ...(modelOptions?.effort !== undefined ? { effort: modelOptions.effort } : {}),
              ...(modelOptions?.contextWindow !== undefined
                ? { context_window: modelOptions.contextWindow }
                : {}),
            },
            modelOptions?.timeoutMs,
          ),
        setPermissionMode: (mode, timeoutMs) =>
          sendSessionControlRequest({ type: "set_permission_mode", mode }, timeoutMs),
        setMaxThinkingTokens: (maxThinkingTokens, timeoutMs) =>
          sendSessionControlRequest(
            { type: "set_max_thinking_tokens", max_thinking_tokens: maxThinkingTokens },
            timeoutMs,
          ),
        setContextWindow: (contextWindow, timeoutMs) =>
          sendSessionControlRequest(
            { type: "set_context_window", context_window: contextWindow },
            timeoutMs,
          ),
        interrupt: (timeoutMs) => sendSessionControlRequest({ type: "interrupt" }, timeoutMs),
        rewind: (input, timeoutMs) =>
          sendSessionControlRequest(
            {
              type: "rewind",
              user_message_id: input.userMessageId,
              ...(input.scope !== undefined ? { scope: input.scope } : {}),
            },
            timeoutMs,
          ),
        getUsageInfo: (timeoutMs) =>
          sendSessionControlRequest({ type: "get_usage_info" }, timeoutMs),
        getContextUsage: (timeoutMs) =>
          sendSessionControlRequest({ type: "get_context_usage" }, timeoutMs),
        close: (timeoutMs) => closeSession(sessionId, timeoutMs).pipe(Effect.ignore),
      };

      return session;
    },
  );

  const terminate: Effect.Effect<void> = failTransport(
    new QoderDaemonError({ operation: "terminate", detail: "qoder daemon was stopped" }),
  ).pipe(Effect.andThen(terminateProcess), Effect.ignore, Effect.uninterruptible);

  const shutdown: QoderDaemonClient["shutdown"] = (timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS) =>
    sendControlRequestRaw({ type: "daemon.shutdown" }, { timeoutMs }).pipe(
      // Give the daemon a grace window to finish exiting cleanly after acknowledging
      // `daemon.shutdown` so `terminate` does not race `process.exit(0)` with `SIGTERM`.
      Effect.andThen(
        Deferred.await(exitDeferred).pipe(
          Effect.timeoutOption(Duration.millis(Math.max(250, timeoutMs))),
        ),
      ),
      Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
      Effect.ignore,
      Effect.andThen(terminate),
      Effect.uninterruptible,
    );

  // Perform the Daemon v2 handshake immediately.
  const initOutcome = yield* sendControlRequestRaw(
    buildDaemonInitializeRequest(options.authPayload ?? { type: "qodercli" }),
  );
  const info = parseDaemonInitializeResponse(initOutcome.response);
  if (info === undefined || info.daemonProtocolVersion !== QODER_DAEMON_PROTOCOL_VERSION) {
    return yield* new QoderDaemonError({
      operation: "daemon.initialize",
      detail: `Expected daemon_protocol_version ${QODER_DAEMON_PROTOCOL_VERSION}, received ${String(info?.daemonProtocolVersion ?? "none")}`,
    });
  }

  return {
    info,
    openSession,
    closeSession,
    sendControlRequest,
    sendControlResponse,
    sendControlErrorResponse,
    sendRaw,
    globalEvents,
    exited: Deferred.await(exitDeferred),
    shutdown,
    terminate,
  } satisfies QoderDaemonClient;
});

/** Convenience helper that opens a scoped Daemon v2 process, one session, and runs `initialize`. */
export const openQoderSingleSession = Effect.fn("QoderDaemon.openSingleSession")(function* (
  options: QoderDaemonSpawnOptions &
    QoderOpenSessionOptions & {
      readonly initializeOptions?: QoderSessionInitializeRequestOptions | undefined;
    },
): Effect.fn.Return<
  QoderSingleSessionHandle,
  QoderDaemonError | QoderDaemonTimeoutError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  const client = yield* makeQoderDaemonClient(options);
  const session = yield* client.openSession({
    cwd: options.cwd,
    workerArgs: options.workerArgs,
    configDir: options.configDir,
    timeoutMs: options.timeoutMs,
  });
  const initialized = yield* session.initialize(options.initializeOptions, options.timeoutMs);
  return { client, session, initialized };
});
