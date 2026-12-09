import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@n1code/contracts";
import { clampPercent, makeUsageLimits } from "@n1code/provider-core/server/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { MINIMAX_API_KEY_ENV_VAR, resolveMinimaxDataDir } from "../settings.ts";

const MINIMAX_QUOTA_PATH = "/v1/api/openplatform/coding_plan/remains";
const MINIMAX_QUOTA_TIMEOUT = Duration.seconds(5);
const MINIMAX_FIVE_HOUR_MINS = 5 * 60;
const MINIMAX_WEEKLY_MINS = 7 * 24 * 60;

export type MinimaxRegion = "cn" | "global";

const MINIMAX_QUOTA_HOST_BY_REGION: Readonly<Record<MinimaxRegion, string>> = {
  cn: "https://www.minimaxi.com",
  global: "https://platform.minimax.io",
};

const UnknownFromJson = Schema.fromJsonString(Schema.Unknown);
const decodeUnknownJson = Schema.decodeUnknownOption(UnknownFromJson);

function asRecord(input: unknown): Record<string, unknown> | undefined {
  return Predicate.isObject(input) && !Array.isArray(input) ? input : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return Predicate.isNumber(value) && Number.isFinite(value) ? value : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (!Predicate.isString(value)) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function epochMillisToIso(value: unknown): string | undefined {
  const ms = asFiniteNumber(value);
  if (ms === undefined || ms <= 0) return undefined;
  const parsed = DateTime.make(ms);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

function normalizeRegion(raw: string | undefined): MinimaxRegion {
  const lower = raw?.trim().toLowerCase();
  return lower === "global" || lower === "en" ? "global" : "cn";
}

function parseRemainsWindow(input: {
  readonly entry: Record<string, unknown>;
  readonly scope: "interval" | "weekly";
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly windowDurationMins: number;
}): ServerProviderUsageWindow | undefined {
  const prefix = input.scope === "interval" ? "current_interval" : "current_weekly";
  const status = asFiniteNumber(input.entry[`${prefix}_status`]);
  const unlimited = status === 3;
  const remainingPercentDirect = asFiniteNumber(input.entry[`${prefix}_remaining_percent`]);
  const totalCount = asFiniteNumber(input.entry[`${prefix}_total_count`]);
  const remainingCount = asFiniteNumber(input.entry[`${prefix}_usage_count`]);

  let remainingPercent: number | undefined;
  if (remainingPercentDirect !== undefined) {
    remainingPercent = clampPercent(remainingPercentDirect);
  } else if (totalCount !== undefined && totalCount > 0 && remainingCount !== undefined) {
    remainingPercent = clampPercent((remainingCount / totalCount) * 100);
  } else if (unlimited) {
    remainingPercent = 100;
  }
  if (remainingPercent === undefined) return undefined;

  const resetField = input.scope === "interval" ? "end_time" : "weekly_end_time";
  const resetsAt = epochMillisToIso(input.entry[resetField]);
  return {
    id: input.id,
    kind: input.kind,
    label: input.label,
    usedPercent: clampPercent(100 - remainingPercent),
    windowDurationMins: input.windowDurationMins,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

/**
 * Maps MiniMax `/v1/api/openplatform/coding_plan/remains` response into N1 Code
 * `ServerProviderUsageLimits` (5-hour + weekly Token Plan windows).
 */
export function parseMinimaxCodingPlanRemains(
  raw: unknown,
  checkedAt: string,
): ServerProviderUsageLimits | undefined {
  const root = asRecord(raw);
  if (root === undefined) return undefined;
  const baseResp = asRecord(root["base_resp"]);
  const statusCode = asFiniteNumber(baseResp?.["status_code"]);
  if (statusCode !== undefined && statusCode !== 0) return undefined;

  const rawRemains = root["model_remains"];
  if (!Array.isArray(rawRemains) || rawRemains.length === 0) return undefined;
  const entries = rawRemains.map(asRecord).filter((item) => item !== undefined);
  const primary =
    entries.find((item) => asNonEmptyString(item["model_name"])?.toLowerCase() === "general") ??
    entries[0];
  if (primary === undefined) return undefined;

  const windows: ServerProviderUsageWindow[] = [];
  const fiveHour = parseRemainsWindow({
    entry: primary,
    scope: "interval",
    id: "minimax_5h",
    kind: "session",
    label: "5-hour",
    windowDurationMins: MINIMAX_FIVE_HOUR_MINS,
  });
  if (fiveHour !== undefined) windows.push(fiveHour);

  const weekly = parseRemainsWindow({
    entry: primary,
    scope: "weekly",
    id: "minimax_weekly",
    kind: "weekly",
    label: "Weekly",
    windowDurationMins: MINIMAX_WEEKLY_MINS,
  });
  if (weekly !== undefined) windows.push(weekly);

  if (windows.length === 0) return undefined;
  return makeUsageLimits({ checkedAt, windows });
}

export interface MinimaxStoredOAuthCredential {
  readonly accessToken: string;
  readonly region: MinimaxRegion;
  readonly expiresAtMs?: number | undefined;
}

/**
 * Reads MiniMax Code's local OAuth access token from `<dataDir>/auth/prod/<region>/mcode-public/auth.json`.
 * Never throws or mutates files; returns `undefined` when no usable token is found.
 */
export const readMinimaxStoredOAuthCredential = Effect.fn(
  "MinimaxUsageLimits.readStoredOAuthCredential",
)(function* (
  dataDir: string,
): Effect.fn.Return<
  MinimaxStoredOAuthCredential | undefined,
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const nowMs = yield* Clock.currentTimeMillis;

  const candidates: Array<MinimaxStoredOAuthCredential> = [];
  for (const regionDir of ["cn", "global", "en"] as const) {
    const clientDir = path.join(dataDir, "auth", "prod", regionDir, "mcode-public");
    const authJsonPath = path.join(clientDir, "auth.json");
    const stateJsonPath = path.join(clientDir, "auth-state.json");

    const stateText = yield* fs
      .readFileString(stateJsonPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    const state =
      stateText !== undefined
        ? asRecord(Option.getOrUndefined(decodeUnknownJson(stateText)))
        : undefined;
    if (state !== undefined && asNonEmptyString(state["status"]) === "anonymous") {
      continue;
    }

    const authText = yield* fs
      .readFileString(authJsonPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (authText === undefined) continue;
    const authObj = asRecord(Option.getOrUndefined(decodeUnknownJson(authText)));
    const records = asRecord(authObj?.["records"]);
    if (records === undefined) continue;

    const region = normalizeRegion(asNonEmptyString(state?.["region"]) ?? regionDir);
    for (const rawRecord of Object.values(records)) {
      const record = asRecord(rawRecord);
      if (record === undefined) continue;
      const accessToken =
        asNonEmptyString(record["accessToken"]) ?? asNonEmptyString(record["access_token"]);
      if (accessToken === undefined) continue;
      const expiresAtMs = asFiniteNumber(record["expiresAtMs"]);
      candidates.push({
        accessToken,
        region,
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      });
    }
  }

  if (candidates.length === 0) return undefined;
  const unexpired = candidates.filter(
    (entry) => entry.expiresAtMs === undefined || entry.expiresAtMs > nowMs,
  );
  const pool = unexpired.length > 0 ? unexpired : candidates;
  return [...pool].sort((left, right) => (right.expiresAtMs ?? 0) - (left.expiresAtMs ?? 0))[0];
});

function buildMinimaxRemainsUrl(region: MinimaxRegion): string {
  const url = new URL(MINIMAX_QUOTA_PATH, MINIMAX_QUOTA_HOST_BY_REGION[region]);
  url.searchParams.set("business", "Agent");
  url.searchParams.set("device_platform", "mcode");
  return url.toString();
}

const fetchRemainsForRegion = Effect.fn("MinimaxUsageLimits.fetchRemainsForRegion")(function* (
  accessToken: string,
  region: MinimaxRegion,
): Effect.fn.Return<ServerProviderUsageLimits | undefined, never, HttpClient.HttpClient> {
  const httpClient = yield* HttpClient.HttpClient;
  const request = HttpClientRequest.get(buildMinimaxRemainsUrl(region)).pipe(
    HttpClientRequest.setHeader("Accept", "application/json"),
    HttpClientRequest.setHeader("Authorization", `Bearer ${accessToken}`),
  );
  const response = yield* httpClient.execute(request).pipe(
    Effect.flatMap((res) => (res.status >= 200 && res.status < 300 ? res.json : Effect.undefined)),
    Effect.timeoutOption(MINIMAX_QUOTA_TIMEOUT),
    Effect.orElseSucceed(() => Option.none<unknown>()),
  );
  if (Option.isNone(response) || response.value === undefined) return undefined;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  return parseMinimaxCodingPlanRemains(response.value, checkedAt);
});

/**
 * Probes MiniMax Code's Token Plan quota (5-hour + Weekly) using the local OAuth token or
 * configured `MINIMAX_API_KEY`. Failures are non-fatal and return `undefined`.
 */
export const probeMinimaxUsageLimits = Effect.fn("MinimaxUsageLimits.probe")(function* (input: {
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
}): Effect.fn.Return<
  ServerProviderUsageLimits | undefined,
  never,
  FileSystem.FileSystem | Path.Path | HttpClient.HttpClient
> {
  const path = yield* Path.Path;
  const dataDir =
    resolveMinimaxDataDir(input.environment) ?? path.join(input.homeDirectory, ".minimax");

  const stored = yield* readMinimaxStoredOAuthCredential(dataDir);
  if (stored !== undefined) {
    return yield* fetchRemainsForRegion(stored.accessToken, stored.region);
  }

  const apiKey = input.environment[MINIMAX_API_KEY_ENV_VAR]?.trim();
  if (apiKey && apiKey.length > 0) {
    const cnLimits = yield* fetchRemainsForRegion(apiKey, "cn");
    if (cnLimits !== undefined) return cnLimits;
    return yield* fetchRemainsForRegion(apiKey, "global");
  }

  return undefined;
});
