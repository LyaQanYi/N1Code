// @effect-diagnostics-next-line nodeBuiltinImport:off -- Deterministic MCP server name hashing is synchronous.
import * as NodeCrypto from "node:crypto";
import {
  ProviderDriverKind,
  type MessageId,
  type ModelSelection,
  type NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2PlanStep,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderRef,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type OrchestrationV2TurnItemStatus,
  type PlanId,
  type ProviderInstanceId,
  type ProviderTurnId,
  type RuntimeRequestId,
  type ServerProviderModel,
  type ThreadId,
} from "@n1code/contracts";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@n1code/provider-core/server/adapterDriver";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@n1code/provider-core/server/attachmentPrompt";
import {
  makeProviderFailure,
  makeProviderFailureTurnItem,
  makeProviderRetryTurnItem,
} from "@n1code/provider-core/server/failure";
import * as IdAllocator from "@n1code/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@n1code/provider-core/server/instanceEnvironment";
import * as McpProviderSession from "@n1code/provider-core/server/mcpSession";
import * as McpProviderSessions from "@n1code/provider-core/server/McpProviderSessions";
import { t3OrchestrationSystemPrompt } from "@n1code/provider-core/server/orchestrationInstructions";
import { expandHomePath } from "@n1code/provider-core/server/pathExpansion";
import * as ProviderAdapter from "@n1code/provider-core/server/ProviderAdapter";
import type * as ProviderEventLoggers from "@n1code/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@n1code/provider-core/server/ProviderHost";
import { buildRuntimeInstructions } from "@n1code/provider-core/server/runtimeInstructions";
import { turnScopedSelectionTransition } from "@n1code/provider-core/server/selectionTransition";
import { subagentThreadTitle } from "@n1code/provider-core/server/subagentProjection";
import * as HostProcess from "@n1code/shared/HostProcess";
import { imageMimeTypeFromBytes } from "@n1code/shared/image";
import {
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
} from "@n1code/shared/model";
import { formatDuration } from "@n1code/shared/orchestrationTiming";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  KIMI_DEFAULT_MODEL,
  KimiSettings,
  buildKimiEnvironment,
  resolveKimiBinaryPath,
  resolveKimiHomeDir,
  resolveKimiServerToken,
  resolveKimiServerUrl,
} from "../settings.ts";
import {
  buildKimiApprovalResponsePayload,
  buildKimiQuestionResponsePayload,
  classifyKimiTool,
  extractKimiTodoSteps,
  extractKimiUserInputQuestions,
  isKimiTodoTool,
  kimiApprovalPresentation,
  kimiCompactionPresentation,
  kimiToolCallStatus,
  kimiToolPresentation,
} from "./itemPresentation.ts";
import {
  buildKimiContextWindowMap,
  kimiModelCapabilities,
  lookupKimiModelMaxContextSize,
  resolveKimiThinkingOption,
} from "./modelCatalog.ts";
import {
  KIMI_MAIN_AGENT_ID,
  findMatchingKimiWorkspace,
  resolveKimiLaunchArgs,
  runtimeModeToKimiPermissionMode,
  shouldApplyKimiAgentProfile,
  type KimiAgentConfig,
  type KimiAgentState,
  type KimiApprovalInteraction,
  type KimiInteraction,
  type KimiMcpServerConfig,
  type KimiMessageContentInput,
  type KimiModelItem,
  type KimiPermissionMode,
  type KimiQuestionInteraction,
  type KimiSystemCompactionItem,
  type KimiTask,
  type KimiToolCallItem,
  type KimiTurn,
  type KimiTurnError,
  type KimiTurnUsage,
  type KimiWsServerFrame,
} from "./protocol.ts";
import {
  makeKimiServerClient,
  type KimiServerClient,
  type KimiServerClientOptions,
  type KimiServerError,
  type KimiServerTimeoutError,
  type KimiSessionEventStream,
} from "./serverClient.ts";

export const KIMI_PROVIDER = ProviderDriverKind.make("kimi");

/**
 * Deterministic, URL- and tool-prefix-safe MCP server name isolated to a single N1 thread.
 * Uses only lowercase alphanumeric characters and hyphens so Kimi MCP tool prefixes
 * (`mcp__<server>__<tool>` and `<server>/<tool>`) normalize cleanly.
 */
export function kimiN1McpServerName(threadId: string): string {
  const sanitized = threadId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 20);
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < threadId.length; i += 1) {
    const code = threadId.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i + 1), 0x01000193) >>> 0;
  }
  const suffix = `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
  return sanitized.length > 0 ? `n1-code-${sanitized}-${suffix}` : `n1-code-${suffix}`;
}

/**
 * Deterministic, collision-free Kimi MCP server name for a user-configured server attached
 * to a single N1 thread. Appends a short SHA-256 digest of the raw server name so distinct
 * names that sanitize to the same slug (e.g. `my_db` vs `my-db`) never overwrite each other.
 */
export function kimiUserMcpServerName(threadServerName: string, userServerName: string): string {
  const sanitized = userServerName.replace(/[^a-zA-Z0-9-]/g, "-").replace(/^-+|-+$/g, "");
  const digest = NodeCrypto.createHash("sha256").update(userServerName).digest("hex").slice(0, 8);
  return sanitized.length > 0
    ? `${threadServerName}-u-${sanitized}-${digest}`
    : `${threadServerName}-u-${digest}`;
}

function kimiMcpServerVariables(
  entries: ReadonlyArray<{ readonly name: string; readonly value: string }>,
): Record<string, string> | undefined {
  if (entries.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const entry of entries) {
    out[entry.name] = entry.value;
  }
  return out;
}

const DEFAULT_KIMI_SETTINGS = Schema.decodeSync(KimiSettings)({});
const STREAM_FLUSH_INTERVAL = Duration.millis(50);
const COMPACT_SYNC_GRACE_INTERVAL = Duration.millis(120);
const SNAPSHOT_PAGE_SIZE = 200;
const MAX_SNAPSHOT_PAGES = 10;

export const KimiProviderCapabilitiesV2 = {
  runtimePolicy: { enforcement: "native" },
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: true,
    canForkThread: true,
    canForkFromTurn: true,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: false,
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
    activeSteeringAcceptsAttachments: true,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: true,
  },
  planning: {
    emitsPlanUpdated: true,
    emitsTodoList: true,
    emitsProposedPlan: false,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: true,
    providerRollbackReturnsSnapshot: true,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
  orchestration: {
    canRunAsWorker: true,
    canLeadOrchestration: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

export function buildKimiSessionCapabilities(
  mcpReady: boolean,
): OrchestrationV2ProviderCapabilities {
  return {
    ...KimiProviderCapabilitiesV2,
    tools: {
      ...KimiProviderCapabilitiesV2.tools,
      supportsMcpTools: mcpReady,
    },
    orchestration: {
      canRunAsWorker: true,
      canLeadOrchestration: mcpReady,
      mcpReady,
      degradedReason: mcpReady ? null : "mcp_unavailable",
    },
  };
}

export interface KimiAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: KimiSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly modelCatalog?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  readonly nativeEventLogger?: ProviderEventLoggers.EventNdjsonLogger;
  readonly requestTimeoutMs?: number;
  readonly createServerClient?: (
    options: KimiServerClientOptions,
  ) => Effect.Effect<KimiServerClient, KimiServerError | KimiServerTimeoutError, Scope.Scope>;
}

interface KimiStreamTextState {
  readonly itemId: string;
  readonly kind: "assistant_message" | "reasoning";
  text: string;
  completed: boolean;
  published: boolean;
  readonly startedAt: DateTime.Utc;
}

interface KimiToolCallState {
  readonly itemId: string;
  name: string;
  stage?: KimiToolCallItem["stage"] | undefined;
  input?: unknown;
  inputText: string;
  display?: unknown;
  output: string;
  error?: string | undefined;
  note?: string | undefined;
  fields?: Readonly<Record<string, unknown>> | undefined;
  taskId?: string | undefined;
  interactionId?: string | undefined;
  status: OrchestrationV2TurnItemStatus;
  readonly startedAt: DateTime.Utc;
  completedAt: DateTime.Utc | null;
  hiddenAsDedicatedItem: boolean;
}

interface KimiRetryRow {
  readonly nativeId: string;
  readonly retry: OrchestrationV2ProviderRetry;
  readonly cause: string;
  readonly code: string | undefined;
  readonly startedAt: DateTime.Utc;
  running: boolean;
}

interface KimiSubagentState {
  readonly taskId: string;
  readonly parentToolCallId?: string | undefined;
  readonly nodeId: NodeId;
  readonly itemId: OrchestrationV2TurnItem["id"];
  readonly ordinal: number;
  readonly prompt: string;
  readonly title: string;
  readonly model: string | null;
  readonly startedAt: DateTime.Utc;
  status: OrchestrationV2Subagent["status"];
  progress?: string | undefined;
  result: string | null;
  completedAt: DateTime.Utc | null;
}

type KimiPendingRequest =
  | {
      readonly kind: "approval";
      readonly nativeInteractionId: string;
      readonly interaction: KimiApprovalInteraction;
      request: OrchestrationV2RuntimeRequest;
      node: OrchestrationV2ExecutionNode;
      item: OrchestrationV2TurnItem;
    }
  | {
      readonly kind: "user_input";
      readonly nativeInteractionId: string;
      readonly interaction: KimiQuestionInteraction;
      request: OrchestrationV2RuntimeRequest;
      node: OrchestrationV2ExecutionNode;
      item: OrchestrationV2TurnItem;
    };

interface ActiveKimiTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  providerTurn: OrchestrationV2ProviderTurn;
  readonly localKey: string;
  nativeTurnId?: string | undefined;
  nativeTurnOrdinal?: number | undefined;
  readonly additionalNativeTurnIds: Set<string>;
  readonly ordinals: Map<string, number>;
  readonly startedAtMap: Map<string, DateTime.Utc>;
  nextOrdinal: number;
  readonly streamItems: Map<string, KimiStreamTextState>;
  readonly dirtyStreamItems: Set<KimiStreamTextState>;
  readonly toolCalls: Map<string, KimiToolCallState>;
  readonly dirtyToolCalls: Set<KimiToolCallState>;
  readonly retries: Array<KimiRetryRow>;
  readonly pendingSteerMessageIds: Array<MessageId>;
  readonly done: Deferred.Deferred<void>;
  todoPlanId?: PlanId | undefined;
  cumulativeInputTokens: number;
  cumulativeOutputTokens: number;
  cumulativeCachedTokens: number;
  cumulativeCacheCreationTokens: number;
  contextTokens?: number | undefined;
  maxContextTokens?: number | undefined;
  emittedCompactionItem: boolean;
  flushScheduled: boolean;
  interruptRequested: boolean;
  compact: boolean;
  settled: boolean;
}

interface NativeTurnMeta {
  readonly turnId: string;
  readonly ordinal: number;
}

function nativeRef(
  nativeId: string,
  strength: "strong" | "weak" = "strong",
  ordinal?: number,
): OrchestrationV2ProviderRef {
  return {
    driver: KIMI_PROVIDER,
    nativeId,
    strength,
    ...(ordinal !== undefined && Number.isInteger(ordinal) && ordinal >= 0 ? { ordinal } : {}),
  };
}

function resolveModelSlug(selection: ModelSelection): string {
  const trimmed = selection.model.trim();
  return trimmed.length > 0 ? trimmed : KIMI_DEFAULT_MODEL;
}

function resolveRequestedKimiModel(selection: ModelSelection): string | undefined {
  const slug = resolveModelSlug(selection);
  return slug === KIMI_DEFAULT_MODEL ? undefined : slug;
}

function parseIsoOrFallback(value: string | undefined, fallback: DateTime.Utc): DateTime.Utc {
  if (value === undefined) return fallback;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? parsed.value : fallback;
}

function formatAppContextNotes(
  appContext: ProviderAdapter.ProviderAdapterV2TurnInput["appContext"],
  seenFingerprints: Map<string, string>,
): string {
  if (!appContext || appContext.length === 0) return "";
  const fresh: Array<string> = [];
  for (const entry of appContext) {
    const fingerprint = `${entry.updatedAt ?? ""}:${entry.text}`;
    if (seenFingerprints.get(entry.key) === fingerprint) continue;
    seenFingerprints.set(entry.key, fingerprint);
    if (entry.text.trim().length > 0) {
      fresh.push(entry.text.trim());
    }
  }
  return fresh.join("\n\n");
}

function mapKimiTaskStatus(task: KimiTask): OrchestrationV2Subagent["status"] {
  if (task.status === "running") {
    return "running";
  }
  switch (task.outcome) {
    case "completed":
      return "completed";
    case "killed":
      return "cancelled";
    case "failed":
    case "timed_out":
    case "lost":
      return "failed";
    default:
      return task.error && task.error.trim().length > 0 ? "failed" : "completed";
  }
}

function mapKimiTurnErrorFailure(
  error: KimiTurnError | undefined,
  fallbackMessage: string,
  disposition: "reusable" | "broken",
) {
  const message = error?.message?.trim() || fallbackMessage;
  const statusCode = error?.status_code;
  const lower = `${error?.code ?? ""} ${message}`.toLowerCase();
  const failureClass =
    disposition === "broken"
      ? "transport_error"
      : statusCode === 429 || lower.includes("rate_limit") || lower.includes("quota")
        ? "usage_limit"
        : statusCode === 401 || statusCode === 403 || lower.includes("permission")
          ? "permission_error"
          : "provider_error";
  return makeProviderFailure({
    class: failureClass,
    message,
    ...(error?.code ? { code: error.code } : {}),
    ...(error?.retryable !== undefined ? { retryable: error.retryable } : {}),
  });
}

function nonNegativeRound(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

export const makeKimiAdapterV2 = Effect.fn("makeKimiAdapterV2")(function* (
  options: KimiAdapterV2Options,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const providerHost = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;

  const protocolError = (
    detail: string,
    payload?: unknown,
    reason?: ProviderAdapter.ProviderAdapterFailureReason,
  ) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: KIMI_PROVIDER,
      detail,
      ...(reason !== undefined ? { reason } : {}),
      ...(payload !== undefined ? { payload } : {}),
    });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: KIMI_PROVIDER,
    getCapabilities: Effect.fn("KimiAdapterV2.getCapabilities")(function () {
      return Effect.succeed(KimiProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("KimiAdapterV2.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("KimiAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) {
      if (!options.settings.enabled) {
        return yield* protocolError("Kimi Code is disabled in N1 Code settings");
      }

      const externalServerUrl = resolveKimiServerUrl(options.settings);
      const externalServerToken = resolveKimiServerToken(options.settings);
      const resolvedLaunchArgs =
        externalServerUrl === undefined
          ? resolveKimiLaunchArgs(options.settings.launchArgs)
          : ({ ok: true, args: [] } as const);
      if (!resolvedLaunchArgs.ok) {
        return yield* protocolError(resolvedLaunchArgs.message);
      }

      const scope = yield* Effect.scope;
      const cwd = input.runtimePolicy.cwd ?? providerHost.paths.cwd;
      const mcpSession = yield* mcpSessions.read(input.threadId);
      const baseEnv: NodeJS.ProcessEnv = {
        ...McpProviderSession.withAgentDeviceEnvironment(options.environment, mcpSession),
        T3CODE_THREAD_ID: input.threadId,
      };
      const rawHomeDir = resolveKimiHomeDir(options.settings, baseEnv);
      const expandedHomeDir =
        rawHomeDir !== undefined ? expandHomePath(rawHomeDir, homeDirectory) : "";
      const kimiEnv = buildKimiEnvironment({ homeDir: expandedHomeDir }, baseEnv);
      const binaryPath = expandHomePath(resolveKimiBinaryPath(options.settings), homeDirectory);

      const createClient =
        options.createServerClient ??
        ((clientOptions: KimiServerClientOptions) =>
          makeKimiServerClient(clientOptions).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          ));

      const serverClient = yield* createClient({
        ...(externalServerUrl !== undefined
          ? { serverUrl: externalServerUrl, serverToken: externalServerToken }
          : {}),
        binaryPath,
        env: kimiEnv,
        cwd,
        launchArgs: resolvedLaunchArgs.args,
        ...(options.requestTimeoutMs !== undefined
          ? { requestTimeoutMs: options.requestTimeoutMs }
          : {}),
      }).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: KIMI_PROVIDER,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        ),
      );

      const ws = yield* serverClient.connectWebSocket(options.requestTimeoutMs).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: KIMI_PROVIDER,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        ),
      );

      if (providerHost.trackAgent !== undefined) {
        yield* Effect.acquireRelease(Effect.sync(providerHost.trackAgent), (release) =>
          Effect.sync(release),
        ).pipe(Effect.provideService(Scope.Scope, scope));
      }

      const [metaOpt, liveModels, initialWorkspaces] = yield* Effect.all(
        [
          serverClient.getMeta(options.requestTimeoutMs).pipe(Effect.option),
          serverClient
            .listModels(options.requestTimeoutMs)
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<KimiModelItem>)),
          serverClient
            .listWorkspaces(options.requestTimeoutMs)
            .pipe(Effect.orElseSucceed(() => [])),
        ],
        { concurrency: "unbounded" },
      );

      const supportsFileUpload = Option.isSome(metaOpt)
        ? metaOpt.value.capabilities.file_upload
        : false;
      const supportsMcp = Option.isSome(metaOpt) && metaOpt.value.capabilities.mcp === true;
      const contextWindowBySlug = buildKimiContextWindowMap(liveModels);
      const isWindows = platform === "win32";

      type RegisteredKimiMcp = {
        readonly name: string;
        readonly cwd: string;
        readonly endpoint: string;
        readonly authorizationHeader: string;
      };
      let registeredN1Mcp: RegisteredKimiMcp | undefined;
      let registeredUserMcps: Array<{
        readonly name: string;
        readonly cwd: string;
        readonly fingerprint: string;
      }> = [];

      const deleteKimiMcpServerBestEffort = (name: string, targetCwd: string) =>
        serverClient.deleteMcpServer(name, targetCwd, options.requestTimeoutMs).pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not remove Kimi MCP server.", {
              server: name,
              cwd: targetCwd,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(false)),
          ),
        );

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const n1ToDelete = registeredN1Mcp;
          registeredN1Mcp = undefined;
          const userToDelete = registeredUserMcps;
          registeredUserMcps = [];
          if (n1ToDelete !== undefined) {
            yield* deleteKimiMcpServerBestEffort(n1ToDelete.name, n1ToDelete.cwd);
          }
          for (const entry of userToDelete) {
            yield* deleteKimiMcpServerBestEffort(entry.name, entry.cwd);
          }
        }).pipe(Effect.ignore),
      ).pipe(Effect.provideService(Scope.Scope, scope));

      let syncSessionMcpCapabilities: (
        mcpAvailable: boolean,
        emitUpdate: boolean,
      ) => Effect.Effect<void> = () => Effect.void;

      const syncMcpServersForThread = Effect.fnUntraced(function* (
        targetThreadId: ThreadId,
        targetCwd: string,
        syncOptions?: { readonly emitUpdate?: boolean },
      ) {
        const emitUpdate = syncOptions?.emitUpdate ?? true;
        const liveMcpSession = yield* mcpSessions.read(targetThreadId);
        const serverName = kimiN1McpServerName(targetThreadId);

        if (liveMcpSession === undefined || !supportsMcp) {
          if (registeredN1Mcp !== undefined) {
            yield* deleteKimiMcpServerBestEffort(registeredN1Mcp.name, registeredN1Mcp.cwd);
            registeredN1Mcp = undefined;
          }
          if (registeredUserMcps.length > 0) {
            for (const entry of registeredUserMcps) {
              yield* deleteKimiMcpServerBestEffort(entry.name, entry.cwd);
            }
            registeredUserMcps = [];
          }
          yield* syncSessionMcpCapabilities(false, emitUpdate);
          return {
            mcpAvailable: false,
            mcpSession: liveMcpSession,
          };
        }

        if (
          registeredN1Mcp !== undefined &&
          (registeredN1Mcp.name !== serverName || registeredN1Mcp.cwd !== targetCwd)
        ) {
          yield* deleteKimiMcpServerBestEffort(registeredN1Mcp.name, registeredN1Mcp.cwd);
          registeredN1Mcp = undefined;
        }

        let mcpAvailable = registeredN1Mcp !== undefined;
        if (
          registeredN1Mcp === undefined ||
          registeredN1Mcp.endpoint !== liveMcpSession.endpoint ||
          registeredN1Mcp.authorizationHeader !== liveMcpSession.authorizationHeader
        ) {
          const n1Config: KimiMcpServerConfig = {
            transport: "http",
            url: liveMcpSession.endpoint,
            headers: {
              Authorization: liveMcpSession.authorizationHeader,
            },
            enabled: true,
          };
          mcpAvailable = yield* serverClient
            .upsertMcpServer(serverName, n1Config, targetCwd, options.requestTimeoutMs)
            .pipe(
              Effect.as(true),
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not register N1 Code MCP server with Kimi.", {
                  server: serverName,
                  cwd: targetCwd,
                  cause: Cause.pretty(cause),
                }).pipe(Effect.as(false)),
              ),
            );
          if (mcpAvailable) {
            registeredN1Mcp = {
              name: serverName,
              cwd: targetCwd,
              endpoint: liveMcpSession.endpoint,
              authorizationHeader: liveMcpSession.authorizationHeader,
            };
          } else {
            registeredN1Mcp = undefined;
          }
        }

        const userServers = liveMcpSession.tools?.servers ?? [];
        const toolsFingerprint = liveMcpSession.tools?.fingerprint ?? "";
        const wantedUserNames = new Set(
          userServers.map((server) => kimiUserMcpServerName(serverName, server.name)),
        );
        const keptUserMcps: typeof registeredUserMcps = [];
        for (const existing of registeredUserMcps) {
          if (existing.cwd === targetCwd && wantedUserNames.has(existing.name)) {
            keptUserMcps.push(existing);
          } else {
            yield* deleteKimiMcpServerBestEffort(existing.name, existing.cwd);
          }
        }
        registeredUserMcps = keptUserMcps;

        for (const server of userServers) {
          const userServerName = kimiUserMcpServerName(serverName, server.name);
          const existing = registeredUserMcps.find(
            (entry) => entry.name === userServerName && entry.cwd === targetCwd,
          );
          if (existing !== undefined && existing.fingerprint === toolsFingerprint) {
            continue;
          }
          let userConfig: KimiMcpServerConfig;
          if (server.transport.type === "stdio") {
            const env = kimiMcpServerVariables(server.transport.env);
            userConfig = {
              transport: "stdio",
              command: server.transport.command,
              ...(server.transport.args.length > 0 ? { args: server.transport.args } : {}),
              ...(env !== undefined ? { env } : {}),
              enabled: true,
            };
          } else {
            const headers = kimiMcpServerVariables(server.transport.headers);
            userConfig = {
              transport: "http",
              url: server.transport.url,
              ...(headers !== undefined ? { headers } : {}),
              enabled: true,
            };
          }
          const ok = yield* serverClient
            .upsertMcpServer(userServerName, userConfig, targetCwd, options.requestTimeoutMs)
            .pipe(
              Effect.as(true),
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not register user MCP server with Kimi.", {
                  server: server.name,
                  cwd: targetCwd,
                  cause: Cause.pretty(cause),
                }).pipe(Effect.as(false)),
              ),
            );
          if (ok) {
            registeredUserMcps = [
              ...registeredUserMcps.filter(
                (entry) => !(entry.name === userServerName && entry.cwd === targetCwd),
              ),
              { name: userServerName, cwd: targetCwd, fingerprint: toolsFingerprint },
            ];
          }
        }

        yield* syncSessionMcpCapabilities(mcpAvailable, emitUpdate);

        return {
          mcpAvailable,
          mcpSession: liveMcpSession,
        };
      });

      const resolveWorkspaceId = Effect.fnUntraced(function* (targetDir: string) {
        const direct = findMatchingKimiWorkspace(initialWorkspaces, targetDir, isWindows);
        if (direct !== undefined) return direct.id;
        const fresh = yield* serverClient
          .listWorkspaces(options.requestTimeoutMs)
          .pipe(Effect.orElseSucceed(() => []));
        return findMatchingKimiWorkspace(fresh, targetDir, isWindows)?.id;
      });

      const initialMcp = yield* syncMcpServersForThread(input.threadId, cwd, { emitUpdate: false });
      const now = yield* DateTime.now;
      let sessionEntity: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: KIMI_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd,
        model: resolveModelSlug(input.modelSelection),
        capabilities: buildKimiSessionCapabilities(initialMcp.mcpAvailable),
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };

      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterV2Event,
        ProviderAdapter.ProviderAdapterV2Error | Cause.Done
      >();
      const commands = yield* Semaphore.make(1);
      const eventPermit = yield* Semaphore.make(1);

      let closed = false;
      let broken = false;
      let currentSessionId: string | undefined;
      let activeStreamScope: Scope.Closeable | undefined;
      let activeStream: KimiSessionEventStream | undefined;
      let streamPumpFiber: Fiber.Fiber<void, never> | undefined;
      let streamEpoch = 0;
      let thread: OrchestrationV2ProviderThread | undefined;
      let activeTurn: ActiveKimiTurn | undefined;
      let appliedProfileRevision: number | undefined;
      let appliedModel: string | undefined;
      let appliedThinking: string | undefined;
      let appliedPermissionMode: KimiPermissionMode | undefined;
      let appliedPlanMode: boolean | undefined;
      let appliedMaxContextTokens: number | undefined;
      let appliedSessionTitle: string | undefined;
      let lastRuntimePolicy = input.runtimePolicy;
      let runtimeInstructionsSent = false;
      let orchestrationInstructionsSent = false;
      let turnCounter = 0;
      let promptCounter = 0;
      let subagentOrdinalCounter = 0;

      const seenAppContext = new Map<string, string>();
      const pendingRequests = new Map<RuntimeRequestId, KimiPendingRequest>();
      const pendingRequestIdByNativeId = new Map<string, RuntimeRequestId>();
      const activeSubagents = new Map<string, KimiSubagentState>();
      const backgroundTasks = new Map<string, KimiTask>();
      const providerTurnIdToNativeTurn = new Map<ProviderTurnId, NativeTurnMeta>();
      const nativeTurnsById = new Map<string, NativeTurnMeta>();

      const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        Queue.offer(events, event).pipe(Effect.asVoid);

      syncSessionMcpCapabilities = Effect.fnUntraced(function* (
        mcpAvailable: boolean,
        emitUpdate: boolean,
      ) {
        if (!mcpAvailable) {
          orchestrationInstructionsSent = false;
        }
        const currentCaps = sessionEntity.capabilities;
        if (
          currentCaps.tools.supportsMcpTools === mcpAvailable &&
          currentCaps.orchestration?.mcpReady === mcpAvailable &&
          currentCaps.orchestration?.canLeadOrchestration === mcpAvailable
        ) {
          return;
        }
        sessionEntity = {
          ...sessionEntity,
          capabilities: buildKimiSessionCapabilities(mcpAvailable),
          updatedAt: yield* DateTime.now,
        };
        if (emitUpdate) {
          yield* emit({
            type: "provider_session.updated",
            driver: KIMI_PROVIDER,
            providerSession: sessionEntity,
          });
        }
      });

      const updateSession = Effect.fnUntraced(function* (
        status: OrchestrationV2ProviderSession["status"],
        lastError: string | null = null,
      ) {
        sessionEntity = {
          ...sessionEntity,
          status,
          lastError:
            lastError === null ? null : makeProviderFailure({ message: lastError }).message,
          updatedAt: yield* DateTime.now,
        };
        yield* emit({
          type: "provider_session.updated",
          driver: KIMI_PROVIDER,
          providerSession: sessionEntity,
        });
      });

      const updateThread = Effect.fnUntraced(function* (
        patch: Partial<OrchestrationV2ProviderThread>,
      ) {
        if (thread === undefined) return;
        thread = { ...thread, ...patch, updatedAt: yield* DateTime.now };
        yield* emit({
          type: "provider_thread.updated",
          driver: KIMI_PROVIDER,
          providerThread: thread,
        });
      });

      const syncPendingBackgroundTasks = Effect.fnUntraced(function* () {
        const tasks: Array<OrchestrationV2PendingBackgroundTask> = [];
        for (const subagent of activeSubagents.values()) {
          tasks.push({
            taskId: subagent.taskId,
            kind: "subagent",
            description: subagent.title,
            ...(subagent.parentToolCallId !== undefined
              ? { nativeItemId: subagent.parentToolCallId }
              : {}),
          });
        }
        for (const task of backgroundTasks.values()) {
          if (task.status !== "running" || task.kind === "subagent") continue;
          const desc = task.description?.trim() || task.command?.trim() || undefined;
          tasks.push({
            taskId: task.task_id,
            kind: task.kind === "shell" ? "command" : "background_task",
            ...(desc !== undefined ? { description: desc } : {}),
            ...(task.command !== undefined ? { command: task.command } : {}),
            ...(task.parent_tool_call_id !== undefined
              ? { nativeItemId: task.parent_tool_call_id }
              : {}),
          });
        }
        yield* updateThread({ pendingBackgroundTasks: tasks });
      });

      const lookupModelCapabilities = Effect.fnUntraced(function* (slug: string) {
        const live = liveModels.find((candidate) => candidate.model === slug);
        if (live !== undefined) {
          return kimiModelCapabilities(live);
        }
        const catalog = options.modelCatalog ? yield* options.modelCatalog : [];
        return catalog.find((candidate) => candidate.slug === slug)?.capabilities;
      });

      const getModelContextWindow = (modelSelection: ModelSelection): number | undefined => {
        const slug = resolveModelSlug(modelSelection);
        return (
          lookupKimiModelMaxContextSize(contextWindowBySlug, slug) ??
          appliedMaxContextTokens ??
          undefined
        );
      };

      const buildDesiredAgentConfig = Effect.fnUntraced(function* (
        modelSelection: ModelSelection,
        runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
      ) {
        const requestedModel = resolveRequestedKimiModel(modelSelection);
        const caps =
          requestedModel !== undefined ? yield* lookupModelCapabilities(requestedModel) : undefined;
        const reasoningEffort = getModelSelectionStringOptionValue(
          modelSelection,
          "reasoningEffort",
        );
        const thinkingFlag = getModelSelectionBooleanOptionValue(modelSelection, "thinking");
        const thinking = resolveKimiThinkingOption(caps, {
          reasoningEffort,
          thinking: thinkingFlag,
        });
        const effectivePolicy = runtimePolicy ?? lastRuntimePolicy;
        const permissionMode = runtimeModeToKimiPermissionMode(effectivePolicy.runtimeMode);
        const planMode = effectivePolicy.interactionMode === "plan";

        const config: KimiAgentConfig = {
          permission_mode: permissionMode,
          plan_mode: planMode,
          ...(requestedModel !== undefined ? { model: requestedModel } : {}),
          ...(thinking !== undefined ? { thinking } : {}),
        };
        return {
          config,
          requestedModel,
          thinking,
          permissionMode,
          planMode,
        };
      });

      const applyAgentState = Effect.fnUntraced(function* (state: KimiAgentState) {
        if (!shouldApplyKimiAgentProfile(appliedProfileRevision, state.profile_revision)) {
          return;
        }
        if (state.profile_revision !== undefined) {
          appliedProfileRevision = state.profile_revision;
        }
        if (state.model !== undefined) {
          appliedModel = state.model;
          if (sessionEntity.model !== state.model) {
            sessionEntity = {
              ...sessionEntity,
              model: state.model,
              updatedAt: yield* DateTime.now,
            };
            yield* emit({
              type: "provider_session.updated",
              driver: KIMI_PROVIDER,
              providerSession: sessionEntity,
            });
          }
        }
        if (state.thinking !== undefined) {
          appliedThinking = state.thinking;
        }
        if (state.permission_mode !== undefined) {
          appliedPermissionMode = state.permission_mode;
        }
        appliedPlanMode = state.plan_mode;
      });

      const syncProfileIfNeeded = Effect.fnUntraced(function* (
        sessionId: string,
        modelSelection: ModelSelection,
        runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
        title?: string,
      ) {
        if (runtimePolicy !== undefined) {
          lastRuntimePolicy = runtimePolicy;
        }
        const desired = yield* buildDesiredAgentConfig(modelSelection, runtimePolicy);

        const patch: {
          model?: string;
          thinking?: string;
          permission_mode?: KimiPermissionMode;
          plan_mode?: boolean;
        } = {};
        if (desired.requestedModel !== undefined && desired.requestedModel !== appliedModel) {
          patch.model = desired.requestedModel;
        }
        if (desired.thinking !== undefined && desired.thinking !== appliedThinking) {
          patch.thinking = desired.thinking;
        }
        if (desired.permissionMode !== appliedPermissionMode) {
          patch.permission_mode = desired.permissionMode;
        }
        if (desired.planMode !== appliedPlanMode) {
          patch.plan_mode = desired.planMode;
        }

        const normalizedTitle = title?.trim();
        const titleChanged =
          normalizedTitle !== undefined &&
          normalizedTitle.length > 0 &&
          normalizedTitle !== appliedSessionTitle;
        const configChanged = Object.keys(patch).length > 0;

        if (titleChanged || configChanged) {
          const result = yield* serverClient
            .updateSessionProfile(
              sessionId,
              {
                ...(titleChanged ? { title: normalizedTitle } : {}),
                ...(configChanged ? { agentConfig: patch } : {}),
              },
              options.requestTimeoutMs,
            )
            .pipe(
              Effect.mapError((cause) =>
                protocolError(`Failed to update Kimi session profile: ${cause.message}`, cause),
              ),
            );
          appliedSessionTitle = result.session.title;
          yield* applyAgentState(result.agent);
        }

        return desired;
      });

      const itemIdentityForTurn = (
        providerThreadId: OrchestrationV2ProviderThread["id"],
        turnKey: string,
        nativeId: string,
      ) => `${options.instanceId}:${providerThreadId}:${turnKey}:${nativeId}`;

      const itemIdentity = (turn: ActiveKimiTurn, nativeId: string) =>
        itemIdentityForTurn(
          turn.input.providerThread.id,
          turn.nativeTurnId ?? turn.localKey,
          nativeId,
        );

      const allocateBaseItem = (turn: ActiveKimiTurn, nativeId: string, time: DateTime.Utc) => {
        if (!turn.ordinals.has(nativeId)) {
          turn.ordinals.set(nativeId, turn.nextOrdinal++);
        }
        if (!turn.startedAtMap.has(nativeId)) {
          turn.startedAtMap.set(nativeId, time);
        }
        const identity = itemIdentity(turn, nativeId);
        return {
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: KIMI_PROVIDER,
            nativeItemId: identity,
          }),
          nodeId: idAllocator.derive.nodeFromProviderItem({
            driver: KIMI_PROVIDER,
            nativeItemId: identity,
          }),
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: nativeRef(nativeId),
          parentItemId: null,
          ordinal: turn.ordinals.get(nativeId)!,
          startedAt: turn.startedAtMap.get(nativeId)!,
          updatedAt: time,
        };
      };

      const publishStreamItem = Effect.fnUntraced(function* (
        turn: ActiveKimiTurn,
        block: KimiStreamTextState,
      ) {
        const time = yield* DateTime.now;
        const base = allocateBaseItem(turn, block.itemId, block.startedAt);
        const streaming = !block.completed;
        const status: OrchestrationV2TurnItemStatus = streaming ? "running" : "completed";
        const completedAt = streaming ? null : time;
        block.published = true;

        if (block.kind === "assistant_message") {
          const messageId = idAllocator.derive.messageFromProviderItem({
            driver: KIMI_PROVIDER,
            nativeItemId: itemIdentity(turn, block.itemId),
          });
          const message: OrchestrationV2ConversationMessage = {
            id: messageId,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: base.nodeId,
            role: "assistant",
            text: block.text,
            attachments: [],
            streaming,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: block.startedAt,
            updatedAt: time,
          };
          yield* emit({ type: "message.updated", driver: KIMI_PROVIDER, message });
          yield* emit({
            type: "node.updated",
            driver: KIMI_PROVIDER,
            node: {
              id: base.nodeId,
              threadId: base.threadId,
              runId: base.runId,
              parentNodeId: turn.input.rootNodeId,
              rootNodeId: turn.input.rootNodeId,
              kind: "assistant_message",
              status,
              countsForRun: false,
              providerThreadId: base.providerThreadId,
              providerTurnId: base.providerTurnId,
              nativeItemRef: base.nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: block.startedAt,
              completedAt,
            },
          });
          yield* emit({
            type: "turn_item.updated",
            driver: KIMI_PROVIDER,
            turnItem: {
              ...base,
              updatedAt: time,
              status,
              title: null,
              completedAt,
              type: "assistant_message",
              messageId,
              text: block.text,
              streaming,
            },
          });
        } else {
          yield* emit({
            type: "node.updated",
            driver: KIMI_PROVIDER,
            node: {
              id: base.nodeId,
              threadId: base.threadId,
              runId: base.runId,
              parentNodeId: turn.input.rootNodeId,
              rootNodeId: turn.input.rootNodeId,
              kind: "reasoning",
              status,
              countsForRun: false,
              providerThreadId: base.providerThreadId,
              providerTurnId: base.providerTurnId,
              nativeItemRef: base.nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: block.startedAt,
              completedAt,
            },
          });
          yield* emit({
            type: "turn_item.updated",
            driver: KIMI_PROVIDER,
            turnItem: {
              ...base,
              updatedAt: time,
              status,
              title: null,
              completedAt,
              type: "reasoning",
              text: block.text,
              streaming,
            },
          });
        }
      });

      const publishToolCall = Effect.fnUntraced(function* (
        turn: ActiveKimiTurn,
        toolCall: KimiToolCallState,
      ) {
        if (toolCall.hiddenAsDedicatedItem && toolCall.status !== "failed") {
          return;
        }
        const time = yield* DateTime.now;
        const base = allocateBaseItem(turn, `tool:${toolCall.itemId}`, toolCall.startedAt);
        const presentation = kimiToolPresentation({
          toolName: toolCall.name,
          input: toolCall.input,
          inputText: toolCall.inputText.length > 0 ? toolCall.inputText : undefined,
          output: toolCall.output.length > 0 ? toolCall.output : undefined,
          error: toolCall.error,
          note: toolCall.note,
          display: toolCall.display,
          fields: toolCall.fields,
          status: toolCall.status,
        });
        const completedAt =
          toolCall.status === "running" || toolCall.status === "pending"
            ? null
            : (toolCall.completedAt ?? time);
        toolCall.completedAt = completedAt;

        const turnItem: OrchestrationV2TurnItem = {
          ...base,
          updatedAt: time,
          completedAt,
          ...presentation,
        };

        yield* emit({
          type: "node.updated",
          driver: KIMI_PROVIDER,
          node: {
            id: base.nodeId,
            threadId: base.threadId,
            runId: base.runId,
            parentNodeId: turn.input.rootNodeId,
            rootNodeId: turn.input.rootNodeId,
            kind: "tool_call",
            status: toolCall.status,
            countsForRun: false,
            providerThreadId: base.providerThreadId,
            providerTurnId: base.providerTurnId,
            nativeItemRef: base.nativeItemRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: toolCall.startedAt,
            completedAt,
          },
        });
        yield* emit({
          type: "turn_item.updated",
          driver: KIMI_PROVIDER,
          turnItem,
        });
      });

      const flushDirtyItems = Effect.fnUntraced(function* (turn: ActiveKimiTurn) {
        if (turn.dirtyStreamItems.size > 0) {
          const blocks = [...turn.dirtyStreamItems];
          turn.dirtyStreamItems.clear();
          for (const block of blocks) {
            yield* publishStreamItem(turn, block);
          }
        }
        if (turn.dirtyToolCalls.size > 0) {
          const tools = [...turn.dirtyToolCalls];
          turn.dirtyToolCalls.clear();
          for (const toolCall of tools) {
            yield* publishToolCall(turn, toolCall);
          }
        }
      });

      const scheduleFlush = Effect.fnUntraced(function* (turn: ActiveKimiTurn) {
        if (turn.flushScheduled) return;
        turn.flushScheduled = true;
        yield* Effect.sleep(STREAM_FLUSH_INTERVAL).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              turn.flushScheduled = false;
              if (closed || activeTurn !== turn || turn.settled) return;
              yield* flushDirtyItems(turn);
            }).pipe(eventPermit.withPermits(1)),
          ),
          Effect.forkIn(scope),
        );
      });

      const emitTodoPlan = Effect.fnUntraced(function* (
        turn: ActiveKimiTurn,
        steps: ReadonlyArray<OrchestrationV2PlanStep>,
      ) {
        if (steps.length === 0) return;
        const time = yield* DateTime.now;
        const base = allocateBaseItem(turn, "todo", time);
        const planId =
          turn.todoPlanId ??
          (yield* idAllocator.allocate
            .plan({
              threadId: turn.input.threadId,
              runId: turn.input.runId,
              driver: KIMI_PROVIDER,
            })
            .pipe(
              Effect.mapError((cause) => protocolError("Cannot allocate Kimi todo plan", cause)),
            ));
        turn.todoPlanId = planId;
        const status = steps.every((step) => step.status === "completed") ? "completed" : "active";
        yield* emit({
          type: "plan.updated",
          driver: KIMI_PROVIDER,
          plan: {
            id: planId,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: base.nodeId,
            kind: "todo_list",
            status,
            steps,
          },
        });
        yield* emit({
          type: "node.updated",
          driver: KIMI_PROVIDER,
          node: {
            id: base.nodeId,
            threadId: base.threadId,
            runId: base.runId,
            parentNodeId: turn.input.rootNodeId,
            rootNodeId: turn.input.rootNodeId,
            kind: "todo_list",
            status: "completed",
            countsForRun: false,
            providerThreadId: base.providerThreadId,
            providerTurnId: base.providerTurnId,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: base.startedAt,
            completedAt: time,
          },
        });
        yield* emit({
          type: "turn_item.updated",
          driver: KIMI_PROVIDER,
          turnItem: {
            ...base,
            nativeItemRef: null,
            type: "todo_list",
            status: "completed",
            title: null,
            completedAt: time,
            planId,
            steps,
          },
        });
      });

      const emitCompactionItem = Effect.fnUntraced(function* (
        turn: ActiveKimiTurn,
        item: Pick<
          KimiSystemCompactionItem,
          | "item_id"
          | "status"
          | "outcome"
          | "trigger"
          | "tokens_before"
          | "tokens_after"
          | "summary"
          | "error"
        >,
      ) {
        const time = yield* DateTime.now;
        const base = allocateBaseItem(turn, `compaction:${item.item_id}`, time);
        const presentation = kimiCompactionPresentation(item);
        if (presentation.status === "completed") {
          runtimeInstructionsSent = false;
          orchestrationInstructionsSent = false;
        }
        const completedAt = presentation.status === "running" ? null : time;
        turn.emittedCompactionItem = true;
        yield* emit({
          type: "node.updated",
          driver: KIMI_PROVIDER,
          node: {
            id: base.nodeId,
            threadId: base.threadId,
            runId: base.runId,
            parentNodeId: turn.input.rootNodeId,
            rootNodeId: turn.input.rootNodeId,
            kind: "system",
            status: presentation.status,
            countsForRun: false,
            providerThreadId: base.providerThreadId,
            providerTurnId: base.providerTurnId,
            nativeItemRef: base.nativeItemRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: base.startedAt,
            completedAt,
          },
        });
        yield* emit({
          type: "turn_item.updated",
          driver: KIMI_PROVIDER,
          turnItem: {
            ...base,
            updatedAt: time,
            completedAt,
            type: "compaction",
            driver: KIMI_PROVIDER,
            status: presentation.status,
            title: presentation.title,
            ...(presentation.summary !== undefined ? { summary: presentation.summary } : {}),
            ...(presentation.beforeTokenCount !== undefined
              ? { beforeTokenCount: presentation.beforeTokenCount }
              : {}),
            ...(presentation.afterTokenCount !== undefined
              ? { afterTokenCount: presentation.afterTokenCount }
              : {}),
          },
        });
      });

      const emitSystemNotice = Effect.fnUntraced(function* (
        turn: ActiveKimiTurn,
        nativeId: string,
        level: "info" | "warning" | "error",
        message: string,
      ) {
        const trimmed = message.trim();
        if (trimmed.length === 0) return;
        const time = yield* DateTime.now;
        const base = allocateBaseItem(turn, nativeId, time);
        yield* emit({
          type: "turn_item.updated",
          driver: KIMI_PROVIDER,
          turnItem: {
            ...base,
            updatedAt: time,
            status: "completed",
            title: null,
            completedAt: time,
            type: "system_notice",
            level,
            message: trimmed,
          },
        });
      });

      const emitRetryRow = Effect.fnUntraced(function* (
        turn: ActiveKimiTurn,
        row: KimiRetryRow,
        status: "running" | "completed" | "interrupted",
      ) {
        const time = yield* DateTime.now;
        const base = allocateBaseItem(turn, row.nativeId, row.startedAt);
        yield* emit({
          type: "turn_item.updated",
          driver: KIMI_PROVIDER,
          turnItem: {
            ...makeProviderRetryTurnItem({
              ...base,
              driver: KIMI_PROVIDER,
              nodeId: turn.input.rootNodeId,
              itemOrdinal: base.ordinal,
              failure: makeProviderFailure({
                message:
                  status === "running" && row.retry.retryDelayMs !== null
                    ? `${row.cause}. Retrying in ${formatDuration(row.retry.retryDelayMs)}.`
                    : row.cause,
                ...(row.code !== undefined ? { code: row.code } : {}),
                class: "provider_error",
                retryable: true,
              }),
              retry: row.retry,
              status,
              startedAt: row.startedAt,
              updatedAt: time,
            }),
            id: base.id,
          },
        });
      });

      const settleRetries = Effect.fnUntraced(function* (
        turn: ActiveKimiTurn,
        status: "completed" | "interrupted",
      ) {
        for (const row of turn.retries) {
          if (!row.running) continue;
          row.running = false;
          yield* emitRetryRow(turn, row, status);
        }
      });

      const settlePendingSteers = Effect.fnUntraced(function* (
        turn: ActiveKimiTurn,
        status: "completed" | "cancelled",
        atPromptStart = false,
      ) {
        if (turn.pendingSteerMessageIds.length === 0) return;
        const ids = turn.pendingSteerMessageIds.splice(0);
        for (const messageId of ids) {
          yield* emit({
            type: "steer.updated",
            driver: KIMI_PROVIDER,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            messageId,
            status,
            ...(atPromptStart ? { atPromptStart: true as const } : {}),
          });
        }
      });

      const resolvePendingRequest = Effect.fnUntraced(function* (
        entry: KimiPendingRequest,
        status: "resolved" | "cancelled",
        patch?: Partial<Pick<OrchestrationV2RuntimeRequest, "decision" | "feedback" | "answers">>,
      ) {
        const time = yield* DateTime.now;
        entry.request = {
          ...entry.request,
          ...(status === "resolved" ? patch : undefined),
          status,
          resolvedAt: time,
          responseCapability: {
            type: "not_resumable",
            reason: "This Kimi Code request has ended.",
          },
        };
        entry.node = {
          ...entry.node,
          status: status === "resolved" ? "completed" : "cancelled",
          completedAt: time,
        };
        entry.item = {
          ...entry.item,
          status: status === "resolved" ? "completed" : "cancelled",
          completedAt: time,
          updatedAt: time,
        };
        pendingRequests.delete(entry.request.id);
        pendingRequestIdByNativeId.delete(entry.nativeInteractionId);
        yield* emit({
          type: "runtime_request.updated",
          driver: KIMI_PROVIDER,
          threadId: entry.node.threadId,
          runtimeRequest: entry.request,
        });
        yield* emit({ type: "node.updated", driver: KIMI_PROVIDER, node: entry.node });
        yield* emit({ type: "turn_item.updated", driver: KIMI_PROVIDER, turnItem: entry.item });
        if (pendingRequests.size === 0 && !closed && !broken) {
          yield* updateSession(activeTurn ? "running" : "ready");
        }
      });

      const publishSubagent = Effect.fnUntraced(function* (
        turn: ActiveKimiTurn,
        state: KimiSubagentState,
        time: DateTime.Utc,
      ) {
        const nativeTaskRef = nativeRef(state.taskId);
        const subagent: OrchestrationV2Subagent = {
          id: state.nodeId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          parentNodeId: turn.input.rootNodeId,
          origin: "provider_native",
          createdBy: "agent",
          driver: KIMI_PROVIDER,
          providerInstanceId: options.instanceId,
          providerThreadId: turn.input.providerThread.id,
          childThreadId: null,
          nativeTaskRef,
          prompt: state.prompt,
          title: state.title,
          model: state.model,
          status: state.status,
          ...(state.progress !== undefined ? { progress: state.progress } : {}),
          result: state.result,
          startedAt: state.startedAt,
          completedAt: state.completedAt,
          updatedAt: time,
        };
        yield* emit({ type: "subagent.updated", driver: KIMI_PROVIDER, subagent });
        yield* emit({
          type: "node.updated",
          driver: KIMI_PROVIDER,
          node: {
            id: state.nodeId,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            parentNodeId: turn.input.rootNodeId,
            rootNodeId: turn.input.rootNodeId,
            kind: "subagent",
            status: state.status,
            countsForRun: false,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: nativeTaskRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: state.startedAt,
            completedAt: state.completedAt,
          },
        });
        yield* emit({
          type: "turn_item.updated",
          driver: KIMI_PROVIDER,
          turnItem: {
            id: state.itemId,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: state.nodeId,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: nativeTaskRef,
            parentItemId: null,
            ordinal: state.ordinal,
            status: state.status,
            title: state.title,
            startedAt: state.startedAt,
            completedAt: state.completedAt,
            updatedAt: time,
            type: "subagent",
            subagentId: state.nodeId,
            origin: "provider_native",
            driver: KIMI_PROVIDER,
            providerInstanceId: options.instanceId,
            childThreadId: null,
            prompt: state.prompt,
            ...(state.progress !== undefined ? { progress: state.progress } : {}),
            result: state.result,
          },
        });
      });

      const updateTokenUsageFromKimi = Effect.fnUntraced(function* (
        turn: ActiveKimiTurn,
        usage: KimiTurnUsage | undefined,
        usageStatus: "partial" | "complete",
        contextTokens?: number,
        maxContextTokens?: number,
      ) {
        const time = yield* DateTime.now;
        if (contextTokens !== undefined) {
          turn.contextTokens = nonNegativeRound(contextTokens);
        }
        if (maxContextTokens !== undefined && maxContextTokens > 0) {
          turn.maxContextTokens = nonNegativeRound(maxContextTokens);
          appliedMaxContextTokens = turn.maxContextTokens;
        }

        const inputOther = nonNegativeRound(usage?.input_other);
        const cacheRead = nonNegativeRound(usage?.input_cache_read);
        const cacheCreation = nonNegativeRound(usage?.input_cache_creation);
        const output = nonNegativeRound(usage?.output);
        const promptInput = inputOther + cacheRead + cacheCreation;

        if (usage !== undefined) {
          if (usageStatus === "complete") {
            turn.cumulativeInputTokens = promptInput;
            turn.cumulativeOutputTokens = output;
            turn.cumulativeCachedTokens = cacheRead;
            turn.cumulativeCacheCreationTokens = cacheCreation;
          } else {
            turn.cumulativeInputTokens += promptInput;
            turn.cumulativeOutputTokens += output;
            turn.cumulativeCachedTokens += cacheRead;
            turn.cumulativeCacheCreationTokens += cacheCreation;
          }
        }

        const maxTokens =
          turn.maxContextTokens ?? getModelContextWindow(turn.input.modelSelection) ?? null;
        const usedTokens =
          turn.contextTokens ??
          (turn.cumulativeInputTokens + turn.cumulativeOutputTokens > 0
            ? turn.cumulativeInputTokens + turn.cumulativeOutputTokens
            : 0);

        const tokenUsage: OrchestrationV2ProviderTurnTokenUsage = {
          usedTokens,
          maxTokens,
          inputTokens: turn.cumulativeInputTokens,
          cachedInputTokens: turn.cumulativeCachedTokens,
          outputTokens: turn.cumulativeOutputTokens,
          reasoningOutputTokens: 0,
          updatedAt: DateTime.formatIso(time),
        };
        turn.providerTurn = {
          ...turn.providerTurn,
          tokenUsage,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus,
            hasSubagents: activeSubagents.size > 0,
            inputTokens: turn.cumulativeInputTokens,
            outputTokens: turn.cumulativeOutputTokens,
            cachedInputTokens: turn.cumulativeCachedTokens,
            ...(turn.cumulativeCacheCreationTokens > 0
              ? { cacheCreationTokens: turn.cumulativeCacheCreationTokens }
              : {}),
            reasoningTokens: 0,
          },
        };
        yield* emit({
          type: "provider_turn.updated",
          driver: KIMI_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn: turn.providerTurn,
        });
        if (usedTokens > 0 || maxTokens !== null) {
          yield* updateThread({
            contextUsage: {
              usedTokens,
              ...(maxTokens !== null ? { maxTokens } : {}),
              inputTokens: turn.cumulativeInputTokens,
              cachedInputTokens: turn.cumulativeCachedTokens,
              outputTokens: turn.cumulativeOutputTokens,
              reasoningOutputTokens: 0,
            },
          });
        }
      });

      const finishTurn = Effect.fnUntraced(function* (
        turn: ActiveKimiTurn,
        status: "completed" | "interrupted" | "cancelled" | "failed",
        detail?: string,
        disposition: "reusable" | "broken" = "reusable",
        turnError?: KimiTurnError,
      ) {
        if (activeTurn !== turn || turn.settled) return;
        turn.settled = true;
        const completedAt = yield* DateTime.now;

        for (const block of turn.streamItems.values()) {
          if (!block.completed) {
            block.completed = true;
            turn.dirtyStreamItems.add(block);
          }
        }
        yield* flushDirtyItems(turn);

        for (const toolCall of turn.toolCalls.values()) {
          if (toolCall.status === "running" || toolCall.status === "pending") {
            toolCall.status = status === "completed" ? "completed" : status;
            toolCall.completedAt = completedAt;
            yield* publishToolCall(turn, toolCall);
          }
        }

        if (status !== "completed" || disposition === "broken") {
          for (const subagent of activeSubagents.values()) {
            subagent.status = status === "failed" ? "failed" : status;
            subagent.completedAt = completedAt;
            yield* publishSubagent(turn, subagent, completedAt);
          }
          if (activeSubagents.size > 0) {
            activeSubagents.clear();
            yield* syncPendingBackgroundTasks();
          }
        }

        yield* settleRetries(turn, status === "completed" ? "completed" : "interrupted");
        yield* settlePendingSteers(turn, status === "completed" ? "completed" : "cancelled");

        for (const entry of pendingRequests.values()) {
          yield* resolvePendingRequest(entry, "cancelled");
        }

        const turnRef =
          turn.nativeTurnId !== undefined
            ? nativeRef(turn.nativeTurnId, "strong", turn.nativeTurnOrdinal)
            : turn.providerTurn.nativeTurnRef;
        turn.providerTurn = {
          ...turn.providerTurn,
          nativeTurnRef: turnRef,
          status,
          completedAt,
        };
        yield* emit({
          type: "provider_turn.updated",
          driver: KIMI_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn: turn.providerTurn,
        });
        yield* updateThread({
          status: disposition === "broken" ? "error" : "idle",
          ...(turn.nativeTurnId !== undefined && status === "completed"
            ? {
                nativeConversationHeadRef: nativeRef(
                  turn.nativeTurnId,
                  "strong",
                  turn.nativeTurnOrdinal,
                ),
              }
            : {}),
        });
        yield* updateSession(disposition === "broken" ? "error" : "ready", detail ?? null);
        activeTurn = undefined;

        if (status === "failed") {
          const failure = mapKimiTurnErrorFailure(
            turnError,
            detail ?? "Kimi Code turn failed.",
            disposition,
          );
          const failureOrdinal = turn.nextOrdinal++;
          const failureItem = makeProviderFailureTurnItem({
            driver: KIMI_PROVIDER,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: turn.input.rootNodeId,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            itemOrdinal: failureOrdinal,
            failure,
            occurredAt: completedAt,
          });
          yield* emit({
            type: "turn_item.updated",
            driver: KIMI_PROVIDER,
            turnItem: failureItem,
          });
          yield* emit({
            type: "turn.terminal",
            driver: KIMI_PROVIDER,
            providerThreadId: turn.providerTurn.providerThreadId,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.input.runOrdinal,
            failureItemOrdinal: failureOrdinal,
            failureItemId: failureItem.id,
            status: "failed",
            failure,
            threadDisposition: disposition,
          });
        } else {
          yield* emit({
            type: "turn.terminal",
            driver: KIMI_PROVIDER,
            providerThreadId: turn.providerTurn.providerThreadId,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.input.runOrdinal,
            status,
            failure: null,
            threadDisposition: disposition,
          });
        }
        yield* Deferred.succeed(turn.done, undefined);
      });

      const failTransport = Effect.fnUntraced(function* (cause: unknown) {
        if (closed || broken) return;
        broken = true;
        // Per KAP §Agent state, forget profile_revision baseline when WebSocket closes.
        appliedProfileRevision = undefined;
        const rootCause = Cause.isCause(cause) ? Cause.squash(cause) : cause;
        const detail =
          rootCause instanceof Error && rootCause.message
            ? rootCause.message
            : "Kimi Code WebSocket transport closed unexpectedly.";
        const currentTurn = activeTurn;
        if (currentTurn !== undefined) {
          yield* finishTurn(currentTurn, "failed", detail, "broken");
          yield* Queue.fail(events, protocolError(detail, rootCause));
        } else {
          for (const entry of pendingRequests.values()) {
            yield* resolvePendingRequest(entry, "cancelled");
          }
          yield* updateThread({ status: "error" });
          yield* updateSession("error", detail);
        }
      });

      const turnMatchesActive = (turn: ActiveKimiTurn, nativeTurnId: string): boolean => {
        if (turn.nativeTurnId === undefined) return true;
        return turn.nativeTurnId === nativeTurnId || turn.additionalNativeTurnIds.has(nativeTurnId);
      };

      const bindNativeTurn = Effect.fnUntraced(function* (
        turn: ActiveKimiTurn,
        nativeTurnId: string,
        ordinal?: number,
      ) {
        if (turn.nativeTurnId === undefined) {
          turn.nativeTurnId = nativeTurnId;
          turn.nativeTurnOrdinal = ordinal;
          if (ordinal !== undefined) {
            const meta: NativeTurnMeta = { turnId: nativeTurnId, ordinal };
            providerTurnIdToNativeTurn.set(turn.providerTurn.id, meta);
            nativeTurnsById.set(nativeTurnId, meta);
          }
          turn.providerTurn = {
            ...turn.providerTurn,
            nativeTurnRef: nativeRef(nativeTurnId, "strong", ordinal),
          };
          yield* emit({
            type: "provider_turn.updated",
            driver: KIMI_PROVIDER,
            threadId: turn.input.threadId,
            providerTurn: turn.providerTurn,
          });
        } else if (turn.nativeTurnId !== nativeTurnId) {
          turn.additionalNativeTurnIds.add(nativeTurnId);
          if (ordinal !== undefined) {
            nativeTurnsById.set(nativeTurnId, { turnId: nativeTurnId, ordinal });
          }
        }
      });

      const handlePendingInteraction = Effect.fnUntraced(function* (interaction: KimiInteraction) {
        const nativeInteractionId = interaction.interaction_id;
        if (pendingRequestIdByNativeId.has(nativeInteractionId)) {
          return;
        }
        const turn = activeTurn;
        if (turn === undefined || thread === undefined) {
          return;
        }

        yield* flushDirtyItems(turn);

        const time = parseIsoOrFallback(interaction.created_at, yield* DateTime.now);
        const requestId = yield* idAllocator.allocate
          .runtimeRequest({
            driver: KIMI_PROVIDER,
            providerTurnId: turn.providerTurn.id,
            nativeRequestId: nativeInteractionId,
          })
          .pipe(
            Effect.mapError((cause) =>
              protocolError("Cannot allocate Kimi runtime request", cause),
            ),
          );
        const nodeId = idAllocator.derive.approvalNode({ requestId });
        const itemBase = allocateBaseItem(turn, `request:${nativeInteractionId}`, time);

        if (interaction.kind === "question") {
          const questions = extractKimiUserInputQuestions(interaction.request);
          const runtimeRequest: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: turn.providerTurn.id,
            nativeRequestRef: nativeRef(nativeInteractionId),
            kind: "user_input",
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: input.providerSessionId,
            },
            createdAt: time,
            resolvedAt: null,
          };
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            parentNodeId: turn.input.rootNodeId,
            rootNodeId: turn.input.rootNodeId,
            kind: "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: nativeRef(nativeInteractionId),
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: time,
            completedAt: null,
          };
          const item: OrchestrationV2TurnItem = {
            ...itemBase,
            id: idAllocator.derive.approvalTurnItem({ requestId }),
            nodeId,
            status: "waiting",
            title: null,
            completedAt: null,
            type: "user_input_request",
            requestId,
            questions: [...questions],
          };
          pendingRequests.set(requestId, {
            kind: "user_input",
            nativeInteractionId,
            interaction,
            request: runtimeRequest,
            node,
            item,
          });
          pendingRequestIdByNativeId.set(nativeInteractionId, requestId);
          yield* emit({
            type: "runtime_request.updated",
            driver: KIMI_PROVIDER,
            threadId: turn.input.threadId,
            runtimeRequest,
          });
          yield* emit({ type: "node.updated", driver: KIMI_PROVIDER, node });
          yield* emit({ type: "turn_item.updated", driver: KIMI_PROVIDER, turnItem: item });
          yield* updateSession("waiting");
          return;
        }

        const linkedTool =
          interaction.tool_call_id !== undefined
            ? turn.toolCalls.get(interaction.tool_call_id)
            : undefined;
        const approval = kimiApprovalPresentation(
          interaction.request,
          linkedTool !== undefined
            ? { input: linkedTool.input, display: linkedTool.display }
            : undefined,
        );
        const runtimeRequest: OrchestrationV2RuntimeRequest = {
          id: requestId,
          nodeId,
          providerTurnId: turn.providerTurn.id,
          nativeRequestRef: nativeRef(nativeInteractionId),
          kind: approval.requestKind,
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: input.providerSessionId,
            supportsFeedback: true,
          },
          createdAt: time,
          resolvedAt: null,
        };
        const parentNodeId =
          interaction.tool_call_id !== undefined
            ? idAllocator.derive.nodeFromProviderItem({
                driver: KIMI_PROVIDER,
                nativeItemId: itemIdentity(turn, `tool:${interaction.tool_call_id}`),
              })
            : turn.input.rootNodeId;
        const node: OrchestrationV2ExecutionNode = {
          id: nodeId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          parentNodeId,
          rootNodeId: turn.input.rootNodeId,
          kind: "approval_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: nativeRef(nativeInteractionId),
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: time,
          completedAt: null,
        };
        const item: OrchestrationV2TurnItem = {
          ...itemBase,
          id: idAllocator.derive.approvalTurnItem({ requestId }),
          nodeId,
          status: "waiting",
          title: null,
          completedAt: null,
          type: "approval_request",
          requestId,
          requestKind: approval.requestKind,
          prompt: approval.prompt,
          ...(approval.reason !== undefined ? { reason: approval.reason } : {}),
          options: [...approval.options],
        };
        pendingRequests.set(requestId, {
          kind: "approval",
          nativeInteractionId,
          interaction,
          request: runtimeRequest,
          node,
          item,
        });
        pendingRequestIdByNativeId.set(nativeInteractionId, requestId);
        yield* emit({
          type: "runtime_request.updated",
          driver: KIMI_PROVIDER,
          threadId: turn.input.threadId,
          runtimeRequest,
        });
        yield* emit({ type: "node.updated", driver: KIMI_PROVIDER, node });
        yield* emit({ type: "turn_item.updated", driver: KIMI_PROVIDER, turnItem: item });
        yield* updateSession("waiting");
      });

      const handleTaskState = Effect.fnUntraced(function* (task: KimiTask) {
        const time = yield* DateTime.now;
        if (task.kind !== "subagent") {
          if (task.status === "running") {
            backgroundTasks.set(task.task_id, task);
          } else {
            backgroundTasks.delete(task.task_id);
          }
          yield* syncPendingBackgroundTasks();
          return;
        }

        const turn = activeTurn;
        const existing = activeSubagents.get(task.task_id);
        const mappedStatus = mapKimiTaskStatus(task);

        if (existing === undefined) {
          if (turn === undefined) {
            return;
          }
          const startedAt = parseIsoOrFallback(task.started_at, time);
          const base = allocateBaseItem(turn, `subagent:${task.task_id}`, startedAt);
          const prompt = task.description?.trim() || task.command?.trim() || "Kimi subagent";
          const title = subagentThreadTitle({
            parentTitle: turn.input.appThread.title,
            title: task.description ?? null,
            prompt,
            ordinal: ++subagentOrdinalCounter,
          });
          const state: KimiSubagentState = {
            taskId: task.task_id,
            parentToolCallId: task.parent_tool_call_id,
            nodeId: base.nodeId,
            itemId: base.id,
            ordinal: base.ordinal,
            prompt,
            title,
            model: task.model ?? null,
            startedAt,
            status: mappedStatus,
            progress: task.state_reason,
            result: task.result_summary ?? task.error ?? null,
            completedAt: task.status === "ended" ? parseIsoOrFallback(task.ended_at, time) : null,
          };
          if (task.status === "running") {
            activeSubagents.set(task.task_id, state);
          }
          yield* publishSubagent(turn, state, time);
          yield* syncPendingBackgroundTasks();
          return;
        }

        existing.status = mappedStatus;
        if (task.state_reason !== undefined) {
          existing.progress = task.state_reason;
        }
        if (task.result_summary !== undefined || task.error !== undefined) {
          existing.result = task.result_summary ?? task.error ?? existing.result;
        }
        if (task.status === "ended") {
          existing.completedAt = parseIsoOrFallback(task.ended_at, time);
          activeSubagents.delete(task.task_id);
        }
        if (turn !== undefined) {
          yield* publishSubagent(turn, existing, time);
        }
        yield* syncPendingBackgroundTasks();
      });

      const handleWsFrame = Effect.fnUntraced(function* (frame: KimiWsServerFrame) {
        if (options.nativeEventLogger !== undefined) {
          yield* options.nativeEventLogger
            .write(frame, thread?.appThreadId ?? input.threadId)
            .pipe(Effect.ignore);
        }

        switch (frame.type) {
          case "agent": {
            if (frame.agent_id === KIMI_MAIN_AGENT_ID) {
              yield* applyAgentState(frame);
            }
            return;
          }

          case "session": {
            if (frame.session.id === currentSessionId) {
              appliedSessionTitle = frame.session.title;
            }
            return;
          }

          case "context": {
            if (frame.agent_id !== KIMI_MAIN_AGENT_ID) return;
            if (frame.max_context_tokens !== undefined && frame.max_context_tokens > 0) {
              appliedMaxContextTokens = Math.round(frame.max_context_tokens);
            }
            const turn = activeTurn;
            if (turn !== undefined) {
              yield* updateTokenUsageFromKimi(
                turn,
                undefined,
                "partial",
                frame.context_tokens,
                frame.max_context_tokens,
              );
            } else if (thread !== undefined) {
              const maxTokens =
                frame.max_context_tokens !== undefined && frame.max_context_tokens > 0
                  ? Math.round(frame.max_context_tokens)
                  : appliedMaxContextTokens;
              yield* updateThread({
                contextUsage: {
                  usedTokens: nonNegativeRound(frame.context_tokens),
                  ...(maxTokens !== undefined ? { maxTokens } : {}),
                },
              });
            }
            return;
          }

          case "todo": {
            if (frame.agent_id !== KIMI_MAIN_AGENT_ID) return;
            const turn = activeTurn;
            if (turn === undefined) return;
            const steps = extractKimiTodoSteps(frame.items);
            if (steps.length > 0) {
              yield* emitTodoPlan(turn, steps);
            }
            return;
          }

          case "turns": {
            if (frame.agent_id !== KIMI_MAIN_AGENT_ID) return;
            for (const t of frame.turns) {
              nativeTurnsById.set(t.turn_id, { turnId: t.turn_id, ordinal: t.ordinal });
            }
            return;
          }

          case "turns.removed": {
            if (frame.agent_id !== KIMI_MAIN_AGENT_ID) return;
            for (const turnId of frame.turn_ids) {
              nativeTurnsById.delete(turnId);
            }
            return;
          }

          case "turns.failed": {
            if (frame.agent_id !== KIMI_MAIN_AGENT_ID) return;
            const turn = activeTurn;
            if (turn !== undefined) {
              yield* emitSystemNotice(
                turn,
                `turns-failed:${frame.code}`,
                "warning",
                `Kimi Code could not load conversation turns: ${frame.msg}`,
              );
            }
            return;
          }

          case "turn.started": {
            if (frame.agent_id !== KIMI_MAIN_AGENT_ID) return;
            nativeTurnsById.set(frame.turn.turn_id, {
              turnId: frame.turn.turn_id,
              ordinal: frame.turn.ordinal,
            });
            const turn = activeTurn;
            if (turn === undefined || turn.settled) return;
            yield* bindNativeTurn(turn, frame.turn.turn_id, frame.turn.ordinal);
            return;
          }

          case "turn.updated": {
            if (frame.agent_id !== KIMI_MAIN_AGENT_ID) return;
            const turn = activeTurn;
            if (turn === undefined || turn.settled) return;
            if (!turnMatchesActive(turn, frame.turn_id)) return;
            if (frame.step?.usage !== undefined) {
              yield* updateTokenUsageFromKimi(turn, frame.step.usage, "partial");
            }
            if (frame.retry !== undefined) {
              const nowTime = yield* DateTime.now;
              yield* settleRetries(turn, "completed");
              const row: KimiRetryRow = {
                nativeId: `retry:${frame.turn_id}:${frame.retry.attempt}`,
                retry: {
                  attempt: Math.max(1, Math.round(frame.retry.attempt)),
                  maxAttempts:
                    frame.retry.max_attempts > 0 ? Math.round(frame.retry.max_attempts) : null,
                  retryDelayMs: Math.max(0, Math.round(frame.retry.delay_ms)),
                },
                cause: frame.retry.error.message || frame.retry.error.name,
                code:
                  frame.retry.error.status_code !== undefined
                    ? String(frame.retry.error.status_code)
                    : frame.retry.error.name || undefined,
                startedAt: nowTime,
                running: true,
              };
              turn.retries.push(row);
              yield* emitRetryRow(turn, row, "running");
            } else if (turn.retries.some((row) => row.running)) {
              yield* settleRetries(turn, "completed");
            }
            return;
          }

          case "turn.ended": {
            if (frame.agent_id !== KIMI_MAIN_AGENT_ID) return;
            nativeTurnsById.set(frame.turn.turn_id, {
              turnId: frame.turn.turn_id,
              ordinal: frame.turn.ordinal,
            });
            const turn = activeTurn;
            if (turn === undefined || turn.settled) return;
            if (!turnMatchesActive(turn, frame.turn.turn_id)) return;
            yield* bindNativeTurn(turn, frame.turn.turn_id, frame.turn.ordinal);
            if (frame.turn.usage !== undefined) {
              yield* updateTokenUsageFromKimi(turn, frame.turn.usage, "complete");
            }
            // If a steer opened a continuation turn, keep the active N1 turn open until it ends.
            if (frame.turn.continuation === "turn" && turn.pendingSteerMessageIds.length > 0) {
              return;
            }
            if (frame.turn.outcome === "failed") {
              yield* finishTurn(
                turn,
                "failed",
                frame.turn.error?.message ?? "Kimi Code turn failed.",
                "reusable",
                frame.turn.error,
              );
              return;
            }
            if (frame.turn.outcome === "interrupted") {
              yield* finishTurn(turn, "interrupted", frame.turn.error?.message, "reusable");
              return;
            }
            yield* finishTurn(turn, turn.interruptRequested ? "interrupted" : "completed");
            return;
          }

          case "item.started":
          case "item.ended": {
            if (frame.agent_id !== KIMI_MAIN_AGENT_ID) return;
            const turn = activeTurn;
            if (turn === undefined || turn.settled) return;
            if (!turnMatchesActive(turn, frame.turn_id)) return;
            if (turn.nativeTurnId === undefined) {
              yield* bindNativeTurn(turn, frame.turn_id);
            }

            const nowTime = yield* DateTime.now;
            const item = frame.item;
            const ended = frame.type === "item.ended" || item.status === "ended";

            switch (item.type) {
              case "user_message": {
                if (item.placement === "steer") {
                  yield* settlePendingSteers(turn, "completed", true);
                }
                return;
              }
              case "assistant_message":
              case "reasoning": {
                let block = turn.streamItems.get(item.item_id);
                if (block === undefined) {
                  block = {
                    itemId: item.item_id,
                    kind: item.type,
                    text: item.text,
                    completed: ended,
                    published: false,
                    startedAt: parseIsoOrFallback(
                      item.type === "reasoning"
                        ? (item.started_at ?? item.created_at)
                        : item.created_at,
                      nowTime,
                    ),
                  };
                  turn.streamItems.set(item.item_id, block);
                } else {
                  if (item.text.length > 0) {
                    block.text = item.text;
                  }
                  if (ended) {
                    block.completed = true;
                  }
                }
                if (ended) {
                  turn.dirtyStreamItems.delete(block);
                  yield* publishStreamItem(turn, block);
                } else if (block.text.length > 0) {
                  turn.dirtyStreamItems.add(block);
                  yield* scheduleFlush(turn);
                }
                return;
              }
              case "tool_call": {
                yield* flushDirtyItems(turn);
                const status = kimiToolCallStatus({
                  status: ended ? "ended" : item.status,
                  outcome: item.outcome,
                  error: item.error,
                });
                const isTodo = isKimiTodoTool(item.name);
                if (isTodo && item.input !== undefined) {
                  const steps = extractKimiTodoSteps(item.input);
                  if (steps.length > 0) {
                    yield* emitTodoPlan(turn, steps);
                  }
                }
                let toolCall = turn.toolCalls.get(item.item_id);
                if (toolCall === undefined) {
                  toolCall = {
                    itemId: item.item_id,
                    name: item.name,
                    stage: item.stage,
                    input: item.input,
                    inputText: item.input_text ?? "",
                    display: item.display,
                    output: item.output ?? "",
                    error: item.error,
                    note: item.note,
                    fields: item.fields,
                    taskId: item.task_id,
                    interactionId: item.interaction_id,
                    status,
                    startedAt: parseIsoOrFallback(item.started_at ?? item.created_at, nowTime),
                    completedAt: ended ? parseIsoOrFallback(item.ended_at, nowTime) : null,
                    hiddenAsDedicatedItem: isTodo && turn.todoPlanId !== undefined,
                  };
                  turn.toolCalls.set(item.item_id, toolCall);
                } else {
                  toolCall.name = item.name;
                  if (item.stage !== undefined) toolCall.stage = item.stage;
                  if (item.input !== undefined) toolCall.input = item.input;
                  if (item.input_text !== undefined) toolCall.inputText = item.input_text;
                  if (item.display !== undefined) toolCall.display = item.display;
                  if (item.output !== undefined) toolCall.output = item.output;
                  if (item.error !== undefined) toolCall.error = item.error;
                  if (item.note !== undefined) toolCall.note = item.note;
                  if (item.fields !== undefined) toolCall.fields = item.fields;
                  if (item.task_id !== undefined) toolCall.taskId = item.task_id;
                  if (item.interaction_id !== undefined) {
                    toolCall.interactionId = item.interaction_id;
                  }
                  toolCall.status = status;
                  if (ended) {
                    toolCall.completedAt = parseIsoOrFallback(item.ended_at, nowTime);
                  }
                  if (isTodo && turn.todoPlanId !== undefined) {
                    toolCall.hiddenAsDedicatedItem = true;
                  }
                }
                turn.dirtyToolCalls.delete(toolCall);
                yield* publishToolCall(turn, toolCall);
                return;
              }
              case "system": {
                if (item.kind === "compaction") {
                  yield* emitCompactionItem(turn, item);
                }
                return;
              }
              case "notification": {
                const body = [item.title, item.body]
                  .map((part) => part.trim())
                  .filter((part) => part.length > 0)
                  .join(": ");
                yield* emitSystemNotice(turn, `notification:${item.item_id}`, item.severity, body);
                return;
              }
            }
          }

          case "item.updated": {
            if (frame.agent_id !== KIMI_MAIN_AGENT_ID) return;
            const turn = activeTurn;
            if (turn === undefined || turn.settled) return;
            if (!turnMatchesActive(turn, frame.turn_id)) return;
            const toolCall = turn.toolCalls.get(frame.item_id);
            if (toolCall === undefined) return;
            const patch = frame.set;
            if (patch.name !== undefined) toolCall.name = patch.name;
            if (patch.stage !== undefined) toolCall.stage = patch.stage;
            if ("input" in patch && patch.input !== undefined) toolCall.input = patch.input;
            if (patch.input_text !== undefined) toolCall.inputText = patch.input_text;
            if ("display" in patch && patch.display !== undefined) toolCall.display = patch.display;
            if (patch.output !== undefined) toolCall.output = patch.output;
            if (patch.error !== undefined) toolCall.error = patch.error;
            if (patch.note !== undefined) toolCall.note = patch.note;
            if (patch.fields !== undefined) toolCall.fields = patch.fields;
            if (patch.task_id !== undefined) toolCall.taskId = patch.task_id;
            if (patch.interaction_id !== undefined) {
              toolCall.interactionId = patch.interaction_id;
            }
            if (patch.status !== undefined || patch.outcome !== undefined) {
              toolCall.status = kimiToolCallStatus({
                status: patch.status ?? (toolCall.completedAt !== null ? "ended" : "running"),
                outcome: patch.outcome,
                error: toolCall.error,
              });
            }
            turn.dirtyToolCalls.delete(toolCall);
            yield* publishToolCall(turn, toolCall);
            return;
          }

          case "item.delta": {
            if (frame.agent_id !== KIMI_MAIN_AGENT_ID) return;
            const turn = activeTurn;
            if (turn === undefined || turn.settled) return;
            if (!turnMatchesActive(turn, frame.turn_id)) return;
            if (turn.nativeTurnId === undefined) {
              yield* bindNativeTurn(turn, frame.turn_id);
            }
            if (frame.field === "text") {
              let block = turn.streamItems.get(frame.item_id);
              if (block === undefined) {
                block = {
                  itemId: frame.item_id,
                  kind: "assistant_message",
                  text: "",
                  completed: false,
                  published: false,
                  startedAt: yield* DateTime.now,
                };
                turn.streamItems.set(frame.item_id, block);
              }
              block.text += frame.delta;
              turn.dirtyStreamItems.add(block);
              yield* scheduleFlush(turn);
              return;
            }
            const toolCall = turn.toolCalls.get(frame.item_id);
            if (toolCall === undefined) return;
            if (frame.field === "input_text") {
              toolCall.inputText += frame.delta;
              turn.dirtyToolCalls.add(toolCall);
              yield* scheduleFlush(turn);
              return;
            }
            if (frame.field === "output") {
              toolCall.output += frame.delta;
              if (classifyKimiTool(toolCall.name).itemType === "command_execution") {
                const itemId = idAllocator.derive.turnItemFromProviderItem({
                  driver: KIMI_PROVIDER,
                  nativeItemId: itemIdentity(turn, `tool:${toolCall.itemId}`),
                });
                yield* emit({
                  type: "command_output.delta",
                  driver: KIMI_PROVIDER,
                  threadId: turn.input.threadId,
                  itemId,
                  chunk: frame.delta,
                });
              }
              turn.dirtyToolCalls.add(toolCall);
              yield* scheduleFlush(turn);
            }
            return;
          }

          case "item.removed": {
            if (frame.agent_id !== KIMI_MAIN_AGENT_ID) return;
            const turn = activeTurn;
            if (turn === undefined || turn.settled) return;
            const streamItem = turn.streamItems.get(frame.item_id);
            if (streamItem !== undefined) {
              turn.dirtyStreamItems.delete(streamItem);
              turn.streamItems.delete(frame.item_id);
            }
            const toolCall = turn.toolCalls.get(frame.item_id);
            if (toolCall !== undefined) {
              turn.dirtyToolCalls.delete(toolCall);
              turn.toolCalls.delete(frame.item_id);
            }
            return;
          }

          case "interaction": {
            if (frame.status === "pending") {
              yield* handlePendingInteraction(frame);
            } else {
              const reqId = pendingRequestIdByNativeId.get(frame.interaction_id);
              if (reqId !== undefined) {
                const entry = pendingRequests.get(reqId);
                if (entry !== undefined) {
                  const resolvedStatus =
                    frame.outcome === "cancelled" || frame.outcome === "dismissed"
                      ? "cancelled"
                      : "resolved";
                  yield* resolvePendingRequest(entry, resolvedStatus);
                }
              }
            }
            return;
          }

          case "task.list": {
            for (const task of frame.tasks) {
              yield* handleTaskState(task);
            }
            return;
          }

          case "task": {
            yield* handleTaskState(frame);
            return;
          }

          case "task.output": {
            const subagent = activeSubagents.get(frame.task_id);
            const turn = activeTurn;
            if (subagent !== undefined && turn !== undefined && frame.text.trim().length > 0) {
              subagent.progress = frame.text.trim().slice(-240);
              yield* publishSubagent(turn, subagent, yield* DateTime.now);
            }
            return;
          }

          case "notice": {
            const turn = activeTurn;
            if (turn !== undefined) {
              const detail = [frame.title, frame.detail]
                .map((part) => part?.trim() ?? "")
                .filter((part) => part.length > 0)
                .join(": ");
              yield* emitSystemNotice(
                turn,
                `notice:${frame.code ?? frame.title}:${frame.event_created_at ?? ""}`,
                frame.level,
                detail,
              );
            }
            return;
          }

          case "goal":
          case "workspace":
          case "config":
          case "invalidated":
          case "ping":
          case "response":
            return;
        }
      });

      const detachActiveStream = Effect.fnUntraced(function* () {
        streamEpoch += 1;
        const fiber = streamPumpFiber;
        streamPumpFiber = undefined;
        const stream = activeStream;
        activeStream = undefined;
        const streamScope = activeStreamScope;
        activeStreamScope = undefined;
        currentSessionId = undefined;

        if (fiber !== undefined) {
          yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
        }
        if (stream !== undefined) {
          yield* stream.unsubscribe(1_500).pipe(Effect.ignore);
        }
        if (streamScope !== undefined) {
          yield* Scope.close(streamScope, Exit.void).pipe(Effect.ignore);
        }
      });

      const attachSessionStream = Effect.fnUntraced(function* (sessionId: string) {
        if (currentSessionId === sessionId && activeStream !== undefined) {
          return;
        }
        yield* detachActiveStream();

        const childScope = yield* Scope.make();
        const stream = yield* ws
          .openSessionStream(sessionId, [KIMI_MAIN_AGENT_ID], options.requestTimeoutMs)
          .pipe(
            Effect.provideService(Scope.Scope, childScope),
            Effect.tapError(() => Scope.close(childScope, Exit.void).pipe(Effect.ignore)),
            Effect.mapError((cause) =>
              protocolError(
                `Failed to subscribe to Kimi session ${sessionId}: ${cause.message}`,
                cause,
              ),
            ),
          );

        const epoch = ++streamEpoch;
        currentSessionId = sessionId;
        activeStreamScope = childScope;
        activeStream = stream;

        const pump = Effect.forever(
          Queue.take(stream.events).pipe(
            Effect.flatMap((frame) =>
              eventPermit.withPermits(1)(
                closed || epoch !== streamEpoch ? Effect.void : handleWsFrame(frame),
              ),
            ),
          ),
        ).pipe(
          Effect.catchCause((cause) =>
            closed || epoch !== streamEpoch
              ? Effect.void
              : Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : eventPermit.withPermits(1)(failTransport(cause)),
          ),
        );

        streamPumpFiber = yield* Effect.forkIn(pump, scope);
      });

      // Monitor WebSocket closure so unexpected transport disconnects fail active turns cleanly.
      yield* ws.closed.pipe(
        Effect.matchCauseEffect({
          onFailure: (cause) =>
            closed ? Effect.void : eventPermit.withPermits(1)(failTransport(cause)),
          onSuccess: () =>
            closed
              ? Effect.void
              : eventPermit.withPermits(1)(
                  failTransport(new Error("Kimi Code WebSocket connection closed.")),
                ),
        }),
        Effect.forkIn(scope),
      );

      yield* Scope.addFinalizer(
        scope,
        Effect.gen(function* () {
          closed = true;
          yield* detachActiveStream();
          yield* Queue.shutdown(events).pipe(Effect.ignore);
        }).pipe(Effect.ignore, Effect.uninterruptible),
      );

      const formatPromptContent = Effect.fnUntraced(function* (args: {
        readonly message: ProviderAdapter.ProviderAdapterV2TurnMessage;
        readonly prefixBlocks?: ReadonlyArray<string>;
      }): Effect.fn.Return<
        ReadonlyArray<KimiMessageContentInput>,
        ProviderAdapter.ProviderAdapterV2Error
      > {
        const mediaBlocks: Array<KimiMessageContentInput> = [];
        const fallbackAttachments: Array<
          ProviderAdapter.ProviderAdapterV2TurnMessage["attachments"][number]
        > = [];

        for (const attachment of args.message.attachments) {
          const resolvedPath = providerHost.resolveAttachmentPath(attachment);
          if (resolvedPath === null) {
            fallbackAttachments.push(attachment);
            continue;
          }
          const bytesOpt = yield* fileSystem.readFile(resolvedPath).pipe(Effect.option);
          if (Option.isNone(bytesOpt)) {
            fallbackAttachments.push(attachment);
            continue;
          }
          const bytes = bytesOpt.value;
          const isImage = isProviderNativeImageAttachment(attachment);
          const detectedMediaType = isImage
            ? (imageMimeTypeFromBytes(bytes) ?? attachment.mimeType)
            : attachment.mimeType || "application/octet-stream";

          if (supportsFileUpload) {
            const uploadedOpt = yield* serverClient
              .uploadFile(
                {
                  data: bytes,
                  filename: attachment.name,
                  mediaType: detectedMediaType,
                },
                options.requestTimeoutMs,
              )
              .pipe(Effect.option);

            if (Option.isSome(uploadedOpt)) {
              const uploaded = uploadedOpt.value;
              if (isImage) {
                mediaBlocks.push({
                  type: "image",
                  source: { kind: "file", file_id: uploaded.id },
                  name: uploaded.name,
                });
              } else {
                mediaBlocks.push({
                  type: "file",
                  file_id: uploaded.id,
                  name: uploaded.name,
                  media_type: uploaded.media_type,
                  size: uploaded.size,
                });
              }
              continue;
            }
          }

          if (isImage) {
            mediaBlocks.push({
              type: "image",
              source: {
                kind: "base64",
                media_type: detectedMediaType,
                data: Buffer.from(bytes).toString("base64"),
              },
              name: attachment.name,
            });
          } else {
            fallbackAttachments.push(attachment);
          }
        }

        const baseText =
          fallbackAttachments.length > 0
            ? yield* providerMessageTextWithAttachmentPaths({
                text: args.message.text,
                attachments: fallbackAttachments,
                resolveAttachmentPath: providerHost.resolveAttachmentPath,
                resolveExtractedTextPath: providerHost.resolveExtractedTextPath,
              })
            : args.message.text;

        const textParts = [...(args.prefixBlocks ?? []), baseText]
          .map((part) => part.trim())
          .filter((part) => part.length > 0);
        const combinedText = textParts.join("\n\n");

        const content: Array<KimiMessageContentInput> = [];
        if (combinedText.length > 0) {
          content.push({ type: "text", text: combinedText });
        }
        content.push(...mediaBlocks);

        if (content.length === 0) {
          return yield* protocolError("Kimi Code turn requires text or an attachment");
        }
        return content;
      });

      const readAllServerTurns = Effect.fnUntraced(function* (
        sessionId: string,
      ): Effect.fn.Return<ReadonlyArray<KimiTurn>, ProviderAdapter.ProviderAdapterV2Error> {
        const collected: Array<KimiTurn> = [];
        let beforeOrdinal: number | undefined;
        for (let pageIndex = 0; pageIndex < MAX_SNAPSHOT_PAGES; pageIndex += 1) {
          const page = yield* serverClient
            .listTurns(
              sessionId,
              {
                agentId: KIMI_MAIN_AGENT_ID,
                pageSize: SNAPSHOT_PAGE_SIZE,
                ...(beforeOrdinal !== undefined ? { beforeOrdinal } : {}),
              },
              options.requestTimeoutMs,
            )
            .pipe(
              Effect.mapError((cause) =>
                protocolError(`Failed to read Kimi turns: ${cause.message}`, cause),
              ),
            );
          if (page.turns.length === 0) break;
          collected.unshift(...page.turns);
          if (!page.has_more) break;
          const earliest = page.turns[0]!.ordinal;
          if (beforeOrdinal !== undefined && earliest >= beforeOrdinal) break;
          beforeOrdinal = earliest;
        }
        for (const t of collected) {
          nativeTurnsById.set(t.turn_id, { turnId: t.turn_id, ordinal: t.ordinal });
        }
        return collected;
      });

      const buildSnapshotFromServer = Effect.fnUntraced(function* (
        targetThread: OrchestrationV2ProviderThread,
        sessionId: string,
      ): Effect.fn.Return<
        ProviderAdapter.ProviderAdapterV2ThreadSnapshot,
        ProviderAdapter.ProviderAdapterV2Error
      > {
        const turns = yield* readAllServerTurns(sessionId);
        const fallbackTime = yield* DateTime.now;
        const appThreadId = targetThread.appThreadId ?? input.threadId;
        const messages: Array<OrchestrationV2ConversationMessage> = [];
        const reasoningMessageIds: Array<MessageId> = [];

        for (const turn of turns) {
          const turnTime = parseIsoOrFallback(turn.started_at, fallbackTime);
          for (const item of turn.items) {
            const itemTime = parseIsoOrFallback(item.created_at, turnTime);
            const messageId = idAllocator.derive.messageFromProviderItem({
              driver: KIMI_PROVIDER,
              nativeItemId: itemIdentityForTurn(targetThread.id, turn.turn_id, item.item_id),
            });
            if (item.type === "user_message") {
              messages.push({
                id: messageId,
                threadId: appThreadId,
                runId: null,
                nodeId: null,
                role: "user",
                text: item.text,
                attachments: [],
                streaming: false,
                createdBy: "user",
                creationSource: "provider",
                createdAt: itemTime,
                updatedAt: itemTime,
              });
            } else if (item.type === "assistant_message") {
              messages.push({
                id: messageId,
                threadId: appThreadId,
                runId: null,
                nodeId: null,
                role: "assistant",
                text: item.text,
                attachments: [],
                streaming: item.status === "running",
                createdBy: "agent",
                creationSource: "provider",
                createdAt: itemTime,
                updatedAt: itemTime,
              });
            } else if (item.type === "reasoning") {
              reasoningMessageIds.push(messageId);
              messages.push({
                id: messageId,
                threadId: appThreadId,
                runId: null,
                nodeId: null,
                role: "assistant",
                text: item.text,
                attachments: [],
                streaming: item.status === "running",
                createdBy: "agent",
                creationSource: "provider",
                createdAt: parseIsoOrFallback(item.started_at, itemTime),
                updatedAt: itemTime,
              });
            }
          }
        }

        const latestTurn = turns.at(-1);
        const updatedThread: OrchestrationV2ProviderThread =
          latestTurn !== undefined
            ? {
                ...targetThread,
                nativeConversationHeadRef: nativeRef(
                  latestTurn.turn_id,
                  "strong",
                  latestTurn.ordinal,
                ),
                updatedAt: fallbackTime,
              }
            : targetThread;

        return {
          providerThread: updatedThread,
          messages,
          ...(reasoningMessageIds.length > 0 ? { reasoningMessageIds } : {}),
          runtimeRequests: [...pendingRequests.values()].map((entry) => entry.request),
        };
      });

      const validateAttachedThread = (candidate: OrchestrationV2ProviderThread): boolean =>
        thread !== undefined &&
        currentSessionId !== undefined &&
        candidate.driver === KIMI_PROVIDER &&
        candidate.providerInstanceId === options.instanceId &&
        candidate.appThreadId === thread.appThreadId &&
        candidate.nativeThreadRef?.nativeId === currentSessionId;

      const startTurnInternal = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
        compact = false,
      ) {
        if (!validateAttachedThread(turnInput.providerThread) || broken || closed) {
          return yield* protocolError("Kimi Code thread is not attached to this session");
        }
        if (activeTurn !== undefined) {
          return yield* protocolError(
            "Kimi Code already has an active turn; wait for it to finish or steer it",
            undefined,
            "previous_turn_active",
          );
        }
        const sessionId = currentSessionId!;

        const turnCwd = turnInput.runtimePolicy.cwd ?? cwd;
        const { mcpAvailable, mcpSession: liveMcpSession } = yield* syncMcpServersForThread(
          turnInput.threadId,
          turnCwd,
        );

        const desired = yield* syncProfileIfNeeded(
          sessionId,
          turnInput.modelSelection,
          turnInput.runtimePolicy,
        );

        let promptContent: ReadonlyArray<KimiMessageContentInput> | undefined;
        let compactInstruction: string | undefined;
        let sentRuntimeInstructionsThisTurn = false;
        let sentOrchestrationInstructionsThisTurn = false;

        if (compact) {
          const customText = turnInput.message.text.trim();
          const stripped = customText.replace(/^\/compact\b/i, "").trim();
          compactInstruction = stripped.length > 0 ? stripped : undefined;
        } else {
          const prefixBlocks: Array<string> = [];
          if (!runtimeInstructionsSent) {
            prefixBlocks.push(
              buildRuntimeInstructions({
                agentFeedback: mcpAvailable ? (turnInput.agentFeedback ?? "off") : "off",
                harness: "Kimi Code",
                model: desired.requestedModel ?? appliedModel,
                reasoningEffort: desired.thinking,
                runtimePolicy: turnInput.runtimePolicy,
              }),
            );
            sentRuntimeInstructionsThisTurn = true;
          }
          if (!orchestrationInstructionsSent && mcpAvailable) {
            const orchestrationInstructions = t3OrchestrationSystemPrompt(
              mcpAvailable,
              liveMcpSession?.capabilities?.has("device") === true,
            );
            if (orchestrationInstructions !== undefined && orchestrationInstructions.length > 0) {
              prefixBlocks.push(orchestrationInstructions);
              sentOrchestrationInstructionsThisTurn = true;
            }
          }
          const appContextText = formatAppContextNotes(turnInput.appContext, seenAppContext);
          if (appContextText.length > 0) {
            prefixBlocks.push(appContextText);
          }
          promptContent = yield* formatPromptContent({
            message: turnInput.message,
            prefixBlocks,
          });
        }

        const startedAt = yield* DateTime.now;
        const localKey = `turn-${++turnCounter}`;
        const providerTurn: OrchestrationV2ProviderTurn = {
          id: idAllocator.derive.providerTurn({
            driver: KIMI_PROVIDER,
            nativeTurnId: `${options.instanceId}:${sessionId}:${localKey}`,
          }),
          providerThreadId: turnInput.providerThread.id,
          nodeId: turnInput.rootNodeId,
          runAttemptId: turnInput.attemptId,
          nativeTurnRef: nativeRef(localKey, "weak"),
          ordinal: turnInput.providerTurnOrdinal,
          status: "running",
          startedAt,
          completedAt: null,
        };

        const turn: ActiveKimiTurn = {
          input: turnInput,
          providerTurn,
          localKey,
          additionalNativeTurnIds: new Set(),
          ordinals: new Map(),
          startedAtMap: new Map(),
          nextOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
          streamItems: new Map(),
          dirtyStreamItems: new Set(),
          toolCalls: new Map(),
          dirtyToolCalls: new Set(),
          retries: [],
          pendingSteerMessageIds: [],
          done: yield* Deferred.make<void>(),
          cumulativeInputTokens: 0,
          cumulativeOutputTokens: 0,
          cumulativeCachedTokens: 0,
          cumulativeCacheCreationTokens: 0,
          emittedCompactionItem: false,
          flushScheduled: false,
          interruptRequested: false,
          compact,
          settled: false,
        };

        yield* eventPermit.withPermits(1)(
          Effect.gen(function* () {
            thread = turnInput.providerThread;
            activeTurn = turn;
            yield* emit({
              type: "provider_turn.updated",
              driver: KIMI_PROVIDER,
              threadId: turnInput.threadId,
              providerTurn,
            });
            yield* updateThread({
              status: "active",
              firstRunOrdinal: thread.firstRunOrdinal ?? turnInput.runOrdinal,
              lastRunOrdinal: turnInput.runOrdinal,
            });
            yield* updateSession("running");
          }),
        );

        if (compact) {
          yield* serverClient
            .compactSession(
              sessionId,
              compactInstruction !== undefined ? { instruction: compactInstruction } : undefined,
              options.requestTimeoutMs,
            )
            .pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  runtimeInstructionsSent = false;
                  orchestrationInstructionsSent = false;
                }),
              ),
              Effect.mapError((cause) =>
                protocolError(`Failed to compact Kimi session: ${cause.message}`, cause),
              ),
              Effect.onError((cause) => {
                const squashed = Cause.squash(cause);
                const detail =
                  squashed instanceof Error && squashed.message
                    ? squashed.message
                    : "Kimi Code could not compact the session.";
                return eventPermit.withPermits(1)(finishTurn(turn, "failed", detail, "reusable"));
              }),
            );

          // If the server compacted synchronously without emitting a WS system turn, settle cleanly.
          yield* Effect.sleep(COMPACT_SYNC_GRACE_INTERVAL).pipe(
            Effect.andThen(
              eventPermit.withPermits(1)(
                Effect.gen(function* () {
                  if (closed || activeTurn !== turn || turn.settled) return;
                  if (turn.nativeTurnId !== undefined) return;
                  if (!turn.emittedCompactionItem) {
                    yield* emitCompactionItem(turn, {
                      item_id: `compact-${localKey}`,
                      status: "ended",
                      outcome: "completed",
                      trigger: "manual",
                    });
                  }
                  yield* finishTurn(turn, "completed");
                }),
              ),
            ),
            Effect.forkIn(scope),
          );
          return;
        }

        const promptId = `n1-${input.providerSessionId}-p${++promptCounter}`;
        yield* serverClient
          .submitPrompt(
            sessionId,
            {
              promptId,
              content: promptContent!,
            },
            options.requestTimeoutMs,
          )
          .pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (sentRuntimeInstructionsThisTurn) {
                  runtimeInstructionsSent = true;
                }
                if (sentOrchestrationInstructionsThisTurn) {
                  orchestrationInstructionsSent = true;
                }
              }),
            ),
            Effect.mapError((cause) =>
              protocolError(`Failed to submit Kimi prompt: ${cause.message}`, cause),
            ),
            Effect.onError((cause) => {
              const squashed = Cause.squash(cause);
              const detail =
                squashed instanceof Error && squashed.message
                  ? squashed.message
                  : "Kimi Code could not start the turn.";
              return eventPermit.withPermits(1)(finishTurn(turn, "failed", detail, "reusable"));
            }),
          );
      });

      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: options.instanceId,
        driver: KIMI_PROVIDER,
        providerSessionId: input.providerSessionId,
        get providerSession() {
          return sessionEntity;
        },
        events: Stream.fromQueue(events),
        backgroundTasksEndWithProcess: true,
        hasPendingBackgroundWork: Effect.sync(
          () => activeSubagents.size > 0 || backgroundTasks.size > 0,
        ),
        getModelContextWindow,

        ensureThread: Effect.fn("KimiAdapterV2.ensureThread")(
          function* (args) {
            if (activeTurn !== undefined) {
              return yield* protocolError("Cannot change Kimi Code thread while a turn is active");
            }
            const existing = args.existingProviderThread;
            if (
              existing !== undefined &&
              (existing.driver !== KIMI_PROVIDER ||
                existing.providerInstanceId !== options.instanceId)
            ) {
              return yield* protocolError("Kimi Code thread belongs to another provider instance");
            }

            const targetCwd = args.runtimePolicy.cwd ?? cwd;
            const requestedNativeId =
              args.forceNewNativeThread === true
                ? undefined
                : (existing?.nativeThreadRef?.nativeId ?? input.initialNativeThreadId);

            if (
              thread !== undefined &&
              currentSessionId !== undefined &&
              thread.appThreadId === args.threadId &&
              (requestedNativeId === undefined || requestedNativeId === currentSessionId)
            ) {
              yield* syncMcpServersForThread(args.threadId, targetCwd);
              return thread;
            }

            let sessionId: string;
            if (requestedNativeId !== undefined) {
              yield* syncMcpServersForThread(args.threadId, targetCwd);
              const existingSession = yield* serverClient
                .getSession(requestedNativeId, options.requestTimeoutMs)
                .pipe(
                  Effect.mapError((cause) =>
                    protocolError(
                      `Failed to load Kimi session ${requestedNativeId}: ${cause.message}`,
                      cause,
                    ),
                  ),
                );
              sessionId = existingSession.id;
              appliedSessionTitle = existingSession.title;
              yield* syncProfileIfNeeded(sessionId, args.modelSelection, args.runtimePolicy);
              yield* attachSessionStream(sessionId);
            } else {
              yield* syncMcpServersForThread(args.threadId, targetCwd);
              const workspaceId = yield* resolveWorkspaceId(targetCwd);
              const desired = yield* buildDesiredAgentConfig(
                args.modelSelection,
                args.runtimePolicy,
              );
              lastRuntimePolicy = args.runtimePolicy;

              const created = yield* serverClient
                .createSession(
                  {
                    ...(workspaceId !== undefined ? { workspaceId } : { workspaceRoot: targetCwd }),
                    ...(args.title?.trim() ? { title: args.title.trim() } : {}),
                    agentConfig: desired.config,
                  },
                  options.requestTimeoutMs,
                )
                .pipe(
                  Effect.mapError((cause) =>
                    protocolError(`Failed to create Kimi session: ${cause.message}`, cause),
                  ),
                );
              sessionId = created.id;
              appliedSessionTitle = created.title;
              appliedModel = desired.requestedModel;
              appliedThinking = desired.thinking;
              appliedPermissionMode = desired.permissionMode;
              appliedPlanMode = desired.planMode;
              appliedProfileRevision = undefined;
              runtimeInstructionsSent = false;
              orchestrationInstructionsSent = false;
              yield* attachSessionStream(sessionId);
            }

            const createdAt = yield* DateTime.now;
            thread =
              existing !== undefined
                ? {
                    ...existing,
                    providerSessionId: input.providerSessionId,
                    nativeThreadRef: nativeRef(sessionId),
                    status: "idle",
                    updatedAt: createdAt,
                  }
                : {
                    id: idAllocator.derive.providerThread({
                      driver: KIMI_PROVIDER,
                      providerInstanceId: options.instanceId,
                      nativeThreadId: sessionId,
                    }),
                    driver: KIMI_PROVIDER,
                    providerInstanceId: options.instanceId,
                    providerSessionId: input.providerSessionId,
                    appThreadId: args.threadId,
                    ownerNodeId: null,
                    nativeThreadRef: nativeRef(sessionId),
                    nativeConversationHeadRef: null,
                    status: "idle",
                    firstRunOrdinal: null,
                    lastRunOrdinal: null,
                    handoffIds: [],
                    forkedFrom: null,
                    createdAt,
                    updatedAt: createdAt,
                  };

            yield* emit({
              type: "provider_thread.updated",
              driver: KIMI_PROVIDER,
              providerThread: thread,
            });
            return thread;
          },
          (effect, args) =>
            effect.pipe(
              commands.withPermits(1),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterEnsureThreadError({
                    driver: KIMI_PROVIDER,
                    threadId: args.threadId,
                    cause,
                  }),
              ),
            ),
        ),

        resumeThread: Effect.fn("KimiAdapterV2.resumeThread")(
          function* (args) {
            if (activeTurn !== undefined) {
              return yield* protocolError("Cannot resume Kimi Code thread while a turn is active");
            }
            const nativeSessionId = args.providerThread.nativeThreadRef?.nativeId;
            if (nativeSessionId === undefined || nativeSessionId === null) {
              return yield* protocolError(
                "Kimi Code thread cannot be resumed because it has no native session ID",
              );
            }
            const remoteSession = yield* serverClient
              .getSession(nativeSessionId, options.requestTimeoutMs)
              .pipe(
                Effect.mapError((cause) =>
                  protocolError(
                    `Failed to verify Kimi session ${nativeSessionId}: ${cause.message}`,
                    cause,
                  ),
                ),
              );
            appliedSessionTitle = remoteSession.title;
            appliedProfileRevision = undefined;
            if (args.modelSelection !== undefined || args.runtimePolicy !== undefined) {
              yield* syncProfileIfNeeded(
                remoteSession.id,
                args.modelSelection ?? input.modelSelection,
                args.runtimePolicy ?? input.runtimePolicy,
              );
            }
            yield* attachSessionStream(remoteSession.id);
            const resumedAt = yield* DateTime.now;
            thread = {
              ...args.providerThread,
              appThreadId: args.threadId ?? args.providerThread.appThreadId ?? input.threadId,
              providerSessionId: input.providerSessionId,
              nativeThreadRef: nativeRef(remoteSession.id),
              status: "idle",
              updatedAt: resumedAt,
            };
            runtimeInstructionsSent = true;
            // Reset so a resumed session whose initial turn missed MCP (or resumed after restart)
            // re-injects orchestration instructions once MCP is confirmed active.
            orchestrationInstructionsSent = false;
            yield* emit({
              type: "provider_thread.updated",
              driver: KIMI_PROVIDER,
              providerThread: thread,
            });
            return thread;
          },
          (effect, args) =>
            effect.pipe(
              commands.withPermits(1),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterResumeThreadError({
                    driver: KIMI_PROVIDER,
                    providerSessionId: input.providerSessionId,
                    providerThreadId: args.providerThread.id,
                    cause,
                  }),
              ),
            ),
        ),

        forkThread: Effect.fn("KimiAdapterV2.forkThread")(
          function* (forkInput) {
            if (activeTurn !== undefined) {
              return yield* protocolError("Cannot fork Kimi Code thread while a turn is active");
            }
            const source = forkInput.sourceProviderThread;
            const sourceNativeId = source.nativeThreadRef?.nativeId;
            if (sourceNativeId === undefined || sourceNativeId === null) {
              return yield* protocolError("Kimi Code fork source has no native session ID");
            }

            let turnIndex: number | undefined;
            if (forkInput.providerTurnId !== undefined) {
              const cached = providerTurnIdToNativeTurn.get(forkInput.providerTurnId);
              if (cached !== undefined) {
                turnIndex = cached.ordinal;
              } else {
                const selectedTurn = forkInput.sourceProviderTurns?.find(
                  (candidate) => candidate.id === forkInput.providerTurnId,
                );
                if (selectedTurn?.nativeTurnRef?.ordinal !== undefined) {
                  turnIndex = selectedTurn.nativeTurnRef.ordinal;
                } else if (selectedTurn?.nativeTurnRef?.nativeId) {
                  const serverTurns = yield* readAllServerTurns(sourceNativeId);
                  const found = serverTurns.find(
                    (candidate) => candidate.turn_id === selectedTurn.nativeTurnRef?.nativeId,
                  );
                  if (found !== undefined) {
                    turnIndex = found.ordinal;
                  }
                }
              }
            }

            const forkedSession = yield* serverClient
              .forkSession(
                sourceNativeId,
                turnIndex !== undefined ? { turnIndex } : undefined,
                options.requestTimeoutMs,
              )
              .pipe(
                Effect.mapError((cause) =>
                  protocolError(`Failed to fork Kimi session: ${cause.message}`, cause),
                ),
              );

            appliedSessionTitle = forkedSession.title;
            appliedProfileRevision = undefined;
            if (forkInput.modelSelection !== undefined || forkInput.runtimePolicy !== undefined) {
              yield* syncProfileIfNeeded(
                forkedSession.id,
                forkInput.modelSelection ?? input.modelSelection,
                forkInput.runtimePolicy ?? input.runtimePolicy,
              );
            }
            yield* attachSessionStream(forkedSession.id);

            const forkedAt = yield* DateTime.now;
            const forkedThread: OrchestrationV2ProviderThread = {
              id: idAllocator.derive.providerThread({
                driver: KIMI_PROVIDER,
                providerInstanceId: options.instanceId,
                nativeThreadId: forkedSession.id,
              }),
              driver: KIMI_PROVIDER,
              providerInstanceId: options.instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: forkInput.targetThreadId,
              ownerNodeId: forkInput.ownerNodeId ?? null,
              nativeThreadRef: nativeRef(forkedSession.id),
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: {
                providerThreadId: source.id,
                ...(forkInput.providerTurnId !== undefined
                  ? { providerTurnId: forkInput.providerTurnId }
                  : {}),
              },
              createdAt: forkedAt,
              updatedAt: forkedAt,
            };
            thread = forkedThread;
            runtimeInstructionsSent = false;
            orchestrationInstructionsSent = false;
            yield* emit({
              type: "provider_thread.updated",
              driver: KIMI_PROVIDER,
              providerThread: forkedThread,
            });
            return forkedThread;
          },
          (effect, forkInput) =>
            effect.pipe(
              commands.withPermits(1),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterForkThreadError({
                    driver: KIMI_PROVIDER,
                    providerThreadId: forkInput.sourceProviderThread.id,
                    cause,
                  }),
              ),
            ),
        ),

        unloadThread: Effect.fn("KimiAdapterV2.unloadThread")(
          function* (unloadInput) {
            if (thread === undefined || unloadInput.providerThread.id !== thread.id) {
              return;
            }
            const sessionId = currentSessionId;
            yield* detachActiveStream();
            if (unloadInput.archive === true && sessionId !== undefined && !broken && !closed) {
              yield* serverClient
                .archiveSession(sessionId, options.requestTimeoutMs)
                .pipe(
                  Effect.mapError((cause) =>
                    protocolError(
                      `Failed to archive Kimi session ${sessionId}: ${cause.message}`,
                      cause,
                    ),
                  ),
                );
            }
            thread = undefined;
            appliedProfileRevision = undefined;
            runtimeInstructionsSent = false;
            orchestrationInstructionsSent = false;
          },
          (effect) => effect.pipe(commands.withPermits(1)),
        ),

        applyModelSelection: Effect.fn("KimiAdapterV2.applyModelSelection")(
          function* (args) {
            if (!validateAttachedThread(args.providerThread) || broken || closed) {
              return;
            }
            yield* syncProfileIfNeeded(currentSessionId!, args.modelSelection);
          },
          (effect) => effect.pipe(commands.withPermits(1)),
        ),

        applyThreadTitle: Effect.fn("KimiAdapterV2.applyThreadTitle")(
          function* (args) {
            if (!validateAttachedThread(args.providerThread) || broken || closed) {
              return;
            }
            const trimmedTitle = args.title.trim();
            if (trimmedTitle.length === 0 || trimmedTitle === appliedSessionTitle) {
              return;
            }
            const result = yield* serverClient
              .updateSessionProfile(
                currentSessionId!,
                { title: trimmedTitle },
                options.requestTimeoutMs,
              )
              .pipe(
                Effect.mapError((cause) =>
                  protocolError(`Failed to update Kimi session title: ${cause.message}`, cause),
                ),
              );
            appliedSessionTitle = result.session.title;
            yield* applyAgentState(result.agent);
          },
          (effect) => effect.pipe(commands.withPermits(1)),
        ),

        startTurn: (args) =>
          startTurnInternal(args, false).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: KIMI_PROVIDER,
                  threadId: args.threadId,
                  providerThreadId: args.providerThread.id,
                  runId: args.runId,
                  cause,
                }),
            ),
          ),

        compactThread: (args) =>
          startTurnInternal(args, true).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: KIMI_PROVIDER,
                  threadId: args.threadId,
                  providerThreadId: args.providerThread.id,
                  runId: args.runId,
                  cause,
                }),
            ),
          ),

        steerTurn: Effect.fn("KimiAdapterV2.steerTurn")(
          function* (args) {
            const turn = activeTurn;
            if (
              turn === undefined ||
              turn.providerTurn.id !== args.providerTurnId ||
              !validateAttachedThread(args.providerThread) ||
              turn.compact ||
              closed ||
              broken
            ) {
              return yield* protocolError("This Kimi Code turn cannot be steered");
            }
            const sessionId = currentSessionId!;
            if (args.modelSelection !== undefined) {
              yield* syncProfileIfNeeded(sessionId, args.modelSelection);
            }
            const appContextText = formatAppContextNotes(args.appContext, seenAppContext);
            const content = yield* formatPromptContent({
              message: args.message,
              ...(appContextText.length > 0 ? { prefixBlocks: [appContextText] } : {}),
            });
            const promptId = `n1-${input.providerSessionId}-s${++promptCounter}`;
            yield* serverClient
              .steerSession(sessionId, { promptId, content }, options.requestTimeoutMs)
              .pipe(
                Effect.mapError((cause) =>
                  protocolError(`Failed to steer Kimi turn: ${cause.message}`, cause),
                ),
              );
            yield* eventPermit.withPermits(1)(
              Effect.gen(function* () {
                if (activeTurn !== turn || turn.settled) return;
                turn.pendingSteerMessageIds.push(args.message.messageId);
                yield* emit({
                  type: "steer.updated",
                  driver: KIMI_PROVIDER,
                  threadId: args.threadId,
                  runId: args.runId,
                  messageId: args.message.messageId,
                  status: "pending",
                });
              }),
            );
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterSteerRunError({
                    driver: KIMI_PROVIDER,
                    providerThreadId: args.providerThread.id,
                    providerTurnId: args.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),

        interruptTurn: Effect.fn("KimiAdapterV2.interruptTurn")(
          function* (args) {
            const turn = activeTurn;
            if (turn === undefined && args.requestRuntimeRestart === true) {
              return;
            }
            if (
              turn === undefined ||
              turn.providerTurn.id !== args.providerTurnId ||
              !validateAttachedThread(args.providerThread)
            ) {
              return yield* protocolError("This Kimi Code turn is no longer active");
            }
            turn.interruptRequested = true;
            yield* serverClient
              .cancelSession(
                currentSessionId!,
                { includeBackground: true },
                options.requestTimeoutMs,
              )
              .pipe(
                Effect.mapError((cause) =>
                  protocolError(`Failed to interrupt Kimi turn: ${cause.message}`, cause),
                ),
              );
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterInterruptError({
                    driver: KIMI_PROVIDER,
                    providerThreadId: args.providerThread.id,
                    providerTurnId: args.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),

        respondToRuntimeRequest: Effect.fn("KimiAdapterV2.respondToRuntimeRequest")(
          function* (responseInput) {
            const entry = pendingRequests.get(responseInput.requestId);
            if (entry === undefined) {
              return yield* protocolError(
                `Kimi Code runtime request ${responseInput.requestId} is no longer pending`,
              );
            }
            if (currentSessionId === undefined || closed || broken) {
              return yield* protocolError(
                `Kimi Code session is closed and cannot answer request ${responseInput.requestId}`,
              );
            }

            const payload =
              entry.kind === "user_input"
                ? buildKimiQuestionResponsePayload({
                    request: entry.interaction.request,
                    answers: responseInput.answers,
                    decision: responseInput.decision,
                  })
                : buildKimiApprovalResponsePayload({
                    decision: responseInput.decision,
                    feedback: responseInput.feedback,
                  });

            yield* serverClient
              .answerInteraction(
                currentSessionId,
                entry.nativeInteractionId,
                payload,
                options.requestTimeoutMs,
              )
              .pipe(
                Effect.mapError((cause) =>
                  protocolError(`Failed to answer Kimi interaction: ${cause.message}`, cause),
                ),
              );

            yield* eventPermit.withPermits(1)(
              resolvePendingRequest(entry, "resolved", {
                ...(responseInput.decision !== undefined
                  ? { decision: responseInput.decision }
                  : {}),
                ...(responseInput.feedback !== undefined
                  ? { feedback: responseInput.feedback }
                  : {}),
                ...(responseInput.answers !== undefined ? { answers: responseInput.answers } : {}),
              }),
            );
          },
          (effect, responseInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                    driver: KIMI_PROVIDER,
                    requestId: responseInput.requestId,
                    cause,
                  }),
              ),
            ),
        ),

        readThreadSnapshot: Effect.fn("KimiAdapterV2.readThreadSnapshot")(
          function* (snapshotInput) {
            const sessionId = snapshotInput.providerThread.nativeThreadRef?.nativeId;
            if (sessionId === undefined || sessionId === null) {
              return yield* protocolError("Kimi Code thread has no native session ID");
            }
            return yield* buildSnapshotFromServer(snapshotInput.providerThread, sessionId);
          },
          (effect, snapshotInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                    driver: KIMI_PROVIDER,
                    providerThreadId: snapshotInput.providerThread.id,
                    cause,
                  }),
              ),
            ),
        ),

        rollbackThread: Effect.fn("KimiAdapterV2.rollbackThread")(
          function* (rollbackInput) {
            if (activeTurn !== undefined) {
              return yield* protocolError(
                "Cannot roll back Kimi Code thread while a turn is active",
              );
            }
            if (!validateAttachedThread(rollbackInput.providerThread) || broken || closed) {
              return yield* protocolError("Kimi Code thread is not attached to this session");
            }
            const sessionId = currentSessionId!;
            const turns = yield* readAllServerTurns(sessionId);

            let undoFromTurnId: string | undefined;
            if (rollbackInput.target.type === "thread_start") {
              undoFromTurnId = turns[0]?.turn_id;
            } else {
              const targetTurn = rollbackInput.target.providerTurn;
              const mapped = providerTurnIdToNativeTurn.get(targetTurn.id);
              const targetNativeId =
                mapped?.turnId ??
                (targetTurn.nativeTurnRef?.strength === "strong"
                  ? (targetTurn.nativeTurnRef.nativeId ?? undefined)
                  : undefined);
              const targetOrdinal = mapped?.ordinal ?? targetTurn.nativeTurnRef?.ordinal;

              let targetIndex =
                targetNativeId !== undefined
                  ? turns.findIndex((candidate) => candidate.turn_id === targetNativeId)
                  : -1;
              if (targetIndex === -1 && targetOrdinal !== undefined) {
                targetIndex = turns.findIndex((candidate) => candidate.ordinal === targetOrdinal);
              }
              if (targetIndex === -1) {
                return yield* protocolError(
                  `Kimi Code rollback target turn ${targetTurn.ordinal} was not found in session history`,
                );
              }
              undoFromTurnId = turns[targetIndex + 1]?.turn_id;
            }

            if (undoFromTurnId !== undefined) {
              const result = yield* serverClient
                .undoSession(sessionId, { turnId: undoFromTurnId }, options.requestTimeoutMs)
                .pipe(
                  Effect.mapError((cause) =>
                    protocolError(`Kimi Code undo failed: ${cause.message}`, cause),
                  ),
                );
              for (const removedId of result.removed_turn_ids) {
                nativeTurnsById.delete(removedId);
              }
            }

            return yield* buildSnapshotFromServer(thread!, sessionId);
          },
          (effect, rollbackInput) =>
            effect.pipe(
              commands.withPermits(1),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRollbackThreadError({
                    driver: KIMI_PROVIDER,
                    providerThreadId: rollbackInput.providerThread.id,
                    checkpointId: rollbackInput.target.checkpointId,
                    cause,
                  }),
              ),
            ),
        ),
      };

      return runtime;
    }),
  });
});

export type KimiAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost;

export const KimiAdapterV2Driver: ProviderAdapterDriver<KimiSettings, KimiAdapterV2DriverEnv> = {
  driverKind: KIMI_PROVIDER,
  configSchema: KimiSettings,
  defaultConfig: (): KimiSettings => DEFAULT_KIMI_SETTINGS,
  create: Effect.fn("KimiAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<KimiSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      return yield* makeKimiAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: KIMI_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create Kimi Code adapter.",
              cause,
            }),
        ),
      ),
  ),
};
