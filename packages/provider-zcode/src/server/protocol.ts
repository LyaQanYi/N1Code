// @effect-diagnostics-next-line nodeBuiltinImport:off -- ZCode builtin revision hash is synchronous.
import * as NodeCrypto from "node:crypto";
import {
  type CustomModelSetting,
  type ModelCapabilities,
  type ProviderInteractionMode,
  type ProviderOptionChoice,
  type ProviderOptionDescriptor,
  type RuntimeMode,
  type ServerProviderModel,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts";
import {
  COMPACT_SLASH_COMMAND,
  providerModelsFromSettings,
} from "@t3tools/provider-core/server/snapshotProbe";
import { createModelCapabilities } from "@t3tools/shared/model";
import {
  MAX_TOOL_OUTPUT_IMAGES,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
} from "@t3tools/shared/toolOutput";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import {
  ZCODE_DEFAULT_MODEL,
  ZCODE_DEFAULT_THOUGHT_LEVEL,
  ZCODE_DEFAULT_THOUGHT_LEVELS,
} from "../settings.ts";

export const MAX_ZCODE_RECORD_CHARS =
  2 * MAX_TOOL_OUTPUT_IMAGES * MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 8 * 1024 * 1024;

export type ZcodeRecord = Record<string, unknown>;

export function zcodeRecordField(input: unknown, key: string): unknown {
  return Predicate.isObject(input) ? input[key] : undefined;
}

export function zcodeRecordString(input: unknown, key: string): string | undefined {
  const value = zcodeRecordField(input, key);
  return Predicate.isString(value) ? value : undefined;
}

export function zcodeRecordNonEmptyString(input: unknown, key: string): string | undefined {
  const value = zcodeRecordString(input, key);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function zcodeRecordNumber(input: unknown, key: string): number | undefined {
  const value = zcodeRecordField(input, key);
  return Predicate.isNumber(value) && Number.isFinite(value) ? value : undefined;
}

export function zcodeRecordBoolean(input: unknown, key: string): boolean | undefined {
  const value = zcodeRecordField(input, key);
  return Predicate.isBoolean(value) ? value : undefined;
}

export function zcodeRecordArray(input: unknown, key: string): ReadonlyArray<unknown> | undefined {
  const value = zcodeRecordField(input, key);
  return Array.isArray(value) ? value : undefined;
}

export function zcodeRecordObject(input: unknown, key: string): ZcodeRecord | undefined {
  const value = zcodeRecordField(input, key);
  return Predicate.isObject(value) && !Array.isArray(value) ? value : undefined;
}

// ── NDJSON framing & ZCode Protocol v1 wire codec (NO "jsonrpc" field!) ───────

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const decodeJsonLine = Schema.decodeSync(UnknownFromJsonString);
const encodeJsonLine = Schema.encodeSync(UnknownFromJsonString);

export function encodeZcodeJsonLine(record: ZcodeRecord): string {
  return encodeJsonLine(record);
}

export function parseZcodeJsonRecord(line: string): ZcodeRecord | undefined {
  try {
    const parsed: unknown = decodeJsonLine(line);
    return Predicate.isObject(parsed) && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export interface NdjsonFramerOutput {
  readonly lines: ReadonlyArray<string>;
  readonly droppedLengths: ReadonlyArray<number>;
}

/** LF-delimited NDJSON framer with trailing CR stripping and oversized record dropping. */
export function makeNdjsonFramer(
  maxRecordChars: number = MAX_ZCODE_RECORD_CHARS,
): (chunk: string) => NdjsonFramerOutput {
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
        if (buffer.length + end - start > maxRecordChars) {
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

export type ZcodeWireId = string | number;

export interface ZcodeProtocolRequest {
  readonly id: ZcodeWireId;
  readonly method: string;
  readonly params?: unknown;
}

export interface ZcodeProtocolNotification {
  readonly method: string;
  readonly params?: unknown;
}

export interface ZcodeProtocolErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface ZcodeProtocolSuccessResponse {
  readonly id: ZcodeWireId;
  readonly result: unknown;
}

export interface ZcodeProtocolErrorResponse {
  readonly id: ZcodeWireId;
  readonly error: ZcodeProtocolErrorObject;
}

export type ZcodeClassifiedWireMessage =
  | { readonly kind: "server_request"; readonly message: ZcodeProtocolRequest }
  | { readonly kind: "notification"; readonly message: ZcodeProtocolNotification }
  | { readonly kind: "success_response"; readonly message: ZcodeProtocolSuccessResponse }
  | { readonly kind: "error_response"; readonly message: ZcodeProtocolErrorResponse }
  | { readonly kind: "unknown"; readonly raw: ZcodeRecord };

function isWireId(value: unknown): value is ZcodeWireId {
  return (
    (Predicate.isString(value) && value.length > 0) ||
    (Predicate.isNumber(value) && Number.isFinite(value))
  );
}

/**
 * Classifies an inbound ZCode Protocol NDJSON frame.
 * Note: ZCode Protocol v1 intentionally omits `"jsonrpc": "2.0"`.
 */
export function classifyZcodeWireMessage(record: ZcodeRecord): ZcodeClassifiedWireMessage {
  const id = record["id"];
  const method = zcodeRecordNonEmptyString(record, "method");

  if (isWireId(id)) {
    if (method !== undefined) {
      return {
        kind: "server_request",
        message: {
          id,
          method,
          ...(record["params"] !== undefined ? { params: record["params"] } : {}),
        },
      };
    }
    const errObj = zcodeRecordObject(record, "error");
    if (errObj !== undefined) {
      const code = zcodeRecordNumber(errObj, "code") ?? -32000;
      const message = zcodeRecordString(errObj, "message") ?? "Unknown ZCode protocol error";
      return {
        kind: "error_response",
        message: {
          id,
          error: {
            code,
            message,
            ...(errObj["data"] !== undefined ? { data: errObj["data"] } : {}),
          },
        },
      };
    }
    if ("result" in record) {
      return {
        kind: "success_response",
        message: { id, result: record["result"] },
      };
    }
    return { kind: "unknown", raw: record };
  }

  if (method !== undefined) {
    return {
      kind: "notification",
      message: {
        method,
        ...(record["params"] !== undefined ? { params: record["params"] } : {}),
      },
    };
  }

  return { kind: "unknown", raw: record };
}

/** Builds a ZCode Protocol v1 request envelope (strictly without `"jsonrpc"`). */
export function buildZcodeRequestFrame(
  id: ZcodeWireId,
  method: string,
  params?: unknown,
): ZcodeRecord {
  return {
    id,
    method,
    ...(params !== undefined ? { params } : {}),
  };
}

/** Builds a ZCode Protocol v1 notification envelope (strictly without `"jsonrpc"`). */
export function buildZcodeNotificationFrame(method: string, params?: unknown): ZcodeRecord {
  return {
    method,
    ...(params !== undefined ? { params } : {}),
  };
}

/** Builds a ZCode Protocol v1 success response to a server-to-client request. */
export function buildZcodeSuccessResponseFrame(id: ZcodeWireId, result: unknown): ZcodeRecord {
  return { id, result };
}

/** Builds a ZCode Protocol v1 error response to a server-to-client request. */
export function buildZcodeErrorResponseFrame(
  id: ZcodeWireId,
  code: number,
  message: string,
  data?: unknown,
): ZcodeRecord {
  return {
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

// ── Shared ZCode Protocol Domain Types ────────────────────────────────────────

export type ZcodeProviderDomain = "bigmodel" | "zai";
export type ZcodePlanKind = "individual-coding-plan" | "team-coding-plan" | "start-plan";
export type ZcodeSessionMode = "plan" | "build" | "edit" | "yolo" | "guarded" | "auto";
export type ZcodePermissionMode = Exclude<ZcodeSessionMode, "plan" | "auto">;
export type ZcodeDeliveryKind = "desktop-continuous" | "web-remote-replayable";

export interface ZcodeWorkspaceRef {
  readonly workspacePath: string;
  readonly workspaceKey: string;
  readonly workspaceIdentity?: string | undefined;
  readonly remoteSessionId?: string | undefined;
}

export function makeZcodeWorkspaceRef(cwd: string): ZcodeWorkspaceRef {
  return { workspacePath: cwd, workspaceKey: cwd };
}

export interface ZcodeModelSelection {
  readonly providerId: string;
  readonly modelId: string;
  readonly options?:
    | {
        readonly reasoningLevel?: string | undefined;
      }
    | undefined;
}

export interface ZcodeReasoningLevelOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string | undefined;
}

export interface ZcodeAvailableModel {
  readonly ref: ZcodeModelSelection;
  readonly label: string;
  readonly providerLabel?: string | undefined;
  readonly description?: string | undefined;
  readonly contextWindow?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly reasoning?:
    | {
        readonly levels: ReadonlyArray<ZcodeReasoningLevelOption>;
        readonly defaultLevel?: string | undefined;
      }
    | undefined;
  readonly disabledReason?: string | undefined;
}

export interface ZcodeRuntimeCapabilities {
  readonly sessionLifecycleWorkspace?: boolean | undefined;
  readonly sessionWorkspaceRouting?: boolean | undefined;
  readonly independentPlanState?: boolean | undefined;
  readonly historyFirst?: boolean | undefined;
  readonly worktreeCwd?: boolean | undefined;
  readonly raw: ZcodeRecord;
}

export interface ZcodeWorkspacePresentation {
  readonly workspace: ZcodeWorkspaceRef;
  readonly mode: ZcodeSessionMode;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
}

export interface ZcodeSessionSummary {
  readonly sessionId: string;
  readonly directorySessionId?: string | undefined;
  readonly workspace: ZcodeWorkspaceRef;
  readonly parentSessionId?: string | undefined;
  readonly title: string;
  readonly mode: ZcodeSessionMode;
  readonly status: string;
  readonly model?: ZcodeModelSelection | undefined;
  readonly createdAt?: number | undefined;
  readonly updatedAt?: number | undefined;
}

export interface ZcodeSessionSnapshot {
  readonly session: ZcodeSessionSummary;
  readonly settings: {
    readonly model: {
      readonly current?: ZcodeModelSelection | undefined;
      readonly available: ReadonlyArray<ZcodeAvailableModel>;
      readonly lastUsed?: ZcodeModelSelection | undefined;
    };
    readonly thoughtLevel: {
      readonly enabled: boolean;
      readonly current?: string | undefined;
      readonly defaultLevel?: string | undefined;
      readonly available: ReadonlyArray<ZcodeReasoningLevelOption>;
    };
    readonly mode: {
      readonly current: ZcodeSessionMode;
    };
    readonly permission?: {
      readonly mode?: ZcodeSessionMode | undefined;
      readonly rulesRevision?: number | undefined;
    };
  };
  readonly projection: {
    readonly sessionId: string;
    readonly status: string;
    readonly mode: ZcodeSessionMode;
    readonly turnCount: number;
    readonly totalTokenCount: number;
    readonly contextUsed: number;
    readonly contextWindow: number;
    readonly currentTurnId?: string | undefined;
    readonly lastError?:
      | {
          readonly type?: string | undefined;
          readonly code?: string | undefined;
          readonly message: string;
          readonly detail?: string | undefined;
        }
      | undefined;
  };
  readonly runtime: {
    readonly eventSeq: number;
    readonly pendingRequestIds: ReadonlyArray<string>;
    readonly stateRevision: number;
  };
  readonly messages: ReadonlyArray<ZcodeRecord>;
  readonly todos?: ReadonlyArray<ZcodeRecord> | undefined;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly raw: ZcodeRecord;
}

// ── Account Config & Built-in Revision Hashing ────────────────────────────────

export interface ZcodeAccountConfigProviderEntry {
  readonly builtinModelIds?: ReadonlyArray<string> | undefined;
  readonly access?: { readonly type: "zhipu-account"; readonly entitled: boolean } | null;
}

export interface ZcodeAccountConfigStateEntry {
  readonly availability: "available" | "pending" | "unavailable" | "unknown";
  readonly entitled: boolean;
  readonly unavailableReason?: string | undefined;
  readonly current?: boolean | undefined;
  readonly connectionKey?: string | undefined;
  readonly effectiveAt?: number | undefined;
}

export interface ZcodeAccountConfigParams {
  readonly revision: string;
  readonly basedOnZCodeBuiltinRevision: string;
  readonly providers: Readonly<Record<string, ZcodeAccountConfigProviderEntry>>;
  readonly states: Readonly<Record<string, ZcodeAccountConfigStateEntry>>;
}

/**
 * Exact `basedOnZCodeBuiltinRevision` formula required by ZCode's `ProviderRegistryService`:
 * `"zcode-builtin:" + json.revision + ":" + sha256(path.resolve(activeBuiltinFile))`.
 */
export function computeZcodeBuiltinRevision(
  builtinRevision: string | number,
  resolvedBuiltinConfigPath: string,
): string {
  const pathHash = NodeCrypto.createHash("sha256").update(resolvedBuiltinConfigPath).digest("hex");
  return `zcode-builtin:${String(builtinRevision)}:${pathHash}`;
}

export function buildZcodeAccountProviderId(
  domain: ZcodeProviderDomain,
  planKind: ZcodePlanKind = "individual-coding-plan",
): string {
  return `account:${domain}-${planKind}`;
}

export function buildZcodeAccountConfigParams(input: {
  readonly revision: string;
  readonly basedOnZCodeBuiltinRevision: string;
  readonly primaryProviderId: string;
  readonly additionalProviderIds?: ReadonlyArray<string> | undefined;
  readonly effectiveAt?: number | undefined;
}): ZcodeAccountConfigParams {
  const providers: Record<string, ZcodeAccountConfigProviderEntry> = {};
  const states: Record<string, ZcodeAccountConfigStateEntry> = {};
  const allIds = [
    input.primaryProviderId,
    ...(input.additionalProviderIds ?? []).filter((id) => id !== input.primaryProviderId),
  ];

  for (const id of allIds) {
    providers[id] = {
      access: { type: "zhipu-account", entitled: true },
    };
    states[id] = {
      availability: "available",
      entitled: true,
      current: id === input.primaryProviderId,
      ...(input.effectiveAt !== undefined ? { effectiveAt: input.effectiveAt } : {}),
    };
  }

  return {
    revision: input.revision,
    basedOnZCodeBuiltinRevision: input.basedOnZCodeBuiltinRevision,
    providers,
    states,
  };
}

// ── Server-to-Client Reverse Request Types ────────────────────────────────────

export interface ZcodePermissionDecisionResponse {
  readonly decision: "allow" | "deny" | "escalate" | "modify";
  readonly reason?: string | undefined;
  readonly modifiedInput?: unknown;
  readonly permissionUpdates?:
    | ReadonlyArray<{
        readonly type: "addRules";
        readonly behavior: "allow" | "deny" | "ask";
        readonly rules: ReadonlyArray<{
          readonly toolName: string;
          readonly ruleContent?: string | undefined;
        }>;
      }>
    | undefined;
}

export interface ZcodePermissionOption {
  readonly optionId: string;
  readonly kind: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly response?: ZcodePermissionDecisionResponse | undefined;
}

export interface ZcodePermissionRequestParams {
  readonly requestId: string;
  readonly sessionId: string;
  readonly turnId?: string | undefined;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly reason: string;
  readonly riskLevel: "low" | "medium" | "high" | "critical";
  readonly input: unknown;
  readonly origin?: ZcodeRecord | undefined;
  readonly options: ReadonlyArray<ZcodePermissionOption>;
}

export interface ZcodeUserInputQuestionOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly preview?: string | undefined;
}

export interface ZcodeUserInputQuestion {
  readonly question: string;
  readonly header: string;
  readonly options: ReadonlyArray<ZcodeUserInputQuestionOption>;
  readonly multiSelect?: boolean | undefined;
}

export interface ZcodeUserInputRequestParams {
  readonly requestId: string;
  readonly sessionId: string;
  readonly turnId?: string | undefined;
  readonly toolCallId?: string | undefined;
  readonly toolName?: string | undefined;
  readonly prompt?: string | undefined;
  readonly questions?: ReadonlyArray<ZcodeUserInputQuestion> | undefined;
  readonly input?: unknown;
  readonly origin?: ZcodeRecord | undefined;
  readonly schema?: unknown;
}

export interface ZcodeUserInputResponse {
  readonly action: "accept" | "decline" | "cancel";
  readonly content?: Readonly<Record<string, unknown>> | undefined;
  readonly reason?: string | undefined;
}

export interface ZcodeProviderRuntimeHeadersRequestParams {
  readonly requestId: string;
  readonly sessionId: string;
  readonly turnId?: string | undefined;
  readonly workspace?: ZcodeWorkspaceRef | undefined;
  readonly modelSelection?: ZcodeModelSelection | undefined;
  readonly providerId: string;
  readonly accountAccess?:
    | {
        readonly type: string;
        readonly accountType?: string | undefined;
        readonly mode?: string | undefined;
        readonly entitled?: boolean | undefined;
      }
    | undefined;
  readonly reason?: string | undefined;
}

export type ZcodeProviderRuntimeHeadersResponse =
  | {
      readonly headersApplied: true;
      readonly requestAuth: {
        readonly apiKey?: string | undefined;
        readonly apiKeyId?: string | undefined;
        readonly accountScope?: string | undefined;
        readonly headers?: Readonly<Record<string, string>> | undefined;
      };
      readonly errorMessage?: string | undefined;
    }
  | {
      readonly headersApplied: false;
      readonly errorMessage?: string | undefined;
    };

// ── Streaming Event & Telemetry Payloads ──────────────────────────────────────

export interface ZcodeSessionEventEnvelope {
  readonly eventId: string;
  readonly sessionId: string;
  readonly turnId?: string | undefined;
  readonly seq: number;
  readonly traceId?: string | undefined;
  readonly timestamp?: number | undefined;
  readonly deliveryKind?: ZcodeDeliveryKind | undefined;
  readonly type: string;
  readonly payload: ZcodeRecord;
}

export interface ZcodeUsageDeltaEvent {
  readonly kind: "usage.delta";
  readonly sessionId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly providerId?: string | undefined;
  readonly modelId?: string | undefined;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

// ── Session & Text Generation RPC Params ──────────────────────────────────────

export interface ZcodeSessionCreateParams {
  readonly workspace: ZcodeWorkspaceRef;
  readonly sessionId?: string | undefined;
  readonly parentSessionId?: string | undefined;
  readonly mode?: ZcodeSessionMode | undefined;
  readonly model?: ZcodeModelSelection | undefined;
  readonly thoughtLevel?: string | undefined;
  readonly persistence?: "immediate" | "deferred" | undefined;
  readonly titleGenerationEnabled?: boolean | undefined;
  readonly additionalDirectories?: ReadonlyArray<string> | undefined;
  readonly toolAllowlist?: ReadonlyArray<string> | undefined;
  readonly toolDenylist?: ReadonlyArray<string> | undefined;
}

export interface ZcodeSessionResumeParams {
  readonly sessionId: string;
  readonly workspace?: ZcodeWorkspaceRef | undefined;
  readonly thoughtLevel?: string | undefined;
  readonly additionalDirectories?: ReadonlyArray<string> | undefined;
  readonly toolAllowlist?: ReadonlyArray<string> | undefined;
  readonly toolDenylist?: ReadonlyArray<string> | undefined;
}

export interface ZcodeSessionListParams {
  readonly workspace?: ZcodeWorkspaceRef | undefined;
  readonly sessionIds?: ReadonlyArray<string> | undefined;
  readonly limit?: number | undefined;
}

export interface ZcodeSessionReadParams {
  readonly sessionId: string;
  readonly deliveryKind?: ZcodeDeliveryKind | undefined;
  readonly messageLimit?: number | undefined;
  readonly afterSeq?: number | undefined;
  readonly contentProfile?: "full" | "index" | undefined;
}

export interface ZcodeSessionSubscribeParams {
  readonly sessionId: string;
  readonly deliveryKind: ZcodeDeliveryKind;
  readonly afterSeq?: number | undefined;
  readonly includeSnapshot?: boolean | undefined;
}

export interface ZcodeSessionSubscribeResult {
  readonly sessionId: string;
  readonly eventSeq: number;
  readonly events: ReadonlyArray<ZcodeSessionEventEnvelope>;
  readonly snapshot?: ZcodeSessionSnapshot | undefined;
}

export interface ZcodeSessionSendParams {
  readonly sessionId: string;
  readonly content: string;
  readonly modelSelection?: ZcodeModelSelection | undefined;
  readonly modelSelectionBasis?: ZcodeModelSelection | undefined;
  readonly inputId?: string | undefined;
  readonly queryId?: string | undefined;
  readonly attachments?: ReadonlyArray<ZcodeRecord> | undefined;
  readonly expectedRevision?: number | undefined;
  readonly expectedProviderRevision?: string | undefined;
  readonly toolDenylist?: ReadonlyArray<string> | undefined;
}

export interface ZcodeSessionSendResult {
  readonly accepted: boolean;
  readonly sessionId: string;
  readonly stateRevision: number;
}

export interface ZcodeSessionForkParams {
  readonly sessionId: string;
  readonly target:
    | { readonly kind: "checkpoint"; readonly checkpointId: string }
    | { readonly kind: "latestCheckpoint" };
  readonly expectedRevision?: number | undefined;
}

export interface ZcodeSessionForkResult {
  readonly forkedSessionId?: string | undefined;
  readonly response: string;
  readonly snapshot: ZcodeSessionSnapshot;
}

export interface ZcodeSessionCompactParams {
  readonly sessionId: string;
  readonly inputId?: string | undefined;
  readonly instructions?: string | undefined;
  readonly expectedRevision?: number | undefined;
}

export interface ZcodeSessionCompactResult {
  readonly response: string;
  readonly snapshot: ZcodeSessionSnapshot;
  readonly compact?:
    | {
        readonly state: "accepted" | "already_running";
        readonly inputId?: string | undefined;
        readonly operationId?: string | undefined;
      }
    | undefined;
}

export interface ZcodeSessionSetModelParams {
  readonly sessionId: string;
  readonly model: ZcodeModelSelection;
  readonly expectedRevision?: number | undefined;
  readonly persistAsWorkspaceLastUsed?: boolean | undefined;
}

export interface ZcodeSessionSetThoughtLevelParams {
  readonly sessionId: string;
  readonly thoughtLevel?: string | undefined;
  readonly expectedRevision?: number | undefined;
  readonly persistAsWorkspaceLastUsed?: boolean | undefined;
}

export interface ZcodeSessionSetModeParams {
  readonly sessionId: string;
  readonly mode: ZcodeSessionMode;
  readonly expectedRevision?: number | undefined;
}

export interface ZcodeGenerateTextParams {
  readonly workspace: ZcodeWorkspaceRef;
  readonly selection: ZcodeModelSelection;
  readonly prompt?: string | undefined;
  readonly messages?: ReadonlyArray<{
    readonly role: "system" | "user" | "assistant" | "tool";
    readonly content: string;
  }>;
  readonly querySource: string;
  readonly maxOutputTokens?: number | undefined;
  readonly operationId?: string | undefined;
}

export interface ZcodeGenerateTextResult {
  readonly text: string;
  readonly selection?: ZcodeModelSelection | undefined;
  readonly finishReason?: string | undefined;
  readonly usage?: ZcodeRecord | undefined;
}

// ── RuntimeMode <-> ZCode SessionMode Mapping ─────────────────────────────────

export const ZCODE_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

export function runtimeModeToZcodePermissionMode(runtimeMode: RuntimeMode): ZcodePermissionMode {
  switch (runtimeMode) {
    case "approval-required":
      return "guarded";
    case "auto-accept-edits":
      return "edit";
    case "auto":
      return "build";
    case "full-access":
      return "yolo";
  }
}

export function runtimeModeToZcodeSessionMode(
  runtimeMode: RuntimeMode,
  interactionMode?: ProviderInteractionMode,
): ZcodeSessionMode {
  if (interactionMode === "plan") {
    return "plan";
  }
  return runtimeModeToZcodePermissionMode(runtimeMode);
}

export function parseZcodeSessionMode(raw: string | undefined): ZcodeSessionMode | undefined {
  switch (raw?.trim().toLowerCase()) {
    case "plan":
      return "plan";
    case "build":
      return "build";
    case "edit":
      return "edit";
    case "yolo":
      return "yolo";
    case "guarded":
      return "guarded";
    case "auto":
      return "auto";
    default:
      return undefined;
  }
}

export function zcodeSessionModeToRuntimeMode(mode: string | undefined): RuntimeMode {
  switch (parseZcodeSessionMode(mode)) {
    case "yolo":
      return "full-access";
    case "edit":
      return "auto-accept-edits";
    case "build":
    case "auto":
      return "auto";
    case "guarded":
    case "plan":
    case undefined:
      return "approval-required";
  }
}

// ── Model Parsing & Reasoning Effort Descriptors ──────────────────────────────

export const EMPTY_ZCODE_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

const THOUGHT_LEVEL_ORDER = [
  "disabled",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "enabled",
] as const;

const THOUGHT_LEVEL_LABELS: Readonly<Record<string, string>> = {
  disabled: "Off",
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  enabled: "On",
};

function formatThoughtLevelLabel(value: string, explicitLabel?: string): string {
  const known = THOUGHT_LEVEL_LABELS[value.toLowerCase()];
  if (known !== undefined) return known;
  const trimmed = explicitLabel?.trim();
  if (trimmed && trimmed.length > 0) return trimmed;
  return value.length > 0 ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

function sortThoughtLevels(
  levels: ReadonlyArray<ZcodeReasoningLevelOption>,
): ReadonlyArray<ZcodeReasoningLevelOption> {
  const seen = new Set<string>();
  const unique: ZcodeReasoningLevelOption[] = [];
  for (const level of levels) {
    const value = level.value.trim();
    if (value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    unique.push({
      value,
      label: formatThoughtLevelLabel(value, level.label),
      ...(level.description ? { description: level.description } : {}),
    });
  }
  const rank = (value: string): number => {
    const index = THOUGHT_LEVEL_ORDER.indexOf(
      value.toLowerCase() as (typeof THOUGHT_LEVEL_ORDER)[number],
    );
    return index === -1 ? THOUGHT_LEVEL_ORDER.length : index;
  };
  return unique.toSorted((left, right) => rank(left.value) - rank(right.value));
}

export function buildZcodeReasoningDescriptor(input: {
  readonly levels: ReadonlyArray<ZcodeReasoningLevelOption>;
  readonly defaultLevel?: string | undefined;
}): ProviderOptionDescriptor | undefined {
  const sorted = sortThoughtLevels(input.levels);
  if (sorted.length === 0) return undefined;
  const defaultValue =
    sorted.find((level) => level.value === input.defaultLevel)?.value ?? sorted[0]?.value;
  return {
    id: "reasoningEffort",
    label: "Reasoning",
    type: "select",
    role: "reasoning",
    ...(defaultValue !== undefined ? { currentValue: defaultValue } : {}),
    options: sorted.map(
      (level): ProviderOptionChoice => ({
        id: level.value,
        label: level.label,
        ...(level.description ? { description: level.description } : {}),
        ...(level.value === defaultValue ? { isDefault: true } : {}),
      }),
    ),
  };
}

export const DEFAULT_ZCODE_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    buildZcodeReasoningDescriptor({
      levels: ZCODE_DEFAULT_THOUGHT_LEVELS.map((value) => ({
        value,
        label: formatThoughtLevelLabel(value),
      })),
      defaultLevel: ZCODE_DEFAULT_THOUGHT_LEVEL,
    })!,
  ],
});

const FALLBACK_DEFAULT_ZCODE_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: ZCODE_DEFAULT_MODEL,
    name: ZCODE_DEFAULT_MODEL,
    isCustom: false,
    isDefault: true,
    capabilities: DEFAULT_ZCODE_MODEL_CAPABILITIES,
  },
];

export function parseZcodeModelSelection(raw: unknown): ZcodeModelSelection | undefined {
  const obj = Predicate.isObject(raw) && !Array.isArray(raw) ? raw : undefined;
  if (obj === undefined) return undefined;
  const providerId = zcodeRecordNonEmptyString(obj, "providerId");
  const modelId = zcodeRecordNonEmptyString(obj, "modelId");
  if (providerId === undefined || modelId === undefined) return undefined;
  const optionsObj = zcodeRecordObject(obj, "options");
  const reasoningLevel = zcodeRecordNonEmptyString(optionsObj, "reasoningLevel");
  return {
    providerId,
    modelId,
    ...(reasoningLevel !== undefined ? { options: { reasoningLevel } } : {}),
  };
}

export function parseZcodeReasoningLevels(raw: unknown): ReadonlyArray<ZcodeReasoningLevelOption> {
  if (!Array.isArray(raw)) return [];
  const levels: ZcodeReasoningLevelOption[] = [];
  for (const item of raw) {
    if (Predicate.isString(item)) {
      const value = item.trim();
      if (value.length > 0) {
        levels.push({ value, label: formatThoughtLevelLabel(value) });
      }
      continue;
    }
    const obj = Predicate.isObject(item) && !Array.isArray(item) ? item : undefined;
    if (obj === undefined) continue;
    const value = zcodeRecordNonEmptyString(obj, "value");
    if (value === undefined) continue;
    const label = zcodeRecordNonEmptyString(obj, "label") ?? formatThoughtLevelLabel(value);
    const description = zcodeRecordNonEmptyString(obj, "description");
    levels.push({
      value,
      label,
      ...(description !== undefined ? { description } : {}),
    });
  }
  return levels;
}

export function parseZcodeAvailableModel(raw: unknown): ZcodeAvailableModel | undefined {
  const obj = Predicate.isObject(raw) && !Array.isArray(raw) ? raw : undefined;
  if (obj === undefined) return undefined;
  const ref = parseZcodeModelSelection(obj["ref"]);
  if (ref === undefined) return undefined;
  const label = zcodeRecordNonEmptyString(obj, "label") ?? ref.modelId;
  const providerLabel = zcodeRecordNonEmptyString(obj, "providerLabel");
  const description = zcodeRecordNonEmptyString(obj, "description");
  const contextWindow = zcodeRecordNumber(obj, "contextWindow");
  const maxOutputTokens = zcodeRecordNumber(obj, "maxOutputTokens");
  const disabledReason = zcodeRecordNonEmptyString(obj, "disabledReason");
  const reasoningObj = zcodeRecordObject(obj, "reasoning");
  const reasoningLevels =
    reasoningObj !== undefined ? parseZcodeReasoningLevels(reasoningObj["levels"]) : [];
  const defaultLevel = zcodeRecordNonEmptyString(reasoningObj, "defaultLevel");
  return {
    ref,
    label,
    ...(providerLabel !== undefined ? { providerLabel } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(reasoningLevels.length > 0
      ? {
          reasoning: {
            levels: reasoningLevels,
            ...(defaultLevel !== undefined ? { defaultLevel } : {}),
          },
        }
      : {}),
    ...(disabledReason !== undefined ? { disabledReason } : {}),
  };
}

export function zcodeAvailableModelToServerModel(
  model: ZcodeAvailableModel,
  isDefault: boolean,
): ServerProviderModel {
  const reasoningDescriptor =
    model.reasoning !== undefined
      ? buildZcodeReasoningDescriptor({
          levels: model.reasoning.levels,
          defaultLevel: model.reasoning.defaultLevel,
        })
      : undefined;
  const capabilities =
    reasoningDescriptor !== undefined
      ? createModelCapabilities({ optionDescriptors: [reasoningDescriptor] })
      : EMPTY_ZCODE_MODEL_CAPABILITIES;
  const slug = model.ref.modelId;
  const name = model.label.trim() || slug;
  return {
    slug,
    name,
    isCustom: false,
    ...(isDefault ? { isDefault: true } : {}),
    capabilities,
  };
}

export function parseZcodeAvailableModels(
  available: ReadonlyArray<ZcodeAvailableModel>,
  currentModelId?: string,
): ReadonlyArray<ServerProviderModel> {
  const seen = new Set<string>();
  const models: ServerProviderModel[] = [];
  for (const model of available) {
    if (model.disabledReason !== undefined) continue;
    const slug = model.ref.modelId.trim();
    if (slug.length === 0 || seen.has(slug)) continue;
    seen.add(slug);
    const isDefault =
      currentModelId !== undefined
        ? slug === currentModelId
        : slug === ZCODE_DEFAULT_MODEL;
    models.push(zcodeAvailableModelToServerModel(model, isDefault));
  }
  if (models.length > 0 && !models.some((model) => model.isDefault === true)) {
    const first = models[0]!;
    models[0] = { ...first, isDefault: true };
  }
  return models;
}

export function zcodeModelsFromSettings(
  customModels: ReadonlyArray<CustomModelSetting> | undefined,
  discovered: ReadonlyArray<ServerProviderModel> = [],
): ReadonlyArray<ServerProviderModel> {
  const baseModels = discovered.length > 0 ? discovered : FALLBACK_DEFAULT_ZCODE_MODELS;
  return providerModelsFromSettings(
    baseModels,
    customModels ?? [],
    EMPTY_ZCODE_MODEL_CAPABILITIES,
  );
}

/**
 * Resolves a valid `reasoningLevel` for `session/setModel` and `workspace/generateText`.
 * ZCode requires `model.options.reasoningLevel` whenever `model.reasoning.levels` is non-empty;
 * omitting it fails with `-32603 invalid_model_request`.
 */
export function resolveZcodeReasoningLevel(
  model: ZcodeAvailableModel | undefined,
  requestedEffort?: string,
): string | undefined {
  const trimmed = requestedEffort?.trim();
  const levels = model?.reasoning?.levels;
  if (levels !== undefined && levels.length > 0) {
    if (trimmed && trimmed.length > 0) {
      const exact = levels.find((level) => level.value.toLowerCase() === trimmed.toLowerCase());
      if (exact !== undefined) return exact.value;
    }
    const defaultLevel = model?.reasoning?.defaultLevel;
    if (defaultLevel !== undefined) {
      const matchedDefault = levels.find((level) => level.value === defaultLevel);
      if (matchedDefault !== undefined) return matchedDefault.value;
    }
    return levels[0]?.value;
  }
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

// ── Snapshot, Event, Reverse-Request & CLI Output Parsers ─────────────────────

export function parseZcodeWorkspaceSlashCommands(
  raw: unknown,
): ReadonlyArray<ServerProviderSlashCommand> {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const commands: ServerProviderSlashCommand[] = [];
  for (const item of raw) {
    const obj = Predicate.isObject(item) && !Array.isArray(item) ? item : undefined;
    if (obj === undefined) continue;
    const rawName = zcodeRecordNonEmptyString(obj, "name");
    if (rawName === undefined) continue;
    const name = rawName.replace(/^\/+/, "").trim();
    if (name.length === 0 || seen.has(name)) continue;
    seen.add(name);
    const description = zcodeRecordNonEmptyString(obj, "description");
    const hint =
      zcodeRecordNonEmptyString(obj, "inputHint") ??
      zcodeRecordNonEmptyString(obj, "argumentHint");
    commands.push({
      name,
      ...(description !== undefined ? { description } : {}),
      ...(hint !== undefined ? { input: { hint } } : {}),
    });
  }
  return commands;
}

export function mergeZcodeSlashCommands(
  ...sources: ReadonlyArray<ReadonlyArray<ServerProviderSlashCommand>>
): ReadonlyArray<ServerProviderSlashCommand> {
  const byName = new Map<string, ServerProviderSlashCommand>();
  for (const list of sources) {
    for (const command of list) {
      const name = command.name.trim().replace(/^\/+/, "");
      if (name.length === 0) continue;
      const existing = byName.get(name);
      if (existing === undefined) {
        byName.set(name, { ...command, name });
      } else if (!existing.description && command.description) {
        byName.set(name, { ...existing, description: command.description });
      }
    }
  }
  if (!byName.has(COMPACT_SLASH_COMMAND.name)) {
    return [COMPACT_SLASH_COMMAND, ...byName.values()];
  }
  return Array.from(byName.values());
}

export function parseZcodeCommandsListJson(
  stdout: string,
): ReadonlyArray<ServerProviderSlashCommand> {
  const root = parseZcodeJsonRecord(stdout.trim());
  if (root === undefined) return [];
  return parseZcodeWorkspaceSlashCommands(root["commands"]);
}

export function parseZcodeSkillsListJson(stdout: string): ReadonlyArray<ServerProviderSkill> {
  const root = parseZcodeJsonRecord(stdout.trim());
  if (root === undefined) return [];
  const rawSkills = zcodeRecordArray(root, "skills");
  if (rawSkills === undefined) return [];
  const seen = new Set<string>();
  const skills: ServerProviderSkill[] = [];
  for (const item of rawSkills) {
    const obj = Predicate.isObject(item) && !Array.isArray(item) ? item : undefined;
    if (obj === undefined) continue;
    const name = zcodeRecordNonEmptyString(obj, "name");
    if (name === undefined || seen.has(name)) continue;
    seen.add(name);
    const description = zcodeRecordNonEmptyString(obj, "description");
    const rawScope = zcodeRecordNonEmptyString(obj, "scope")?.toLowerCase();
    const scope: ServerProviderSkill["scope"] =
      rawScope === "project"
        ? "project"
        : rawScope === "user"
          ? "user"
          : "builtin";
    const skillPath =
      zcodeRecordNonEmptyString(obj, "path") ?? `zcode:skill:${scope}:${name}`;
    skills.push({
      name,
      path: skillPath,
      enabled: true,
      scope,
      ...(description !== undefined ? { description } : {}),
    });
  }
  return skills;
}

export function parseZcodeRuntimeCapabilities(raw: unknown): ZcodeRuntimeCapabilities {
  const obj = Predicate.isObject(raw) && !Array.isArray(raw) ? raw : {};
  return {
    sessionLifecycleWorkspace: zcodeRecordBoolean(obj, "sessionLifecycleWorkspace"),
    sessionWorkspaceRouting: zcodeRecordBoolean(obj, "sessionWorkspaceRouting"),
    independentPlanState: zcodeRecordBoolean(obj, "independentPlanState"),
    historyFirst: zcodeRecordBoolean(obj, "historyFirst"),
    worktreeCwd: zcodeRecordBoolean(obj, "worktreeCwd"),
    raw: obj,
  };
}

export function parseZcodeWorkspacePresentation(
  raw: unknown,
  fallbackWorkspace: ZcodeWorkspaceRef,
): ZcodeWorkspacePresentation {
  const obj = Predicate.isObject(raw) && !Array.isArray(raw) ? raw : {};
  const wsObj = zcodeRecordObject(obj, "workspace");
  const workspacePath =
    zcodeRecordNonEmptyString(wsObj, "workspacePath") ?? fallbackWorkspace.workspacePath;
  const workspaceKey =
    zcodeRecordNonEmptyString(wsObj, "workspaceKey") ?? fallbackWorkspace.workspaceKey;
  const mode = parseZcodeSessionMode(zcodeRecordString(obj, "mode")) ?? "build";
  const slashCommands = parseZcodeWorkspaceSlashCommands(obj["slashCommands"]);
  return {
    workspace: { workspacePath, workspaceKey },
    mode,
    slashCommands,
  };
}

export function parseZcodeSessionSnapshot(raw: unknown): ZcodeSessionSnapshot | undefined {
  const obj = Predicate.isObject(raw) && !Array.isArray(raw) ? raw : undefined;
  if (obj === undefined) return undefined;
  const sessionObj = zcodeRecordObject(obj, "session");
  const sessionId =
    zcodeRecordNonEmptyString(sessionObj, "sessionId") ??
    zcodeRecordNonEmptyString(zcodeRecordObject(obj, "projection"), "sessionId");
  if (sessionId === undefined) return undefined;

  const wsObj = zcodeRecordObject(sessionObj, "workspace");
  const workspacePath = zcodeRecordNonEmptyString(wsObj, "workspacePath") ?? "";
  const workspaceKey = zcodeRecordNonEmptyString(wsObj, "workspaceKey") ?? workspacePath;

  const settingsObj = zcodeRecordObject(obj, "settings");
  const modelSettingsObj = zcodeRecordObject(settingsObj, "model");
  const rawAvailable = zcodeRecordArray(modelSettingsObj, "available") ?? [];
  const available = rawAvailable
    .map(parseZcodeAvailableModel)
    .filter(Predicate.isNotUndefined);
  const currentModel = parseZcodeModelSelection(modelSettingsObj?.["current"]);
  const lastUsedModel = parseZcodeModelSelection(modelSettingsObj?.["lastUsed"]);

  const thoughtObj = zcodeRecordObject(settingsObj, "thoughtLevel");
  const modeSettingsObj = zcodeRecordObject(settingsObj, "mode");
  const permSettingsObj = zcodeRecordObject(settingsObj, "permission");
  const projectionObj = zcodeRecordObject(obj, "projection");
  const runtimeObj = zcodeRecordObject(obj, "runtime");

  const sessionMode =
    parseZcodeSessionMode(zcodeRecordString(sessionObj, "mode")) ??
    parseZcodeSessionMode(zcodeRecordString(modeSettingsObj, "current")) ??
    "build";

  const lastErrorObj = zcodeRecordObject(projectionObj, "lastError");
  const lastErrorMessage = zcodeRecordNonEmptyString(lastErrorObj, "message");
  const lastError =
    lastErrorMessage !== undefined
      ? {
          type: zcodeRecordNonEmptyString(lastErrorObj, "type"),
          code: zcodeRecordNonEmptyString(lastErrorObj, "code"),
          message: lastErrorMessage,
          detail: zcodeRecordNonEmptyString(lastErrorObj, "detail"),
        }
      : undefined;

  const rawMessages = zcodeRecordArray(obj, "messages") ?? [];
  const messages = rawMessages.filter(
    (entry): entry is ZcodeRecord => Predicate.isObject(entry) && !Array.isArray(entry),
  );
  const rawTodos = zcodeRecordArray(obj, "todos");
  const todos =
    rawTodos !== undefined
      ? rawTodos.filter(
          (entry): entry is ZcodeRecord => Predicate.isObject(entry) && !Array.isArray(entry),
        )
      : undefined;

  const pendingIds = (zcodeRecordArray(runtimeObj, "pendingRequestIds") ?? []).filter(
    Predicate.isString,
  );

  return {
    session: {
      sessionId,
      directorySessionId: zcodeRecordNonEmptyString(sessionObj, "directorySessionId"),
      workspace: { workspacePath, workspaceKey },
      parentSessionId: zcodeRecordNonEmptyString(sessionObj, "parentSessionId"),
      title: zcodeRecordString(sessionObj, "title") ?? "",
      mode: sessionMode,
      status: zcodeRecordString(sessionObj, "status") ?? "idle",
      model: parseZcodeModelSelection(sessionObj?.["model"]) ?? currentModel,
      createdAt: zcodeRecordNumber(sessionObj, "createdAt"),
      updatedAt: zcodeRecordNumber(sessionObj, "updatedAt"),
    },
    settings: {
      model: {
        current: currentModel,
        available,
        lastUsed: lastUsedModel,
      },
      thoughtLevel: {
        enabled: zcodeRecordBoolean(thoughtObj, "enabled") ?? false,
        current: zcodeRecordNonEmptyString(thoughtObj, "current"),
        defaultLevel: zcodeRecordNonEmptyString(thoughtObj, "defaultLevel"),
        available: parseZcodeReasoningLevels(thoughtObj?.["available"]),
      },
      mode: {
        current:
          parseZcodeSessionMode(zcodeRecordString(modeSettingsObj, "current")) ?? sessionMode,
      },
      ...(permSettingsObj !== undefined
        ? {
            permission: {
              mode: parseZcodeSessionMode(zcodeRecordString(permSettingsObj, "mode")),
              rulesRevision: zcodeRecordNumber(permSettingsObj, "rulesRevision"),
            },
          }
        : {}),
    },
    projection: {
      sessionId,
      status: zcodeRecordString(projectionObj, "status") ?? "idle",
      mode: parseZcodeSessionMode(zcodeRecordString(projectionObj, "mode")) ?? sessionMode,
      turnCount: zcodeRecordNumber(projectionObj, "turnCount") ?? 0,
      totalTokenCount: zcodeRecordNumber(projectionObj, "totalTokenCount") ?? 0,
      contextUsed: zcodeRecordNumber(projectionObj, "contextUsed") ?? 0,
      contextWindow: zcodeRecordNumber(projectionObj, "contextWindow") ?? 0,
      currentTurnId: zcodeRecordNonEmptyString(projectionObj, "currentTurnId"),
      ...(lastError !== undefined ? { lastError } : {}),
    },
    runtime: {
      eventSeq: zcodeRecordNumber(runtimeObj, "eventSeq") ?? 0,
      pendingRequestIds: pendingIds,
      stateRevision: zcodeRecordNumber(runtimeObj, "stateRevision") ?? 0,
    },
    messages,
    ...(todos !== undefined ? { todos } : {}),
    slashCommands: parseZcodeWorkspaceSlashCommands(obj["slashCommands"]),
    raw: obj,
  };
}

export function parseZcodeSessionEvent(raw: unknown): ZcodeSessionEventEnvelope | undefined {
  const obj = Predicate.isObject(raw) && !Array.isArray(raw) ? raw : undefined;
  if (obj === undefined) return undefined;
  const sessionId = zcodeRecordNonEmptyString(obj, "sessionId");
  const type = zcodeRecordNonEmptyString(obj, "type");
  if (sessionId === undefined || type === undefined) return undefined;
  const eventId = zcodeRecordNonEmptyString(obj, "eventId") ?? "";
  const seq = zcodeRecordNumber(obj, "seq") ?? 0;
  const turnId = zcodeRecordNonEmptyString(obj, "turnId");
  const traceId = zcodeRecordNonEmptyString(obj, "traceId");
  const timestamp = zcodeRecordNumber(obj, "timestamp");
  const rawDelivery = zcodeRecordNonEmptyString(obj, "deliveryKind");
  const deliveryKind: ZcodeDeliveryKind | undefined =
    rawDelivery === "desktop-continuous" || rawDelivery === "web-remote-replayable"
      ? rawDelivery
      : undefined;
  const payload = zcodeRecordObject(obj, "payload") ?? {};
  return {
    eventId,
    sessionId,
    ...(turnId !== undefined ? { turnId } : {}),
    seq,
    ...(traceId !== undefined ? { traceId } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(deliveryKind !== undefined ? { deliveryKind } : {}),
    type,
    payload,
  };
}

export function parseZcodeUsageDelta(raw: unknown): ZcodeUsageDeltaEvent | undefined {
  const obj = Predicate.isObject(raw) && !Array.isArray(raw) ? raw : undefined;
  if (obj === undefined || zcodeRecordString(obj, "kind") !== "usage.delta") return undefined;
  return {
    kind: "usage.delta",
    sessionId: zcodeRecordNonEmptyString(obj, "sessionId"),
    requestId: zcodeRecordNonEmptyString(obj, "requestId"),
    providerId: zcodeRecordNonEmptyString(obj, "providerId"),
    modelId: zcodeRecordNonEmptyString(obj, "modelId"),
    inputTokens: zcodeRecordNumber(obj, "inputTokens") ?? 0,
    outputTokens: zcodeRecordNumber(obj, "outputTokens") ?? 0,
    totalTokens: zcodeRecordNumber(obj, "totalTokens") ?? 0,
    reasoningTokens: zcodeRecordNumber(obj, "reasoningTokens") ?? 0,
    cacheReadTokens: zcodeRecordNumber(obj, "cacheReadTokens") ?? 0,
    cacheWriteTokens: zcodeRecordNumber(obj, "cacheWriteTokens") ?? 0,
  };
}

export function parseZcodePermissionRequest(
  raw: unknown,
): ZcodePermissionRequestParams | undefined {
  const obj = Predicate.isObject(raw) && !Array.isArray(raw) ? raw : undefined;
  if (obj === undefined) return undefined;
  const requestId = zcodeRecordNonEmptyString(obj, "requestId");
  const sessionId = zcodeRecordNonEmptyString(obj, "sessionId");
  const toolCallId = zcodeRecordNonEmptyString(obj, "toolCallId");
  const toolName = zcodeRecordNonEmptyString(obj, "toolName");
  if (
    requestId === undefined ||
    sessionId === undefined ||
    toolCallId === undefined ||
    toolName === undefined
  ) {
    return undefined;
  }
  const rawRisk = zcodeRecordNonEmptyString(obj, "riskLevel");
  const riskLevel: ZcodePermissionRequestParams["riskLevel"] =
    rawRisk === "low" || rawRisk === "medium" || rawRisk === "high" || rawRisk === "critical"
      ? rawRisk
      : "medium";
  const rawOptions = zcodeRecordArray(obj, "options") ?? [];
  const options: ZcodePermissionOption[] = [];
  for (const item of rawOptions) {
    const optObj = Predicate.isObject(item) && !Array.isArray(item) ? item : undefined;
    if (optObj === undefined) continue;
    const optionId = zcodeRecordNonEmptyString(optObj, "optionId");
    const kind = zcodeRecordNonEmptyString(optObj, "kind");
    const name = zcodeRecordNonEmptyString(optObj, "name");
    if (optionId === undefined || kind === undefined || name === undefined) continue;
    const respObj = zcodeRecordObject(optObj, "response");
    const rawDecision = zcodeRecordNonEmptyString(respObj, "decision");
    const decision =
      rawDecision === "allow" ||
      rawDecision === "deny" ||
      rawDecision === "escalate" ||
      rawDecision === "modify"
        ? rawDecision
        : undefined;
    const response: ZcodePermissionDecisionResponse | undefined =
      decision !== undefined
        ? {
            decision,
            ...(zcodeRecordString(respObj, "reason") !== undefined
              ? { reason: zcodeRecordString(respObj, "reason") }
              : {}),
            ...(respObj?.["modifiedInput"] !== undefined
              ? { modifiedInput: respObj["modifiedInput"] }
              : {}),
            ...(Array.isArray(respObj?.["permissionUpdates"])
              ? {
                  permissionUpdates: respObj[
                    "permissionUpdates"
                  ] as ZcodePermissionDecisionResponse["permissionUpdates"],
                }
              : {}),
          }
        : undefined;
    options.push({
      optionId,
      kind,
      name,
      description: zcodeRecordNonEmptyString(optObj, "description"),
      ...(response !== undefined ? { response } : {}),
    });
  }
  return {
    requestId,
    sessionId,
    turnId: zcodeRecordNonEmptyString(obj, "turnId"),
    toolCallId,
    toolName,
    reason: zcodeRecordString(obj, "reason") ?? "",
    riskLevel,
    input: obj["input"],
    origin: zcodeRecordObject(obj, "origin"),
    options,
  };
}

export function parseZcodeUserInputRequest(raw: unknown): ZcodeUserInputRequestParams | undefined {
  const obj = Predicate.isObject(raw) && !Array.isArray(raw) ? raw : undefined;
  if (obj === undefined) return undefined;
  const requestId = zcodeRecordNonEmptyString(obj, "requestId");
  const sessionId = zcodeRecordNonEmptyString(obj, "sessionId");
  if (requestId === undefined || sessionId === undefined) return undefined;

  const rawQuestions = zcodeRecordArray(obj, "questions");
  const questions: ZcodeUserInputQuestion[] | undefined =
    rawQuestions !== undefined
      ? rawQuestions
          .map((item): ZcodeUserInputQuestion | undefined => {
            const qObj = Predicate.isObject(item) && !Array.isArray(item) ? item : undefined;
            if (qObj === undefined) return undefined;
            const question = zcodeRecordNonEmptyString(qObj, "question");
            if (question === undefined) return undefined;
            const header = zcodeRecordString(qObj, "header") ?? "";
            const rawOpts = zcodeRecordArray(qObj, "options") ?? [];
            const options: ZcodeUserInputQuestionOption[] = [];
            for (const opt of rawOpts) {
              const optObj = Predicate.isObject(opt) && !Array.isArray(opt) ? opt : undefined;
              if (optObj === undefined) continue;
              const value = zcodeRecordNonEmptyString(optObj, "value");
              const label = zcodeRecordNonEmptyString(optObj, "label") ?? value;
              if (value === undefined || label === undefined) continue;
              options.push({
                value,
                label,
                description: zcodeRecordNonEmptyString(optObj, "description"),
                preview: zcodeRecordNonEmptyString(optObj, "preview"),
              });
            }
            return {
              question,
              header,
              options,
              multiSelect: zcodeRecordBoolean(qObj, "multiSelect"),
            };
          })
          .filter(Predicate.isNotUndefined)
      : undefined;

  return {
    requestId,
    sessionId,
    turnId: zcodeRecordNonEmptyString(obj, "turnId"),
    toolCallId: zcodeRecordNonEmptyString(obj, "toolCallId"),
    toolName: zcodeRecordNonEmptyString(obj, "toolName"),
    prompt: zcodeRecordString(obj, "prompt"),
    ...(questions !== undefined ? { questions } : {}),
    input: obj["input"],
    origin: zcodeRecordObject(obj, "origin"),
    schema: obj["schema"],
  };
}

export function parseZcodeProviderRuntimeHeadersRequest(
  raw: unknown,
): ZcodeProviderRuntimeHeadersRequestParams | undefined {
  const obj = Predicate.isObject(raw) && !Array.isArray(raw) ? raw : undefined;
  if (obj === undefined) return undefined;
  const requestId = zcodeRecordNonEmptyString(obj, "requestId");
  const sessionId = zcodeRecordNonEmptyString(obj, "sessionId") ?? "";
  const providerId = zcodeRecordNonEmptyString(obj, "providerId");
  if (requestId === undefined || providerId === undefined) return undefined;
  const wsObj = zcodeRecordObject(obj, "workspace");
  const workspacePath = zcodeRecordNonEmptyString(wsObj, "workspacePath");
  const accountAccessObj = zcodeRecordObject(obj, "accountAccess");
  return {
    requestId,
    sessionId,
    turnId: zcodeRecordNonEmptyString(obj, "turnId"),
    ...(workspacePath !== undefined
      ? {
          workspace: {
            workspacePath,
            workspaceKey: zcodeRecordNonEmptyString(wsObj, "workspaceKey") ?? workspacePath,
          },
        }
      : {}),
    modelSelection: parseZcodeModelSelection(obj["modelSelection"]),
    providerId,
    ...(accountAccessObj !== undefined
      ? {
          accountAccess: {
            type: zcodeRecordString(accountAccessObj, "type") ?? "zhipu-account",
            accountType: zcodeRecordNonEmptyString(accountAccessObj, "accountType"),
            mode: zcodeRecordNonEmptyString(accountAccessObj, "mode"),
            entitled: zcodeRecordBoolean(accountAccessObj, "entitled"),
          },
        }
      : {}),
    reason: zcodeRecordNonEmptyString(obj, "reason"),
  };
}

export interface ZcodePromptJsonResult {
  readonly sessionId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly response?: string | undefined;
}

/** Parses `zcode --prompt ... --json` stdout into a structured reply. */
export function parseZcodePromptJsonOutput(stdout: string): ZcodePromptJsonResult | undefined {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return undefined;
  const direct = parseZcodeJsonRecord(trimmed);
  const record =
    direct ??
    trimmed
      .split(/\r?\n/)
      .toReversed()
      .map((line) => parseZcodeJsonRecord(line.trim()))
      .find((candidate) => candidate !== undefined && "response" in candidate);
  if (record === undefined) return undefined;
  return {
    sessionId: zcodeRecordNonEmptyString(record, "sessionId"),
    turnId: zcodeRecordNonEmptyString(record, "turnId"),
    response: zcodeRecordString(record, "response"),
  };
}
