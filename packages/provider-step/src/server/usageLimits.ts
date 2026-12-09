import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import { clampPercent, makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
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

import {
  STEP_API_KEY_ENV_VAR,
  STEP_AUTH_CN_URL_ENV_VAR,
  STEP_AUTH_OVERSEA_URL_ENV_VAR,
  STEP_CODING_AGENT_DIR_ENV_VAR,
} from "../settings.ts";

const STEP_DEFAULT_CN_ORIGIN = "https://platform.stepfun.com";
const STEP_DEFAULT_OVERSEA_ORIGIN = "https://platform.stepfun.ai";
const STEP_PASSPORT_REFRESH_PATH = "/passport/proto.api.passport.v1.PassportService/RefreshToken";
const STEP_PLAN_STATUS_PATH = "/api/step.openapi.devcenter.Dashboard/GetStepPlanStatus";
const STEP_PLAN_RATE_LIMIT_PATH = "/api/step.openapi.devcenter.Dashboard/QueryStepPlanRateLimit";

const STEP_LOGIN_REFRESH_MARGIN_SEC = 120;
const STEP_DEFAULT_ACCESS_TTL_SEC = 1800;
const STEP_MODE_SIGN_IN = 2;
const STEP_QUOTA_TIMEOUT = Duration.seconds(6);

const STEP_FIVE_HOUR_MINS = 5 * 60;
const STEP_WEEKLY_MINS = 7 * 24 * 60;
const STEP_DEFAULT_MONTHLY_DAYS = 30;

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const decodeJsonUnknown = Schema.decodeUnknownOption(UnknownFromJsonString);

export interface StepLoginState {
  readonly version?: number;
  readonly profile: string;
  readonly appId: string;
  readonly deviceId: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly accessExpiresAt?: number;
  readonly refreshExpiresAt?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return Predicate.isObject(value) && !Array.isArray(value) ? value : undefined;
}

function readString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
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

function readEpochSecondsToIso(value: unknown): string | undefined {
  let seconds: number | undefined;
  if (typeof value === "number" && Number.isFinite(value)) {
    seconds = value;
  } else if (typeof value === "string" && /^\d{1,19}$/u.test(value.trim())) {
    seconds = Number(value.trim());
  }
  if (seconds === undefined || seconds <= 0) return undefined;
  const ms = seconds > 10_000_000_000 ? seconds : seconds * 1000;
  const parsed = DateTime.make(ms);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

function readFraction(value: unknown): number | undefined {
  let fraction: number | undefined;
  if (typeof value === "number" && Number.isFinite(value)) {
    fraction = value;
  } else if (typeof value === "string" && /^\d+(\.\d+)?$/u.test(value.trim())) {
    fraction = Number(value.trim());
  }
  if (fraction === undefined) return undefined;
  return Math.min(1, Math.max(0, fraction));
}

function roundPercent(value: number): number {
  return clampPercent(Math.round(value * 100) / 100);
}

export function resolveStepAuthOrigin(
  profile: string,
  environment: Readonly<Record<string, string | undefined>>,
): string {
  const normalized = profile.trim().toLowerCase();
  if (normalized === "step_plan_oversea") {
    const override = environment[STEP_AUTH_OVERSEA_URL_ENV_VAR]?.trim();
    return (override && override.length > 0 ? override : STEP_DEFAULT_OVERSEA_ORIGIN).replace(
      /\/+$/u,
      "",
    );
  }
  const override = environment[STEP_AUTH_CN_URL_ENV_VAR]?.trim();
  return (override && override.length > 0 ? override : STEP_DEFAULT_CN_ORIGIN).replace(/\/+$/u, "");
}

export function parseStepLoginState(raw: unknown): StepLoginState | undefined {
  const record = asRecord(raw);
  if (record === undefined) return undefined;
  const profile = readString(record, "profile") ?? "step_plan";
  const appId = readString(record, "appId");
  const deviceId = readString(record, "deviceId");
  const accessToken = readString(record, "accessToken");
  const refreshToken = readString(record, "refreshToken");
  if (!appId || !deviceId || !accessToken || !refreshToken) return undefined;
  const version = readNumber(record, "version");
  const accessExpiresAt = readNumber(record, "accessExpiresAt");
  const refreshExpiresAt = readNumber(record, "refreshExpiresAt");
  return {
    ...(version !== undefined ? { version } : {}),
    profile,
    appId,
    deviceId,
    accessToken,
    refreshToken,
    ...(accessExpiresAt !== undefined ? { accessExpiresAt } : {}),
    ...(refreshExpiresAt !== undefined ? { refreshExpiresAt } : {}),
  };
}

export function parseStepPlanUsageLimits(input: {
  readonly rateLimitRaw: unknown;
  readonly planStatusRaw?: unknown;
  readonly checkedAt: string;
}): ServerProviderUsageLimits | undefined {
  const rateLimit = asRecord(input.rateLimitRaw);
  if (rateLimit === undefined) return undefined;
  const status = readNumber(rateLimit, "status");
  if (status !== undefined && status !== 1) return undefined;

  const planStatus = asRecord(input.planStatusRaw);
  const subscription = asRecord(planStatus?.["subscription"]);
  const planDefinition = asRecord(planStatus?.["plan_definition"]);
  const planName = readString(subscription, "name");
  const durationDays = readNumber(planDefinition, "duration_days") ?? STEP_DEFAULT_MONTHLY_DAYS;

  const windows: ServerProviderUsageWindow[] = [];

  // Plan Family 1: Rolling 5-hour & Weekly rate limits
  const fiveHourResetsAt = readEpochSecondsToIso(rateLimit["five_hour_usage_reset_time"]);
  const fiveHourLeft = readFraction(rateLimit["five_hour_usage_left_rate"]);
  if (fiveHourResetsAt !== undefined && fiveHourLeft !== undefined) {
    windows.push({
      id: "step_5h",
      kind: "session",
      label: "5-hour",
      usedPercent: roundPercent((1 - fiveHourLeft) * 100),
      windowDurationMins: STEP_FIVE_HOUR_MINS,
      resetsAt: fiveHourResetsAt,
    });
  }

  const weeklyResetsAt = readEpochSecondsToIso(rateLimit["weekly_usage_reset_time"]);
  const weeklyLeft = readFraction(rateLimit["weekly_usage_left_rate"]);
  if (weeklyResetsAt !== undefined && weeklyLeft !== undefined) {
    windows.push({
      id: "step_weekly",
      kind: "weekly",
      label: "Weekly",
      usedPercent: roundPercent((1 - weeklyLeft) * 100),
      windowDurationMins: STEP_WEEKLY_MINS,
      resetsAt: weeklyResetsAt,
    });
  }

  // Plan Family 2: Subscription credit buckets & Top-up credit buckets
  const creditLimit = asRecord(
    rateLimit["plan_credit_rate_limit"] ?? rateLimit["planCreditRateLimit"],
  );
  const rawBuckets = creditLimit?.["credit_buckets"] ?? creditLimit?.["creditBuckets"];
  if (Array.isArray(rawBuckets) && rawBuckets.length > 0) {
    let subTotal = 0;
    let subRemaining = 0;
    let subCount = 0;
    let subResetsAt: string | undefined;

    let topupTotal = 0;
    let topupRemaining = 0;
    let topupCount = 0;
    let topupResetsAt: string | undefined;

    for (const rawBucket of rawBuckets) {
      const bucket = asRecord(rawBucket);
      if (bucket === undefined) continue;
      const type = readNumber(bucket, "type");
      const total =
        readNumber(bucket, "credit_total") ?? readNumber(bucket, "creditTotal") ?? undefined;
      const remaining =
        readNumber(bucket, "credit_residual") ?? readNumber(bucket, "creditResidual") ?? undefined;
      if (total === undefined || remaining === undefined || total <= 0) continue;

      const resetIso =
        readEpochSecondsToIso(bucket["next_reset_at"] ?? bucket["nextResetAt"]) ??
        readEpochSecondsToIso(bucket["expire_at"] ?? bucket["expireAt"]);

      if (type === 1) {
        subTotal += total;
        subRemaining += Math.max(0, remaining);
        subCount += 1;
        if (subResetsAt === undefined && resetIso !== undefined) subResetsAt = resetIso;
      } else if (type === 2) {
        topupTotal += total;
        topupRemaining += Math.max(0, remaining);
        topupCount += 1;
        if (topupResetsAt === undefined && resetIso !== undefined) topupResetsAt = resetIso;
      }
    }

    if (subCount > 0 && subTotal > 0) {
      windows.push({
        id: "step_plan_credits",
        kind: "monthly",
        label: planName ? `Step Plan (${planName})` : "Step Plan Credits",
        usedPercent: roundPercent(((subTotal - subRemaining) / subTotal) * 100),
        windowDurationMins: Math.max(1, Math.round(durationDays * 24 * 60)),
        ...(subResetsAt !== undefined ? { resetsAt: subResetsAt } : {}),
      });
    }

    if (topupCount > 0 && topupTotal > 0) {
      windows.push({
        id: "step_topup_credits",
        kind: "other",
        label: "Top-up Credits",
        usedPercent: roundPercent(((topupTotal - topupRemaining) / topupTotal) * 100),
        ...(topupResetsAt !== undefined ? { resetsAt: topupResetsAt } : {}),
      });
    }
  } else if (creditLimit !== undefined) {
    // Fallback to top-level left rate when buckets array is omitted
    const subLeft = readFraction(
      creditLimit["subscription_credit_left_rate"] ?? creditLimit["subscriptionCreditLeftRate"],
    );
    const subReset =
      readEpochSecondsToIso(
        creditLimit["subscription_credit_reset_time"] ??
          creditLimit["subscriptionCreditResetTime"],
      ) ?? readEpochSecondsToIso(subscription?.["expired_at"]);
    if (subLeft !== undefined && (subReset !== undefined || subLeft > 0)) {
      windows.push({
        id: "step_plan_credits",
        kind: "monthly",
        label: planName ? `Step Plan (${planName})` : "Step Plan Credits",
        usedPercent: roundPercent((1 - subLeft) * 100),
        windowDurationMins: Math.max(1, Math.round(durationDays * 24 * 60)),
        ...(subReset !== undefined ? { resetsAt: subReset } : {}),
      });
    }
  }

  if (windows.length === 0) return undefined;
  return makeUsageLimits({
    checkedAt: input.checkedAt,
    windows,
  });
}

function buildStepDashboardHeaders(state: StepLoginState): Record<string, string> {
  const token = `${state.accessToken}...${state.refreshToken}`;
  return {
    "content-type": "application/json",
    "connect-protocol-version": "1",
    "Oasis-Token": token,
    cookie: `Oasis-Token=${token}`,
    "Oasis-appID": state.appId,
    "Oasis-Platform": "web",
    "Oasis-Webid": state.deviceId,
  };
}

const resolveStepLoginPath = Effect.fn("StepUsageLimits.resolveStepLoginPath")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const homeDir = yield* HostProcess.HomeDirectory;
  const explicitAgentDir = environment[STEP_CODING_AGENT_DIR_ENV_VAR]?.trim();
  if (explicitAgentDir && explicitAgentDir.length > 0) {
    const configRoot = path.dirname(explicitAgentDir);
    return path.join(configRoot, "step-login.json");
  }
  const home = environment.HOME?.trim() || environment.USERPROFILE?.trim() || homeDir;
  return path.join(home, ".stepcode", "step-login.json");
});

const refreshStepLoginTokens = Effect.fn("StepUsageLimits.refreshStepLoginTokens")(function* (
  loginPath: string,
  state: StepLoginState,
  origin: string,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;
  const now = yield* DateTime.now;
  const nowSec = Math.floor(DateTime.toEpochMillis(now) / 1000);

  const req = HttpClientRequest.post(`${origin}${STEP_PASSPORT_REFRESH_PATH}`).pipe(
    HttpClientRequest.setHeaders({
      "content-type": "application/json",
      "connect-protocol-version": "1",
      cookie: `Oasis-Token=${state.accessToken}...${state.refreshToken}`,
      "Oasis-appID": state.appId,
      "Oasis-Platform": "web",
      "Oasis-Webid": state.deviceId,
    }),
    HttpClientRequest.bodyText("{}", "application/json"),
  );

  const res = yield* httpClient.execute(req).pipe(Effect.timeoutOption(STEP_QUOTA_TIMEOUT));
  if (Option.isNone(res) || res.value.status < 200 || res.value.status >= 300) {
    return undefined;
  }
  const payload = yield* res.value.json.pipe(Effect.orElseSucceed(() => undefined));
  const record = asRecord(payload);
  const accessObj = asRecord(record?.["accessToken"]);
  const nextAccess = readString(accessObj, "raw");
  const mode = readNumber(accessObj, "mode");
  if (!nextAccess || mode !== STEP_MODE_SIGN_IN) return undefined;

  const refreshObj = asRecord(record?.["refreshToken"]);
  const nextRefresh = readString(refreshObj, "raw") ?? state.refreshToken;
  const durationSec = readNumber(accessObj, "duration") ?? STEP_DEFAULT_ACCESS_TTL_SEC;

  const updated: StepLoginState = {
    ...state,
    accessToken: nextAccess,
    refreshToken: nextRefresh,
    accessExpiresAt: nowSec + (durationSec > 0 ? Math.floor(durationSec) : STEP_DEFAULT_ACCESS_TTL_SEC),
  };

  // Persist refreshed tokens back cleanly only if the file still matches our previous refreshToken.
  yield* fs
    .readFileString(loginPath)
    .pipe(
      Effect.flatMap((currentText) => {
        const current = Option.getOrUndefined(decodeJsonUnknown(currentText));
        const parsedCurrent = parseStepLoginState(current);
        if (parsedCurrent === undefined || parsedCurrent.refreshToken !== state.refreshToken) {
          return Effect.void;
        }
        const merged = {
          ...asRecord(current),
          accessToken: updated.accessToken,
          refreshToken: updated.refreshToken,
          accessExpiresAt: updated.accessExpiresAt,
        };
        return fs.writeFileString(loginPath, `${JSON.stringify(merged, null, 2)}\n`, {
          mode: 0o600,
        });
      }),
      Effect.ignore,
    );

  return updated;
});

const callStepDashboardRpc = Effect.fn("StepUsageLimits.callStepDashboardRpc")(function* (
  origin: string,
  endpointPath: string,
  state: StepLoginState,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const req = HttpClientRequest.post(`${origin}${endpointPath}`).pipe(
    HttpClientRequest.setHeaders(buildStepDashboardHeaders(state)),
    HttpClientRequest.bodyText("{}", "application/json"),
  );
  const res = yield* httpClient.execute(req).pipe(Effect.timeoutOption(STEP_QUOTA_TIMEOUT));
  if (Option.isNone(res)) return { status: 0, body: undefined as unknown };
  if (res.value.status === 401) return { status: 401, body: undefined as unknown };
  if (res.value.status < 200 || res.value.status >= 300) {
    return { status: res.value.status, body: undefined as unknown };
  }
  const body = yield* res.value.json.pipe(Effect.orElseSucceed(() => undefined));
  return { status: res.value.status, body };
});

export const probeStepUsageLimits = Effect.fn("StepUsageLimits.probe")(function* (
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<
  ServerProviderUsageLimits | undefined,
  never,
  FileSystem.FileSystem | Path.Path | HttpClient.HttpClient
> {
  // Explicit API key overrides personal Step Plan OAuth session; skip personal plan quota lookup.
  if (environment[STEP_API_KEY_ENV_VAR]?.trim()) {
    return undefined;
  }

  const fs = yield* FileSystem.FileSystem;
  const loginPath = yield* resolveStepLoginPath(environment);
  const rawText = yield* fs
    .readFileString(loginPath)
    .pipe(Effect.orElseSucceed(() => undefined));
  if (rawText === undefined) return undefined;

  const parsedJson = Option.getOrUndefined(decodeJsonUnknown(rawText));
  let state = parseStepLoginState(parsedJson);
  if (state === undefined) return undefined;

  const origin = resolveStepAuthOrigin(state.profile, environment);
  const now = yield* DateTime.now;
  const checkedAt = DateTime.formatIso(now);
  const nowSec = Math.floor(DateTime.toEpochMillis(now) / 1000);

  if (state.refreshExpiresAt !== undefined && state.refreshExpiresAt <= nowSec) {
    return undefined;
  }

  if (
    state.accessExpiresAt !== undefined &&
    state.accessExpiresAt - STEP_LOGIN_REFRESH_MARGIN_SEC <= nowSec
  ) {
    const refreshed = yield* refreshStepLoginTokens(loginPath, state, origin).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (refreshed !== undefined) {
      state = refreshed;
    }
  }

  let [rateLimitRes, planStatusRes] = yield* Effect.all(
    [
      callStepDashboardRpc(origin, STEP_PLAN_RATE_LIMIT_PATH, state).pipe(
        Effect.orElseSucceed(() => ({ status: 0, body: undefined as unknown })),
      ),
      callStepDashboardRpc(origin, STEP_PLAN_STATUS_PATH, state).pipe(
        Effect.orElseSucceed(() => ({ status: 0, body: undefined as unknown })),
      ),
    ],
    { concurrency: 2 },
  );

  if (rateLimitRes.status === 401 || planStatusRes.status === 401) {
    const refreshed = yield* refreshStepLoginTokens(loginPath, state, origin).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (refreshed === undefined) return undefined;
    state = refreshed;
    [rateLimitRes, planStatusRes] = yield* Effect.all(
      [
        callStepDashboardRpc(origin, STEP_PLAN_RATE_LIMIT_PATH, state).pipe(
          Effect.orElseSucceed(() => ({ status: 0, body: undefined as unknown })),
        ),
        callStepDashboardRpc(origin, STEP_PLAN_STATUS_PATH, state).pipe(
          Effect.orElseSucceed(() => ({ status: 0, body: undefined as unknown })),
        ),
      ],
      { concurrency: 2 },
    );
  }

  if (rateLimitRes.body === undefined) return undefined;
  return parseStepPlanUsageLimits({
    rateLimitRaw: rateLimitRes.body,
    planStatusRaw: planStatusRes.body,
    checkedAt,
  });
});
