import {
  ProviderDriverKind,
  type ChatAttachment,
  type MessageId,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderRef,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItemStatus,
  type OrchestrationV2UserInputQuestion,
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type ProviderRequestKind,
  type RuntimeMode,
  type RuntimeRequestId,
  type ServerProviderModel,
  type ToolActivityIcon,
  type ToolActivitySource,
  type TurnItemId,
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
} from "@n1code/provider-core/server/failure";
import * as IdAllocator from "@n1code/provider-core/server/IdAllocator";
import {
  AGENT_THREAD_ENV,
  mergeProviderInstanceEnvironment,
} from "@n1code/provider-core/server/instanceEnvironment";
import { mcpToolPresentation } from "@n1code/provider-core/server/mcpToolPresentation";
import { expandHomePath } from "@n1code/provider-core/server/pathExpansion";
import * as ProviderAdapter from "@n1code/provider-core/server/ProviderAdapter";
import type * as ProviderEventLoggers from "@n1code/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@n1code/provider-core/server/ProviderHost";
import { buildRuntimeInstructions } from "@n1code/provider-core/server/runtimeInstructions";
import { turnScopedSelectionTransition } from "@n1code/provider-core/server/selectionTransition";
import * as HostProcess from "@n1code/shared/HostProcess";
import { imageMimeTypeFromBytes } from "@n1code/shared/image";
import { viewedImagePreviewPath } from "@n1code/shared/mediaPreview";
import { getModelSelectionStringOptionValue } from "@n1code/shared/model";
import {
  dynamicToolTitle,
  formatReadToolLabel,
  formatSearchToolLabel,
} from "@n1code/shared/toolActivity";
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
  STEP_DEFAULT_BINARY,
  STEP_DEFAULT_MODEL,
  StepSettings,
  resolveStepLaunchArgs,
} from "../settings.ts";
import { parseStepCompactCommand } from "./commands.ts";
import { isStepThinkingLevel } from "./modelCapabilities.ts";
import {
  makeStepRpcConnection,
  mergeStepLaunchEnvironment,
  resolveStepLaunchTarget,
  resolveStepModelSlug,
  stepRecordField,
  stepRecordNonEmptyString,
  stepRecordNumber,
  stepRecordString,
  type StepRpcConnection,
  type StepRpcError,
  type StepRpcRecord,
  type StepRpcSpawnOptions,
  type StepRpcTimeoutError,
} from "./rpc.ts";

export const STEP_PROVIDER = ProviderDriverKind.make("step");

const DEFAULT_STEP_SETTINGS = Schema.decodeSync(StepSettings)({});
const STREAM_FLUSH_INTERVAL = Duration.millis(50);
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_TOOL_OUTPUT_CHARS = 32_000;

export interface StepPermissionConfig {
  readonly preset: "ask" | "approve-for-me" | "full-access";
  readonly approvalMode: "confirm" | "auto";
  readonly nonInteractiveApproval: "allow" | "deny";
}

export function runtimeModeToStepPermissionPreset(mode: RuntimeMode): StepPermissionConfig {
  switch (mode) {
    case "approval-required":
      return {
        preset: "ask",
        approvalMode: "confirm",
        nonInteractiveApproval: "deny",
      };
    case "auto-accept-edits":
      return {
        preset: "approve-for-me",
        approvalMode: "auto",
        nonInteractiveApproval: "allow",
      };
    case "full-access":
    default:
      return {
        preset: "full-access",
        approvalMode: "auto",
        nonInteractiveApproval: "allow",
      };
  }
}

export const StepProviderCapabilitiesV2 = {
  runtimePolicy: { enforcement: "native" },
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: false,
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
    supportsQueuedMessages: false,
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
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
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
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "weak",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
  orchestration: {
    canRunAsWorker: true,
    canLeadOrchestration: false,
    degradedReason: "provider_unsupported",
  },
} satisfies OrchestrationV2ProviderCapabilities;

export interface StepAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: StepSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly modelCatalog?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  readonly nativeEventLogger?: ProviderEventLoggers.EventNdjsonLogger;
  readonly requestTimeoutMs?: number;
  readonly createRpcConnection?: (
    options: StepRpcSpawnOptions,
  ) => Effect.Effect<StepRpcConnection, StepRpcError | StepRpcTimeoutError, Scope.Scope>;
}

export type StepAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | IdAllocator.IdAllocatorV2
  | ProviderHost.ProviderHost;

// ── Internal Session Types ────────────────────────────────────────────────────

interface StepStreamItem {
  readonly itemId: TurnItemId;
  readonly nativeItemId: string;
  readonly kind: "assistant_message" | "reasoning";
  readonly messageId: MessageId | undefined;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  text: string;
  completed: boolean;
  dirty: boolean;
  flushFiber: Fiber.Fiber<void, never> | null;
}

interface StepToolItemState {
  readonly itemId: TurnItemId;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  output: string;
}

interface StepPendingPrompt {
  readonly requestId: RuntimeRequestId;
  readonly itemId: TurnItemId;
  readonly nativeRequestId: string;
  readonly method: "confirm" | "select" | "input" | "editor";
  readonly approvalKey: string | undefined;
  readonly questionId: string | undefined;
  readonly ordinal: number;
  readonly createdAt: DateTime.Utc;
  runtimeRequest: OrchestrationV2RuntimeRequest;
}

interface StepCompactionState {
  readonly itemId: TurnItemId;
  readonly nativeItemId: string;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
}

interface StepProviderRetryState {
  readonly itemId: TurnItemId;
  readonly nativeItemId: string;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  readonly retry: OrchestrationV2ProviderRetry;
  readonly failure: OrchestrationV2ProviderFailure;
}

interface StepTurnState {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly startedAt: DateTime.Utc;
  providerTurn: OrchestrationV2ProviderTurn;
  node: OrchestrationV2ExecutionNode;
  nextOrdinal: number;
  messageOrdinal: number;
  readonly streamItems: Map<string, StepStreamItem>;
  readonly toolItems: Map<string, StepToolItemState>;
  readonly unreadSteers: Array<MessageId>;
  activeCompaction: StepCompactionState | null;
  activeProviderRetry: StepProviderRetryState | null;
  failure: OrchestrationV2ProviderFailure | null;
  reportedModel: string | undefined;
  tokenUsage: OrchestrationV2ProviderTurnTokenUsage | undefined;
  interrupted: boolean;
  settled: boolean;
}

interface StepThreadState {
  providerThread: OrchestrationV2ProviderThread;
  sessionFile: string | undefined;
  activeTurn: StepTurnState | null;
  currentModelSlug: string | undefined;
  currentThinkingLevel: string | undefined;
  currentInteractionMode: ProviderInteractionMode;
  contextWindowByModel: Map<string, number>;
}

interface StepInlineImage {
  readonly type: "image";
  readonly data: string;
  readonly mimeType: string;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeProviderRef(
  nativeId: string,
  strength: OrchestrationV2ProviderRef["strength"] = "strong",
): OrchestrationV2ProviderRef {
  return {
    driver: STEP_PROVIDER,
    nativeId,
    strength,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return Predicate.isObject(value) && !Array.isArray(value) ? value : {};
}

function nonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const rounded = Math.trunc(value);
  return rounded >= 0 ? rounded : undefined;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…(truncated)`;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    const record = asRecord(block);
    const type = stepRecordString(record, "type");
    if (type === "text" || type === "thinking") {
      const text = stepRecordString(record, "text") ?? stepRecordString(record, "thinking");
      if (text) parts.push(text);
    }
  }
  return parts.join("\n").trim();
}

function extractToolResultText(result: unknown): string {
  if (typeof result === "string") return truncateText(result, MAX_TOOL_OUTPUT_CHARS);
  const record = asRecord(result);
  const contentText = extractTextFromContent(record["content"]);
  if (contentText.length > 0) return truncateText(contentText, MAX_TOOL_OUTPUT_CHARS);
  const output = stepRecordString(record, "output") ?? stepRecordString(record, "text");
  if (output !== undefined) return truncateText(output, MAX_TOOL_OUTPUT_CHARS);
  try {
    const serialized = JSON.stringify(result);
    if (serialized && serialized !== "{}" && serialized !== "null") {
      return truncateText(serialized, MAX_TOOL_OUTPUT_CHARS);
    }
  } catch {
    // Ignore non-serializable tool output
  }
  return "";
}

function extractFilePathArg(args: Record<string, unknown>): string | undefined {
  return (
    stepRecordNonEmptyString(args, "path") ??
    stepRecordNonEmptyString(args, "file_path") ??
    stepRecordNonEmptyString(args, "filePath") ??
    stepRecordNonEmptyString(args, "file")
  );
}

function extractCommandArg(args: Record<string, unknown>): string {
  return (
    stepRecordString(args, "command") ??
    stepRecordString(args, "cmd") ??
    stepRecordString(args, "script") ??
    ""
  );
}

function classifyToolPresentation(
  toolName: string,
  args: Record<string, unknown>,
): {
  readonly title: string;
  readonly toolIcon?: ToolActivityIcon;
  readonly toolSource?: ToolActivitySource;
  readonly viewedImagePath?: string;
} {
  const lower = toolName.toLowerCase();
  if (lower === "read" || lower === "read_file") {
    const filePath = extractFilePathArg(args);
    const preview = filePath ? viewedImagePreviewPath(filePath) : undefined;
    return {
      title: formatReadToolLabel(filePath ?? "file"),
      ...(preview ? { viewedImagePath: preview } : {}),
    };
  }
  if (lower === "grep" || lower === "find" || lower === "ls" || lower === "search_files") {
    return {
      title: formatSearchToolLabel(args) ?? (lower === "ls" ? "List files" : "Search"),
    };
  }
  const mcp = mcpToolPresentation({ toolName });
  if (mcp !== undefined) {
    return {
      title: mcp.title ?? dynamicToolTitle(toolName, args) ?? toolName,
      ...(mcp.toolIcon !== undefined ? { toolIcon: mcp.toolIcon } : {}),
      ...(mcp.toolSource !== undefined ? { toolSource: mcp.toolSource } : {}),
    };
  }
  return {
    title: dynamicToolTitle(toolName, args) ?? toolName,
  };
}

function classifyApprovalKind(title: string, message: string): ProviderRequestKind {
  const combined = `${title} ${message}`.toLowerCase();
  if (combined.includes("bash") || combined.includes("command") || combined.includes("shell")) {
    return "command";
  }
  if (combined.includes("read")) return "file-read";
  return "file-change";
}

function buildApprovalOptions(): ReadonlyArray<ProviderApprovalOption> {
  return [
    { decision: "accept", label: "Allow once" },
    { decision: "acceptForSession", label: "Allow for session" },
    { decision: "decline", label: "Deny" },
  ];
}

const extractInlineImageAttachments = Effect.fn("StepAdapterV2.extractInlineImageAttachments")(
  function* (
    attachments: ReadonlyArray<ChatAttachment>,
    resolveAttachmentPath: (attachment: ChatAttachment) => string | null,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const images: StepInlineImage[] = [];

    for (const attachment of attachments) {
      if (!isProviderNativeImageAttachment(attachment)) continue;
      const resolvedPath = resolveAttachmentPath(attachment);
      if (resolvedPath === null) continue;
      const bytes = yield* fs.readFile(resolvedPath).pipe(Effect.orElseSucceed(() => undefined));
      if (bytes === undefined || bytes.byteLength === 0) continue;
      const mimeType = imageMimeTypeFromBytes(bytes) ?? attachment.mimeType;
      images.push({
        type: "image",
        data: Buffer.from(bytes).toString("base64"),
        mimeType,
      });
    }
    return images;
  },
);

function extractHistoricalMessagesFromStepEntries(
  rawMessages: unknown,
  providerThread: OrchestrationV2ProviderThread,
  defaultTimestamp: DateTime.Utc,
  deriveMessageId: (nativeItemId: string) => MessageId,
): ReadonlyArray<OrchestrationV2ConversationMessage> {
  if (!Array.isArray(rawMessages) || providerThread.appThreadId === null) return [];
  const threadId = providerThread.appThreadId;
  const messages: OrchestrationV2ConversationMessage[] = [];
  let index = 0;
  for (const entry of rawMessages) {
    const record = asRecord(entry);
    const role = stepRecordString(record, "role");
    if (role !== "user" && role !== "assistant") continue;
    const text = extractTextFromContent(record["content"]);
    if (text.length === 0) continue;
    const ts = stepRecordNumber(record, "timestamp");
    const createdAt =
      ts !== undefined
        ? Option.getOrElse(DateTime.make(ts), () => defaultTimestamp)
        : defaultTimestamp;
    index += 1;
    messages.push({
      id: deriveMessageId(`history:${providerThread.id}:${index}`),
      threadId,
      runId: null,
      nodeId: null,
      role,
      text,
      attachments: [],
      createdAt,
      updatedAt: createdAt,
      streaming: false,
      createdBy: role === "user" ? "user" : "agent",
      creationSource: "provider",
    });
  }
  return messages;
}

// ── Adapter Factory ───────────────────────────────────────────────────────────

export const makeStepAdapterV2 = Effect.fn("makeStepAdapterV2")(function* (
  options: StepAdapterV2Options,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;

  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const openSession = Effect.fn("StepAdapterV2.openSession")(function* (
    openInput: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
  ) {
    const scope = yield* Effect.scope;
    const now = yield* DateTime.now;
    const providerSessionId = openInput.providerSessionId;

    const resolvedLaunchArgs = resolveStepLaunchArgs(options.settings.launchArgs);
    if (!resolvedLaunchArgs.ok) {
      return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver: STEP_PROVIDER,
        providerSessionId,
        cause: new Error(resolvedLaunchArgs.message),
      });
    }

    const cwd = openInput.runtimePolicy.cwd ?? (yield* HostProcess.WorkingDirectory);
    const permissionConfig = runtimeModeToStepPermissionPreset(openInput.runtimePolicy.runtimeMode);

    const launchTarget = yield* resolveStepLaunchTarget(options.settings, options.environment).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );

    const sessionDir = pathService.join(host.paths.providerStatusCacheDir, "step-sessions");
    yield* fileSystem.makeDirectory(sessionDir, { recursive: true }).pipe(Effect.ignore);

    const resumeSessionFile =
      openInput.initialNativeThreadId && openInput.initialNativeThreadId.trim().length > 0
        ? openInput.initialNativeThreadId.trim()
        : undefined;

    const launchArgs: string[] = [
      ...launchTarget.prefixArgs,
      "--mode",
      "rpc",
      "--include-live-events",
      "--no-update-check",
      "--approval-mode",
      permissionConfig.approvalMode,
      "--non-interactive-approval",
      permissionConfig.nonInteractiveApproval,
      "--session-dir",
      sessionDir,
      ...(resumeSessionFile ? ["--session", resumeSessionFile] : []),
      ...(openInput.runtimePolicy.interactionMode === "plan" ? ["--plan"] : []),
      ...resolvedLaunchArgs.args,
    ];

    const env = mergeStepLaunchEnvironment(options.environment, {
      ...launchTarget.envOverrides,
      [AGENT_THREAD_ENV]: openInput.threadId,
      STEPCODE_DISABLE_PI_SERVICES: "1",
      STEP_PERMISSION_PRESET: permissionConfig.preset,
      STEP_APPROVAL_MODE: permissionConfig.approvalMode,
      STEP_NON_INTERACTIVE_APPROVAL: permissionConfig.nonInteractiveApproval,
    });

    const spawnOpts: StepRpcSpawnOptions = {
      command: launchTarget.command,
      args: launchArgs,
      cwd,
      env,
    };

    const connection = yield* (
      options.createRpcConnection
        ? options.createRpcConnection(spawnOpts)
        : makeStepRpcConnection(spawnOpts).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          )
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver: STEP_PROVIDER,
            providerSessionId,
            cause,
          }),
      ),
    );

    const eventsQueue = yield* Queue.unbounded<
      ProviderAdapter.ProviderAdapterV2Event,
      Cause.Done
    >();
    const sessionLock = yield* Semaphore.make(1);
    const pendingPrompts = new Map<RuntimeRequestId, StepPendingPrompt>();
    const sessionApprovals = new Set<string>();
    const extensionStatuses = new Map<string, string>();
    let closed = false;
    let localTurnCounter = 0;
    let runtimeInstructionsSent = false;

    const emitEvent = (event: ProviderAdapter.ProviderAdapterV2Event) =>
      Queue.offer(eventsQueue, event).pipe(Effect.asVoid);

    let providerSession: OrchestrationV2ProviderSession = {
      id: providerSessionId,
      driver: STEP_PROVIDER,
      providerInstanceId: options.instanceId,
      status: "starting",
      cwd,
      model: openInput.modelSelection.model || STEP_DEFAULT_MODEL,
      capabilities: StepProviderCapabilitiesV2,
      extensionStatuses: [],
      createdAt: now,
      updatedAt: now,
      lastError: null,
    };

    const updateProviderSession = Effect.fn("StepAdapterV2.updateProviderSession")(function* (
      status: OrchestrationV2ProviderSession["status"],
      lastError: string | null,
      model?: string | null,
    ) {
      const updatedAt = yield* DateTime.now;
      providerSession = {
        ...providerSession,
        status,
        lastError,
        ...(model !== undefined ? { model } : {}),
        extensionStatuses: [...extensionStatuses.entries()]
          .slice(0, 32)
          .map(([key, text]) => ({ key, text })),
        updatedAt,
      };
      yield* emitEvent({
        type: "provider_session.updated",
        driver: STEP_PROVIDER,
        providerSession,
      });
    });

    const rpcRequest = (record: StepRpcRecord, timeoutMs = requestTimeoutMs) =>
      connection.request(record, timeoutMs);

    const initialState = yield* rpcRequest({ type: "get_state" }).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const availableModelsData = yield* rpcRequest({ type: "get_available_models" }).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const reportedModels = stepRecordField(availableModelsData, "models");
    const contextWindowByModel = new Map<string, number>();
    if (Array.isArray(reportedModels)) {
      for (const model of reportedModels) {
        const prov = stepRecordString(model, "provider");
        const id = stepRecordString(model, "id");
        const ctxWindow = stepRecordNumber(model, "contextWindow");
        if (prov && id && ctxWindow !== undefined && ctxWindow > 0) {
          contextWindowByModel.set(`${prov}/${id}`, Math.trunc(ctxWindow));
        }
      }
    }

    const initialModelRecord = stepRecordField(initialState, "model");
    const initialModelProvider = stepRecordString(initialModelRecord, "provider");
    const initialModelId = stepRecordString(initialModelRecord, "id");
    const initialModelSlug =
      initialModelProvider && initialModelId
        ? `${initialModelProvider}/${initialModelId}`
        : undefined;
    const initialSessionFile = stepRecordNonEmptyString(initialState, "sessionFile");
    const initialThinkingLevel = stepRecordString(initialState, "thinkingLevel");

    let threadState: StepThreadState | null = null;

    const applyModelAndThinking = Effect.fn("StepAdapterV2.applyModelAndThinking")(function* (
      state: StepThreadState,
      selection: ModelSelection | undefined,
    ) {
      if (selection === undefined) return;
      const requestedModel = selection.model.trim();
      if (
        requestedModel.length > 0 &&
        requestedModel !== "default" &&
        requestedModel !== state.currentModelSlug
      ) {
        const parsed = resolveStepModelSlug(requestedModel, reportedModels);
        if (parsed !== null) {
          const applied = yield* rpcRequest({
            type: "set_model",
            provider: parsed.provider,
            modelId: parsed.modelId,
          }).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (applied) {
            state.currentModelSlug = `${parsed.provider}/${parsed.modelId}`;
            yield* updateProviderSession(
              providerSession.status,
              providerSession.lastError,
              state.currentModelSlug,
            );
          }
        }
      }

      const requestedThinking = getModelSelectionStringOptionValue(selection, "thinking");
      if (
        requestedThinking !== undefined &&
        isStepThinkingLevel(requestedThinking) &&
        requestedThinking !== state.currentThinkingLevel
      ) {
        const applied = yield* rpcRequest({
          type: "set_thinking_level",
          level: requestedThinking,
        }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (applied) {
          state.currentThinkingLevel = requestedThinking;
        }
      }
    });

    // ── Stream & Tool Emitters ────────────────────────────────────────────────

    const nextOrdinal = (turn: StepTurnState): number => {
      turn.nextOrdinal += 1;
      return turn.nextOrdinal;
    };

    const makeBaseTurnItemFields = (
      turn: StepTurnState,
      itemId: TurnItemId,
      nativeItemId: string,
      ordinal: number,
      status: OrchestrationV2TurnItemStatus,
      title: string | null,
      startedAt: DateTime.Utc,
      updatedAt: DateTime.Utc,
    ) => ({
      id: itemId,
      threadId: turn.input.threadId,
      runId: turn.input.runId,
      nodeId: turn.node.id,
      providerThreadId: turn.providerTurn.providerThreadId,
      providerTurnId: turn.providerTurn.id,
      nativeItemRef: makeProviderRef(nativeItemId),
      parentItemId: null,
      ordinal,
      status,
      title,
      startedAt,
      completedAt:
        status === "completed" || status === "failed" || status === "cancelled" ? updatedAt : null,
      createdAt: startedAt,
      updatedAt,
    });

    const emitStreamItem = Effect.fn("StepAdapterV2.emitStreamItem")(function* (
      turn: StepTurnState,
      item: StepStreamItem,
      status: OrchestrationV2TurnItemStatus,
    ) {
      const updatedAt = yield* DateTime.now;
      const streaming = status === "running";
      const base = makeBaseTurnItemFields(
        turn,
        item.itemId,
        item.nativeItemId,
        item.ordinal,
        status,
        null,
        item.startedAt,
        updatedAt,
      );
      if (item.kind === "assistant_message") {
        const messageId =
          item.messageId ??
          idAllocator.derive.messageFromProviderItem({
            driver: STEP_PROVIDER,
            nativeItemId: item.nativeItemId,
          });
        yield* emitEvent({
          type: "turn_item.updated",
          driver: STEP_PROVIDER,
          turnItem: {
            ...base,
            type: "assistant_message",
            messageId,
            text: item.text,
            streaming,
          },
        });
        yield* emitEvent({
          type: "message.updated",
          driver: STEP_PROVIDER,
          message: {
            id: messageId,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: turn.node.id,
            role: "assistant",
            text: item.text,
            attachments: [],
            createdAt: item.startedAt,
            updatedAt,
            streaming,
            createdBy: "agent",
            creationSource: "provider",
          },
        });
      } else {
        yield* emitEvent({
          type: "turn_item.updated",
          driver: STEP_PROVIDER,
          turnItem: {
            ...base,
            type: "reasoning",
            text: item.text,
            streaming,
          },
        });
      }
    });

    const streamItemKey = (
      turn: StepTurnState,
      kind: StepStreamItem["kind"],
      contentIndex: number,
    ) => `${turn.providerTurn.id}:${turn.messageOrdinal}:${kind}:${contentIndex}`;

    const ensureStreamItem = Effect.fn("StepAdapterV2.ensureStreamItem")(function* (
      turn: StepTurnState,
      kind: StepStreamItem["kind"],
      contentIndex: number,
    ) {
      const key = streamItemKey(turn, kind, contentIndex);
      const existing = turn.streamItems.get(key);
      if (existing !== undefined) return existing;
      const itemId = idAllocator.derive.turnItemFromProviderItem({
        driver: STEP_PROVIDER,
        nativeItemId: key,
      });
      const messageId =
        kind === "assistant_message"
          ? idAllocator.derive.messageFromProviderItem({
              driver: STEP_PROVIDER,
              nativeItemId: key,
            })
          : undefined;
      const startedAt = yield* DateTime.now;
      const created: StepStreamItem = {
        itemId,
        nativeItemId: key,
        kind,
        messageId,
        ordinal: nextOrdinal(turn),
        startedAt,
        text: "",
        completed: false,
        dirty: false,
        flushFiber: null,
      };
      turn.streamItems.set(key, created);
      return created;
    });

    const scheduleStreamFlush = Effect.fn("StepAdapterV2.scheduleStreamFlush")(function* (
      turn: StepTurnState,
      item: StepStreamItem,
    ) {
      item.dirty = true;
      if (item.flushFiber !== null) return;
      item.flushFiber = yield* Effect.sleep(STREAM_FLUSH_INTERVAL).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            item.flushFiber = null;
            if (item.completed || !item.dirty) return Effect.void;
            item.dirty = false;
            return emitStreamItem(turn, item, "running");
          }),
        ),
        Effect.forkIn(scope),
      );
    });

    const completeStreamItem = Effect.fn("StepAdapterV2.completeStreamItem")(function* (
      turn: StepTurnState,
      item: StepStreamItem,
      finalText?: string,
    ) {
      if (item.flushFiber !== null) {
        yield* Fiber.interrupt(item.flushFiber);
        item.flushFiber = null;
      }
      if (finalText !== undefined && finalText.length >= item.text.length) {
        item.text = finalText;
      }
      item.dirty = false;
      item.completed = true;
      if (item.text.length === 0) return;
      yield* emitStreamItem(turn, item, "completed");
    });

    const completeOpenStreamItems = Effect.fn("StepAdapterV2.completeOpenStreamItems")(function* (
      turn: StepTurnState,
    ) {
      for (const item of turn.streamItems.values()) {
        if (!item.completed) {
          yield* completeStreamItem(turn, item);
        }
      }
    });

    const emitToolItem = Effect.fn("StepAdapterV2.emitToolItem")(function* (
      turn: StepTurnState,
      event: StepRpcRecord,
      phase: "start" | "update" | "end",
    ) {
      const toolCallId =
        stepRecordNonEmptyString(event, "toolCallId") ??
        `tool:${turn.providerTurn.id}:${turn.nextOrdinal + 1}`;
      const toolName = stepRecordNonEmptyString(event, "toolName") ?? "tool";
      const args = asRecord(event["args"]);

      let toolState = turn.toolItems.get(toolCallId);
      if (toolState === undefined) {
        const itemId = idAllocator.derive.turnItemFromProviderItem({
          driver: STEP_PROVIDER,
          nativeItemId: `${turn.providerTurn.id}:tool:${toolCallId}`,
        });
        const startedAt = yield* DateTime.now;
        toolState = {
          itemId,
          toolCallId,
          toolName,
          args,
          ordinal: nextOrdinal(turn),
          startedAt,
          output: "",
        };
        turn.toolItems.set(toolCallId, toolState);
      }

      if (phase === "update") {
        const partial = extractToolResultText(event["partialResult"]);
        if (partial.length > 0) toolState.output = partial;
      } else if (phase === "end") {
        const finalOut = extractToolResultText(event["result"]);
        if (finalOut.length > 0) toolState.output = finalOut;
      }

      const isError = event["isError"] === true;
      const status: OrchestrationV2TurnItemStatus =
        phase === "end" ? (isError ? "failed" : "completed") : "running";
      const updatedAt = yield* DateTime.now;

      const lowerName = toolState.toolName.toLowerCase();
      if (lowerName === "bash" || lowerName === "powershell" || lowerName === "run_command") {
        const command = extractCommandArg(toolState.args);
        yield* emitEvent({
          type: "turn_item.updated",
          driver: STEP_PROVIDER,
          turnItem: {
            ...makeBaseTurnItemFields(
              turn,
              toolState.itemId,
              toolCallId,
              toolState.ordinal,
              status,
              command || toolState.toolName,
              toolState.startedAt,
              updatedAt,
            ),
            type: "command_execution",
            input: command || toolState.toolName,
            ...(toolState.output.length > 0 ? { output: toolState.output } : {}),
            ...(isError ? { outputIndicatesFailure: true } : {}),
          },
        });
        return;
      }

      if (
        lowerName === "edit" ||
        lowerName === "edit_file" ||
        lowerName === "write" ||
        lowerName === "write_file"
      ) {
        const fileName = extractFilePathArg(toolState.args) ?? "file";
        const oldStr =
          stepRecordString(toolState.args, "oldText") ??
          stepRecordString(toolState.args, "old_string") ??
          stepRecordString(toolState.args, "oldStr");
        const newStr =
          stepRecordString(toolState.args, "newText") ??
          stepRecordString(toolState.args, "new_string") ??
          stepRecordString(toolState.args, "newStr") ??
          stepRecordString(toolState.args, "content");
        yield* emitEvent({
          type: "turn_item.updated",
          driver: STEP_PROVIDER,
          turnItem: {
            ...makeBaseTurnItemFields(
              turn,
              toolState.itemId,
              toolCallId,
              toolState.ordinal,
              status,
              fileName,
              toolState.startedAt,
              updatedAt,
            ),
            type: "file_change",
            fileName,
            ...(oldStr !== undefined ? { oldStr } : {}),
            ...(newStr !== undefined ? { newStr } : {}),
            ...(toolState.output.length > 0 ? { diffStr: toolState.output } : {}),
          },
        });
        return;
      }

      const presentation = classifyToolPresentation(toolState.toolName, toolState.args);
      yield* emitEvent({
        type: "turn_item.updated",
        driver: STEP_PROVIDER,
        turnItem: {
          ...makeBaseTurnItemFields(
            turn,
            toolState.itemId,
            toolCallId,
            toolState.ordinal,
            status,
            presentation.title,
            toolState.startedAt,
            updatedAt,
          ),
          ...(presentation.toolIcon !== undefined ? { toolIcon: presentation.toolIcon } : {}),
          ...(presentation.toolSource !== undefined ? { toolSource: presentation.toolSource } : {}),
          type: "dynamic_tool",
          toolName: toolState.toolName,
          ...(presentation.viewedImagePath !== undefined
            ? { viewedImagePath: presentation.viewedImagePath }
            : {}),
          input: toolState.args,
          ...(toolState.output.length > 0 ? { output: toolState.output } : {}),
        },
      });
    });

    // ── Interactive Extension UI Requests ─────────────────────────────────────

    const cancelAllPendingPrompts = Effect.fn("StepAdapterV2.cancelAllPendingPrompts")(
      function* () {
        const resolvedAt = yield* DateTime.now;
        for (const [reqId, pending] of pendingPrompts) {
          pendingPrompts.delete(reqId);
          yield* connection
            .send({ type: "extension_ui_response", id: pending.nativeRequestId, cancelled: true })
            .pipe(Effect.ignore);
          const updatedRequest: OrchestrationV2RuntimeRequest = {
            ...pending.runtimeRequest,
            status: "cancelled",
            resolvedAt,
          };
          yield* emitEvent({
            type: "runtime_request.updated",
            driver: STEP_PROVIDER,
            runtimeRequest: updatedRequest,
          });
        }
      },
    );

    const handleExtensionUiRequest = Effect.fn("StepAdapterV2.handleExtensionUiRequest")(function* (
      event: StepRpcRecord,
    ) {
      const nativeRequestId = stepRecordNonEmptyString(event, "id");
      const method = stepRecordNonEmptyString(event, "method");
      if (nativeRequestId === undefined || method === undefined) return;

      if (method === "setStatus") {
        const key = stepRecordNonEmptyString(event, "statusKey");
        const text = stepRecordNonEmptyString(event, "statusText");
        if (key !== undefined) {
          if (text === undefined) extensionStatuses.delete(key);
          else extensionStatuses.set(key, text);
        }
        return;
      }

      if (method === "notify") {
        const turn = threadState?.activeTurn ?? null;
        const message = stepRecordNonEmptyString(event, "message");
        if (turn !== null && message !== undefined) {
          const nativeItemId = `${turn.providerTurn.id}:notice:${nativeRequestId}`;
          const itemId = idAllocator.derive.turnItemFromProviderItem({
            driver: STEP_PROVIDER,
            nativeItemId,
          });
          const nowTs = yield* DateTime.now;
          const notifyType = stepRecordString(event, "notifyType");
          const level =
            notifyType === "error" ? "error" : notifyType === "warning" ? "warning" : "info";
          yield* emitEvent({
            type: "turn_item.updated",
            driver: STEP_PROVIDER,
            turnItem: {
              ...makeBaseTurnItemFields(
                turn,
                itemId,
                nativeItemId,
                nextOrdinal(turn),
                "completed",
                null,
                nowTs,
                nowTs,
              ),
              type: "system_notice",
              message,
              level,
            },
          });
        }
        return;
      }

      if (
        method !== "confirm" &&
        method !== "select" &&
        method !== "input" &&
        method !== "editor"
      ) {
        return;
      }

      const title = stepRecordString(event, "title") ?? "Step Code Request";
      const message = stepRecordString(event, "message") ?? "";
      const approvalKey = `${title.length}:${title}${message}`;

      if (method === "confirm" && sessionApprovals.has(approvalKey)) {
        yield* connection
          .send({ type: "extension_ui_response", id: nativeRequestId, confirmed: true })
          .pipe(Effect.ignore);
        return;
      }

      const state = threadState;
      const turn = state?.activeTurn ?? null;
      if (state === null || turn === null) {
        yield* connection
          .send({ type: "extension_ui_response", id: nativeRequestId, cancelled: true })
          .pipe(Effect.ignore);
        return;
      }

      const requestId = yield* idAllocator.allocate
        .runtimeRequest({
          driver: STEP_PROVIDER,
          providerTurnId: turn.providerTurn.id,
          nativeRequestId,
        })
        .pipe(Effect.orDie);
      const itemId = idAllocator.derive.approvalTurnItem({ requestId });
      const createdAt = yield* DateTime.now;
      const ordinal = nextOrdinal(turn);

      if (method === "confirm") {
        const requestKind = classifyApprovalKind(title, message);
        const runtimeRequest: OrchestrationV2RuntimeRequest = {
          id: requestId,
          nodeId: turn.node.id,
          providerTurnId: turn.providerTurn.id,
          nativeRequestRef: makeProviderRef(nativeRequestId),
          kind: requestKind,
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId,
            supportsFeedback: false,
          },
          createdAt,
          resolvedAt: null,
        };
        pendingPrompts.set(requestId, {
          requestId,
          itemId,
          nativeRequestId,
          method: "confirm",
          approvalKey,
          questionId: undefined,
          ordinal,
          createdAt,
          runtimeRequest,
        });
        yield* updateProviderSession("waiting", null);
        yield* emitEvent({
          type: "runtime_request.updated",
          driver: STEP_PROVIDER,
          runtimeRequest,
        });
        yield* emitEvent({
          type: "turn_item.updated",
          driver: STEP_PROVIDER,
          turnItem: {
            ...makeBaseTurnItemFields(
              turn,
              itemId,
              nativeRequestId,
              ordinal,
              "running",
              title,
              createdAt,
              createdAt,
            ),
            type: "approval_request",
            requestId,
            requestKind,
            prompt: title,
            ...(message.length > 0 ? { reason: message } : {}),
            options: buildApprovalOptions(),
          },
        });
        return;
      }

      const rawOptions = Array.isArray(event["options"])
        ? (event["options"] as ReadonlyArray<unknown>)
            .map((opt) => (typeof opt === "string" ? opt : (stepRecordString(opt, "label") ?? "")))
            .filter((opt) => opt.length > 0)
        : [];
      const questionId = `q-${nativeRequestId}`;
      const question: OrchestrationV2UserInputQuestion = {
        id: questionId,
        header: title,
        question: message || stepRecordString(event, "placeholder") || title,
        options: rawOptions.map((label) => ({ label, description: label })),
      };

      const runtimeRequest: OrchestrationV2RuntimeRequest = {
        id: requestId,
        nodeId: turn.node.id,
        providerTurnId: turn.providerTurn.id,
        nativeRequestRef: makeProviderRef(nativeRequestId),
        kind: "user_input",
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId,
          supportsFeedback: false,
        },
        createdAt,
        resolvedAt: null,
      };

      pendingPrompts.set(requestId, {
        requestId,
        itemId,
        nativeRequestId,
        method,
        approvalKey: undefined,
        questionId,
        ordinal,
        createdAt,
        runtimeRequest,
      });

      yield* updateProviderSession("waiting", null);
      yield* emitEvent({
        type: "runtime_request.updated",
        driver: STEP_PROVIDER,
        runtimeRequest,
      });
      yield* emitEvent({
        type: "turn_item.updated",
        driver: STEP_PROVIDER,
        turnItem: {
          ...makeBaseTurnItemFields(
            turn,
            itemId,
            nativeRequestId,
            ordinal,
            "running",
            title,
            createdAt,
            createdAt,
          ),
          type: "user_input_request",
          requestId,
          questions: [question],
        },
      });
    });

    // ── Turn Finalization ─────────────────────────────────────────────────────

    const finalizeTurn = Effect.fn("StepAdapterV2.finalizeTurn")(function* (
      state: StepThreadState,
      overrideFailure?: OrchestrationV2ProviderFailure,
    ) {
      const turn = state.activeTurn;
      if (turn === null || turn.settled) return;
      turn.settled = true;
      state.activeTurn = null;

      yield* completeOpenStreamItems(turn);
      yield* cancelAllPendingPrompts();

      const completedAt = yield* DateTime.now;
      const failure = overrideFailure ?? turn.failure;
      const finalStatus: OrchestrationV2ProviderTurn["status"] = turn.interrupted
        ? "interrupted"
        : failure !== null
          ? "failed"
          : "completed";

      if (failure !== null && !turn.interrupted && turn.activeProviderRetry === null) {
        const nativeItemId = `${turn.providerTurn.id}:error`;
        const errorItemId = idAllocator.derive.turnItemFromProviderItem({
          driver: STEP_PROVIDER,
          nativeItemId,
        });
        yield* emitEvent({
          type: "turn_item.updated",
          driver: STEP_PROVIDER,
          turnItem: makeProviderFailureTurnItem({
            id: errorItemId,
            driver: STEP_PROVIDER,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: turn.node.id,
            providerThreadId: turn.providerTurn.providerThreadId,
            providerTurnId: turn.providerTurn.id,
            itemOrdinal: nextOrdinal(turn),
            failure,
            occurredAt: completedAt,
          }),
        });
      }

      const liveState = yield* rpcRequest({ type: "get_state" }, 2_500).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      const liveSessionFile = stepRecordNonEmptyString(liveState, "sessionFile");
      if (liveSessionFile !== undefined && liveSessionFile !== state.sessionFile) {
        state.sessionFile = liveSessionFile;
        state.providerThread = {
          ...state.providerThread,
          nativeThreadRef: makeProviderRef(liveSessionFile),
          updatedAt: completedAt,
        };
      }

      state.providerThread = {
        ...state.providerThread,
        status: "idle",
        updatedAt: completedAt,
      };
      yield* emitEvent({
        type: "provider_thread.updated",
        driver: STEP_PROVIDER,
        providerThread: state.providerThread,
      });

      turn.node = {
        ...turn.node,
        status:
          finalStatus === "completed"
            ? "completed"
            : finalStatus === "interrupted"
              ? "interrupted"
              : "failed",
        completedAt,
      };
      yield* emitEvent({
        type: "node.updated",
        driver: STEP_PROVIDER,
        node: turn.node,
      });

      turn.providerTurn = {
        ...turn.providerTurn,
        status: finalStatus,
        completedAt,
        ...(turn.reportedModel !== undefined ? { model: turn.reportedModel } : {}),
        ...(turn.tokenUsage !== undefined ? { tokenUsage: turn.tokenUsage } : {}),
      };
      yield* emitEvent({
        type: "provider_turn.updated",
        driver: STEP_PROVIDER,
        threadId: turn.input.threadId,
        providerTurn: turn.providerTurn,
      });

      yield* updateProviderSession("ready", null);
    });

    // ── Event Pump Fiber ──────────────────────────────────────────────────────

    const handleRpcEvent = Effect.fn("StepAdapterV2.handleRpcEvent")(function* (
      event: StepRpcRecord,
    ) {
      const eventType = stepRecordString(event, "type");
      if (eventType === undefined) return;

      const state = threadState;
      const turn = state?.activeTurn ?? null;

      switch (eventType) {
        case "agent_start": {
          if (turn !== null) {
            yield* updateProviderSession("running", null);
          }
          return;
        }
        case "message_start": {
          const role = stepRecordString(event["message"], "role");
          if (turn !== null && role === "assistant") {
            turn.messageOrdinal += 1;
          }
          if (turn !== null && role === "user" && turn.unreadSteers.length > 0) {
            const steerMsgId = turn.unreadSteers.shift();
            if (steerMsgId !== undefined) {
              yield* emitEvent({
                type: "steer.updated",
                driver: STEP_PROVIDER,
                threadId: turn.input.threadId,
                runId: turn.input.runId,
                messageId: steerMsgId,
                status: "completed",
              });
            }
          }
          return;
        }
        case "message_update": {
          if (turn === null) return;
          if (turn.activeProviderRetry !== null) {
            const recoveredAt = yield* DateTime.now;
            yield* emitEvent({
              type: "turn_item.updated",
              driver: STEP_PROVIDER,
              turnItem: {
                ...makeBaseTurnItemFields(
                  turn,
                  turn.activeProviderRetry.itemId,
                  turn.activeProviderRetry.nativeItemId,
                  turn.activeProviderRetry.ordinal,
                  "completed",
                  null,
                  turn.activeProviderRetry.startedAt,
                  recoveredAt,
                ),
                type: "error",
                failure: turn.activeProviderRetry.failure,
                retry: turn.activeProviderRetry.retry,
              },
            });
            turn.activeProviderRetry = null;
          }
          const delta = event["assistantMessageEvent"];
          const deltaType = stepRecordString(delta, "type");
          const contentIndex = stepRecordNumber(delta, "contentIndex") ?? 0;
          if (deltaType === "text_start" || deltaType === "thinking_start") {
            const kind = deltaType === "text_start" ? "assistant_message" : "reasoning";
            const existing = turn.streamItems.get(streamItemKey(turn, kind, contentIndex));
            if (existing !== undefined && !existing.completed) existing.text = "";
            return;
          }
          if (deltaType === "text_delta" || deltaType === "thinking_delta") {
            const kind = deltaType === "text_delta" ? "assistant_message" : "reasoning";
            const item = yield* ensureStreamItem(turn, kind, contentIndex);
            item.text += stepRecordString(delta, "delta") ?? "";
            yield* scheduleStreamFlush(turn, item);
            return;
          }
          if (deltaType === "text_end" || deltaType === "thinking_end") {
            const kind = deltaType === "text_end" ? "assistant_message" : "reasoning";
            const item = yield* ensureStreamItem(turn, kind, contentIndex);
            yield* completeStreamItem(
              turn,
              item,
              stepRecordString(delta, "content") ?? stepRecordString(delta, "thinking"),
            );
            return;
          }
          return;
        }
        case "message_end": {
          if (turn === null || state === null) return;
          const message = event["message"];
          if (stepRecordString(message, "role") !== "assistant") return;

          const contentBlocks = stepRecordField(message, "content");
          if (Array.isArray(contentBlocks)) {
            let blockIndex = 0;
            for (const block of contentBlocks) {
              const blockType = stepRecordString(block, "type");
              if (blockType === "thinking") {
                const text = stepRecordString(block, "thinking") ?? "";
                if (text.length > 0) {
                  const item = yield* ensureStreamItem(turn, "reasoning", blockIndex);
                  if (!item.completed) yield* completeStreamItem(turn, item, text);
                }
              } else if (blockType === "text") {
                const text = stepRecordString(block, "text") ?? "";
                if (text.length > 0) {
                  const item = yield* ensureStreamItem(turn, "assistant_message", blockIndex);
                  if (!item.completed) yield* completeStreamItem(turn, item, text);
                }
              }
              blockIndex += 1;
            }
          }
          yield* completeOpenStreamItems(turn);

          const reportedProvider = stepRecordString(message, "provider");
          const reportedModelId = stepRecordString(message, "model");
          if (reportedProvider && reportedModelId) {
            turn.reportedModel = `${reportedProvider}/${reportedModelId}`;
          }

          const usage = asRecord(stepRecordField(message, "usage"));
          const inputTokens = nonNegativeInt(usage["input"]);
          const outputTokens = nonNegativeInt(usage["output"]);
          const cacheReadTokens = nonNegativeInt(usage["cacheRead"]);
          const cacheWriteTokens = nonNegativeInt(usage["cacheWrite"]);
          const totalTokens = nonNegativeInt(usage["totalTokens"]);
          if (
            inputTokens !== undefined ||
            outputTokens !== undefined ||
            totalTokens !== undefined
          ) {
            const usedTokens =
              totalTokens ??
              (inputTokens ?? 0) +
                (outputTokens ?? 0) +
                (cacheReadTokens ?? 0) +
                (cacheWriteTokens ?? 0);
            const activeSlug = turn.reportedModel ?? state.currentModelSlug ?? STEP_DEFAULT_MODEL;
            const maxTokens = state.contextWindowByModel.get(activeSlug);
            turn.tokenUsage = {
              usedTokens,
              ...(maxTokens !== undefined ? { maxTokens } : {}),
              ...(inputTokens !== undefined ? { inputTokens } : {}),
              ...(outputTokens !== undefined ? { outputTokens } : {}),
              ...(cacheReadTokens !== undefined ? { cachedInputTokens: cacheReadTokens } : {}),
              updatedAt: DateTime.formatIso(yield* DateTime.now),
            };
            const updatedAt = yield* DateTime.now;
            state.providerThread = {
              ...state.providerThread,
              contextUsage: {
                usedTokens,
                totalProcessedTokens: usedTokens,
                ...(maxTokens !== undefined ? { maxTokens } : {}),
                ...(inputTokens !== undefined ? { inputTokens } : {}),
                ...(outputTokens !== undefined ? { outputTokens } : {}),
                ...(cacheReadTokens !== undefined ? { cachedInputTokens: cacheReadTokens } : {}),
                lastUsedTokens: usedTokens,
              },
              updatedAt,
            };
            yield* emitEvent({
              type: "provider_thread.updated",
              driver: STEP_PROVIDER,
              providerThread: state.providerThread,
            });
          }

          if (stepRecordString(message, "stopReason") === "error" && turn.failure === null) {
            turn.failure = makeProviderFailure({
              message:
                stepRecordString(message, "errorMessage") ?? "Step Code reported a model error.",
              class: "provider_error",
            });
          }
          return;
        }
        case "tool_execution_start":
          if (turn !== null) yield* emitToolItem(turn, event, "start");
          return;
        case "tool_execution_update":
          if (turn !== null) yield* emitToolItem(turn, event, "update");
          return;
        case "tool_execution_end":
          if (turn !== null) yield* emitToolItem(turn, event, "end");
          return;
        case "compaction_start": {
          if (turn === null) return;
          const startedAt = yield* DateTime.now;
          const nativeItemId = `${turn.providerTurn.id}:compaction:${turn.nextOrdinal + 1}`;
          const itemId = idAllocator.derive.turnItemFromProviderItem({
            driver: STEP_PROVIDER,
            nativeItemId,
          });
          const compaction: StepCompactionState = {
            itemId,
            nativeItemId,
            ordinal: nextOrdinal(turn),
            startedAt,
          };
          turn.activeCompaction = compaction;
          yield* emitEvent({
            type: "turn_item.updated",
            driver: STEP_PROVIDER,
            turnItem: {
              ...makeBaseTurnItemFields(
                turn,
                compaction.itemId,
                compaction.nativeItemId,
                compaction.ordinal,
                "running",
                null,
                compaction.startedAt,
                compaction.startedAt,
              ),
              type: "compaction",
              driver: STEP_PROVIDER,
            },
          });
          return;
        }
        case "compaction_end": {
          if (turn === null) return;
          const observedAt = yield* DateTime.now;
          const fallbackNativeId = `${turn.providerTurn.id}:compaction:${turn.nextOrdinal + 1}`;
          const compaction = turn.activeCompaction ?? {
            itemId: idAllocator.derive.turnItemFromProviderItem({
              driver: STEP_PROVIDER,
              nativeItemId: fallbackNativeId,
            }),
            nativeItemId: fallbackNativeId,
            ordinal: nextOrdinal(turn),
            startedAt: observedAt,
          };
          turn.activeCompaction = null;
          const result = event["result"];
          const aborted = event["aborted"] === true;
          const summary =
            result !== null && result !== undefined
              ? stepRecordString(result, "summary")
              : aborted
                ? undefined
                : (stepRecordString(event, "errorMessage") ??
                  "Step Code context compaction failed.");
          const beforeTokenCount = nonNegativeInt(stepRecordField(result, "tokensBefore"));
          const afterTokenCount = nonNegativeInt(stepRecordField(result, "estimatedTokensAfter"));
          const status: OrchestrationV2TurnItemStatus =
            result !== null && result !== undefined
              ? "completed"
              : aborted
                ? "cancelled"
                : "failed";
          if (event["willRetry"] === true) turn.failure = null;
          yield* emitEvent({
            type: "turn_item.updated",
            driver: STEP_PROVIDER,
            turnItem: {
              ...makeBaseTurnItemFields(
                turn,
                compaction.itemId,
                compaction.nativeItemId,
                compaction.ordinal,
                status,
                null,
                compaction.startedAt,
                observedAt,
              ),
              type: "compaction",
              driver: STEP_PROVIDER,
              ...(summary !== undefined ? { summary: summary.slice(0, 1_000) } : {}),
              ...(beforeTokenCount !== undefined ? { beforeTokenCount } : {}),
              ...(afterTokenCount !== undefined ? { afterTokenCount } : {}),
            },
          });
          return;
        }
        case "auto_retry_start": {
          if (turn === null) return;
          const emittedAt = yield* DateTime.now;
          const attempt = Math.max(1, Math.trunc(stepRecordNumber(event, "attempt") ?? 1));
          const maxAttempts = Math.max(
            attempt,
            Math.trunc(stepRecordNumber(event, "maxAttempts") ?? attempt),
          );
          const retryDelayMs = Math.max(0, Math.trunc(stepRecordNumber(event, "delayMs") ?? 0));
          const failure = makeProviderFailure({
            message: stepRecordString(event, "errorMessage") ?? "Step Code request failed.",
            class: "provider_error",
            retryable: true,
          });
          const nativeItemId =
            turn.activeProviderRetry?.nativeItemId ?? `${turn.providerTurn.id}:retry`;
          const itemId =
            turn.activeProviderRetry?.itemId ??
            idAllocator.derive.turnItemFromProviderItem({
              driver: STEP_PROVIDER,
              nativeItemId,
            });
          const ordinal = turn.activeProviderRetry?.ordinal ?? nextOrdinal(turn);
          const startedAt = turn.activeProviderRetry?.startedAt ?? emittedAt;
          turn.activeProviderRetry = {
            itemId,
            nativeItemId,
            ordinal,
            startedAt,
            retry: { attempt, maxAttempts, retryDelayMs },
            failure,
          };
          yield* emitEvent({
            type: "turn_item.updated",
            driver: STEP_PROVIDER,
            turnItem: {
              ...makeBaseTurnItemFields(
                turn,
                itemId,
                nativeItemId,
                ordinal,
                "running",
                null,
                startedAt,
                emittedAt,
              ),
              type: "error",
              failure,
              retry: turn.activeProviderRetry.retry,
            },
          });
          return;
        }
        case "auto_retry_end": {
          if (turn === null) return;
          const emittedAt = yield* DateTime.now;
          if (event["success"] === true) {
            if (turn.activeProviderRetry !== null) {
              yield* emitEvent({
                type: "turn_item.updated",
                driver: STEP_PROVIDER,
                turnItem: {
                  ...makeBaseTurnItemFields(
                    turn,
                    turn.activeProviderRetry.itemId,
                    turn.activeProviderRetry.nativeItemId,
                    turn.activeProviderRetry.ordinal,
                    "completed",
                    null,
                    turn.activeProviderRetry.startedAt,
                    emittedAt,
                  ),
                  type: "error",
                  failure: turn.activeProviderRetry.failure,
                  retry: turn.activeProviderRetry.retry,
                },
              });
              turn.activeProviderRetry = null;
            }
            turn.failure = null;
            return;
          }
          const failure = makeProviderFailure({
            message: stepRecordString(event, "finalError") ?? "Step Code auto-retry failed.",
            class: "provider_error",
            retryable: false,
          });
          const nativeItemId =
            turn.activeProviderRetry?.nativeItemId ?? `${turn.providerTurn.id}:retry`;
          const itemId =
            turn.activeProviderRetry?.itemId ??
            idAllocator.derive.turnItemFromProviderItem({
              driver: STEP_PROVIDER,
              nativeItemId,
            });
          const ordinal = turn.activeProviderRetry?.ordinal ?? nextOrdinal(turn);
          const startedAt = turn.activeProviderRetry?.startedAt ?? emittedAt;
          const retry = turn.activeProviderRetry?.retry ?? {
            attempt: 1,
            maxAttempts: 1,
            retryDelayMs: null,
          };
          turn.activeProviderRetry = { itemId, nativeItemId, ordinal, startedAt, retry, failure };
          turn.failure = failure;
          yield* emitEvent({
            type: "turn_item.updated",
            driver: STEP_PROVIDER,
            turnItem: {
              ...makeBaseTurnItemFields(
                turn,
                itemId,
                nativeItemId,
                ordinal,
                "failed",
                null,
                startedAt,
                emittedAt,
              ),
              type: "error",
              failure,
              retry,
            },
          });
          return;
        }
        case "extension_ui_request":
          yield* handleExtensionUiRequest(event);
          return;
        case "agent_settled": {
          if (state !== null && turn !== null) {
            if (event["aborted"] === true) {
              turn.interrupted = true;
            }
            yield* finalizeTurn(state);
          }
          return;
        }
        default:
          return;
      }
    });

    const pumpDone = yield* Deferred.make<void>();
    yield* Stream.fromQueue(connection.events).pipe(
      Stream.runForEach((event) =>
        sessionLock.withPermits(1)(handleRpcEvent(event)).pipe(Effect.ignore),
      ),
      Effect.catchCause(() =>
        sessionLock.withPermits(1)(
          Effect.gen(function* () {
            if (closed) return;
            const state = threadState;
            if (state?.activeTurn !== null && state?.activeTurn !== undefined) {
              yield* finalizeTurn(
                state,
                makeProviderFailure({
                  message: "Step Code process exited unexpectedly during the turn.",
                  class: "transport_error",
                }),
              );
            }
            yield* updateProviderSession("error", "Step Code process exited unexpectedly.");
          }),
        ),
      ),
      Effect.ensuring(Deferred.succeed(pumpDone, undefined).pipe(Effect.asVoid)),
      Effect.forkIn(scope),
    );

    yield* Scope.addFinalizer(
      scope,
      Effect.gen(function* () {
        closed = true;
        yield* cancelAllPendingPrompts().pipe(Effect.ignore);
        yield* connection.terminate;
        yield* Queue.end(eventsQueue).pipe(Effect.ignore);
      }).pipe(Effect.uninterruptible),
    );

    yield* updateProviderSession("ready", null, initialModelSlug ?? providerSession.model);

    // ── Session Runtime Methods ───────────────────────────────────────────────

    const ensureThread: ProviderAdapter.ProviderAdapterV2SessionRuntime["ensureThread"] = Effect.fn(
      "StepAdapterV2.ensureThread",
    )(function* (input) {
      return yield* sessionLock.withPermits(1)(
        Effect.gen(function* () {
          const ts = yield* DateTime.now;
          const requestedRef =
            input.forceNewNativeThread === true
              ? undefined
              : input.existingProviderThread?.nativeThreadRef;
          const targetSessionFile =
            requestedRef?.driver === STEP_PROVIDER &&
            requestedRef.nativeId !== null &&
            requestedRef.nativeId.trim().length > 0
              ? requestedRef.nativeId.trim()
              : undefined;
          const currentSessionFile = threadState?.sessionFile ?? initialSessionFile;

          if (
            threadState !== null &&
            input.forceNewNativeThread !== true &&
            threadState.providerThread.appThreadId === input.threadId &&
            (targetSessionFile === undefined || targetSessionFile === threadState.sessionFile) &&
            (input.existingProviderThread === undefined ||
              input.existingProviderThread.id === threadState.providerThread.id)
          ) {
            yield* applyModelAndThinking(threadState, input.modelSelection);
            return threadState.providerThread;
          }

          let activeSessionFile = initialSessionFile;
          if (targetSessionFile !== undefined && targetSessionFile !== currentSessionFile) {
            const switchResult = yield* rpcRequest({
              type: "switch_session",
              sessionPath: targetSessionFile,
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterEnsureThreadError({
                    driver: STEP_PROVIDER,
                    threadId: input.threadId,
                    cause: new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: STEP_PROVIDER,
                      detail: "session_resume_failed: Step Code switch_session RPC failed",
                      cause,
                    }),
                  }),
              ),
            );
            if (stepRecordField(switchResult, "cancelled") === true) {
              return yield* new ProviderAdapter.ProviderAdapterEnsureThreadError({
                driver: STEP_PROVIDER,
                threadId: input.threadId,
                cause: new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: STEP_PROVIDER,
                  detail: "session_resume_failed: Step Code cancelled the session switch",
                }),
              });
            }
            const liveState = yield* rpcRequest({ type: "get_state" }, 5_000).pipe(
              Effect.orElseSucceed(() => undefined),
            );
            activeSessionFile =
              stepRecordNonEmptyString(liveState, "sessionFile") ??
              targetSessionFile ??
              initialSessionFile;
            runtimeInstructionsSent = false;
          } else if (input.forceNewNativeThread === true) {
            runtimeInstructionsSent = false;
          }

          const nativeId = activeSessionFile ?? `step-session:${providerSessionId}`;
          const providerThreadId =
            input.existingProviderThread?.id ??
            idAllocator.derive.providerThread({
              driver: STEP_PROVIDER,
              nativeThreadId: nativeId,
              providerInstanceId: options.instanceId,
            });
          const providerThread: OrchestrationV2ProviderThread = {
            id: providerThreadId,
            driver: STEP_PROVIDER,
            providerInstanceId: options.instanceId,
            providerSessionId,
            appThreadId: input.threadId,
            ownerNodeId: null,
            nativeThreadRef: activeSessionFile ? makeProviderRef(activeSessionFile) : null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: input.existingProviderThread?.firstRunOrdinal ?? null,
            lastRunOrdinal: input.existingProviderThread?.lastRunOrdinal ?? null,
            handoffIds: input.existingProviderThread?.handoffIds ?? [],
            forkedFrom: input.existingProviderThread?.forkedFrom ?? null,
            pendingBackgroundTasks: [],
            contextUsage: input.existingProviderThread?.contextUsage ?? null,
            nativeMetadata: { modelSelection: input.modelSelection },
            goal: null,
            createdAt: input.existingProviderThread?.createdAt ?? ts,
            updatedAt: ts,
          };
          const state: StepThreadState = {
            providerThread,
            sessionFile: activeSessionFile,
            activeTurn: null,
            currentModelSlug: initialModelSlug,
            currentThinkingLevel: initialThinkingLevel,
            currentInteractionMode: input.runtimePolicy.interactionMode,
            contextWindowByModel,
          };
          threadState = state;
          yield* applyModelAndThinking(state, input.modelSelection);
          yield* emitEvent({
            type: "provider_thread.updated",
            driver: STEP_PROVIDER,
            providerThread: state.providerThread,
          });
          return state.providerThread;
        }),
      );
    });

    const resumeThread: ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"] = Effect.fn(
      "StepAdapterV2.resumeThread",
    )(function* (input) {
      return yield* sessionLock.withPermits(1)(
        Effect.gen(function* () {
          const ts = yield* DateTime.now;
          const existingRef = input.providerThread.nativeThreadRef;
          const targetSessionFile =
            existingRef?.driver === STEP_PROVIDER &&
            existingRef.nativeId !== null &&
            existingRef.nativeId.trim().length > 0
              ? existingRef.nativeId.trim()
              : undefined;

          const currentSessionFile = threadState?.sessionFile ?? initialSessionFile;
          if (targetSessionFile !== undefined && targetSessionFile !== currentSessionFile) {
            const switchResult = yield* rpcRequest({
              type: "switch_session",
              sessionPath: targetSessionFile,
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterResumeThreadError({
                    driver: STEP_PROVIDER,
                    providerSessionId,
                    providerThreadId: input.providerThread.id,
                    cause: new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: STEP_PROVIDER,
                      detail: "session_resume_failed: Step Code switch_session RPC failed",
                      cause,
                    }),
                  }),
              ),
            );
            if (stepRecordField(switchResult, "cancelled") === true) {
              return yield* new ProviderAdapter.ProviderAdapterResumeThreadError({
                driver: STEP_PROVIDER,
                providerSessionId,
                providerThreadId: input.providerThread.id,
                cause: new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: STEP_PROVIDER,
                  detail: "session_resume_failed: Step Code cancelled the session switch",
                }),
              });
            }
            runtimeInstructionsSent = false;
          }

          const liveState = yield* rpcRequest({ type: "get_state" }, 5_000).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          const activeSessionFile =
            stepRecordNonEmptyString(liveState, "sessionFile") ??
            targetSessionFile ??
            initialSessionFile;

          const updatedThread: OrchestrationV2ProviderThread = {
            ...input.providerThread,
            providerSessionId,
            ...(input.threadId !== undefined ? { appThreadId: input.threadId } : {}),
            ...(activeSessionFile !== undefined
              ? { nativeThreadRef: makeProviderRef(activeSessionFile) }
              : {}),
            status: "idle",
            updatedAt: ts,
          };

          const state: StepThreadState = {
            providerThread: updatedThread,
            sessionFile: activeSessionFile,
            activeTurn: null,
            currentModelSlug: initialModelSlug,
            currentThinkingLevel: initialThinkingLevel,
            currentInteractionMode:
              input.runtimePolicy?.interactionMode ?? openInput.runtimePolicy.interactionMode,
            contextWindowByModel,
          };
          threadState = state;
          yield* applyModelAndThinking(state, input.modelSelection);
          yield* emitEvent({
            type: "provider_thread.updated",
            driver: STEP_PROVIDER,
            providerThread: state.providerThread,
          });
          return state.providerThread;
        }),
      );
    });

    const startTurn: ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"] = Effect.fn(
      "StepAdapterV2.startTurn",
    )(function* (input) {
      yield* sessionLock.withPermits(1)(
        Effect.gen(function* () {
          const state = threadState;
          if (state === null) {
            return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: STEP_PROVIDER,
              threadId: input.threadId,
              providerThreadId: input.providerThread.id,
              runId: input.runId,
              cause: new Error("Step Code session has no active thread."),
            });
          }
          if (state.activeTurn !== null && !state.activeTurn.settled) {
            return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: STEP_PROVIDER,
              threadId: input.threadId,
              providerThreadId: input.providerThread.id,
              runId: input.runId,
              cause: new Error("Step Code already has an active turn in progress."),
            });
          }

          yield* applyModelAndThinking(state, input.modelSelection);

          const requestedInteractionMode = input.runtimePolicy.interactionMode;
          if (requestedInteractionMode !== state.currentInteractionMode) {
            const toggleCmd = requestedInteractionMode === "plan" ? "/plan on" : "/plan off";
            yield* rpcRequest({ type: "prompt", message: toggleCmd }, 5_000).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: STEP_PROVIDER,
                    threadId: input.threadId,
                    providerThreadId: input.providerThread.id,
                    runId: input.runId,
                    refusedBeforePrompt: true,
                    cause,
                  }),
              ),
            );
            state.currentInteractionMode = requestedInteractionMode;
          }

          localTurnCounter += 1;
          const startedAt = yield* DateTime.now;
          const providerTurnId = idAllocator.derive.providerTurn({
            driver: STEP_PROVIDER,
            nativeTurnId: `${providerSessionId}:turn:${localTurnCounter}`,
          });
          const nextTurnOrdinal = input.providerTurnOrdinal;
          const providerTurn: OrchestrationV2ProviderTurn = {
            id: providerTurnId,
            providerThreadId: input.providerThread.id,
            nodeId: input.rootNodeId,
            runAttemptId: input.attemptId,
            nativeTurnRef: null,
            ordinal: nextTurnOrdinal,
            status: "running",
            startedAt,
            completedAt: null,
          };
          const node: OrchestrationV2ExecutionNode = {
            id: input.rootNodeId,
            threadId: input.threadId,
            runId: input.runId,
            parentNodeId: null,
            rootNodeId: input.rootNodeId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId: input.providerThread.id,
            providerTurnId,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt,
            completedAt: null,
          };

          const turn: StepTurnState = {
            input,
            startedAt,
            providerTurn,
            node,
            nextOrdinal: 0,
            messageOrdinal: 0,
            streamItems: new Map(),
            toolItems: new Map(),
            unreadSteers: [],
            activeCompaction: null,
            activeProviderRetry: null,
            failure: null,
            reportedModel: undefined,
            tokenUsage: undefined,
            interrupted: false,
            settled: false,
          };
          state.activeTurn = turn;

          state.providerThread = {
            ...state.providerThread,
            status: "active",
            firstRunOrdinal: state.providerThread.firstRunOrdinal ?? input.runOrdinal,
            lastRunOrdinal: input.runOrdinal,
            updatedAt: startedAt,
          };

          yield* emitEvent({
            type: "provider_thread.updated",
            driver: STEP_PROVIDER,
            providerThread: state.providerThread,
          });
          yield* emitEvent({
            type: "node.updated",
            driver: STEP_PROVIDER,
            node,
          });
          yield* emitEvent({
            type: "provider_turn.updated",
            driver: STEP_PROVIDER,
            threadId: input.threadId,
            providerTurn,
          });
          yield* updateProviderSession("running", null);

          const compactCmd = parseStepCompactCommand(input.message.text);
          if (compactCmd !== null) {
            const compactRes = yield* rpcRequest({
              type: "compact",
              ...(compactCmd.customInstructions !== undefined
                ? { customInstructions: compactCmd.customInstructions }
                : {}),
            }).pipe(Effect.result);
            if (compactRes._tag === "Failure") {
              yield* finalizeTurn(
                state,
                makeProviderFailure({
                  message: compactRes.failure.message,
                  class: "provider_error",
                }),
              );
            } else {
              yield* finalizeTurn(state);
            }
            return;
          }

          const nonImageAttachments = input.message.attachments.filter(
            (attachment) => !isProviderNativeImageAttachment(attachment),
          );
          const promptWithAttachments = yield* providerMessageTextWithAttachmentPaths({
            text: input.message.text,
            attachments: nonImageAttachments,
            resolveAttachmentPath: host.resolveAttachmentPath,
            resolveExtractedTextPath: host.resolveExtractedTextPath,
          });
          const runtimeInstructions = runtimeInstructionsSent
            ? undefined
            : buildRuntimeInstructions({
                harness: "step",
                runtimePolicy: input.runtimePolicy,
              });
          const finalPrompt =
            runtimeInstructions !== undefined && runtimeInstructions.length > 0
              ? `${runtimeInstructions}\n\n${promptWithAttachments}`
              : promptWithAttachments;

          const images = yield* extractInlineImageAttachments(
            input.message.attachments,
            host.resolveAttachmentPath,
          ).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));

          const promptResult = yield* rpcRequest({
            type: "prompt",
            message: finalPrompt,
            ...(images.length > 0 ? { images } : {}),
          }).pipe(Effect.result);

          if (promptResult._tag === "Failure") {
            yield* finalizeTurn(
              state,
              makeProviderFailure({
                message: promptResult.failure.message,
                class: "provider_error",
              }),
            );
          } else {
            runtimeInstructionsSent = true;
          }
        }),
      );
    });

    const compactThread: NonNullable<
      ProviderAdapter.ProviderAdapterV2SessionRuntime["compactThread"]
    > = Effect.fn("StepAdapterV2.compactThread")(function* (input) {
      yield* startTurn({
        ...input,
        message: {
          ...input.message,
          text: input.message.text.trim().startsWith("/compact")
            ? input.message.text
            : `/compact ${input.message.text}`.trim(),
        },
      });
    });

    const steerTurn: ProviderAdapter.ProviderAdapterV2SessionRuntime["steerTurn"] = Effect.fn(
      "StepAdapterV2.steerTurn",
    )(function* (input) {
      yield* sessionLock.withPermits(1)(
        Effect.gen(function* () {
          const state = threadState;
          const turn = state?.activeTurn ?? null;
          if (state === null || turn === null || turn.settled) {
            return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
              driver: STEP_PROVIDER,
              providerThreadId: input.providerThread.id,
              providerTurnId: input.providerTurnId,
              cause: new Error("Step Code has no running turn to steer."),
            });
          }
          const nonImageAttachments = input.message.attachments.filter(
            (attachment) => !isProviderNativeImageAttachment(attachment),
          );
          const promptText = yield* providerMessageTextWithAttachmentPaths({
            text: input.message.text,
            attachments: nonImageAttachments,
            resolveAttachmentPath: host.resolveAttachmentPath,
            resolveExtractedTextPath: host.resolveExtractedTextPath,
          });
          const images = yield* extractInlineImageAttachments(
            input.message.attachments,
            host.resolveAttachmentPath,
          ).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
          turn.unreadSteers.push(input.message.messageId);
          yield* emitEvent({
            type: "steer.updated",
            driver: STEP_PROVIDER,
            threadId: input.threadId,
            runId: input.runId,
            messageId: input.message.messageId,
            status: "pending",
          });
          yield* rpcRequest({
            type: "steer",
            message: promptText,
            ...(images.length > 0 ? { images } : {}),
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterSteerRunError({
                  driver: STEP_PROVIDER,
                  providerThreadId: input.providerThread.id,
                  providerTurnId: input.providerTurnId,
                  cause,
                }),
            ),
          );
        }),
      );
    });

    const applyModelSelection: NonNullable<
      ProviderAdapter.ProviderAdapterV2SessionRuntime["applyModelSelection"]
    > = Effect.fn("StepAdapterV2.applyModelSelection")(function* (input) {
      yield* sessionLock.withPermits(1)(
        Effect.gen(function* () {
          if (threadState === null) return;
          yield* applyModelAndThinking(threadState, input.modelSelection);
        }),
      );
    });

    const interruptTurn: ProviderAdapter.ProviderAdapterV2SessionRuntime["interruptTurn"] =
      Effect.fn("StepAdapterV2.interruptTurn")(function* () {
        yield* sessionLock.withPermits(1)(
          Effect.gen(function* () {
            const turn = threadState?.activeTurn ?? null;
            if (turn === null || turn.settled) return;
            turn.interrupted = true;
            yield* cancelAllPendingPrompts();
            yield* rpcRequest({ type: "abort" }, 5_000).pipe(Effect.catch(() => Effect.void));
          }),
        );
      });

    const respondToRuntimeRequest: ProviderAdapter.ProviderAdapterV2SessionRuntime["respondToRuntimeRequest"] =
      Effect.fn("StepAdapterV2.respondToRuntimeRequest")(function* (input) {
        yield* sessionLock.withPermits(1)(
          Effect.gen(function* () {
            const pending = pendingPrompts.get(input.requestId);
            if (pending === undefined) return;
            pendingPrompts.delete(input.requestId);
            const resolvedAt = yield* DateTime.now;

            if (pending.method === "confirm") {
              const decision: ProviderApprovalDecision = input.decision ?? "cancel";
              const confirmed = decision === "accept" || decision === "acceptForSession";
              if (decision === "acceptForSession" && pending.approvalKey !== undefined) {
                sessionApprovals.add(pending.approvalKey);
              }
              yield* connection
                .send(
                  decision === "cancel"
                    ? {
                        type: "extension_ui_response",
                        id: pending.nativeRequestId,
                        cancelled: true,
                      }
                    : {
                        type: "extension_ui_response",
                        id: pending.nativeRequestId,
                        confirmed,
                      },
                )
                .pipe(Effect.ignore);

              const updatedRequest: OrchestrationV2RuntimeRequest = {
                ...pending.runtimeRequest,
                status: decision === "cancel" ? "cancelled" : "resolved",
                resolvedAt,
                decision,
              };
              yield* emitEvent({
                type: "runtime_request.updated",
                driver: STEP_PROVIDER,
                runtimeRequest: updatedRequest,
              });
            } else {
              const answers = input.answers;
              const rawAnswer =
                answers !== undefined && pending.questionId !== undefined
                  ? answers[pending.questionId]
                  : answers !== undefined
                    ? Object.values(answers)[0]
                    : undefined;
              const value =
                typeof rawAnswer === "string"
                  ? rawAnswer
                  : Array.isArray(rawAnswer)
                    ? rawAnswer.join(", ")
                    : undefined;

              yield* connection
                .send(
                  value !== undefined
                    ? { type: "extension_ui_response", id: pending.nativeRequestId, value }
                    : {
                        type: "extension_ui_response",
                        id: pending.nativeRequestId,
                        cancelled: true,
                      },
                )
                .pipe(Effect.ignore);

              const updatedRequest: OrchestrationV2RuntimeRequest = {
                ...pending.runtimeRequest,
                status: value !== undefined ? "resolved" : "cancelled",
                resolvedAt,
                ...(answers !== undefined ? { answers } : {}),
              };
              yield* emitEvent({
                type: "runtime_request.updated",
                driver: STEP_PROVIDER,
                runtimeRequest: updatedRequest,
              });
            }

            if (pendingPrompts.size === 0 && threadState?.activeTurn !== null) {
              yield* updateProviderSession("running", null);
            }
          }),
        );
      });

    const readThreadSnapshot: ProviderAdapter.ProviderAdapterV2SessionRuntime["readThreadSnapshot"] =
      Effect.fn("StepAdapterV2.readThreadSnapshot")(function* (input) {
        const nowTs = yield* DateTime.now;
        const data = yield* rpcRequest({ type: "get_messages" }, 10_000).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const rawMessages = stepRecordField(data, "messages");
        const activeThread = threadState?.providerThread ?? input.providerThread;
        const messages = extractHistoricalMessagesFromStepEntries(
          rawMessages,
          activeThread,
          nowTs,
          (nativeItemId) =>
            idAllocator.derive.messageFromProviderItem({
              driver: STEP_PROVIDER,
              nativeItemId,
            }),
        );
        return {
          providerThread: activeThread,
          messages,
          runtimeRequests: [...pendingPrompts.values()].map((p) => p.runtimeRequest),
        };
      });

    const rollbackThread: ProviderAdapter.ProviderAdapterV2SessionRuntime["rollbackThread"] =
      Effect.fn("StepAdapterV2.rollbackThread")(function* (input) {
        return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
          driver: STEP_PROVIDER,
          providerThreadId: input.providerThread.id,
          cause: new Error("Step Code does not support in-place conversation rollback."),
        });
      });

    const forkThread: ProviderAdapter.ProviderAdapterV2SessionRuntime["forkThread"] = Effect.fn(
      "StepAdapterV2.forkThread",
    )(function* (input) {
      return yield* sessionLock.withPermits(1)(
        Effect.gen(function* () {
          const ts = yield* DateTime.now;
          const cloneResult = yield* rpcRequest({ type: "clone" }, 10_000).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          const liveState = yield* rpcRequest({ type: "get_state" }, 5_000).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          const forkedSessionFile = stepRecordNonEmptyString(liveState, "sessionFile");
          const nativeId =
            forkedSessionFile ??
            `step-fork:${input.sourceProviderThread.id}:${input.targetThreadId}`;
          const newProviderThreadId = idAllocator.derive.providerThread({
            driver: STEP_PROVIDER,
            nativeThreadId: nativeId,
            providerInstanceId: options.instanceId,
          });
          const forkedThread: OrchestrationV2ProviderThread = {
            id: newProviderThreadId,
            driver: STEP_PROVIDER,
            providerInstanceId: options.instanceId,
            providerSessionId,
            appThreadId: input.targetThreadId,
            ownerNodeId: input.ownerNodeId ?? null,
            nativeThreadRef:
              forkedSessionFile !== undefined && stepRecordField(cloneResult, "cancelled") !== true
                ? makeProviderRef(forkedSessionFile)
                : null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: {
              providerThreadId: input.sourceProviderThread.id,
              ...(input.providerTurnId !== undefined
                ? { providerTurnId: input.providerTurnId }
                : {}),
            },
            pendingBackgroundTasks: [],
            contextUsage: null,
            nativeMetadata: input.sourceProviderThread.nativeMetadata,
            goal: null,
            createdAt: ts,
            updatedAt: ts,
          };
          if (threadState !== null && forkedSessionFile !== undefined) {
            threadState.providerThread = forkedThread;
            threadState.sessionFile = forkedSessionFile;
            runtimeInstructionsSent = false;
          }
          return forkedThread;
        }),
      );
    });

    const unloadThread: NonNullable<
      ProviderAdapter.ProviderAdapterV2SessionRuntime["unloadThread"]
    > = Effect.fn("StepAdapterV2.unloadThread")(function* () {
      closed = true;
      runtimeInstructionsSent = false;
      yield* cancelAllPendingPrompts().pipe(Effect.ignore);
      yield* connection.terminate;
    });

    const getModelContextWindow = (modelSelection: ModelSelection): number | undefined => {
      const slug = modelSelection.model.trim();
      if (slug.length === 0 || slug === "default") {
        return contextWindowByModel.get(STEP_DEFAULT_MODEL);
      }
      return (
        contextWindowByModel.get(slug) ??
        contextWindowByModel.get(slug.includes("/") ? slug : `step/${slug}`)
      );
    };

    return {
      instanceId: options.instanceId,
      driver: STEP_PROVIDER,
      providerSessionId,
      providerSession,
      canResumeAfterRestart: true,
      backgroundTasksEndWithProcess: true,
      events: Stream.fromQueue(eventsQueue),
      getModelContextWindow,
      ensureThread,
      resumeThread,
      startTurn,
      compactThread,
      steerTurn,
      applyModelSelection,
      interruptTurn,
      respondToRuntimeRequest,
      readThreadSnapshot,
      rollbackThread,
      forkThread,
      unloadThread,
    } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
  });

  const adapterService: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId: options.instanceId,
    driver: STEP_PROVIDER,
    getCapabilities: () => Effect.succeed(StepProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
    openSession,
  };

  return adapterService;
});

export const StepAdapterV2Driver: ProviderAdapterDriver<StepSettings, StepAdapterV2DriverEnv> = {
  driverKind: STEP_PROVIDER,
  configSchema: StepSettings,
  defaultConfig: (): StepSettings => DEFAULT_STEP_SETTINGS,
  create: Effect.fn("StepAdapterV2Driver.create")(function* (
    input: ProviderAdapterDriverCreateInput<StepSettings>,
  ) {
    const hostEnvironment = yield* HostProcess.Environment;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const processEnvironment = yield* mergeProviderInstanceEnvironment(
      input.environment,
      hostEnvironment,
    );
    const trimmedBinaryPath = input.config.binaryPath.trim();
    const expandedBinaryPath =
      trimmedBinaryPath.length > 0 && trimmedBinaryPath !== STEP_DEFAULT_BINARY
        ? expandHomePath(trimmedBinaryPath, homeDirectory)
        : trimmedBinaryPath;
    const effectiveSettings: StepSettings = {
      ...DEFAULT_STEP_SETTINGS,
      ...input.config,
      enabled: input.enabled,
      binaryPath: expandedBinaryPath,
    };

    return yield* makeStepAdapterV2({
      instanceId: input.instanceId,
      settings: effectiveSettings,
      environment: processEnvironment,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterDriverCreateError({
            driver: STEP_PROVIDER,
            instanceId: input.instanceId,
            detail: "Failed to construct Step Code orchestration adapter.",
            cause,
          }),
      ),
    );
  }),
};
