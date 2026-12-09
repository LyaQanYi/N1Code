import {
  trimUnescapedCliArgEdges,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { COMPACT_SLASH_COMMAND } from "@t3tools/provider-core/server/snapshotProbe";
import { clampPercent, makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import {
  MAX_TOOL_OUTPUT_IMAGES,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import type { QoderAuthPayload } from "../settings.ts";

export const QODER_DAEMON_PROTOCOL_VERSION = 2;
export const QODER_SDK_VERSION = "1.0.61";
export const QODER_DAEMON_ENV_VAR = "QODER_AGENT_SDK_DAEMON";
export const QODER_DAEMON_CAPABILITIES = ["multi_session_v2", "daemon_queries_v1"] as const;

export const MAX_QODER_RECORD_CHARS =
  2 * MAX_TOOL_OUTPUT_IMAGES * MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 8 * 1024 * 1024;

export type QoderRecord = Record<string, unknown>;

export function qoderRecordField(input: unknown, key: string): unknown {
  return Predicate.isObject(input) ? input[key] : undefined;
}

export function qoderRecordString(input: unknown, key: string): string | undefined {
  const value = qoderRecordField(input, key);
  return Predicate.isString(value) ? value : undefined;
}

export function qoderRecordNonEmptyString(input: unknown, key: string): string | undefined {
  const value = qoderRecordString(input, key);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function qoderRecordNumber(input: unknown, key: string): number | undefined {
  const value = qoderRecordField(input, key);
  return Predicate.isNumber(value) && Number.isFinite(value) ? value : undefined;
}

export function qoderRecordBoolean(input: unknown, key: string): boolean | undefined {
  const value = qoderRecordField(input, key);
  return Predicate.isBoolean(value) ? value : undefined;
}

export function qoderRecordArray(input: unknown, key: string): ReadonlyArray<unknown> | undefined {
  const value = qoderRecordField(input, key);
  return Array.isArray(value) ? value : undefined;
}

export function qoderRecordObject(input: unknown, key: string): QoderRecord | undefined {
  const value = qoderRecordField(input, key);
  return Predicate.isObject(value) && !Array.isArray(value) ? value : undefined;
}

// ── NDJSON framing & JSON line codec ──────────────────────────────────────────

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const decodeJsonLine = Schema.decodeSync(UnknownFromJsonString);
const encodeJsonLine = Schema.encodeSync(UnknownFromJsonString);

export function encodeQoderJsonLine(record: QoderRecord): string {
  return encodeJsonLine(record);
}

export function parseQoderJsonRecord(line: string): QoderRecord | undefined {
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
  maxRecordChars: number = MAX_QODER_RECORD_CHARS,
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

// ── Permission mode & RuntimeMode bidirectional mapping ───────────────────────

/** CLI `--permission-mode` flag values (snake_case). */
export const QODER_CLI_PERMISSION_MODES = [
  "default",
  "accept_edits",
  "bypass_permissions",
  "dont_ask",
  "auto",
] as const;
export type QoderCliPermissionMode = (typeof QODER_CLI_PERMISSION_MODES)[number];

/** SDK control protocol `set_permission_mode` values (camelCase). */
export const QODER_SDK_PERMISSION_MODES = [
  "default",
  "acceptEdits",
  "bypassPermissions",
  "yolo",
  "plan",
  "dontAsk",
  "auto",
] as const;
export type QoderSdkPermissionMode = (typeof QODER_SDK_PERMISSION_MODES)[number];

export function runtimeModeToQoderCliPermissionMode(
  runtimeMode: RuntimeMode,
): QoderCliPermissionMode {
  switch (runtimeMode) {
    case "approval-required":
      return "default";
    case "auto-accept-edits":
      return "accept_edits";
    case "auto":
      return "auto";
    case "full-access":
      return "bypass_permissions";
  }
}

export function runtimeModeToQoderSdkPermissionMode(
  runtimeMode: RuntimeMode,
  interactionMode?: ProviderInteractionMode,
): QoderSdkPermissionMode {
  if (interactionMode === "plan") {
    return "plan";
  }
  switch (runtimeMode) {
    case "approval-required":
      return "default";
    case "auto-accept-edits":
      return "acceptEdits";
    case "auto":
      return "auto";
    case "full-access":
      return "bypassPermissions";
  }
}

export function qoderCliToSdkPermissionMode(mode: QoderCliPermissionMode): QoderSdkPermissionMode {
  switch (mode) {
    case "default":
      return "default";
    case "accept_edits":
      return "acceptEdits";
    case "bypass_permissions":
      return "bypassPermissions";
    case "dont_ask":
      return "dontAsk";
    case "auto":
      return "auto";
  }
}

export function qoderSdkToCliPermissionMode(mode: QoderSdkPermissionMode): QoderCliPermissionMode {
  switch (mode) {
    case "default":
    case "plan":
      return "default";
    case "acceptEdits":
      return "accept_edits";
    case "bypassPermissions":
    case "yolo":
      return "bypass_permissions";
    case "dontAsk":
      return "dont_ask";
    case "auto":
      return "auto";
  }
}

export function parseQoderSdkPermissionMode(
  raw: string | undefined,
): QoderSdkPermissionMode | undefined {
  switch (raw?.trim()) {
    case "default":
      return "default";
    case "acceptEdits":
    case "accept_edits":
      return "acceptEdits";
    case "bypassPermissions":
    case "bypass_permissions":
      return "bypassPermissions";
    case "yolo":
      return "yolo";
    case "plan":
      return "plan";
    case "dontAsk":
    case "dont_ask":
      return "dontAsk";
    case "auto":
      return "auto";
    default:
      return undefined;
  }
}

export function qoderPermissionModeToRuntimeMode(mode: string | undefined): RuntimeMode {
  const normalized = parseQoderSdkPermissionMode(mode);
  switch (normalized) {
    case "bypassPermissions":
    case "yolo":
      return "full-access";
    case "acceptEdits":
      return "auto-accept-edits";
    case "auto":
      return "auto";
    case "default":
    case "plan":
    case "dontAsk":
    case undefined:
      return "approval-required";
  }
}

// ── Launch arguments & worker_args construction ───────────────────────────────

const RESERVED_QODER_LAUNCH_ARGUMENTS = new Set([
  "--sdk",
  "--print",
  "-p",
  "--prompt-interactive",
  "-i",
  "--input-format",
  "--output-format",
  "-o",
  "--include-partial-messages",
  "--permission-prompt-tool",
  "--version",
  "-v",
  "--help",
  "-h",
  "--list-models",
  "--list-sessions",
  "--delete-session",
  "--resume",
  "-r",
  "--continue",
  "-c",
  "--fork-session",
  "--session-id",
  "--no-session-persistence",
]);

const QODER_ARGUMENTS_WITH_VALUES = new Set([
  "-m",
  "--model",
  "--reasoning-effort",
  "--thinking",
  "--thinking-budget",
  "--context-window",
  "-w",
  "--cwd",
  "--config-dir",
  "--permission-mode",
  "--allowed-mcp-server-names",
  "--tools",
  "--allowed-tools",
  "--disallowed-tools",
  "--attachment",
  "--plugin-dir",
  "-n",
  "--name",
  "--add-dir",
  "--max-output-tokens",
  "--agent",
  "--agents",
  "--append-system-prompt",
  "--system-prompt",
  "--output-style",
  "--max-model-request-retries",
  "--mcp-config",
  "--setting-sources",
  "--settings",
]);

const QODER_ARGUMENTS_WITHOUT_VALUES = new Set([
  "-d",
  "--debug",
  "--dangerously-skip-permissions",
  "--strict-mcp-config",
]);

export type QoderLaunchArgsResolution =
  | { readonly ok: true; readonly args: ReadonlyArray<string> }
  | { readonly ok: false; readonly message: string };

function reservedQoderArgument(arg: string): string | undefined {
  for (const reserved of RESERVED_QODER_LAUNCH_ARGUMENTS) {
    if (arg === reserved || (reserved.startsWith("--") && arg.startsWith(`${reserved}=`))) {
      return reserved;
    }
  }
  return undefined;
}

export function resolveQoderLaunchArgs(launchArgs: string): QoderLaunchArgsResolution {
  const args = tokenizeCliArgs(trimUnescapedCliArgEdges(launchArgs));
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    const reserved = reservedQoderArgument(arg);
    if (reserved !== undefined) {
      return {
        ok: false,
        message: `Qoder launch argument '${reserved}' is controlled by N1 Code and cannot be overridden.`,
      };
    }
    if (arg === "--") {
      return {
        ok: false,
        message: "Qoder launch arguments cannot include positional prompts.",
      };
    }
    const equalsIndex = arg.indexOf("=");
    if (equalsIndex > 0 && arg.startsWith("--")) {
      const flag = arg.slice(0, equalsIndex);
      if (reservedQoderArgument(flag) !== undefined) {
        return {
          ok: false,
          message: `Qoder launch argument '${flag}' is controlled by N1 Code and cannot be overridden.`,
        };
      }
      continue;
    }
    if (QODER_ARGUMENTS_WITH_VALUES.has(arg)) {
      if (args[index + 1] === undefined) {
        return { ok: false, message: `Qoder launch argument '${arg}' requires a value.` };
      }
      index += 1;
      continue;
    }
    if (QODER_ARGUMENTS_WITHOUT_VALUES.has(arg)) {
      continue;
    }
    if (arg.startsWith("--")) {
      if (args[index + 1] !== undefined && !args[index + 1]!.startsWith("-")) {
        index += 1;
      }
      continue;
    }
    if (arg.startsWith("-")) {
      return {
        ok: false,
        message: `Qoder launch argument '${arg}' is not supported by N1 Code.`,
      };
    }
    return {
      ok: false,
      message: `Qoder launch arguments cannot include positional prompt '${arg}'.`,
    };
  }
  return { ok: true, args };
}

export interface QoderSessionWorkerArgsOptions {
  readonly model?: string | undefined;
  readonly permissionMode?: QoderCliPermissionMode | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly contextWindow?: number | string | undefined;
  readonly resumeSessionId?: string | undefined;
  readonly forkSession?: boolean | undefined;
  readonly noSessionPersistence?: boolean | undefined;
  readonly disableTools?: boolean | undefined;
  readonly includePartialMessages?: boolean | undefined;
  readonly permissionPromptToolStdio?: boolean | undefined;
  readonly configDir?: string | undefined;
  readonly addDirs?: ReadonlyArray<string> | undefined;
  readonly mcpConfig?: string | undefined;
  readonly extraArgs?: ReadonlyArray<string> | undefined;
}

export function buildQoderSessionWorkerArgs(
  options: QoderSessionWorkerArgsOptions = {},
): ReadonlyArray<string> {
  const args: string[] = [
    "--print",
    "--output-format",
    "stream-json",
    "--input-format",
    "stream-json",
  ];
  if (options.includePartialMessages !== false) {
    args.push("--include-partial-messages");
  }
  if (options.permissionPromptToolStdio === true) {
    args.push("--permission-prompt-tool", "stdio");
  }
  if (options.permissionMode !== undefined) {
    args.push("--permission-mode", options.permissionMode);
  }
  const model = options.model?.trim();
  if (model) {
    args.push("--model", model);
  }
  const reasoningEffort = options.reasoningEffort?.trim();
  if (reasoningEffort) {
    args.push("--reasoning-effort", reasoningEffort);
  }
  if (options.contextWindow !== undefined) {
    const contextWindow = String(options.contextWindow).trim();
    if (contextWindow.length > 0) {
      args.push("--context-window", contextWindow);
    }
  }
  if (options.noSessionPersistence === true) {
    args.push("--no-session-persistence");
  }
  if (options.disableTools === true) {
    args.push("--tools", "");
  }
  const resumeSessionId = options.resumeSessionId?.trim();
  if (resumeSessionId) {
    args.push("--resume", resumeSessionId);
  }
  if (options.forkSession === true) {
    args.push("--fork-session");
  }
  const configDir = options.configDir?.trim();
  if (configDir) {
    args.push("--config-dir", configDir);
  }
  if (options.addDirs) {
    for (const dir of options.addDirs) {
      const trimmed = dir.trim();
      if (trimmed.length > 0) {
        args.push("--add-dir", trimmed);
      }
    }
  }
  const mcpConfig = options.mcpConfig?.trim();
  if (mcpConfig) {
    args.push("--mcp-config", mcpConfig);
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  return args;
}

// ── Control protocol envelopes & payload builders ─────────────────────────────

export interface QoderControlRequestEnvelope extends QoderRecord {
  readonly type: "control_request";
  readonly request_id: string;
  readonly session_id?: string;
  readonly request: QoderRecord;
}

export interface QoderControlSuccessResponseEnvelope extends QoderRecord {
  readonly type: "control_response";
  readonly session_id?: string;
  readonly response: {
    readonly subtype: "success";
    readonly request_id: string;
    readonly response?: unknown;
  };
}

export interface QoderControlErrorResponseEnvelope extends QoderRecord {
  readonly type: "control_response";
  readonly session_id?: string;
  readonly response: {
    readonly subtype: "error";
    readonly request_id: string;
    readonly error: string;
    readonly code?: string;
  };
}

export type QoderControlResponseEnvelope =
  | QoderControlSuccessResponseEnvelope
  | QoderControlErrorResponseEnvelope;

export function buildControlRequestEnvelope(input: {
  readonly requestId: string;
  readonly sessionId?: string | undefined;
  readonly request: QoderRecord;
}): QoderControlRequestEnvelope {
  return {
    type: "control_request",
    request_id: input.requestId,
    ...(input.sessionId !== undefined ? { session_id: input.sessionId } : {}),
    request: input.request,
  };
}

export function buildControlSuccessResponseEnvelope(input: {
  readonly requestId: string;
  readonly sessionId?: string | undefined;
  readonly response?: unknown;
}): QoderControlSuccessResponseEnvelope {
  return {
    type: "control_response",
    ...(input.sessionId !== undefined ? { session_id: input.sessionId } : {}),
    response: {
      subtype: "success",
      request_id: input.requestId,
      ...(input.response !== undefined ? { response: input.response } : {}),
    },
  };
}

export function buildControlErrorResponseEnvelope(input: {
  readonly requestId: string;
  readonly sessionId?: string | undefined;
  readonly error: string;
  readonly code?: string | undefined;
}): QoderControlErrorResponseEnvelope {
  return {
    type: "control_response",
    ...(input.sessionId !== undefined ? { session_id: input.sessionId } : {}),
    response: {
      subtype: "error",
      request_id: input.requestId,
      error: input.error,
      ...(input.code !== undefined ? { code: input.code } : {}),
    },
  };
}

export function buildDaemonInitializeRequest(auth: QoderAuthPayload): QoderRecord {
  return {
    type: "daemon.initialize",
    daemon_protocol_version: QODER_DAEMON_PROTOCOL_VERSION,
    sdk_version: QODER_SDK_VERSION,
    capabilities: [...QODER_DAEMON_CAPABILITIES],
    auth,
  };
}

export function buildDaemonOpenSessionRequest(input: {
  readonly cwd: string;
  readonly workerArgs: ReadonlyArray<string>;
  readonly configDir?: string | undefined;
}): QoderRecord {
  const configDir = input.configDir?.trim();
  return {
    type: "daemon.open_session",
    cwd: input.cwd,
    worker_args: [...input.workerArgs],
    ...(configDir ? { config_dir: configDir } : {}),
  };
}

export interface QoderSessionInitializeRequestOptions {
  readonly supportsAvailableModelsUpdate?: boolean | undefined;
  readonly supportsCommandsChanged?: boolean | undefined;
  readonly includeShellProgress?: boolean | undefined;
}

export function buildSessionInitializeRequest(
  options: QoderSessionInitializeRequestOptions = {},
): QoderRecord {
  return {
    type: "initialize",
    supportsAvailableModelsUpdate: options.supportsAvailableModelsUpdate ?? true,
    supportsCommandsChanged: options.supportsCommandsChanged ?? true,
    includeShellProgress: options.includeShellProgress ?? true,
  };
}

export type QoderUserContent = string | ReadonlyArray<QoderRecord>;

export function buildUserMessageFrame(input: {
  readonly sessionId: string;
  readonly content: QoderUserContent;
  readonly priority?: "next" | "now" | "later" | undefined;
  readonly uuid?: string | undefined;
}): QoderRecord {
  return {
    type: "user",
    session_id: input.sessionId,
    message: {
      role: "user",
      content: input.content,
    },
    ...(input.priority !== undefined ? { priority: input.priority } : {}),
    ...(input.uuid !== undefined ? { uuid: input.uuid } : {}),
  };
}

export type QoderPermissionScope = "once" | "session" | "persist";

export type QoderPermissionResponsePayload =
  | {
      readonly behavior: "allow";
      readonly updatedInput?: QoderRecord | undefined;
      readonly updatedPermissions?: ReadonlyArray<unknown> | undefined;
      readonly permissionScope?: QoderPermissionScope | undefined;
      readonly toolUseID?: string | undefined;
    }
  | {
      readonly behavior: "deny";
      readonly message: string;
      readonly interrupt?: boolean | undefined;
      readonly toolUseID?: string | undefined;
    };

// ── Incoming frame parsers ────────────────────────────────────────────────────

export interface QoderControlResponseParsed {
  readonly requestId: string;
  readonly sessionId?: string | undefined;
  readonly subtype: "success" | "error";
  readonly response?: unknown;
  readonly error?: string | undefined;
  readonly code?: string | undefined;
  readonly raw: QoderRecord;
}

export function parseControlResponse(record: QoderRecord): QoderControlResponseParsed | undefined {
  if (record["type"] !== "control_response") return undefined;
  const body = qoderRecordObject(record, "response");
  if (body === undefined) return undefined;
  const requestId =
    qoderRecordNonEmptyString(body, "request_id") ??
    qoderRecordNonEmptyString(record, "request_id");
  if (requestId === undefined) return undefined;
  const subtype = qoderRecordString(body, "subtype");
  if (subtype !== "success" && subtype !== "error") return undefined;
  const sessionId = extractSessionIdFromRecord(record);
  if (subtype === "success") {
    return {
      requestId,
      ...(sessionId !== undefined ? { sessionId } : {}),
      subtype: "success",
      response: body["response"],
      raw: record,
    };
  }
  const error =
    qoderRecordNonEmptyString(body, "error") ??
    qoderRecordNonEmptyString(body, "message") ??
    "Unknown daemon control error";
  const code = qoderRecordNonEmptyString(body, "code");
  return {
    requestId,
    ...(sessionId !== undefined ? { sessionId } : {}),
    subtype: "error",
    error,
    ...(code !== undefined ? { code } : {}),
    raw: record,
  };
}

export function extractSessionIdFromRecord(record: QoderRecord): string | undefined {
  const direct = qoderRecordNonEmptyString(record, "session_id");
  if (direct !== undefined) return direct;
  const response = qoderRecordObject(record, "response");
  if (response === undefined) return undefined;
  const nestedDirect = qoderRecordNonEmptyString(response, "session_id");
  if (nestedDirect !== undefined) return nestedDirect;
  const nestedPayload = qoderRecordObject(response, "response");
  return nestedPayload !== undefined
    ? qoderRecordNonEmptyString(nestedPayload, "session_id")
    : undefined;
}

export interface QoderIncomingControlRequest {
  readonly requestId: string;
  readonly sessionId?: string | undefined;
  readonly subtype: string;
  readonly request: QoderRecord;
  readonly raw: QoderRecord;
}

export function parseIncomingControlRequest(
  record: QoderRecord,
): QoderIncomingControlRequest | undefined {
  if (record["type"] !== "control_request") return undefined;
  const requestId = qoderRecordNonEmptyString(record, "request_id");
  const request = qoderRecordObject(record, "request");
  if (requestId === undefined || request === undefined) return undefined;
  const subtype =
    qoderRecordNonEmptyString(request, "subtype") ?? qoderRecordNonEmptyString(request, "type");
  if (subtype === undefined) return undefined;
  const sessionId = qoderRecordNonEmptyString(record, "session_id");
  return {
    requestId,
    ...(sessionId !== undefined ? { sessionId } : {}),
    subtype,
    request,
    raw: record,
  };
}

export interface QoderCanUseToolRequest {
  readonly requestId: string;
  readonly sessionId?: string | undefined;
  readonly toolName: string;
  readonly input: QoderRecord;
  readonly toolUseId?: string | undefined;
  readonly displayName?: string | undefined;
  readonly description?: string | undefined;
  readonly blockedPath?: string | undefined;
  readonly decisionReason?: string | undefined;
  readonly suggestions?: ReadonlyArray<unknown> | undefined;
  readonly details?: QoderRecord | undefined;
  readonly options?: ReadonlyArray<unknown> | undefined;
  readonly raw: QoderRecord;
}

export function parseCanUseToolRequest(record: QoderRecord): QoderCanUseToolRequest | undefined {
  const incoming = parseIncomingControlRequest(record);
  if (incoming === undefined || incoming.subtype !== "can_use_tool") return undefined;
  const toolName =
    qoderRecordNonEmptyString(incoming.request, "tool_name") ??
    qoderRecordNonEmptyString(incoming.request, "toolName");
  if (toolName === undefined) return undefined;
  const input = qoderRecordObject(incoming.request, "input") ?? {};
  const toolUseId =
    qoderRecordNonEmptyString(incoming.request, "tool_use_id") ??
    qoderRecordNonEmptyString(incoming.request, "toolUseID") ??
    qoderRecordNonEmptyString(incoming.request, "toolUseId");
  const displayName =
    qoderRecordNonEmptyString(incoming.request, "display_name") ??
    qoderRecordNonEmptyString(incoming.request, "displayName");
  const description = qoderRecordNonEmptyString(incoming.request, "description");
  const blockedPath =
    qoderRecordNonEmptyString(incoming.request, "blocked_path") ??
    qoderRecordNonEmptyString(incoming.request, "blockedPath");
  const decisionReason =
    qoderRecordNonEmptyString(incoming.request, "decision_reason") ??
    qoderRecordNonEmptyString(incoming.request, "decisionReason");
  const suggestions =
    qoderRecordArray(incoming.request, "permission_suggestions") ??
    qoderRecordArray(incoming.request, "suggestions");
  const details = qoderRecordObject(incoming.request, "details");
  const options = qoderRecordArray(incoming.request, "options");
  return {
    requestId: incoming.requestId,
    ...(incoming.sessionId !== undefined ? { sessionId: incoming.sessionId } : {}),
    toolName,
    input,
    ...(toolUseId !== undefined ? { toolUseId } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(blockedPath !== undefined ? { blockedPath } : {}),
    ...(decisionReason !== undefined ? { decisionReason } : {}),
    ...(suggestions !== undefined ? { suggestions } : {}),
    ...(details !== undefined ? { details } : {}),
    ...(options !== undefined ? { options } : {}),
    raw: record,
  };
}

// ── Daemon & session initialize response parsing ──────────────────────────────

export interface QoderDaemonInitializeResult {
  readonly daemonProtocolVersion: number;
  readonly daemonVersion?: string | undefined;
  readonly capabilities: ReadonlyArray<string>;
}

export function parseDaemonInitializeResponse(
  response: unknown,
): QoderDaemonInitializeResult | undefined {
  if (!Predicate.isObject(response) || Array.isArray(response)) return undefined;
  const version = qoderRecordNumber(response, "daemon_protocol_version");
  if (version === undefined) return undefined;
  const daemonVersion = qoderRecordNonEmptyString(response, "daemon_version");
  const capabilities = (qoderRecordArray(response, "capabilities") ?? []).filter(
    Predicate.isString,
  );
  return {
    daemonProtocolVersion: version,
    ...(daemonVersion !== undefined ? { daemonVersion } : {}),
    capabilities,
  };
}

export interface QoderModelInfo {
  readonly value: string;
  readonly displayName: string;
  readonly description?: string | undefined;
  readonly descriptionEn?: string | undefined;
  readonly modelId?: string | undefined;
  readonly source?: string | undefined;
  readonly isDefault?: boolean | undefined;
  readonly isEnabled?: boolean | undefined;
  readonly isFree?: boolean | undefined;
  readonly isReasoning?: boolean | undefined;
  readonly isVl?: boolean | undefined;
  readonly maxInputTokens?: number | undefined;
  readonly availableContextWindows?: ReadonlyArray<number> | undefined;
  readonly defaultContextWindow?: number | undefined;
  readonly efforts?: ReadonlyArray<string> | undefined;
  readonly defaultEffort?: string | undefined;
}

export interface QoderSessionInitializeCommand {
  readonly name: string;
  readonly description?: string | undefined;
  readonly argumentHint?: string | undefined;
}

export interface QoderSessionInitializeSkill {
  readonly name: string;
  readonly description?: string | undefined;
  readonly source?: string | undefined;
  readonly path?: string | undefined;
  readonly scope?: string | undefined;
  readonly displayName?: string | undefined;
  readonly shortDescription?: string | undefined;
}

export interface QoderSessionInitializeAgent {
  readonly name: string;
  readonly description?: string | undefined;
}

export interface QoderSessionInitializeAccount {
  readonly userId?: string | undefined;
  readonly name?: string | undefined;
  readonly email?: string | undefined;
  readonly subscriptionType?: string | undefined;
}

export interface QoderSessionInitializePermissionPolicy {
  readonly disabledModes: ReadonlyArray<string>;
  readonly disabledModeMessages: Readonly<Record<string, string>>;
}

export interface QoderSessionInitializeResult {
  readonly models: ReadonlyArray<QoderModelInfo>;
  readonly commands: ReadonlyArray<QoderSessionInitializeCommand>;
  readonly skills: ReadonlyArray<QoderSessionInitializeSkill>;
  readonly agents: ReadonlyArray<QoderSessionInitializeAgent>;
  readonly account?: QoderSessionInitializeAccount | undefined;
  readonly permissionPolicy?: QoderSessionInitializePermissionPolicy | undefined;
  readonly capabilities: ReadonlyArray<string>;
  readonly pid?: number | undefined;
  readonly raw: QoderRecord;
}

function parseQoderModelInfoEntry(entry: unknown): QoderModelInfo | undefined {
  if (!Predicate.isObject(entry) || Array.isArray(entry)) return undefined;
  const value =
    qoderRecordNonEmptyString(entry, "value") ?? qoderRecordNonEmptyString(entry, "modelId");
  if (value === undefined) return undefined;
  const displayName = qoderRecordNonEmptyString(entry, "displayName") ?? value;
  const description = qoderRecordNonEmptyString(entry, "description");
  const descriptionEn = qoderRecordNonEmptyString(entry, "descriptionEn");
  const modelId = qoderRecordNonEmptyString(entry, "modelId");
  const source = qoderRecordNonEmptyString(entry, "source");
  const isDefault = qoderRecordBoolean(entry, "isDefault");
  const isEnabled = qoderRecordBoolean(entry, "isEnabled");
  const isFree = qoderRecordBoolean(entry, "isFree");
  const isReasoning = qoderRecordBoolean(entry, "isReasoning");
  const isVl = qoderRecordBoolean(entry, "isVl");
  const maxInputTokens = qoderRecordNumber(entry, "maxInputTokens");
  const rawWindows = qoderRecordArray(entry, "availableContextWindows");
  const availableContextWindows = rawWindows
    ?.filter((item): item is number => Predicate.isNumber(item) && Number.isFinite(item) && item > 0);
  const defaultContextWindow = qoderRecordNumber(entry, "defaultContextWindow");
  const rawEfforts = qoderRecordArray(entry, "efforts");
  const efforts = rawEfforts
    ?.filter((item): item is string => Predicate.isString(item) && item.trim().length > 0)
    .map((item) => item.trim());
  const defaultEffort = qoderRecordNonEmptyString(entry, "defaultEffort");
  return {
    value,
    displayName,
    ...(description !== undefined ? { description } : {}),
    ...(descriptionEn !== undefined ? { descriptionEn } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(isDefault !== undefined ? { isDefault } : {}),
    ...(isEnabled !== undefined ? { isEnabled } : {}),
    ...(isFree !== undefined ? { isFree } : {}),
    ...(isReasoning !== undefined ? { isReasoning } : {}),
    ...(isVl !== undefined ? { isVl } : {}),
    ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
    ...(availableContextWindows !== undefined && availableContextWindows.length > 0
      ? { availableContextWindows }
      : {}),
    ...(defaultContextWindow !== undefined ? { defaultContextWindow } : {}),
    ...(efforts !== undefined && efforts.length > 0 ? { efforts } : {}),
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
  };
}

export function parseQoderModelsArray(rawModels: unknown): ReadonlyArray<QoderModelInfo> {
  if (!Array.isArray(rawModels)) return [];
  const models: QoderModelInfo[] = [];
  for (const entry of rawModels) {
    const parsed = parseQoderModelInfoEntry(entry);
    if (parsed !== undefined) models.push(parsed);
  }
  return models;
}

export function parseSessionInitializeResponse(data: unknown): QoderSessionInitializeResult {
  const record: QoderRecord =
    Predicate.isObject(data) && !Array.isArray(data) ? data : {};
  const models = parseQoderModelsArray(record["models"]);

  const commands: QoderSessionInitializeCommand[] = [];
  for (const entry of qoderRecordArray(record, "commands") ?? []) {
    const name = qoderRecordNonEmptyString(entry, "name");
    if (name === undefined) continue;
    const description = qoderRecordNonEmptyString(entry, "description");
    const argumentHint = qoderRecordNonEmptyString(entry, "argumentHint");
    commands.push({
      name,
      ...(description !== undefined ? { description } : {}),
      ...(argumentHint !== undefined ? { argumentHint } : {}),
    });
  }

  const skills: QoderSessionInitializeSkill[] = [];
  for (const entry of qoderRecordArray(record, "skills") ?? []) {
    const name = qoderRecordNonEmptyString(entry, "name");
    if (name === undefined) continue;
    const description = qoderRecordNonEmptyString(entry, "description");
    const source = qoderRecordNonEmptyString(entry, "source");
    const path = qoderRecordNonEmptyString(entry, "path");
    const scope = qoderRecordNonEmptyString(entry, "scope");
    const displayName = qoderRecordNonEmptyString(entry, "displayName");
    const shortDescription = qoderRecordNonEmptyString(entry, "shortDescription");
    skills.push({
      name,
      ...(description !== undefined ? { description } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(path !== undefined ? { path } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(displayName !== undefined ? { displayName } : {}),
      ...(shortDescription !== undefined ? { shortDescription } : {}),
    });
  }

  const agents: QoderSessionInitializeAgent[] = [];
  for (const entry of qoderRecordArray(record, "agents") ?? []) {
    const name = qoderRecordNonEmptyString(entry, "name");
    if (name === undefined) continue;
    const description = qoderRecordNonEmptyString(entry, "description");
    agents.push({
      name,
      ...(description !== undefined ? { description } : {}),
    });
  }

  const rawAccount = qoderRecordObject(record, "account");
  const account: QoderSessionInitializeAccount | undefined =
    rawAccount === undefined
      ? undefined
      : {
          ...(qoderRecordNonEmptyString(rawAccount, "userId") !== undefined
            ? { userId: qoderRecordNonEmptyString(rawAccount, "userId") }
            : {}),
          ...(qoderRecordNonEmptyString(rawAccount, "name") !== undefined
            ? { name: qoderRecordNonEmptyString(rawAccount, "name") }
            : {}),
          ...(qoderRecordNonEmptyString(rawAccount, "email") !== undefined
            ? { email: qoderRecordNonEmptyString(rawAccount, "email") }
            : {}),
          ...(qoderRecordNonEmptyString(rawAccount, "subscriptionType") !== undefined
            ? { subscriptionType: qoderRecordNonEmptyString(rawAccount, "subscriptionType") }
            : {}),
        };

  const rawPolicy = qoderRecordObject(record, "permissionPolicy");
  let permissionPolicy: QoderSessionInitializePermissionPolicy | undefined;
  if (rawPolicy !== undefined) {
    const disabledModes = (qoderRecordArray(rawPolicy, "disabledModes") ?? []).filter(
      Predicate.isString,
    );
    const rawMessages = qoderRecordObject(rawPolicy, "disabledModeMessages");
    const disabledModeMessages: Record<string, string> = {};
    if (rawMessages !== undefined) {
      for (const [key, value] of Object.entries(rawMessages)) {
        if (Predicate.isString(value) && value.trim().length > 0) {
          disabledModeMessages[key] = value.trim();
        }
      }
    }
    permissionPolicy = { disabledModes, disabledModeMessages };
  }

  const capabilities = (qoderRecordArray(record, "capabilities") ?? []).filter(Predicate.isString);
  const pid = qoderRecordNumber(record, "pid");

  return {
    models,
    commands,
    skills,
    agents,
    ...(account !== undefined ? { account } : {}),
    ...(permissionPolicy !== undefined ? { permissionPolicy } : {}),
    capabilities,
    ...(pid !== undefined ? { pid } : {}),
    raw: record,
  };
}

// ── Slash command & skill projection ──────────────────────────────────────────

export interface QoderDiscoveredCommands {
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
}

function normalizeQoderSkillScope(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "built-in" || lower === "builtin" || lower === "system") return "builtin";
  if (lower === "user" || lower === "global" || lower === "personal") return "user";
  if (lower === "project" || lower === "workspace" || lower === "local") return "project";
  return raw.trim() || undefined;
}

export function withQoderBuiltinSlashCommands(
  commands: ReadonlyArray<ServerProviderSlashCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  if (commands.some((command) => command.name === COMPACT_SLASH_COMMAND.name)) {
    return commands;
  }
  return [COMPACT_SLASH_COMMAND, ...commands];
}

export function parseQoderDiscoveredCommands(
  initialized: Pick<QoderSessionInitializeResult, "commands" | "skills">,
): QoderDiscoveredCommands {
  const seenSkills = new Set<string>();
  const skills: ServerProviderSkill[] = [];
  for (const skill of initialized.skills) {
    const name = skill.name.trim();
    if (name.length === 0 || seenSkills.has(name)) continue;
    seenSkills.add(name);
    const scope = normalizeQoderSkillScope(skill.scope ?? skill.source);
    const path = skill.path?.trim() || `qoder:skill:${scope ?? "default"}:${name}`;
    skills.push({
      name,
      path,
      enabled: true,
      ...(skill.description ? { description: skill.description } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(skill.displayName ? { displayName: skill.displayName } : {}),
      ...(skill.shortDescription ? { shortDescription: skill.shortDescription } : {}),
    });
  }

  const seenCommands = new Set<string>();
  const slashCommands: ServerProviderSlashCommand[] = [];
  for (const command of initialized.commands) {
    const name = command.name.trim().replace(/^\/+/, "");
    if (name.length === 0 || seenCommands.has(name)) continue;
    seenCommands.add(name);
    slashCommands.push({
      name,
      ...(command.description ? { description: command.description } : {}),
      ...(command.argumentHint ? { input: { hint: command.argumentHint } } : {}),
    });
  }

  return {
    slashCommands: withQoderBuiltinSlashCommands(slashCommands),
    skills,
  };
}

// ── CLI status -o json & --print -o json parsers ──────────────────────────────

export interface QoderCliStatusOutput {
  readonly loggedIn: boolean;
  readonly version?: string | undefined;
  readonly username?: string | undefined;
  readonly email?: string | undefined;
  readonly userType?: string | undefined;
  readonly authSource?: string | undefined;
  readonly loginMethod?: string | undefined;
  readonly accountType?: string | undefined;
}

export function parseQoderStatusJson(stdout: string): QoderCliStatusOutput | undefined {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return undefined;
  const parsed = parseQoderJsonRecord(trimmed);
  if (parsed === undefined) return undefined;
  const loggedIn = qoderRecordBoolean(parsed, "logged_in");
  if (loggedIn === undefined) return undefined;
  const version = qoderRecordNonEmptyString(parsed, "version");
  const username = qoderRecordNonEmptyString(parsed, "username");
  const email = qoderRecordNonEmptyString(parsed, "email");
  const userType = qoderRecordNonEmptyString(parsed, "user_type");
  const authSource = qoderRecordNonEmptyString(parsed, "auth_source");
  const loginMethod = qoderRecordNonEmptyString(parsed, "login_method");
  const accountType = qoderRecordNonEmptyString(parsed, "account_type");
  return {
    loggedIn,
    ...(version !== undefined ? { version } : {}),
    ...(username !== undefined ? { username } : {}),
    ...(email !== undefined ? { email } : {}),
    ...(userType !== undefined ? { userType } : {}),
    ...(authSource !== undefined ? { authSource } : {}),
    ...(loginMethod !== undefined ? { loginMethod } : {}),
    ...(accountType !== undefined ? { accountType } : {}),
  };
}

export interface QoderPrintJsonResult {
  readonly result?: string | undefined;
  readonly isError: boolean;
  readonly subtype?: string | undefined;
  readonly errors?: ReadonlyArray<string> | undefined;
  readonly stopReason?: string | undefined;
  readonly sessionId?: string | undefined;
}

function decodePrintResultRecord(record: QoderRecord): QoderPrintJsonResult | undefined {
  const type = qoderRecordString(record, "type");
  if (type !== "result" && qoderRecordString(record, "result") === undefined) {
    return undefined;
  }
  const result = qoderRecordString(record, "result");
  const isError =
    qoderRecordBoolean(record, "is_error") === true ||
    (qoderRecordString(record, "subtype")?.startsWith("error") ?? false);
  const subtype = qoderRecordNonEmptyString(record, "subtype");
  const rawErrors = qoderRecordArray(record, "errors");
  const errors = rawErrors?.filter(Predicate.isString);
  const stopReason = qoderRecordNonEmptyString(record, "stop_reason");
  const sessionId = qoderRecordNonEmptyString(record, "session_id");
  return {
    ...(result !== undefined ? { result } : {}),
    isError,
    ...(subtype !== undefined ? { subtype } : {}),
    ...(errors !== undefined && errors.length > 0 ? { errors } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
  };
}

export function parseQoderPrintJsonResult(stdout: string): QoderPrintJsonResult | undefined {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return undefined;
  const direct = parseQoderJsonRecord(trimmed);
  if (direct !== undefined) {
    const decoded = decodePrintResultRecord(direct);
    if (decoded !== undefined) return decoded;
  }
  // Fallback: scan NDJSON lines from the end in case preamble lines preceded the result frame.
  const lines = trimmed.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line) continue;
    const record = parseQoderJsonRecord(line);
    if (record === undefined) continue;
    const decoded = decodePrintResultRecord(record);
    if (decoded !== undefined) return decoded;
  }
  return undefined;
}

// ── Usage info parsing (`get_usage_info` control request) ─────────────────────

function epochMillisToIso(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

function computeQoderQuotaUsedPercent(quota: QoderRecord): number | undefined {
  const total = qoderRecordNumber(quota, "total");
  const used = qoderRecordNumber(quota, "used");
  const remaining = qoderRecordNumber(quota, "remaining");
  const percentage = qoderRecordNumber(quota, "percentage");
  if (total !== undefined && total > 0) {
    if (used !== undefined && used >= 0) {
      return clampPercent((used / total) * 100);
    }
    if (remaining !== undefined && remaining >= 0) {
      return clampPercent(((total - remaining) / total) * 100);
    }
  }
  if (percentage !== undefined) {
    return clampPercent(percentage);
  }
  return undefined;
}

function resolveDedicatedPackageLabel(entry: QoderRecord): string {
  const labels = qoderRecordArray(entry, "displayLabels");
  if (labels !== undefined) {
    for (const labelEntry of labels) {
      if (qoderRecordString(labelEntry, "dimension") !== "title") continue;
      const i18n = qoderRecordObject(labelEntry, "valueI18n");
      const enTitle = i18n !== undefined ? qoderRecordNonEmptyString(i18n, "en-US") : undefined;
      if (enTitle !== undefined) return enTitle;
      const fallbackTitle = qoderRecordNonEmptyString(labelEntry, "value");
      if (fallbackTitle !== undefined) return fallbackTitle;
    }
  }
  return qoderRecordNonEmptyString(entry, "name") ?? "Dedicated Credits";
}

/**
 * Maps Qoder Daemon v2 `get_usage_info` payload into N1 Code `ServerProviderUsageLimits`.
 * Returns `undefined` when the payload carries no usable quota windows.
 */
export function parseQoderUsageInfo(
  raw: unknown,
  checkedAt: string,
): ServerProviderUsageLimits | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const usage = qoderRecordObject(raw, "usage") ?? raw;
  const planResetsAt = epochMillisToIso(qoderRecordNumber(usage, "expiresAt"));
  const windows: ServerProviderUsageWindow[] = [];

  const userQuota = qoderRecordObject(usage, "userQuota");
  if (userQuota !== undefined) {
    const total = qoderRecordNumber(userQuota, "total");
    if (total === undefined || total > 0) {
      const usedPercent = computeQoderQuotaUsedPercent(userQuota);
      if (usedPercent !== undefined) {
        windows.push({
          id: "qoder_plan",
          kind: "monthly",
          label: "Plan Credits",
          usedPercent,
          ...(planResetsAt !== undefined ? { resetsAt: planResetsAt } : {}),
        });
      }
    }
  }

  const addOnQuota = qoderRecordObject(usage, "addOnQuota");
  if (addOnQuota !== undefined) {
    const total = qoderRecordNumber(addOnQuota, "total");
    if (total !== undefined && total > 0) {
      const usedPercent = computeQoderQuotaUsedPercent(addOnQuota);
      if (usedPercent !== undefined) {
        const addOnResetsAt = epochMillisToIso(qoderRecordNumber(addOnQuota, "expiresAt"));
        windows.push({
          id: "qoder_addon",
          kind: "other",
          label: "Add-on Credits",
          usedPercent,
          ...(addOnResetsAt !== undefined ? { resetsAt: addOnResetsAt } : {}),
        });
      }
    }
  }

  const packages = qoderRecordArray(usage, "dedicatedResourcePackages") ?? [];
  const seenPackageIds = new Set<string>();
  for (let index = 0; index < packages.length; index += 1) {
    const entry = packages[index];
    if (!Predicate.isObject(entry) || Array.isArray(entry)) continue;
    if (qoderRecordBoolean(entry, "available") === false) continue;
    const status = qoderRecordString(entry, "status");
    if (status !== undefined && status !== "QUOTA_DETAIL_STATUS_ACTIVE") continue;
    const total = qoderRecordNumber(entry, "total");
    if (total === undefined || total <= 0) continue;
    const usedPercent = computeQoderQuotaUsedPercent(entry);
    if (usedPercent === undefined) continue;
    const rawId =
      qoderRecordNonEmptyString(entry, "id") ??
      qoderRecordNonEmptyString(entry, "name") ??
      String(index);
    const id = `qoder_pkg_${rawId}`;
    if (seenPackageIds.has(id)) continue;
    seenPackageIds.add(id);
    const pkgResetsAt = epochMillisToIso(qoderRecordNumber(entry, "expiresAt"));
    windows.push({
      id,
      kind: "other",
      label: resolveDedicatedPackageLabel(entry),
      usedPercent,
      ...(pkgResetsAt !== undefined ? { resetsAt: pkgResetsAt } : {}),
    });
  }

  if (windows.length === 0) {
    const totalUsagePercentage = qoderRecordNumber(usage, "totalUsagePercentage");
    if (totalUsagePercentage !== undefined) {
      windows.push({
        id: "qoder_total",
        kind: "monthly",
        label: "Credits",
        usedPercent: clampPercent(totalUsagePercentage),
        ...(planResetsAt !== undefined ? { resetsAt: planResetsAt } : {}),
      });
    }
  }

  if (windows.length === 0) return undefined;
  return makeUsageLimits({ checkedAt, windows });
}
