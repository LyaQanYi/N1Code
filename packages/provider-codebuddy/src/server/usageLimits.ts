import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import { clampPercent, makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

import {
  CODEBUDDY_AUTH_TOKEN_ENV_VAR,
  CODEBUDDY_INTERNET_ENV_VAR,
} from "../settings.ts";

const CODEBUDDY_CN_API_ORIGIN = "https://www.workbuddy.cn";
const CODEBUDDY_GLOBAL_API_ORIGIN = "https://www.codebuddy.ai";
const CODEBUDDY_RESOURCE_SUMMARY_PATH = "/v2/billing/meter/get-user-resource-summary";
const CODEBUDDY_QUOTA_TIMEOUT = Duration.seconds(5);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return Predicate.isObject(value) && !Array.isArray(value) ? value : undefined;
}

function readNumber(record: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = record?.[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^-?\d+(\.\d+)?$/u.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function readString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function readIsoDate(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value > 10_000_000_000 ? value : value * 1000;
    const parsed = DateTime.make(ms);
    return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const trimmed = value.trim();
    if (/^\d{9,16}$/u.test(trimmed)) {
      return readIsoDate(Number(trimmed));
    }
    const parsed = DateTime.make(trimmed);
    return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
  }
  return undefined;
}

function roundPercent(value: number): number {
  return clampPercent(Math.round(value * 100) / 100);
}

export function resolveCodebuddyQuotaOrigin(
  environment: Readonly<Record<string, string | undefined>>,
  isWorkbuddyLiteBundle = false,
): string {
  const envMode = environment[CODEBUDDY_INTERNET_ENV_VAR]?.trim().toLowerCase();
  if (envMode === "internal" || envMode === "cn") {
    return CODEBUDDY_CN_API_ORIGIN;
  }
  if (envMode === "external" || envMode === "global") {
    return CODEBUDDY_GLOBAL_API_ORIGIN;
  }
  return isWorkbuddyLiteBundle ? CODEBUDDY_CN_API_ORIGIN : CODEBUDDY_GLOBAL_API_ORIGIN;
}

/**
 * Parses Tencent Cloud CodeBuddy / WorkBuddy `/v2/billing/meter/get-user-resource-summary`
 * payloads into N1 Code `ServerProviderUsageLimits`.
 */
export function parseCodebuddyResourceSummary(
  raw: unknown,
  checkedAt: string,
): ServerProviderUsageLimits | undefined {
  const root = asRecord(raw);
  if (root === undefined) return undefined;
  const code = readNumber(root, "code");
  if (code !== undefined && code !== 0 && code !== 200) return undefined;

  const data = asRecord(root["data"]) ?? root;
  const rawPackages =
    (Array.isArray(data["packages"]) ? data["packages"] : undefined) ??
    (Array.isArray(data["resources"]) ? data["resources"] : undefined) ??
    [];

  const windows: ServerProviderUsageWindow[] = [];
  let aggregateTotal = 0;
  let aggregateRemain = 0;
  let aggregateResetsAt: string | undefined;

  for (const item of rawPackages) {
    const entry = asRecord(item);
    if (entry === undefined) continue;
    const total =
      readNumber(entry, "cycleTotal") ??
      readNumber(entry, "cycle_total") ??
      readNumber(entry, "total");
    const remain =
      readNumber(entry, "cycleRemain") ??
      readNumber(entry, "cycle_remain") ??
      readNumber(entry, "remaining");
    if (total === undefined || remain === undefined || total <= 0) continue;

    aggregateTotal += total;
    aggregateRemain += Math.max(0, remain);
    const expireIso = readIsoDate(
      entry["cycleEndTime"] ?? entry["cycle_end_time"] ?? entry["expireAt"] ?? entry["expire_at"],
    );
    if (aggregateResetsAt === undefined && expireIso !== undefined) {
      aggregateResetsAt = expireIso;
    }

    const pkgCode =
      readString(entry, "packageCode") ??
      readString(entry, "commodityCode") ??
      readString(entry, "name");
    if (rawPackages.length <= 4 && pkgCode !== undefined) {
      windows.push({
        id: `codebuddy_${pkgCode.toLowerCase().replaceAll(/[^a-z0-9]+/gu, "_")}`,
        kind: "monthly",
        label: pkgCode,
        usedPercent: roundPercent(((total - Math.max(0, remain)) / total) * 100),
        ...(expireIso !== undefined ? { resetsAt: expireIso } : {}),
      });
    }
  }

  if (windows.length === 0 && aggregateTotal > 0) {
    windows.push({
      id: "codebuddy_credits",
      kind: "monthly",
      label: "CodeBuddy Credits",
      usedPercent: roundPercent(((aggregateTotal - aggregateRemain) / aggregateTotal) * 100),
      ...(aggregateResetsAt !== undefined ? { resetsAt: aggregateResetsAt } : {}),
    });
  }

  if (windows.length === 0) {
    const creditsTotal = readNumber(data, "creditsTotal") ?? readNumber(data, "limit_num");
    const creditsLeft = readNumber(data, "creditsLeft");
    const usedNum = readNumber(data, "used_num");
    if (creditsTotal !== undefined && creditsTotal > 0) {
      const remaining =
        creditsLeft !== undefined
          ? Math.max(0, creditsLeft)
          : usedNum !== undefined
            ? Math.max(0, creditsTotal - usedNum)
            : undefined;
      if (remaining !== undefined) {
        const resetsAt = readIsoDate(data["expireAt"] ?? data["expire_at"]);
        windows.push({
          id: "codebuddy_credits",
          kind: "monthly",
          label: "CodeBuddy Credits",
          usedPercent: roundPercent(((creditsTotal - remaining) / creditsTotal) * 100),
          ...(resetsAt !== undefined ? { resetsAt } : {}),
        });
      }
    }
  }

  if (windows.length === 0) return undefined;
  return makeUsageLimits({ checkedAt, windows });
}

export interface CodebuddyUsageLimitsProbeOptions {
  /** In-memory OAuth access token returned by CodeBuddy's official `_codebuddy.ai/getUserInfo` ACP method. Never logged or persisted. */
  readonly accessToken?: string | undefined;
  readonly isWorkbuddyLiteBundle?: boolean | undefined;
}

export const probeCodebuddyUsageLimits = Effect.fn("CodebuddyUsageLimits.probe")(function* (
  environment: NodeJS.ProcessEnv,
  options?: CodebuddyUsageLimitsProbeOptions,
): Effect.fn.Return<ServerProviderUsageLimits | undefined, never, HttpClient.HttpClient> {
  const token =
    environment[CODEBUDDY_AUTH_TOKEN_ENV_VAR]?.trim() || options?.accessToken?.trim() || undefined;
  if (!token) return undefined;

  const httpClient = yield* HttpClient.HttpClient;
  const origin = resolveCodebuddyQuotaOrigin(environment, options?.isWorkbuddyLiteBundle);
  const checkedAt = DateTime.formatIso(yield* DateTime.now);

  const req = HttpClientRequest.post(`${origin}${CODEBUDDY_RESOURCE_SUMMARY_PATH}`).pipe(
    HttpClientRequest.setHeaders({
      authorization: token.startsWith("Bearer ") ? token : `Bearer ${token}`,
      "content-type": "application/json",
    }),
    HttpClientRequest.bodyText("{}", "application/json"),
  );

  const res = yield* httpClient
    .execute(req)
    .pipe(
      Effect.timeoutOption(CODEBUDDY_QUOTA_TIMEOUT),
      Effect.orElseSucceed(() => Option.none()),
    );
  if (Option.isNone(res) || res.value.status < 200 || res.value.status >= 300) {
    return undefined;
  }

  const body = yield* res.value.json.pipe(Effect.orElseSucceed(() => undefined));
  if (body === undefined) return undefined;
  return parseCodebuddyResourceSummary(body, checkedAt);
});
