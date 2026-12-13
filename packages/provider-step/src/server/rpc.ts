// Step Code RPC frames are LF-delimited JSON with trailing CR stripped.
import { signalProcessGroup } from "@n1code/provider-core/server/processGroup";
import * as HostProcess from "@n1code/shared/HostProcess";
import { resolveSpawnCommand } from "@n1code/shared/shell";
import {
  MAX_TOOL_OUTPUT_IMAGES,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
} from "@n1code/shared/toolOutput";
import { windowsSystem32Path } from "@n1code/shared/windowsSystem";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  STEP_DEFAULT_BINARY,
  STEP_MACOS_APP_BUNDLE_SCRIPT,
  STEP_MACOS_ELECTRON_BINARY,
  type StepSettings,
} from "../settings.ts";

export class StepRpcError extends Schema.TaggedError<
  StepRpcError,
  { readonly brand: unique symbol }
>()("StepRpcError", {
  operation: Schema.String,
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Step Code RPC ${this.operation} failed${this.detail === undefined ? "" : `: ${this.detail}`}.`;
  }
}

export class StepRpcTimeoutError extends Schema.TaggedError<
  StepRpcTimeoutError,
  { readonly brand: unique symbol }
>()("StepRpcTimeoutError", {
  operation: Schema.String,
  timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
}) {
  override get message(): string {
    return `Step Code RPC ${this.operation} failed: timed out after ${this.timeoutMs}ms.`;
  }
}

export type StepRpcRecord = Record<string, unknown>;

export function stepRecordField(input: unknown, key: string): unknown {
  return Predicate.isObject(input) ? input[key] : undefined;
}

export function stepRecordString(input: unknown, key: string): string | undefined {
  const value = stepRecordField(input, key);
  return Predicate.isString(value) ? value : undefined;
}

export function stepRecordNonEmptyString(input: unknown, key: string): string | undefined {
  const value = stepRecordString(input, key);
  return value !== undefined && value.trim().length > 0 ? value.trim() : undefined;
}

export function stepRecordNumber(input: unknown, key: string): number | undefined {
  const value = stepRecordField(input, key);
  return Predicate.isNumber(value) && Number.isFinite(value) ? value : undefined;
}

export function findReportedStepModel(
  slug: string,
  reportedModels: unknown,
): { provider: string; modelId: string } | undefined {
  if (!Array.isArray(reportedModels)) return undefined;
  for (const model of reportedModels) {
    const provider = stepRecordString(model, "provider");
    const modelId = stepRecordString(model, "id");
    if (provider !== undefined && modelId !== undefined) {
      if (`${provider}/${modelId}` === slug || (provider === "step" && modelId === slug)) {
        return { provider, modelId };
      }
    }
  }
  return undefined;
}

export function resolveStepModelSlug(
  slug: string,
  reportedModels: unknown,
): { provider: string; modelId: string } | null {
  const reported = findReportedStepModel(slug, reportedModels);
  if (reported !== undefined) return reported;
  const trimmed = slug.trim();
  if (trimmed.length === 0) return null;
  const separator = trimmed.indexOf("/");
  if (separator < 0) return { provider: "step", modelId: trimmed };
  if (separator === 0 || separator === trimmed.length - 1) return null;
  return { provider: trimmed.slice(0, separator), modelId: trimmed.slice(separator + 1) };
}

// ── Executable / Bundle Resolution ────────────────────────────────────────────

export interface StepLaunchTarget {
  readonly command: string;
  readonly prefixArgs: ReadonlyArray<string>;
  readonly binaryPath: string;
  readonly envOverrides: Readonly<Record<string, string>>;
}

const SCRIPT_EXTENSIONS = [".cjs", ".js", ".mjs"] as const;

function isJavaScriptEntry(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return SCRIPT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

const findOnPath = Effect.fn("StepRpc.findOnPath")(function* (
  candidateNames: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
  isWindows: boolean,
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pathEnv = environment.PATH ?? environment.Path ?? environment.path ?? "";
  const delimiter = isWindows ? ";" : ":";
  for (const dir of pathEnv.split(delimiter)) {
    const trimmed = dir.trim();
    if (trimmed.length === 0) continue;
    for (const name of candidateNames) {
      const candidate = path.join(trimmed, name);
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
        return candidate;
      }
    }
  }
  return undefined;
});

const wrapScriptLaunchTarget = Effect.fn("StepRpc.wrapScriptLaunchTarget")(function* (
  scriptPath: string,
  environment: NodeJS.ProcessEnv,
  isWindows: boolean,
  isMac: boolean,
): Effect.fn.Return<StepLaunchTarget, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const nodeCandidates = isWindows ? ["node.exe", "node.cmd", "node"] : ["node"];
  const nodeOnPath = yield* findOnPath(nodeCandidates, environment, isWindows);
  if (nodeOnPath !== undefined) {
    return {
      command: nodeOnPath,
      prefixArgs: [scriptPath],
      binaryPath: scriptPath,
      envOverrides: {},
    };
  }
  if (isMac) {
    if (yield* fs.exists(STEP_MACOS_ELECTRON_BINARY).pipe(Effect.orElseSucceed(() => false))) {
      return {
        command: STEP_MACOS_ELECTRON_BINARY,
        prefixArgs: [scriptPath],
        binaryPath: scriptPath,
        envOverrides: { ELECTRON_RUN_AS_NODE: "1" },
      };
    }
  }
  return {
    command: "node",
    prefixArgs: [scriptPath],
    binaryPath: scriptPath,
    envOverrides: {},
  };
});

export const resolveStepLaunchTarget = Effect.fn("StepRpc.resolveStepLaunchTarget")(function* (
  settings: Pick<StepSettings, "binaryPath">,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<StepLaunchTarget, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const homeDir = yield* HostProcess.HomeDirectory;
  const isWindows = platform === "win32";
  const isMac = platform === "darwin";

  const configured = settings.binaryPath.trim();
  const useAutoDiscovery =
    configured.length === 0 || configured === STEP_DEFAULT_BINARY || configured === "step.exe";

  if (!useAutoDiscovery) {
    if (isJavaScriptEntry(configured)) {
      return yield* wrapScriptLaunchTarget(configured, environment, isWindows, isMac);
    }
    return {
      command: configured,
      prefixArgs: [],
      binaryPath: configured,
      envOverrides: {},
    };
  }

  // 1. Check `step` on PATH
  const pathCandidates = isWindows ? ["step.exe", "step.cmd", "step.bat", "step"] : ["step"];
  const onPath = yield* findOnPath(pathCandidates, environment, isWindows);
  if (onPath !== undefined) {
    if (isJavaScriptEntry(onPath)) {
      return yield* wrapScriptLaunchTarget(onPath, environment, isWindows, isMac);
    }
    return {
      command: onPath,
      prefixArgs: [],
      binaryPath: onPath,
      envOverrides: {},
    };
  }

  // 2. Common standalone install locations
  const home = environment.HOME?.trim() || environment.USERPROFILE?.trim() || homeDir;
  const standaloneCandidates = isWindows
    ? [
        path.join(home, ".stepcode", "bin", "step.exe"),
        path.join(home, ".local", "bin", "step.exe"),
      ]
    : [
        path.join(home, ".stepcode", "bin", "step"),
        path.join(home, ".local", "bin", "step"),
        "/opt/homebrew/bin/step",
        "/usr/local/bin/step",
      ];

  for (const candidate of standaloneCandidates) {
    if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
      return {
        command: candidate,
        prefixArgs: [],
        binaryPath: candidate,
        envOverrides: {},
      };
    }
  }

  // 3. Installed StepCode.app bundle on macOS
  if (isMac) {
    const appScripts = [
      STEP_MACOS_APP_BUNDLE_SCRIPT,
      path.join(
        home,
        "Applications",
        "StepCode.app",
        "Contents",
        "Resources",
        "server",
        "node_modules",
        "@step-harness",
        "web",
        "dist",
        "bundle",
        "step.js",
      ),
    ];
    for (const scriptPath of appScripts) {
      if (yield* fs.exists(scriptPath).pipe(Effect.orElseSucceed(() => false))) {
        return yield* wrapScriptLaunchTarget(scriptPath, environment, isWindows, isMac);
      }
    }
  }

  return {
    command: STEP_DEFAULT_BINARY,
    prefixArgs: [],
    binaryPath: STEP_DEFAULT_BINARY,
    envOverrides: {},
  };
});

export function mergeStepLaunchEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  overrides: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }
  return next;
}

// ── RPC Process Transport ─────────────────────────────────────────────────────

export interface StepRpcSpawnOptions {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly env: NodeJS.ProcessEnv;
}

export interface StepRpcConnection {
  readonly send: (record: StepRpcRecord) => Effect.Effect<void, StepRpcError>;
  readonly request: (
    record: StepRpcRecord,
    timeoutMs?: number,
  ) => Effect.Effect<unknown, StepRpcError | StepRpcTimeoutError>;
  readonly events: Queue.Queue<StepRpcRecord, StepRpcError>;
  readonly exited: Effect.Effect<number, StepRpcError>;
  readonly terminate: Effect.Effect<void>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const TERMINATION_GRACE = Duration.seconds(1);
const TERMINATION_POLL_INTERVAL = Duration.millis(20);

interface PendingStepRequest {
  readonly deferred: Deferred.Deferred<unknown, StepRpcError>;
}

const MAX_STEP_RECORD_CHARS =
  2 * MAX_TOOL_OUTPUT_IMAGES * MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 8 * 1024 * 1024;

export function makeStepJsonlFramer() {
  let buffer = "";
  let dropping = false;
  return (chunk: string) => {
    const lines: string[] = [];
    const droppedLengths: number[] = [];
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const end = newline < 0 ? chunk.length : newline;
      if (!dropping) {
        if (buffer.length + end - start > MAX_STEP_RECORD_CHARS) {
          droppedLengths.push(buffer.length + end - start);
          buffer = "";
          dropping = true;
        } else {
          buffer += chunk.slice(start, end);
        }
      }
      if (newline < 0) break;
      if (!dropping && buffer.length > 0) {
        lines.push(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
      }
      buffer = "";
      dropping = false;
      start = newline + 1;
    }
    return { lines, droppedLengths };
  };
}

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const decodeJsonLine = Schema.decodeSync(UnknownFromJsonString);
const encodeJsonLine = Schema.encodeSync(UnknownFromJsonString);

const STEP_ERROR_DETAIL_MAX_CHARS = 240;

function summarizeStepError(error: unknown): string {
  const text = typeof error === "string" ? error : JSON.stringify(error);
  if (text === undefined) return "unknown error";
  return text.length > STEP_ERROR_DETAIL_MAX_CHARS
    ? `${text.slice(0, STEP_ERROR_DETAIL_MAX_CHARS)}…`
    : text;
}

function describeStepStdoutClosure(exitCode: number | undefined): string {
  if (exitCode === undefined || !Number.isFinite(exitCode)) {
    return "Step Code process closed stdout";
  }
  return `Step Code process exited with code ${exitCode}`;
}

function parseStepRecord(line: string): StepRpcRecord | undefined {
  try {
    const parsed: unknown = decodeJsonLine(line);
    return Predicate.isObject(parsed) && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const terminateStepProcess = Effect.fn("StepRpc.terminateStepProcess")(function* (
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

export const makeStepRpcConnection = Effect.fnUntraced(function* (options: StepRpcSpawnOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;

  const spawnCommand = yield* resolveSpawnCommand(options.command, [...options.args], {
    env: options.env,
  }).pipe(Effect.mapError((cause) => new StepRpcError({ operation: "spawn", cause })));

  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: options.env,
        extendEnv: false,
        shell: spawnCommand.shell,
        detached: platform !== "win32",
        stdin: { stream: "pipe", endOnDone: false },
      }),
    )
    .pipe(Effect.mapError((cause) => new StepRpcError({ operation: "spawn", cause })));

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
      : terminateStepProcess(killProcessGroup, hasExited, processGroupGone);

  yield* Scope.addFinalizer(scope, terminateProcess.pipe(Effect.ignore, Effect.uninterruptible));

  const pendingRequests = new Map<string, PendingStepRequest>();
  const events = yield* Queue.unbounded<StepRpcRecord, StepRpcError>();
  const outgoing = yield* Queue.unbounded<Uint8Array, StepRpcError>();
  const transportDown = yield* Deferred.make<never, StepRpcError>();
  const exitDeferred = yield* Deferred.make<number, StepRpcError>();
  let nextRequestId = 0;

  const failTransport = Effect.fn("StepRpc.failTransport")(function* (error: StepRpcError) {
    const claimed = yield* Deferred.fail(transportDown, error);
    if (!claimed) return;
    for (const [key, pending] of pendingRequests) {
      pendingRequests.delete(key);
      yield* Deferred.fail(pending.deferred, error);
    }
    yield* Queue.fail(outgoing, error);
    yield* Queue.fail(events, error);
  });

  const routeRecord = Effect.fnUntraced(function* (record: StepRpcRecord) {
    if (record["type"] === "response" && typeof record["id"] === "string") {
      const pending = pendingRequests.get(record["id"]);
      if (pending !== undefined) {
        pendingRequests.delete(record["id"]);
        if (record["success"] === true) {
          yield* Deferred.succeed(pending.deferred, record["data"]);
        } else {
          yield* Deferred.fail(
            pending.deferred,
            new StepRpcError({
              operation: String(record["command"] ?? "request"),
              detail: summarizeStepError(record["error"]),
              ...(record["error"] === undefined ? {} : { cause: record["error"] }),
            }),
          );
        }
        return;
      }
    }
    yield* Queue.offer(events, record);
  });

  yield* child.exitCode.pipe(
    Effect.matchEffect({
      onFailure: (cause) =>
        Deferred.fail(exitDeferred, new StepRpcError({ operation: "exit", cause })),
      onSuccess: (code) =>
        Effect.suspend(() => {
          childExited = true;
          return Deferred.succeed(exitDeferred, Number(code));
        }),
    }),
    Effect.forkIn(scope),
  );

  yield* Effect.gen(function* () {
    const frame = makeStepJsonlFramer();
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          const { lines, droppedLengths } = frame(chunk);
          for (const recordLength of droppedLengths) {
            yield* Effect.logWarning("Dropping oversized Step Code stdout record.", {
              recordLength,
              maxRecordLength: MAX_STEP_RECORD_CHARS,
            });
          }
          for (const line of lines) {
            const record = parseStepRecord(line);
            if (record === undefined) {
              yield* Effect.logDebug("Dropping non-JSON Step Code stdout line.", {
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
    for (const line of flushed.lines) {
      const trailing = parseStepRecord(line);
      if (trailing !== undefined) yield* routeRecord(trailing);
    }
  }).pipe(
    Effect.matchCauseEffect({
      onFailure: (cause) => failTransport(new StepRpcError({ operation: "read", cause })),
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
          new StepRpcError({
            operation: "read",
            detail: describeStepStdoutClosure(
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
        : Effect.logDebug("Step Code stderr", { stderrLength: chunk.length }),
    ),
    Effect.ignore,
    Effect.forkIn(scope),
  );

  yield* Stream.fromQueue(outgoing).pipe(
    Stream.run(child.stdin),
    Effect.catchCause((cause) =>
      diagnosingStdoutClose
        ? Effect.void
        : failTransport(new StepRpcError({ operation: "write", cause })),
    ),
    Effect.forkIn(scope),
  );

  const send = Effect.fnUntraced(function* (
    record: StepRpcRecord,
  ): Effect.fn.Return<void, StepRpcError> {
    const accepted = yield* Queue.offer(
      outgoing,
      new TextEncoder().encode(`${encodeJsonLine(record)}\n`),
    );
    if (!accepted) {
      return yield* Deferred.await(transportDown);
    }
  });

  const request = Effect.fn("StepRpc.request")(function* (
    record: StepRpcRecord,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Effect.fn.Return<unknown, StepRpcError | StepRpcTimeoutError> {
    const id = `step-${nextRequestId++}`;
    const deferred = yield* Deferred.make<unknown, StepRpcError>();
    pendingRequests.set(id, { deferred });
    yield* send({ ...record, id }).pipe(
      Effect.tapError(() => Effect.sync(() => pendingRequests.delete(id))),
    );
    return yield* Effect.raceFirst(Deferred.await(deferred), Deferred.await(transportDown)).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () =>
          Effect.fail(
            new StepRpcTimeoutError({
              operation: String(record["type"] ?? "request"),
              timeoutMs,
            }),
          ),
      }),
      Effect.onInterrupt(() => Effect.sync(() => pendingRequests.delete(id))),
      Effect.onError(() => Effect.sync(() => pendingRequests.delete(id))),
    );
  });

  return {
    send,
    request,
    events,
    exited: Deferred.await(exitDeferred),
    terminate: failTransport(
      new StepRpcError({ operation: "terminate", detail: "Step Code process was stopped" }),
    ).pipe(Effect.andThen(terminateProcess), Effect.ignore, Effect.uninterruptible),
  } satisfies StepRpcConnection;
});
