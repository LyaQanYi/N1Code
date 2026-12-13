import {
  mcpServerVariableRecord,
  ProviderDriverKind,
  type MessageId,
  type ModelSelection,
  type NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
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
import { expandHomePath } from "@n1code/provider-core/server/pathExpansion";
import * as ProviderAdapter from "@n1code/provider-core/server/ProviderAdapter";
import type * as ProviderEventLoggers from "@n1code/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@n1code/provider-core/server/ProviderHost";
import { buildRuntimeInstructions } from "@n1code/provider-core/server/runtimeInstructions";
import { turnScopedSelectionTransition } from "@n1code/provider-core/server/selectionTransition";
import { subagentThreadTitle } from "@n1code/provider-core/server/subagentProjection";
import * as HostProcess from "@n1code/shared/HostProcess";
import { imageMimeTypeFromBytes } from "@n1code/shared/image";
import { getModelSelectionStringOptionValue } from "@n1code/shared/model";
import { formatDuration } from "@n1code/shared/orchestrationTiming";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  QODER_DEFAULT_MODEL,
  QoderSettings,
  resolveQoderAuthPayload,
  resolveQoderBinaryPath,
  resolveQoderBrand,
  resolveQoderConfigDir,
} from "../settings.ts";
import {
  makeQoderDaemonClient,
  type QoderDaemonClient,
  type QoderDaemonError,
  type QoderDaemonSession,
  type QoderDaemonSpawnOptions,
  type QoderDaemonTimeoutError,
} from "./daemonClient.ts";
import {
  buildQoderAskUserQuestionControlResponse,
  buildQoderPermissionControlResponse,
  extractQoderProposedPlan,
  extractQoderTodoSteps,
  extractQoderToolResultInfo,
  extractQoderUserInputQuestions,
  isQoderAskUserQuestionTool,
  isQoderExitPlanModeTool,
  isQoderSubagentTool,
  isQoderTodoWriteTool,
  qoderApprovalPresentation,
  qoderToolPresentation,
} from "./itemPresentation.ts";
import {
  qoderModelCapabilities,
  resolveQoderContextWindow,
  resolveQoderReasoningEffort,
} from "./modelCatalog.ts";
import {
  buildQoderSessionWorkerArgs,
  encodeQoderJsonLine,
  parseCanUseToolRequest,
  parseIncomingControlRequest,
  parseQoderSdkPermissionMode,
  qoderRecordArray,
  qoderRecordBoolean,
  qoderRecordField,
  qoderRecordNonEmptyString,
  qoderRecordNumber,
  qoderRecordObject,
  qoderRecordString,
  qoderSdkToCliPermissionMode,
  resolveQoderLaunchArgs,
  runtimeModeToQoderSdkPermissionMode,
  type QoderCanUseToolRequest,
  type QoderModelInfo,
  type QoderRecord,
  type QoderSdkPermissionMode,
  type QoderUserContent,
} from "./protocol.ts";

export const QODER_PROVIDER = ProviderDriverKind.make("qoder");

const DEFAULT_QODER_SETTINGS = Schema.decodeSync(QoderSettings)({});
const STREAM_FLUSH_INTERVAL = Duration.millis(50);
const DEFAULT_SESSION_CLOSE_TIMEOUT_MS = 1_500;

const decodeRecordJsonOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

export const QoderProviderCapabilitiesV2 = {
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
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: false,
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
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
    emitsProposedPlan: true,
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
    nativeTurnIds: "weak",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
} satisfies OrchestrationV2ProviderCapabilities;

export interface QoderAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: QoderSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly modelCatalog?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  readonly nativeEventLogger?: ProviderEventLoggers.EventNdjsonLogger;
  readonly requestTimeoutMs?: number;
  readonly createDaemonClient?: (
    options: QoderDaemonSpawnOptions,
  ) => Effect.Effect<QoderDaemonClient, QoderDaemonError | QoderDaemonTimeoutError, Scope.Scope>;
}

interface QoderStreamBlockState {
  readonly index: number;
  readonly nativeItemId: string;
  readonly kind: "text" | "thinking";
  text: string;
  completed: boolean;
  published: boolean;
  readonly startedAt: DateTime.Utc;
}

interface QoderToolCallState {
  readonly toolUseId: string;
  toolName: string;
  input: unknown;
  partialJson: string;
  output?: unknown;
  outputText: string;
  exitCode?: number | undefined;
  displayName?: string | undefined;
  diffStr?: string | undefined;
  isError: boolean;
  status: OrchestrationV2TurnItemStatus;
  readonly startedAt: DateTime.Utc;
  completedAt: DateTime.Utc | null;
  hiddenAsDedicatedItem: boolean;
}

interface QoderRetryRow {
  readonly nativeId: string;
  readonly retry: OrchestrationV2ProviderRetry;
  readonly cause: string;
  readonly code: string | undefined;
  readonly startedAt: DateTime.Utc;
  running: boolean;
}

interface QoderSubagentState {
  readonly taskId: string;
  readonly toolUseId?: string | undefined;
  readonly nativeItemId: string;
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

interface QoderPendingRequest {
  readonly kind: "approval" | "user_input";
  readonly canUseTool: QoderCanUseToolRequest;
  request: OrchestrationV2RuntimeRequest;
  node: OrchestrationV2ExecutionNode;
  item: OrchestrationV2TurnItem;
}

interface QoderMessageUsageAccumulator {
  inputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
}

interface ActiveQoderTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  providerTurn: OrchestrationV2ProviderTurn;
  readonly nativeId: string;
  readonly ordinals: Map<string, number>;
  readonly startedAtMap: Map<string, DateTime.Utc>;
  nextOrdinal: number;
  messageSeq: number;
  currentMessageKey: string;
  readonly activeBlocksByIndex: Map<number, QoderStreamBlockState>;
  readonly textBlocksByMessageKey: Map<string, Map<number, QoderStreamBlockState>>;
  readonly dirtyBlocks: Set<QoderStreamBlockState>;
  readonly toolCalls: Map<string, QoderToolCallState>;
  readonly toolIndexMap: Map<number, string>;
  readonly pendingSubagentLaunches: Map<
    string,
    {
      readonly prompt: string;
      readonly title?: string | undefined;
      readonly model?: string | undefined;
    }
  >;
  readonly retries: Array<QoderRetryRow>;
  readonly pendingSteerMessageIds: Array<MessageId>;
  readonly done: Deferred.Deferred<void>;
  currentMessageUsage: QoderMessageUsageAccumulator;
  cumulativeInputTokens: number;
  cumulativeOutputTokens: number;
  cumulativeCachedTokens: number;
  cumulativeCacheCreationTokens: number;
  emittedAssistantText: boolean;
  todoPlanId?: PlanId | undefined;
  proposedPlanId?: PlanId | undefined;
  capturedUserMessageId?: string | undefined;
  flushScheduled: boolean;
  interruptRequested: boolean;
  compact: boolean;
  settled: boolean;
}

function nativeRef(
  nativeId: string,
  strength: "strong" | "weak" = "strong",
): OrchestrationV2ProviderRef {
  return {
    driver: QODER_PROVIDER,
    nativeId,
    strength,
  };
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

const RESERVED_BUILTIN_MCP_NAME = "t3-code";

function buildMcpConfigPayload(mcpSession: McpProviderSession.McpProviderSessionConfig): {
  readonly payload: QoderRecord;
  readonly skippedReservedCount: number;
} {
  const mcpServers: Record<string, QoderRecord> = {};
  let skippedReservedCount = 0;
  for (const server of mcpSession.tools?.servers ?? []) {
    if (server.name.trim() === RESERVED_BUILTIN_MCP_NAME) {
      skippedReservedCount += 1;
      continue;
    }
    if (server.transport.type === "stdio") {
      const env = mcpServerVariableRecord(server.transport.env);
      mcpServers[server.name] = {
        type: "stdio",
        command: server.transport.command,
        args: [...server.transport.args],
        ...(Object.keys(env).length > 0 ? { env } : {}),
      };
    } else {
      const headers = mcpServerVariableRecord(server.transport.headers);
      mcpServers[server.name] = {
        type: "http",
        url: server.transport.url,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };
    }
  }
  // Write the built-in orchestration MCP server last so user configs can never override it.
  mcpServers[RESERVED_BUILTIN_MCP_NAME] = {
    type: "http",
    url: mcpSession.endpoint,
    headers: {
      Authorization: mcpSession.authorizationHeader,
    },
  };
  return { payload: { mcpServers }, skippedReservedCount };
}

function parseUsageAccumulator(
  usage: QoderRecord | undefined,
  previous?: QoderMessageUsageAccumulator,
): QoderMessageUsageAccumulator {
  return {
    inputTokens: nonNegativeInt(usage?.["input_tokens"]) ?? previous?.inputTokens ?? 0,
    cacheCreationTokens:
      nonNegativeInt(usage?.["cache_creation_input_tokens"]) ?? previous?.cacheCreationTokens ?? 0,
    cacheReadTokens:
      nonNegativeInt(usage?.["cache_read_input_tokens"]) ?? previous?.cacheReadTokens ?? 0,
    outputTokens: nonNegativeInt(usage?.["output_tokens"]) ?? previous?.outputTokens ?? 0,
  };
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

function resolveModelSlug(selection: ModelSelection): string {
  const trimmed = selection.model.trim();
  return trimmed.length > 0 ? trimmed : QODER_DEFAULT_MODEL;
}

export const makeQoderAdapterV2 = Effect.fn("makeQoderAdapterV2")(function* (
  options: QoderAdapterV2Options,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const providerHost = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const brand = resolveQoderBrand(options.settings.edition);

  const protocolError = (
    detail: string,
    payload?: unknown,
    reason?: ProviderAdapter.ProviderAdapterFailureReason,
  ) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: QODER_PROVIDER,
      detail,
      ...(reason !== undefined ? { reason } : {}),
      ...(payload !== undefined ? { payload } : {}),
    });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: QODER_PROVIDER,
    getCapabilities: Effect.fn("QoderAdapterV2.getCapabilities")(function () {
      return Effect.succeed(QoderProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("QoderAdapterV2.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("QoderAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) {
      if (!options.settings.enabled) {
        return yield* protocolError(`${brand.displayName} is disabled in N1 Code settings`);
      }

      const resolvedLaunchArgs = resolveQoderLaunchArgs(options.settings.launchArgs);
      if (!resolvedLaunchArgs.ok) {
        return yield* protocolError(resolvedLaunchArgs.message);
      }

      const scope = yield* Effect.scope;
      const cwd = input.runtimePolicy.cwd ?? providerHost.paths.cwd;
      const mcpSession = yield* mcpSessions.read(input.threadId);
      const daemonEnv: NodeJS.ProcessEnv = {
        ...McpProviderSession.withAgentDeviceEnvironment(options.environment, mcpSession),
        T3CODE_THREAD_ID: input.threadId,
      };
      const binaryPath = expandHomePath(resolveQoderBinaryPath(options.settings), homeDirectory);
      const rawConfigDir = resolveQoderConfigDir(options.settings, daemonEnv);
      const configDir =
        rawConfigDir !== undefined ? expandHomePath(rawConfigDir, homeDirectory) : undefined;
      const authPayload = resolveQoderAuthPayload(options.settings.edition, daemonEnv);

      let mcpConfigPath: string | undefined;
      if (mcpSession !== undefined) {
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n1-qoder-mcp-" }).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: QODER_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        );
        const configFile = pathService.join(tempDir, "mcp-config.json");
        const { payload: mcpConfigPayload, skippedReservedCount } =
          buildMcpConfigPayload(mcpSession);
        if (skippedReservedCount > 0) {
          yield* Effect.logWarning(
            "Ignoring user MCP server configured with reserved built-in name.",
            { serverName: RESERVED_BUILTIN_MCP_NAME, skippedCount: skippedReservedCount },
          );
        }
        yield* fileSystem
          .writeFileString(configFile, encodeQoderJsonLine(mcpConfigPayload), {
            mode: 0o600,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterOpenSessionError({
                  driver: QODER_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  cause,
                }),
            ),
          );
        mcpConfigPath = configFile;
      }

      const createClient =
        options.createDaemonClient ??
        ((spawnOptions: QoderDaemonSpawnOptions) =>
          makeQoderDaemonClient(spawnOptions).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          ));

      const daemonClient = yield* createClient({
        binaryPath,
        env: daemonEnv,
        cwd,
        authPayload,
        ...(options.requestTimeoutMs !== undefined
          ? { requestTimeoutMs: options.requestTimeoutMs }
          : {}),
      }).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: QODER_PROVIDER,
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

      const now = yield* DateTime.now;
      let sessionEntity: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: QODER_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd,
        model: resolveModelSlug(input.modelSelection),
        capabilities: QoderProviderCapabilitiesV2,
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
      let workerSession: QoderDaemonSession | undefined;
      let workerPumpFiber: Fiber.Fiber<void, never> | undefined;
      let workerEpoch = 0;
      let thread: OrchestrationV2ProviderThread | undefined;
      let activeTurn: ActiveQoderTurn | undefined;
      let initializedModels: ReadonlyArray<QoderModelInfo> = [];
      let appliedModel: string | undefined;
      let appliedEffort: string | undefined;
      let appliedContextWindow: number | undefined;
      let appliedPermissionMode: QoderSdkPermissionMode | undefined;
      let lastRuntimePolicy = input.runtimePolicy;
      let runtimeInstructionsSent = false;
      let turnCounter = 0;
      const seenAppContext = new Map<string, string>();
      const pendingRequests = new Map<RuntimeRequestId, QoderPendingRequest>();
      const activeSubagents = new Map<string, QoderSubagentState>();
      const turnUserMessageIds = new Map<ProviderTurnId, string>();
      const snapshotMessages: Array<OrchestrationV2ConversationMessage> = [];
      const snapshotMessageIds = new Set<MessageId>();

      const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        Queue.offer(events, event).pipe(Effect.asVoid);

      const upsertSnapshotMessage = (message: OrchestrationV2ConversationMessage) => {
        if (snapshotMessageIds.has(message.id)) {
          const index = snapshotMessages.findIndex((candidate) => candidate.id === message.id);
          if (index >= 0) {
            snapshotMessages[index] = message;
            return;
          }
        }
        snapshotMessageIds.add(message.id);
        snapshotMessages.push(message);
      };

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
          driver: QODER_PROVIDER,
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
          driver: QODER_PROVIDER,
          providerThread: thread,
        });
      });

      const syncPendingBackgroundTasks = Effect.fnUntraced(function* () {
        yield* updateThread({
          pendingBackgroundTasks: [...activeSubagents.values()].map((subagent) => ({
            taskId: subagent.taskId,
            kind: "subagent" as const,
            description: subagent.title,
            ...(subagent.toolUseId !== undefined ? { nativeItemId: subagent.toolUseId } : {}),
          })),
        });
      });

      const lookupModelCapabilities = Effect.fnUntraced(function* (slug: string) {
        const liveModel = initializedModels.find(
          (candidate) => candidate.value === slug || candidate.modelId === slug,
        );
        if (liveModel !== undefined) {
          return qoderModelCapabilities(liveModel);
        }
        const catalog = options.modelCatalog ? yield* options.modelCatalog : [];
        return catalog.find((candidate) => candidate.slug === slug)?.capabilities;
      });

      const getModelContextWindow = (modelSelection: ModelSelection): number | undefined => {
        const selected = getModelSelectionStringOptionValue(modelSelection, "contextWindow");
        if (selected !== undefined) {
          const parsed = Number(selected);
          if (Number.isFinite(parsed) && parsed > 0) return parsed;
        }
        const slug = resolveModelSlug(modelSelection);
        const liveModel = initializedModels.find(
          (candidate) => candidate.value === slug || candidate.modelId === slug,
        );
        return liveModel?.defaultContextWindow ?? liveModel?.maxInputTokens;
      };

      const itemIdentity = (turn: ActiveQoderTurn, nativeId: string) =>
        `${options.instanceId}:${turn.input.providerThread.id}:${turn.nativeId}:${nativeId}`;

      const allocateBaseItem = (turn: ActiveQoderTurn, nativeId: string, time: DateTime.Utc) => {
        if (!turn.ordinals.has(nativeId)) {
          turn.ordinals.set(nativeId, turn.nextOrdinal++);
        }
        if (!turn.startedAtMap.has(nativeId)) {
          turn.startedAtMap.set(nativeId, time);
        }
        const identity = itemIdentity(turn, nativeId);
        return {
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: QODER_PROVIDER,
            nativeItemId: identity,
          }),
          nodeId: idAllocator.derive.nodeFromProviderItem({
            driver: QODER_PROVIDER,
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

      const publishStreamBlock = Effect.fnUntraced(function* (
        turn: ActiveQoderTurn,
        block: QoderStreamBlockState,
      ) {
        const time = yield* DateTime.now;
        const base = allocateBaseItem(turn, block.nativeItemId, block.startedAt);
        const streaming = !block.completed;
        const status: OrchestrationV2TurnItemStatus = streaming ? "running" : "completed";
        const completedAt = streaming ? null : time;
        block.published = true;

        if (block.kind === "text") {
          if (block.text.trim().length > 0) {
            turn.emittedAssistantText = true;
          }
          const messageId = idAllocator.derive.messageFromProviderItem({
            driver: QODER_PROVIDER,
            nativeItemId: itemIdentity(turn, block.nativeItemId),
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
          upsertSnapshotMessage(message);
          yield* emit({ type: "message.updated", driver: QODER_PROVIDER, message });
          yield* emit({
            type: "node.updated",
            driver: QODER_PROVIDER,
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
            driver: QODER_PROVIDER,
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
            driver: QODER_PROVIDER,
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
            driver: QODER_PROVIDER,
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

      const flushDirtyBlocks = Effect.fnUntraced(function* (turn: ActiveQoderTurn) {
        if (turn.dirtyBlocks.size === 0) return;
        const blocks = [...turn.dirtyBlocks];
        turn.dirtyBlocks.clear();
        for (const block of blocks) {
          yield* publishStreamBlock(turn, block);
        }
      });

      const scheduleFlush = Effect.fnUntraced(function* (turn: ActiveQoderTurn) {
        if (turn.flushScheduled) return;
        turn.flushScheduled = true;
        yield* Effect.sleep(STREAM_FLUSH_INTERVAL).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              turn.flushScheduled = false;
              if (closed || activeTurn !== turn || turn.settled) return;
              yield* flushDirtyBlocks(turn);
            }).pipe(eventPermit.withPermits(1)),
          ),
          Effect.forkIn(scope),
        );
      });

      const publishToolCall = Effect.fnUntraced(function* (
        turn: ActiveQoderTurn,
        toolCall: QoderToolCallState,
      ) {
        if (toolCall.hiddenAsDedicatedItem && toolCall.status !== "failed") {
          return;
        }
        const time = yield* DateTime.now;
        const base = allocateBaseItem(turn, `tool:${toolCall.toolUseId}`, toolCall.startedAt);
        const presentation = qoderToolPresentation({
          toolName: toolCall.toolName,
          input: toolCall.input,
          output: toolCall.output,
          outputText: toolCall.outputText,
          status: toolCall.status,
          exitCode: toolCall.exitCode,
          displayName: toolCall.displayName,
          diffStr: toolCall.diffStr,
          isError: toolCall.isError,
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
          driver: QODER_PROVIDER,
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
          driver: QODER_PROVIDER,
          turnItem,
        });
      });

      const emitTodoPlan = Effect.fnUntraced(function* (
        turn: ActiveQoderTurn,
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
              driver: QODER_PROVIDER,
            })
            .pipe(
              Effect.mapError((cause) => protocolError("Cannot allocate Qoder todo plan", cause)),
            ));
        turn.todoPlanId = planId;
        const status = steps.every((step) => step.status === "completed") ? "completed" : "active";
        yield* emit({
          type: "plan.updated",
          driver: QODER_PROVIDER,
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
          driver: QODER_PROVIDER,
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
          driver: QODER_PROVIDER,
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

      const emitProposedPlan = Effect.fnUntraced(function* (
        turn: ActiveQoderTurn,
        nativeKey: string,
        markdown: string,
      ) {
        const time = yield* DateTime.now;
        const base = allocateBaseItem(turn, `proposed-plan:${nativeKey}`, time);
        const planId =
          turn.proposedPlanId ??
          (yield* idAllocator.allocate
            .plan({
              threadId: turn.input.threadId,
              runId: turn.input.runId,
              driver: QODER_PROVIDER,
            })
            .pipe(
              Effect.mapError((cause) =>
                protocolError("Cannot allocate Qoder proposed plan", cause),
              ),
            ));
        turn.proposedPlanId = planId;
        yield* emit({
          type: "plan.updated",
          driver: QODER_PROVIDER,
          plan: {
            id: planId,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: base.nodeId,
            kind: "proposed_plan",
            status: "draft",
            markdown,
          },
        });
        yield* emit({
          type: "node.updated",
          driver: QODER_PROVIDER,
          node: {
            id: base.nodeId,
            threadId: base.threadId,
            runId: base.runId,
            parentNodeId: turn.input.rootNodeId,
            rootNodeId: turn.input.rootNodeId,
            kind: "plan",
            status: "completed",
            countsForRun: false,
            providerThreadId: base.providerThreadId,
            providerTurnId: base.providerTurnId,
            nativeItemRef: base.nativeItemRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: base.startedAt,
            completedAt: time,
          },
        });
        yield* emit({
          type: "turn_item.updated",
          driver: QODER_PROVIDER,
          turnItem: {
            ...base,
            type: "proposed_plan",
            status: "completed",
            title: "Proposed plan",
            completedAt: time,
            planId,
            markdown,
            streaming: false,
          },
        });
      });

      const emitRetryRow = Effect.fnUntraced(function* (
        turn: ActiveQoderTurn,
        row: QoderRetryRow,
        status: "running" | "completed" | "interrupted",
      ) {
        const time = yield* DateTime.now;
        const base = allocateBaseItem(turn, row.nativeId, row.startedAt);
        yield* emit({
          type: "turn_item.updated",
          driver: QODER_PROVIDER,
          turnItem: {
            ...makeProviderRetryTurnItem({
              ...base,
              driver: QODER_PROVIDER,
              nodeId: turn.input.rootNodeId,
              itemOrdinal: base.ordinal,
              failure: makeProviderFailure({
                message:
                  status === "running" && row.retry.retryDelayMs !== null
                    ? `${row.cause}. Retrying in ${formatDuration(row.retry.retryDelayMs)}.`
                    : row.cause,
                code: row.code,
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
        turn: ActiveQoderTurn,
        status: "completed" | "interrupted",
      ) {
        for (const row of turn.retries) {
          if (!row.running) continue;
          row.running = false;
          yield* emitRetryRow(turn, row, status);
        }
      });

      const settlePendingSteers = Effect.fnUntraced(function* (
        turn: ActiveQoderTurn,
        status: "completed" | "cancelled",
      ) {
        if (turn.pendingSteerMessageIds.length === 0) return;
        const ids = turn.pendingSteerMessageIds.splice(0);
        for (const messageId of ids) {
          yield* emit({
            type: "steer.updated",
            driver: QODER_PROVIDER,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            messageId,
            status,
          });
        }
      });

      const resolvePendingRequest = Effect.fnUntraced(function* (
        entry: QoderPendingRequest,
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
            reason: `This ${brand.displayName} request has ended.`,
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
        yield* emit({
          type: "runtime_request.updated",
          driver: QODER_PROVIDER,
          threadId: entry.node.threadId,
          runtimeRequest: entry.request,
        });
        yield* emit({ type: "node.updated", driver: QODER_PROVIDER, node: entry.node });
        yield* emit({ type: "turn_item.updated", driver: QODER_PROVIDER, turnItem: entry.item });
        if (pendingRequests.size === 0 && !closed && !broken) {
          yield* updateSession(activeTurn ? "running" : "ready");
        }
      });

      const publishSubagent = Effect.fnUntraced(function* (
        turn: ActiveQoderTurn,
        state: QoderSubagentState,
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
          driver: QODER_PROVIDER,
          providerInstanceId: options.instanceId,
          providerThreadId: turn.input.providerThread.id,
          childThreadId: null,
          nativeTaskRef,
          prompt: state.prompt,
          title: state.title,
          model: state.model,
          status: state.status,
          result: state.result,
          startedAt: state.startedAt,
          completedAt: state.completedAt,
          updatedAt: time,
        };
        yield* emit({ type: "subagent.updated", driver: QODER_PROVIDER, subagent });
        yield* emit({
          type: "node.updated",
          driver: QODER_PROVIDER,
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
          driver: QODER_PROVIDER,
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
            driver: QODER_PROVIDER,
            providerInstanceId: options.instanceId,
            childThreadId: null,
            prompt: state.prompt,
            ...(state.progress !== undefined ? { progress: state.progress } : {}),
            result: state.result,
          },
        });
      });

      const updateTokenUsage = Effect.fnUntraced(function* (
        turn: ActiveQoderTurn,
        usage: QoderMessageUsageAccumulator,
        usageStatus: "partial" | "complete",
        contextUsageRatio?: number,
      ) {
        const time = yield* DateTime.now;
        const maxTokens =
          appliedContextWindow ?? getModelContextWindow(turn.input.modelSelection) ?? null;
        const promptInput = usage.inputTokens + usage.cacheCreationTokens + usage.cacheReadTokens;
        const computedUsed = promptInput + usage.outputTokens;
        const usedTokens =
          computedUsed > 0
            ? computedUsed
            : contextUsageRatio !== undefined && maxTokens !== null
              ? Math.max(0, Math.round(contextUsageRatio * maxTokens))
              : 0;
        const tokenUsage: OrchestrationV2ProviderTurnTokenUsage = {
          usedTokens,
          maxTokens,
          inputTokens: promptInput,
          cachedInputTokens: usage.cacheReadTokens,
          outputTokens: usage.outputTokens,
          reasoningOutputTokens: 0,
          updatedAt: DateTime.formatIso(time),
        };
        turn.providerTurn = {
          ...turn.providerTurn,
          tokenUsage,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus,
            hasSubagents: activeSubagents.size > 0 || turn.pendingSubagentLaunches.size > 0,
            inputTokens: turn.cumulativeInputTokens + promptInput,
            outputTokens: turn.cumulativeOutputTokens + usage.outputTokens,
            cachedInputTokens: turn.cumulativeCachedTokens + usage.cacheReadTokens,
            ...(turn.cumulativeCacheCreationTokens + usage.cacheCreationTokens > 0
              ? {
                  cacheCreationTokens:
                    turn.cumulativeCacheCreationTokens + usage.cacheCreationTokens,
                }
              : {}),
            reasoningTokens: 0,
          },
        };
        yield* emit({
          type: "provider_turn.updated",
          driver: QODER_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn: turn.providerTurn,
        });
        if (usedTokens > 0 || maxTokens !== null) {
          yield* updateThread({
            contextUsage: {
              usedTokens,
              ...(maxTokens !== null ? { maxTokens } : {}),
              inputTokens: promptInput,
              cachedInputTokens: usage.cacheReadTokens,
              outputTokens: usage.outputTokens,
              reasoningOutputTokens: 0,
            },
          });
        }
      });

      const finishTurn = Effect.fnUntraced(function* (
        turn: ActiveQoderTurn,
        status: "completed" | "interrupted" | "cancelled" | "failed",
        detail?: string,
        disposition: "reusable" | "broken" = "reusable",
      ) {
        if (activeTurn !== turn || turn.settled) return;
        turn.settled = true;
        const completedAt = yield* DateTime.now;

        // Finalize any open streaming blocks.
        for (const block of turn.activeBlocksByIndex.values()) {
          if (!block.completed) {
            block.completed = true;
            turn.dirtyBlocks.add(block);
          }
        }
        yield* flushDirtyBlocks(turn);

        // Settle any still-running tool calls.
        for (const toolCall of turn.toolCalls.values()) {
          if (toolCall.status === "running" || toolCall.status === "pending") {
            toolCall.status = status === "completed" ? "completed" : status;
            toolCall.completedAt = completedAt;
            yield* publishToolCall(turn, toolCall);
          }
        }

        // Settle open subagents if turn failed/cancelled/interrupted.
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
          turn.capturedUserMessageId !== undefined
            ? nativeRef(turn.capturedUserMessageId, "strong")
            : turn.providerTurn.nativeTurnRef;
        turn.providerTurn = {
          ...turn.providerTurn,
          nativeTurnRef: turnRef,
          status,
          completedAt,
        };
        yield* emit({
          type: "provider_turn.updated",
          driver: QODER_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn: turn.providerTurn,
        });
        yield* updateThread({
          status: disposition === "broken" ? "error" : "idle",
          ...(turn.capturedUserMessageId !== undefined && status === "completed"
            ? { nativeConversationHeadRef: nativeRef(turn.capturedUserMessageId, "strong") }
            : {}),
        });
        yield* updateSession(disposition === "broken" ? "error" : "ready", detail ?? null);
        activeTurn = undefined;

        if (status === "failed") {
          const failure = makeProviderFailure({
            class: disposition === "broken" ? "transport_error" : "provider_error",
            message: detail ?? `${brand.displayName} turn failed.`,
          });
          const failureOrdinal = turn.nextOrdinal++;
          const failureItem = makeProviderFailureTurnItem({
            driver: QODER_PROVIDER,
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
            driver: QODER_PROVIDER,
            turnItem: failureItem,
          });
          yield* emit({
            type: "turn.terminal",
            driver: QODER_PROVIDER,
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
            driver: QODER_PROVIDER,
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
        const rootCause = Cause.isCause(cause) ? Cause.squash(cause) : cause;
        const detail =
          rootCause instanceof Error && rootCause.message
            ? rootCause.message
            : `${brand.displayName} daemon transport closed unexpectedly.`;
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

      const handleCanUseTool = Effect.fnUntraced(function* (canUseTool: QoderCanUseToolRequest) {
        const sessionRef = workerSession;
        if (sessionRef === undefined) return;
        const turn = activeTurn;
        if (turn === undefined || thread === undefined) {
          yield* sessionRef
            .sendControlResponse(canUseTool.requestId, {
              behavior: "deny",
              message: `${brand.displayName} adapter has no active turn for this tool request.`,
              ...(canUseTool.toolUseId ? { toolUseID: canUseTool.toolUseId } : {}),
            })
            .pipe(Effect.ignore);
          return;
        }

        // Flush any buffered assistant/reasoning text before showing the prompt card.
        yield* flushDirtyBlocks(turn);

        const time = yield* DateTime.now;
        const nativeRequestId = canUseTool.requestId;
        const isAskQuestion = isQoderAskUserQuestionTool(canUseTool.toolName);
        const isExitPlan = isQoderExitPlanModeTool(canUseTool.toolName);

        if (isExitPlan) {
          const planMarkdown = extractQoderProposedPlan(canUseTool.input);
          if (planMarkdown !== null) {
            yield* emitProposedPlan(turn, canUseTool.toolUseId ?? nativeRequestId, planMarkdown);
          }
        } else if (!isAskQuestion && canUseTool.toolUseId !== undefined) {
          let toolCall = turn.toolCalls.get(canUseTool.toolUseId);
          if (toolCall === undefined) {
            toolCall = {
              toolUseId: canUseTool.toolUseId,
              toolName: canUseTool.toolName,
              input: canUseTool.input,
              partialJson: "",
              outputText: "",
              displayName: canUseTool.displayName,
              diffStr: qoderRecordNonEmptyString(canUseTool.details, "fileDiff"),
              isError: false,
              status: "running",
              startedAt: time,
              completedAt: null,
              hiddenAsDedicatedItem: false,
            };
            turn.toolCalls.set(canUseTool.toolUseId, toolCall);
          } else {
            toolCall.input = canUseTool.input;
            if (canUseTool.displayName !== undefined) {
              toolCall.displayName = canUseTool.displayName;
            }
            const fileDiff = qoderRecordNonEmptyString(canUseTool.details, "fileDiff");
            if (fileDiff !== undefined) {
              toolCall.diffStr = fileDiff;
            }
          }
          yield* publishToolCall(turn, toolCall);
        }

        const requestId = yield* idAllocator.allocate
          .runtimeRequest({
            driver: QODER_PROVIDER,
            providerTurnId: turn.providerTurn.id,
            nativeRequestId,
          })
          .pipe(
            Effect.mapError((cause) =>
              protocolError("Cannot allocate Qoder runtime request", cause),
            ),
          );
        const nodeId = idAllocator.derive.approvalNode({ requestId });
        const itemBase = allocateBaseItem(turn, `request:${nativeRequestId}`, time);

        if (isAskQuestion) {
          const questions = extractQoderUserInputQuestions(canUseTool.input);
          const runtimeRequest: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: turn.providerTurn.id,
            nativeRequestRef: nativeRef(nativeRequestId),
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
            nativeItemRef: nativeRef(nativeRequestId),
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
            canUseTool,
            request: runtimeRequest,
            node,
            item,
          });
          yield* emit({
            type: "runtime_request.updated",
            driver: QODER_PROVIDER,
            threadId: turn.input.threadId,
            runtimeRequest,
          });
          yield* emit({ type: "node.updated", driver: QODER_PROVIDER, node });
          yield* emit({ type: "turn_item.updated", driver: QODER_PROVIDER, turnItem: item });
          yield* updateSession("waiting");
          return;
        }

        const approval = qoderApprovalPresentation(canUseTool);
        const runtimeRequest: OrchestrationV2RuntimeRequest = {
          id: requestId,
          nodeId,
          providerTurnId: turn.providerTurn.id,
          nativeRequestRef: nativeRef(nativeRequestId),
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
          canUseTool.toolUseId !== undefined && !isExitPlan
            ? idAllocator.derive.nodeFromProviderItem({
                driver: QODER_PROVIDER,
                nativeItemId: itemIdentity(turn, `tool:${canUseTool.toolUseId}`),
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
          nativeItemRef: nativeRef(nativeRequestId),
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
          canUseTool,
          request: runtimeRequest,
          node,
          item,
        });
        yield* emit({
          type: "runtime_request.updated",
          driver: QODER_PROVIDER,
          threadId: turn.input.threadId,
          runtimeRequest,
        });
        yield* emit({ type: "node.updated", driver: QODER_PROVIDER, node });
        yield* emit({ type: "turn_item.updated", driver: QODER_PROVIDER, turnItem: item });
        yield* updateSession("waiting");
      });

      const handleStreamEvent = Effect.fnUntraced(function* (
        turn: ActiveQoderTurn,
        record: QoderRecord,
      ) {
        const event = qoderRecordObject(record, "event");
        if (event === undefined) return;
        const eventType = qoderRecordString(event, "type");
        if (eventType === undefined) return;

        switch (eventType) {
          case "message_start": {
            yield* settleRetries(turn, "completed");
            yield* settlePendingSteers(turn, "completed");
            const message = qoderRecordObject(event, "message");
            const msgId = qoderRecordNonEmptyString(message, "id");
            turn.messageSeq += 1;
            turn.currentMessageKey = msgId ?? `msg-${turn.messageSeq}`;
            turn.activeBlocksByIndex.clear();
            turn.toolIndexMap.clear();
            const reportedModel = qoderRecordNonEmptyString(message, "model");
            if (reportedModel !== undefined && turn.providerTurn.model !== reportedModel) {
              turn.providerTurn = { ...turn.providerTurn, model: reportedModel };
              yield* emit({
                type: "provider_turn.updated",
                driver: QODER_PROVIDER,
                threadId: turn.input.threadId,
                providerTurn: turn.providerTurn,
              });
            }
            const usage = qoderRecordObject(message, "usage");
            turn.currentMessageUsage = parseUsageAccumulator(usage);
            break;
          }

          case "content_block_start": {
            const index = qoderRecordNumber(event, "index") ?? turn.activeBlocksByIndex.size;
            const block = qoderRecordObject(event, "content_block");
            const blockType = qoderRecordString(block, "type");
            const time = yield* DateTime.now;
            if (blockType === "text" || blockType === "thinking") {
              const initialText =
                blockType === "text"
                  ? (qoderRecordString(block, "text") ?? "")
                  : (qoderRecordString(block, "thinking") ??
                    qoderRecordString(block, "text") ??
                    "");
              const state: QoderStreamBlockState = {
                index,
                nativeItemId: `${turn.currentMessageKey}:${blockType}:${index}`,
                kind: blockType,
                text: initialText,
                completed: false,
                published: false,
                startedAt: time,
              };
              turn.activeBlocksByIndex.set(index, state);
              let messageBlocks = turn.textBlocksByMessageKey.get(turn.currentMessageKey);
              if (messageBlocks === undefined) {
                messageBlocks = new Map();
                turn.textBlocksByMessageKey.set(turn.currentMessageKey, messageBlocks);
              }
              messageBlocks.set(index, state);
              if (initialText.length > 0) {
                yield* publishStreamBlock(turn, state);
              }
            } else if (blockType === "tool_use") {
              const toolUseId =
                qoderRecordNonEmptyString(block, "id") ?? `${turn.currentMessageKey}:tool:${index}`;
              const toolName = qoderRecordNonEmptyString(block, "name") ?? "tool";
              const initialInput = qoderRecordObject(block, "input") ?? {};
              const hidden =
                isQoderTodoWriteTool(toolName) ||
                isQoderAskUserQuestionTool(toolName) ||
                isQoderExitPlanModeTool(toolName);
              const toolCall: QoderToolCallState = {
                toolUseId,
                toolName,
                input: initialInput,
                partialJson: "",
                outputText: "",
                isError: false,
                status: "running",
                startedAt: time,
                completedAt: null,
                hiddenAsDedicatedItem: hidden,
              };
              turn.toolCalls.set(toolUseId, toolCall);
              turn.toolIndexMap.set(index, toolUseId);
              if (!hidden && !isQoderSubagentTool(toolName)) {
                yield* publishToolCall(turn, toolCall);
              }
            }
            break;
          }

          case "content_block_delta": {
            const index = qoderRecordNumber(event, "index");
            const delta = qoderRecordObject(event, "delta");
            const deltaType = qoderRecordString(delta, "type");
            if (index === undefined || delta === undefined || deltaType === undefined) return;
            if (deltaType === "text_delta" || deltaType === "thinking_delta") {
              const chunk =
                deltaType === "text_delta"
                  ? (qoderRecordString(delta, "text") ?? "")
                  : (qoderRecordString(delta, "thinking") ??
                    qoderRecordString(delta, "text") ??
                    "");
              if (chunk.length === 0) return;
              let block = turn.activeBlocksByIndex.get(index);
              if (block === undefined) {
                const time = yield* DateTime.now;
                const kind = deltaType === "text_delta" ? "text" : "thinking";
                block = {
                  index,
                  nativeItemId: `${turn.currentMessageKey}:${kind}:${index}`,
                  kind,
                  text: "",
                  completed: false,
                  published: false,
                  startedAt: time,
                };
                turn.activeBlocksByIndex.set(index, block);
                let messageBlocks = turn.textBlocksByMessageKey.get(turn.currentMessageKey);
                if (messageBlocks === undefined) {
                  messageBlocks = new Map();
                  turn.textBlocksByMessageKey.set(turn.currentMessageKey, messageBlocks);
                }
                messageBlocks.set(index, block);
              }
              block.text += chunk;
              if (!block.published) {
                yield* publishStreamBlock(turn, block);
              } else {
                turn.dirtyBlocks.add(block);
                yield* scheduleFlush(turn);
              }
            } else if (deltaType === "input_json_delta") {
              const partial = qoderRecordString(delta, "partial_json") ?? "";
              const toolUseId = turn.toolIndexMap.get(index);
              if (toolUseId === undefined || partial.length === 0) return;
              const toolCall = turn.toolCalls.get(toolUseId);
              if (toolCall === undefined) return;
              toolCall.partialJson += partial;
              const decoded = decodeRecordJsonOption(toolCall.partialJson);
              if (Option.isSome(decoded)) {
                toolCall.input = decoded.value;
              }
            }
            break;
          }

          case "content_block_stop": {
            const index = qoderRecordNumber(event, "index");
            if (index === undefined) return;
            const block = turn.activeBlocksByIndex.get(index);
            if (block !== undefined) {
              block.completed = true;
              turn.dirtyBlocks.delete(block);
              if (block.text.length > 0 || block.published) {
                yield* publishStreamBlock(turn, block);
              }
              return;
            }
            const toolUseId = turn.toolIndexMap.get(index);
            if (toolUseId !== undefined) {
              const toolCall = turn.toolCalls.get(toolUseId);
              if (toolCall !== undefined) {
                if (toolCall.partialJson.length > 0) {
                  const decoded = decodeRecordJsonOption(toolCall.partialJson);
                  if (Option.isSome(decoded)) {
                    toolCall.input = decoded.value;
                  }
                }
                if (isQoderTodoWriteTool(toolCall.toolName)) {
                  const steps = extractQoderTodoSteps(toolCall.input);
                  yield* emitTodoPlan(turn, steps);
                } else if (isQoderExitPlanModeTool(toolCall.toolName)) {
                  const markdown = extractQoderProposedPlan(toolCall.input);
                  if (markdown !== null) {
                    yield* emitProposedPlan(turn, toolCall.toolUseId, markdown);
                  }
                } else if (isQoderSubagentTool(toolCall.toolName)) {
                  const inputObj =
                    Predicate.isObject(toolCall.input) && !Array.isArray(toolCall.input)
                      ? (toolCall.input as QoderRecord)
                      : undefined;
                  turn.pendingSubagentLaunches.set(toolCall.toolUseId, {
                    prompt:
                      qoderRecordNonEmptyString(inputObj, "prompt") ??
                      qoderRecordNonEmptyString(inputObj, "description") ??
                      "",
                    title:
                      qoderRecordNonEmptyString(inputObj, "description") ??
                      qoderRecordNonEmptyString(inputObj, "subagent_type"),
                    model: qoderRecordNonEmptyString(inputObj, "model"),
                  });
                } else if (!toolCall.hiddenAsDedicatedItem) {
                  yield* publishToolCall(turn, toolCall);
                }
              }
            }
            break;
          }

          case "message_delta": {
            const usage = qoderRecordObject(event, "usage");
            if (usage !== undefined) {
              turn.currentMessageUsage = parseUsageAccumulator(usage, turn.currentMessageUsage);
            }
            break;
          }

          case "message_stop": {
            yield* flushDirtyBlocks(turn);
            break;
          }
        }
      });

      const handleAssistantMessage = Effect.fnUntraced(function* (
        turn: ActiveQoderTurn,
        record: QoderRecord,
      ) {
        yield* settleRetries(turn, "completed");
        yield* settlePendingSteers(turn, "completed");
        const message = qoderRecordObject(record, "message");
        if (message === undefined) return;
        const msgId = qoderRecordNonEmptyString(message, "id");
        const messageKey =
          msgId ??
          (turn.currentMessageKey.length > 0 ? turn.currentMessageKey : `msg-${++turn.messageSeq}`);
        const reportedModel = qoderRecordNonEmptyString(message, "model");
        if (reportedModel !== undefined && turn.providerTurn.model !== reportedModel) {
          turn.providerTurn = { ...turn.providerTurn, model: reportedModel };
          yield* emit({
            type: "provider_turn.updated",
            driver: QODER_PROVIDER,
            threadId: turn.input.threadId,
            providerTurn: turn.providerTurn,
          });
        }

        const existingBlocks = turn.textBlocksByMessageKey.get(messageKey);
        const content = qoderRecordArray(message, "content") ?? [];
        const time = yield* DateTime.now;
        for (const [index, rawBlock] of content.entries()) {
          const block =
            Predicate.isObject(rawBlock) && !Array.isArray(rawBlock)
              ? (rawBlock as QoderRecord)
              : undefined;
          if (block === undefined) continue;
          const blockType = qoderRecordString(block, "type");
          if (blockType === "text" || blockType === "thinking") {
            const finalText =
              blockType === "text"
                ? (qoderRecordString(block, "text") ?? "")
                : (qoderRecordString(block, "thinking") ?? qoderRecordString(block, "text") ?? "");
            let state = existingBlocks?.get(index);
            if (state === undefined) {
              state = {
                index,
                nativeItemId: `${messageKey}:${blockType}:${index}`,
                kind: blockType,
                text: finalText,
                completed: true,
                published: false,
                startedAt: time,
              };
              let map = turn.textBlocksByMessageKey.get(messageKey);
              if (map === undefined) {
                map = new Map();
                turn.textBlocksByMessageKey.set(messageKey, map);
              }
              map.set(index, state);
            } else {
              if (finalText.length > 0) {
                state.text = finalText;
              }
              state.completed = true;
              turn.dirtyBlocks.delete(state);
            }
            if (state.text.length > 0 || state.published) {
              yield* publishStreamBlock(turn, state);
            }
          } else if (blockType === "tool_use") {
            const toolUseId =
              qoderRecordNonEmptyString(block, "id") ?? `${messageKey}:tool:${index}`;
            const toolName = qoderRecordNonEmptyString(block, "name") ?? "tool";
            const toolInput = qoderRecordField(block, "input") ?? {};
            const hidden =
              isQoderTodoWriteTool(toolName) ||
              isQoderAskUserQuestionTool(toolName) ||
              isQoderExitPlanModeTool(toolName);
            let toolCall = turn.toolCalls.get(toolUseId);
            if (toolCall === undefined) {
              toolCall = {
                toolUseId,
                toolName,
                input: toolInput,
                partialJson: "",
                outputText: "",
                isError: false,
                status: "running",
                startedAt: time,
                completedAt: null,
                hiddenAsDedicatedItem: hidden,
              };
              turn.toolCalls.set(toolUseId, toolCall);
            } else {
              toolCall.toolName = toolName;
              toolCall.input = toolInput;
            }
            if (isQoderTodoWriteTool(toolName)) {
              yield* emitTodoPlan(turn, extractQoderTodoSteps(toolInput));
            } else if (isQoderExitPlanModeTool(toolName)) {
              const markdown = extractQoderProposedPlan(toolInput);
              if (markdown !== null) {
                yield* emitProposedPlan(turn, toolUseId, markdown);
              }
            } else if (isQoderSubagentTool(toolName)) {
              const inputObj =
                Predicate.isObject(toolInput) && !Array.isArray(toolInput)
                  ? (toolInput as QoderRecord)
                  : undefined;
              turn.pendingSubagentLaunches.set(toolUseId, {
                prompt:
                  qoderRecordNonEmptyString(inputObj, "prompt") ??
                  qoderRecordNonEmptyString(inputObj, "description") ??
                  "",
                title:
                  qoderRecordNonEmptyString(inputObj, "description") ??
                  qoderRecordNonEmptyString(inputObj, "subagent_type"),
                model: qoderRecordNonEmptyString(inputObj, "model"),
              });
            } else {
              yield* publishToolCall(turn, toolCall);
            }
          }
        }

        const usage = qoderRecordObject(message, "usage");
        const contextUsageRatio =
          qoderRecordNumber(record, "context_usage_ratio") ??
          qoderRecordNumber(message, "context_usage_ratio");
        if (usage !== undefined || contextUsageRatio !== undefined) {
          const parsedUsage = parseUsageAccumulator(usage, turn.currentMessageUsage);
          yield* updateTokenUsage(turn, parsedUsage, "partial", contextUsageRatio);
          turn.cumulativeInputTokens +=
            parsedUsage.inputTokens + parsedUsage.cacheCreationTokens + parsedUsage.cacheReadTokens;
          turn.cumulativeOutputTokens += parsedUsage.outputTokens;
          turn.cumulativeCachedTokens += parsedUsage.cacheReadTokens;
          turn.cumulativeCacheCreationTokens += parsedUsage.cacheCreationTokens;
          turn.currentMessageUsage = {
            inputTokens: 0,
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
          };
        }
      });

      const handleUserRecord = Effect.fnUntraced(function* (
        turn: ActiveQoderTurn,
        record: QoderRecord,
      ) {
        const userMessageId =
          qoderRecordNonEmptyString(record, "uuid") ??
          qoderRecordNonEmptyString(record, "user_message_id");
        if (userMessageId !== undefined && turn.capturedUserMessageId === undefined) {
          turn.capturedUserMessageId = userMessageId;
          turnUserMessageIds.set(turn.providerTurn.id, userMessageId);
        }

        const message = qoderRecordObject(record, "message");
        const content = qoderRecordArray(message, "content") ?? [];
        const toolUseResult = qoderRecordField(record, "tool_use_result");
        const time = yield* DateTime.now;

        for (const rawBlock of content) {
          const block =
            Predicate.isObject(rawBlock) && !Array.isArray(rawBlock)
              ? (rawBlock as QoderRecord)
              : undefined;
          if (block === undefined || qoderRecordString(block, "type") !== "tool_result") {
            continue;
          }
          const toolUseId = qoderRecordNonEmptyString(block, "tool_use_id");
          if (toolUseId === undefined) continue;
          const extracted = extractQoderToolResultInfo(
            block["content"],
            toolUseResult,
            qoderRecordBoolean(block, "is_error") === true,
          );
          let toolCall = turn.toolCalls.get(toolUseId);
          if (toolCall === undefined) {
            toolCall = {
              toolUseId,
              toolName: "tool",
              input: {},
              partialJson: "",
              outputText: "",
              isError: false,
              status: "running",
              startedAt: time,
              completedAt: null,
              hiddenAsDedicatedItem: false,
            };
            turn.toolCalls.set(toolUseId, toolCall);
          }
          toolCall.output = extracted.outputValue;
          if (extracted.outputText.length > 0) {
            toolCall.outputText = extracted.outputText;
          }
          if (extracted.exitCode !== undefined) {
            toolCall.exitCode = extracted.exitCode;
          }
          if (extracted.diffStr !== undefined) {
            toolCall.diffStr = extracted.diffStr;
          }
          toolCall.isError = extracted.isError;
          toolCall.status = extracted.isError ? "failed" : "completed";
          toolCall.completedAt = time;

          // If this tool_use launched a subagent and no task_notification settled it yet, leave
          // subagent lifecycle to task_notification when tracked, else publish tool call if non-subagent.
          const trackedSubagent = [...activeSubagents.values()].find(
            (candidate) => candidate.toolUseId === toolUseId,
          );
          if (trackedSubagent !== undefined) {
            continue;
          }
          if (!isQoderSubagentTool(toolCall.toolName) || extracted.isError) {
            yield* publishToolCall(turn, toolCall);
          }
        }
      });

      const handleToolProgress = Effect.fnUntraced(function* (
        turn: ActiveQoderTurn,
        record: QoderRecord,
      ) {
        const toolUseId =
          qoderRecordNonEmptyString(record, "tool_use_id") ??
          qoderRecordNonEmptyString(record, "toolUseId");
        if (toolUseId === undefined) return;
        const toolName =
          qoderRecordNonEmptyString(record, "tool_name") ??
          qoderRecordNonEmptyString(record, "toolName") ??
          "Bash";
        const time = yield* DateTime.now;
        let toolCall = turn.toolCalls.get(toolUseId);
        if (toolCall === undefined) {
          toolCall = {
            toolUseId,
            toolName,
            input: {},
            partialJson: "",
            outputText: "",
            isError: false,
            status: "running",
            startedAt: time,
            completedAt: null,
            hiddenAsDedicatedItem: false,
          };
          turn.toolCalls.set(toolUseId, toolCall);
        }

        const delta = qoderRecordString(record, "delta");
        const snapshot =
          qoderRecordString(record, "output") ??
          qoderRecordString(record, "stdout") ??
          qoderRecordString(record, "content") ??
          qoderRecordString(record, "text");

        let chunk = "";
        if (delta !== undefined && delta.length > 0) {
          toolCall.outputText += delta;
          chunk = delta;
        } else if (snapshot !== undefined && snapshot.length > 0) {
          if (snapshot.startsWith(toolCall.outputText)) {
            chunk = snapshot.slice(toolCall.outputText.length);
          } else {
            chunk = snapshot;
          }
          toolCall.outputText = snapshot;
        }

        const base = allocateBaseItem(turn, `tool:${toolCall.toolUseId}`, toolCall.startedAt);
        if (chunk.length > 0) {
          yield* emit({
            type: "command_output.delta",
            driver: QODER_PROVIDER,
            threadId: turn.input.threadId,
            itemId: base.id,
            chunk,
          });
        }
        yield* publishToolCall(turn, toolCall);
      });

      const handleSystemRecord = Effect.fnUntraced(function* (record: QoderRecord) {
        const subtype = qoderRecordNonEmptyString(record, "subtype");
        if (subtype === undefined) return;
        const turn = activeTurn;
        const time = yield* DateTime.now;

        switch (subtype) {
          case "init": {
            const reportedModel = qoderRecordNonEmptyString(record, "model");
            if (reportedModel !== undefined) {
              sessionEntity = { ...sessionEntity, model: reportedModel, updatedAt: time };
            }
            const reportedMode = parseQoderSdkPermissionMode(
              qoderRecordString(record, "permissionMode") ??
                qoderRecordString(record, "permission_mode"),
            );
            if (reportedMode !== undefined) {
              appliedPermissionMode = reportedMode;
            }
            break;
          }

          case "status": {
            const statusText = qoderRecordNonEmptyString(record, "status");
            if (statusText === "compacting" && turn !== undefined) {
              const base = allocateBaseItem(turn, "compaction", time);
              yield* emit({
                type: "turn_item.updated",
                driver: QODER_PROVIDER,
                turnItem: {
                  ...base,
                  type: "compaction",
                  driver: QODER_PROVIDER,
                  status: "running",
                  title: "Compacting context...",
                  completedAt: null,
                },
              });
            }
            break;
          }

          case "permission_denied": {
            if (turn === undefined) return;
            const toolName =
              qoderRecordNonEmptyString(record, "tool_name") ??
              qoderRecordNonEmptyString(record, "toolName");
            const reason =
              qoderRecordNonEmptyString(record, "message") ??
              qoderRecordNonEmptyString(record, "reason") ??
              (toolName ? `${brand.displayName} denied tool ${toolName}.` : "Permission denied.");
            const base = allocateBaseItem(turn, `permission-denied:${turn.nextOrdinal}`, time);
            yield* emit({
              type: "turn_item.updated",
              driver: QODER_PROVIDER,
              turnItem: {
                ...base,
                type: "system_notice",
                status: "completed",
                title: "Permission denied",
                completedAt: time,
                level: "warning",
                message: reason,
              },
            });
            break;
          }

          case "api_retry": {
            if (turn === undefined) return;
            const attempt = Math.max(1, Math.trunc(qoderRecordNumber(record, "attempt") ?? 1));
            const maxAttempts = Math.max(
              attempt,
              Math.trunc(
                qoderRecordNumber(record, "max_retries") ??
                  qoderRecordNumber(record, "maxRetries") ??
                  qoderRecordNumber(record, "max_attempts") ??
                  attempt,
              ),
            );
            const retryDelayMs = nonNegativeInt(
              qoderRecordField(record, "retry_delay_ms") ??
                qoderRecordField(record, "retryDelayMs"),
            );
            const httpStatus = nonNegativeInt(
              qoderRecordField(record, "error_status") ??
                qoderRecordField(record, "http_status") ??
                qoderRecordField(record, "status"),
            );
            const errorCode = qoderRecordNonEmptyString(record, "error");
            const reason =
              qoderRecordNonEmptyString(record, "message") ??
              (httpStatus !== undefined
                ? `Model request failed (HTTP ${httpStatus})`
                : errorCode
                  ? `Model request failed (${errorCode})`
                  : "Model request failed");
            const existing = turn.retries.findLast((candidate) => candidate.running);
            const row: QoderRetryRow =
              existing !== undefined && attempt > 1
                ? {
                    ...existing,
                    retry: {
                      attempt,
                      maxAttempts,
                      retryDelayMs: retryDelayMs ?? null,
                    },
                    cause: reason,
                    code: errorCode,
                    running: true,
                  }
                : {
                    nativeId: `retry:${turn.retries.length + 1}`,
                    retry: {
                      attempt,
                      maxAttempts,
                      retryDelayMs: retryDelayMs ?? null,
                    },
                    cause: reason,
                    code: errorCode,
                    startedAt: time,
                    running: true,
                  };
            if (existing !== undefined && attempt > 1) {
              const idx = turn.retries.indexOf(existing);
              if (idx >= 0) turn.retries[idx] = row;
            } else {
              turn.retries.push(row);
            }
            yield* emitRetryRow(turn, row, "running");
            break;
          }

          case "compact_boundary": {
            if (turn === undefined) return;
            const metadata = qoderRecordObject(record, "compact_metadata");
            const beforeTokenCount =
              nonNegativeInt(metadata?.["pre_tokens"]) ??
              nonNegativeInt(record["before_token_count"]);
            const afterTokenCount =
              nonNegativeInt(metadata?.["post_tokens"]) ??
              nonNegativeInt(record["after_token_count"]);
            const summary =
              qoderRecordNonEmptyString(record, "summary") ??
              qoderRecordNonEmptyString(metadata, "summary");
            const base = allocateBaseItem(turn, "compaction", time);
            yield* emit({
              type: "turn_item.updated",
              driver: QODER_PROVIDER,
              turnItem: {
                ...base,
                type: "compaction",
                driver: QODER_PROVIDER,
                status: "completed",
                title: "Context compacted",
                completedAt: time,
                ...(summary !== undefined ? { summary } : {}),
                ...(beforeTokenCount !== undefined ? { beforeTokenCount } : {}),
                ...(afterTokenCount !== undefined ? { afterTokenCount } : {}),
              },
            });
            break;
          }

          case "plan_mode_changed": {
            const explicitMode = parseQoderSdkPermissionMode(
              qoderRecordString(record, "permission_mode") ??
                qoderRecordString(record, "permissionMode") ??
                qoderRecordString(record, "mode"),
            );
            if (explicitMode !== undefined) {
              appliedPermissionMode = explicitMode;
            } else {
              const active =
                qoderRecordBoolean(record, "in_plan_mode") ??
                qoderRecordBoolean(record, "active") ??
                qoderRecordBoolean(record, "enabled");
              if (active === true) {
                appliedPermissionMode = "plan";
              } else if (active === false && appliedPermissionMode === "plan") {
                appliedPermissionMode = runtimeModeToQoderSdkPermissionMode(
                  lastRuntimePolicy.runtimeMode,
                  "default",
                );
              }
            }
            break;
          }

          case "task_started": {
            if (turn === undefined) return;
            const taskId =
              qoderRecordNonEmptyString(record, "task_id") ??
              qoderRecordNonEmptyString(record, "taskId");
            if (taskId === undefined) return;
            const toolUseId =
              qoderRecordNonEmptyString(record, "tool_use_id") ??
              qoderRecordNonEmptyString(record, "toolUseId");
            const launch =
              toolUseId !== undefined ? turn.pendingSubagentLaunches.get(toolUseId) : undefined;
            const prompt =
              qoderRecordNonEmptyString(record, "prompt") ??
              launch?.prompt ??
              qoderRecordNonEmptyString(record, "description") ??
              "";
            const rawTitle =
              qoderRecordNonEmptyString(record, "description") ??
              qoderRecordNonEmptyString(record, "title") ??
              launch?.title ??
              null;
            const title = subagentThreadTitle({
              parentTitle: turn.input.appThread.title,
              title: rawTitle,
              prompt,
              ordinal: activeSubagents.size + 1,
            });
            const nativeItemId = `subagent:${taskId}`;
            const base = allocateBaseItem(turn, nativeItemId, time);
            const state: QoderSubagentState = {
              taskId,
              toolUseId,
              nativeItemId,
              nodeId: base.nodeId,
              itemId: base.id,
              ordinal: base.ordinal,
              prompt,
              title,
              model: qoderRecordNonEmptyString(record, "model") ?? launch?.model ?? null,
              startedAt: time,
              status: "running",
              result: null,
              completedAt: null,
            };
            activeSubagents.set(taskId, state);
            yield* publishSubagent(turn, state, time);
            yield* syncPendingBackgroundTasks();
            break;
          }

          case "task_progress":
          case "task_updated": {
            if (turn === undefined) return;
            const taskId =
              qoderRecordNonEmptyString(record, "task_id") ??
              qoderRecordNonEmptyString(record, "taskId");
            if (taskId === undefined) return;
            const state = activeSubagents.get(taskId);
            if (state === undefined) return;
            const progress =
              qoderRecordNonEmptyString(record, "summary") ??
              qoderRecordNonEmptyString(record, "description") ??
              qoderRecordNonEmptyString(record, "message") ??
              qoderRecordNonEmptyString(record, "last_tool_name");
            if (progress !== undefined) {
              state.progress = progress;
            }
            yield* publishSubagent(turn, state, time);
            break;
          }

          case "task_notification": {
            if (turn === undefined) return;
            const taskId =
              qoderRecordNonEmptyString(record, "task_id") ??
              qoderRecordNonEmptyString(record, "taskId");
            if (taskId === undefined) return;
            const rawStatus = qoderRecordString(record, "status")?.toLowerCase();
            const terminalStatus: OrchestrationV2Subagent["status"] =
              rawStatus === "completed" || rawStatus === "success"
                ? "completed"
                : rawStatus === "stopped" ||
                    rawStatus === "cancelled" ||
                    rawStatus === "interrupted"
                  ? "cancelled"
                  : "failed";
            const result =
              qoderRecordNonEmptyString(record, "summary") ??
              qoderRecordNonEmptyString(record, "result") ??
              qoderRecordNonEmptyString(record, "output") ??
              null;
            let state = activeSubagents.get(taskId);
            if (state === undefined) {
              const nativeItemId = `subagent:${taskId}`;
              const base = allocateBaseItem(turn, nativeItemId, time);
              state = {
                taskId,
                toolUseId: qoderRecordNonEmptyString(record, "tool_use_id"),
                nativeItemId,
                nodeId: base.nodeId,
                itemId: base.id,
                ordinal: base.ordinal,
                prompt: qoderRecordNonEmptyString(record, "description") ?? "",
                title: subagentThreadTitle({
                  parentTitle: turn.input.appThread.title,
                  title: qoderRecordNonEmptyString(record, "description") ?? null,
                  prompt: result ?? "",
                  ordinal: activeSubagents.size + 1,
                }),
                model: null,
                startedAt: time,
                status: terminalStatus,
                result,
                completedAt: time,
              };
            } else {
              state.status = terminalStatus;
              state.result = result;
              state.completedAt = time;
              activeSubagents.delete(taskId);
            }
            yield* publishSubagent(turn, state, time);
            yield* syncPendingBackgroundTasks();
            break;
          }
        }
      });

      const handleResultRecord = Effect.fnUntraced(function* (
        turn: ActiveQoderTurn,
        record: QoderRecord,
      ) {
        const subtype = qoderRecordString(record, "subtype");
        const isError =
          qoderRecordBoolean(record, "is_error") === true ||
          (subtype !== undefined && subtype.startsWith("error"));
        const resultText = qoderRecordString(record, "result");
        const errors = qoderRecordArray(record, "errors")?.filter(Predicate.isString);
        const stopReason = qoderRecordString(record, "stop_reason");
        const usage = qoderRecordObject(record, "usage");
        const contextUsageRatio = qoderRecordNumber(record, "context_usage_ratio");

        if (usage !== undefined || contextUsageRatio !== undefined) {
          const parsedUsage = parseUsageAccumulator(usage, turn.currentMessageUsage);
          yield* updateTokenUsage(turn, parsedUsage, "complete", contextUsageRatio);
        }

        // Flush streaming blocks first so we know if assistant text was already emitted.
        yield* flushDirtyBlocks(turn);

        if (
          !isError &&
          resultText !== undefined &&
          resultText.trim().length > 0 &&
          !turn.emittedAssistantText
        ) {
          const time = yield* DateTime.now;
          const block: QoderStreamBlockState = {
            index: 0,
            nativeItemId: `result:${turn.nativeId}:text`,
            kind: "text",
            text: resultText,
            completed: true,
            published: false,
            startedAt: time,
          };
          yield* publishStreamBlock(turn, block);
        }

        const interrupted =
          turn.interruptRequested &&
          (isError ||
            subtype === "interrupted" ||
            subtype === "error_interrupted" ||
            stopReason === "interrupted" ||
            stopReason === "aborted");

        if (interrupted) {
          yield* finishTurn(turn, "interrupted");
          return;
        }

        if (isError) {
          const detail =
            errors && errors.length > 0
              ? errors.join("; ")
              : resultText?.trim() || `${brand.displayName} turn failed (${subtype ?? "error"}).`;
          yield* finishTurn(turn, "failed", detail, "reusable");
          return;
        }

        yield* finishTurn(turn, "completed");
      });

      const handleSessionRecord = Effect.fnUntraced(function* (record: QoderRecord) {
        const type = qoderRecordString(record, "type");
        if (options.nativeEventLogger && type !== "stream_event") {
          yield* options.nativeEventLogger.write({ provider: "qoder", record }, input.threadId);
        }

        if (type === "control_request") {
          const canUseTool = parseCanUseToolRequest(record);
          if (canUseTool !== undefined) {
            yield* handleCanUseTool(canUseTool);
            return;
          }
          const incoming = parseIncomingControlRequest(record);
          if (incoming !== undefined && workerSession !== undefined) {
            yield* workerSession
              .sendControlErrorResponse(
                incoming.requestId,
                `Unsupported Qoder control request subtype: ${incoming.subtype}`,
              )
              .pipe(Effect.ignore);
          }
          return;
        }

        if (type === "system") {
          yield* handleSystemRecord(record);
          return;
        }

        const turn = activeTurn;
        if (turn === undefined) return;

        switch (type) {
          case "stream_event":
            yield* handleStreamEvent(turn, record);
            break;
          case "assistant":
            yield* handleAssistantMessage(turn, record);
            break;
          case "user":
            yield* handleUserRecord(turn, record);
            break;
          case "tool_progress":
            yield* handleToolProgress(turn, record);
            break;
          case "result":
            yield* handleResultRecord(turn, record);
            break;
        }
      });

      const closeActiveWorkerSession = Effect.fnUntraced(function* (awaitClosed = false) {
        workerEpoch += 1;
        const previousFiber = workerPumpFiber;
        workerPumpFiber = undefined;
        const previousSession = workerSession;
        workerSession = undefined;
        if (previousSession !== undefined) {
          const closeEffect = previousSession.close(DEFAULT_SESSION_CLOSE_TIMEOUT_MS);
          if (awaitClosed) {
            yield* closeEffect;
          } else {
            yield* closeEffect.pipe(Effect.forkIn(scope));
          }
        }
        if (previousFiber !== undefined) {
          yield* Fiber.interrupt(previousFiber).pipe(Effect.ignore);
        }
      });

      const openWorkerSession = Effect.fnUntraced(function* (openOpts: {
        readonly modelSelection: ModelSelection;
        readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
        readonly resumeSessionId?: string | undefined;
        readonly forkSession?: boolean | undefined;
      }) {
        if (closed || broken) {
          return yield* protocolError(
            `${brand.displayName} daemon session is unavailable; reopen the session`,
          );
        }
        yield* closeActiveWorkerSession(true);

        const targetModel = resolveModelSlug(openOpts.modelSelection);
        const caps = yield* lookupModelCapabilities(targetModel);
        const targetEffort = resolveQoderReasoningEffort(
          caps,
          getModelSelectionStringOptionValue(openOpts.modelSelection, "reasoningEffort"),
        );
        const targetContextWindow = resolveQoderContextWindow(
          caps,
          getModelSelectionStringOptionValue(openOpts.modelSelection, "contextWindow"),
        );
        const targetSdkPermissionMode = runtimeModeToQoderSdkPermissionMode(
          openOpts.runtimePolicy.runtimeMode,
          openOpts.runtimePolicy.interactionMode,
        );
        const cliPermissionMode = qoderSdkToCliPermissionMode(targetSdkPermissionMode);
        const addDirs = Array.from(
          new Set(
            [
              ...(openOpts.runtimePolicy.workspace?.extraRoots ?? []),
              providerHost.paths.attachmentsDir,
            ].filter((dir) => dir.trim().length > 0 && dir !== cwd),
          ),
        );

        const workerArgs = buildQoderSessionWorkerArgs({
          model: targetModel,
          permissionMode: cliPermissionMode,
          reasoningEffort: targetEffort,
          contextWindow: targetContextWindow,
          resumeSessionId: openOpts.resumeSessionId,
          forkSession: openOpts.forkSession,
          includePartialMessages: true,
          permissionPromptToolStdio: true,
          configDir,
          addDirs,
          mcpConfig: mcpConfigPath,
          extraArgs: resolvedLaunchArgs.args,
        });

        const opened = yield* daemonClient
          .openSession({
            cwd,
            workerArgs,
            configDir,
            ...(options.requestTimeoutMs !== undefined
              ? { timeoutMs: options.requestTimeoutMs }
              : {}),
          })
          .pipe(
            Effect.mapError((cause) =>
              protocolError(
                `Failed to open ${brand.displayName} worker session: ${cause.message}`,
                cause,
              ),
            ),
          );

        const initialized = yield* opened
          .initialize(
            {
              supportsAvailableModelsUpdate: true,
              supportsCommandsChanged: true,
              includeShellProgress: true,
            },
            options.requestTimeoutMs,
          )
          .pipe(
            Effect.tapError(() => opened.close(DEFAULT_SESSION_CLOSE_TIMEOUT_MS)),
            Effect.mapError((cause) =>
              protocolError(
                `Failed to initialize ${brand.displayName} worker session: ${cause.message}`,
                cause,
              ),
            ),
          );

        initializedModels = initialized.models;
        appliedModel = targetModel;
        appliedEffort = targetEffort;
        appliedContextWindow = targetContextWindow;
        appliedPermissionMode =
          targetSdkPermissionMode === "plan" ? "default" : targetSdkPermissionMode;

        if (targetSdkPermissionMode === "plan") {
          yield* opened.setPermissionMode("plan", options.requestTimeoutMs).pipe(
            Effect.tapError(() => opened.close(DEFAULT_SESSION_CLOSE_TIMEOUT_MS)),
            Effect.mapError((cause) =>
              protocolError(
                `Failed to enter ${brand.displayName} plan mode: ${cause.message}`,
                cause,
              ),
            ),
          );
          appliedPermissionMode = "plan";
        }

        const epoch = ++workerEpoch;
        workerSession = opened;
        workerPumpFiber = yield* Stream.fromQueue(opened.events).pipe(
          Stream.runForEach((record) =>
            Effect.gen(function* () {
              if (closed || epoch !== workerEpoch) return;
              yield* handleSessionRecord(record);
            }).pipe(eventPermit.withPermits(1)),
          ),
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              if (closed || epoch !== workerEpoch) return;
              yield* failTransport(cause);
            }).pipe(eventPermit.withPermits(1)),
          ),
          Effect.forkIn(scope),
        );

        sessionEntity = {
          ...sessionEntity,
          model: targetModel,
          updatedAt: yield* DateTime.now,
        };
        return opened;
      });

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          closed = true;
          workerEpoch += 1;
          yield* eventPermit.withPermits(1)(
            Effect.gen(function* () {
              if (activeTurn !== undefined) {
                yield* finishTurn(
                  activeTurn,
                  "cancelled",
                  `${brand.displayName} session closed`,
                  "broken",
                );
              }
              for (const entry of pendingRequests.values()) {
                yield* resolvePendingRequest(entry, "cancelled");
              }
            }),
          );
          if (workerSession !== undefined) {
            const current = workerSession;
            workerSession = undefined;
            yield* current.close(DEFAULT_SESSION_CLOSE_TIMEOUT_MS);
          }
          if (workerPumpFiber !== undefined) {
            const fiber = workerPumpFiber;
            workerPumpFiber = undefined;
            yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
          }
          yield* daemonClient.shutdown(DEFAULT_SESSION_CLOSE_TIMEOUT_MS);
          yield* Queue.shutdown(events);
        }),
      );

      const syncRuntimeSelection = Effect.fnUntraced(function* (
        sessionRef: QoderDaemonSession,
        modelSelection: ModelSelection,
        runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
      ) {
        const targetModel = resolveModelSlug(modelSelection);
        const caps = yield* lookupModelCapabilities(targetModel);
        const targetEffort = resolveQoderReasoningEffort(
          caps,
          getModelSelectionStringOptionValue(modelSelection, "reasoningEffort"),
        );
        const targetContextWindow = resolveQoderContextWindow(
          caps,
          getModelSelectionStringOptionValue(modelSelection, "contextWindow"),
        );

        if (targetModel !== appliedModel || targetEffort !== appliedEffort) {
          yield* sessionRef
            .setModel(targetModel, {
              effort: targetEffort,
              contextWindow: targetContextWindow,
              timeoutMs: options.requestTimeoutMs,
            })
            .pipe(
              Effect.mapError((cause) =>
                protocolError(`Failed to set ${brand.displayName} model: ${cause.message}`, cause),
              ),
            );
          appliedModel = targetModel;
          appliedEffort = targetEffort;
          if (targetContextWindow !== undefined) {
            appliedContextWindow = targetContextWindow;
          }
          sessionEntity = {
            ...sessionEntity,
            model: targetModel,
            updatedAt: yield* DateTime.now,
          };
        } else if (
          targetContextWindow !== undefined &&
          targetContextWindow !== appliedContextWindow
        ) {
          yield* sessionRef
            .setContextWindow(targetContextWindow, options.requestTimeoutMs)
            .pipe(
              Effect.mapError((cause) =>
                protocolError(
                  `Failed to set ${brand.displayName} context window: ${cause.message}`,
                  cause,
                ),
              ),
            );
          appliedContextWindow = targetContextWindow;
        }

        const thinkingBudgetRaw = getModelSelectionStringOptionValue(
          modelSelection,
          "maxThinkingTokens",
        );
        if (thinkingBudgetRaw !== undefined) {
          const parsedBudget = Number(thinkingBudgetRaw);
          if (Number.isFinite(parsedBudget) && parsedBudget >= 0) {
            yield* sessionRef
              .setMaxThinkingTokens(Math.round(parsedBudget), options.requestTimeoutMs)
              .pipe(Effect.ignore);
          }
        }

        if (runtimePolicy !== undefined) {
          lastRuntimePolicy = runtimePolicy;
          const desiredMode = runtimeModeToQoderSdkPermissionMode(
            runtimePolicy.runtimeMode,
            runtimePolicy.interactionMode,
          );
          if (desiredMode !== appliedPermissionMode) {
            yield* sessionRef
              .setPermissionMode(desiredMode, options.requestTimeoutMs)
              .pipe(
                Effect.mapError((cause) =>
                  protocolError(
                    `Failed to set ${brand.displayName} permission mode: ${cause.message}`,
                    cause,
                  ),
                ),
              );
            appliedPermissionMode = desiredMode;
          }
        }

        return { targetModel, targetEffort };
      });

      const formatUserContent = Effect.fnUntraced(function* (args: {
        readonly message: ProviderAdapter.ProviderAdapterV2TurnMessage;
        readonly prefixBlocks?: ReadonlyArray<string>;
      }): Effect.fn.Return<QoderUserContent, ProviderAdapter.ProviderAdapterProtocolError> {
        const messageText = yield* providerMessageTextWithAttachmentPaths({
          text: args.message.text,
          attachments: args.message.attachments,
          resolveAttachmentPath: providerHost.resolveAttachmentPath,
          resolveExtractedTextPath: providerHost.resolveExtractedTextPath,
        });
        const prefix = (args.prefixBlocks ?? []).filter((part) => part.trim().length > 0);
        const combinedText = [...prefix, ...(messageText.length > 0 ? [messageText] : [])].join(
          "\n\n",
        );

        const imageBlocks: Array<QoderRecord> = [];
        for (const attachment of args.message.attachments) {
          if (!isProviderNativeImageAttachment(attachment)) continue;
          const attachmentPath = providerHost.resolveAttachmentPath(attachment);
          if (attachmentPath === null) {
            return yield* protocolError(
              `${brand.displayName} image attachment '${attachment.name}' could not be resolved`,
              undefined,
              "attachment_unreadable",
            );
          }
          const bytes = yield* fileSystem
            .readFile(attachmentPath)
            .pipe(
              Effect.mapError((cause) =>
                protocolError(
                  `Cannot read ${brand.displayName} image attachment '${attachment.name}'`,
                  cause,
                  "attachment_unreadable",
                ),
              ),
            );
          imageBlocks.push({
            type: "image",
            source: {
              type: "base64",
              media_type: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
              data: Buffer.from(bytes).toString("base64"),
            },
          });
        }

        if (imageBlocks.length === 0) {
          if (combinedText.length === 0) {
            return yield* protocolError(`${brand.displayName} turn requires text or an image`);
          }
          return combinedText;
        }

        const blocks: Array<QoderRecord> = [];
        if (combinedText.length > 0) {
          blocks.push({ type: "text", text: combinedText });
        }
        blocks.push(...imageBlocks);
        return blocks;
      });

      const registerThread = Effect.fnUntraced(function* (
        args: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
      ) {
        if (activeTurn !== undefined) {
          return yield* protocolError(
            `Cannot change ${brand.displayName} thread while a turn is active`,
          );
        }
        const existing = args.existingProviderThread;
        if (
          existing !== undefined &&
          (existing.driver !== QODER_PROVIDER || existing.providerInstanceId !== options.instanceId)
        ) {
          return yield* protocolError(
            `${brand.displayName} thread belongs to another provider instance`,
          );
        }

        const requestedNativeId =
          args.forceNewNativeThread === true
            ? undefined
            : (existing?.nativeThreadRef?.nativeId ?? input.initialNativeThreadId);

        if (
          thread !== undefined &&
          workerSession !== undefined &&
          thread.appThreadId === args.threadId &&
          (requestedNativeId === undefined || requestedNativeId === workerSession.sessionId)
        ) {
          return thread;
        }

        const opened = yield* openWorkerSession({
          modelSelection: args.modelSelection,
          runtimePolicy: args.runtimePolicy,
          resumeSessionId: requestedNativeId,
        });

        const createdAt = yield* DateTime.now;
        thread =
          existing !== undefined
            ? {
                ...existing,
                providerSessionId: input.providerSessionId,
                nativeThreadRef: nativeRef(opened.sessionId),
                status: "idle",
                updatedAt: createdAt,
              }
            : {
                id: idAllocator.derive.providerThread({
                  driver: QODER_PROVIDER,
                  providerInstanceId: options.instanceId,
                  nativeThreadId: opened.sessionId,
                }),
                driver: QODER_PROVIDER,
                providerInstanceId: options.instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: args.threadId,
                ownerNodeId: null,
                nativeThreadRef: nativeRef(opened.sessionId),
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
          driver: QODER_PROVIDER,
          providerThread: thread,
        });
        return thread;
      });

      const validateAttachedThread = (candidate: OrchestrationV2ProviderThread): boolean =>
        thread !== undefined &&
        workerSession !== undefined &&
        candidate.driver === QODER_PROVIDER &&
        candidate.providerInstanceId === options.instanceId &&
        candidate.appThreadId === thread.appThreadId &&
        candidate.nativeThreadRef?.nativeId === workerSession.sessionId;

      const startTurnInternal = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
        compact = false,
      ) {
        if (!validateAttachedThread(turnInput.providerThread) || broken || closed) {
          return yield* protocolError(
            `${brand.displayName} thread is not attached to this session`,
          );
        }
        if (activeTurn !== undefined) {
          return yield* protocolError(
            `${brand.displayName} already has an active turn; wait for it to finish or steer it`,
            undefined,
            "previous_turn_active",
          );
        }
        const sessionRef = workerSession!;

        const { targetModel, targetEffort } = yield* syncRuntimeSelection(
          sessionRef,
          turnInput.modelSelection,
          turnInput.runtimePolicy,
        );

        let content: QoderUserContent;
        if (compact) {
          const customText = turnInput.message.text.trim();
          content = customText.startsWith("/compact") ? customText : "/compact";
        } else {
          const prefixBlocks: Array<string> = [];
          if (!runtimeInstructionsSent) {
            prefixBlocks.push(
              buildRuntimeInstructions({
                agentFeedback:
                  mcpSession !== undefined ? (turnInput.agentFeedback ?? "off") : "off",
                harness: brand.displayName,
                model: targetModel,
                reasoningEffort: targetEffort,
                runtimePolicy: turnInput.runtimePolicy,
              }),
            );
          }
          const appContextText = formatAppContextNotes(turnInput.appContext, seenAppContext);
          if (appContextText.length > 0) {
            prefixBlocks.push(appContextText);
          }
          content = yield* formatUserContent({
            message: turnInput.message,
            prefixBlocks,
          });
        }

        const startedAt = yield* DateTime.now;
        const nativeId = `turn-${++turnCounter}`;
        const providerTurn: OrchestrationV2ProviderTurn = {
          id: idAllocator.derive.providerTurn({
            driver: QODER_PROVIDER,
            nativeTurnId: `${options.instanceId}:${sessionRef.sessionId}:${nativeId}`,
          }),
          providerThreadId: turnInput.providerThread.id,
          nodeId: turnInput.rootNodeId,
          runAttemptId: turnInput.attemptId,
          nativeTurnRef: nativeRef(nativeId, "weak"),
          ordinal: turnInput.providerTurnOrdinal,
          status: "running",
          startedAt,
          completedAt: null,
        };

        const turn: ActiveQoderTurn = {
          input: turnInput,
          providerTurn,
          nativeId,
          ordinals: new Map(),
          startedAtMap: new Map(),
          nextOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
          messageSeq: 0,
          currentMessageKey: "",
          activeBlocksByIndex: new Map(),
          textBlocksByMessageKey: new Map(),
          dirtyBlocks: new Set(),
          toolCalls: new Map(),
          toolIndexMap: new Map(),
          pendingSubagentLaunches: new Map(),
          retries: [],
          pendingSteerMessageIds: [],
          done: yield* Deferred.make<void>(),
          currentMessageUsage: {
            inputTokens: 0,
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
          },
          cumulativeInputTokens: 0,
          cumulativeOutputTokens: 0,
          cumulativeCachedTokens: 0,
          cumulativeCacheCreationTokens: 0,
          emittedAssistantText: false,
          flushScheduled: false,
          interruptRequested: false,
          compact,
          settled: false,
        };

        yield* eventPermit.withPermits(1)(
          Effect.gen(function* () {
            thread = turnInput.providerThread;
            activeTurn = turn;
            if (!compact) {
              upsertSnapshotMessage({
                id: turnInput.message.messageId,
                threadId: turnInput.threadId,
                runId: turnInput.runId,
                nodeId: turnInput.rootNodeId,
                role: "user",
                text: turnInput.message.text,
                attachments: [...turnInput.message.attachments],
                streaming: false,
                createdBy: turnInput.message.createdBy,
                creationSource: turnInput.message.creationSource,
                createdAt: startedAt,
                updatedAt: startedAt,
              });
            }
            yield* emit({
              type: "provider_turn.updated",
              driver: QODER_PROVIDER,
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

        yield* sessionRef.sendUserMessage({ content }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (!compact) runtimeInstructionsSent = true;
            }),
          ),
          Effect.mapError((cause) =>
            protocolError(
              `Failed to send user message to ${brand.displayName}: ${cause.message}`,
              cause,
            ),
          ),
          Effect.onError((cause) => {
            const squashed = Cause.squash(cause);
            const detail =
              squashed instanceof Error && squashed.message
                ? squashed.message
                : `${brand.displayName} could not start the turn.`;
            return eventPermit.withPermits(1)(finishTurn(turn, "failed", detail, "reusable"));
          }),
        );
      });

      const buildThreadSnapshot = (
        current: OrchestrationV2ProviderThread,
      ): ProviderAdapter.ProviderAdapterV2ThreadSnapshot => ({
        providerThread: current,
        messages: [...snapshotMessages],
        runtimeRequests: [...pendingRequests.values()].map((entry) => entry.request),
      });

      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: options.instanceId,
        driver: QODER_PROVIDER,
        providerSessionId: input.providerSessionId,
        providerSession: sessionEntity,
        events: Stream.fromQueue(events),
        backgroundTasksEndWithProcess: true,
        hasPendingBackgroundWork: Effect.sync(() => activeSubagents.size > 0),
        getModelContextWindow,

        ensureThread: (args) =>
          registerThread(args).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: QODER_PROVIDER,
                  threadId: args.threadId,
                  cause,
                }),
            ),
          ),

        resumeThread: (args) =>
          registerThread({
            threadId: args.threadId ?? args.providerThread.appThreadId ?? input.threadId,
            modelSelection: args.modelSelection ?? input.modelSelection,
            runtimePolicy: args.runtimePolicy ?? input.runtimePolicy,
            existingProviderThread: args.providerThread,
          }).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: QODER_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: args.providerThread.id,
                  cause,
                }),
            ),
          ),

        forkThread: Effect.fn("QoderAdapterV2.forkThread")(
          function* (forkInput) {
            if (activeTurn !== undefined) {
              return yield* protocolError(
                `Cannot fork ${brand.displayName} thread while a turn is active`,
              );
            }
            const source = forkInput.sourceProviderThread;
            const sourceNativeId = source.nativeThreadRef?.nativeId;
            if (sourceNativeId === undefined || sourceNativeId === null) {
              return yield* protocolError(
                `${brand.displayName} fork source has no native session ID`,
              );
            }

            const opened = yield* openWorkerSession({
              modelSelection: forkInput.modelSelection ?? input.modelSelection,
              runtimePolicy: forkInput.runtimePolicy ?? input.runtimePolicy,
              resumeSessionId: sourceNativeId,
              forkSession: true,
            });

            const forkedAt = yield* DateTime.now;
            const forkedThread: OrchestrationV2ProviderThread = {
              id: idAllocator.derive.providerThread({
                driver: QODER_PROVIDER,
                providerInstanceId: options.instanceId,
                nativeThreadId: opened.sessionId,
              }),
              driver: QODER_PROVIDER,
              providerInstanceId: options.instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: forkInput.targetThreadId,
              ownerNodeId: forkInput.ownerNodeId ?? null,
              nativeThreadRef: nativeRef(opened.sessionId),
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
            yield* emit({
              type: "provider_thread.updated",
              driver: QODER_PROVIDER,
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
                    driver: QODER_PROVIDER,
                    providerThreadId: forkInput.sourceProviderThread.id,
                    cause,
                  }),
              ),
            ),
        ),

        unloadThread: Effect.fn("QoderAdapterV2.unloadThread")(
          function* (unloadInput) {
            if (thread === undefined || unloadInput.providerThread.id !== thread.id) {
              return;
            }
            yield* closeActiveWorkerSession(unloadInput.awaitClosed === true);
            thread = undefined;
            runtimeInstructionsSent = false;
          },
          (effect) => effect.pipe(commands.withPermits(1)),
        ),

        applyModelSelection: Effect.fn("QoderAdapterV2.applyModelSelection")(
          function* (args) {
            if (!validateAttachedThread(args.providerThread) || broken || closed) {
              return;
            }
            yield* syncRuntimeSelection(workerSession!, args.modelSelection);
          },
          (effect) => effect.pipe(commands.withPermits(1)),
        ),

        startTurn: (args) =>
          startTurnInternal(args, false).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: QODER_PROVIDER,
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
                  driver: QODER_PROVIDER,
                  threadId: args.threadId,
                  providerThreadId: args.providerThread.id,
                  runId: args.runId,
                  cause,
                }),
            ),
          ),

        steerTurn: Effect.fn("QoderAdapterV2.steerTurn")(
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
              return yield* protocolError(`This ${brand.displayName} turn cannot be steered`);
            }
            const sessionRef = workerSession!;
            if (args.modelSelection !== undefined) {
              yield* syncRuntimeSelection(sessionRef, args.modelSelection);
            }
            const appContextText = formatAppContextNotes(args.appContext, seenAppContext);
            const content = yield* formatUserContent({
              message: args.message,
              ...(appContextText.length > 0 ? { prefixBlocks: [appContextText] } : {}),
            });
            yield* sessionRef
              .sendUserMessage({ content, priority: "next" })
              .pipe(
                Effect.mapError((cause) =>
                  protocolError(
                    `Failed to steer ${brand.displayName} turn: ${cause.message}`,
                    cause,
                  ),
                ),
              );
            yield* eventPermit.withPermits(1)(
              Effect.gen(function* () {
                if (activeTurn !== turn || turn.settled) return;
                turn.pendingSteerMessageIds.push(args.message.messageId);
                yield* emit({
                  type: "steer.updated",
                  driver: QODER_PROVIDER,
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
                    driver: QODER_PROVIDER,
                    providerThreadId: args.providerThread.id,
                    providerTurnId: args.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),

        interruptTurn: Effect.fn("QoderAdapterV2.interruptTurn")(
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
              return yield* protocolError(`This ${brand.displayName} turn is no longer active`);
            }
            turn.interruptRequested = true;
            yield* workerSession!
              .interrupt(options.requestTimeoutMs)
              .pipe(
                Effect.mapError((cause) =>
                  protocolError(
                    `Failed to interrupt ${brand.displayName} turn: ${cause.message}`,
                    cause,
                  ),
                ),
              );
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterInterruptError({
                    driver: QODER_PROVIDER,
                    providerThreadId: args.providerThread.id,
                    providerTurnId: args.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),

        respondToRuntimeRequest: Effect.fn("QoderAdapterV2.respondToRuntimeRequest")(
          function* (responseInput) {
            const entry = pendingRequests.get(responseInput.requestId);
            if (entry === undefined) {
              return yield* protocolError(
                `${brand.displayName} runtime request ${responseInput.requestId} is no longer pending`,
              );
            }
            const sessionRef = workerSession;
            if (sessionRef === undefined || closed || broken) {
              return yield* protocolError(
                `${brand.displayName} session is closed and cannot answer request ${responseInput.requestId}`,
              );
            }

            const payload =
              entry.kind === "user_input"
                ? buildQoderAskUserQuestionControlResponse({
                    answers: responseInput.answers,
                    feedback: responseInput.feedback,
                    originalInput: entry.canUseTool.input,
                    toolUseId: entry.canUseTool.toolUseId,
                  })
                : buildQoderPermissionControlResponse({
                    decision: responseInput.decision,
                    feedback: responseInput.feedback,
                    originalInput: entry.canUseTool.input,
                    suggestions: entry.canUseTool.suggestions,
                    toolUseId: entry.canUseTool.toolUseId,
                  });

            yield* sessionRef
              .sendControlResponse(entry.canUseTool.requestId, payload)
              .pipe(
                Effect.mapError((cause) =>
                  protocolError(
                    `Failed to send ${brand.displayName} control response: ${cause.message}`,
                    cause,
                  ),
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
                    driver: QODER_PROVIDER,
                    requestId: responseInput.requestId,
                    cause,
                  }),
              ),
            ),
        ),

        readThreadSnapshot: Effect.fn("QoderAdapterV2.readThreadSnapshot")(
          function* (snapshotInput) {
            if (!validateAttachedThread(snapshotInput.providerThread)) {
              return yield* protocolError(
                `${brand.displayName} thread is not attached to this session`,
              );
            }
            return buildThreadSnapshot(thread!);
          },
          (effect, snapshotInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                    driver: QODER_PROVIDER,
                    providerThreadId: snapshotInput.providerThread.id,
                    cause,
                  }),
              ),
            ),
        ),

        rollbackThread: Effect.fn("QoderAdapterV2.rollbackThread")(
          function* (rollbackInput) {
            if (activeTurn !== undefined) {
              return yield* protocolError(
                `Cannot roll back ${brand.displayName} thread while a turn is active`,
              );
            }
            if (!validateAttachedThread(rollbackInput.providerThread) || broken || closed) {
              return yield* protocolError(
                `${brand.displayName} thread is not attached to this session`,
              );
            }
            if (rollbackInput.target.type !== "provider_turn") {
              return yield* protocolError(
                `${brand.displayName} rewind requires a target turn with a captured user message ID`,
              );
            }
            const targetTurn = rollbackInput.target.providerTurn;
            const userMessageId =
              turnUserMessageIds.get(targetTurn.id) ??
              (targetTurn.nativeTurnRef?.strength === "strong"
                ? (targetTurn.nativeTurnRef.nativeId ?? undefined)
                : undefined);
            if (userMessageId === undefined) {
              return yield* protocolError(
                `${brand.displayName} rewind is unavailable because no user_message_id was captured for turn ${targetTurn.ordinal}`,
              );
            }
            yield* workerSession!
              .rewind({ userMessageId }, options.requestTimeoutMs)
              .pipe(
                Effect.mapError((cause) =>
                  protocolError(`${brand.displayName} rewind failed: ${cause.message}`, cause),
                ),
              );
            return buildThreadSnapshot(thread!);
          },
          (effect, rollbackInput) =>
            effect.pipe(
              commands.withPermits(1),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRollbackThreadError({
                    driver: QODER_PROVIDER,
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

export type QoderAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost;

export const QoderAdapterV2Driver: ProviderAdapterDriver<QoderSettings, QoderAdapterV2DriverEnv> = {
  driverKind: QODER_PROVIDER,
  configSchema: QoderSettings,
  defaultConfig: (): QoderSettings => DEFAULT_QODER_SETTINGS,
  create: Effect.fn("QoderAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<QoderSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      return yield* makeQoderAdapterV2({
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
              driver: QODER_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create Qoder adapter.",
              cause,
            }),
        ),
      ),
  ),
};
