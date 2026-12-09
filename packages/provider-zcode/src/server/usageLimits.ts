import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@n1code/contracts";
import { clampPercent, makeUsageLimits } from "@n1code/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";

import {
  ZCODE_BIGMODEL_API_KEY_ENV_VAR,
  ZCODE_BIGMODEL_USAGE_API_KEY_ENV_VAR,
  ZCODE_BIGMODEL_USAGE_QUOTA_URL_ENV_VAR,
  ZCODE_ZAI_API_KEY_ENV_VAR,
  resolveZcodeDataBaseDir,
} from "../settings.ts";
import {
  parseZcodeJsonRecord,
  zcodeRecordArray,
  zcodeRecordBoolean,
  zcodeRecordNonEmptyString,
  zcodeRecordNumber,
  zcodeRecordObject,
} from "./protocol.ts";

const ZCODE_CODING_PLAN_QUOTA_PATH = "/api/monitor/usage/quota/limit";
const ZCODE_START_PLAN_BALANCE_PATH = "/api/v1/zcode-plan/billing/balance";
const ZCODE_QUOTA_TIMEOUT = Duration.seconds(5);
const ZCODE_FIVE_HOUR_MINS = 5 * 60;
const ZCODE_WEEKLY_MINS = 7 * 24 * 60;

export type ZcodeQuotaRegion = "cn" | "global";

const ZCODE_QUOTA_DEFAULT_ORIGIN: Readonly<Record<ZcodeQuotaRegion, string>> = {
  cn: "https://bigmodel.cn",
  global: "https://api.z.ai",
};

const ZCODE_START_PLAN_DEFAULT_ORIGIN = "https://zcode.z.ai";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return Predicate.isObject(value) && !Array.isArray(value) ? value : undefined;
}

function asNumeric(value: unknown): number | undefined {
  if (Predicate.isNumber(value) && Number.isFinite(value)) return value;
  if (Predicate.isString(value)) {
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function epochMillisToIso(value: unknown): string | undefined {
  const ms = asNumeric(value);
  if (ms === undefined || ms <= 0) return undefined;
  const parsed = DateTime.make(ms);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

function unixSecondsToIso(value: unknown): string | undefined {
  const sec = asNumeric(value);
  if (sec === undefined || sec <= 0) return undefined;
  // Support callers that occasionally pass epoch ms instead of seconds.
  const ms = sec > 10_000_000_000 ? sec : sec * 1000;
  const parsed = DateTime.make(ms);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

function extractCodingPlanUsedPercent(entry: Record<string, unknown>): number | undefined {
  const percentage = asNumeric(entry["percentage"]);
  if (percentage !== undefined) {
    return clampPercent(percentage);
  }
  const usage = asNumeric(entry["usage"]);
  if (usage !== undefined && usage > 0) {
    const remaining = asNumeric(entry["remaining"]);
    if (remaining !== undefined) {
      return clampPercent(((usage - remaining) / usage) * 100);
    }
    const currentValue = asNumeric(entry["currentValue"]);
    if (currentValue !== undefined) {
      return clampPercent((currentValue / usage) * 100);
    }
  }
  return undefined;
}

/**
 * Maps GLM Coding Plan `/api/monitor/usage/quota/limit` response into N1 Code
 * `ServerProviderUsageLimits` (`percentage` is **USED** 0..100).
 */
export function parseZcodeCodingPlanQuota(
  raw: unknown,
  checkedAt: string,
): ServerProviderUsageLimits | undefined {
  const root = asRecord(raw);
  if (root === undefined) return undefined;

  const code = zcodeRecordNumber(root, "code");
  if (code !== undefined && code !== 0 && code !== 200) return undefined;
  if (zcodeRecordBoolean(root, "success") === false) return undefined;

  const data = zcodeRecordObject(root, "data");
  const rawLimits = zcodeRecordArray(data, "limits");
  if (rawLimits === undefined || rawLimits.length === 0) return undefined;

  const windows: ServerProviderUsageWindow[] = [];
  const seenIds = new Set<string>();

  for (const item of rawLimits) {
    const entry = asRecord(item);
    if (entry === undefined) continue;
    const type = zcodeRecordNonEmptyString(entry, "type")?.toUpperCase();
    const usedPercent = extractCodingPlanUsedPercent(entry);
    if (type === undefined || usedPercent === undefined) continue;

    const unit = zcodeRecordNumber(entry, "unit");
    const count = zcodeRecordNumber(entry, "number");
    const resetsAt = epochMillisToIso(entry["nextResetTime"]);

    if (type === "TOKENS_LIMIT" || type === "CREDIT_LIMIT") {
      if (unit === 3 && count !== undefined && count > 0) {
        const id = count === 5 ? "zcode_5h" : `zcode_${count}h`;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        windows.push({
          id,
          kind: "session",
          label: count === 5 ? "5-hour" : `${count}-hour`,
          usedPercent,
          windowDurationMins: count === 5 ? ZCODE_FIVE_HOUR_MINS : Math.round(count * 60),
          ...(resetsAt !== undefined ? { resetsAt } : {}),
        });
        continue;
      }
      if (unit === 6) {
        const id = "zcode_weekly";
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        windows.push({
          id,
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          windowDurationMins: ZCODE_WEEKLY_MINS,
          ...(resetsAt !== undefined ? { resetsAt } : {}),
        });
        continue;
      }
    }

    if (type === "TIME_LIMIT") {
      const id = "zcode_mcp";
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      windows.push({
        id,
        kind: "other",
        label: "MCP / Tools",
        usedPercent,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      });
    }
  }

  if (windows.length === 0) return undefined;
  return makeUsageLimits({ checkedAt, windows });
}

function inferStartPlanWindowKind(period: string | undefined): ServerProviderUsageWindow["kind"] {
  const lower = period?.toLowerCase() ?? "";
  if (lower.includes("week")) return "weekly";
  if (lower.includes("month")) return "monthly";
  if (lower.includes("hour") || lower.includes("day")) return "session";
  return "other";
}

/**
 * Maps ZCode Start Plan `/api/v1/zcode-plan/billing/balance` response into
 * `ServerProviderUsageLimits`.
 */
export function parseZcodeStartPlanBalance(
  raw: unknown,
  checkedAt: string,
): ServerProviderUsageLimits | undefined {
  const root = asRecord(raw);
  if (root === undefined) return undefined;

  const code = zcodeRecordNumber(root, "code");
  if (code !== undefined && code !== 0 && code !== 200) return undefined;

  const data = zcodeRecordObject(root, "data");
  const rawBalances = zcodeRecordArray(data, "balances");
  if (rawBalances === undefined || rawBalances.length === 0) return undefined;

  const plans = zcodeRecordArray(data, "plans") ?? [];
  const periodByEntitlement = new Map<string, string>();
  for (const rawPlan of plans) {
    const plan = asRecord(rawPlan);
    const entitlements = zcodeRecordArray(plan, "entitlements") ?? [];
    for (const rawEnt of entitlements) {
      const ent = asRecord(rawEnt);
      const entId = zcodeRecordNonEmptyString(ent, "entitlement_id");
      const period = zcodeRecordNonEmptyString(ent, "period");
      if (entId && period) {
        periodByEntitlement.set(entId, period);
      }
    }
  }

  const windows: ServerProviderUsageWindow[] = [];
  const seenIds = new Set<string>();

  for (let index = 0; index < rawBalances.length; index++) {
    const bucket = asRecord(rawBalances[index]);
    if (bucket === undefined) continue;
    const totalUnits = asNumeric(bucket["total_units"]);
    if (totalUnits === undefined || totalUnits <= 0) continue;

    const remainingUnits =
      asNumeric(bucket["remaining_units"]) ?? asNumeric(bucket["available_units"]);
    const usedUnits = asNumeric(bucket["used_units"]);

    let usedPercent: number | undefined;
    if (remainingUnits !== undefined) {
      usedPercent = clampPercent(((totalUnits - remainingUnits) / totalUnits) * 100);
    } else if (usedUnits !== undefined) {
      usedPercent = clampPercent((usedUnits / totalUnits) * 100);
    }
    if (usedPercent === undefined) continue;

    const bucketId = zcodeRecordNonEmptyString(bucket, "bucket_id") ?? String(index);
    const id = `zcode_balance_${bucketId}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const entitlementId = zcodeRecordNonEmptyString(bucket, "entitlement_id");
    const period = entitlementId ? periodByEntitlement.get(entitlementId) : undefined;
    const label = zcodeRecordNonEmptyString(bucket, "show_name") ?? "ZCode Plan";
    const resetsAt = unixSecondsToIso(bucket["expires_at"] ?? bucket["period_end"]);

    windows.push({
      id,
      kind: inferStartPlanWindowKind(period),
      label,
      usedPercent,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  }

  if (windows.length === 0) return undefined;
  return makeUsageLimits({ checkedAt, windows });
}

export interface ZcodeManualQuotaCredential {
  readonly apiKey: string;
  readonly region: ZcodeQuotaRegion;
  readonly isTeam: boolean;
}

/**
 * Reads manual API-key credentials from `<dataBaseDir>/.zcode/v2/provider_config.json`.
 * Never throws, mutates files, or logs credentials.
 */
export const readZcodeManualQuotaCredentials = Effect.fn(
  "ZcodeUsageLimits.readManualQuotaCredentials",
)(function* (
  dataBaseDir: string,
  personalConfigPath?: string,
): Effect.fn.Return<
  ReadonlyArray<ZcodeManualQuotaCredential>,
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configPath =
    personalConfigPath ?? path.join(dataBaseDir, ".zcode", "v2", "provider_config.json");
  const rawText = yield* fs.readFileString(configPath).pipe(Effect.orElseSucceed(() => undefined));
  if (rawText === undefined) return [];

  const root = parseZcodeJsonRecord(rawText);
  const configObj = zcodeRecordObject(root, "config");
  const rulesObj = zcodeRecordObject(configObj, "providerConfigRules");
  const providerRules = zcodeRecordArray(rulesObj, "providerRules") ?? [];

  const credentials: ZcodeManualQuotaCredential[] = [];
  for (const rawRule of providerRules) {
    const rule = asRecord(rawRule);
    if (rule === undefined) continue;
    const providerId = zcodeRecordNonEmptyString(rule, "providerId") ?? "";
    const templateId = zcodeRecordNonEmptyString(rule, "templateId") ?? "";
    const ruleConfig = zcodeRecordObject(rule, "config");
    const access = zcodeRecordObject(ruleConfig, "access");
    const apiKey = zcodeRecordNonEmptyString(access, "apiKey");
    if (apiKey === undefined) continue;
    const combined = `${providerId} ${templateId}`.toLowerCase();
    const region: ZcodeQuotaRegion = combined.includes("zai") ? "global" : "cn";
    const isTeam = combined.includes("team");
    credentials.push({ apiKey, region, isTeam });
  }
  return credentials;
});

function buildCodingPlanQuotaUrl(
  region: ZcodeQuotaRegion,
  environment: NodeJS.ProcessEnv,
  options?: { readonly isTeam?: boolean; readonly customUrl?: string },
): string {
  const customUrl = options?.customUrl?.trim();
  const baseUrl =
    customUrl && customUrl.length > 0
      ? customUrl
      : new URL(
          ZCODE_CODING_PLAN_QUOTA_PATH,
          region === "global"
            ? environment["ZAI_BUSINESS_BASE_URL"]?.trim() || ZCODE_QUOTA_DEFAULT_ORIGIN.global
            : environment["BIGMODEL_API_BASE_URL"]?.trim() || ZCODE_QUOTA_DEFAULT_ORIGIN.cn,
        ).toString();
  if (!options?.isTeam) return baseUrl;
  const url = new URL(baseUrl);
  url.searchParams.set("type", "2");
  return url.toString();
}

const fetchCodingPlanQuota = Effect.fn("ZcodeUsageLimits.fetchCodingPlanQuota")(function* (input: {
  readonly apiKey: string;
  readonly region: ZcodeQuotaRegion;
  readonly environment: NodeJS.ProcessEnv;
  readonly isTeam?: boolean;
  readonly customUrl?: string;
}): Effect.fn.Return<ServerProviderUsageLimits | undefined, never, HttpClient.HttpClient> {
  const httpClient = yield* HttpClient.HttpClient;
  const url = buildCodingPlanQuotaUrl(input.region, input.environment, {
    ...(input.isTeam !== undefined ? { isTeam: input.isTeam } : {}),
    ...(input.customUrl !== undefined ? { customUrl: input.customUrl } : {}),
  });
  const request = HttpClientRequest.get(url).pipe(
    HttpClientRequest.setHeader("Accept", "application/json"),
    HttpClientRequest.setHeader("authorization", input.apiKey),
  );
  const response = yield* httpClient.execute(request).pipe(
    Effect.flatMap((res) => (res.status >= 200 && res.status < 300 ? res.json : Effect.undefined)),
    Effect.timeoutOption(ZCODE_QUOTA_TIMEOUT),
    Effect.orElseSucceed(() => Option.none<unknown>()),
  );
  if (Option.isNone(response) || response.value === undefined) return undefined;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  return parseZcodeCodingPlanQuota(response.value, checkedAt);
});

const fetchStartPlanBalance = Effect.fn("ZcodeUsageLimits.fetchStartPlanBalance")(
  function* (input: {
    readonly jwtToken: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly version?: string | null | undefined;
  }): Effect.fn.Return<ServerProviderUsageLimits | undefined, never, HttpClient.HttpClient> {
    const httpClient = yield* HttpClient.HttpClient;
    const origin =
      input.environment["ZCODE_BASE_URL"]?.trim() ||
      input.environment["ZCODE_ENDPOINT_ORIGIN"]?.trim() ||
      ZCODE_START_PLAN_DEFAULT_ORIGIN;
    const url = new URL(ZCODE_START_PLAN_BALANCE_PATH, origin);
    if (input.version?.trim()) {
      url.searchParams.set("app_version", input.version.trim());
    }
    const request = HttpClientRequest.get(url.toString()).pipe(
      HttpClientRequest.setHeader("Accept", "application/json"),
      HttpClientRequest.setHeader("Authorization", `Bearer ${input.jwtToken}`),
    );
    const response = yield* httpClient.execute(request).pipe(
      Effect.flatMap((res) =>
        res.status >= 200 && res.status < 300 ? res.json : Effect.undefined,
      ),
      Effect.timeoutOption(ZCODE_QUOTA_TIMEOUT),
      Effect.orElseSucceed(() => Option.none<unknown>()),
    );
    if (Option.isNone(response) || response.value === undefined) return undefined;
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    return parseZcodeStartPlanBalance(response.value, checkedAt);
  },
);

/**
 * Probes ZCode's live GLM Coding Plan quota (5-hour + Weekly + optional MCP window) or
 * Start Plan balance using configured API keys / manual `provider_config.json` keys.
 * All errors are non-fatal and resolve to `undefined`.
 */
export const probeZcodeUsageLimits = Effect.fn("ZcodeUsageLimits.probe")(function* (input: {
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly version?: string | null | undefined;
  readonly personalConfigPath?: string | undefined;
}): Effect.fn.Return<
  ServerProviderUsageLimits | undefined,
  never,
  FileSystem.FileSystem | Path.Path | HttpClient.HttpClient
> {
  const { environment } = input;
  const customQuotaUrl =
    environment[ZCODE_BIGMODEL_USAGE_QUOTA_URL_ENV_VAR]?.trim() ||
    environment["BIGMODEL_USAGE_QUOTA_URL"]?.trim() ||
    undefined;

  // 1. Dedicated BigModel usage monitor API key override.
  const usageOverrideKey =
    environment[ZCODE_BIGMODEL_USAGE_API_KEY_ENV_VAR]?.trim() ||
    environment["BIGMODEL_USAGE_API_KEY"]?.trim();
  if (usageOverrideKey && usageOverrideKey.length > 0) {
    const result = yield* fetchCodingPlanQuota({
      apiKey: usageOverrideKey,
      region: "cn",
      environment,
      ...(customQuotaUrl !== undefined ? { customUrl: customQuotaUrl } : {}),
    });
    if (result !== undefined) return result;
  }

  // 2. BIGMODEL_API_KEY (CN first, fallback Global).
  const bigModelKey = environment[ZCODE_BIGMODEL_API_KEY_ENV_VAR]?.trim();
  if (bigModelKey && bigModelKey.length > 0) {
    const cnResult = yield* fetchCodingPlanQuota({
      apiKey: bigModelKey,
      region: "cn",
      environment,
      ...(customQuotaUrl !== undefined ? { customUrl: customQuotaUrl } : {}),
    });
    if (cnResult !== undefined) return cnResult;
    const globalResult = yield* fetchCodingPlanQuota({
      apiKey: bigModelKey,
      region: "global",
      environment,
    });
    if (globalResult !== undefined) return globalResult;
  }

  // 3. ZAI_API_KEY (Global first, fallback CN).
  const zaiKey = environment[ZCODE_ZAI_API_KEY_ENV_VAR]?.trim();
  if (zaiKey && zaiKey.length > 0) {
    const globalResult = yield* fetchCodingPlanQuota({
      apiKey: zaiKey,
      region: "global",
      environment,
    });
    if (globalResult !== undefined) return globalResult;
    const cnResult = yield* fetchCodingPlanQuota({
      apiKey: zaiKey,
      region: "cn",
      environment,
      ...(customQuotaUrl !== undefined ? { customUrl: customQuotaUrl } : {}),
    });
    if (cnResult !== undefined) return cnResult;
  }

  // 4. Manual API key configured in `~/.zcode/v2/provider_config.json`.
  const dataBaseDir = resolveZcodeDataBaseDir(environment) ?? input.homeDirectory;
  const manualCredentials = yield* readZcodeManualQuotaCredentials(
    dataBaseDir,
    input.personalConfigPath,
  );
  for (const cred of manualCredentials) {
    const result = yield* fetchCodingPlanQuota({
      apiKey: cred.apiKey,
      region: cred.region,
      environment,
      isTeam: cred.isTeam,
      ...(cred.region === "cn" && customQuotaUrl !== undefined
        ? { customUrl: customQuotaUrl }
        : {}),
    });
    if (result !== undefined) return result;
  }

  // 5. Optional Start Plan JWT token override.
  const jwtToken = environment["ZCODE_JWT_TOKEN"]?.trim();
  if (jwtToken && jwtToken.length > 0) {
    return yield* fetchStartPlanBalance({
      jwtToken,
      environment,
      version: input.version,
    });
  }

  return undefined;
});
