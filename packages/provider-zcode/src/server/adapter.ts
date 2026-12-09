import {
  ProviderDriverKind,
  type MessageId,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanStep,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderRef,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type OrchestrationV2TurnItemStatus,
  type OrchestrationV2UserInputQuestion,
  type OrchestrationV2WebSearchResult,
  type PlanId,
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type ProviderInstanceId,
  type ProviderRequestKind,
  type ProviderUserInputAnswers,
  type RuntimeRequestId,
  type ServerProviderModel,
  type ToolActivityIcon,
  type ToolActivitySource,
} from "@t3tools/contracts";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import {
  makeProviderFailure,
  makeProviderFailureTurnItem,
} from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import {
  dynamicToolTitle,
  formatReadToolLabel,
  formatSearchToolLabel,
} from "@t3tools/shared/toolActivity";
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
  ZCODE_DEFAULT_BINARY,
  ZCODE_DEFAULT_MODEL,
  ZCODE_DEFAULT_THOUGHT_LEVEL,
  ZcodeSettings,
  resolveZcodeLaunchArgs,
} from "../settings.ts";
import {
  makeZcodeAppServerClient,
  type ZcodeAppServerClient,
  type ZcodeAppServerError,
  type ZcodeAppServerSpawnOptions,
  type ZcodeAppServerTimeoutError,
} from "./appServerClient.ts";
import {
  makeZcodeWorkspaceRef,
  parseZcodeSessionEvent,
  parseZcodeUsageDelta,
  resolveZcodeReasoningLevel,
  runtimeModeToZcodePermissionMode,
  zcodeRecordBoolean,
  zcodeRecordField,
  zcodeRecordNonEmptyString,
  zcodeRecordObject,
  zcodeRecordString,
  type ZcodeAvailableModel,
  type ZcodeModelSelection,
  type ZcodePermissionDecisionResponse,
  type ZcodePermissionOption,
  type ZcodePermissionMode,
  type ZcodePermissionRequestParams,
  type ZcodeProtocolNotification,
  type ZcodeRecord,
  type ZcodeSessionEventEnvelope,
  type ZcodeSessionSnapshot,
  type ZcodeUserInputRequestParams,
  type ZcodeUserInputResponse,
} from "./protocol.ts";

export const ZCODE_PROVIDER = ProviderDriverKind.make("zcode");

const DEFAULT_ZCODE_SETTINGS = Schema.decodeSync(ZcodeSettings)({});
const STREAM_FLUSH_INTERVAL = Duration.millis(50);
const DEFAULT_SESSION_CLOSE_TIMEOUT_MS = 1_500;
const MAX_PROMPT_SUMMARY_CHARS = 400;
const MAX_APPROVAL_DIFF_PREVIEW_CHARS = 1_600;
const MAX_WEB_SNIPPET_CHARS = 8_000;

const decodeRecordJsonOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeUnknownJsonOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export const ZcodeProviderCapabilitiesV2 = {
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
    canRollbackThread: false,
    canForkThread: true,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: false,
    supportsActiveSteering: false,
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
} satisfies OrchestrationV2ProviderCapabilities;

export interface ZcodeAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: ZcodeSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly modelCatalog?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  readonly nativeEventLogger?: ProviderEventLoggers.EventNdjsonLogger;
  readonly requestTimeoutMs?: number;
  readonly createAppServerClient?: (
    options: ZcodeAppServerSpawnOptions,
  ) => Effect.Effect<
    ZcodeAppServerClient,
    ZcodeAppServerError | ZcodeAppServerTimeoutError,
    Scope.Scope
  >;
}

// ── Tool, Approval & Plan Presentation Helpers ────────────────────────────────

type ZcodeToolItemType = Extract<
  OrchestrationV2TurnItem["type"],
  "command_execution" | "file_change" | "web_search" | "dynamic_tool"
>;

interface ZcodeToolClassification {
  readonly normalizedName: string;
  readonly itemType: ZcodeToolItemType;
  readonly requestKind: ProviderRequestKind;
}

const KNOWN_ZCODE_TOOLS: Readonly<
  Record<
    string,
    {
      readonly itemType: ZcodeToolItemType;
      readonly requestKind: ProviderRequestKind;
    }
  >
> = {
  applypatch: { itemType: "file_change", requestKind: "file-change" },
  bash: { itemType: "command_execution", requestKind: "command" },
  bashtool: { itemType: "command_execution", requestKind: "command" },
  createfile: { itemType: "file_change", requestKind: "file-change" },
  edit: { itemType: "file_change", requestKind: "file-change" },
  editfile: { itemType: "file_change", requestKind: "file-change" },
  enterplanmode: { itemType: "dynamic_tool", requestKind: "permission" },
  execcommand: { itemType: "command_execution", requestKind: "command" },
  executecommand: { itemType: "command_execution", requestKind: "command" },
  exitplanmode: { itemType: "dynamic_tool", requestKind: "permission" },
  fetch: { itemType: "web_search", requestKind: "command" },
  find: { itemType: "dynamic_tool", requestKind: "file-read" },
  findfiles: { itemType: "dynamic_tool", requestKind: "file-read" },
  glob: { itemType: "dynamic_tool", requestKind: "file-read" },
  grep: { itemType: "dynamic_tool", requestKind: "file-read" },
  listdir: { itemType: "dynamic_tool", requestKind: "file-read" },
  ls: { itemType: "dynamic_tool", requestKind: "file-read" },
  multiedit: { itemType: "file_change", requestKind: "file-change" },
  notebookedit: { itemType: "file_change", requestKind: "file-change" },
  patch: { itemType: "file_change", requestKind: "file-change" },
  read: { itemType: "dynamic_tool", requestKind: "file-read" },
  readfile: { itemType: "dynamic_tool", requestKind: "file-read" },
  replacefilecontent: { itemType: "file_change", requestKind: "file-change" },
  runcommand: { itemType: "command_execution", requestKind: "command" },
  searchfiles: { itemType: "dynamic_tool", requestKind: "file-read" },
  shell: { itemType: "command_execution", requestKind: "command" },
  terminal: { itemType: "command_execution", requestKind: "command" },
  todowrite: { itemType: "dynamic_tool", requestKind: "permission" },
  viewfile: { itemType: "dynamic_tool", requestKind: "file-read" },
  webfetch: { itemType: "web_search", requestKind: "command" },
  websearch: { itemType: "web_search", requestKind: "command" },
  write: { itemType: "file_change", requestKind: "file-change" },
  writefile: { itemType: "file_change", requestKind: "file-change" },
};

const READ_TOOL_NAMES = new Set(["read", "readfile", "viewfile"]);
const SEARCH_TOOL_NAMES = new Set([
  "grep",
  "glob",
  "ls",
  "listdir",
  "find",
  "findfiles",
  "searchfiles",
]);

function normalizeToolName(toolName: string): string {
  return toolName.toLowerCase().replaceAll(/[\s_-]/g, "");
}

function isTodoWriteTool(toolName: string): boolean {
  const normalized = normalizeToolName(toolName);
  return normalized === "todowrite" || normalized === "writetodos";
}

function isExitPlanModeTool(toolName: string): boolean {
  return normalizeToolName(toolName) === "exitplanmode";
}

function isAskUserQuestionTool(toolName: string): boolean {
  const normalized = normalizeToolName(toolName);
  return normalized === "askuserquestion" || normalized === "requestuserinput";
}

function classifyZcodeTool(toolName: string): ZcodeToolClassification {
  const normalizedName = normalizeToolName(toolName);
  const known = KNOWN_ZCODE_TOOLS[normalizedName];
  if (known !== undefined) {
    return { normalizedName, ...known };
  }
  return {
    normalizedName,
    itemType: "dynamic_tool",
    requestKind: "permission",
  };
}

function asRecord(value: unknown): ZcodeRecord | undefined {
  return Predicate.isObject(value) && !Array.isArray(value) ? value : undefined;
}

function parseInputRecord(input: unknown): ZcodeRecord | undefined {
  const direct = asRecord(input);
  if (direct !== undefined) return direct;
  if (typeof input === "string" && input.trim().startsWith("{")) {
    return Option.getOrUndefined(decodeRecordJsonOption(input));
  }
  return undefined;
}

function firstNonEmptyString(
  record: ZcodeRecord | undefined,
  keys: ReadonlyArray<string>,
): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function firstString(
  record: ZcodeRecord | undefined,
  keys: ReadonlyArray<string>,
): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function firstInt(
  record: ZcodeRecord | undefined,
  keys: ReadonlyArray<string>,
): number | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isSafeInteger(value)) {
      return value;
    }
  }
  return undefined;
}

function withoutTrailingHighSurrogate(text: string): string {
  if (text.length === 0) return text;
  const last = text.charCodeAt(text.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${withoutTrailingHighSurrogate(text.slice(0, Math.max(0, maxChars - 1)))}…`;
}

function stringifyUnknown(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        parts.push(block);
        continue;
      }
      const record = asRecord(block);
      if (!record) continue;
      if (record["type"] === "text" && typeof record["text"] === "string") {
        parts.push(record["text"]);
      } else if (typeof record["content"] === "string") {
        parts.push(record["content"]);
      }
    }
    return parts.join("\n");
  }
  const record = asRecord(content);
  if (record) {
    if (typeof record["text"] === "string") return record["text"];
    const stdout = typeof record["stdout"] === "string" ? record["stdout"] : undefined;
    const stderr = typeof record["stderr"] === "string" ? record["stderr"] : undefined;
    if (stdout !== undefined || stderr !== undefined) {
      return [stdout, stderr]
        .filter((part): part is string => Boolean(part && part.length > 0))
        .join("\n");
    }
    if (typeof record["output"] === "string") return record["output"];
    if (typeof record["content"] === "string") return record["content"];
    if (Array.isArray(record["content"])) return extractTextFromContent(record["content"]);
    if (typeof record["message"] === "string") return record["message"];
  }
  return "";
}

function countDiffChanges(diffStr: string): {
  readonly additions: number;
  readonly deletions: number;
} | null {
  let additions = 0;
  let deletions = 0;
  let sawDiffMarker = false;
  for (const line of diffStr.split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")) {
      sawDiffMarker = true;
      continue;
    }
    if (line.startsWith("+")) {
      additions += 1;
      sawDiffMarker = true;
    } else if (line.startsWith("-")) {
      deletions += 1;
      sawDiffMarker = true;
    }
  }
  return sawDiffMarker ? { additions, deletions } : null;
}

function parseWebSearchResults(
  output: unknown,
  urlFallback?: string,
): ReadonlyArray<OrchestrationV2WebSearchResult> {
  let candidate: unknown = output;
  if (typeof candidate === "string") {
    const trimmed = candidate.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      const parsed = Option.getOrUndefined(decodeUnknownJsonOption(trimmed));
      if (parsed !== undefined) {
        candidate = parsed;
      }
    }
  }
  const record = asRecord(candidate);
  const rawList = Array.isArray(candidate)
    ? candidate
    : Array.isArray(record?.["results"])
      ? record["results"]
      : Array.isArray(record?.["items"])
        ? record["items"]
        : undefined;
  if (rawList !== undefined) {
    const results: OrchestrationV2WebSearchResult[] = [];
    for (const entry of rawList) {
      const entryRecord = asRecord(entry);
      if (!entryRecord) continue;
      const url = firstNonEmptyString(entryRecord, ["url", "link", "href"]);
      const title = firstNonEmptyString(entryRecord, ["title", "name"]);
      const snippet = firstNonEmptyString(entryRecord, [
        "snippet",
        "description",
        "summary",
        "text",
        "content",
      ]);
      if (url || title || snippet) {
        results.push({
          ...(url ? { url } : {}),
          ...(title ? { title } : {}),
          ...(snippet ? { snippet: truncateText(snippet, MAX_WEB_SNIPPET_CHARS) } : {}),
        });
      }
    }
    if (results.length > 0) return results;
  }
  const text = extractTextFromContent(output).trim();
  if (text.length > 0) {
    return [
      {
        ...(urlFallback ? { url: urlFallback } : {}),
        snippet: truncateText(text, MAX_WEB_SNIPPET_CHARS),
      },
    ];
  }
  return [];
}

function normalizeMcpToolName(toolName: string): string {
  if (/^mcp__[^_]+__.+/i.test(toolName)) {
    return toolName;
  }
  const singleUnderscore = /^mcp_([^_]+)_(.+)$/i.exec(toolName);
  if (singleUnderscore) {
    return `mcp__${singleUnderscore[1]}__${singleUnderscore[2]}`;
  }
  return toolName;
}

type TurnItemFields<
  T extends OrchestrationV2TurnItem["type"],
  K extends keyof Extract<OrchestrationV2TurnItem, { type: T }>,
> = Pick<Extract<OrchestrationV2TurnItem, { type: T }>, K>;

type ZcodeToolPresentation = {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly title: string | null;
  readonly toolIcon?: ToolActivityIcon | undefined;
  readonly toolSource?: ToolActivitySource | undefined;
} & (
  | TurnItemFields<
      "command_execution",
      "type" | "input" | "output" | "exitCode" | "outputIndicatesFailure"
    >
  | TurnItemFields<
      "file_change",
      "type" | "fileName" | "oldStr" | "newStr" | "diffStr" | "additions" | "deletions"
    >
  | TurnItemFields<"web_search", "type" | "patterns" | "results">
  | TurnItemFields<"dynamic_tool", "type" | "toolName" | "viewedImagePath" | "input" | "output">
);

function zcodeToolPresentation(input: {
  readonly toolName: string;
  readonly input: unknown;
  readonly output?: unknown;
  readonly outputText?: string | undefined;
  readonly status: OrchestrationV2TurnItemStatus;
  readonly exitCode?: number | undefined;
  readonly displayName?: string | undefined;
  readonly diffStr?: string | undefined;
  readonly isError?: boolean | undefined;
}): ZcodeToolPresentation {
  const classification = classifyZcodeTool(input.toolName);
  const inputRecord = parseInputRecord(input.input);
  const outputText =
    input.outputText !== undefined
      ? input.outputText
      : input.output !== undefined
        ? extractTextFromContent(input.output)
        : "";
  const titleOverride = input.displayName?.trim() || undefined;

  if (classification.itemType === "command_execution") {
    const command =
      firstNonEmptyString(inputRecord, ["command", "cmd", "script"]) ??
      (typeof input.input === "string" && input.input.trim().length > 0
        ? input.input.trim()
        : inputRecord && Object.keys(inputRecord).length > 0
          ? `${input.toolName}: ${stringifyUnknown(inputRecord)}`
          : input.toolName);
    const outputIndicatesFailure =
      input.isError === true ||
      input.status === "failed" ||
      (input.exitCode !== undefined && input.exitCode !== 0);
    return {
      status: input.status,
      title: titleOverride ?? null,
      type: "command_execution",
      input: command,
      ...(outputText.length > 0 ? { output: outputText } : {}),
      ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
      ...(outputIndicatesFailure ? { outputIndicatesFailure: true } : {}),
    };
  }

  if (classification.itemType === "file_change") {
    const fileName =
      firstNonEmptyString(inputRecord, [
        "file_path",
        "filePath",
        "path",
        "notebook_path",
        "target_file",
        "fileName",
        "filename",
      ]) ?? input.toolName;
    const oldStr = firstString(inputRecord, ["old_string", "old_str", "oldStr", "oldText"]);
    const newStr = firstString(inputRecord, [
      "new_string",
      "new_str",
      "newStr",
      "newText",
      "content",
      "new_source",
    ]);
    const diffStr =
      input.diffStr?.trim() ||
      firstNonEmptyString(inputRecord, ["diff", "diffStr", "patch", "fileDiff"]) ||
      (outputText.trim().length > 0 && (input.status === "failed" || outputText.includes("@@"))
        ? outputText
        : undefined);
    const counts = diffStr ? countDiffChanges(diffStr) : null;
    return {
      status: input.status,
      title: titleOverride ?? null,
      type: "file_change",
      fileName,
      ...(oldStr !== undefined ? { oldStr } : {}),
      ...(newStr !== undefined ? { newStr } : {}),
      ...(diffStr !== undefined ? { diffStr } : {}),
      ...(counts !== null ? { additions: counts.additions, deletions: counts.deletions } : {}),
    };
  }

  if (classification.itemType === "web_search") {
    const query =
      firstNonEmptyString(inputRecord, ["query", "url", "pattern", "search_query"]) ??
      firstNonEmptyString(asRecord(input.output), ["query"]);
    const url = firstNonEmptyString(inputRecord, ["url"]);
    const results =
      input.output !== undefined || outputText.length > 0
        ? parseWebSearchResults(input.output ?? outputText, url)
        : [];
    return {
      status: input.status,
      title: titleOverride ?? null,
      type: "web_search",
      ...(query ? { patterns: [query] } : {}),
      ...(results.length > 0 ? { results: [...results] } : {}),
    };
  }

  const readPath = READ_TOOL_NAMES.has(classification.normalizedName)
    ? firstNonEmptyString(inputRecord, ["file_path", "filePath", "path", "target_file"])
    : undefined;
  const viewedImagePath = viewedImagePreviewPath(readPath);
  const searchLabel = SEARCH_TOOL_NAMES.has(classification.normalizedName)
    ? formatSearchToolLabel({ input: inputRecord })
    : undefined;
  const mcp = /^mcp_/i.test(input.toolName)
    ? mcpToolPresentation({
        toolName: normalizeMcpToolName(input.toolName),
        ...(titleOverride ? { title: titleOverride } : {}),
      })
    : undefined;
  const title =
    readPath !== undefined
      ? formatReadToolLabel(readPath)
      : (searchLabel ??
        dynamicToolTitle(input.toolName, inputRecord ?? input.input) ??
        mcp?.title ??
        titleOverride ??
        null);

  return {
    status: input.status,
    title,
    ...(mcp?.toolIcon ? { toolIcon: mcp.toolIcon } : {}),
    ...(mcp?.toolSource ? { toolSource: mcp.toolSource } : {}),
    type: "dynamic_tool",
    toolName: input.toolName.trim() || "tool",
    ...(viewedImagePath !== undefined ? { viewedImagePath } : {}),
    input: inputRecord ?? input.input ?? {},
    ...(input.output !== undefined
      ? { output: input.output }
      : outputText.length > 0
        ? { output: outputText }
        : {}),
  };
}

function extractTodoSteps(input: unknown): ReadonlyArray<OrchestrationV2PlanStep> {
  const record = parseInputRecord(input);
  const todos = record?.["todos"] ?? record?.["items"];
  if (!Array.isArray(todos)) return [];
  return todos.flatMap((entry, index): ReadonlyArray<OrchestrationV2PlanStep> => {
    const todo = asRecord(entry);
    if (!todo) return [];
    const text = firstNonEmptyString(todo, ["content", "text", "title", "subject"]);
    if (!text) return [];
    const rawStatus = typeof todo["status"] === "string" ? todo["status"].toLowerCase() : "pending";
    const status: OrchestrationV2PlanStep["status"] =
      rawStatus === "completed" || rawStatus === "done"
        ? "completed"
        : rawStatus === "in_progress" || rawStatus === "inprogress" || rawStatus === "running"
          ? "running"
          : "pending";
    const id = firstNonEmptyString(todo, ["id"]) ?? `todo-${index}`;
    return [{ id, text, status }];
  });
}

function extractProposedPlan(input: unknown, fallbackPrompt?: string): string | null {
  const record = parseInputRecord(input);
  const plan = firstNonEmptyString(record, [
    "plan",
    "planContent",
    "plan_content",
    "markdown",
    "content",
  ]);
  if (plan !== undefined) return plan;
  const promptTrimmed = fallbackPrompt?.trim();
  return promptTrimmed && promptTrimmed.length > 0 ? promptTrimmed : null;
}

function extractToolResultInfo(
  result: unknown,
  explicitIsError?: boolean,
): {
  readonly outputText: string;
  readonly outputValue: unknown;
  readonly exitCode: number | undefined;
  readonly diffStr: string | undefined;
  readonly isError: boolean;
} {
  const resultRecord = asRecord(result);
  const metadataRecord = zcodeRecordObject(resultRecord, "metadata");
  const exitCode =
    firstInt(resultRecord, ["exitCode", "exit_code", "returnCode", "code"]) ??
    firstInt(metadataRecord, ["exitCode", "exit_code", "returnCode"]);
  const diffStr =
    firstNonEmptyString(resultRecord, ["fileDiff", "diff", "diffStr", "patch"]) ??
    firstNonEmptyString(metadataRecord, ["fileDiff", "diff", "diffStr", "patch"]);
  const outputText = extractTextFromContent(result);
  const isError =
    explicitIsError === true ||
    resultRecord?.["isError"] === true ||
    resultRecord?.["is_error"] === true ||
    (exitCode !== undefined && exitCode !== 0);
  const outputValue: unknown =
    outputText.length > 0 ? outputText : result !== undefined ? result : undefined;
  return { outputText, outputValue, exitCode, diffStr, isError };
}

function mapZcodePermissionOptions(
  rawOptions: ReadonlyArray<ZcodePermissionOption>,
): {
  readonly options: ReadonlyArray<ProviderApprovalOption>;
  readonly optionByDecision: ReadonlyMap<ProviderApprovalDecision, ZcodePermissionOption>;
} {
  const options: ProviderApprovalOption[] = [];
  const optionByDecision = new Map<ProviderApprovalDecision, ZcodePermissionOption>();

  for (const opt of rawOptions) {
    const key = `${opt.kind} ${opt.optionId}`.toLowerCase();
    let decision: ProviderApprovalDecision | undefined;
    if (key.includes("deny") || key.includes("reject") || key.includes("decline")) {
      decision = "decline";
    } else if (key.includes("cancel") || key.includes("abort")) {
      decision = "cancel";
    } else if (key.includes("always") || key.includes("persist")) {
      decision = "acceptAlways";
    } else if (key.includes("session")) {
      decision = "acceptForSession";
    } else if (key.includes("once") || key.includes("allow") || key.includes("accept")) {
      decision = "accept";
    }
    if (decision !== undefined && !optionByDecision.has(decision)) {
      optionByDecision.set(decision, opt);
      options.push({
        decision,
        label: opt.name.trim() || decision,
      });
    }
  }

  if (options.length === 0) {
    options.push(
      { decision: "accept", label: "Allow once" },
      { decision: "acceptAlways", label: "Always allow" },
      { decision: "decline", label: "Deny" },
    );
  } else if (!optionByDecision.has("decline") && !optionByDecision.has("cancel")) {
    options.push({ decision: "decline", label: "Deny" });
  }

  return { options, optionByDecision };
}

function summarizePermissionPrompt(params: ZcodePermissionRequestParams): {
  readonly requestKind: ProviderRequestKind;
  readonly prompt: string;
  readonly reason: string | undefined;
} {
  const inputRecord = parseInputRecord(params.input);
  const classification = classifyZcodeTool(params.toolName);
  const fileDiff = firstNonEmptyString(inputRecord, ["fileDiff", "diff", "patch"]);
  const requestKind: ProviderRequestKind =
    fileDiff !== undefined ? "file-change" : classification.requestKind;
  const command = firstNonEmptyString(inputRecord, ["command", "cmd", "script"]);
  const targetPath = firstNonEmptyString(inputRecord, [
    "file_path",
    "filePath",
    "path",
    "notebook_path",
    "target_file",
    "fileName",
    "filename",
  ]);

  let prompt: string;
  if (requestKind === "command" && command !== undefined) {
    prompt = truncateText(command, MAX_PROMPT_SUMMARY_CHARS);
  } else if (
    (requestKind === "file-change" || requestKind === "file-read") &&
    targetPath !== undefined
  ) {
    prompt = `${params.toolName}: ${truncateText(targetPath, MAX_PROMPT_SUMMARY_CHARS)}`;
  } else if (inputRecord !== undefined && Object.keys(inputRecord).length > 0) {
    prompt = `${params.toolName}: ${truncateText(stringifyUnknown(inputRecord), MAX_PROMPT_SUMMARY_CHARS)}`;
  } else {
    prompt = params.toolName;
  }

  const reasonParts: string[] = [];
  if (params.reason.trim().length > 0 && params.reason.trim() !== prompt) {
    reasonParts.push(params.reason.trim());
  }
  if (fileDiff !== undefined) {
    reasonParts.push(truncateText(fileDiff, MAX_APPROVAL_DIFF_PREVIEW_CHARS));
  }

  return {
    requestKind,
    prompt,
    reason: reasonParts.length > 0 ? reasonParts.join("\n") : undefined,
  };
}

function buildPermissionDecisionResponse(input: {
  readonly decision?: ProviderApprovalDecision | undefined;
  readonly feedback?: string | undefined;
  readonly optionByDecision: ReadonlyMap<ProviderApprovalDecision, ZcodePermissionOption>;
}): ZcodePermissionDecisionResponse {
  const decision = input.decision ?? "decline";
  const matched = input.optionByDecision.get(decision);
  if (matched?.response !== undefined) {
    return {
      ...matched.response,
      ...(input.feedback?.trim() ? { reason: input.feedback.trim() } : {}),
    };
  }
  switch (decision) {
    case "accept":
    case "acceptForSession":
    case "acceptAlways":
      return { decision: "allow" };
    case "cancel":
      return {
        decision: "deny",
        reason: input.feedback?.trim() || "User cancelled tool execution.",
      };
    case "decline":
      return {
        decision: "deny",
        reason: input.feedback?.trim() || "User denied tool execution.",
      };
  }
}

function mapZcodeUserInputQuestions(
  params: ZcodeUserInputRequestParams,
): ReadonlyArray<OrchestrationV2UserInputQuestion> {
  if (params.questions !== undefined && params.questions.length > 0) {
    return params.questions.map((q, index) => ({
      id: q.question,
      header: q.header.trim() || `Question ${index + 1}`,
      question: q.question,
      options: q.options.map((opt) => ({
        label: opt.label,
        description: opt.description ?? opt.label,
        ...(opt.value !== opt.label ? { value: opt.value } : {}),
        ...(opt.preview !== undefined ? { preview: opt.preview } : {}),
      })),
      multiSelect: q.multiSelect === true,
      allowCustomAnswer: true,
      required: true,
    }));
  }
  const singlePrompt = params.prompt?.trim();
  if (singlePrompt && singlePrompt.length > 0) {
    return [
      {
        id: singlePrompt,
        header: "Input",
        question: singlePrompt,
        options: [],
        allowCustomAnswer: true,
        required: true,
      },
    ];
  }
  return [];
}

function formatUserInputAnswers(answers: ProviderUserInputAnswers): Record<string, string> {
  return Object.fromEntries(
    Object.entries(answers).map(([question, answer]) => [
      question,
      Array.isArray(answer)
        ? answer.filter((value): value is string => typeof value === "string").join(", ")
        : typeof answer === "string"
          ? answer
          : String(answer ?? ""),
    ]),
  );
}

// ── Adapter State Interfaces ──────────────────────────────────────────────────

interface ZcodeStreamBlockState {
  readonly key: string;
  readonly nativeItemId: string;
  readonly kind: "text" | "reasoning";
  streamSource: "model_streaming" | "part_delta" | "part_upsert";
  text: string;
  completed: boolean;
  published: boolean;
  readonly startedAt: DateTime.Utc;
}

interface ZcodeToolCallState {
  readonly toolCallId: string;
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

type ZcodePendingRequest =
  | {
      readonly kind: "permission";
      readonly nativeRequestId: string;
      readonly optionByDecision: ReadonlyMap<ProviderApprovalDecision, ZcodePermissionOption>;
      readonly deferred: Deferred.Deferred<ZcodePermissionDecisionResponse, never>;
      request: OrchestrationV2RuntimeRequest;
      node: OrchestrationV2ExecutionNode;
      item: OrchestrationV2TurnItem;
    }
  | {
      readonly kind: "user_input";
      readonly nativeRequestId: string;
      readonly isPlanApproval: boolean;
      readonly deferred: Deferred.Deferred<ZcodeUserInputResponse, never>;
      request: OrchestrationV2RuntimeRequest;
      node: OrchestrationV2ExecutionNode;
      item: OrchestrationV2TurnItem;
    };

interface ZcodeUsageTotals {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

interface ActiveZcodeTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  providerTurn: OrchestrationV2ProviderTurn;
  readonly nativeId: string;
  readonly ordinals: Map<string, number>;
  readonly startedAtMap: Map<string, DateTime.Utc>;
  nextOrdinal: number;
  blockSeq: number;
  activeTextBlockKey?: string | undefined;
  activeReasoningBlockKey?: string | undefined;
  readonly blocksByKey: Map<string, ZcodeStreamBlockState>;
  readonly dirtyBlocks: Set<ZcodeStreamBlockState>;
  readonly toolCalls: Map<string, ZcodeToolCallState>;
  readonly done: Deferred.Deferred<void>;
  usage: ZcodeUsageTotals;
  emittedAssistantText: boolean;
  todoPlanId?: PlanId | undefined;
  proposedPlanId?: PlanId | undefined;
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
    driver: ZCODE_PROVIDER,
    nativeId,
    strength,
  };
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

function formatAppContextNotes(
  appContext: ProviderAdapter.ProviderAdapterV2TurnInput["appContext"],
  seenFingerprints: Map<string, string>,
): string {
  if (!appContext || appContext.length === 0) return "";
  const fresh: string[] = [];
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

function resolveModelSlug(selection: ModelSelection, fallback: string): string {
  const trimmed = selection.model.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === "default") {
    return fallback;
  }
  return trimmed;
}

// ── Adapter Implementation ────────────────────────────────────────────────────

export const makeZcodeAdapterV2 = Effect.fn("makeZcodeAdapterV2")(function* (
  options: ZcodeAdapterV2Options,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const providerHost = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const homeDirectory = yield* HostProcess.HomeDirectory;

  const protocolError = (
    detail: string,
    payload?: unknown,
    reason?: ProviderAdapter.ProviderAdapterFailureReason,
  ) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: ZCODE_PROVIDER,
      detail,
      ...(reason !== undefined ? { reason } : {}),
      ...(payload !== undefined ? { payload } : {}),
    });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: ZCODE_PROVIDER,
    getCapabilities: Effect.fn("ZcodeAdapterV2.getCapabilities")(function () {
      return Effect.succeed(ZcodeProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("ZcodeAdapterV2.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("ZcodeAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) {
      if (!options.settings.enabled) {
        return yield* protocolError("ZCode is disabled in N1 Code settings");
      }

      const resolvedLaunchArgs = resolveZcodeLaunchArgs(options.settings.launchArgs);
      if (!resolvedLaunchArgs.ok) {
        return yield* protocolError(resolvedLaunchArgs.message);
      }

      const scope = yield* Effect.scope;
      const cwd = input.runtimePolicy.cwd ?? providerHost.paths.cwd;
      const mcpSession = yield* mcpSessions.read(input.threadId);
      const serverEnv: NodeJS.ProcessEnv = {
        ...McpProviderSession.withAgentDeviceEnvironment(options.environment, mcpSession),
        T3CODE_THREAD_ID: input.threadId,
      };
      const configuredBinary = options.settings.binaryPath.trim();
      const effectiveBinaryPath =
        configuredBinary.length > 0 && configuredBinary !== ZCODE_DEFAULT_BINARY
          ? expandHomePath(configuredBinary, homeDirectory)
          : configuredBinary;
      const effectiveSettings: ZcodeSettings = {
        ...options.settings,
        binaryPath: effectiveBinaryPath,
      };

      const createClient =
        options.createAppServerClient ??
        ((spawnOptions: ZcodeAppServerSpawnOptions) =>
          makeZcodeAppServerClient(spawnOptions).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, pathService),
          ));

      const appServerClient = yield* createClient({
        settings: effectiveSettings,
        env: serverEnv,
        cwd,
        homeDirectory,
        syncAccountConfig: true,
        ...(options.requestTimeoutMs !== undefined
          ? { requestTimeoutMs: options.requestTimeoutMs }
          : {}),
      }).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: ZCODE_PROVIDER,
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
        driver: ZCODE_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd,
        model: resolveModelSlug(input.modelSelection, ZCODE_DEFAULT_MODEL),
        capabilities: ZcodeProviderCapabilitiesV2,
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
      let activeZcodeSessionId: string | undefined;
      let sessionPumpFiber: Fiber.Fiber<void, never> | undefined;
      let globalPumpFiber: Fiber.Fiber<void, never> | undefined;
      let sessionEpoch = 0;
      let thread: OrchestrationV2ProviderThread | undefined;
      let activeTurn: ActiveZcodeTurn | undefined;
      let availableModels: ReadonlyArray<ZcodeAvailableModel> = [];
      let currentZcodeModel: ZcodeModelSelection | undefined;
      let appliedModelId: string | undefined;
      let appliedProviderId: string | undefined;
      let appliedThoughtLevel: string | undefined;
      let appliedContextWindow: number | undefined;
      let appliedPermissionMode: ZcodePermissionMode | undefined;
      let appliedPlanEnabled = false;
      let runtimeInstructionsSent = false;
      let turnCounter = 0;
      const seenAppContext = new Map<string, string>();
      const pendingRequests = new Map<RuntimeRequestId, ZcodePendingRequest>();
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
          driver: ZCODE_PROVIDER,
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
          driver: ZCODE_PROVIDER,
          providerThread: thread,
        });
      });

      const findAvailableModel = (slug: string): ZcodeAvailableModel | undefined => {
        const lower = slug.toLowerCase();
        return (
          availableModels.find((candidate) => candidate.ref.modelId === slug) ??
          availableModels.find((candidate) => candidate.ref.modelId.toLowerCase() === lower)
        );
      };

      const getModelContextWindow = (modelSelection: ModelSelection): number | undefined => {
        const slug = resolveModelSlug(
          modelSelection,
          currentZcodeModel?.modelId ?? ZCODE_DEFAULT_MODEL,
        );
        const liveModel = findAvailableModel(slug);
        return liveModel?.contextWindow ?? appliedContextWindow;
      };

      const resolveTargetModelSelection = (
        modelSelection: ModelSelection,
      ): {
        readonly zcodeModel: ZcodeModelSelection;
        readonly reasoningLevel: string | undefined;
        readonly availableModel: ZcodeAvailableModel | undefined;
      } => {
        const fallbackModel =
          currentZcodeModel?.modelId ?? availableModels[0]?.ref.modelId ?? ZCODE_DEFAULT_MODEL;
        const requestedSlug = resolveModelSlug(modelSelection, fallbackModel);
        const availableModel = findAvailableModel(requestedSlug);
        const requestedEffort = getModelSelectionStringOptionValue(
          modelSelection,
          "reasoningEffort",
        );

        const reasoningLevel =
          availableModel !== undefined
            ? resolveZcodeReasoningLevel(availableModel, requestedEffort)
            : (requestedEffort?.trim() ||
                (requestedSlug.toLowerCase().startsWith("glm-5")
                  ? ZCODE_DEFAULT_THOUGHT_LEVEL
                  : undefined));

        const providerId =
          availableModel?.ref.providerId ??
          currentZcodeModel?.providerId ??
          (appServerClient.authContext.hasBigModelEnvKey || appServerClient.authContext.hasZaiEnvKey
            ? appServerClient.authContext.primaryAccountProviderId
            : (appServerClient.authContext.manualProviders[0]?.providerId ??
              appServerClient.authContext.primaryAccountProviderId));

        const modelId = availableModel?.ref.modelId ?? requestedSlug;
        const zcodeModel: ZcodeModelSelection = {
          providerId,
          modelId,
          ...(reasoningLevel !== undefined ? { options: { reasoningLevel } } : {}),
        };

        return { zcodeModel, reasoningLevel, availableModel };
      };

      const applySnapshotMetadata = (snapshot: ZcodeSessionSnapshot) => {
        if (snapshot.settings.model.available.length > 0) {
          availableModels = snapshot.settings.model.available;
        }
        const reportedModel = snapshot.settings.model.current ?? snapshot.session.model;
        if (reportedModel !== undefined) {
          currentZcodeModel = reportedModel;
          appliedModelId = reportedModel.modelId;
          appliedProviderId = reportedModel.providerId;
          if (reportedModel.options?.reasoningLevel !== undefined) {
            appliedThoughtLevel = reportedModel.options.reasoningLevel;
          }
        }
        if (snapshot.settings.thoughtLevel.current !== undefined) {
          appliedThoughtLevel = snapshot.settings.thoughtLevel.current;
        } else if (
          appliedThoughtLevel === undefined &&
          snapshot.settings.thoughtLevel.defaultLevel !== undefined
        ) {
          appliedThoughtLevel = snapshot.settings.thoughtLevel.defaultLevel;
        }
        if (snapshot.projection.contextWindow > 0) {
          appliedContextWindow = snapshot.projection.contextWindow;
        } else if (appliedModelId !== undefined) {
          const liveModel = findAvailableModel(appliedModelId);
          if (liveModel?.contextWindow !== undefined && liveModel.contextWindow > 0) {
            appliedContextWindow = liveModel.contextWindow;
          }
        }
      };

      const itemIdentity = (turn: ActiveZcodeTurn, nativeId: string) =>
        `${options.instanceId}:${turn.input.providerThread.id}:${turn.nativeId}:${nativeId}`;

      const allocateBaseItem = (turn: ActiveZcodeTurn, nativeId: string, time: DateTime.Utc) => {
        if (!turn.ordinals.has(nativeId)) {
          turn.ordinals.set(nativeId, turn.nextOrdinal++);
        }
        if (!turn.startedAtMap.has(nativeId)) {
          turn.startedAtMap.set(nativeId, time);
        }
        const identity = itemIdentity(turn, nativeId);
        return {
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: ZCODE_PROVIDER,
            nativeItemId: identity,
          }),
          nodeId: idAllocator.derive.nodeFromProviderItem({
            driver: ZCODE_PROVIDER,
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
        turn: ActiveZcodeTurn,
        block: ZcodeStreamBlockState,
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
            driver: ZCODE_PROVIDER,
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
          yield* emit({ type: "message.updated", driver: ZCODE_PROVIDER, message });
          yield* emit({
            type: "node.updated",
            driver: ZCODE_PROVIDER,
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
            driver: ZCODE_PROVIDER,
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
            driver: ZCODE_PROVIDER,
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
            driver: ZCODE_PROVIDER,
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

      const flushDirtyBlocks = Effect.fnUntraced(function* (turn: ActiveZcodeTurn) {
        if (turn.dirtyBlocks.size === 0) return;
        const blocks = [...turn.dirtyBlocks];
        turn.dirtyBlocks.clear();
        for (const block of blocks) {
          yield* publishStreamBlock(turn, block);
        }
      });

      const scheduleFlush = Effect.fnUntraced(function* (turn: ActiveZcodeTurn) {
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
        turn: ActiveZcodeTurn,
        toolCall: ZcodeToolCallState,
      ) {
        if (toolCall.hiddenAsDedicatedItem && toolCall.status !== "failed") {
          return;
        }
        const time = yield* DateTime.now;
        const base = allocateBaseItem(turn, `tool:${toolCall.toolCallId}`, toolCall.startedAt);
        const presentation = zcodeToolPresentation({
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
          driver: ZCODE_PROVIDER,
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
          driver: ZCODE_PROVIDER,
          turnItem,
        });
      });

      const emitTodoPlan = Effect.fnUntraced(function* (
        turn: ActiveZcodeTurn,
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
              driver: ZCODE_PROVIDER,
            })
            .pipe(
              Effect.mapError((cause) => protocolError("Cannot allocate ZCode todo plan", cause)),
            ));
        turn.todoPlanId = planId;
        const status = steps.every((step) => step.status === "completed") ? "completed" : "active";
        yield* emit({
          type: "plan.updated",
          driver: ZCODE_PROVIDER,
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
          driver: ZCODE_PROVIDER,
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
          driver: ZCODE_PROVIDER,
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
        turn: ActiveZcodeTurn,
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
              driver: ZCODE_PROVIDER,
            })
            .pipe(
              Effect.mapError((cause) =>
                protocolError("Cannot allocate ZCode proposed plan", cause),
              ),
            ));
        turn.proposedPlanId = planId;
        yield* emit({
          type: "plan.updated",
          driver: ZCODE_PROVIDER,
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
          driver: ZCODE_PROVIDER,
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
          driver: ZCODE_PROVIDER,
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

      const updateTokenUsage = Effect.fnUntraced(function* (
        turn: ActiveZcodeTurn,
        usage: ZcodeUsageTotals,
        usageStatus: "partial" | "complete",
        explicitUsedTokens?: number,
        explicitMaxTokens?: number,
      ) {
        const time = yield* DateTime.now;
        const maxTokens =
          explicitMaxTokens ?? getModelContextWindow(turn.input.modelSelection) ?? null;
        const promptInput = usage.inputTokens + usage.cacheCreationTokens + usage.cacheReadTokens;
        const computedUsed = promptInput + usage.outputTokens;
        const usedTokens =
          explicitUsedTokens !== undefined && explicitUsedTokens > 0
            ? explicitUsedTokens
            : computedUsed;

        const tokenUsage: OrchestrationV2ProviderTurnTokenUsage = {
          usedTokens,
          maxTokens,
          inputTokens: promptInput,
          cachedInputTokens: usage.cacheReadTokens,
          outputTokens: usage.outputTokens,
          reasoningOutputTokens: usage.reasoningTokens,
          updatedAt: DateTime.formatIso(time),
        };
        turn.providerTurn = {
          ...turn.providerTurn,
          tokenUsage,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus,
            hasSubagents: false,
            inputTokens: promptInput,
            outputTokens: usage.outputTokens,
            cachedInputTokens: usage.cacheReadTokens,
            ...(usage.cacheCreationTokens > 0
              ? { cacheCreationTokens: usage.cacheCreationTokens }
              : {}),
            reasoningTokens: usage.reasoningTokens,
          },
        };
        yield* emit({
          type: "provider_turn.updated",
          driver: ZCODE_PROVIDER,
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
              reasoningOutputTokens: usage.reasoningTokens,
            },
          });
        }
      });

      const resolvePendingRequest = Effect.fnUntraced(function* (
        entry: ZcodePendingRequest,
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
            reason: "This ZCode request has ended.",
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
        if (status === "cancelled") {
          if (entry.kind === "permission") {
            yield* Deferred.succeed(entry.deferred, {
              decision: "deny",
              reason: "ZCode request was cancelled.",
            }).pipe(Effect.ignore);
          } else {
            yield* Deferred.succeed(entry.deferred, {
              action: "cancel",
              reason: "ZCode request was cancelled.",
            }).pipe(Effect.ignore);
          }
        }
        yield* emit({
          type: "runtime_request.updated",
          driver: ZCODE_PROVIDER,
          threadId: entry.node.threadId,
          runtimeRequest: entry.request,
        });
        yield* emit({ type: "node.updated", driver: ZCODE_PROVIDER, node: entry.node });
        yield* emit({ type: "turn_item.updated", driver: ZCODE_PROVIDER, turnItem: entry.item });
        if (pendingRequests.size === 0 && !closed && !broken) {
          yield* updateSession(activeTurn ? "running" : "ready");
        }
      });

      const finishTurn = Effect.fnUntraced(function* (
        turn: ActiveZcodeTurn,
        status: "completed" | "interrupted" | "cancelled" | "failed",
        detail?: string,
        disposition: "reusable" | "broken" = "reusable",
      ) {
        if (activeTurn !== turn || turn.settled) return;
        turn.settled = true;
        const completedAt = yield* DateTime.now;

        for (const block of turn.blocksByKey.values()) {
          if (!block.completed) {
            block.completed = true;
            if (block.text.length > 0 || block.published) {
              turn.dirtyBlocks.add(block);
            }
          }
        }
        yield* flushDirtyBlocks(turn);

        for (const toolCall of turn.toolCalls.values()) {
          if (toolCall.status === "running" || toolCall.status === "pending") {
            toolCall.status = status === "completed" ? "completed" : status;
            toolCall.completedAt = completedAt;
            yield* publishToolCall(turn, toolCall);
          }
        }

        for (const entry of pendingRequests.values()) {
          yield* resolvePendingRequest(entry, "cancelled");
        }

        turn.providerTurn = {
          ...turn.providerTurn,
          status,
          completedAt,
        };
        yield* emit({
          type: "provider_turn.updated",
          driver: ZCODE_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn: turn.providerTurn,
        });
        yield* updateThread({
          status: disposition === "broken" ? "error" : "idle",
        });
        yield* updateSession(disposition === "broken" ? "error" : "ready", detail ?? null);
        activeTurn = undefined;

        if (status === "failed") {
          const failure = makeProviderFailure({
            class: disposition === "broken" ? "transport_error" : "provider_error",
            message: detail ?? "ZCode turn failed.",
          });
          const failureOrdinal = turn.nextOrdinal++;
          const failureItem = makeProviderFailureTurnItem({
            driver: ZCODE_PROVIDER,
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
            driver: ZCODE_PROVIDER,
            turnItem: failureItem,
          });
          yield* emit({
            type: "turn.terminal",
            driver: ZCODE_PROVIDER,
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
            driver: ZCODE_PROVIDER,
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
            : "ZCode app-server transport closed unexpectedly.";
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

      // ── Interactive Reverse-Request Handlers ───────────────────────────────

      const handlePermissionRequest = Effect.fn("ZcodeAdapterV2.handlePermissionRequest")(function* (
        params: ZcodePermissionRequestParams,
      ): Effect.fn.Return<ZcodePermissionDecisionResponse, never> {
        const setupResult = yield* eventPermit.withPermits(1)(
            Effect.gen(function* () {
              const turn = activeTurn;
              if (
                closed ||
                broken ||
                turn === undefined ||
                thread === undefined ||
                (activeZcodeSessionId !== undefined && params.sessionId !== activeZcodeSessionId)
              ) {
                return undefined;
              }
              yield* flushDirtyBlocks(turn);

              const time = yield* DateTime.now;
              let toolCall = turn.toolCalls.get(params.toolCallId);
              if (toolCall === undefined) {
                toolCall = {
                  toolCallId: params.toolCallId,
                  toolName: params.toolName,
                  input: params.input ?? {},
                  partialJson: "",
                  outputText: "",
                  isError: false,
                  status: "running",
                  startedAt: time,
                  completedAt: null,
                  hiddenAsDedicatedItem: false,
                };
                turn.toolCalls.set(params.toolCallId, toolCall);
              } else if (params.input !== undefined) {
                toolCall.input = params.input;
              }
              yield* publishToolCall(turn, toolCall);

              const requestId = yield* idAllocator.allocate
                .runtimeRequest({
                  driver: ZCODE_PROVIDER,
                  providerTurnId: turn.providerTurn.id,
                  nativeRequestId: params.requestId,
                })
                .pipe(Effect.orElseSucceed(() => undefined));
              if (requestId === undefined) return undefined;

              const nodeId = idAllocator.derive.approvalNode({ requestId });
              const itemBase = allocateBaseItem(turn, `request:${params.requestId}`, time);
              const summary = summarizePermissionPrompt(params);
              const { options: approvalOptions, optionByDecision } = mapZcodePermissionOptions(
                params.options,
              );
              const deferred = yield* Deferred.make<ZcodePermissionDecisionResponse, never>();

              const runtimeRequest: OrchestrationV2RuntimeRequest = {
                id: requestId,
                nodeId,
                providerTurnId: turn.providerTurn.id,
                nativeRequestRef: nativeRef(params.requestId),
                kind: summary.requestKind,
                status: "pending",
                responseCapability: {
                  type: "live",
                  providerSessionId: input.providerSessionId,
                  supportsFeedback: true,
                },
                createdAt: time,
                resolvedAt: null,
              };
              const parentNodeId = idAllocator.derive.nodeFromProviderItem({
                driver: ZCODE_PROVIDER,
                nativeItemId: itemIdentity(turn, `tool:${params.toolCallId}`),
              });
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
                nativeItemRef: nativeRef(params.requestId),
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
                requestKind: summary.requestKind,
                prompt: summary.prompt,
                ...(summary.reason !== undefined ? { reason: summary.reason } : {}),
                options: [...approvalOptions],
              };

              pendingRequests.set(requestId, {
                kind: "permission",
                nativeRequestId: params.requestId,
                optionByDecision,
                deferred,
                request: runtimeRequest,
                node,
                item,
              });

              yield* emit({
                type: "runtime_request.updated",
                driver: ZCODE_PROVIDER,
                threadId: turn.input.threadId,
                runtimeRequest,
              });
              yield* emit({ type: "node.updated", driver: ZCODE_PROVIDER, node });
              yield* emit({ type: "turn_item.updated", driver: ZCODE_PROVIDER, turnItem: item });
              yield* updateSession("waiting");
              return deferred;
            }),
          );

          if (setupResult === undefined) {
            return {
              decision: "deny",
              reason: "ZCode adapter has no active turn for this permission request.",
            } satisfies ZcodePermissionDecisionResponse;
          }
          return yield* Deferred.await(setupResult);
      });

      const handleUserInputRequest = Effect.fn("ZcodeAdapterV2.handleUserInputRequest")(function* (
        params: ZcodeUserInputRequestParams,
      ): Effect.fn.Return<ZcodeUserInputResponse, never> {
        const setupResult = yield* eventPermit.withPermits(1)(
            Effect.gen(function* () {
              const turn = activeTurn;
              if (
                closed ||
                broken ||
                turn === undefined ||
                thread === undefined ||
                (activeZcodeSessionId !== undefined && params.sessionId !== activeZcodeSessionId)
              ) {
                return undefined;
              }
              yield* flushDirtyBlocks(turn);

              const time = yield* DateTime.now;
              const schemaObj = asRecord(params.schema);
              const isPlanApproval =
                zcodeRecordString(schemaObj, "interaction") === "plan_approval" ||
                isExitPlanModeTool(params.toolName ?? "");

              if (isPlanApproval) {
                const planMarkdown = extractProposedPlan(params.input, params.prompt);
                if (planMarkdown !== null) {
                  yield* emitProposedPlan(
                    turn,
                    params.toolCallId ?? params.requestId,
                    planMarkdown,
                  ).pipe(Effect.ignore);
                }
              }

              const requestId = yield* idAllocator.allocate
                .runtimeRequest({
                  driver: ZCODE_PROVIDER,
                  providerTurnId: turn.providerTurn.id,
                  nativeRequestId: params.requestId,
                })
                .pipe(Effect.orElseSucceed(() => undefined));
              if (requestId === undefined) return undefined;

              const nodeId = idAllocator.derive.approvalNode({ requestId });
              const itemBase = allocateBaseItem(turn, `request:${params.requestId}`, time);
              const deferred = yield* Deferred.make<ZcodeUserInputResponse, never>();

              if (isPlanApproval) {
                const runtimeRequest: OrchestrationV2RuntimeRequest = {
                  id: requestId,
                  nodeId,
                  providerTurnId: turn.providerTurn.id,
                  nativeRequestRef: nativeRef(params.requestId),
                  kind: "permission",
                  status: "pending",
                  responseCapability: {
                    type: "live",
                    providerSessionId: input.providerSessionId,
                    supportsFeedback: true,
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
                  kind: "approval_request",
                  status: "waiting",
                  countsForRun: false,
                  providerThreadId: turn.input.providerThread.id,
                  providerTurnId: turn.providerTurn.id,
                  nativeItemRef: nativeRef(params.requestId),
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
                  requestKind: "permission",
                  prompt:
                    params.prompt?.trim() || "Approve proposed plan and begin implementation?",
                  options: [
                    { decision: "accept", label: "Approve plan" },
                    { decision: "decline", label: "Keep planning" },
                  ],
                };
                pendingRequests.set(requestId, {
                  kind: "user_input",
                  nativeRequestId: params.requestId,
                  isPlanApproval: true,
                  deferred,
                  request: runtimeRequest,
                  node,
                  item,
                });
                yield* emit({
                  type: "runtime_request.updated",
                  driver: ZCODE_PROVIDER,
                  threadId: turn.input.threadId,
                  runtimeRequest,
                });
                yield* emit({ type: "node.updated", driver: ZCODE_PROVIDER, node });
                yield* emit({ type: "turn_item.updated", driver: ZCODE_PROVIDER, turnItem: item });
                yield* updateSession("waiting");
                return deferred;
              }

              const questions = mapZcodeUserInputQuestions(params);
              const runtimeRequest: OrchestrationV2RuntimeRequest = {
                id: requestId,
                nodeId,
                providerTurnId: turn.providerTurn.id,
                nativeRequestRef: nativeRef(params.requestId),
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
                nativeItemRef: nativeRef(params.requestId),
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
                nativeRequestId: params.requestId,
                isPlanApproval: false,
                deferred,
                request: runtimeRequest,
                node,
                item,
              });
              yield* emit({
                type: "runtime_request.updated",
                driver: ZCODE_PROVIDER,
                threadId: turn.input.threadId,
                runtimeRequest,
              });
              yield* emit({ type: "node.updated", driver: ZCODE_PROVIDER, node });
              yield* emit({ type: "turn_item.updated", driver: ZCODE_PROVIDER, turnItem: item });
              yield* updateSession("waiting");
              return deferred;
            }),
          );

          if (setupResult === undefined) {
            return {
              action: "cancel",
              reason: "ZCode adapter has no active turn for this user input request.",
            } satisfies ZcodeUserInputResponse;
          }
          return yield* Deferred.await(setupResult);
      });

      appServerClient.setHandlers({
        onPermissionRequest: handlePermissionRequest,
        onUserInputRequest: handleUserInputRequest,
      });

      // ── Streaming Event Processors ─────────────────────────────────────────

      const ensureStreamBlock = Effect.fnUntraced(function* (
        turn: ActiveZcodeTurn,
        kind: "text" | "reasoning",
        source: ZcodeStreamBlockState["streamSource"],
        explicitKey?: string,
      ) {
        const key =
          explicitKey ??
          (kind === "text" ? turn.activeTextBlockKey : turn.activeReasoningBlockKey) ??
          `${kind}:${++turn.blockSeq}`;
        let block = turn.blocksByKey.get(key);
        if (block === undefined) {
          const time = yield* DateTime.now;
          block = {
            key,
            nativeItemId: `${kind}:${key}`,
            kind,
            streamSource: source,
            text: "",
            completed: false,
            published: false,
            startedAt: time,
          };
          turn.blocksByKey.set(key, block);
        }
        if (kind === "text") {
          turn.activeTextBlockKey = key;
        } else {
          turn.activeReasoningBlockKey = key;
        }
        return block;
      });

      const handleModelStreaming = Effect.fnUntraced(function* (
        turn: ActiveZcodeTurn,
        payload: ZcodeRecord,
      ) {
        const kind = zcodeRecordString(payload, "kind");
        if (kind === undefined) return;
        const partId = zcodeRecordNonEmptyString(payload, "partId");
        const delta = zcodeRecordString(payload, "delta") ?? "";
        const time = yield* DateTime.now;

        switch (kind) {
          case "text_start": {
            const key = partId ?? `text:${++turn.blockSeq}`;
            yield* ensureStreamBlock(turn, "text", "model_streaming", key);
            break;
          }
          case "text_delta": {
            if (delta.length === 0) return;
            const block = yield* ensureStreamBlock(turn, "text", "model_streaming", partId);
            if (block.streamSource === "part_delta") return;
            block.streamSource = "model_streaming";
            block.text += delta;
            if (!block.published) {
              yield* publishStreamBlock(turn, block);
            } else {
              turn.dirtyBlocks.add(block);
              yield* scheduleFlush(turn);
            }
            break;
          }
          case "text_end": {
            const key = partId ?? turn.activeTextBlockKey;
            const block = key !== undefined ? turn.blocksByKey.get(key) : undefined;
            if (block !== undefined) {
              block.completed = true;
              turn.dirtyBlocks.delete(block);
              if (block.text.length > 0 || block.published) {
                yield* publishStreamBlock(turn, block);
              }
            }
            if (key === turn.activeTextBlockKey) {
              turn.activeTextBlockKey = undefined;
            }
            break;
          }
          case "reasoning_start": {
            const key = partId ?? `reasoning:${++turn.blockSeq}`;
            yield* ensureStreamBlock(turn, "reasoning", "model_streaming", key);
            break;
          }
          case "reasoning_delta": {
            if (delta.length === 0) return;
            const block = yield* ensureStreamBlock(turn, "reasoning", "model_streaming", partId);
            if (block.streamSource === "part_delta") return;
            block.streamSource = "model_streaming";
            block.text += delta;
            if (!block.published) {
              yield* publishStreamBlock(turn, block);
            } else {
              turn.dirtyBlocks.add(block);
              yield* scheduleFlush(turn);
            }
            break;
          }
          case "reasoning_end": {
            const key = partId ?? turn.activeReasoningBlockKey;
            const block = key !== undefined ? turn.blocksByKey.get(key) : undefined;
            if (block !== undefined) {
              block.completed = true;
              turn.dirtyBlocks.delete(block);
              if (block.text.length > 0 || block.published) {
                yield* publishStreamBlock(turn, block);
              }
            }
            if (key === turn.activeReasoningBlockKey) {
              turn.activeReasoningBlockKey = undefined;
            }
            break;
          }
          case "tool_input_start": {
            const toolCallId = zcodeRecordNonEmptyString(payload, "toolCallId");
            if (toolCallId === undefined) return;
            const toolName = zcodeRecordNonEmptyString(payload, "toolName") ?? "tool";
            const hidden =
              isTodoWriteTool(toolName) ||
              isAskUserQuestionTool(toolName) ||
              isExitPlanModeTool(toolName);
            let toolCall = turn.toolCalls.get(toolCallId);
            if (toolCall === undefined) {
              toolCall = {
                toolCallId,
                toolName,
                input: {},
                partialJson: "",
                outputText: "",
                isError: false,
                status: "running",
                startedAt: time,
                completedAt: null,
                hiddenAsDedicatedItem: hidden,
              };
              turn.toolCalls.set(toolCallId, toolCall);
            } else {
              toolCall.toolName = toolName;
            }
            if (!hidden) {
              yield* publishToolCall(turn, toolCall);
            }
            break;
          }
          case "tool_input_delta": {
            const toolCallId = zcodeRecordNonEmptyString(payload, "toolCallId");
            if (toolCallId === undefined || delta.length === 0) return;
            const toolCall = turn.toolCalls.get(toolCallId);
            if (toolCall === undefined) return;
            toolCall.partialJson += delta;
            const decoded = decodeRecordJsonOption(toolCall.partialJson);
            if (Option.isSome(decoded)) {
              toolCall.input = decoded.value;
            }
            break;
          }
          case "tool_input_end":
          case "tool_call": {
            const toolCallId = zcodeRecordNonEmptyString(payload, "toolCallId");
            if (toolCallId === undefined) return;
            const toolName = zcodeRecordNonEmptyString(payload, "toolName") ?? "tool";
            const hidden =
              isTodoWriteTool(toolName) ||
              isAskUserQuestionTool(toolName) ||
              isExitPlanModeTool(toolName);
            let toolCall = turn.toolCalls.get(toolCallId);
            if (toolCall === undefined) {
              toolCall = {
                toolCallId,
                toolName,
                input: payload["input"] ?? {},
                partialJson: "",
                outputText: "",
                isError: false,
                status: "running",
                startedAt: time,
                completedAt: null,
                hiddenAsDedicatedItem: hidden,
              };
              turn.toolCalls.set(toolCallId, toolCall);
            } else {
              toolCall.toolName = toolName;
              if (payload["input"] !== undefined) {
                toolCall.input = payload["input"];
              } else if (toolCall.partialJson.length > 0) {
                const decoded = decodeRecordJsonOption(toolCall.partialJson);
                if (Option.isSome(decoded)) {
                  toolCall.input = decoded.value;
                }
              }
            }
            if (isTodoWriteTool(toolCall.toolName)) {
              yield* emitTodoPlan(turn, extractTodoSteps(toolCall.input));
            } else if (isExitPlanModeTool(toolCall.toolName)) {
              const markdown = extractProposedPlan(toolCall.input);
              if (markdown !== null) {
                yield* emitProposedPlan(turn, toolCall.toolCallId, markdown);
              }
            } else if (!toolCall.hiddenAsDedicatedItem) {
              yield* publishToolCall(turn, toolCall);
            }
            break;
          }
          case "finish": {
            yield* flushDirtyBlocks(turn);
            break;
          }
        }
      });

      const handlePartUpsert = Effect.fnUntraced(function* (
        turn: ActiveZcodeTurn,
        payload: ZcodeRecord,
        isUpsert: boolean,
      ) {
        const part = zcodeRecordObject(payload, "part");
        if (part === undefined) return;
        const partType = zcodeRecordString(part, "type");
        const partId = zcodeRecordNonEmptyString(part, "partId");
        const time = yield* DateTime.now;

        if (partType === "text" || partType === "reasoning") {
          if (partType === "text" && zcodeRecordBoolean(part, "ignored") === true) {
            return;
          }
          const text = zcodeRecordString(part, "text") ?? "";
          const key = partId ?? `${partType}:${++turn.blockSeq}`;
          let block = turn.blocksByKey.get(key);
          if (block === undefined) {
            block = {
              key,
              nativeItemId: `${partType}:${key}`,
              kind: partType,
              streamSource: "part_upsert",
              text,
              completed: false,
              published: false,
              startedAt: time,
            };
            turn.blocksByKey.set(key, block);
          } else if (isUpsert && text.length > 0) {
            block.text = text;
          }
          if (block.text.length > 0 || block.published) {
            yield* publishStreamBlock(turn, block);
          }
          return;
        }

        if (partType === "tool") {
          const toolCallId = zcodeRecordNonEmptyString(part, "callId") ?? partId;
          if (toolCallId === undefined) return;
          const toolName = zcodeRecordNonEmptyString(part, "tool") ?? "tool";
          const state = zcodeRecordObject(part, "state");
          const rawStatus = zcodeRecordString(state, "status");
          const status: OrchestrationV2TurnItemStatus =
            rawStatus === "completed"
              ? "completed"
              : rawStatus === "error" || rawStatus === "failed"
                ? "failed"
                : rawStatus === "pending"
                  ? "pending"
                  : "running";
          const hidden =
            isTodoWriteTool(toolName) ||
            isAskUserQuestionTool(toolName) ||
            isExitPlanModeTool(toolName);
          let toolCall = turn.toolCalls.get(toolCallId);
          if (toolCall === undefined) {
            toolCall = {
              toolCallId,
              toolName,
              input: state?.["input"] ?? {},
              partialJson: "",
              outputText: "",
              isError: status === "failed",
              status,
              startedAt: time,
              completedAt: status === "completed" || status === "failed" ? time : null,
              hiddenAsDedicatedItem: hidden,
            };
            turn.toolCalls.set(toolCallId, toolCall);
          } else {
            toolCall.toolName = toolName;
            if (state?.["input"] !== undefined) {
              toolCall.input = state["input"];
            }
            toolCall.status = status;
          }
          const title = zcodeRecordNonEmptyString(state, "title");
          if (title !== undefined) {
            toolCall.displayName = title;
          }
          const metadata = zcodeRecordObject(state, "metadata");
          const diffFromMeta = firstNonEmptyString(metadata, ["fileDiff", "diff", "patch"]);
          if (diffFromMeta !== undefined) {
            toolCall.diffStr = diffFromMeta;
          }
          const exitCodeFromMeta = firstInt(metadata, ["exitCode", "exit_code", "returnCode"]);
          if (exitCodeFromMeta !== undefined) {
            toolCall.exitCode = exitCodeFromMeta;
          }
          if (state?.["output"] !== undefined || state?.["error"] !== undefined) {
            const extracted = extractToolResultInfo(
              state?.["error"] ?? state?.["output"],
              status === "failed",
            );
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
          }
          if (status === "completed" || status === "failed") {
            toolCall.completedAt = time;
          }

          if (isTodoWriteTool(toolName)) {
            yield* emitTodoPlan(turn, extractTodoSteps(toolCall.input));
          } else if (isExitPlanModeTool(toolName)) {
            const markdown = extractProposedPlan(toolCall.input);
            if (markdown !== null) {
              yield* emitProposedPlan(turn, toolCall.toolCallId, markdown);
            }
          } else {
            yield* publishToolCall(turn, toolCall);
          }
          return;
        }

        if (partType === "step-finish") {
          const tokens = zcodeRecordObject(part, "tokens");
          if (tokens !== undefined) {
            const cache = zcodeRecordObject(tokens, "cache");
            turn.usage = {
              inputTokens: nonNegativeInt(tokens["input"]) ?? turn.usage.inputTokens,
              outputTokens: nonNegativeInt(tokens["output"]) ?? turn.usage.outputTokens,
              reasoningTokens: nonNegativeInt(tokens["reasoning"]) ?? turn.usage.reasoningTokens,
              cacheReadTokens: nonNegativeInt(cache?.["read"]) ?? turn.usage.cacheReadTokens,
              cacheCreationTokens:
                nonNegativeInt(cache?.["write"]) ?? turn.usage.cacheCreationTokens,
            };
            yield* updateTokenUsage(
              turn,
              turn.usage,
              "partial",
              nonNegativeInt(tokens["total"]),
            );
          }
          return;
        }

        if (partType === "compaction") {
          const summary =
            zcodeRecordNonEmptyString(part, "summary") ?? zcodeRecordNonEmptyString(part, "text");
          const base = allocateBaseItem(turn, "compaction", time);
          yield* emit({
            type: "turn_item.updated",
            driver: ZCODE_PROVIDER,
            turnItem: {
              ...base,
              type: "compaction",
              driver: ZCODE_PROVIDER,
              status: "completed",
              title: "Context compacted",
              completedAt: time,
              ...(summary !== undefined ? { summary } : {}),
            },
          });
        }
      });

      const handlePartDelta = Effect.fnUntraced(function* (
        turn: ActiveZcodeTurn,
        payload: ZcodeRecord,
      ) {
        const partId = zcodeRecordNonEmptyString(payload, "partId");
        const delta = zcodeRecordString(payload, "delta") ?? "";
        if (partId === undefined || delta.length === 0) return;
        const field = zcodeRecordString(payload, "field") ?? "text";

        if (field === "text" || field === "reasoning") {
          const kind = field === "reasoning" ? "reasoning" : "text";
          const block = yield* ensureStreamBlock(turn, kind, "part_delta", partId);
          // Avoid double-appending when model.streaming already feeds this exact partId.
          if (block.streamSource === "model_streaming") return;
          block.streamSource = "part_delta";
          block.text += delta;
          if (!block.published) {
            yield* publishStreamBlock(turn, block);
          } else {
            turn.dirtyBlocks.add(block);
            yield* scheduleFlush(turn);
          }
          return;
        }

        if (field === "output") {
          const toolCall = turn.toolCalls.get(partId);
          if (toolCall === undefined) return;
          toolCall.outputText += delta;
          const base = allocateBaseItem(turn, `tool:${toolCall.toolCallId}`, toolCall.startedAt);
          yield* emit({
            type: "command_output.delta",
            driver: ZCODE_PROVIDER,
            threadId: turn.input.threadId,
            itemId: base.id,
            chunk: delta,
          });
          yield* publishToolCall(turn, toolCall);
        }
      });

      const handleToolUpdated = Effect.fnUntraced(function* (
        turn: ActiveZcodeTurn,
        payload: ZcodeRecord,
      ) {
        const kind = zcodeRecordString(payload, "kind");
        const toolCallId = zcodeRecordNonEmptyString(payload, "toolCallId");
        if (kind === undefined || toolCallId === undefined) return;
        const time = yield* DateTime.now;
        const toolName = zcodeRecordNonEmptyString(payload, "toolName");

        let toolCall = turn.toolCalls.get(toolCallId);
        if (toolCall === undefined) {
          const effectiveName = toolName ?? "tool";
          const hidden =
            isTodoWriteTool(effectiveName) ||
            isAskUserQuestionTool(effectiveName) ||
            isExitPlanModeTool(effectiveName);
          toolCall = {
            toolCallId,
            toolName: effectiveName,
            input: payload["input"] ?? {},
            partialJson: "",
            outputText: "",
            isError: false,
            status: "running",
            startedAt: time,
            completedAt: null,
            hiddenAsDedicatedItem: hidden,
          };
          turn.toolCalls.set(toolCallId, toolCall);
        } else if (toolName !== undefined) {
          toolCall.toolName = toolName;
        }

        switch (kind) {
          case "scheduled":
          case "started": {
            if (payload["input"] !== undefined && zcodeRecordBoolean(payload, "inputOmitted") !== true) {
              toolCall.input = payload["input"];
            }
            toolCall.status = "running";
            if (isTodoWriteTool(toolCall.toolName)) {
              yield* emitTodoPlan(turn, extractTodoSteps(toolCall.input));
            } else if (isExitPlanModeTool(toolCall.toolName)) {
              const markdown = extractProposedPlan(toolCall.input);
              if (markdown !== null) {
                yield* emitProposedPlan(turn, toolCall.toolCallId, markdown);
              }
            } else {
              yield* publishToolCall(turn, toolCall);
            }
            break;
          }
          case "progress": {
            const delta = zcodeRecordString(payload, "delta");
            const preview =
              zcodeRecordString(payload, "outputPreview") ??
              zcodeRecordString(payload, "stdoutTail") ??
              zcodeRecordString(payload, "stderrTail");
            let chunk = "";
            if (delta !== undefined && delta.length > 0) {
              toolCall.outputText += delta;
              chunk = delta;
            } else if (preview !== undefined && preview.length > 0) {
              if (preview.startsWith(toolCall.outputText)) {
                chunk = preview.slice(toolCall.outputText.length);
              } else {
                chunk = preview;
              }
              toolCall.outputText = preview;
            }
            if (chunk.length > 0) {
              const base = allocateBaseItem(
                turn,
                `tool:${toolCall.toolCallId}`,
                toolCall.startedAt,
              );
              yield* emit({
                type: "command_output.delta",
                driver: ZCODE_PROVIDER,
                threadId: turn.input.threadId,
                itemId: base.id,
                chunk,
              });
            }
            yield* publishToolCall(turn, toolCall);
            break;
          }
          case "result": {
            const extracted = extractToolResultInfo(zcodeRecordField(payload, "result"), false);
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
            yield* publishToolCall(turn, toolCall);
            break;
          }
          case "error": {
            const errorObj = zcodeRecordObject(payload, "error");
            const errorText =
              zcodeRecordNonEmptyString(errorObj, "message") ??
              extractTextFromContent(payload["error"]) ??
              "Tool execution failed.";
            toolCall.output = errorText;
            toolCall.outputText = errorText;
            toolCall.isError = true;
            toolCall.status = "failed";
            toolCall.completedAt = time;
            yield* publishToolCall(turn, toolCall);
            break;
          }
        }
      });

      const handleSessionEvent = Effect.fnUntraced(function* (event: ZcodeSessionEventEnvelope) {
        if (options.nativeEventLogger && event.type !== "model.streaming" && event.type !== "part.delta") {
          yield* options.nativeEventLogger.write(
            { provider: "zcode", event },
            input.threadId,
          );
        }

        if (activeZcodeSessionId !== undefined && event.sessionId !== activeZcodeSessionId) {
          return;
        }

        // External resolution of pending permission/userInput requests (e.g. server timeout/abort).
        if (event.type === "permission.resolved" || event.type === "userInput.resolved") {
          const nativeReqId = zcodeRecordNonEmptyString(event.payload, "requestId");
          if (nativeReqId !== undefined) {
            for (const entry of pendingRequests.values()) {
              if (entry.nativeRequestId === nativeReqId) {
                yield* resolvePendingRequest(entry, "cancelled");
                break;
              }
            }
          }
          return;
        }

        const turn = activeTurn;
        if (turn === undefined) return;

        if (event.turnId !== undefined && turn.providerTurn.nativeTurnRef?.strength !== "strong") {
          turn.providerTurn = {
            ...turn.providerTurn,
            nativeTurnRef: nativeRef(event.turnId, "strong"),
          };
          yield* emit({
            type: "provider_turn.updated",
            driver: ZCODE_PROVIDER,
            threadId: turn.input.threadId,
            providerTurn: turn.providerTurn,
          });
        }

        switch (event.type) {
          case "turn.started": {
            break;
          }
          case "model.streaming": {
            yield* handleModelStreaming(turn, event.payload);
            break;
          }
          case "part.started": {
            yield* handlePartUpsert(turn, event.payload, false);
            break;
          }
          case "part.upserted": {
            yield* handlePartUpsert(turn, event.payload, true);
            break;
          }
          case "part.delta": {
            yield* handlePartDelta(turn, event.payload);
            break;
          }
          case "tool.updated": {
            yield* handleToolUpdated(turn, event.payload);
            break;
          }
          case "turn.completed": {
            const resultType = zcodeRecordString(event.payload, "resultType") ?? "success";
            const responseText = zcodeRecordString(event.payload, "response");
            const usageObj = zcodeRecordObject(event.payload, "usage");
            const tokenCount = nonNegativeInt(event.payload["tokenCount"]);

            if (usageObj !== undefined) {
              turn.usage = {
                inputTokens: nonNegativeInt(usageObj["inputTokens"]) ?? turn.usage.inputTokens,
                outputTokens: nonNegativeInt(usageObj["outputTokens"]) ?? turn.usage.outputTokens,
                reasoningTokens:
                  nonNegativeInt(usageObj["reasoningTokens"]) ?? turn.usage.reasoningTokens,
                cacheReadTokens:
                  nonNegativeInt(usageObj["cacheReadTokens"]) ?? turn.usage.cacheReadTokens,
                cacheCreationTokens:
                  nonNegativeInt(usageObj["cacheCreationTokens"]) ?? turn.usage.cacheCreationTokens,
              };
              yield* updateTokenUsage(
                turn,
                turn.usage,
                "complete",
                nonNegativeInt(usageObj["totalTokens"]) ?? tokenCount,
              );
            } else if (tokenCount !== undefined && tokenCount > 0) {
              yield* updateTokenUsage(turn, turn.usage, "complete", tokenCount);
            }

            yield* flushDirtyBlocks(turn);

            if (
              resultType === "success" &&
              responseText !== undefined &&
              responseText.trim().length > 0 &&
              !turn.emittedAssistantText
            ) {
              const time = yield* DateTime.now;
              const block: ZcodeStreamBlockState = {
                key: `result:${turn.nativeId}`,
                nativeItemId: `result:${turn.nativeId}:text`,
                kind: "text",
                streamSource: "part_upsert",
                text: responseText,
                completed: true,
                published: false,
                startedAt: time,
              };
              turn.blocksByKey.set(block.key, block);
              yield* publishStreamBlock(turn, block);
            }

            if (resultType === "cancelled" || turn.interruptRequested) {
              yield* finishTurn(turn, "interrupted");
              return;
            }
            if (resultType.startsWith("error")) {
              const detail =
                responseText?.trim() || `ZCode turn failed (${resultType}).`;
              yield* finishTurn(turn, "failed", detail, "reusable");
              return;
            }
            yield* finishTurn(turn, "completed");
            break;
          }
          case "turn.failed": {
            const errObj = zcodeRecordObject(event.payload, "error");
            const detail =
              zcodeRecordNonEmptyString(errObj, "message") ??
              zcodeRecordNonEmptyString(errObj, "underlyingErrorMessage") ??
              "ZCode turn failed.";
            if (turn.interruptRequested) {
              yield* finishTurn(turn, "interrupted");
              return;
            }
            yield* finishTurn(turn, "failed", detail, "reusable");
            break;
          }
        }
      });

      const handleNotification = Effect.fnUntraced(function* (
        notification: ZcodeProtocolNotification,
      ) {
        if (notification.method === "session/event") {
          const parsed = parseZcodeSessionEvent(notification.params);
          if (parsed !== undefined) {
            yield* handleSessionEvent(parsed);
          }
          return;
        }

        if (notification.method === "v4/telemetry/event") {
          const usageDelta = parseZcodeUsageDelta(notification.params);
          if (usageDelta !== undefined && activeTurn !== undefined) {
            if (
              usageDelta.sessionId === undefined ||
              activeZcodeSessionId === undefined ||
              usageDelta.sessionId === activeZcodeSessionId
            ) {
              activeTurn.usage = {
                inputTokens: activeTurn.usage.inputTokens + usageDelta.inputTokens,
                outputTokens: activeTurn.usage.outputTokens + usageDelta.outputTokens,
                reasoningTokens: activeTurn.usage.reasoningTokens + usageDelta.reasoningTokens,
                cacheReadTokens: activeTurn.usage.cacheReadTokens + usageDelta.cacheReadTokens,
                cacheCreationTokens:
                  activeTurn.usage.cacheCreationTokens + usageDelta.cacheWriteTokens,
              };
              yield* updateTokenUsage(
                activeTurn,
                activeTurn.usage,
                "partial",
                usageDelta.totalTokens > 0 ? usageDelta.totalTokens : undefined,
              );
            }
          }
          return;
        }

        if (notification.method === "v4/conversation/contextCompositionChanged") {
          const paramsObj = asRecord(notification.params);
          const sessionId = zcodeRecordNonEmptyString(paramsObj, "sessionId");
          if (
            sessionId !== undefined &&
            activeZcodeSessionId !== undefined &&
            sessionId !== activeZcodeSessionId
          ) {
            return;
          }
          const contextUsed = nonNegativeInt(paramsObj?.["contextUsed"]);
          const contextWindow = nonNegativeInt(paramsObj?.["contextWindow"]);
          if (contextWindow !== undefined && contextWindow > 0) {
            appliedContextWindow = contextWindow;
          }
          if (activeTurn !== undefined && (contextUsed !== undefined || contextWindow !== undefined)) {
            yield* updateTokenUsage(
              activeTurn,
              activeTurn.usage,
              "partial",
              contextUsed,
              contextWindow,
            );
          }
        }
      });

      // Start global notification pump (catches v4/telemetry/event without sessionId, etc.).
      globalPumpFiber = yield* Stream.fromQueue(appServerClient.notifications).pipe(
        Stream.runForEach((notification) =>
          Effect.gen(function* () {
            if (closed) return;
            yield* handleNotification(notification);
          }).pipe(eventPermit.withPermits(1)),
        ),
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            if (closed) return;
            yield* failTransport(cause);
          }).pipe(eventPermit.withPermits(1)),
        ),
        Effect.forkIn(scope),
      );

      // ── Session Management Helpers ─────────────────────────────────────────

      const closeActiveZcodeSession = Effect.fnUntraced(function* (awaitClosed = false) {
        sessionEpoch += 1;
        const previousFiber = sessionPumpFiber;
        sessionPumpFiber = undefined;
        const previousSessionId = activeZcodeSessionId;
        activeZcodeSessionId = undefined;

        if (previousSessionId !== undefined) {
          yield* appServerClient.unregisterSessionQueue(previousSessionId).pipe(Effect.ignore);
          const closeEffect = appServerClient
            .closeSession(previousSessionId, undefined, DEFAULT_SESSION_CLOSE_TIMEOUT_MS)
            .pipe(Effect.ignore);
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

      const attachToZcodeSession = Effect.fnUntraced(function* (snapshot: ZcodeSessionSnapshot) {
        const sessionId = snapshot.session.sessionId;
        applySnapshotMetadata(snapshot);

        // Register queue BEFORE session/subscribe so zero initial events are dropped.
        const sessionQueue = yield* appServerClient.registerSessionQueue(sessionId);
        const epoch = ++sessionEpoch;
        activeZcodeSessionId = sessionId;

        sessionPumpFiber = yield* Stream.fromQueue(sessionQueue).pipe(
          Stream.runForEach((notification) =>
            Effect.gen(function* () {
              if (closed || epoch !== sessionEpoch) return;
              yield* handleNotification(notification);
            }).pipe(eventPermit.withPermits(1)),
          ),
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              if (closed || epoch !== sessionEpoch) return;
              yield* failTransport(cause);
            }).pipe(eventPermit.withPermits(1)),
          ),
          Effect.forkIn(scope),
        );

        yield* appServerClient
          .subscribeSession(
            {
              sessionId,
              deliveryKind: "desktop-continuous",
            },
            options.requestTimeoutMs,
          )
          .pipe(
            Effect.mapError((cause) =>
              protocolError(`Failed to subscribe to ZCode session: ${cause.message}`, cause),
            ),
          );
      });

      const syncRuntimeSelection = Effect.fnUntraced(function* (
        sessionId: string,
        modelSelection: ModelSelection,
        runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
      ) {
        const { zcodeModel, reasoningLevel } = resolveTargetModelSelection(modelSelection);

        if (zcodeModel.modelId !== appliedModelId || zcodeModel.providerId !== appliedProviderId) {
          const updatedSnapshot = yield* appServerClient
            .setSessionModel(
              {
                sessionId,
                model: zcodeModel,
                persistAsWorkspaceLastUsed: false,
              },
              options.requestTimeoutMs,
            )
            .pipe(
              Effect.mapError((cause) =>
                protocolError(`Failed to set ZCode model: ${cause.message}`, cause),
              ),
            );
          applySnapshotMetadata(updatedSnapshot);
          appliedModelId = zcodeModel.modelId;
          appliedProviderId = zcodeModel.providerId;
          if (reasoningLevel !== undefined) {
            appliedThoughtLevel = reasoningLevel;
          }
          sessionEntity = {
            ...sessionEntity,
            model: zcodeModel.modelId,
            updatedAt: yield* DateTime.now,
          };
        } else if (reasoningLevel !== undefined && reasoningLevel !== appliedThoughtLevel) {
          const updatedSnapshot = yield* appServerClient
            .setSessionThoughtLevel(
              {
                sessionId,
                thoughtLevel: reasoningLevel,
                persistAsWorkspaceLastUsed: false,
              },
              options.requestTimeoutMs,
            )
            .pipe(
              Effect.mapError((cause) =>
                protocolError(`Failed to set ZCode thought level: ${cause.message}`, cause),
              ),
            );
          applySnapshotMetadata(updatedSnapshot);
          appliedThoughtLevel = reasoningLevel;
        }

        if (runtimePolicy !== undefined) {
          const desiredPermissionMode = runtimeModeToZcodePermissionMode(runtimePolicy.runtimeMode);
          const desiredPlanEnabled = runtimePolicy.interactionMode === "plan";
          let permissionModeJustSet = false;

          if (desiredPermissionMode !== appliedPermissionMode) {
            yield* appServerClient
              .setSessionMode(
                {
                  sessionId,
                  mode: desiredPermissionMode,
                },
                options.requestTimeoutMs,
              )
              .pipe(
                Effect.mapError((cause) =>
                  protocolError(`Failed to set ZCode permission mode: ${cause.message}`, cause),
                ),
              );
            appliedPermissionMode = desiredPermissionMode;
            permissionModeJustSet = true;
          }

          if (desiredPlanEnabled !== appliedPlanEnabled) {
            if (desiredPlanEnabled) {
              yield* appServerClient
                .setSessionMode(
                  {
                    sessionId,
                    mode: "plan",
                  },
                  options.requestTimeoutMs,
                )
                .pipe(
                  Effect.mapError((cause) =>
                    protocolError(`Failed to enable ZCode plan mode: ${cause.message}`, cause),
                  ),
                );
              appliedPlanEnabled = true;
            } else {
              if (!permissionModeJustSet) {
                yield* appServerClient
                  .setSessionMode(
                    {
                      sessionId,
                      mode: desiredPermissionMode,
                    },
                    options.requestTimeoutMs,
                  )
                  .pipe(
                    Effect.mapError((cause) =>
                      protocolError(`Failed to exit ZCode plan mode: ${cause.message}`, cause),
                    ),
                  );
              }
              appliedPlanEnabled = false;
            }
          }
        }

        return {
          targetModel: zcodeModel.modelId,
          targetEffort: reasoningLevel,
          zcodeModel,
        };
      });

      const openZcodeSession = Effect.fnUntraced(function* (openOpts: {
        readonly modelSelection: ModelSelection;
        readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
        readonly resumeSessionId?: string | undefined;
      }) {
        if (closed || broken) {
          return yield* protocolError("ZCode app-server session is unavailable; reopen the session");
        }
        yield* closeActiveZcodeSession(true);

        const workspace = makeZcodeWorkspaceRef(cwd);
        const additionalDirectories = Array.from(
          new Set(
            [
              ...(openOpts.runtimePolicy.workspace?.extraRoots ?? []),
              providerHost.paths.attachmentsDir,
            ].filter((dir) => dir.trim().length > 0 && dir !== cwd),
          ),
        );
        const initialPermissionMode = runtimeModeToZcodePermissionMode(
          openOpts.runtimePolicy.runtimeMode,
        );

        const snapshot =
          openOpts.resumeSessionId !== undefined
            ? yield* appServerClient
                .resumeSession(
                  {
                    sessionId: openOpts.resumeSessionId,
                    workspace,
                    ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
                  },
                  options.requestTimeoutMs,
                )
                .pipe(
                  Effect.mapError((cause) =>
                    protocolError(`Failed to resume ZCode session: ${cause.message}`, cause),
                  ),
                )
            : yield* appServerClient
                .createSession(
                  {
                    workspace,
                    mode: initialPermissionMode,
                    titleGenerationEnabled: false,
                    ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
                  },
                  options.requestTimeoutMs,
                )
                .pipe(
                  Effect.mapError((cause) =>
                    protocolError(`Failed to create ZCode session: ${cause.message}`, cause),
                  ),
                );

        appliedPermissionMode = initialPermissionMode;
        appliedPlanEnabled = false;

        yield* attachToZcodeSession(snapshot);
        yield* syncRuntimeSelection(
          snapshot.session.sessionId,
          openOpts.modelSelection,
          openOpts.runtimePolicy,
        );

        return snapshot;
      });

      // Clean scope finalizer: zero lingering processes or hanging requests.
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          closed = true;
          sessionEpoch += 1;
          yield* eventPermit.withPermits(1)(
            Effect.gen(function* () {
              if (activeTurn !== undefined) {
                yield* finishTurn(activeTurn, "cancelled", "ZCode session closed", "broken");
              }
              for (const entry of pendingRequests.values()) {
                yield* resolvePendingRequest(entry, "cancelled");
              }
            }),
          );
          if (activeZcodeSessionId !== undefined) {
            const sid = activeZcodeSessionId;
            activeZcodeSessionId = undefined;
            yield* appServerClient.unregisterSessionQueue(sid).pipe(Effect.ignore);
            yield* appServerClient
              .closeSession(sid, undefined, DEFAULT_SESSION_CLOSE_TIMEOUT_MS)
              .pipe(Effect.ignore);
          }
          if (sessionPumpFiber !== undefined) {
            const fiber = sessionPumpFiber;
            sessionPumpFiber = undefined;
            yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
          }
          if (globalPumpFiber !== undefined) {
            const fiber = globalPumpFiber;
            globalPumpFiber = undefined;
            yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
          }
          yield* appServerClient.shutdown(DEFAULT_SESSION_CLOSE_TIMEOUT_MS);
          yield* Queue.shutdown(events);
        }),
      );

      const formatUserTurnPayload = Effect.fnUntraced(function* (args: {
        readonly message: ProviderAdapter.ProviderAdapterV2TurnMessage;
        readonly prefixBlocks?: ReadonlyArray<string>;
      }): Effect.fn.Return<
        { readonly content: string; readonly attachments: ReadonlyArray<ZcodeRecord> },
        ProviderAdapter.ProviderAdapterProtocolError
      > {
        const messageText = yield* providerMessageTextWithAttachmentPaths({
          text: args.message.text,
          attachments: args.message.attachments,
          resolveAttachmentPath: providerHost.resolveAttachmentPath,
          resolveExtractedTextPath: providerHost.resolveExtractedTextPath,
        });
        const prefix = (args.prefixBlocks ?? []).filter((part) => part.trim().length > 0);
        const content = [...prefix, ...(messageText.length > 0 ? [messageText] : [])].join("\n\n");

        const attachments: ZcodeRecord[] = [];
        for (const attachment of args.message.attachments) {
          if (!isProviderNativeImageAttachment(attachment)) continue;
          const attachmentPath = providerHost.resolveAttachmentPath(attachment);
          if (attachmentPath === null) {
            return yield* protocolError(
              `ZCode image attachment '${attachment.name}' could not be resolved`,
              undefined,
              "attachment_unreadable",
            );
          }
          const bytes = yield* fileSystem.readFile(attachmentPath).pipe(
            Effect.mapError((cause) =>
              protocolError(
                `Cannot read ZCode image attachment '${attachment.name}'`,
                cause,
                "attachment_unreadable",
              ),
            ),
          );
          attachments.push({
            type: "image",
            name: attachment.name,
            path: attachmentPath,
            mimeType: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
            data: Buffer.from(bytes).toString("base64"),
          });
        }

        if (content.length === 0 && attachments.length === 0) {
          return yield* protocolError("ZCode turn requires text or an image");
        }
        return { content, attachments };
      });

      const registerThread = Effect.fnUntraced(function* (
        args: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
      ) {
        if (activeTurn !== undefined) {
          return yield* protocolError("Cannot change ZCode thread while a turn is active");
        }
        const existing = args.existingProviderThread;
        if (
          existing !== undefined &&
          (existing.driver !== ZCODE_PROVIDER || existing.providerInstanceId !== options.instanceId)
        ) {
          return yield* protocolError("ZCode thread belongs to another provider instance");
        }

        const requestedNativeId =
          args.forceNewNativeThread === true
            ? undefined
            : (existing?.nativeThreadRef?.nativeId ?? input.initialNativeThreadId);

        if (
          thread !== undefined &&
          activeZcodeSessionId !== undefined &&
          thread.appThreadId === args.threadId &&
          (requestedNativeId === undefined || requestedNativeId === activeZcodeSessionId)
        ) {
          return thread;
        }

        const snapshot = yield* openZcodeSession({
          modelSelection: args.modelSelection,
          runtimePolicy: args.runtimePolicy,
          resumeSessionId: requestedNativeId,
        });
        const nativeSessionId = snapshot.session.sessionId;

        const createdAt = yield* DateTime.now;
        thread =
          existing !== undefined
            ? {
                ...existing,
                providerSessionId: input.providerSessionId,
                nativeThreadRef: nativeRef(nativeSessionId),
                status: "idle",
                updatedAt: createdAt,
              }
            : {
                id: idAllocator.derive.providerThread({
                  driver: ZCODE_PROVIDER,
                  providerInstanceId: options.instanceId,
                  nativeThreadId: nativeSessionId,
                }),
                driver: ZCODE_PROVIDER,
                providerInstanceId: options.instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: args.threadId,
                ownerNodeId: null,
                nativeThreadRef: nativeRef(nativeSessionId),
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
          driver: ZCODE_PROVIDER,
          providerThread: thread,
        });
        return thread;
      });

      const validateAttachedThread = (candidate: OrchestrationV2ProviderThread): boolean =>
        thread !== undefined &&
        activeZcodeSessionId !== undefined &&
        candidate.driver === ZCODE_PROVIDER &&
        candidate.providerInstanceId === options.instanceId &&
        candidate.appThreadId === thread.appThreadId &&
        candidate.nativeThreadRef?.nativeId === activeZcodeSessionId;

      const startTurnInternal = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
        compact = false,
      ) {
        if (!validateAttachedThread(turnInput.providerThread) || broken || closed) {
          return yield* protocolError("ZCode thread is not attached to this session");
        }
        if (activeTurn !== undefined) {
          return yield* protocolError(
            "ZCode already has an active turn; wait for it to finish before sending another message",
            undefined,
            "previous_turn_active",
          );
        }
        const sessionId = activeZcodeSessionId!;

        const { targetModel, targetEffort, zcodeModel } = yield* syncRuntimeSelection(
          sessionId,
          turnInput.modelSelection,
          turnInput.runtimePolicy,
        );

        let payload: { readonly content: string; readonly attachments: ReadonlyArray<ZcodeRecord> } =
          { content: "", attachments: [] };
        let compactInstructions: string | undefined;

        if (compact) {
          const customText = turnInput.message.text.trim();
          const stripped = customText.replace(/^\/compact\b/i, "").trim();
          compactInstructions = stripped.length > 0 ? stripped : undefined;
        } else {
          const prefixBlocks: string[] = [];
          if (!runtimeInstructionsSent) {
            prefixBlocks.push(
              buildRuntimeInstructions({
                agentFeedback: mcpSession !== undefined ? (turnInput.agentFeedback ?? "off") : "off",
                harness: "ZCode",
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
          payload = yield* formatUserTurnPayload({
            message: turnInput.message,
            prefixBlocks,
          });
        }

        const startedAt = yield* DateTime.now;
        const nativeId = `turn-${++turnCounter}`;
        const providerTurn: OrchestrationV2ProviderTurn = {
          id: idAllocator.derive.providerTurn({
            driver: ZCODE_PROVIDER,
            nativeTurnId: `${options.instanceId}:${sessionId}:${nativeId}`,
          }),
          providerThreadId: turnInput.providerThread.id,
          nodeId: turnInput.rootNodeId,
          runAttemptId: turnInput.attemptId,
          nativeTurnRef: nativeRef(nativeId, "weak"),
          ordinal: turnInput.providerTurnOrdinal,
          status: "running",
          model: targetModel,
          startedAt,
          completedAt: null,
        };

        const turn: ActiveZcodeTurn = {
          input: turnInput,
          providerTurn,
          nativeId,
          ordinals: new Map(),
          startedAtMap: new Map(),
          nextOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
          blockSeq: 0,
          blocksByKey: new Map(),
          dirtyBlocks: new Set(),
          toolCalls: new Map(),
          done: yield* Deferred.make<void>(),
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
          },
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
            } else {
              const base = allocateBaseItem(turn, "compaction", startedAt);
              yield* emit({
                type: "turn_item.updated",
                driver: ZCODE_PROVIDER,
                turnItem: {
                  ...base,
                  type: "compaction",
                  driver: ZCODE_PROVIDER,
                  status: "running",
                  title: "Compacting context...",
                  completedAt: null,
                },
              });
            }
            yield* emit({
              type: "provider_turn.updated",
              driver: ZCODE_PROVIDER,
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
          const compactResult = yield* appServerClient
            .compactSession(
              {
                sessionId,
                ...(compactInstructions !== undefined ? { instructions: compactInstructions } : {}),
              },
              options.requestTimeoutMs,
            )
            .pipe(
              Effect.mapError((cause) =>
                protocolError(`Failed to compact ZCode session: ${cause.message}`, cause),
              ),
              Effect.onError((cause) => {
                const squashed = Cause.squash(cause);
                const detail =
                  squashed instanceof Error && squashed.message
                    ? squashed.message
                    : "ZCode could not compact the session.";
                return eventPermit.withPermits(1)(finishTurn(turn, "failed", detail, "reusable"));
              }),
            );

          applySnapshotMetadata(compactResult.snapshot);
          // If the server completed compaction synchronously (no async compact state), settle now.
          if (compactResult.compact === undefined) {
            yield* eventPermit.withPermits(1)(
              Effect.gen(function* () {
                if (activeTurn !== turn || turn.settled) return;
                const time = yield* DateTime.now;
                const base = allocateBaseItem(turn, "compaction", time);
                const summary = compactResult.response.trim();
                yield* emit({
                  type: "turn_item.updated",
                  driver: ZCODE_PROVIDER,
                  turnItem: {
                    ...base,
                    type: "compaction",
                    driver: ZCODE_PROVIDER,
                    status: "completed",
                    title: "Context compacted",
                    completedAt: time,
                    ...(summary.length > 0 ? { summary } : {}),
                  },
                });
                yield* finishTurn(turn, "completed");
              }),
            );
          }
          return;
        }

        yield* appServerClient
          .sendSessionMessage(
            {
              sessionId,
              content: payload.content,
              modelSelection: zcodeModel,
              ...(payload.attachments.length > 0 ? { attachments: payload.attachments } : {}),
            },
            options.requestTimeoutMs,
          )
          .pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                runtimeInstructionsSent = true;
              }),
            ),
            Effect.mapError((cause) =>
              protocolError(`Failed to send message to ZCode: ${cause.message}`, cause),
            ),
            Effect.onError((cause) => {
              const squashed = Cause.squash(cause);
              const detail =
                squashed instanceof Error && squashed.message
                  ? squashed.message
                  : "ZCode could not start the turn.";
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
        driver: ZCODE_PROVIDER,
        providerSessionId: input.providerSessionId,
        providerSession: sessionEntity,
        events: Stream.fromQueue(events),
        backgroundTasksEndWithProcess: true,
        getModelContextWindow,

        ensureThread: (args) =>
          registerThread(args).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: ZCODE_PROVIDER,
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
                  driver: ZCODE_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: args.providerThread.id,
                  cause,
                }),
            ),
          ),

        forkThread: Effect.fn("ZcodeAdapterV2.forkThread")(
          function* (forkInput) {
            if (activeTurn !== undefined) {
              return yield* protocolError("Cannot fork ZCode thread while a turn is active");
            }
            const source = forkInput.sourceProviderThread;
            const sourceNativeId = source.nativeThreadRef?.nativeId;
            if (sourceNativeId === undefined || sourceNativeId === null) {
              return yield* protocolError("ZCode fork source has no native session ID");
            }

            const forkResult = yield* appServerClient
              .forkSession(
                {
                  sessionId: sourceNativeId,
                  target: { kind: "latestCheckpoint" },
                },
                options.requestTimeoutMs,
              )
              .pipe(
                Effect.mapError((cause) =>
                  protocolError(`Failed to fork ZCode session: ${cause.message}`, cause),
                ),
              );

            const forkedSessionId =
              forkResult.forkedSessionId ?? forkResult.snapshot.session.sessionId;
            yield* closeActiveZcodeSession(true);
            yield* attachToZcodeSession(forkResult.snapshot);
            yield* syncRuntimeSelection(
              forkedSessionId,
              forkInput.modelSelection ?? input.modelSelection,
              forkInput.runtimePolicy ?? input.runtimePolicy,
            );

            const forkedAt = yield* DateTime.now;
            const forkedThread: OrchestrationV2ProviderThread = {
              id: idAllocator.derive.providerThread({
                driver: ZCODE_PROVIDER,
                providerInstanceId: options.instanceId,
                nativeThreadId: forkedSessionId,
              }),
              driver: ZCODE_PROVIDER,
              providerInstanceId: options.instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: forkInput.targetThreadId,
              ownerNodeId: forkInput.ownerNodeId ?? null,
              nativeThreadRef: nativeRef(forkedSessionId),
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
              driver: ZCODE_PROVIDER,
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
                    driver: ZCODE_PROVIDER,
                    providerThreadId: forkInput.sourceProviderThread.id,
                    cause,
                  }),
              ),
            ),
        ),

        unloadThread: Effect.fn("ZcodeAdapterV2.unloadThread")(
          function* (unloadInput) {
            if (thread === undefined || unloadInput.providerThread.id !== thread.id) {
              return;
            }
            yield* closeActiveZcodeSession(unloadInput.awaitClosed === true);
            thread = undefined;
            runtimeInstructionsSent = false;
          },
          (effect) => effect.pipe(commands.withPermits(1)),
        ),

        applyModelSelection: Effect.fn("ZcodeAdapterV2.applyModelSelection")(
          function* (args) {
            if (!validateAttachedThread(args.providerThread) || broken || closed) {
              return;
            }
            yield* syncRuntimeSelection(activeZcodeSessionId!, args.modelSelection);
          },
          (effect) => effect.pipe(commands.withPermits(1)),
        ),

        startTurn: (args) =>
          startTurnInternal(args, false).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: ZCODE_PROVIDER,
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
                  driver: ZCODE_PROVIDER,
                  threadId: args.threadId,
                  providerThreadId: args.providerThread.id,
                  runId: args.runId,
                  cause,
                }),
            ),
          ),

        steerTurn: (args) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
              driver: ZCODE_PROVIDER,
              providerThreadId: args.providerThread.id,
            }),
          ),

        interruptTurn: Effect.fn("ZcodeAdapterV2.interruptTurn")(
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
              return yield* protocolError("This ZCode turn is no longer active");
            }
            turn.interruptRequested = true;
            yield* appServerClient
              .stopSession(activeZcodeSessionId!, options.requestTimeoutMs)
              .pipe(
                Effect.mapError((cause) =>
                  protocolError(`Failed to interrupt ZCode turn: ${cause.message}`, cause),
                ),
              );
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterInterruptError({
                    driver: ZCODE_PROVIDER,
                    providerThreadId: args.providerThread.id,
                    providerTurnId: args.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),

        respondToRuntimeRequest: Effect.fn("ZcodeAdapterV2.respondToRuntimeRequest")(
          function* (responseInput) {
            const entry = pendingRequests.get(responseInput.requestId);
            if (entry === undefined) {
              return yield* protocolError(
                `ZCode runtime request ${responseInput.requestId} is no longer pending`,
              );
            }
            if (closed || broken) {
              return yield* protocolError(
                `ZCode session is closed and cannot answer request ${responseInput.requestId}`,
              );
            }

            if (entry.kind === "permission") {
              const payload = buildPermissionDecisionResponse({
                decision: responseInput.decision,
                feedback: responseInput.feedback,
                optionByDecision: entry.optionByDecision,
              });
              yield* Deferred.succeed(entry.deferred, payload);
            } else if (entry.isPlanApproval) {
              const decision = responseInput.decision ?? "decline";
              const feedback = responseInput.feedback?.trim();
              const payload: ZcodeUserInputResponse =
                decision === "accept" ||
                decision === "acceptForSession" ||
                decision === "acceptAlways"
                  ? {
                      action: "accept",
                      ...(feedback ? { content: { feedback } } : {}),
                    }
                  : decision === "cancel"
                    ? {
                        action: "cancel",
                        ...(feedback ? { reason: feedback } : {}),
                      }
                    : {
                        action: "decline",
                        ...(feedback ? { reason: feedback } : {}),
                      };
              yield* Deferred.succeed(entry.deferred, payload);
            } else {
              const feedback = responseInput.feedback?.trim();
              let payload: ZcodeUserInputResponse;
              if (responseInput.answers !== undefined) {
                const formatted = formatUserInputAnswers(responseInput.answers);
                const values = Object.values(formatted);
                payload = {
                  action: "accept",
                  content: {
                    answers: formatted,
                    ...(values.length === 1 && values[0] !== undefined
                      ? { answer: values[0] }
                      : {}),
                  },
                };
              } else if (responseInput.decision === "decline") {
                payload = {
                  action: "decline",
                  ...(feedback ? { reason: feedback } : {}),
                };
              } else {
                payload = {
                  action: "cancel",
                  ...(feedback ? { reason: feedback } : {}),
                };
              }
              yield* Deferred.succeed(entry.deferred, payload);
            }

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
                    driver: ZCODE_PROVIDER,
                    requestId: responseInput.requestId,
                    cause,
                  }),
              ),
            ),
        ),

        readThreadSnapshot: Effect.fn("ZcodeAdapterV2.readThreadSnapshot")(
          function* (snapshotInput) {
            if (!validateAttachedThread(snapshotInput.providerThread)) {
              return yield* protocolError("ZCode thread is not attached to this session");
            }
            return buildThreadSnapshot(thread!);
          },
          (effect, snapshotInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                    driver: ZCODE_PROVIDER,
                    providerThreadId: snapshotInput.providerThread.id,
                    cause,
                  }),
              ),
            ),
        ),

        rollbackThread: (rollbackInput) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterRollbackThreadError({
              driver: ZCODE_PROVIDER,
              providerThreadId: rollbackInput.providerThread.id,
              checkpointId: rollbackInput.target.checkpointId,
              cause: protocolError("ZCode does not support conversation rollback"),
            }),
          ),
      };

      return runtime;
    }),
  });
});

export type ZcodeAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost;

export const ZcodeAdapterV2Driver: ProviderAdapterDriver<ZcodeSettings, ZcodeAdapterV2DriverEnv> = {
  driverKind: ZCODE_PROVIDER,
  configSchema: ZcodeSettings,
  defaultConfig: (): ZcodeSettings => DEFAULT_ZCODE_SETTINGS,
  create: Effect.fn("ZcodeAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<ZcodeSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      return yield* makeZcodeAdapterV2({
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
              driver: ZCODE_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create ZCode adapter.",
              cause,
            }),
        ),
      ),
  ),
};
