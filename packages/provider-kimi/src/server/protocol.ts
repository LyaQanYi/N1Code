import {
  trimUnescapedCliArgEdges,
  type RuntimeMode,
  type ServerProviderSkill,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@n1code/contracts";
import { clampPercent, makeUsageLimits } from "@n1code/provider-core/server/usageLimits";
import { tokenizeCliArgs } from "@n1code/shared/cliArgs";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

export const KIMI_AGENT_PROTOCOL_VERSION = "1.0.0";
export const KIMI_MAIN_AGENT_ID = "main";

export const KIMI_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

export const KIMI_ERROR_CODES = {
  VALIDATION_FAILED: 40001,
  AUTH_PROVISIONING_REQUIRED: 40110,
  AUTH_TOKEN_MISSING: 40111,
  AUTH_TOKEN_UNAUTHORIZED: 40112,
  AUTH_MODEL_NOT_RESOLVED: 40113,
  SESSION_NOT_FOUND: 40401,
  PROMPT_NOT_FOUND: 40402,
  INTERACTION_NOT_FOUND: 40404,
  FILE_NOT_FOUND: 40407,
  MCP_SERVER_NOT_FOUND: 40408,
  WORKSPACE_NOT_FOUND: 40410,
  MODEL_NOT_FOUND: 40413,
  SKILL_NOT_FOUND: 40415,
  TURN_NOT_FOUND: 40421,
  SESSION_BUSY: 40901,
  INTERACTION_ENDED: 40902,
  COMPACTION_UNABLE: 40910,
  SESSION_UNDO_UNAVAILABLE: 40911,
  PROMPT_ID_CONFLICT: 40927,
  WIRE_VERSION_TOO_LOW: 40930,
  SESSION_OCCUPIED: 40931,
  SESSION_STALE: 40932,
  AGENT_NOT_CLOSABLE: 40939,
  TURN_NOT_CONTINUABLE: 40940,
  WORKSPACE_PRIMARY_IMMUTABLE: 40941,
  WORKTREE_STATE_INVALID: 40943,
  INTERACTION_EXPIRED_1: 41001,
  INTERACTION_EXPIRED_2: 41002,
} as const;

export type KimiRecord = Record<string, unknown>;

export function kimiRecordField(input: unknown, key: string): unknown {
  return Predicate.isObject(input) ? input[key] : undefined;
}

export function kimiRecordString(input: unknown, key: string): string | undefined {
  const value = kimiRecordField(input, key);
  return Predicate.isString(value) ? value : undefined;
}

export function kimiRecordNonEmptyString(input: unknown, key: string): string | undefined {
  const value = kimiRecordString(input, key);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function kimiRecordNumber(input: unknown, key: string): number | undefined {
  const value = kimiRecordField(input, key);
  return Predicate.isNumber(value) && Number.isFinite(value) ? value : undefined;
}

export function kimiRecordBoolean(input: unknown, key: string): boolean | undefined {
  const value = kimiRecordField(input, key);
  return Predicate.isBoolean(value) ? value : undefined;
}

export function kimiRecordArray(input: unknown, key: string): ReadonlyArray<unknown> | undefined {
  const value = kimiRecordField(input, key);
  return Array.isArray(value) ? value : undefined;
}

export function kimiRecordObject(input: unknown, key: string): KimiRecord | undefined {
  const value = kimiRecordField(input, key);
  return Predicate.isObject(value) && !Array.isArray(value) ? value : undefined;
}

export function kimiRecordStringArray(
  input: unknown,
  key: string,
): ReadonlyArray<string> | undefined {
  const array = kimiRecordArray(input, key);
  if (array === undefined) return undefined;
  return array.filter(Predicate.isString);
}

export function kimiRecordTimestamp(input: unknown, key: string): string | undefined {
  const value = kimiRecordField(input, key);
  if (Predicate.isString(value)) {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Predicate.isNumber(value) && Number.isFinite(value)) {
    const parsed = DateTime.make(value);
    return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
  }
  return undefined;
}

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const decodeJsonUnknown = Schema.decodeSync(UnknownFromJsonString);
const encodeJsonUnknown = Schema.encodeSync(UnknownFromJsonString);

export function encodeKimiJson(value: unknown): string {
  return encodeJsonUnknown(value);
}

export function parseKimiJsonRecord(text: string): KimiRecord | undefined {
  try {
    const parsed: unknown = decodeJsonUnknown(text);
    return Predicate.isObject(parsed) && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// ── Permission mode & RuntimeMode mapping ─────────────────────────────────────

/** KAP 1.0.0 `permission_mode` enum (`openapi.json`: `"manual" | "yolo" | "auto"`). */
export const KIMI_PERMISSION_MODES = ["manual", "yolo", "auto"] as const;
export type KimiPermissionMode = (typeof KIMI_PERMISSION_MODES)[number];

/** Maps N1 `RuntimeMode` to KAP `permission_mode` (`manual` | `yolo` | `auto`); `"auto"` stays `"yolo"`. */
export function runtimeModeToKimiPermissionMode(runtimeMode: RuntimeMode): KimiPermissionMode {
  switch (runtimeMode) {
    case "approval-required":
      return "manual";
    case "auto-accept-edits":
    case "auto":
      return "yolo";
    case "full-access":
      return "auto";
  }
}

export function parseKimiPermissionMode(raw: string | undefined): KimiPermissionMode | undefined {
  switch (raw?.trim()) {
    case "manual":
      return "manual";
    case "yolo":
      return "yolo";
    case "auto":
      return "auto";
    default:
      return undefined;
  }
}

export function kimiPermissionModeToRuntimeMode(mode: string | undefined): RuntimeMode {
  switch (parseKimiPermissionMode(mode)) {
    case "auto":
      return "full-access";
    case "yolo":
      return "auto-accept-edits";
    case "manual":
    case undefined:
      return "approval-required";
  }
}

// ── Launch arguments validation for `kimi web` ────────────────────────────────

const RESERVED_KIMI_WEB_ARGUMENTS = new Set([
  "--port",
  "--json",
  "--no-open",
  "--help",
  "-h",
  "--version",
  "-V",
  "--rc",
  "--remote-control",
  "--dangerous-bypass-auth",
]);

const KIMI_WEB_ARGUMENTS_WITH_VALUES = new Set(["--log-level", "--web-title", "--allowed-host"]);

const KIMI_WEB_ARGUMENTS_WITHOUT_VALUES = new Set([
  "--insecure-no-tls",
  "--allow-remote-shutdown",
  "--debug-endpoints",
]);

export type KimiLaunchArgsResolution =
  | { readonly ok: true; readonly args: ReadonlyArray<string> }
  | { readonly ok: false; readonly message: string };

function reservedKimiWebArgument(arg: string): string | undefined {
  for (const reserved of RESERVED_KIMI_WEB_ARGUMENTS) {
    if (arg === reserved || (reserved.startsWith("--") && arg.startsWith(`${reserved}=`))) {
      return reserved;
    }
  }
  return undefined;
}

export function resolveKimiLaunchArgs(launchArgs: string): KimiLaunchArgsResolution {
  const args = tokenizeCliArgs(trimUnescapedCliArgEdges(launchArgs));
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    const reserved = reservedKimiWebArgument(arg);
    if (reserved !== undefined) {
      return {
        ok: false,
        message: `Kimi launch argument '${reserved}' is controlled by N1 Code and cannot be overridden.`,
      };
    }
    if (arg === "--") {
      return {
        ok: false,
        message: "Kimi launch arguments cannot include positional arguments.",
      };
    }
    const equalsIndex = arg.indexOf("=");
    if (equalsIndex > 0 && arg.startsWith("--")) {
      const flag = arg.slice(0, equalsIndex);
      if (reservedKimiWebArgument(flag) !== undefined) {
        return {
          ok: false,
          message: `Kimi launch argument '${flag}' is controlled by N1 Code and cannot be overridden.`,
        };
      }
      continue;
    }
    if (KIMI_WEB_ARGUMENTS_WITH_VALUES.has(arg)) {
      if (args[index + 1] === undefined) {
        return { ok: false, message: `Kimi launch argument '${arg}' requires a value.` };
      }
      index += 1;
      continue;
    }
    if (KIMI_WEB_ARGUMENTS_WITHOUT_VALUES.has(arg)) {
      continue;
    }
    if (arg.startsWith("--")) {
      // Optional value flag (e.g. `--host 127.0.0.1` or bare `--host`).
      if (args[index + 1] !== undefined && !args[index + 1]!.startsWith("-")) {
        index += 1;
      }
      continue;
    }
    if (arg.startsWith("-")) {
      return {
        ok: false,
        message: `Kimi launch argument '${arg}' is not supported by N1 Code.`,
      };
    }
    return {
      ok: false,
      message: `Kimi launch arguments cannot include positional argument '${arg}'.`,
    };
  }
  return { ok: true, args };
}

// ── Ready line & URL helpers ──────────────────────────────────────────────────

export interface KimiServerReadyInfo {
  readonly origin: string;
  readonly wsUrl: string;
  readonly token: string;
  readonly protocolVersion?: string;
}

export function deriveKimiWsUrl(origin: string): string {
  const trimmed = origin.trim().replace(/\/+$/, "");
  if (trimmed.startsWith("https://")) {
    return `wss://${trimmed.slice("https://".length)}/api/v1/ws`;
  }
  if (trimmed.startsWith("http://")) {
    return `ws://${trimmed.slice("http://".length)}/api/v1/ws`;
  }
  if (trimmed.startsWith("wss://") || trimmed.startsWith("ws://")) {
    return trimmed.endsWith("/api/v1/ws") ? trimmed : `${trimmed}/api/v1/ws`;
  }
  return `ws://${trimmed}/api/v1/ws`;
}

export function parseKimiServerReadyLine(line: string): KimiServerReadyInfo | undefined {
  const record = parseKimiJsonRecord(line.trim());
  if (record === undefined) return undefined;
  const origin = kimiRecordNonEmptyString(record, "origin")?.replace(/\/+$/, "");
  const token = kimiRecordNonEmptyString(record, "token");
  if (origin === undefined || token === undefined) return undefined;
  const wsUrl = kimiRecordNonEmptyString(record, "ws_url") ?? deriveKimiWsUrl(origin);
  const protocolVersion = kimiRecordNonEmptyString(record, "kimi_agent_protocol_version");
  return {
    origin,
    wsUrl,
    token,
    ...(protocolVersion !== undefined ? { protocolVersion } : {}),
  };
}

// ── KAP JSON Envelope ─────────────────────────────────────────────────────────

export interface KimiEnvelope<T = unknown> {
  readonly code: number;
  readonly msg: string;
  readonly data: T;
  readonly request_id: string;
  readonly details?: unknown;
}

export function parseKimiEnvelope(raw: unknown): KimiEnvelope | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const code = kimiRecordNumber(raw, "code");
  const msg = kimiRecordString(raw, "msg");
  const requestId = kimiRecordString(raw, "request_id");
  if (code === undefined || msg === undefined || requestId === undefined) return undefined;
  if (!("data" in raw)) return undefined;
  return {
    code,
    msg,
    data: raw["data"],
    request_id: requestId,
    ...("details" in raw && raw["details"] !== undefined ? { details: raw["details"] } : {}),
  };
}

// ── REST API Shapes & Parsers ─────────────────────────────────────────────────

export interface KimiMetaCapabilities {
  readonly websocket: boolean;
  readonly file_upload: boolean;
  readonly feedback?: boolean;
  readonly fs_query: boolean;
  readonly mcp: boolean;
  readonly tasks: boolean;
  readonly interactions_list: boolean;
  readonly session_wait: boolean;
  readonly agent_close: boolean;
  readonly session_continue: boolean;
}

export interface KimiMeta {
  readonly kimi_agent_protocol_version: string;
  readonly server_version: string;
  readonly product: string;
  readonly capabilities: KimiMetaCapabilities;
  readonly server_id?: string;
  readonly started_at?: string;
  readonly home_dir?: string;
  readonly dangerous_bypass_auth?: boolean;
}

export function parseKimiMeta(raw: unknown): KimiMeta | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const protocolVersion = kimiRecordNonEmptyString(raw, "kimi_agent_protocol_version");
  const serverVersion = kimiRecordNonEmptyString(raw, "server_version");
  const product = kimiRecordNonEmptyString(raw, "product");
  const caps = kimiRecordObject(raw, "capabilities");
  if (protocolVersion === undefined || serverVersion === undefined || product === undefined) {
    return undefined;
  }
  const serverId = kimiRecordNonEmptyString(raw, "server_id");
  const startedAt = kimiRecordTimestamp(raw, "started_at");
  const homeDir = kimiRecordNonEmptyString(raw, "home_dir");
  const dangerousBypassAuth = kimiRecordBoolean(raw, "dangerous_bypass_auth");
  const feedback = kimiRecordBoolean(caps, "feedback");
  return {
    kimi_agent_protocol_version: protocolVersion,
    server_version: serverVersion,
    product,
    capabilities: {
      websocket: kimiRecordBoolean(caps, "websocket") ?? false,
      file_upload: kimiRecordBoolean(caps, "file_upload") ?? false,
      ...(feedback !== undefined ? { feedback } : {}),
      fs_query: kimiRecordBoolean(caps, "fs_query") ?? false,
      mcp: kimiRecordBoolean(caps, "mcp") ?? false,
      tasks: kimiRecordBoolean(caps, "tasks") ?? false,
      interactions_list: kimiRecordBoolean(caps, "interactions_list") ?? false,
      session_wait: kimiRecordBoolean(caps, "session_wait") ?? false,
      agent_close: kimiRecordBoolean(caps, "agent_close") ?? false,
      session_continue: kimiRecordBoolean(caps, "session_continue") ?? false,
    },
    ...(serverId !== undefined ? { server_id: serverId } : {}),
    ...(startedAt !== undefined ? { started_at: startedAt } : {}),
    ...(homeDir !== undefined ? { home_dir: homeDir } : {}),
    ...(dangerousBypassAuth !== undefined ? { dangerous_bypass_auth: dangerousBypassAuth } : {}),
  };
}

export type KimiManagedProviderAuthStatus =
  | "authenticated"
  | "expired"
  | "revoked"
  | "unauthenticated";

export interface KimiManagedProviderAuth {
  readonly name: string;
  readonly status: KimiManagedProviderAuthStatus;
}

export interface KimiAuthInfo {
  readonly models_ready: boolean;
  readonly providers_count: number;
  readonly managed_provider: KimiManagedProviderAuth | null;
}

function parseManagedProviderStatus(
  raw: string | undefined,
): KimiManagedProviderAuthStatus | undefined {
  switch (raw) {
    case "authenticated":
    case "expired":
    case "revoked":
    case "unauthenticated":
      return raw;
    default:
      return undefined;
  }
}

export function parseKimiAuthInfo(raw: unknown): KimiAuthInfo | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const modelsReady = kimiRecordBoolean(raw, "models_ready");
  const providersCount = kimiRecordNumber(raw, "providers_count");
  if (modelsReady === undefined || providersCount === undefined) return undefined;
  const managedRaw = kimiRecordObject(raw, "managed_provider");
  let managedProvider: KimiManagedProviderAuth | null = null;
  if (managedRaw !== undefined) {
    const name = kimiRecordNonEmptyString(managedRaw, "name");
    const status = parseManagedProviderStatus(kimiRecordString(managedRaw, "status"));
    if (name !== undefined && status !== undefined) {
      managedProvider = { name, status };
    }
  }
  return {
    models_ready: modelsReady,
    providers_count: providersCount,
    managed_provider: managedProvider,
  };
}

export interface KimiUserProfile {
  readonly userId: string;
  readonly nickname: string;
  readonly status: string;
  readonly region: string;
  readonly userLevel: number;
  readonly userLevelName: string;
  readonly domain: number;
  readonly domainName: string;
  readonly username?: string;
  readonly email?: string;
  readonly workspaceName?: string;
  readonly avatar?: string;
  readonly globalId?: string;
}

export type KimiOauthUserInfo =
  | { readonly kind: "ok"; readonly userInfo: KimiUserProfile }
  | {
      readonly kind: "error";
      readonly message: string;
      readonly status?: number;
      readonly errorCode?: string;
    };

export function parseKimiOauthUserInfo(raw: unknown): KimiOauthUserInfo | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const kind = kimiRecordString(raw, "kind");
  if (kind === "error") {
    const message = kimiRecordString(raw, "message") ?? "Unknown OAuth userinfo error";
    const status = kimiRecordNumber(raw, "status");
    const errorCode = kimiRecordNonEmptyString(raw, "errorCode");
    return {
      kind: "error",
      message,
      ...(status !== undefined ? { status } : {}),
      ...(errorCode !== undefined ? { errorCode } : {}),
    };
  }
  if (kind === "ok") {
    const info = kimiRecordObject(raw, "userInfo");
    if (info === undefined) return undefined;
    const userId = kimiRecordString(info, "userId") ?? "";
    const nickname = kimiRecordString(info, "nickname") ?? "";
    const status = kimiRecordString(info, "status") ?? "";
    const region = kimiRecordString(info, "region") ?? "";
    const userLevel = kimiRecordNumber(info, "userLevel") ?? 0;
    const userLevelName = kimiRecordString(info, "userLevelName") ?? "";
    const domain = kimiRecordNumber(info, "domain") ?? 0;
    const domainName = kimiRecordString(info, "domainName") ?? "";
    const username = kimiRecordNonEmptyString(info, "username");
    const email = kimiRecordNonEmptyString(info, "email");
    const workspaceName = kimiRecordNonEmptyString(info, "workspaceName");
    const avatar = kimiRecordNonEmptyString(info, "avatar");
    const globalId = kimiRecordNonEmptyString(info, "globalId");
    return {
      kind: "ok",
      userInfo: {
        userId,
        nickname,
        status,
        region,
        userLevel,
        userLevelName,
        domain,
        domainName,
        ...(username !== undefined ? { username } : {}),
        ...(email !== undefined ? { email } : {}),
        ...(workspaceName !== undefined ? { workspaceName } : {}),
        ...(avatar !== undefined ? { avatar } : {}),
        ...(globalId !== undefined ? { globalId } : {}),
      },
    };
  }
  return undefined;
}

export interface KimiQuotaWindow {
  readonly usedRatio: number;
  readonly resetAt?: string;
}

export interface KimiExtraUsage {
  readonly balanceCents: number;
  readonly totalCents: number;
  readonly monthlyChargeLimitEnabled: boolean;
  readonly monthlyChargeLimitCents: number;
  readonly monthlyUsedCents: number;
  readonly currency: string;
}

export interface KimiOauthQuota {
  readonly usages: {
    readonly limit5h?: KimiQuotaWindow;
    readonly limit7d?: KimiQuotaWindow;
    readonly monthTotal?: KimiQuotaWindow;
    readonly monthCode?: KimiQuotaWindow;
  };
  readonly extraUsage: KimiExtraUsage | null;
}

export type KimiOauthUsage =
  | { readonly kind: "ok"; readonly quota: KimiOauthQuota }
  | {
      readonly kind: "error";
      readonly message: string;
      readonly status?: number;
      readonly errorCode?: string;
    };

function parseQuotaWindow(raw: unknown): KimiQuotaWindow | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const usedRatio = kimiRecordNumber(raw, "usedRatio");
  if (usedRatio === undefined) return undefined;
  const resetAt = kimiRecordTimestamp(raw, "resetAt");
  return {
    usedRatio,
    ...(resetAt !== undefined ? { resetAt } : {}),
  };
}

function parseExtraUsage(raw: unknown): KimiExtraUsage | null {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return null;
  const balanceCents = kimiRecordNumber(raw, "balanceCents");
  const totalCents = kimiRecordNumber(raw, "totalCents");
  const monthlyChargeLimitEnabled = kimiRecordBoolean(raw, "monthlyChargeLimitEnabled");
  const monthlyChargeLimitCents = kimiRecordNumber(raw, "monthlyChargeLimitCents");
  const monthlyUsedCents = kimiRecordNumber(raw, "monthlyUsedCents");
  const currency = kimiRecordString(raw, "currency");
  if (
    balanceCents === undefined ||
    totalCents === undefined ||
    monthlyChargeLimitEnabled === undefined ||
    monthlyChargeLimitCents === undefined ||
    monthlyUsedCents === undefined ||
    currency === undefined
  ) {
    return null;
  }
  return {
    balanceCents,
    totalCents,
    monthlyChargeLimitEnabled,
    monthlyChargeLimitCents,
    monthlyUsedCents,
    currency,
  };
}

export function parseKimiOauthUsage(raw: unknown): KimiOauthUsage | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const kind = kimiRecordString(raw, "kind");
  if (kind === "error") {
    const message = kimiRecordString(raw, "message") ?? "Unknown OAuth usage error";
    const status = kimiRecordNumber(raw, "status");
    const errorCode = kimiRecordNonEmptyString(raw, "errorCode");
    return {
      kind: "error",
      message,
      ...(status !== undefined ? { status } : {}),
      ...(errorCode !== undefined ? { errorCode } : {}),
    };
  }
  if (kind === "ok") {
    const quota = kimiRecordObject(raw, "quota");
    if (quota === undefined) return undefined;
    const usagesRaw = kimiRecordObject(quota, "usages") ?? {};
    const limit5h = parseQuotaWindow(usagesRaw["limit5h"]);
    const limit7d = parseQuotaWindow(usagesRaw["limit7d"]);
    const monthTotal = parseQuotaWindow(usagesRaw["monthTotal"]);
    const monthCode = parseQuotaWindow(usagesRaw["monthCode"]);
    return {
      kind: "ok",
      quota: {
        usages: {
          ...(limit5h !== undefined ? { limit5h } : {}),
          ...(limit7d !== undefined ? { limit7d } : {}),
          ...(monthTotal !== undefined ? { monthTotal } : {}),
          ...(monthCode !== undefined ? { monthCode } : {}),
        },
        extraUsage: parseExtraUsage(quota["extraUsage"]),
      },
    };
  }
  return undefined;
}

function toIsoDateTime(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

function quotaRatioToPercent(usedRatio: number): number {
  return clampPercent(usedRatio * 100);
}

/** Converts KAP `GET /api/v1/oauth/usage` (`limit5h`, `limit7d`, etc.) into N1 `ServerProviderUsageLimits`. */
export function kimiUsageToUsageLimits(
  usage: KimiOauthUsage | undefined,
  checkedAt: string,
): ServerProviderUsageLimits | undefined {
  if (usage === undefined || usage.kind !== "ok") return undefined;
  const { usages } = usage.quota;
  const windows: ServerProviderUsageWindow[] = [];
  if (usages.limit5h !== undefined) {
    const resetsAt = toIsoDateTime(usages.limit5h.resetAt);
    windows.push({
      id: "kimi_5h",
      kind: "session",
      label: "Session",
      usedPercent: quotaRatioToPercent(usages.limit5h.usedRatio),
      windowDurationMins: 5 * 60,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  }
  if (usages.limit7d !== undefined) {
    const resetsAt = toIsoDateTime(usages.limit7d.resetAt);
    windows.push({
      id: "kimi_7d",
      kind: "weekly",
      label: "Weekly",
      usedPercent: quotaRatioToPercent(usages.limit7d.usedRatio),
      windowDurationMins: 7 * 24 * 60,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  }
  if (usages.monthTotal !== undefined) {
    const resetsAt = toIsoDateTime(usages.monthTotal.resetAt);
    windows.push({
      id: "kimi_month_total",
      kind: "monthly",
      label: "Monthly",
      usedPercent: quotaRatioToPercent(usages.monthTotal.usedRatio),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  }
  if (usages.monthCode !== undefined) {
    const resetsAt = toIsoDateTime(usages.monthCode.resetAt);
    windows.push({
      id: "kimi_month_code",
      kind: "monthly",
      label: "Monthly Code",
      usedPercent: quotaRatioToPercent(usages.monthCode.usedRatio),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  }
  if (windows.length === 0) return undefined;
  return makeUsageLimits({ checkedAt, windows });
}

// ── Models & Config ───────────────────────────────────────────────────────────

export interface KimiModelUpgrade {
  readonly model: string;
  readonly migration_markdown: string;
  readonly retirement_at?: string;
}

export interface KimiModelItem {
  readonly provider: string;
  readonly model: string;
  readonly display_name?: string;
  readonly max_context_size: number;
  readonly capabilities?: ReadonlyArray<string>;
  readonly support_efforts?: ReadonlyArray<string>;
  readonly default_effort?: string;
  readonly upgrade?: KimiModelUpgrade;
}

export function parseKimiModelItem(raw: unknown): KimiModelItem | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const provider = kimiRecordNonEmptyString(raw, "provider");
  const model = kimiRecordNonEmptyString(raw, "model");
  const maxContextSize = kimiRecordNumber(raw, "max_context_size");
  if (
    provider === undefined ||
    model === undefined ||
    maxContextSize === undefined ||
    maxContextSize < 1
  ) {
    return undefined;
  }
  const displayName = kimiRecordNonEmptyString(raw, "display_name");
  const capabilities = kimiRecordStringArray(raw, "capabilities");
  const supportEfforts = kimiRecordStringArray(raw, "support_efforts");
  const defaultEffort = kimiRecordNonEmptyString(raw, "default_effort");
  const upgradeRaw = kimiRecordObject(raw, "upgrade");
  let upgrade: KimiModelUpgrade | undefined;
  if (upgradeRaw !== undefined) {
    const upgradeModel = kimiRecordNonEmptyString(upgradeRaw, "model");
    const migrationMarkdown = kimiRecordString(upgradeRaw, "migration_markdown");
    const retirementAt = kimiRecordNonEmptyString(upgradeRaw, "retirement_at");
    if (upgradeModel !== undefined && migrationMarkdown !== undefined) {
      upgrade = {
        model: upgradeModel,
        migration_markdown: migrationMarkdown,
        ...(retirementAt !== undefined ? { retirement_at: retirementAt } : {}),
      };
    }
  }
  return {
    provider,
    model,
    max_context_size: maxContextSize,
    ...(displayName !== undefined ? { display_name: displayName } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(supportEfforts !== undefined ? { support_efforts: supportEfforts } : {}),
    ...(defaultEffort !== undefined ? { default_effort: defaultEffort } : {}),
    ...(upgrade !== undefined ? { upgrade } : {}),
  };
}

export function parseKimiModelsResponse(raw: unknown): ReadonlyArray<KimiModelItem> {
  const items = kimiRecordArray(raw, "items");
  if (items === undefined) return [];
  const parsed: KimiModelItem[] = [];
  for (const entry of items) {
    const item = parseKimiModelItem(entry);
    if (item !== undefined) parsed.push(item);
  }
  return parsed;
}

export interface KimiProviderConfigEntry {
  readonly type: string;
  readonly base_url?: string;
  readonly default_model?: string;
  readonly api_key_env?: string;
  readonly has_api_key: boolean;
}

export interface KimiConfig {
  readonly default_provider?: string;
  readonly default_model?: string;
  readonly thinking?: unknown;
  readonly plan_mode?: boolean;
  readonly yolo?: boolean;
  readonly default_permission_mode?: string;
  readonly default_plan_mode?: boolean;
  readonly providers: Readonly<Record<string, KimiProviderConfigEntry>>;
  readonly models?: Readonly<Record<string, unknown>>;
}

export function parseKimiConfig(raw: unknown): KimiConfig | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const providersRaw = kimiRecordObject(raw, "providers") ?? {};
  const providers: Record<string, KimiProviderConfigEntry> = {};
  for (const [key, value] of Object.entries(providersRaw)) {
    if (!Predicate.isObject(value) || Array.isArray(value)) continue;
    const type = kimiRecordString(value, "type");
    const hasApiKey = kimiRecordBoolean(value, "has_api_key");
    if (type === undefined || hasApiKey === undefined) continue;
    const baseUrl = kimiRecordNonEmptyString(value, "base_url");
    const defaultModel = kimiRecordNonEmptyString(value, "default_model");
    const apiKeyEnv = kimiRecordNonEmptyString(value, "api_key_env");
    providers[key] = {
      type,
      has_api_key: hasApiKey,
      ...(baseUrl !== undefined ? { base_url: baseUrl } : {}),
      ...(defaultModel !== undefined ? { default_model: defaultModel } : {}),
      ...(apiKeyEnv !== undefined ? { api_key_env: apiKeyEnv } : {}),
    };
  }
  const defaultProvider = kimiRecordNonEmptyString(raw, "default_provider");
  const defaultModel = kimiRecordNonEmptyString(raw, "default_model");
  const planMode = kimiRecordBoolean(raw, "plan_mode");
  const yolo = kimiRecordBoolean(raw, "yolo");
  const defaultPermissionMode = kimiRecordNonEmptyString(raw, "default_permission_mode");
  const defaultPlanMode = kimiRecordBoolean(raw, "default_plan_mode");
  const models = kimiRecordObject(raw, "models");
  return {
    providers,
    ...(defaultProvider !== undefined ? { default_provider: defaultProvider } : {}),
    ...(defaultModel !== undefined ? { default_model: defaultModel } : {}),
    ...("thinking" in raw && raw["thinking"] !== undefined ? { thinking: raw["thinking"] } : {}),
    ...(planMode !== undefined ? { plan_mode: planMode } : {}),
    ...(yolo !== undefined ? { yolo } : {}),
    ...(defaultPermissionMode !== undefined
      ? { default_permission_mode: defaultPermissionMode }
      : {}),
    ...(defaultPlanMode !== undefined ? { default_plan_mode: defaultPlanMode } : {}),
    ...(models !== undefined ? { models } : {}),
  };
}

// ── Workspaces & Path Matching ────────────────────────────────────────────────

export interface KimiWorkspace {
  readonly id: string;
  readonly root: string;
  readonly name: string;
  readonly kind: "managed" | "implicit";
  readonly additional_dirs: ReadonlyArray<string>;
  readonly created_at?: string;
  readonly last_opened_at?: string;
  readonly session_count: number;
  readonly host_id?: string;
}

export function parseKimiWorkspace(raw: unknown): KimiWorkspace | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const id = kimiRecordNonEmptyString(raw, "id");
  const root = kimiRecordNonEmptyString(raw, "root");
  const name = kimiRecordString(raw, "name");
  const kind = kimiRecordString(raw, "kind");
  if (
    id === undefined ||
    root === undefined ||
    name === undefined ||
    (kind !== "managed" && kind !== "implicit")
  ) {
    return undefined;
  }
  const createdAt = kimiRecordTimestamp(raw, "created_at");
  const lastOpenedAt = kimiRecordTimestamp(raw, "last_opened_at");
  const hostId = kimiRecordNonEmptyString(raw, "host_id");
  return {
    id,
    root,
    name,
    kind,
    additional_dirs: kimiRecordStringArray(raw, "additional_dirs") ?? [],
    session_count: kimiRecordNumber(raw, "session_count") ?? 0,
    ...(createdAt !== undefined ? { created_at: createdAt } : {}),
    ...(lastOpenedAt !== undefined ? { last_opened_at: lastOpenedAt } : {}),
    ...(hostId !== undefined ? { host_id: hostId } : {}),
  };
}

export function parseKimiWorkspacesResponse(raw: unknown): ReadonlyArray<KimiWorkspace> {
  const items = kimiRecordArray(raw, "items");
  if (items === undefined) return [];
  const parsed: KimiWorkspace[] = [];
  for (const entry of items) {
    const ws = parseKimiWorkspace(entry);
    if (ws !== undefined) parsed.push(ws);
  }
  return parsed;
}

/** Normalizes local directory paths per KAP §2 (forward slashes on Windows, no trailing slash except roots). */
export function normalizeKimiLocalPath(inputPath: string, isWindows = false): string {
  const unified = isWindows ? inputPath.replaceAll("\\", "/") : inputPath;
  if (unified === "/" || /^[A-Za-z]:\/$/.test(unified)) {
    return isWindows ? unified.toLowerCase() : unified;
  }
  const trimmed = unified.replace(/\/+$/, "");
  if (trimmed.length === 0) return "/";
  const withDriveRoot = /^[A-Za-z]:$/.test(trimmed) ? `${trimmed}/` : trimmed;
  return isWindows ? withDriveRoot.toLowerCase() : withDriveRoot;
}

/** Resolves the best matching workspace for `targetDir` per KAP §2 (prefers `"managed"` over `"implicit"`). */
export function findMatchingKimiWorkspace(
  workspaces: ReadonlyArray<KimiWorkspace>,
  targetDir: string,
  isWindows = false,
): KimiWorkspace | undefined {
  const normalizedTarget = normalizeKimiLocalPath(targetDir, isWindows);
  let implicitMatch: KimiWorkspace | undefined;
  for (const workspace of workspaces) {
    if (normalizeKimiLocalPath(workspace.root, isWindows) !== normalizedTarget) continue;
    if (workspace.kind === "managed") return workspace;
    implicitMatch ??= workspace;
  }
  return implicitMatch;
}

// ── Agent Config, Agent State & Session ───────────────────────────────────────

export interface KimiAgentConfig {
  readonly model?: string;
  readonly thinking?: string;
  readonly permission_mode?: KimiPermissionMode;
  readonly plan_mode?: boolean;
  readonly swarm_mode?: boolean;
  readonly tower_mode?: boolean;
  readonly tower_base?: string;
  readonly goal_objective?: string;
  readonly goal_control?: "pause" | "resume" | "cancel" | "edit";
  readonly profile?: string;
}

export interface KimiAgentState {
  readonly status: "idle" | "running" | "ended";
  readonly compacting: boolean;
  readonly model?: string;
  readonly missing_model?: string;
  readonly thinking?: string;
  readonly permission_mode?: KimiPermissionMode;
  readonly plan_mode: boolean;
  readonly swarm_mode: boolean;
  readonly tower_mode: boolean;
  readonly profile_revision?: number;
}

export function parseKimiAgentState(raw: unknown): KimiAgentState | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const status = kimiRecordString(raw, "status");
  if (status !== "idle" && status !== "running" && status !== "ended") return undefined;
  const compacting = kimiRecordBoolean(raw, "compacting") ?? false;
  const planMode = kimiRecordBoolean(raw, "plan_mode") ?? false;
  const swarmMode = kimiRecordBoolean(raw, "swarm_mode") ?? false;
  const towerMode = kimiRecordBoolean(raw, "tower_mode") ?? false;
  const model = kimiRecordNonEmptyString(raw, "model");
  const missingModel = kimiRecordNonEmptyString(raw, "missing_model");
  const thinking = kimiRecordNonEmptyString(raw, "thinking");
  const permissionMode = parseKimiPermissionMode(kimiRecordString(raw, "permission_mode"));
  const profileRevision = kimiRecordNumber(raw, "profile_revision");
  return {
    status,
    compacting,
    plan_mode: planMode,
    swarm_mode: swarmMode,
    tower_mode: towerMode,
    ...(model !== undefined ? { model } : {}),
    ...(missingModel !== undefined ? { missing_model: missingModel } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(permissionMode !== undefined ? { permission_mode: permissionMode } : {}),
    ...(profileRevision !== undefined ? { profile_revision: profileRevision } : {}),
  };
}

/**
 * KAP `profile_revision` ordering rule (`kimi-kap.md` §Agent state):
 * Apply settings from an agent state only when its `profile_revision` is not lower than the
 * revision already applied. Servers omitting `profile_revision` apply in arrival order.
 */
export function shouldApplyKimiAgentProfile(
  currentRevision: number | undefined,
  incomingRevision: number | undefined,
): boolean {
  if (incomingRevision === undefined || currentRevision === undefined) return true;
  return incomingRevision >= currentRevision;
}

export type KimiSessionActivity = "idle" | "turn" | "background";
export type KimiPendingInteractionKind = "none" | "approval" | "question";
export type KimiTurnOutcome = "completed" | "interrupted" | "failed";

export interface KimiSessionGit {
  readonly branch?: string;
  readonly pull_request?: {
    readonly number: number;
    readonly state: "open" | "closed" | "merged";
    readonly url: string;
  };
}

export interface KimiSession {
  readonly id: string;
  readonly workspace_id: string;
  readonly workspace_root?: string;
  readonly cwd?: string;
  readonly environment_id?: string;
  readonly environment_cwd?: string;
  readonly title: string;
  readonly created_at?: string;
  readonly updated_at?: string;
  readonly activity: KimiSessionActivity;
  readonly pending_interaction?: KimiPendingInteractionKind;
  readonly last_turn_outcome?: KimiTurnOutcome;
  readonly archived?: boolean;
  readonly archived_at?: string;
  readonly last_prompt?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly git?: KimiSessionGit;
  readonly host_id?: string;
}

function parseSessionActivity(raw: string | undefined): KimiSessionActivity | undefined {
  switch (raw) {
    case "idle":
    case "turn":
    case "background":
      return raw;
    default:
      return undefined;
  }
}

function parsePendingInteractionKind(
  raw: string | undefined,
): KimiPendingInteractionKind | undefined {
  switch (raw) {
    case "none":
    case "approval":
    case "question":
      return raw;
    default:
      return undefined;
  }
}

function parseTurnOutcome(raw: string | undefined): KimiTurnOutcome | undefined {
  switch (raw) {
    case "completed":
    case "interrupted":
    case "failed":
      return raw;
    default:
      return undefined;
  }
}

export function parseKimiSession(raw: unknown): KimiSession | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const id = kimiRecordNonEmptyString(raw, "id");
  const workspaceId = kimiRecordNonEmptyString(raw, "workspace_id");
  const title = kimiRecordString(raw, "title");
  const activity = parseSessionActivity(kimiRecordString(raw, "activity"));
  if (
    id === undefined ||
    workspaceId === undefined ||
    title === undefined ||
    activity === undefined
  ) {
    return undefined;
  }
  const workspaceRoot = kimiRecordNonEmptyString(raw, "workspace_root");
  const cwd = kimiRecordNonEmptyString(raw, "cwd");
  const environmentId = kimiRecordNonEmptyString(raw, "environment_id");
  const environmentCwd = kimiRecordNonEmptyString(raw, "environment_cwd");
  const createdAt = kimiRecordTimestamp(raw, "created_at");
  const updatedAt = kimiRecordTimestamp(raw, "updated_at");
  const pendingInteraction = parsePendingInteractionKind(
    kimiRecordString(raw, "pending_interaction"),
  );
  const lastTurnOutcome = parseTurnOutcome(kimiRecordString(raw, "last_turn_outcome"));
  const archived = kimiRecordBoolean(raw, "archived");
  const archivedAt = kimiRecordTimestamp(raw, "archived_at");
  const lastPrompt = kimiRecordString(raw, "last_prompt");
  const metadata = kimiRecordObject(raw, "metadata");
  const hostId = kimiRecordNonEmptyString(raw, "host_id");
  const gitRaw = kimiRecordObject(raw, "git");
  let git: KimiSessionGit | undefined;
  if (gitRaw !== undefined) {
    const branch = kimiRecordNonEmptyString(gitRaw, "branch");
    const prRaw = kimiRecordObject(gitRaw, "pull_request");
    let pullRequest: KimiSessionGit["pull_request"];
    if (prRaw !== undefined) {
      const prNum = kimiRecordNumber(prRaw, "number");
      const prState = kimiRecordString(prRaw, "state");
      const prUrl = kimiRecordNonEmptyString(prRaw, "url");
      if (
        prNum !== undefined &&
        prUrl !== undefined &&
        (prState === "open" || prState === "closed" || prState === "merged")
      ) {
        pullRequest = { number: prNum, state: prState, url: prUrl };
      }
    }
    if (branch !== undefined || pullRequest !== undefined) {
      git = {
        ...(branch !== undefined ? { branch } : {}),
        ...(pullRequest !== undefined ? { pull_request: pullRequest } : {}),
      };
    }
  }
  return {
    id,
    workspace_id: workspaceId,
    title,
    activity,
    ...(workspaceRoot !== undefined ? { workspace_root: workspaceRoot } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(environmentId !== undefined ? { environment_id: environmentId } : {}),
    ...(environmentCwd !== undefined ? { environment_cwd: environmentCwd } : {}),
    ...(createdAt !== undefined ? { created_at: createdAt } : {}),
    ...(updatedAt !== undefined ? { updated_at: updatedAt } : {}),
    ...(pendingInteraction !== undefined ? { pending_interaction: pendingInteraction } : {}),
    ...(lastTurnOutcome !== undefined ? { last_turn_outcome: lastTurnOutcome } : {}),
    ...(archived !== undefined ? { archived } : {}),
    ...(archivedAt !== undefined ? { archived_at: archivedAt } : {}),
    ...(lastPrompt !== undefined ? { last_prompt: lastPrompt } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(git !== undefined ? { git } : {}),
    ...(hostId !== undefined ? { host_id: hostId } : {}),
  };
}

export interface KimiSessionProfileResult {
  readonly session: KimiSession;
  readonly agent: KimiAgentState;
}

export function parseKimiSessionProfileResult(raw: unknown): KimiSessionProfileResult | undefined {
  const session = parseKimiSession(kimiRecordField(raw, "session"));
  const agent = parseKimiAgentState(kimiRecordField(raw, "agent"));
  if (session === undefined || agent === undefined) return undefined;
  return { session, agent };
}

// ── Prompts & Content ─────────────────────────────────────────────────────────

export type KimiMessageMediaSource =
  | { readonly kind: "url"; readonly url: string; readonly id?: string }
  | { readonly kind: "base64"; readonly media_type: string; readonly data: string }
  | { readonly kind: "file"; readonly file_id: string }
  | { readonly kind: "session_media"; readonly file_id: string }
  | { readonly kind: "path"; readonly path: string };

export type KimiMessageContentInput =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "image";
      readonly source: KimiMessageMediaSource;
      readonly name?: string;
    }
  | {
      readonly type: "video";
      readonly source: KimiMessageMediaSource;
      readonly name?: string;
    }
  | {
      readonly type: "file";
      readonly file_id?: string;
      readonly path?: string;
      readonly name?: string;
      readonly media_type?: string;
      readonly size?: number;
    }
  | { readonly type: "thinking"; readonly thinking: string; readonly signature?: string };

export interface KimiPromptSkillInput {
  readonly name: string;
  readonly path?: string;
  readonly args?: string;
}

export interface KimiPromptSubmission {
  readonly prompt_id: string;
  readonly user_message_id: string;
  readonly status: "running" | "queued" | "blocked" | "failed";
  readonly content: ReadonlyArray<unknown>;
  readonly created_at?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export function parseKimiPromptSubmission(raw: unknown): KimiPromptSubmission | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const promptId = kimiRecordNonEmptyString(raw, "prompt_id");
  const userMessageId = kimiRecordNonEmptyString(raw, "user_message_id");
  const status = kimiRecordString(raw, "status");
  const content = kimiRecordArray(raw, "content") ?? [];
  if (
    promptId === undefined ||
    userMessageId === undefined ||
    (status !== "running" && status !== "queued" && status !== "blocked" && status !== "failed")
  ) {
    return undefined;
  }
  const createdAt = kimiRecordTimestamp(raw, "created_at");
  const metadata = kimiRecordObject(raw, "metadata");
  return {
    prompt_id: promptId,
    user_message_id: userMessageId,
    status,
    content,
    ...(createdAt !== undefined ? { created_at: createdAt } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

// ── Turns & Items ─────────────────────────────────────────────────────────────

export interface KimiTurnUsage {
  readonly input_other: number;
  readonly output: number;
  readonly input_cache_read: number;
  readonly input_cache_creation: number;
}

export function parseKimiTurnUsage(raw: unknown): KimiTurnUsage | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const inputOther = kimiRecordNumber(raw, "input_other");
  const output = kimiRecordNumber(raw, "output");
  const inputCacheRead = kimiRecordNumber(raw, "input_cache_read");
  const inputCacheCreation = kimiRecordNumber(raw, "input_cache_creation");
  if (
    inputOther === undefined ||
    output === undefined ||
    inputCacheRead === undefined ||
    inputCacheCreation === undefined
  ) {
    return undefined;
  }
  return {
    input_other: inputOther,
    output,
    input_cache_read: inputCacheRead,
    input_cache_creation: inputCacheCreation,
  };
}

export interface KimiTurnError {
  readonly code: string;
  readonly message: string;
  readonly name?: string;
  readonly status_code?: number;
  readonly request_id?: string;
  readonly retryable?: boolean;
  readonly provider_error_code?: string;
}

export function parseKimiTurnError(raw: unknown): KimiTurnError | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const code = kimiRecordString(raw, "code");
  const message = kimiRecordString(raw, "message");
  if (code === undefined || message === undefined) return undefined;
  const name = kimiRecordString(raw, "name");
  const statusCode = kimiRecordNumber(raw, "status_code");
  const requestId = kimiRecordString(raw, "request_id");
  const retryable = kimiRecordBoolean(raw, "retryable");
  const providerErrorCode = kimiRecordString(raw, "provider_error_code");
  return {
    code,
    message,
    ...(name !== undefined ? { name } : {}),
    ...(statusCode !== undefined ? { status_code: statusCode } : {}),
    ...(requestId !== undefined ? { request_id: requestId } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
    ...(providerErrorCode !== undefined ? { provider_error_code: providerErrorCode } : {}),
  };
}

export interface KimiTurnRetry {
  readonly attempt: number;
  readonly next_attempt: number;
  readonly max_attempts: number;
  readonly delay_ms: number;
  readonly error: {
    readonly name: string;
    readonly message: string;
    readonly status_code?: number;
  };
}

export function parseKimiTurnRetry(raw: unknown): KimiTurnRetry | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const attempt = kimiRecordNumber(raw, "attempt");
  const nextAttempt = kimiRecordNumber(raw, "next_attempt");
  const maxAttempts = kimiRecordNumber(raw, "max_attempts");
  const delayMs = kimiRecordNumber(raw, "delay_ms");
  const errObj = kimiRecordObject(raw, "error");
  const errName = kimiRecordString(errObj, "name");
  const errMessage = kimiRecordString(errObj, "message");
  if (
    attempt === undefined ||
    nextAttempt === undefined ||
    maxAttempts === undefined ||
    delayMs === undefined ||
    errName === undefined ||
    errMessage === undefined
  ) {
    return undefined;
  }
  const statusCode = kimiRecordNumber(errObj, "status_code");
  return {
    attempt,
    next_attempt: nextAttempt,
    max_attempts: maxAttempts,
    delay_ms: delayMs,
    error: {
      name: errName,
      message: errMessage,
      ...(statusCode !== undefined ? { status_code: statusCode } : {}),
    },
  };
}

export interface KimiTurnStep {
  readonly index: number;
  readonly outcome: KimiTurnOutcome;
  readonly started_at?: string;
  readonly ended_at?: string;
  readonly finish_reason?: string;
  readonly usage?: KimiTurnUsage;
}

export function parseKimiTurnStep(raw: unknown): KimiTurnStep | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const index = kimiRecordNumber(raw, "index");
  const outcome = parseTurnOutcome(kimiRecordString(raw, "outcome"));
  if (index === undefined || outcome === undefined) return undefined;
  const startedAt = kimiRecordTimestamp(raw, "started_at");
  const endedAt = kimiRecordTimestamp(raw, "ended_at");
  const finishReason = kimiRecordString(raw, "finish_reason");
  const usage = parseKimiTurnUsage(kimiRecordField(raw, "usage"));
  return {
    index,
    outcome,
    ...(startedAt !== undefined ? { started_at: startedAt } : {}),
    ...(endedAt !== undefined ? { ended_at: endedAt } : {}),
    ...(finishReason !== undefined ? { finish_reason: finishReason } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

export interface KimiItemBase {
  readonly item_id: string;
  readonly step_index?: number;
  readonly status: "running" | "ended";
  readonly outcome?: KimiTurnOutcome;
  readonly created_at?: string;
  readonly debug?: Readonly<Record<string, unknown>>;
}

export interface KimiUserMessageAttachment {
  readonly kind: "image" | "video" | "audio" | "file";
  readonly file_id?: string;
  readonly url?: string;
  readonly name?: string;
  readonly media_type?: string;
  readonly size?: number;
  readonly ordinal: number;
}

export interface KimiUserMessageItem extends KimiItemBase {
  readonly type: "user_message";
  readonly prompt_ids: ReadonlyArray<string>;
  readonly placement: "opener" | "steer";
  readonly origin: Readonly<Record<string, unknown>>;
  readonly text: string;
  readonly attachments: ReadonlyArray<KimiUserMessageAttachment>;
  readonly skills: ReadonlyArray<KimiPromptSkillInput>;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface KimiAssistantMessageItem extends KimiItemBase {
  readonly type: "assistant_message";
  readonly text: string;
}

export interface KimiReasoningItem extends KimiItemBase {
  readonly type: "reasoning";
  readonly text: string;
  readonly started_at?: string;
  readonly duration_ms?: number;
}

export type KimiToolCallStage = "input" | "awaiting_approval" | "executing";

export interface KimiToolCallMedia {
  readonly kind: "image" | "video" | "audio";
  readonly file_id?: string;
  readonly url?: string;
  readonly media_type?: string;
}

export interface KimiToolCallAgentRef {
  readonly agent_id: string;
  readonly role: "child" | "member";
  readonly swarm_index?: number;
  readonly task_id?: string;
}

export interface KimiToolCallItem extends KimiItemBase {
  readonly type: "tool_call";
  readonly name: string;
  readonly stage?: KimiToolCallStage;
  readonly input?: unknown;
  readonly input_text?: string;
  readonly display?: unknown;
  readonly output?: string;
  readonly media?: ReadonlyArray<KimiToolCallMedia>;
  readonly error?: string;
  readonly note?: string;
  readonly fields?: Readonly<Record<string, unknown>>;
  readonly task_id?: string;
  readonly interaction_id?: string;
  readonly agent_refs?: ReadonlyArray<KimiToolCallAgentRef>;
  readonly started_at?: string;
  readonly ended_at?: string;
}

export interface KimiNotificationItem extends KimiItemBase {
  readonly type: "notification";
  readonly notification_id: string;
  readonly title: string;
  readonly body: string;
  readonly severity: "info" | "warning" | "error";
  readonly notification_type: string;
  readonly source: { readonly kind: string; readonly id: string };
  readonly task_id?: string;
  readonly agent_id?: string;
  readonly output?: {
    readonly file?: string;
    readonly preview?: string;
    readonly bytes?: number;
    readonly truncated?: boolean;
  };
  readonly answer?: {
    readonly answers: Readonly<Record<string, string | true>>;
    readonly note?: string;
  };
}

export interface KimiSystemCompactionItem extends KimiItemBase {
  readonly type: "system";
  readonly kind: "compaction";
  readonly trigger: "manual" | "auto";
  readonly instruction?: string;
  readonly tokens_before?: number;
  readonly tokens_after?: number;
  readonly compacted_count?: number;
  readonly summary?: string;
  readonly error?: KimiTurnError;
}

export interface KimiSystemForkBoundaryItem extends KimiItemBase {
  readonly type: "system";
  readonly kind: "fork_boundary";
  readonly source: "btw" | "fork";
  readonly forked_from: { readonly agent_id: string };
}

export type KimiSystemItem = KimiSystemCompactionItem | KimiSystemForkBoundaryItem;

export type KimiItem =
  | KimiUserMessageItem
  | KimiAssistantMessageItem
  | KimiReasoningItem
  | KimiToolCallItem
  | KimiNotificationItem
  | KimiSystemItem;

function parseToolCallStage(raw: string | undefined): KimiToolCallStage | undefined {
  switch (raw) {
    case "input":
    case "awaiting_approval":
    case "executing":
      return raw;
    default:
      return undefined;
  }
}

function parseToolCallMediaArray(raw: unknown): ReadonlyArray<KimiToolCallMedia> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: KimiToolCallMedia[] = [];
  for (const entry of raw) {
    const kind = kimiRecordString(entry, "kind");
    if (kind !== "image" && kind !== "video" && kind !== "audio") continue;
    const fileId = kimiRecordNonEmptyString(entry, "file_id");
    const url = kimiRecordNonEmptyString(entry, "url");
    const mediaType = kimiRecordNonEmptyString(entry, "media_type");
    items.push({
      kind,
      ...(fileId !== undefined ? { file_id: fileId } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(mediaType !== undefined ? { media_type: mediaType } : {}),
    });
  }
  return items;
}

function parseToolCallAgentRefs(raw: unknown): ReadonlyArray<KimiToolCallAgentRef> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const refs: KimiToolCallAgentRef[] = [];
  for (const entry of raw) {
    const agentId = kimiRecordNonEmptyString(entry, "agent_id");
    const role = kimiRecordString(entry, "role");
    if (agentId === undefined || (role !== "child" && role !== "member")) continue;
    const swarmIndex = kimiRecordNumber(entry, "swarm_index");
    const taskId = kimiRecordNonEmptyString(entry, "task_id");
    refs.push({
      agent_id: agentId,
      role,
      ...(swarmIndex !== undefined ? { swarm_index: swarmIndex } : {}),
      ...(taskId !== undefined ? { task_id: taskId } : {}),
    });
  }
  return refs;
}

function parseItemBase(raw: KimiRecord): KimiItemBase | undefined {
  const itemId = kimiRecordNonEmptyString(raw, "item_id");
  const status = kimiRecordString(raw, "status");
  if (itemId === undefined || (status !== "running" && status !== "ended")) return undefined;
  const stepIndex = kimiRecordNumber(raw, "step_index");
  const outcome = parseTurnOutcome(kimiRecordString(raw, "outcome"));
  const createdAt = kimiRecordTimestamp(raw, "created_at");
  const debug = kimiRecordObject(raw, "debug");
  return {
    item_id: itemId,
    status,
    ...(stepIndex !== undefined ? { step_index: stepIndex } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(createdAt !== undefined ? { created_at: createdAt } : {}),
    ...(debug !== undefined ? { debug } : {}),
  };
}

export function parseKimiItem(raw: unknown): KimiItem | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const base = parseItemBase(raw);
  if (base === undefined) return undefined;
  const type = kimiRecordString(raw, "type");
  switch (type) {
    case "user_message": {
      const placementRaw = kimiRecordString(raw, "placement");
      const placement = placementRaw === "steer" ? "steer" : "opener";
      const text = kimiRecordString(raw, "text") ?? "";
      const promptIds = kimiRecordStringArray(raw, "prompt_ids") ?? [];
      const origin = kimiRecordObject(raw, "origin") ?? { kind: "user" };
      const attachmentsRaw = kimiRecordArray(raw, "attachments") ?? [];
      const attachments: KimiUserMessageAttachment[] = [];
      for (const att of attachmentsRaw) {
        const kind = kimiRecordString(att, "kind");
        const ordinal = kimiRecordNumber(att, "ordinal");
        if (
          (kind !== "image" && kind !== "video" && kind !== "audio" && kind !== "file") ||
          ordinal === undefined
        ) {
          continue;
        }
        const fileId = kimiRecordNonEmptyString(att, "file_id");
        const url = kimiRecordNonEmptyString(att, "url");
        const name = kimiRecordString(att, "name");
        const mediaType = kimiRecordNonEmptyString(att, "media_type");
        const size = kimiRecordNumber(att, "size");
        attachments.push({
          kind,
          ordinal,
          ...(fileId !== undefined ? { file_id: fileId } : {}),
          ...(url !== undefined ? { url } : {}),
          ...(name !== undefined ? { name } : {}),
          ...(mediaType !== undefined ? { media_type: mediaType } : {}),
          ...(size !== undefined ? { size } : {}),
        });
      }
      const skillsRaw = kimiRecordArray(raw, "skills") ?? [];
      const skills: KimiPromptSkillInput[] = [];
      for (const skill of skillsRaw) {
        const name = kimiRecordNonEmptyString(skill, "name");
        if (name === undefined) continue;
        const skillPath = kimiRecordString(skill, "path");
        const args = kimiRecordString(skill, "args");
        skills.push({
          name,
          ...(skillPath !== undefined ? { path: skillPath } : {}),
          ...(args !== undefined ? { args } : {}),
        });
      }
      const metadata = kimiRecordObject(raw, "metadata");
      return {
        ...base,
        type: "user_message",
        prompt_ids: promptIds,
        placement,
        origin,
        text,
        attachments,
        skills,
        ...(metadata !== undefined ? { metadata } : {}),
      };
    }
    case "assistant_message": {
      return {
        ...base,
        type: "assistant_message",
        text: kimiRecordString(raw, "text") ?? "",
      };
    }
    case "reasoning": {
      const startedAt = kimiRecordTimestamp(raw, "started_at");
      const durationMs = kimiRecordNumber(raw, "duration_ms");
      return {
        ...base,
        type: "reasoning",
        text: kimiRecordString(raw, "text") ?? "",
        ...(startedAt !== undefined ? { started_at: startedAt } : {}),
        ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
      };
    }
    case "tool_call": {
      const name = kimiRecordString(raw, "name");
      if (name === undefined) return undefined;
      const stage = parseToolCallStage(kimiRecordString(raw, "stage"));
      const inputText = kimiRecordString(raw, "input_text");
      const output = kimiRecordString(raw, "output");
      const media = parseToolCallMediaArray(raw["media"]);
      const error = kimiRecordString(raw, "error");
      const note = kimiRecordString(raw, "note");
      const fields = kimiRecordObject(raw, "fields");
      const taskId = kimiRecordNonEmptyString(raw, "task_id");
      const interactionId = kimiRecordNonEmptyString(raw, "interaction_id");
      const agentRefs = parseToolCallAgentRefs(raw["agent_refs"]);
      const startedAt = kimiRecordTimestamp(raw, "started_at");
      const endedAt = kimiRecordTimestamp(raw, "ended_at");
      return {
        ...base,
        type: "tool_call",
        name,
        ...(stage !== undefined ? { stage } : {}),
        ...("input" in raw && raw["input"] !== undefined ? { input: raw["input"] } : {}),
        ...(inputText !== undefined ? { input_text: inputText } : {}),
        ...("display" in raw && raw["display"] !== undefined ? { display: raw["display"] } : {}),
        ...(output !== undefined ? { output } : {}),
        ...(media !== undefined ? { media } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(note !== undefined ? { note } : {}),
        ...(fields !== undefined ? { fields } : {}),
        ...(taskId !== undefined ? { task_id: taskId } : {}),
        ...(interactionId !== undefined ? { interaction_id: interactionId } : {}),
        ...(agentRefs !== undefined ? { agent_refs: agentRefs } : {}),
        ...(startedAt !== undefined ? { started_at: startedAt } : {}),
        ...(endedAt !== undefined ? { ended_at: endedAt } : {}),
      };
    }
    case "notification": {
      const notificationId = kimiRecordString(raw, "notification_id") ?? base.item_id;
      const title = kimiRecordString(raw, "title") ?? "";
      const body = kimiRecordString(raw, "body") ?? "";
      const severityRaw = kimiRecordString(raw, "severity");
      const severity = severityRaw === "warning" || severityRaw === "error" ? severityRaw : "info";
      const notificationType = kimiRecordString(raw, "notification_type") ?? "";
      const sourceObj = kimiRecordObject(raw, "source");
      const source = {
        kind: kimiRecordString(sourceObj, "kind") ?? "",
        id: kimiRecordString(sourceObj, "id") ?? "",
      };
      const taskId = kimiRecordNonEmptyString(raw, "task_id");
      const agentId = kimiRecordNonEmptyString(raw, "agent_id");
      const outputObj = kimiRecordObject(raw, "output");
      const answerObj = kimiRecordObject(raw, "answer");
      return {
        ...base,
        type: "notification",
        notification_id: notificationId,
        title,
        body,
        severity,
        notification_type: notificationType,
        source,
        ...(taskId !== undefined ? { task_id: taskId } : {}),
        ...(agentId !== undefined ? { agent_id: agentId } : {}),
        ...(outputObj !== undefined
          ? {
              output: {
                ...(kimiRecordString(outputObj, "file") !== undefined
                  ? { file: kimiRecordString(outputObj, "file")! }
                  : {}),
                ...(kimiRecordString(outputObj, "preview") !== undefined
                  ? { preview: kimiRecordString(outputObj, "preview")! }
                  : {}),
                ...(kimiRecordNumber(outputObj, "bytes") !== undefined
                  ? { bytes: kimiRecordNumber(outputObj, "bytes")! }
                  : {}),
                ...(kimiRecordBoolean(outputObj, "truncated") !== undefined
                  ? { truncated: kimiRecordBoolean(outputObj, "truncated")! }
                  : {}),
              },
            }
          : {}),
        ...(answerObj !== undefined && kimiRecordObject(answerObj, "answers") !== undefined
          ? {
              answer: {
                answers: Object.fromEntries(
                  Object.entries(kimiRecordObject(answerObj, "answers")!).filter(
                    (entry): entry is [string, string | true] =>
                      typeof entry[1] === "string" || entry[1] === true,
                  ),
                ),
                ...(kimiRecordString(answerObj, "note") !== undefined
                  ? { note: kimiRecordString(answerObj, "note")! }
                  : {}),
              },
            }
          : {}),
      };
    }
    case "system": {
      const kind = kimiRecordString(raw, "kind");
      if (kind === "compaction") {
        const trigger = kimiRecordString(raw, "trigger") === "manual" ? "manual" : "auto";
        const instruction = kimiRecordString(raw, "instruction");
        const tokensBefore = kimiRecordNumber(raw, "tokens_before");
        const tokensAfter = kimiRecordNumber(raw, "tokens_after");
        const compactedCount = kimiRecordNumber(raw, "compacted_count");
        const summary = kimiRecordString(raw, "summary");
        const error = parseKimiTurnError(kimiRecordField(raw, "error"));
        return {
          ...base,
          type: "system",
          kind: "compaction",
          trigger,
          ...(instruction !== undefined ? { instruction } : {}),
          ...(tokensBefore !== undefined ? { tokens_before: tokensBefore } : {}),
          ...(tokensAfter !== undefined ? { tokens_after: tokensAfter } : {}),
          ...(compactedCount !== undefined ? { compacted_count: compactedCount } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(error !== undefined ? { error } : {}),
        };
      }
      if (kind === "fork_boundary") {
        const source = kimiRecordString(raw, "source") === "btw" ? "btw" : "fork";
        const forkedFromObj = kimiRecordObject(raw, "forked_from");
        const agentId = kimiRecordNonEmptyString(forkedFromObj, "agent_id") ?? KIMI_MAIN_AGENT_ID;
        return {
          ...base,
          type: "system",
          kind: "fork_boundary",
          source,
          forked_from: { agent_id: agentId },
        };
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

export type KimiTurnEndReason =
  | "user_cancelled"
  | "aborted"
  | "max_steps"
  | "error"
  | "filtered"
  | "blocked";

export type KimiTurnContinuation = "turn" | "background" | "none";

export interface KimiTurnHeader {
  readonly turn_id: string;
  readonly ordinal: number;
  readonly kind: "agent" | "system";
  readonly status: "running" | "ended";
  readonly outcome?: KimiTurnOutcome;
  readonly end_reason?: KimiTurnEndReason;
  readonly continuation?: KimiTurnContinuation;
  readonly error?: KimiTurnError;
  readonly retry?: KimiTurnRetry;
  readonly turn_number?: number;
  readonly started_at?: string;
  readonly ended_at?: string;
  readonly duration_ms?: number;
  readonly usage?: KimiTurnUsage;
  readonly steps: ReadonlyArray<KimiTurnStep>;
}

export interface KimiTurn extends KimiTurnHeader {
  readonly items: ReadonlyArray<KimiItem>;
}

export interface KimiTurnsPage {
  readonly turns: ReadonlyArray<KimiTurn>;
  readonly has_more: boolean;
}

function parseTurnEndReason(raw: string | undefined): KimiTurnEndReason | undefined {
  switch (raw) {
    case "user_cancelled":
    case "aborted":
    case "max_steps":
    case "error":
    case "filtered":
    case "blocked":
      return raw;
    default:
      return undefined;
  }
}

function parseTurnContinuation(raw: string | undefined): KimiTurnContinuation | undefined {
  switch (raw) {
    case "turn":
    case "background":
    case "none":
      return raw;
    default:
      return undefined;
  }
}

export function parseKimiTurnHeader(raw: unknown): KimiTurnHeader | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const turnId = kimiRecordNonEmptyString(raw, "turn_id");
  const ordinal = kimiRecordNumber(raw, "ordinal");
  const kind = kimiRecordString(raw, "kind");
  const status = kimiRecordString(raw, "status");
  if (
    turnId === undefined ||
    ordinal === undefined ||
    (kind !== "agent" && kind !== "system") ||
    (status !== "running" && status !== "ended")
  ) {
    return undefined;
  }
  const outcome = parseTurnOutcome(kimiRecordString(raw, "outcome"));
  const endReason = parseTurnEndReason(kimiRecordString(raw, "end_reason"));
  const continuation = parseTurnContinuation(kimiRecordString(raw, "continuation"));
  const error = parseKimiTurnError(kimiRecordField(raw, "error"));
  const retry = parseKimiTurnRetry(kimiRecordField(raw, "retry"));
  const turnNumber = kimiRecordNumber(raw, "turn_number");
  const startedAt = kimiRecordTimestamp(raw, "started_at");
  const endedAt = kimiRecordTimestamp(raw, "ended_at");
  const durationMs = kimiRecordNumber(raw, "duration_ms");
  const usage = parseKimiTurnUsage(kimiRecordField(raw, "usage"));
  const stepsRaw = kimiRecordArray(raw, "steps") ?? [];
  const steps: KimiTurnStep[] = [];
  for (const stepRaw of stepsRaw) {
    const step = parseKimiTurnStep(stepRaw);
    if (step !== undefined) steps.push(step);
  }
  return {
    turn_id: turnId,
    ordinal,
    kind,
    status,
    steps,
    ...(outcome !== undefined ? { outcome } : {}),
    ...(endReason !== undefined ? { end_reason: endReason } : {}),
    ...(continuation !== undefined ? { continuation } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(retry !== undefined ? { retry } : {}),
    ...(turnNumber !== undefined ? { turn_number: turnNumber } : {}),
    ...(startedAt !== undefined ? { started_at: startedAt } : {}),
    ...(endedAt !== undefined ? { ended_at: endedAt } : {}),
    ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

export function parseKimiTurn(raw: unknown): KimiTurn | undefined {
  const header = parseKimiTurnHeader(raw);
  if (header === undefined) return undefined;
  const itemsRaw = kimiRecordArray(raw, "items") ?? [];
  const items: KimiItem[] = [];
  for (const itemRaw of itemsRaw) {
    const item = parseKimiItem(itemRaw);
    if (item !== undefined) items.push(item);
  }
  return { ...header, items };
}

export function parseKimiTurnsPage(raw: unknown): KimiTurnsPage | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const turnsRaw = kimiRecordArray(raw, "turns");
  if (turnsRaw === undefined) return undefined;
  const turns: KimiTurn[] = [];
  for (const turnRaw of turnsRaw) {
    const turn = parseKimiTurn(turnRaw);
    if (turn !== undefined) turns.push(turn);
  }
  return {
    turns,
    has_more: kimiRecordBoolean(raw, "has_more") ?? false,
  };
}

// ── Interactions (Approval & Question) ────────────────────────────────────────

export type KimiInteractionOutcome =
  | "approved"
  | "rejected"
  | "cancelled"
  | "answered"
  | "dismissed";

export interface KimiApprovalRequest {
  readonly tool_name: string;
  readonly action: string;
  readonly tool_input_display?: unknown;
  readonly expires_at?: string;
}

export interface KimiApprovalResponse {
  readonly decision: "approved" | "rejected" | "cancelled";
  readonly scope?: "session";
  readonly feedback?: string;
  readonly selected_label?: string;
}

export interface KimiQuestionOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

export interface KimiQuestionSpec {
  readonly id: string;
  readonly question: string;
  readonly header?: string;
  readonly body?: string;
  readonly options: ReadonlyArray<KimiQuestionOption>;
  readonly multi_select?: boolean;
  readonly allow_other?: boolean;
  readonly other_label?: string;
  readonly other_description?: string;
}

export interface KimiQuestionRequest {
  readonly questions: ReadonlyArray<KimiQuestionSpec>;
}

export interface KimiQuestionResponseRecord {
  readonly answers: Readonly<Record<string, string | true>>;
  readonly method?: "enter" | "space" | "number_key" | "click";
}

interface KimiInteractionBase {
  readonly interaction_id: string;
  readonly session_id: string;
  readonly agent_id: string;
  readonly created_at?: string;
  readonly tool_call_id?: string;
  readonly status?: "pending" | "ended";
  readonly outcome?: KimiInteractionOutcome;
  readonly ended_at?: string;
}

export interface KimiApprovalInteraction extends KimiInteractionBase {
  readonly kind: "approval";
  readonly request: KimiApprovalRequest;
  readonly response?: KimiApprovalResponse;
}

export interface KimiQuestionInteraction extends KimiInteractionBase {
  readonly kind: "question";
  readonly request: KimiQuestionRequest;
  readonly response?: KimiQuestionResponseRecord;
}

export type KimiInteraction = KimiApprovalInteraction | KimiQuestionInteraction;

export interface KimiApprovalAnswerPayload {
  readonly kind: "approval";
  readonly decision: "approved" | "rejected" | "cancelled";
  readonly scope?: "session";
  readonly feedback?: string;
  readonly selected_label?: string;
}

export type KimiQuestionAnswerValue =
  | { readonly kind: "single"; readonly option_id: string }
  | { readonly kind: "multi"; readonly option_ids: ReadonlyArray<string> }
  | { readonly kind: "other"; readonly text: string }
  | {
      readonly kind: "multi_with_other";
      readonly option_ids: ReadonlyArray<string>;
      readonly other_text: string;
    }
  | { readonly kind: "skipped" };

export interface KimiQuestionAnswerPayload {
  readonly kind: "question";
  readonly answers?: Readonly<Record<string, KimiQuestionAnswerValue>>;
  readonly dismissed?: true;
  readonly method?: "enter" | "space" | "number_key" | "click";
}

export type KimiInteractionAnswerPayload = KimiApprovalAnswerPayload | KimiQuestionAnswerPayload;

export interface KimiInteractionAnswerResult {
  readonly outcome: KimiInteractionOutcome;
  readonly ended_at?: string;
}

function parseInteractionOutcome(raw: string | undefined): KimiInteractionOutcome | undefined {
  switch (raw) {
    case "approved":
    case "rejected":
    case "cancelled":
    case "answered":
    case "dismissed":
      return raw;
    default:
      return undefined;
  }
}

export function parseKimiInteraction(raw: unknown): KimiInteraction | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const interactionId = kimiRecordNonEmptyString(raw, "interaction_id");
  const sessionId = kimiRecordNonEmptyString(raw, "session_id");
  const agentId = kimiRecordNonEmptyString(raw, "agent_id");
  const kind = kimiRecordString(raw, "kind");
  const requestObj = kimiRecordObject(raw, "request");
  if (
    interactionId === undefined ||
    sessionId === undefined ||
    agentId === undefined ||
    requestObj === undefined
  ) {
    return undefined;
  }
  const createdAt = kimiRecordTimestamp(raw, "created_at");
  const toolCallId = kimiRecordNonEmptyString(raw, "tool_call_id");
  const statusRaw = kimiRecordString(raw, "status");
  const status = statusRaw === "pending" || statusRaw === "ended" ? statusRaw : undefined;
  const outcome = parseInteractionOutcome(kimiRecordString(raw, "outcome"));
  const endedAt = kimiRecordTimestamp(raw, "ended_at");
  const base: KimiInteractionBase = {
    interaction_id: interactionId,
    session_id: sessionId,
    agent_id: agentId,
    ...(createdAt !== undefined ? { created_at: createdAt } : {}),
    ...(toolCallId !== undefined ? { tool_call_id: toolCallId } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(endedAt !== undefined ? { ended_at: endedAt } : {}),
  };

  if (kind === "approval") {
    const toolName = kimiRecordNonEmptyString(requestObj, "tool_name");
    const action = kimiRecordString(requestObj, "action") ?? "";
    if (toolName === undefined) return undefined;
    const expiresAt = kimiRecordTimestamp(requestObj, "expires_at");
    const responseObj = kimiRecordObject(raw, "response");
    let response: KimiApprovalResponse | undefined;
    if (responseObj !== undefined) {
      const decision = kimiRecordString(responseObj, "decision");
      if (decision === "approved" || decision === "rejected" || decision === "cancelled") {
        const scope = kimiRecordString(responseObj, "scope") === "session" ? "session" : undefined;
        const feedback = kimiRecordString(responseObj, "feedback");
        const selectedLabel = kimiRecordString(responseObj, "selected_label");
        response = {
          decision,
          ...(scope !== undefined ? { scope } : {}),
          ...(feedback !== undefined ? { feedback } : {}),
          ...(selectedLabel !== undefined ? { selected_label: selectedLabel } : {}),
        };
      }
    }
    return {
      ...base,
      kind: "approval",
      request: {
        tool_name: toolName,
        action,
        ...("tool_input_display" in requestObj && requestObj["tool_input_display"] !== undefined
          ? { tool_input_display: requestObj["tool_input_display"] }
          : {}),
        ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
      },
      ...(response !== undefined ? { response } : {}),
    };
  }

  if (kind === "question") {
    const questionsRaw = kimiRecordArray(requestObj, "questions");
    if (questionsRaw === undefined) return undefined;
    const questions: KimiQuestionSpec[] = [];
    for (const qRaw of questionsRaw) {
      const id = kimiRecordNonEmptyString(qRaw, "id");
      const question = kimiRecordNonEmptyString(qRaw, "question");
      const optionsRaw = kimiRecordArray(qRaw, "options");
      if (id === undefined || question === undefined || optionsRaw === undefined) continue;
      const options: KimiQuestionOption[] = [];
      for (const optRaw of optionsRaw) {
        const optId = kimiRecordNonEmptyString(optRaw, "id");
        const optLabel = kimiRecordNonEmptyString(optRaw, "label");
        if (optId === undefined || optLabel === undefined) continue;
        const optDesc = kimiRecordString(optRaw, "description");
        options.push({
          id: optId,
          label: optLabel,
          ...(optDesc !== undefined ? { description: optDesc } : {}),
        });
      }
      const header = kimiRecordString(qRaw, "header");
      const body = kimiRecordString(qRaw, "body");
      const multiSelect = kimiRecordBoolean(qRaw, "multi_select");
      const allowOther = kimiRecordBoolean(qRaw, "allow_other");
      const otherLabel = kimiRecordString(qRaw, "other_label");
      const otherDescription = kimiRecordString(qRaw, "other_description");
      questions.push({
        id,
        question,
        options,
        ...(header !== undefined ? { header } : {}),
        ...(body !== undefined ? { body } : {}),
        ...(multiSelect !== undefined ? { multi_select: multiSelect } : {}),
        ...(allowOther !== undefined ? { allow_other: allowOther } : {}),
        ...(otherLabel !== undefined ? { other_label: otherLabel } : {}),
        ...(otherDescription !== undefined ? { other_description: otherDescription } : {}),
      });
    }
    const responseObj = kimiRecordObject(raw, "response");
    let response: KimiQuestionResponseRecord | undefined;
    if (responseObj !== undefined) {
      const answersObj = kimiRecordObject(responseObj, "answers");
      if (answersObj !== undefined) {
        const methodRaw = kimiRecordString(responseObj, "method");
        const method =
          methodRaw === "enter" ||
          methodRaw === "space" ||
          methodRaw === "number_key" ||
          methodRaw === "click"
            ? methodRaw
            : undefined;
        response = {
          answers: Object.fromEntries(
            Object.entries(answersObj).filter(
              (entry): entry is [string, string | true] =>
                typeof entry[1] === "string" || entry[1] === true,
            ),
          ),
          ...(method !== undefined ? { method } : {}),
        };
      }
    }
    return {
      ...base,
      kind: "question",
      request: { questions },
      ...(response !== undefined ? { response } : {}),
    };
  }

  return undefined;
}

export function parseKimiInteractionsResponse(raw: unknown): ReadonlyArray<KimiInteraction> {
  const items = kimiRecordArray(raw, "items");
  if (items === undefined) return [];
  const parsed: KimiInteraction[] = [];
  for (const item of items) {
    const interaction = parseKimiInteraction(item);
    if (interaction !== undefined) parsed.push(interaction);
  }
  return parsed;
}

export function parseKimiInteractionAnswerResult(
  raw: unknown,
): KimiInteractionAnswerResult | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const outcome = parseInteractionOutcome(kimiRecordString(raw, "outcome"));
  if (outcome === undefined) return undefined;
  const endedAt = kimiRecordTimestamp(raw, "ended_at");
  return {
    outcome,
    ...(endedAt !== undefined ? { ended_at: endedAt } : {}),
  };
}

// ── Wait, Undo, Skills, Files, MCP, Tasks, Todo, Goal ─────────────────────────

export interface KimiWaitResult {
  readonly session: KimiSession;
  readonly pending_interactions: ReadonlyArray<KimiInteraction>;
  readonly timed_out: boolean;
}

export function parseKimiWaitResult(raw: unknown): KimiWaitResult | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const session = parseKimiSession(kimiRecordField(raw, "session"));
  const timedOut = kimiRecordBoolean(raw, "timed_out");
  if (session === undefined || timedOut === undefined) return undefined;
  const pendingRaw = kimiRecordArray(raw, "pending_interactions") ?? [];
  const pending: KimiInteraction[] = [];
  for (const item of pendingRaw) {
    const parsed = parseKimiInteraction(item);
    if (parsed !== undefined) pending.push(parsed);
  }
  return {
    session,
    pending_interactions: pending,
    timed_out: timedOut,
  };
}

export interface KimiUndoResult {
  readonly removed_turn_ids: ReadonlyArray<string>;
}

export function parseKimiUndoResult(raw: unknown): KimiUndoResult | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const removed = kimiRecordStringArray(raw, "removed_turn_ids");
  if (removed === undefined) return undefined;
  return { removed_turn_ids: removed };
}

export interface KimiSkillItem {
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly source: "project" | "user" | "extra" | "builtin";
  readonly workspace_dir?: string;
  readonly type?: string;
  readonly disable_model_invocation?: boolean;
  readonly scopes?: ReadonlyArray<"tui" | "web">;
}

export function parseKimiSkillsResponse(raw: unknown): ReadonlyArray<KimiSkillItem> {
  const skillsRaw = kimiRecordArray(raw, "skills");
  if (skillsRaw === undefined) return [];
  const skills: KimiSkillItem[] = [];
  for (const entry of skillsRaw) {
    const name = kimiRecordNonEmptyString(entry, "name");
    const description = kimiRecordString(entry, "description");
    const skillPath = kimiRecordNonEmptyString(entry, "path");
    const source = kimiRecordString(entry, "source");
    if (
      name === undefined ||
      description === undefined ||
      skillPath === undefined ||
      (source !== "project" && source !== "user" && source !== "extra" && source !== "builtin")
    ) {
      continue;
    }
    const workspaceDir = kimiRecordNonEmptyString(entry, "workspace_dir");
    const type = kimiRecordNonEmptyString(entry, "type");
    const disableModelInvocation = kimiRecordBoolean(entry, "disable_model_invocation");
    const scopesRaw = kimiRecordStringArray(entry, "scopes");
    const scopes = scopesRaw?.filter((s): s is "tui" | "web" => s === "tui" || s === "web");
    skills.push({
      name,
      description,
      path: skillPath,
      source,
      ...(workspaceDir !== undefined ? { workspace_dir: workspaceDir } : {}),
      ...(type !== undefined ? { type } : {}),
      ...(disableModelInvocation !== undefined
        ? { disable_model_invocation: disableModelInvocation }
        : {}),
      ...(scopes !== undefined ? { scopes } : {}),
    });
  }
  return skills;
}

export function kimiSkillsToServerProviderSkills(
  skills: ReadonlyArray<KimiSkillItem>,
): ReadonlyArray<ServerProviderSkill> {
  const seen = new Set<string>();
  const converted: ServerProviderSkill[] = [];
  for (const skill of skills) {
    if (seen.has(skill.name)) continue;
    seen.add(skill.name);
    const description = skill.description.trim();
    converted.push({
      name: skill.name,
      path: skill.path,
      scope: skill.source,
      enabled: true,
      ...(description.length > 0 ? { description } : {}),
      ...(skill.disable_model_invocation === true ? { userInvocationOnly: true } : {}),
    });
  }
  return converted;
}

export interface KimiUploadedFile {
  readonly id: string;
  readonly name: string;
  readonly media_type: string;
  readonly size: number;
  readonly created_at?: string;
  readonly expires_at?: string;
}

export function parseKimiUploadedFile(raw: unknown): KimiUploadedFile | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const id = kimiRecordNonEmptyString(raw, "id");
  const name = kimiRecordNonEmptyString(raw, "name");
  const mediaType = kimiRecordNonEmptyString(raw, "media_type");
  const size = kimiRecordNumber(raw, "size");
  if (id === undefined || name === undefined || mediaType === undefined || size === undefined) {
    return undefined;
  }
  const createdAt = kimiRecordTimestamp(raw, "created_at");
  const expiresAt = kimiRecordTimestamp(raw, "expires_at");
  return {
    id,
    name,
    media_type: mediaType,
    size,
    ...(createdAt !== undefined ? { created_at: createdAt } : {}),
    ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
  };
}

export type KimiMcpServerConfig =
  | {
      readonly transport: "stdio";
      readonly command: string;
      readonly args?: ReadonlyArray<string>;
      readonly env?: Readonly<Record<string, string>>;
      readonly cwd?: string;
      readonly executor?: "local" | "kaos";
      readonly environment_id?: string;
      readonly enabled?: boolean;
      readonly deferred?: boolean;
      readonly startup_timeout_ms?: number;
      readonly tool_timeout_ms?: number;
      readonly enabled_tools?: ReadonlyArray<string>;
      readonly disabled_tools?: ReadonlyArray<string>;
      readonly env_keys?: ReadonlyArray<string>;
    }
  | {
      readonly transport: "http" | "sse";
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly auth?: "oauth";
      readonly bearer_token_env_var?: string;
      readonly enabled?: boolean;
      readonly deferred?: boolean;
      readonly startup_timeout_ms?: number;
      readonly tool_timeout_ms?: number;
      readonly enabled_tools?: ReadonlyArray<string>;
      readonly disabled_tools?: ReadonlyArray<string>;
      readonly header_keys?: ReadonlyArray<string>;
    };

export interface KimiMcpServerEntry {
  readonly name: string;
  readonly config: KimiMcpServerConfig;
  readonly source: "global" | "plugin" | "caller";
  readonly origin: string;
  readonly mutable: boolean;
  readonly plugin?: { readonly id: string; readonly name: string };
}

function parseStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function parseKimiMcpServerConfig(raw: unknown): KimiMcpServerConfig | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const transport = kimiRecordString(raw, "transport");
  const enabled = kimiRecordBoolean(raw, "enabled");
  const deferred = kimiRecordBoolean(raw, "deferred");
  const startupTimeoutMs = kimiRecordNumber(raw, "startup_timeout_ms");
  const toolTimeoutMs = kimiRecordNumber(raw, "tool_timeout_ms");
  const enabledTools = kimiRecordStringArray(raw, "enabled_tools");
  const disabledTools = kimiRecordStringArray(raw, "disabled_tools");
  const common = {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(deferred !== undefined ? { deferred } : {}),
    ...(startupTimeoutMs !== undefined ? { startup_timeout_ms: startupTimeoutMs } : {}),
    ...(toolTimeoutMs !== undefined ? { tool_timeout_ms: toolTimeoutMs } : {}),
    ...(enabledTools !== undefined ? { enabled_tools: enabledTools } : {}),
    ...(disabledTools !== undefined ? { disabled_tools: disabledTools } : {}),
  };
  if (transport === "stdio") {
    const command = kimiRecordNonEmptyString(raw, "command");
    if (command === undefined) return undefined;
    const args = kimiRecordStringArray(raw, "args");
    const env = parseStringRecord(raw["env"]);
    const cwd = kimiRecordString(raw, "cwd");
    const executorRaw = kimiRecordString(raw, "executor");
    const executor = executorRaw === "local" || executorRaw === "kaos" ? executorRaw : undefined;
    const environmentId = kimiRecordNonEmptyString(raw, "environment_id");
    const envKeys = kimiRecordStringArray(raw, "env_keys");
    return {
      transport: "stdio",
      command,
      ...common,
      ...(args !== undefined ? { args } : {}),
      ...(env !== undefined ? { env } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(executor !== undefined ? { executor } : {}),
      ...(environmentId !== undefined ? { environment_id: environmentId } : {}),
      ...(envKeys !== undefined ? { env_keys: envKeys } : {}),
    };
  }
  if (transport === "http" || transport === "sse") {
    const url = kimiRecordNonEmptyString(raw, "url");
    if (url === undefined) return undefined;
    const headers = parseStringRecord(raw["headers"]);
    const auth = kimiRecordString(raw, "auth") === "oauth" ? "oauth" : undefined;
    const bearerTokenEnvVar = kimiRecordNonEmptyString(raw, "bearer_token_env_var");
    const headerKeys = kimiRecordStringArray(raw, "header_keys");
    return {
      transport,
      url,
      ...common,
      ...(headers !== undefined ? { headers } : {}),
      ...(auth !== undefined ? { auth } : {}),
      ...(bearerTokenEnvVar !== undefined ? { bearer_token_env_var: bearerTokenEnvVar } : {}),
      ...(headerKeys !== undefined ? { header_keys: headerKeys } : {}),
    };
  }
  return undefined;
}

export function parseKimiMcpServersResponse(raw: unknown): ReadonlyArray<KimiMcpServerEntry> {
  if (!Array.isArray(raw)) return [];
  const entries: KimiMcpServerEntry[] = [];
  for (const item of raw) {
    const name = kimiRecordNonEmptyString(item, "name");
    const config = parseKimiMcpServerConfig(kimiRecordField(item, "config"));
    const source = kimiRecordString(item, "source");
    const origin = kimiRecordString(item, "origin");
    const mutable = kimiRecordBoolean(item, "mutable");
    if (
      name === undefined ||
      config === undefined ||
      origin === undefined ||
      mutable === undefined ||
      (source !== "global" && source !== "plugin" && source !== "caller")
    ) {
      continue;
    }
    const pluginObj = kimiRecordObject(item, "plugin");
    const pluginId = kimiRecordNonEmptyString(pluginObj, "id");
    const pluginName = kimiRecordNonEmptyString(pluginObj, "name");
    entries.push({
      name,
      config,
      source,
      origin,
      mutable,
      ...(pluginId !== undefined && pluginName !== undefined
        ? { plugin: { id: pluginId, name: pluginName } }
        : {}),
    });
  }
  return entries;
}

export interface KimiTask {
  readonly task_id: string;
  readonly kind: "shell" | "subagent" | "other";
  readonly status: "running" | "ended";
  readonly outcome?: "completed" | "failed" | "timed_out" | "killed" | "lost";
  readonly phase?: "working" | "suspended";
  readonly detached: boolean;
  readonly description?: string;
  readonly child_agent_id?: string;
  readonly parent_tool_call_id?: string;
  readonly swarm_index?: number;
  readonly command?: string;
  readonly started_at?: string;
  readonly ended_at?: string;
  readonly result_summary?: string;
  readonly error?: string;
  readonly state_reason?: string;
  readonly model?: string;
  readonly thinking?: string;
}

export function parseKimiTask(raw: unknown): KimiTask | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const taskId = kimiRecordNonEmptyString(raw, "task_id");
  const kind = kimiRecordString(raw, "kind");
  const status = kimiRecordString(raw, "status");
  const detached = kimiRecordBoolean(raw, "detached");
  if (
    taskId === undefined ||
    (kind !== "shell" && kind !== "subagent" && kind !== "other") ||
    (status !== "running" && status !== "ended") ||
    detached === undefined
  ) {
    return undefined;
  }
  const outcomeRaw = kimiRecordString(raw, "outcome");
  const outcome =
    outcomeRaw === "completed" ||
    outcomeRaw === "failed" ||
    outcomeRaw === "timed_out" ||
    outcomeRaw === "killed" ||
    outcomeRaw === "lost"
      ? outcomeRaw
      : undefined;
  const phaseRaw = kimiRecordString(raw, "phase");
  const phase = phaseRaw === "working" || phaseRaw === "suspended" ? phaseRaw : undefined;
  const description = kimiRecordString(raw, "description");
  const childAgentId = kimiRecordNonEmptyString(raw, "child_agent_id");
  const parentToolCallId = kimiRecordNonEmptyString(raw, "parent_tool_call_id");
  const swarmIndex = kimiRecordNumber(raw, "swarm_index");
  const command = kimiRecordString(raw, "command");
  const startedAt = kimiRecordTimestamp(raw, "started_at");
  const endedAt = kimiRecordTimestamp(raw, "ended_at");
  const resultSummary = kimiRecordString(raw, "result_summary");
  const error = kimiRecordString(raw, "error");
  const stateReason = kimiRecordString(raw, "state_reason");
  const model = kimiRecordNonEmptyString(raw, "model");
  const thinking = kimiRecordNonEmptyString(raw, "thinking");
  return {
    task_id: taskId,
    kind,
    status,
    detached,
    ...(outcome !== undefined ? { outcome } : {}),
    ...(phase !== undefined ? { phase } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(childAgentId !== undefined ? { child_agent_id: childAgentId } : {}),
    ...(parentToolCallId !== undefined ? { parent_tool_call_id: parentToolCallId } : {}),
    ...(swarmIndex !== undefined ? { swarm_index: swarmIndex } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(startedAt !== undefined ? { started_at: startedAt } : {}),
    ...(endedAt !== undefined ? { ended_at: endedAt } : {}),
    ...(resultSummary !== undefined ? { result_summary: resultSummary } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(stateReason !== undefined ? { state_reason: stateReason } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
  };
}

export interface KimiTodoItem {
  readonly title: string;
  readonly status: "pending" | "in_progress" | "done";
}

export interface KimiGoal {
  readonly objective: string;
  readonly status: "active" | "paused" | "blocked" | "complete";
  readonly completion_criterion?: string;
  readonly turns_used: number;
  readonly tokens_used: number;
  readonly wall_clock_ms: number;
}

// ── WebSocket Frames (`asyncapi.json` 3.1.0) ──────────────────────────────────

export type KimiWsClientFrame =
  | {
      readonly type: "subscribe";
      readonly request_id: string;
      readonly session_id: string;
      readonly agent_ids?: ReadonlyArray<string>;
    }
  | {
      readonly type: "unsubscribe";
      readonly request_id: string;
      readonly session_id: string;
      readonly agent_ids?: ReadonlyArray<string>;
    }
  | {
      readonly type: "task.watch";
      readonly request_id: string;
      readonly session_id: string;
      readonly agent_id: string;
      readonly task_id: string;
      readonly since_offset?: number;
      readonly tail_bytes?: number;
    }
  | {
      readonly type: "task.unwatch";
      readonly request_id: string;
      readonly session_id: string;
      readonly agent_id: string;
      readonly task_id: string;
    }
  | {
      readonly type: "task.stop";
      readonly request_id: string;
      readonly session_id: string;
      readonly agent_id: string;
      readonly task_id: string;
    }
  | {
      readonly type: "task.background";
      readonly request_id: string;
      readonly session_id: string;
      readonly agent_id: string;
      readonly task_id: string;
    }
  | { readonly type: "pong" };

export interface KimiWsPingFrame {
  readonly type: "ping";
}

export interface KimiWsResponseFrame {
  readonly type: "response";
  readonly request_id: string;
  readonly code: number;
  readonly msg?: string;
  readonly task?: KimiTask;
}

export interface KimiWsSessionEventFrame {
  readonly type: "session";
  readonly change: "created" | "updated" | "archived" | "restored" | "deleted";
  readonly session: KimiSession;
  readonly event_created_at?: string;
}

export interface KimiWsWorkspaceEventFrame {
  readonly type: "workspace";
  readonly change: "created" | "updated" | "deleted";
  readonly workspace: KimiWorkspace;
  readonly event_created_at?: string;
}

export interface KimiWsConfigEventFrame {
  readonly type: "config";
  readonly config: KimiConfig;
  readonly event_created_at?: string;
}

export interface KimiWsInvalidatedEventFrame {
  readonly type: "invalidated";
  readonly kind: "models" | "plugins";
  readonly event_created_at?: string;
}

export type KimiWsInteractionFrame = KimiInteraction & {
  readonly type: "interaction";
  readonly status: "pending" | "ended";
  readonly event_created_at?: string;
};

export interface KimiWsAgentFrame extends KimiAgentState {
  readonly type: "agent";
  readonly session_id: string;
  readonly agent_id: string;
  readonly event_created_at?: string;
}

export interface KimiWsContextFrame {
  readonly type: "context";
  readonly session_id: string;
  readonly agent_id: string;
  readonly context_tokens: number;
  readonly max_context_tokens?: number;
  readonly event_created_at?: string;
}

export interface KimiWsGoalFrame {
  readonly type: "goal";
  readonly session_id: string;
  readonly agent_id: string;
  readonly goal?: KimiGoal;
  readonly event_created_at?: string;
}

export interface KimiWsTodoFrame {
  readonly type: "todo";
  readonly session_id: string;
  readonly agent_id: string;
  readonly items: ReadonlyArray<KimiTodoItem>;
  readonly event_created_at?: string;
}

export interface KimiWsTurnsFrame {
  readonly type: "turns";
  readonly session_id: string;
  readonly agent_id: string;
  readonly turns: ReadonlyArray<KimiTurn>;
  readonly has_more: boolean;
  readonly event_created_at?: string;
}

export interface KimiWsTurnsRemovedFrame {
  readonly type: "turns.removed";
  readonly session_id: string;
  readonly agent_id: string;
  readonly turn_ids: ReadonlyArray<string>;
  readonly event_created_at?: string;
}

export interface KimiWsTurnsFailedFrame {
  readonly type: "turns.failed";
  readonly session_id: string;
  readonly agent_id: string;
  readonly code: number;
  readonly msg: string;
  readonly event_created_at?: string;
}

export interface KimiWsTurnFrame {
  readonly type: "turn.started" | "turn.ended";
  readonly session_id: string;
  readonly agent_id: string;
  readonly turn: KimiTurnHeader;
  readonly event_created_at?: string;
}

export interface KimiWsTurnUpdatedFrame {
  readonly type: "turn.updated";
  readonly session_id: string;
  readonly agent_id: string;
  readonly turn_id: string;
  readonly step?: KimiTurnStep;
  readonly retry?: KimiTurnRetry;
  readonly event_created_at?: string;
}

export interface KimiWsItemFrame {
  readonly type: "item.started" | "item.ended";
  readonly session_id: string;
  readonly agent_id: string;
  readonly turn_id: string;
  readonly item: KimiItem;
  readonly event_created_at?: string;
}

export interface KimiWsItemUpdatedFrame {
  readonly type: "item.updated";
  readonly session_id: string;
  readonly agent_id: string;
  readonly turn_id: string;
  readonly item_id: string;
  readonly set: Partial<Omit<KimiToolCallItem, "type" | "item_id">>;
  readonly event_created_at?: string;
}

export interface KimiWsItemDeltaFrame {
  readonly type: "item.delta";
  readonly session_id: string;
  readonly agent_id: string;
  readonly turn_id: string;
  readonly item_id: string;
  readonly field: "text" | "input_text" | "output";
  readonly delta: string;
  readonly event_created_at?: string;
}

export interface KimiWsItemRemovedFrame {
  readonly type: "item.removed";
  readonly session_id: string;
  readonly agent_id: string;
  readonly turn_id: string;
  readonly item_id: string;
  readonly event_created_at?: string;
}

export interface KimiWsTaskListFrame {
  readonly type: "task.list";
  readonly session_id: string;
  readonly agent_id: string;
  readonly tasks: ReadonlyArray<KimiTask>;
}

export interface KimiWsTaskFrame extends KimiTask {
  readonly type: "task";
  readonly session_id: string;
  readonly agent_id: string;
  readonly event_created_at?: string;
}

export interface KimiWsTaskOutputFrame {
  readonly type: "task.output";
  readonly session_id: string;
  readonly agent_id: string;
  readonly task_id: string;
  readonly offset: number;
  readonly text: string;
}

export interface KimiWsNoticeFrame {
  readonly type: "notice";
  readonly session_id: string;
  readonly agent_id: string;
  readonly level: "info" | "warning" | "error";
  readonly title: string;
  readonly detail?: string;
  readonly code?: string;
  readonly event_created_at?: string;
}

export type KimiWsServerFrame =
  | KimiWsPingFrame
  | KimiWsResponseFrame
  | KimiWsSessionEventFrame
  | KimiWsWorkspaceEventFrame
  | KimiWsConfigEventFrame
  | KimiWsInvalidatedEventFrame
  | KimiWsInteractionFrame
  | KimiWsAgentFrame
  | KimiWsContextFrame
  | KimiWsGoalFrame
  | KimiWsTodoFrame
  | KimiWsTurnsFrame
  | KimiWsTurnsRemovedFrame
  | KimiWsTurnsFailedFrame
  | KimiWsTurnFrame
  | KimiWsTurnUpdatedFrame
  | KimiWsItemFrame
  | KimiWsItemUpdatedFrame
  | KimiWsItemDeltaFrame
  | KimiWsItemRemovedFrame
  | KimiWsTaskListFrame
  | KimiWsTaskFrame
  | KimiWsTaskOutputFrame
  | KimiWsNoticeFrame;

function parseToolCallPatch(raw: KimiRecord): Partial<Omit<KimiToolCallItem, "type" | "item_id">> {
  const stepIndex = kimiRecordNumber(raw, "step_index");
  const statusRaw = kimiRecordString(raw, "status");
  const status = statusRaw === "running" || statusRaw === "ended" ? statusRaw : undefined;
  const outcome = parseTurnOutcome(kimiRecordString(raw, "outcome"));
  const createdAt = kimiRecordTimestamp(raw, "created_at");
  const name = kimiRecordString(raw, "name");
  const stage = parseToolCallStage(kimiRecordString(raw, "stage"));
  const inputText = kimiRecordString(raw, "input_text");
  const output = kimiRecordString(raw, "output");
  const media = parseToolCallMediaArray(raw["media"]);
  const error = kimiRecordString(raw, "error");
  const note = kimiRecordString(raw, "note");
  const fields = kimiRecordObject(raw, "fields");
  const taskId = kimiRecordNonEmptyString(raw, "task_id");
  const interactionId = kimiRecordNonEmptyString(raw, "interaction_id");
  const agentRefs = parseToolCallAgentRefs(raw["agent_refs"]);
  const startedAt = kimiRecordTimestamp(raw, "started_at");
  const endedAt = kimiRecordTimestamp(raw, "ended_at");
  const debug = kimiRecordObject(raw, "debug");
  return {
    ...(stepIndex !== undefined ? { step_index: stepIndex } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(createdAt !== undefined ? { created_at: createdAt } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(stage !== undefined ? { stage } : {}),
    ...("input" in raw && raw["input"] !== undefined ? { input: raw["input"] } : {}),
    ...(inputText !== undefined ? { input_text: inputText } : {}),
    ...("display" in raw && raw["display"] !== undefined ? { display: raw["display"] } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(media !== undefined ? { media } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(fields !== undefined ? { fields } : {}),
    ...(taskId !== undefined ? { task_id: taskId } : {}),
    ...(interactionId !== undefined ? { interaction_id: interactionId } : {}),
    ...(agentRefs !== undefined ? { agent_refs: agentRefs } : {}),
    ...(startedAt !== undefined ? { started_at: startedAt } : {}),
    ...(endedAt !== undefined ? { ended_at: endedAt } : {}),
    ...(debug !== undefined ? { debug } : {}),
  };
}

export function parseKimiWsServerFrame(raw: unknown): KimiWsServerFrame | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return undefined;
  const type = kimiRecordString(raw, "type");
  const eventCreatedAt = kimiRecordTimestamp(raw, "event_created_at");
  switch (type) {
    case "ping":
      return { type: "ping" };
    case "response": {
      const requestId = kimiRecordString(raw, "request_id");
      const code = kimiRecordNumber(raw, "code");
      if (requestId === undefined || code === undefined) return undefined;
      const msg = kimiRecordString(raw, "msg");
      const task = parseKimiTask(kimiRecordField(raw, "task"));
      return {
        type: "response",
        request_id: requestId,
        code,
        ...(msg !== undefined ? { msg } : {}),
        ...(task !== undefined ? { task } : {}),
      };
    }
    case "session": {
      const change = kimiRecordString(raw, "change");
      const session = parseKimiSession(kimiRecordField(raw, "session"));
      if (
        session === undefined ||
        (change !== "created" &&
          change !== "updated" &&
          change !== "archived" &&
          change !== "restored" &&
          change !== "deleted")
      ) {
        return undefined;
      }
      return {
        type: "session",
        change,
        session,
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    case "workspace": {
      const change = kimiRecordString(raw, "change");
      const workspace = parseKimiWorkspace(kimiRecordField(raw, "workspace"));
      if (
        workspace === undefined ||
        (change !== "created" && change !== "updated" && change !== "deleted")
      ) {
        return undefined;
      }
      return {
        type: "workspace",
        change,
        workspace,
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    case "config": {
      const config = parseKimiConfig(kimiRecordField(raw, "config"));
      if (config === undefined) return undefined;
      return {
        type: "config",
        config,
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    case "invalidated": {
      const kind = kimiRecordString(raw, "kind");
      if (kind !== "models" && kind !== "plugins") return undefined;
      return {
        type: "invalidated",
        kind,
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    case "interaction": {
      const parsed = parseKimiInteraction(raw);
      if (parsed === undefined || parsed.status === undefined) return undefined;
      return {
        ...parsed,
        type: "interaction",
        status: parsed.status,
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    case "agent": {
      const sessionId = kimiRecordNonEmptyString(raw, "session_id");
      const agentId = kimiRecordNonEmptyString(raw, "agent_id");
      const state = parseKimiAgentState(raw);
      if (sessionId === undefined || agentId === undefined || state === undefined) return undefined;
      return {
        ...state,
        type: "agent",
        session_id: sessionId,
        agent_id: agentId,
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    case "context": {
      const sessionId = kimiRecordNonEmptyString(raw, "session_id");
      const agentId = kimiRecordNonEmptyString(raw, "agent_id");
      const contextTokens = kimiRecordNumber(raw, "context_tokens");
      if (sessionId === undefined || agentId === undefined || contextTokens === undefined) {
        return undefined;
      }
      const maxContextTokens = kimiRecordNumber(raw, "max_context_tokens");
      return {
        type: "context",
        session_id: sessionId,
        agent_id: agentId,
        context_tokens: contextTokens,
        ...(maxContextTokens !== undefined ? { max_context_tokens: maxContextTokens } : {}),
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    case "goal": {
      const sessionId = kimiRecordNonEmptyString(raw, "session_id");
      const agentId = kimiRecordNonEmptyString(raw, "agent_id");
      if (sessionId === undefined || agentId === undefined) return undefined;
      const goalRaw = kimiRecordObject(raw, "goal");
      let goal: KimiGoal | undefined;
      if (goalRaw !== undefined) {
        const objective = kimiRecordString(goalRaw, "objective");
        const status = kimiRecordString(goalRaw, "status");
        const turnsUsed = kimiRecordNumber(goalRaw, "turns_used");
        const tokensUsed = kimiRecordNumber(goalRaw, "tokens_used");
        const wallClockMs = kimiRecordNumber(goalRaw, "wall_clock_ms");
        if (
          objective !== undefined &&
          (status === "active" ||
            status === "paused" ||
            status === "blocked" ||
            status === "complete") &&
          turnsUsed !== undefined &&
          tokensUsed !== undefined &&
          wallClockMs !== undefined
        ) {
          const criterion = kimiRecordString(goalRaw, "completion_criterion");
          goal = {
            objective,
            status,
            turns_used: turnsUsed,
            tokens_used: tokensUsed,
            wall_clock_ms: wallClockMs,
            ...(criterion !== undefined ? { completion_criterion: criterion } : {}),
          };
        }
      }
      return {
        type: "goal",
        session_id: sessionId,
        agent_id: agentId,
        ...(goal !== undefined ? { goal } : {}),
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    case "todo": {
      const sessionId = kimiRecordNonEmptyString(raw, "session_id");
      const agentId = kimiRecordNonEmptyString(raw, "agent_id");
      const itemsRaw = kimiRecordArray(raw, "items");
      if (sessionId === undefined || agentId === undefined || itemsRaw === undefined) {
        return undefined;
      }
      const items: KimiTodoItem[] = [];
      for (const entry of itemsRaw) {
        const title = kimiRecordString(entry, "title");
        const status = kimiRecordString(entry, "status");
        if (
          title !== undefined &&
          (status === "pending" || status === "in_progress" || status === "done")
        ) {
          items.push({ title, status });
        }
      }
      return {
        type: "todo",
        session_id: sessionId,
        agent_id: agentId,
        items,
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    case "turns": {
      const sessionId = kimiRecordNonEmptyString(raw, "session_id");
      const agentId = kimiRecordNonEmptyString(raw, "agent_id");
      const page = parseKimiTurnsPage(raw);
      if (sessionId === undefined || agentId === undefined || page === undefined) return undefined;
      return {
        type: "turns",
        session_id: sessionId,
        agent_id: agentId,
        turns: page.turns,
        has_more: page.has_more,
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    case "turns.removed": {
      const sessionId = kimiRecordNonEmptyString(raw, "session_id");
      const agentId = kimiRecordNonEmptyString(raw, "agent_id");
      const turnIds = kimiRecordStringArray(raw, "turn_ids");
      if (sessionId === undefined || agentId === undefined || turnIds === undefined) {
        return undefined;
      }
      return {
        type: "turns.removed",
        session_id: sessionId,
        agent_id: agentId,
        turn_ids: turnIds,
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    case "turns.failed": {
      const sessionId = kimiRecordNonEmptyString(raw, "session_id");
      const agentId = kimiRecordNonEmptyString(raw, "agent_id");
      const code = kimiRecordNumber(raw, "code");
      const msg = kimiRecordString(raw, "msg");
      if (
        sessionId === undefined ||
        agentId === undefined ||
        code === undefined ||
        msg === undefined
      ) {
        return undefined;
      }
      return {
        type: "turns.failed",
        session_id: sessionId,
        agent_id: agentId,
        code,
        msg,
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    case "turn.started":
    case "turn.ended": {
      const sessionId = kimiRecordNonEmptyString(raw, "session_id");
      const agentId = kimiRecordNonEmptyString(raw, "agent_id");
      const turn = parseKimiTurnHeader(kimiRecordField(raw, "turn"));
      if (sessionId === undefined || agentId === undefined || turn === undefined) return undefined;
      return {
        type,
        session_id: sessionId,
        agent_id: agentId,
        turn,
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    case "turn.updated": {
      const sessionId = kimiRecordNonEmptyString(raw, "session_id");
      const agentId = kimiRecordNonEmptyString(raw, "agent_id");
      const turnId = kimiRecordNonEmptyString(raw, "turn_id");
      if (sessionId === undefined || agentId === undefined || turnId === undefined)
        return undefined;
      const step = parseKimiTurnStep(kimiRecordField(raw, "step"));
      const retry = parseKimiTurnRetry(kimiRecordField(raw, "retry"));
      return {
        type: "turn.updated",
        session_id: sessionId,
        agent_id: agentId,
        turn_id: turnId,
        ...(step !== undefined ? { step } : {}),
        ...(retry !== undefined ? { retry } : {}),
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    case "item.started":
    case "item.ended": {
      const sessionId = kimiRecordNonEmptyString(raw, "session_id");
      const agentId = kimiRecordNonEmptyString(raw, "agent_id");
      const turnId = kimiRecordNonEmptyString(raw, "turn_id");
      const item = parseKimiItem(kimiRecordField(raw, "item"));
      if (
        sessionId === undefined ||
        agentId === undefined ||
        turnId === undefined ||
        item === undefined
      ) {
        return undefined;
      }
      return {
        type,
        session_id: sessionId,
        agent_id: agentId,
        turn_id: turnId,
        item,
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    case "item.updated": {
      const sessionId = kimiRecordNonEmptyString(raw, "session_id");
      const agentId = kimiRecordNonEmptyString(raw, "agent_id");
      const turnId = kimiRecordNonEmptyString(raw, "turn_id");
      const itemId = kimiRecordNonEmptyString(raw, "item_id");
      const setObj = kimiRecordObject(raw, "set");
      if (
        sessionId === undefined ||
        agentId === undefined ||
        turnId === undefined ||
        itemId === undefined ||
        setObj === undefined
      ) {
        return undefined;
      }
      return {
        type: "item.updated",
        session_id: sessionId,
        agent_id: agentId,
        turn_id: turnId,
        item_id: itemId,
        set: parseToolCallPatch(setObj),
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    case "item.delta": {
      const sessionId = kimiRecordNonEmptyString(raw, "session_id");
      const agentId = kimiRecordNonEmptyString(raw, "agent_id");
      const turnId = kimiRecordNonEmptyString(raw, "turn_id");
      const itemId = kimiRecordNonEmptyString(raw, "item_id");
      const field = kimiRecordString(raw, "field");
      const delta = kimiRecordString(raw, "delta");
      if (
        sessionId === undefined ||
        agentId === undefined ||
        turnId === undefined ||
        itemId === undefined ||
        (field !== "text" && field !== "input_text" && field !== "output") ||
        delta === undefined
      ) {
        return undefined;
      }
      return {
        type: "item.delta",
        session_id: sessionId,
        agent_id: agentId,
        turn_id: turnId,
        item_id: itemId,
        field,
        delta,
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    case "item.removed": {
      const sessionId = kimiRecordNonEmptyString(raw, "session_id");
      const agentId = kimiRecordNonEmptyString(raw, "agent_id");
      const turnId = kimiRecordNonEmptyString(raw, "turn_id");
      const itemId = kimiRecordNonEmptyString(raw, "item_id");
      if (
        sessionId === undefined ||
        agentId === undefined ||
        turnId === undefined ||
        itemId === undefined
      ) {
        return undefined;
      }
      return {
        type: "item.removed",
        session_id: sessionId,
        agent_id: agentId,
        turn_id: turnId,
        item_id: itemId,
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    case "task.list": {
      const sessionId = kimiRecordNonEmptyString(raw, "session_id");
      const agentId = kimiRecordNonEmptyString(raw, "agent_id");
      const tasksRaw = kimiRecordArray(raw, "tasks");
      if (sessionId === undefined || agentId === undefined || tasksRaw === undefined) {
        return undefined;
      }
      const tasks: KimiTask[] = [];
      for (const taskRaw of tasksRaw) {
        const task = parseKimiTask(taskRaw);
        if (task !== undefined) tasks.push(task);
      }
      return {
        type: "task.list",
        session_id: sessionId,
        agent_id: agentId,
        tasks,
      };
    }
    case "task": {
      const sessionId = kimiRecordNonEmptyString(raw, "session_id");
      const agentId = kimiRecordNonEmptyString(raw, "agent_id");
      const task = parseKimiTask(raw);
      if (sessionId === undefined || agentId === undefined || task === undefined) return undefined;
      return {
        ...task,
        type: "task",
        session_id: sessionId,
        agent_id: agentId,
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    case "task.output": {
      const sessionId = kimiRecordNonEmptyString(raw, "session_id");
      const agentId = kimiRecordNonEmptyString(raw, "agent_id");
      const taskId = kimiRecordNonEmptyString(raw, "task_id");
      const offset = kimiRecordNumber(raw, "offset");
      const text = kimiRecordString(raw, "text");
      if (
        sessionId === undefined ||
        agentId === undefined ||
        taskId === undefined ||
        offset === undefined ||
        text === undefined
      ) {
        return undefined;
      }
      return {
        type: "task.output",
        session_id: sessionId,
        agent_id: agentId,
        task_id: taskId,
        offset,
        text,
      };
    }
    case "notice": {
      const sessionId = kimiRecordNonEmptyString(raw, "session_id");
      const agentId = kimiRecordNonEmptyString(raw, "agent_id");
      const level = kimiRecordString(raw, "level");
      const title = kimiRecordString(raw, "title");
      if (
        sessionId === undefined ||
        agentId === undefined ||
        (level !== "info" && level !== "warning" && level !== "error") ||
        title === undefined
      ) {
        return undefined;
      }
      const detail = kimiRecordString(raw, "detail");
      const code = kimiRecordNonEmptyString(raw, "code");
      return {
        type: "notice",
        session_id: sessionId,
        agent_id: agentId,
        level,
        title,
        ...(detail !== undefined ? { detail } : {}),
        ...(code !== undefined ? { code } : {}),
        ...(eventCreatedAt !== undefined ? { event_created_at: eventCreatedAt } : {}),
      };
    }
    default:
      return undefined;
  }
}

export function extractKimiWsFrameSessionId(frame: KimiWsServerFrame): string | undefined {
  if ("session_id" in frame) return frame.session_id;
  if (frame.type === "session") return frame.session.id;
  return undefined;
}

// ── CLI `kimi -p --output-format stream-json` Parser ──────────────────────────

export interface KimiStreamJsonResult {
  readonly assistantText: string;
  readonly sessionId?: string;
  readonly version?: string;
  readonly error?: string;
}

export function parseKimiStreamJsonOutput(stdout: string): KimiStreamJsonResult {
  const parts: string[] = [];
  let sessionId: string | undefined;
  let version: string | undefined;
  let error: string | undefined;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    const record = parseKimiJsonRecord(trimmed);
    if (record === undefined) continue;
    const role = kimiRecordString(record, "role");
    const type = kimiRecordString(record, "type");
    if (role === "meta") {
      if (type === "system.version") {
        version = kimiRecordNonEmptyString(record, "version") ?? version;
      } else if (type === "session.resume_hint") {
        sessionId = kimiRecordNonEmptyString(record, "session_id") ?? sessionId;
      } else if (type === "error") {
        error =
          kimiRecordNonEmptyString(record, "message") ??
          kimiRecordNonEmptyString(record, "content") ??
          error;
      }
      continue;
    }
    if (role === "assistant") {
      const content = record["content"];
      if (typeof content === "string") {
        parts.push(content);
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (kimiRecordString(block, "type") === "text") {
            const text = kimiRecordString(block, "text");
            if (text !== undefined) parts.push(text);
          }
        }
      }
    }
  }

  return {
    assistantText: parts.join(""),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}
