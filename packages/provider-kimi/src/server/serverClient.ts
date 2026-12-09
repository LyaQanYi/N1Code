import { signalProcessGroup } from "@n1code/provider-core/server/processGroup";
import * as HostProcess from "@n1code/shared/HostProcess";
import { resolveSpawnCommand } from "@n1code/shared/shell";
import { windowsSystem32Path } from "@n1code/shared/windowsSystem";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import WebSocket, { type RawData } from "ws";

import {
  KIMI_ERROR_CODES,
  KIMI_MAIN_AGENT_ID,
  deriveKimiWsUrl,
  encodeKimiJson,
  extractKimiWsFrameSessionId,
  kimiRecordArray,
  kimiRecordBoolean,
  kimiRecordNonEmptyString,
  kimiRecordNumber,
  parseKimiAuthInfo,
  parseKimiConfig,
  parseKimiEnvelope,
  parseKimiInteractionAnswerResult,
  parseKimiInteractionsResponse,
  parseKimiJsonRecord,
  parseKimiMcpServersResponse,
  parseKimiMeta,
  parseKimiModelsResponse,
  parseKimiOauthUsage,
  parseKimiOauthUserInfo,
  parseKimiPromptSubmission,
  parseKimiServerReadyLine,
  parseKimiSession,
  parseKimiSessionProfileResult,
  parseKimiSkillsResponse,
  parseKimiTurnsPage,
  parseKimiUndoResult,
  parseKimiUploadedFile,
  parseKimiWaitResult,
  parseKimiWorkspacesResponse,
  parseKimiWsServerFrame,
  type KimiAgentConfig,
  type KimiAuthInfo,
  type KimiConfig,
  type KimiInteraction,
  type KimiInteractionAnswerPayload,
  type KimiInteractionAnswerResult,
  type KimiMcpServerConfig,
  type KimiMcpServerEntry,
  type KimiMessageContentInput,
  type KimiMeta,
  type KimiModelItem,
  type KimiOauthUsage,
  type KimiOauthUserInfo,
  type KimiPromptSkillInput,
  type KimiPromptSubmission,
  type KimiSession,
  type KimiSessionProfileResult,
  type KimiSkillItem,
  type KimiTask,
  type KimiTurnsPage,
  type KimiUndoResult,
  type KimiUploadedFile,
  type KimiWaitResult,
  type KimiWorkspace,
  type KimiWsClientFrame,
  type KimiWsResponseFrame,
  type KimiWsServerFrame,
} from "./protocol.ts";

export class KimiServerError extends Schema.TaggedError<
  KimiServerError,
  { readonly brand: unique symbol }
>()("KimiServerError", {
  operation: Schema.String,
  detail: Schema.optional(Schema.String),
  httpStatus: Schema.optional(Schema.Number),
  kapCode: Schema.optional(Schema.Number),
  requestId: Schema.optional(Schema.String),
  details: Schema.optional(Schema.Unknown),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const suffix = this.detail === undefined ? "" : `: ${this.detail}`;
    const codePart =
      this.kapCode !== undefined
        ? ` (KAP ${this.kapCode})`
        : this.httpStatus !== undefined
          ? ` (HTTP ${this.httpStatus})`
          : "";
    return `Kimi server ${this.operation} failed${codePart}${suffix}.`;
  }
}

export class KimiServerTimeoutError extends Schema.TaggedError<
  KimiServerTimeoutError,
  { readonly brand: unique symbol }
>()("KimiServerTimeoutError", {
  operation: Schema.String,
  timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
}) {
  override get message(): string {
    return `Kimi server ${this.operation} failed: timed out after ${this.timeoutMs}ms.`;
  }
}

export interface KimiServerClientOptions {
  /** External KAP server URL (e.g. `http://127.0.0.1:58627`). When omitted, spawns `kimi web --port 0 --json`. */
  readonly serverUrl?: string | undefined;
  /** Optional bearer token for an external `serverUrl`. */
  readonly serverToken?: string | undefined;
  /** CLI binary path when spawning `kimi web --port 0 --json`. */
  readonly binaryPath?: string | undefined;
  /** Environment variables for spawned `kimi web` (including `KIMI_CODE_HOME` if configured). */
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** Optional working directory for spawned `kimi web`. */
  readonly cwd?: string | undefined;
  /** Extra validated CLI arguments passed to `kimi web`. */
  readonly launchArgs?: ReadonlyArray<string> | undefined;
  /** Default HTTP / WS request timeout in milliseconds. */
  readonly requestTimeoutMs?: number | undefined;
  /** Startup timeout in milliseconds when spawning `kimi web --port 0 --json`. */
  readonly startupTimeoutMs?: number | undefined;
}

export interface KimiListSessionsQuery {
  readonly workspaceId?: string | undefined;
  readonly archived?: "false" | "true" | "all" | undefined;
  readonly query?: string | undefined;
  readonly sort?: "updated_at_desc" | "updated_at_asc" | "created_at_desc" | undefined;
  readonly pageSize?: number | undefined;
  readonly pageToken?: string | undefined;
}

export interface KimiListSessionsResult {
  readonly items: ReadonlyArray<KimiSession>;
  readonly total: number;
  readonly hasMore: boolean;
  readonly nextPageToken?: string;
}

export interface KimiCreateSessionInput {
  readonly workspaceId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly title?: string | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  readonly agentConfig?: KimiAgentConfig | undefined;
  readonly environmentId?: string | undefined;
  readonly environmentCwd?: string | undefined;
}

export interface KimiUpdateSessionProfileInput {
  readonly title?: string | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  readonly agentConfig?: KimiAgentConfig | undefined;
}

export interface KimiSubmitPromptInput {
  readonly content: ReadonlyArray<KimiMessageContentInput>;
  readonly promptId?: string | undefined;
  readonly agentId?: string | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  readonly disabledTools?: ReadonlyArray<string> | undefined;
  readonly skills?: ReadonlyArray<KimiPromptSkillInput> | undefined;
}

export interface KimiSessionEventStream {
  readonly sessionId: string;
  readonly events: Queue.Queue<KimiWsServerFrame, KimiServerError>;
  readonly unsubscribe: (timeoutMs?: number) => Effect.Effect<void>;
}

export interface KimiWebSocketConnection {
  /** All parsed non-ping, non-command-response frames arriving on this connection. */
  readonly events: Queue.Queue<KimiWsServerFrame, KimiServerError>;
  readonly subscribe: (
    sessionId: string,
    agentIds?: ReadonlyArray<string>,
    timeoutMs?: number,
  ) => Effect.Effect<void, KimiServerError | KimiServerTimeoutError>;
  readonly unsubscribe: (
    sessionId: string,
    agentIds?: ReadonlyArray<string>,
    timeoutMs?: number,
  ) => Effect.Effect<void, KimiServerError | KimiServerTimeoutError>;
  /**
   * Registers a session-filtered event queue BEFORE sending `subscribe` so initial `turns`,
   * `agent`, and pending `interaction` frames are never lost to races.
   */
  readonly openSessionStream: (
    sessionId: string,
    agentIds?: ReadonlyArray<string>,
    timeoutMs?: number,
  ) => Effect.Effect<KimiSessionEventStream, KimiServerError | KimiServerTimeoutError, Scope.Scope>;
  readonly watchTask: (input: {
    readonly sessionId: string;
    readonly agentId: string;
    readonly taskId: string;
    readonly sinceOffset?: number | undefined;
    readonly tailBytes?: number | undefined;
    readonly timeoutMs?: number | undefined;
  }) => Effect.Effect<KimiTask | undefined, KimiServerError | KimiServerTimeoutError>;
  readonly unwatchTask: (input: {
    readonly sessionId: string;
    readonly agentId: string;
    readonly taskId: string;
    readonly timeoutMs?: number | undefined;
  }) => Effect.Effect<void, KimiServerError | KimiServerTimeoutError>;
  readonly stopTask: (input: {
    readonly sessionId: string;
    readonly agentId: string;
    readonly taskId: string;
    readonly timeoutMs?: number | undefined;
  }) => Effect.Effect<KimiTask | undefined, KimiServerError | KimiServerTimeoutError>;
  readonly backgroundTask: (input: {
    readonly sessionId: string;
    readonly agentId: string;
    readonly taskId: string;
    readonly timeoutMs?: number | undefined;
  }) => Effect.Effect<KimiTask | undefined, KimiServerError | KimiServerTimeoutError>;
  readonly closed: Effect.Effect<void, KimiServerError>;
  readonly close: Effect.Effect<void>;
}

export interface KimiServerClient {
  readonly origin: string;
  readonly wsUrl: string;
  readonly managed: boolean;
  readonly protocolVersion: string | undefined;

  readonly getMeta: (
    timeoutMs?: number,
  ) => Effect.Effect<KimiMeta, KimiServerError | KimiServerTimeoutError>;
  readonly getAuth: (
    timeoutMs?: number,
  ) => Effect.Effect<KimiAuthInfo, KimiServerError | KimiServerTimeoutError>;
  readonly getUserInfo: (
    provider?: string,
    timeoutMs?: number,
  ) => Effect.Effect<KimiOauthUserInfo, KimiServerError | KimiServerTimeoutError>;
  readonly getUsage: (
    provider?: string,
    timeoutMs?: number,
  ) => Effect.Effect<KimiOauthUsage, KimiServerError | KimiServerTimeoutError>;
  readonly logoutOAuth: (
    provider?: string,
    timeoutMs?: number,
  ) => Effect.Effect<void, KimiServerError | KimiServerTimeoutError>;
  readonly getConfig: (
    timeoutMs?: number,
  ) => Effect.Effect<KimiConfig, KimiServerError | KimiServerTimeoutError>;
  readonly listModels: (
    timeoutMs?: number,
  ) => Effect.Effect<ReadonlyArray<KimiModelItem>, KimiServerError | KimiServerTimeoutError>;
  readonly listWorkspaces: (
    timeoutMs?: number,
  ) => Effect.Effect<ReadonlyArray<KimiWorkspace>, KimiServerError | KimiServerTimeoutError>;
  readonly listSessions: (
    query?: KimiListSessionsQuery,
    timeoutMs?: number,
  ) => Effect.Effect<KimiListSessionsResult, KimiServerError | KimiServerTimeoutError>;
  readonly getSession: (
    sessionId: string,
    timeoutMs?: number,
  ) => Effect.Effect<KimiSession, KimiServerError | KimiServerTimeoutError>;
  readonly createSession: (
    input: KimiCreateSessionInput,
    timeoutMs?: number,
  ) => Effect.Effect<KimiSession, KimiServerError | KimiServerTimeoutError>;
  readonly updateSessionProfile: (
    sessionId: string,
    input: KimiUpdateSessionProfileInput,
    timeoutMs?: number,
  ) => Effect.Effect<KimiSessionProfileResult, KimiServerError | KimiServerTimeoutError>;
  readonly submitPrompt: (
    sessionId: string,
    input: KimiSubmitPromptInput,
    timeoutMs?: number,
  ) => Effect.Effect<KimiPromptSubmission, KimiServerError | KimiServerTimeoutError>;
  readonly steerSession: (
    sessionId: string,
    input: KimiSubmitPromptInput,
    timeoutMs?: number,
  ) => Effect.Effect<KimiPromptSubmission, KimiServerError | KimiServerTimeoutError>;
  readonly cancelSession: (
    sessionId: string,
    input?: {
      readonly agentId?: string | undefined;
      readonly includeBackground?: boolean | undefined;
    },
    timeoutMs?: number,
  ) => Effect.Effect<{ readonly cancelled: boolean }, KimiServerError | KimiServerTimeoutError>;
  readonly continueSession: (
    sessionId: string,
    timeoutMs?: number,
  ) => Effect.Effect<{ readonly continued: boolean }, KimiServerError | KimiServerTimeoutError>;
  readonly compactSession: (
    sessionId: string,
    input?: { readonly instruction?: string | undefined },
    timeoutMs?: number,
  ) => Effect.Effect<void, KimiServerError | KimiServerTimeoutError>;
  readonly forkSession: (
    sessionId: string,
    input?: {
      readonly title?: string | undefined;
      readonly metadata?: Readonly<Record<string, unknown>> | undefined;
      readonly turnIndex?: number | undefined;
    },
    timeoutMs?: number,
  ) => Effect.Effect<KimiSession, KimiServerError | KimiServerTimeoutError>;
  readonly undoSession: (
    sessionId: string,
    input: { readonly turnId: string; readonly agentId?: string | undefined },
    timeoutMs?: number,
  ) => Effect.Effect<KimiUndoResult, KimiServerError | KimiServerTimeoutError>;
  readonly archiveSession: (
    sessionId: string,
    timeoutMs?: number,
  ) => Effect.Effect<{ readonly archived: boolean }, KimiServerError | KimiServerTimeoutError>;
  readonly deleteSession: (
    sessionId: string,
    input?: {
      readonly removeWorktree?: boolean | undefined;
      readonly deleteBranch?: boolean | undefined;
    },
    timeoutMs?: number,
  ) => Effect.Effect<{ readonly deleted: boolean }, KimiServerError | KimiServerTimeoutError>;
  readonly waitSession: (
    sessionId: string,
    input?: { readonly timeoutMs?: number | undefined },
    requestTimeoutMs?: number,
  ) => Effect.Effect<KimiWaitResult, KimiServerError | KimiServerTimeoutError>;
  readonly listTurns: (
    sessionId: string,
    options?: {
      readonly agentId?: string | undefined;
      readonly beforeOrdinal?: number | undefined;
      readonly pageSize?: number | undefined;
    },
    timeoutMs?: number,
  ) => Effect.Effect<KimiTurnsPage, KimiServerError | KimiServerTimeoutError>;
  readonly listInteractions: (
    sessionId: string,
    timeoutMs?: number,
  ) => Effect.Effect<ReadonlyArray<KimiInteraction>, KimiServerError | KimiServerTimeoutError>;
  readonly answerInteraction: (
    sessionId: string,
    interactionId: string,
    payload: KimiInteractionAnswerPayload,
    timeoutMs?: number,
  ) => Effect.Effect<KimiInteractionAnswerResult, KimiServerError | KimiServerTimeoutError>;
  readonly listSessionSkills: (
    sessionId: string,
    timeoutMs?: number,
  ) => Effect.Effect<ReadonlyArray<KimiSkillItem>, KimiServerError | KimiServerTimeoutError>;
  readonly listWorkspaceSkills: (
    workspaceId: string,
    timeoutMs?: number,
  ) => Effect.Effect<ReadonlyArray<KimiSkillItem>, KimiServerError | KimiServerTimeoutError>;
  readonly uploadFile: (
    input: {
      readonly data: Uint8Array;
      readonly filename: string;
      readonly mediaType?: string | undefined;
      readonly expiresInSec?: number | undefined;
    },
    timeoutMs?: number,
  ) => Effect.Effect<KimiUploadedFile, KimiServerError | KimiServerTimeoutError>;
  readonly listMcpServers: (
    cwd?: string,
    timeoutMs?: number,
  ) => Effect.Effect<ReadonlyArray<KimiMcpServerEntry>, KimiServerError | KimiServerTimeoutError>;
  readonly upsertMcpServer: (
    name: string,
    config: KimiMcpServerConfig,
    cwd?: string,
    timeoutMs?: number,
  ) => Effect.Effect<ReadonlyArray<KimiMcpServerEntry>, KimiServerError | KimiServerTimeoutError>;
  readonly deleteMcpServer: (
    name: string,
    cwd?: string,
    timeoutMs?: number,
  ) => Effect.Effect<ReadonlyArray<KimiMcpServerEntry>, KimiServerError | KimiServerTimeoutError>;
  readonly shutdown: (timeoutMs?: number) => Effect.Effect<void>;

  readonly connectWebSocket: (
    timeoutMs?: number,
  ) => Effect.Effect<
    KimiWebSocketConnection,
    KimiServerError | KimiServerTimeoutError,
    Scope.Scope
  >;
  readonly openSessionStream: (
    sessionId: string,
    agentIds?: ReadonlyArray<string>,
    timeoutMs?: number,
  ) => Effect.Effect<KimiSessionEventStream, KimiServerError | KimiServerTimeoutError, Scope.Scope>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 1_500;
const TERMINATION_GRACE = Duration.seconds(1);
const TERMINATION_POLL_INTERVAL = Duration.millis(20);
const ERROR_DETAIL_MAX_CHARS = 300;

function summarizeDetail(detail: string | undefined): string | undefined {
  if (detail === undefined) return undefined;
  const trimmed = detail.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length > ERROR_DETAIL_MAX_CHARS
    ? `${trimmed.slice(0, ERROR_DETAIL_MAX_CHARS)}…`
    : trimmed;
}

function encodeSegment(segment: string): string {
  return encodeURIComponent(segment);
}

function formatErrorCause(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim().length > 0) {
    return cause.message.trim();
  }
  return typeof cause === "string" ? cause : "unexpected transport error";
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

/**
 * `hasExited` is checked before each signal so recycled OS pids never receive SIGKILL.
 */
const terminateKimiProcess = Effect.fn("KimiServer.terminateProcess")(function* (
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

const isKimiServerError = Schema.is(KimiServerError);

interface ManagedSpawnResult {
  readonly origin: string;
  readonly wsUrl: string;
  readonly token: string;
  readonly protocolVersion: string | undefined;
  readonly terminateProcess: Effect.Effect<void>;
}

const spawnManagedKimiServer = Effect.fn("KimiServer.spawnManaged")(function* (
  options: KimiServerClientOptions,
  scope: Scope.Scope,
  requestShutdown: (origin: string, token: string, timeoutMs: number) => Effect.Effect<void>,
): Effect.fn.Return<
  ManagedSpawnResult,
  KimiServerError | KimiServerTimeoutError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const binaryPath = options.binaryPath?.trim() || "kimi";
  const childEnv: NodeJS.ProcessEnv = options.env ? { ...options.env } : { ...process.env };
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const args = ["web", "--port", "0", "--json", ...(options.launchArgs ?? [])];

  const spawnCommand = yield* resolveSpawnCommand(binaryPath, args, { env: childEnv }).pipe(
    Effect.mapError((cause) => new KimiServerError({ operation: "spawn", cause })),
  );

  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: childEnv,
        extendEnv: false,
        shell: spawnCommand.shell,
        detached: platform !== "win32",
        stdin: "ignore",
      }),
    )
    .pipe(Effect.mapError((cause) => new KimiServerError({ operation: "spawn", cause })));

  let childExited = false;
  let readyOrigin: string | undefined;
  let readyToken: string | undefined;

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
      : terminateKimiProcess(killProcessGroup, hasExited, processGroupGone);

  // Register teardown immediately after spawn so interrupted startup never leaks a `kimi web` server.
  yield* Scope.addFinalizer(
    scope,
    Effect.suspend(() =>
      readyOrigin !== undefined && readyToken !== undefined && !hasExited()
        ? requestShutdown(readyOrigin, readyToken, 1_000).pipe(Effect.andThen(terminateProcess))
        : terminateProcess,
    ).pipe(Effect.ignore, Effect.uninterruptible),
  );

  const readyDeferred = yield* Deferred.make<
    {
      readonly origin: string;
      readonly wsUrl: string;
      readonly token: string;
      readonly protocolVersion: string | undefined;
    },
    KimiServerError
  >();

  const exitDeferred = yield* Deferred.make<number, KimiServerError>();

  // Watch process exit so early crashes populate exitDeferred for startup diagnosis.
  yield* child.exitCode.pipe(
    Effect.matchEffect({
      onFailure: (cause) =>
        Deferred.fail(exitDeferred, new KimiServerError({ operation: "startup", cause })).pipe(
          Effect.andThen(
            Deferred.fail(readyDeferred, new KimiServerError({ operation: "startup", cause })),
          ),
          Effect.asVoid,
        ),
      onSuccess: (code) =>
        Effect.suspend(() => {
          childExited = true;
          const numericCode = Number(code);
          return Deferred.succeed(exitDeferred, numericCode).pipe(
            Effect.andThen(
              Deferred.fail(
                readyDeferred,
                new KimiServerError({
                  operation: "startup",
                  detail: `kimi web exited with code ${numericCode} before printing ready JSON`,
                }),
              ),
            ),
            Effect.asVoid,
          );
        }),
    }),
    Effect.forkIn(scope),
  );

  // Drain stdout in a background fiber; line 1 carries the KAP ready JSON.
  yield* Effect.gen(function* () {
    let buffer = "";
    let resolved = false;
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          if (resolved) return;
          buffer += chunk;
          let newlineIndex = buffer.indexOf("\n");
          while (newlineIndex >= 0) {
            const rawLine = buffer.slice(0, newlineIndex).replace(/\r$/, "").trim();
            buffer = buffer.slice(newlineIndex + 1);
            if (rawLine.length > 0) {
              const ready = parseKimiServerReadyLine(rawLine);
              if (ready !== undefined) {
                resolved = true;
                readyOrigin = ready.origin;
                readyToken = ready.token;
                yield* Deferred.succeed(readyDeferred, {
                  origin: ready.origin,
                  wsUrl: ready.wsUrl,
                  token: ready.token,
                  protocolVersion: ready.protocolVersion,
                });
                return;
              }
              yield* Effect.logDebug("Ignoring non-ready kimi web stdout line during startup.", {
                lineLength: rawLine.length,
              });
            }
            newlineIndex = buffer.indexOf("\n");
          }
        }),
      ),
    );
    if (!resolved) {
      const trailing = buffer.trim();
      const ready = trailing.length > 0 ? parseKimiServerReadyLine(trailing) : undefined;
      if (ready !== undefined) {
        readyOrigin = ready.origin;
        readyToken = ready.token;
        yield* Deferred.succeed(readyDeferred, {
          origin: ready.origin,
          wsUrl: ready.wsUrl,
          token: ready.token,
          protocolVersion: ready.protocolVersion,
        });
      } else {
        // Wait briefly for exitCode so fast crashes report their exit code instead of bare EOF.
        const maybeExitCode = yield* Deferred.await(exitDeferred).pipe(
          Effect.timeoutOption(Duration.millis(250)),
          Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
          Effect.orElseSucceed(() => Option.none<number>()),
        );
        yield* Deferred.fail(
          readyDeferred,
          new KimiServerError({
            operation: "startup",
            detail: Option.isSome(maybeExitCode)
              ? `kimi web exited with code ${maybeExitCode.value} before printing ready JSON`
              : "kimi web closed stdout before emitting ready JSON",
          }),
        );
      }
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Deferred.fail(readyDeferred, new KimiServerError({ operation: "startup", cause })).pipe(
        Effect.asVoid,
      ),
    ),
    Effect.forkIn(scope),
  );

  // Drain stderr without retaining unbounded memory or logging sensitive content.
  yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      chunk.trim().length === 0
        ? Effect.void
        : Effect.logDebug("kimi web stderr", { stderrLength: chunk.length }),
    ),
    Effect.ignore,
    Effect.forkIn(scope),
  );

  const ready = yield* Deferred.await(readyDeferred).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(startupTimeoutMs),
      orElse: () =>
        Effect.fail(
          new KimiServerTimeoutError({ operation: "startup", timeoutMs: startupTimeoutMs }),
        ),
    }),
  );

  return {
    ...ready,
    terminateProcess,
  };
});

type WsInboxEvent =
  | { readonly _tag: "open" }
  | { readonly _tag: "message"; readonly text: string }
  | { readonly _tag: "error"; readonly error: KimiServerError }
  | { readonly _tag: "close"; readonly code: number; readonly reason: string };

interface PendingWsCommand {
  readonly operation: string;
  readonly deferred: Deferred.Deferred<KimiWsResponseFrame, KimiServerError>;
}

export const makeKimiServerClient = Effect.fn("KimiServer.makeClient")(function* (
  options: KimiServerClientOptions = {},
): Effect.fn.Return<
  KimiServerClient,
  KimiServerError | KimiServerTimeoutError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  const scope = yield* Effect.scope;
  const maybeHttpClient = yield* Effect.serviceOption(HttpClient.HttpClient);
  const httpClient = Option.isSome(maybeHttpClient)
    ? maybeHttpClient.value
    : yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
  const defaultTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const postShutdownBestEffort = (
    targetOrigin: string,
    targetToken: string | undefined,
    timeoutMs: number,
  ): Effect.Effect<void> => {
    const base = HttpClientRequest.post(`${targetOrigin}/api/v1/shutdown`).pipe(
      HttpClientRequest.bodyJsonUnsafe({}),
    );
    const req =
      targetToken !== undefined ? base.pipe(HttpClientRequest.bearerToken(targetToken)) : base;
    return httpClient
      .execute(req)
      .pipe(
        Effect.timeoutOption(Duration.millis(timeoutMs)),
        Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
        Effect.ignore,
        Effect.asVoid,
      );
  };

  const configuredOrigin = options.serverUrl?.trim().replace(/\/+$/, "");
  let origin: string;
  let wsUrl: string;
  let token: string | undefined;
  let protocolVersion: string | undefined;
  let managed: boolean;
  let terminateProcess: Effect.Effect<void>;

  if (configuredOrigin && configuredOrigin.length > 0) {
    origin = configuredOrigin;
    wsUrl = deriveKimiWsUrl(configuredOrigin);
    token = options.serverToken?.trim() || undefined;
    protocolVersion = undefined;
    managed = false;
    terminateProcess = Effect.void;
  } else {
    const spawned = yield* spawnManagedKimiServer(options, scope, (o, t, ms) =>
      postShutdownBestEffort(o, t, ms),
    );
    origin = spawned.origin;
    wsUrl = spawned.wsUrl;
    token = spawned.token;
    protocolVersion = spawned.protocolVersion;
    managed = true;
    terminateProcess = spawned.terminateProcess;
  }

  const requestRaw = Effect.fn("KimiServer.request")(function* (input: {
    readonly operation: string;
    readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    readonly path: string;
    readonly body?: unknown;
    readonly formData?: FormData;
    readonly timeoutMs?: number | undefined;
  }): Effect.fn.Return<unknown, KimiServerError | KimiServerTimeoutError> {
    const timeoutMs = input.timeoutMs ?? defaultTimeoutMs;
    const url = `${origin}${input.path}`;
    let req = HttpClientRequest.make(input.method)(url);
    if (token !== undefined) {
      req = req.pipe(HttpClientRequest.bearerToken(token));
    }
    if (input.formData !== undefined) {
      req = req.pipe(HttpClientRequest.bodyFormData(input.formData));
    } else if (input.body !== undefined) {
      req = req.pipe(HttpClientRequest.bodyJsonUnsafe(input.body));
    }

    const response = yield* httpClient.execute(req).pipe(
      Effect.mapError(
        (cause) =>
          new KimiServerError({
            operation: input.operation,
            detail: summarizeDetail(formatErrorCause(cause)),
            cause,
          }),
      ),
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () =>
          Effect.fail(new KimiServerTimeoutError({ operation: input.operation, timeoutMs })),
      }),
    );

    const text = yield* response.text.pipe(
      Effect.mapError(
        (cause) =>
          new KimiServerError({
            operation: input.operation,
            httpStatus: response.status,
            detail: summarizeDetail(formatErrorCause(cause)),
            cause,
          }),
      ),
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () =>
          Effect.fail(new KimiServerTimeoutError({ operation: input.operation, timeoutMs })),
      }),
    );

    const statusOk = response.status >= 200 && response.status < 300;
    const parsedRecord = text.trim().length > 0 ? parseKimiJsonRecord(text) : undefined;
    const envelope = parsedRecord !== undefined ? parseKimiEnvelope(parsedRecord) : undefined;

    if (envelope !== undefined) {
      if (envelope.code !== 0) {
        return yield* new KimiServerError({
          operation: input.operation,
          httpStatus: response.status,
          kapCode: envelope.code,
          requestId: envelope.request_id,
          detail: summarizeDetail(envelope.msg) ?? `KAP error code ${envelope.code}`,
          ...(envelope.details !== undefined ? { details: envelope.details } : {}),
        });
      }
      if (!statusOk) {
        return yield* new KimiServerError({
          operation: input.operation,
          httpStatus: response.status,
          requestId: envelope.request_id,
          detail: summarizeDetail(envelope.msg) ?? `HTTP ${response.status}`,
        });
      }
      return envelope.data;
    }

    if (!statusOk) {
      return yield* new KimiServerError({
        operation: input.operation,
        httpStatus: response.status,
        detail: summarizeDetail(text) ?? `HTTP ${response.status}`,
      });
    }

    return yield* new KimiServerError({
      operation: input.operation,
      httpStatus: response.status,
      detail: "Response did not match KAP JSON envelope `{ code, msg, data, request_id }`",
    });
  });

  const requireParsed = <T>(
    operation: string,
    parsed: T | undefined,
    expected: string,
  ): Effect.Effect<T, KimiServerError> =>
    parsed !== undefined
      ? Effect.succeed(parsed)
      : Effect.fail(
          new KimiServerError({
            operation,
            detail: `Invalid KAP response payload (expected ${expected})`,
          }),
        );

  const getMeta: KimiServerClient["getMeta"] = (timeoutMs) =>
    requestRaw({ operation: "getMeta", method: "GET", path: "/api/v1/meta", timeoutMs }).pipe(
      Effect.flatMap((data) => requireParsed("getMeta", parseKimiMeta(data), "meta")),
    );

  const getAuth: KimiServerClient["getAuth"] = (timeoutMs) =>
    requestRaw({ operation: "getAuth", method: "GET", path: "/api/v1/auth", timeoutMs }).pipe(
      Effect.flatMap((data) => requireParsed("getAuth", parseKimiAuthInfo(data), "auth")),
    );

  const getUserInfo: KimiServerClient["getUserInfo"] = (provider, timeoutMs) => {
    const query = provider ? `?provider=${encodeURIComponent(provider)}` : "";
    return requestRaw({
      operation: "getUserInfo",
      method: "GET",
      path: `/api/v1/oauth/userinfo${query}`,
      timeoutMs,
    }).pipe(
      Effect.flatMap((data) =>
        requireParsed("getUserInfo", parseKimiOauthUserInfo(data), "oauth userinfo"),
      ),
    );
  };

  const getUsage: KimiServerClient["getUsage"] = (provider, timeoutMs) => {
    const query = provider ? `?provider=${encodeURIComponent(provider)}` : "";
    return requestRaw({
      operation: "getUsage",
      method: "GET",
      path: `/api/v1/oauth/usage${query}`,
      timeoutMs,
    }).pipe(
      Effect.flatMap((data) => requireParsed("getUsage", parseKimiOauthUsage(data), "oauth usage")),
    );
  };

  const logoutOAuth: KimiServerClient["logoutOAuth"] = (provider, timeoutMs) =>
    requestRaw({
      operation: "logoutOAuth",
      method: "POST",
      path: "/api/v1/oauth/logout",
      body: provider !== undefined ? { provider } : {},
      timeoutMs,
    }).pipe(Effect.asVoid);

  const getConfig: KimiServerClient["getConfig"] = (timeoutMs) =>
    requestRaw({ operation: "getConfig", method: "GET", path: "/api/v1/config", timeoutMs }).pipe(
      Effect.flatMap((data) => requireParsed("getConfig", parseKimiConfig(data), "config")),
    );

  const listModels: KimiServerClient["listModels"] = (timeoutMs) =>
    requestRaw({ operation: "listModels", method: "GET", path: "/api/v1/models", timeoutMs }).pipe(
      Effect.map(parseKimiModelsResponse),
    );

  const listWorkspaces: KimiServerClient["listWorkspaces"] = (timeoutMs) =>
    requestRaw({
      operation: "listWorkspaces",
      method: "GET",
      path: "/api/v1/workspaces",
      timeoutMs,
    }).pipe(Effect.map(parseKimiWorkspacesResponse));

  const listSessions: KimiServerClient["listSessions"] = Effect.fn("KimiServer.listSessions")(
    function* (query?: KimiListSessionsQuery, timeoutMs?: number) {
      const params = new URLSearchParams();
      if (query?.workspaceId) params.set("workspace_id", query.workspaceId);
      if (query?.archived) params.set("archived", query.archived);
      if (query?.query) params.set("query", query.query);
      if (query?.sort) params.set("sort", query.sort);
      if (query?.pageSize !== undefined) params.set("page_size", String(query.pageSize));
      if (query?.pageToken) params.set("page_token", query.pageToken);
      const qs = params.toString();
      const data = yield* requestRaw({
        operation: "listSessions",
        method: "GET",
        path: `/api/v1/sessions${qs.length > 0 ? `?${qs}` : ""}`,
        timeoutMs,
      });
      const rawItems = kimiRecordArray(data, "items") ?? [];
      const items: KimiSession[] = [];
      for (const entry of rawItems) {
        const parsed = parseKimiSession(entry);
        if (parsed !== undefined) items.push(parsed);
      }
      const total = kimiRecordNumber(data, "total") ?? items.length;
      const hasMore = kimiRecordBoolean(data, "has_more") ?? false;
      const nextPageToken = kimiRecordNonEmptyString(data, "next_page_token");
      return {
        items,
        total,
        hasMore,
        ...(nextPageToken !== undefined ? { nextPageToken } : {}),
      } satisfies KimiListSessionsResult;
    },
  );

  const getSession: KimiServerClient["getSession"] = (sessionId, timeoutMs) =>
    requestRaw({
      operation: "getSession",
      method: "GET",
      path: `/api/v1/sessions/${encodeSegment(sessionId)}`,
      timeoutMs,
    }).pipe(
      Effect.flatMap((data) => requireParsed("getSession", parseKimiSession(data), "session")),
    );

  const createSession: KimiServerClient["createSession"] = (input, timeoutMs) =>
    requestRaw({
      operation: "createSession",
      method: "POST",
      path: "/api/v1/sessions",
      body: {
        ...(input.workspaceId !== undefined ? { workspace_id: input.workspaceId } : {}),
        ...(input.workspaceRoot !== undefined ? { workspace_root: input.workspaceRoot } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
        ...(input.agentConfig !== undefined ? { agent_config: input.agentConfig } : {}),
        ...(input.environmentId !== undefined ? { environment_id: input.environmentId } : {}),
        ...(input.environmentCwd !== undefined ? { environment_cwd: input.environmentCwd } : {}),
      },
      timeoutMs,
    }).pipe(
      Effect.flatMap((data) => requireParsed("createSession", parseKimiSession(data), "session")),
    );

  const updateSessionProfile: KimiServerClient["updateSessionProfile"] = (
    sessionId,
    input,
    timeoutMs,
  ) =>
    requestRaw({
      operation: "updateSessionProfile",
      method: "POST",
      path: `/api/v1/sessions/${encodeSegment(sessionId)}/profile`,
      body: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
        ...(input.agentConfig !== undefined ? { agent_config: input.agentConfig } : {}),
      },
      timeoutMs,
    }).pipe(
      Effect.flatMap((data) =>
        requireParsed(
          "updateSessionProfile",
          parseKimiSessionProfileResult(data),
          "session profile",
        ),
      ),
    );

  const buildPromptBody = (input: KimiSubmitPromptInput) => ({
    content: input.content,
    ...(input.promptId !== undefined ? { prompt_id: input.promptId } : {}),
    ...(input.agentId !== undefined ? { agent_id: input.agentId } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    ...(input.disabledTools !== undefined ? { disabled_tools: input.disabledTools } : {}),
    ...(input.skills !== undefined && input.skills.length > 0 ? { skills: input.skills } : {}),
  });

  const submitPrompt: KimiServerClient["submitPrompt"] = (sessionId, input, timeoutMs) =>
    requestRaw({
      operation: "submitPrompt",
      method: "POST",
      path: `/api/v1/sessions/${encodeSegment(sessionId)}/prompts`,
      body: buildPromptBody(input),
      timeoutMs,
    }).pipe(
      Effect.flatMap((data) =>
        requireParsed("submitPrompt", parseKimiPromptSubmission(data), "prompt submission"),
      ),
    );

  const steerSession: KimiServerClient["steerSession"] = (sessionId, input, timeoutMs) =>
    requestRaw({
      operation: "steerSession",
      method: "POST",
      path: `/api/v1/sessions/${encodeSegment(sessionId)}/steer`,
      body: buildPromptBody(input),
      timeoutMs,
    }).pipe(
      Effect.flatMap((data) =>
        requireParsed("steerSession", parseKimiPromptSubmission(data), "steer submission"),
      ),
    );

  const cancelSession: KimiServerClient["cancelSession"] = (sessionId, input, timeoutMs) =>
    requestRaw({
      operation: "cancelSession",
      method: "POST",
      path: `/api/v1/sessions/${encodeSegment(sessionId)}:cancel`,
      body: {
        ...(input?.agentId !== undefined ? { agent_id: input.agentId } : {}),
        ...(input?.includeBackground !== undefined
          ? { include_background: input.includeBackground }
          : {}),
      },
      timeoutMs,
    }).pipe(
      Effect.map((data) => ({
        cancelled: kimiRecordBoolean(data, "cancelled") ?? false,
      })),
    );

  const continueSession: KimiServerClient["continueSession"] = (sessionId, timeoutMs) =>
    requestRaw({
      operation: "continueSession",
      method: "POST",
      path: `/api/v1/sessions/${encodeSegment(sessionId)}:continue`,
      body: {},
      timeoutMs,
    }).pipe(
      Effect.map((data) => ({
        continued: kimiRecordBoolean(data, "continued") ?? true,
      })),
    );

  const compactSession: KimiServerClient["compactSession"] = (sessionId, input, timeoutMs) =>
    requestRaw({
      operation: "compactSession",
      method: "POST",
      path: `/api/v1/sessions/${encodeSegment(sessionId)}:compact`,
      body: input?.instruction !== undefined ? { instruction: input.instruction } : {},
      timeoutMs,
    }).pipe(Effect.asVoid);

  const forkSession: KimiServerClient["forkSession"] = (sessionId, input, timeoutMs) =>
    requestRaw({
      operation: "forkSession",
      method: "POST",
      path: `/api/v1/sessions/${encodeSegment(sessionId)}:fork`,
      body: {
        ...(input?.title !== undefined ? { title: input.title } : {}),
        ...(input?.metadata !== undefined ? { metadata: input.metadata } : {}),
        ...(input?.turnIndex !== undefined ? { turn_index: input.turnIndex } : {}),
      },
      timeoutMs,
    }).pipe(
      Effect.flatMap((data) => requireParsed("forkSession", parseKimiSession(data), "session")),
    );

  const undoSession: KimiServerClient["undoSession"] = (sessionId, input, timeoutMs) =>
    requestRaw({
      operation: "undoSession",
      method: "POST",
      path: `/api/v1/sessions/${encodeSegment(sessionId)}:undo`,
      body: {
        turn_id: input.turnId,
        ...(input.agentId !== undefined ? { agent_id: input.agentId } : {}),
      },
      timeoutMs,
    }).pipe(
      Effect.flatMap((data) => requireParsed("undoSession", parseKimiUndoResult(data), "undo")),
    );

  const archiveSession: KimiServerClient["archiveSession"] = (sessionId, timeoutMs) =>
    requestRaw({
      operation: "archiveSession",
      method: "POST",
      path: `/api/v1/sessions/${encodeSegment(sessionId)}:archive`,
      body: {},
      timeoutMs,
    }).pipe(
      Effect.map((data) => ({
        archived: kimiRecordBoolean(data, "archived") ?? true,
      })),
    );

  const deleteSession: KimiServerClient["deleteSession"] = (sessionId, input, timeoutMs) =>
    requestRaw({
      operation: "deleteSession",
      method: "POST",
      path: `/api/v1/sessions/${encodeSegment(sessionId)}:delete`,
      body: {
        ...(input?.removeWorktree !== undefined ? { remove_worktree: input.removeWorktree } : {}),
        ...(input?.deleteBranch !== undefined ? { delete_branch: input.deleteBranch } : {}),
      },
      timeoutMs,
    }).pipe(
      Effect.map((data) => ({
        deleted: kimiRecordBoolean(data, "deleted") ?? true,
      })),
    );

  const waitSession: KimiServerClient["waitSession"] = (sessionId, input, requestTimeoutMs) => {
    const serverWaitMs = input?.timeoutMs ?? 15_000;
    const effectiveRequestTimeoutMs =
      requestTimeoutMs ?? Math.max(defaultTimeoutMs, serverWaitMs + 10_000);
    return requestRaw({
      operation: "waitSession",
      method: "POST",
      path: `/api/v1/sessions/${encodeSegment(sessionId)}:wait`,
      body: { timeout_ms: serverWaitMs },
      timeoutMs: effectiveRequestTimeoutMs,
    }).pipe(
      Effect.flatMap((data) => requireParsed("waitSession", parseKimiWaitResult(data), "wait")),
    );
  };

  const listTurns: KimiServerClient["listTurns"] = Effect.fn("KimiServer.listTurns")(function* (
    sessionId: string,
    turnOptions?: {
      readonly agentId?: string | undefined;
      readonly beforeOrdinal?: number | undefined;
      readonly pageSize?: number | undefined;
    },
    timeoutMs?: number,
  ) {
    const agentId = turnOptions?.agentId ?? KIMI_MAIN_AGENT_ID;
    const params = new URLSearchParams();
    if (turnOptions?.beforeOrdinal !== undefined) {
      params.set("before_ordinal", String(turnOptions.beforeOrdinal));
    }
    if (turnOptions?.pageSize !== undefined) {
      params.set("page_size", String(turnOptions.pageSize));
    }
    const qs = params.toString();
    const data = yield* requestRaw({
      operation: "listTurns",
      method: "GET",
      path: `/api/v1/sessions/${encodeSegment(sessionId)}/agents/${encodeSegment(agentId)}/turns${qs.length > 0 ? `?${qs}` : ""}`,
      timeoutMs,
    });
    return yield* requireParsed("listTurns", parseKimiTurnsPage(data), "turns page");
  });

  const listInteractions: KimiServerClient["listInteractions"] = (sessionId, timeoutMs) =>
    requestRaw({
      operation: "listInteractions",
      method: "GET",
      path: `/api/v1/sessions/${encodeSegment(sessionId)}/interactions`,
      timeoutMs,
    }).pipe(Effect.map(parseKimiInteractionsResponse));

  const answerInteraction: KimiServerClient["answerInteraction"] = (
    sessionId,
    interactionId,
    payload,
    timeoutMs,
  ) =>
    requestRaw({
      operation: "answerInteraction",
      method: "POST",
      path: `/api/v1/sessions/${encodeSegment(sessionId)}/interactions/${encodeSegment(interactionId)}`,
      body: payload,
      timeoutMs,
    }).pipe(
      Effect.flatMap((data) =>
        requireParsed(
          "answerInteraction",
          parseKimiInteractionAnswerResult(data),
          "interaction answer",
        ),
      ),
    );

  const listSessionSkills: KimiServerClient["listSessionSkills"] = (sessionId, timeoutMs) =>
    requestRaw({
      operation: "listSessionSkills",
      method: "GET",
      path: `/api/v1/sessions/${encodeSegment(sessionId)}/skills`,
      timeoutMs,
    }).pipe(Effect.map(parseKimiSkillsResponse));

  const listWorkspaceSkills: KimiServerClient["listWorkspaceSkills"] = (workspaceId, timeoutMs) =>
    requestRaw({
      operation: "listWorkspaceSkills",
      method: "GET",
      path: `/api/v1/workspaces/${encodeSegment(workspaceId)}/skills`,
      timeoutMs,
    }).pipe(Effect.map(parseKimiSkillsResponse));

  const uploadFile: KimiServerClient["uploadFile"] = (input, timeoutMs) =>
    Effect.suspend(() => {
      const formData = new FormData();
      const copied = new Uint8Array(input.data.byteLength);
      copied.set(input.data);
      const blob = new Blob([copied], {
        type: input.mediaType ?? "application/octet-stream",
      });
      formData.append("file", blob, input.filename);
      formData.append("name", input.filename);
      if (input.expiresInSec !== undefined) {
        formData.append("expires_in_sec", String(input.expiresInSec));
      }
      return requestRaw({
        operation: "uploadFile",
        method: "POST",
        path: "/api/v1/files",
        formData,
        timeoutMs,
      }).pipe(
        Effect.flatMap((data) =>
          requireParsed("uploadFile", parseKimiUploadedFile(data), "uploaded file"),
        ),
      );
    });

  const mcpQuery = (cwd: string | undefined): string =>
    cwd && cwd.trim().length > 0 ? `?cwd=${encodeURIComponent(cwd)}` : "";

  const listMcpServers: KimiServerClient["listMcpServers"] = (cwd, timeoutMs) =>
    requestRaw({
      operation: "listMcpServers",
      method: "GET",
      path: `/api/v1/mcp/servers${mcpQuery(cwd)}`,
      timeoutMs,
    }).pipe(Effect.map(parseKimiMcpServersResponse));

  const upsertMcpServer: KimiServerClient["upsertMcpServer"] = (name, config, cwd, timeoutMs) =>
    requestRaw({
      operation: "upsertMcpServer",
      method: "PUT",
      path: `/api/v1/mcp/servers/${encodeSegment(name)}${mcpQuery(cwd)}`,
      body: config,
      timeoutMs,
    }).pipe(
      Effect.catchIf(
        (error) =>
          isKimiServerError(error) && error.kapCode === KIMI_ERROR_CODES.MCP_SERVER_NOT_FOUND,
        () =>
          requestRaw({
            operation: "upsertMcpServer",
            method: "POST",
            path: `/api/v1/mcp/servers${mcpQuery(cwd)}`,
            body: { name, ...config },
            timeoutMs,
          }),
      ),
      Effect.map(parseKimiMcpServersResponse),
    );

  const deleteMcpServer: KimiServerClient["deleteMcpServer"] = (name, cwd, timeoutMs) =>
    requestRaw({
      operation: "deleteMcpServer",
      method: "DELETE",
      path: `/api/v1/mcp/servers/${encodeSegment(name)}${mcpQuery(cwd)}`,
      timeoutMs,
    }).pipe(Effect.map(parseKimiMcpServersResponse));

  // ── WebSocket Client ────────────────────────────────────────────────────────

  const connectWebSocket: KimiServerClient["connectWebSocket"] = Effect.fn(
    "KimiServer.connectWebSocket",
  )(function* (timeoutMs = defaultTimeoutMs) {
    const wsScope = yield* Effect.scope;
    const inbox = yield* Queue.unbounded<WsInboxEvent>();
    const events = yield* Queue.unbounded<KimiWsServerFrame, KimiServerError>();
    const opened = yield* Deferred.make<void, KimiServerError>();
    const closed = yield* Deferred.make<void, KimiServerError>();
    const pendingCommands = new Map<string, PendingWsCommand>();
    const sessionQueues = new Map<string, Set<Queue.Queue<KimiWsServerFrame, KimiServerError>>>();
    let nextRequestId = 0;
    let transportError: KimiServerError | undefined;
    let isClosing = false;

    const ws = yield* Effect.try({
      try: () =>
        new WebSocket(wsUrl, {
          headers: token !== undefined ? { Authorization: `Bearer ${token}` } : undefined,
        }),
      catch: (cause) =>
        new KimiServerError({
          operation: "ws.connect",
          detail: summarizeDetail(formatErrorCause(cause)),
          cause,
        }),
    });

    const closeSocketSync = () => {
      isClosing = true;
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {
        // Ignore already-closed socket errors during cleanup.
      }
    };

    const failConnection = Effect.fn("KimiServer.ws.failConnection")(function* (
      error: KimiServerError,
    ) {
      if (transportError !== undefined) return;
      transportError = error;
      yield* Deferred.fail(opened, error).pipe(Effect.ignore);
      yield* Deferred.fail(closed, error).pipe(Effect.ignore);
      for (const [key, pending] of pendingCommands) {
        pendingCommands.delete(key);
        yield* Deferred.fail(pending.deferred, error).pipe(Effect.ignore);
      }
      yield* Queue.fail(events, error).pipe(Effect.ignore);
      for (const [sessionId, queues] of sessionQueues) {
        sessionQueues.delete(sessionId);
        for (const queue of queues) {
          yield* Queue.fail(queue, error).pipe(Effect.ignore);
        }
      }
    });

    const sendFrame =
      /* Avoid per-frame tracing spans on WS writes. */
      Effect.fnUntraced(function* (
        frame: KimiWsClientFrame,
      ): Effect.fn.Return<void, KimiServerError> {
        if (transportError !== undefined) {
          return yield* transportError;
        }
        if (ws.readyState !== WebSocket.OPEN) {
          return yield* new KimiServerError({
            operation: `ws.${frame.type}`,
            detail: "WebSocket is not open",
          });
        }
        const payload = encodeKimiJson(frame);
        yield* Effect.callback<void, KimiServerError>((resume) => {
          try {
            ws.send(payload, (err) => {
              if (err) {
                resume(
                  Effect.fail(
                    new KimiServerError({
                      operation: `ws.${frame.type}`,
                      detail: summarizeDetail(err.message),
                      cause: err,
                    }),
                  ),
                );
              } else {
                resume(Effect.void);
              }
            });
          } catch (cause) {
            resume(
              Effect.fail(
                new KimiServerError({
                  operation: `ws.${frame.type}`,
                  detail: summarizeDetail(formatErrorCause(cause)),
                  cause,
                }),
              ),
            );
          }
        });
      });

    ws.on("open", () => {
      Queue.offerUnsafe(inbox, { _tag: "open" });
    });

    ws.on("message", (data: RawData) => {
      const text = rawDataToString(data);
      // Respond to server `ping` heartbeats immediately so the 20s idle timeout never trips.
      const quickRecord = parseKimiJsonRecord(text);
      if (quickRecord?.["type"] === "ping") {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send('{"type":"pong"}');
          } catch {
            // Socket close/error events will surface the failure.
          }
        }
        return;
      }
      Queue.offerUnsafe(inbox, { _tag: "message", text });
    });

    ws.on("unexpected-response", (_req, res) => {
      Queue.offerUnsafe(inbox, {
        _tag: "error",
        error: new KimiServerError({
          operation: "ws.connect",
          httpStatus: res.statusCode,
          detail: `Unexpected HTTP ${res.statusCode ?? "unknown"} during WebSocket upgrade`,
        }),
      });
    });

    ws.on("error", (err) => {
      Queue.offerUnsafe(inbox, {
        _tag: "error",
        error: new KimiServerError({
          operation: "ws.transport",
          detail: summarizeDetail(err.message),
          cause: err,
        }),
      });
    });

    ws.on("close", (code, reasonBuf) => {
      const reason = Buffer.isBuffer(reasonBuf) ? reasonBuf.toString("utf8") : String(reasonBuf);
      Queue.offerUnsafe(inbox, { _tag: "close", code, reason });
    });

    yield* Scope.addFinalizer(
      wsScope,
      Effect.sync(closeSocketSync).pipe(
        Effect.andThen(
          failConnection(
            new KimiServerError({
              operation: "ws.close",
              detail: "Kimi WebSocket connection was closed",
            }),
          ),
        ),
        Effect.andThen(Queue.shutdown(inbox)),
        Effect.ignore,
        Effect.uninterruptible,
      ),
    );

    const handleWsEvent =
      /* Avoid per-frame tracing spans on streaming WebSocket messages. */
      Effect.fnUntraced(function* (event: WsInboxEvent) {
        switch (event._tag) {
          case "open": {
            yield* Deferred.succeed(opened, undefined).pipe(Effect.ignore);
            return;
          }
          case "error": {
            yield* failConnection(event.error);
            return;
          }
          case "close": {
            if (isClosing) {
              yield* Deferred.succeed(closed, undefined).pipe(Effect.ignore);
            }
            yield* failConnection(
              new KimiServerError({
                operation: "ws.close",
                detail:
                  event.reason.trim().length > 0
                    ? `WebSocket closed (${event.code}: ${event.reason})`
                    : `WebSocket closed (${event.code})`,
              }),
            );
            return;
          }
          case "message": {
            const record = parseKimiJsonRecord(event.text);
            if (record === undefined) {
              yield* Effect.logDebug("Dropping non-JSON Kimi WebSocket frame.", {
                frameLength: event.text.length,
              });
              return;
            }
            const frame = parseKimiWsServerFrame(record);
            if (frame === undefined) {
              yield* Effect.logDebug("Ignoring unrecognized Kimi WebSocket frame.", {
                type: Predicate.isString(record["type"]) ? record["type"] : "unknown",
              });
              return;
            }
            if (frame.type === "ping") {
              yield* sendFrame({ type: "pong" }).pipe(Effect.ignore);
              return;
            }
            if (frame.type === "response") {
              const pending = pendingCommands.get(frame.request_id);
              if (pending !== undefined) {
                pendingCommands.delete(frame.request_id);
                if (frame.code === 0) {
                  yield* Deferred.succeed(pending.deferred, frame).pipe(Effect.ignore);
                } else {
                  yield* Deferred.fail(
                    pending.deferred,
                    new KimiServerError({
                      operation: pending.operation,
                      kapCode: frame.code,
                      requestId: frame.request_id,
                      detail: summarizeDetail(frame.msg) ?? `KAP WS error code ${frame.code}`,
                    }),
                  ).pipe(Effect.ignore);
                }
              }
              return;
            }
            yield* Queue.offer(events, frame).pipe(Effect.ignore);
            const sessionId = extractKimiWsFrameSessionId(frame);
            if (sessionId !== undefined) {
              const queues = sessionQueues.get(sessionId);
              if (queues !== undefined) {
                for (const queue of queues) {
                  yield* Queue.offer(queue, frame).pipe(Effect.ignore);
                }
              }
            }
          }
        }
      });

    yield* Effect.forever(Queue.take(inbox).pipe(Effect.flatMap(handleWsEvent))).pipe(
      Effect.ignore,
      Effect.forkIn(wsScope),
    );

    yield* Deferred.await(opened).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () =>
          Effect.fail(new KimiServerTimeoutError({ operation: "ws.connect", timeoutMs })),
      }),
    );

    const sendCommand = Effect.fn("KimiServer.ws.command")(function* (
      buildFrame: (requestId: string) => KimiWsClientFrame,
      operation: string,
      cmdTimeoutMs = defaultTimeoutMs,
    ): Effect.fn.Return<KimiWsResponseFrame, KimiServerError | KimiServerTimeoutError> {
      const requestId = `kimi-ws-${++nextRequestId}`;
      const deferred = yield* Deferred.make<KimiWsResponseFrame, KimiServerError>();
      pendingCommands.set(requestId, { operation, deferred });
      const frame = buildFrame(requestId);
      yield* sendFrame(frame).pipe(
        Effect.tapError(() => Effect.sync(() => pendingCommands.delete(requestId))),
      );
      return yield* Deferred.await(deferred).pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(cmdTimeoutMs),
          orElse: () =>
            Effect.fail(new KimiServerTimeoutError({ operation, timeoutMs: cmdTimeoutMs })),
        }),
        Effect.onInterrupt(() => Effect.sync(() => pendingCommands.delete(requestId))),
        Effect.onError(() => Effect.sync(() => pendingCommands.delete(requestId))),
      );
    });

    const subscribe: KimiWebSocketConnection["subscribe"] = (sessionId, agentIds, cmdTimeoutMs) =>
      sendCommand(
        (requestId) => ({
          type: "subscribe",
          request_id: requestId,
          session_id: sessionId,
          ...(agentIds !== undefined && agentIds.length > 0 ? { agent_ids: agentIds } : {}),
        }),
        "ws.subscribe",
        cmdTimeoutMs,
      ).pipe(Effect.asVoid);

    const unsubscribe: KimiWebSocketConnection["unsubscribe"] = (
      sessionId,
      agentIds,
      cmdTimeoutMs,
    ) =>
      sendCommand(
        (requestId) => ({
          type: "unsubscribe",
          request_id: requestId,
          session_id: sessionId,
          ...(agentIds !== undefined && agentIds.length > 0 ? { agent_ids: agentIds } : {}),
        }),
        "ws.unsubscribe",
        cmdTimeoutMs,
      ).pipe(Effect.asVoid);

    const openSessionStream: KimiWebSocketConnection["openSessionStream"] = Effect.fn(
      "KimiServer.ws.openSessionStream",
    )(function* (sessionId, agentIds, cmdTimeoutMs) {
      const streamScope = yield* Effect.scope;
      const queue = yield* Queue.unbounded<KimiWsServerFrame, KimiServerError>();

      let set = sessionQueues.get(sessionId);
      if (set === undefined) {
        set = new Set();
        sessionQueues.set(sessionId, set);
      }
      set.add(queue);

      const detachQueue = () => {
        const current = sessionQueues.get(sessionId);
        if (current !== undefined) {
          current.delete(queue);
          if (current.size === 0) sessionQueues.delete(sessionId);
        }
      };

      const doUnsubscribe = (unsubTimeoutMs = 2_000): Effect.Effect<void> =>
        Effect.suspend(() => {
          const hadQueue = sessionQueues.get(sessionId)?.has(queue) ?? false;
          detachQueue();
          const remaining = sessionQueues.get(sessionId)?.size ?? 0;
          const sendUnsub =
            hadQueue && remaining === 0 && transportError === undefined
              ? unsubscribe(sessionId, agentIds, unsubTimeoutMs).pipe(Effect.ignore)
              : Effect.void;
          return sendUnsub.pipe(Effect.andThen(Queue.shutdown(queue).pipe(Effect.ignore)));
        }).pipe(Effect.uninterruptible);

      yield* subscribe(sessionId, agentIds, cmdTimeoutMs).pipe(
        Effect.tapError(() =>
          Effect.sync(detachQueue).pipe(Effect.andThen(Queue.shutdown(queue).pipe(Effect.ignore))),
        ),
      );

      yield* Scope.addFinalizer(streamScope, doUnsubscribe());

      return {
        sessionId,
        events: queue,
        unsubscribe: doUnsubscribe,
      } satisfies KimiSessionEventStream;
    });

    const watchTask: KimiWebSocketConnection["watchTask"] = (input) =>
      sendCommand(
        (requestId) => ({
          type: "task.watch",
          request_id: requestId,
          session_id: input.sessionId,
          agent_id: input.agentId,
          task_id: input.taskId,
          ...(input.sinceOffset !== undefined ? { since_offset: input.sinceOffset } : {}),
          ...(input.tailBytes !== undefined ? { tail_bytes: input.tailBytes } : {}),
        }),
        "ws.task.watch",
        input.timeoutMs,
      ).pipe(Effect.map((response) => response.task));

    const unwatchTask: KimiWebSocketConnection["unwatchTask"] = (input) =>
      sendCommand(
        (requestId) => ({
          type: "task.unwatch",
          request_id: requestId,
          session_id: input.sessionId,
          agent_id: input.agentId,
          task_id: input.taskId,
        }),
        "ws.task.unwatch",
        input.timeoutMs,
      ).pipe(Effect.asVoid);

    const stopTask: KimiWebSocketConnection["stopTask"] = (input) =>
      sendCommand(
        (requestId) => ({
          type: "task.stop",
          request_id: requestId,
          session_id: input.sessionId,
          agent_id: input.agentId,
          task_id: input.taskId,
        }),
        "ws.task.stop",
        input.timeoutMs,
      ).pipe(Effect.map((response) => response.task));

    const backgroundTask: KimiWebSocketConnection["backgroundTask"] = (input) =>
      sendCommand(
        (requestId) => ({
          type: "task.background",
          request_id: requestId,
          session_id: input.sessionId,
          agent_id: input.agentId,
          task_id: input.taskId,
        }),
        "ws.task.background",
        input.timeoutMs,
      ).pipe(Effect.map((response) => response.task));

    const close: Effect.Effect<void> = Effect.sync(closeSocketSync).pipe(
      Effect.andThen(Deferred.succeed(closed, undefined).pipe(Effect.ignore)),
      Effect.uninterruptible,
    );

    return {
      events,
      subscribe,
      unsubscribe,
      openSessionStream,
      watchTask,
      unwatchTask,
      stopTask,
      backgroundTask,
      closed: Deferred.await(closed),
      close,
    } satisfies KimiWebSocketConnection;
  });

  const openSessionStream: KimiServerClient["openSessionStream"] = Effect.fn(
    "KimiServer.openSessionStream",
  )(function* (sessionId, agentIds, timeoutMs) {
    const ws = yield* connectWebSocket(timeoutMs);
    return yield* ws.openSessionStream(sessionId, agentIds, timeoutMs);
  });

  const shutdown: KimiServerClient["shutdown"] = (timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS) =>
    (managed
      ? postShutdownBestEffort(origin, token, timeoutMs).pipe(Effect.andThen(terminateProcess))
      : Effect.void
    ).pipe(Effect.ignore, Effect.uninterruptible);

  return {
    origin,
    wsUrl,
    managed,
    protocolVersion,
    getMeta,
    getAuth,
    getUserInfo,
    getUsage,
    logoutOAuth,
    getConfig,
    listModels,
    listWorkspaces,
    listSessions,
    getSession,
    createSession,
    updateSessionProfile,
    submitPrompt,
    steerSession,
    cancelSession,
    continueSession,
    compactSession,
    forkSession,
    undoSession,
    archiveSession,
    deleteSession,
    waitSession,
    listTurns,
    listInteractions,
    answerInteraction,
    listSessionSkills,
    listWorkspaceSkills,
    uploadFile,
    listMcpServers,
    upsertMcpServer,
    deleteMcpServer,
    shutdown,
    connectWebSocket,
    openSessionStream,
  } satisfies KimiServerClient;
});
