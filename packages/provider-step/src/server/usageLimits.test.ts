import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Path from "effect/Path";
import { describe, expect, it } from "@effect/vitest";

import {
  parseStepLoginState,
  parseStepPlanUsageLimits,
  probeStepUsageLimits,
  resolveStepAuthOrigin,
} from "./usageLimits.ts";

describe("provider-step usageLimits", () => {
  it("resolves CN and global auth origins", () => {
    expect(resolveStepAuthOrigin("step_plan", {})).toBe("https://platform.stepfun.com");
    expect(resolveStepAuthOrigin("step_plan_oversea", {})).toBe("https://platform.stepfun.ai");
    expect(
      resolveStepAuthOrigin("step_plan", {
        STEPCODE_DEVCENTER_AUTH_CN_URL: "https://custom.step.example/",
      }),
    ).toBe("https://custom.step.example");
  });

  it("parses Plan Family 2 subscription and top-up credit buckets", () => {
    const limits = parseStepPlanUsageLimits({
      checkedAt: "2026-12-08T13:38:00.000Z",
      planStatusRaw: {
        status: 1,
        subscription: { name: "Max", expired_at: "1798622379" },
        plan_definition: { duration_days: 30 },
      },
      rateLimitRaw: {
        status: 1,
        five_hour_usage_left_rate: 0,
        five_hour_usage_reset_time: "0",
        weekly_usage_left_rate: 0,
        weekly_usage_reset_time: "0",
        plan_family: 2,
        plan_credit_rate_limit: {
          credit_buckets: [
            {
              type: 1,
              credit_total: "20000000000",
              credit_residual: "10196753590",
              expire_at: "1798622379",
              next_reset_at: "0",
            },
            {
              type: 2,
              credit_total: "1000",
              credit_residual: "250",
              expire_at: "1799000000",
            },
          ],
        },
      },
    });

    expect(limits).toBeDefined();
    expect(limits?.windows).toHaveLength(2);
    expect(limits?.windows[0]).toMatchObject({
      id: "step_plan_credits",
      kind: "monthly",
      label: "Step Plan (Max)",
      usedPercent: 49.02,
      windowDurationMins: 30 * 24 * 60,
    });
    expect(limits?.windows[1]).toMatchObject({
      id: "step_topup_credits",
      kind: "other",
      label: "Top-up Credits",
      usedPercent: 75,
    });
  });

  it("parses Plan Family 1 rolling 5-hour and weekly rate limits", () => {
    const limits = parseStepPlanUsageLimits({
      checkedAt: "2026-12-08T13:38:00.000Z",
      rateLimitRaw: {
        status: 1,
        five_hour_usage_left_rate: 0.72,
        five_hour_usage_reset_time: "1796800000",
        weekly_usage_left_rate: 0.45,
        weekly_usage_reset_time: "1797200000",
      },
    });

    expect(limits?.windows).toHaveLength(2);
    expect(limits?.windows[0]).toMatchObject({
      id: "step_5h",
      kind: "session",
      label: "5-hour",
      usedPercent: 28,
      windowDurationMins: 300,
    });
    expect(limits?.windows[1]).toMatchObject({
      id: "step_weekly",
      kind: "weekly",
      label: "Weekly",
      usedPercent: 55,
      windowDurationMins: 10080,
    });
  });

  it("validates step-login.json structure", () => {
    expect(
      parseStepLoginState({
        profile: "step_plan",
        appId: "10300",
        deviceId: "dev-1",
        accessToken: "acc",
        refreshToken: "ref",
      }),
    ).toMatchObject({
      profile: "step_plan",
      appId: "10300",
      deviceId: "dev-1",
    });
    expect(parseStepLoginState({ appId: "10300" })).toBeUndefined();
  });

  it.effect("refreshes expired step-login.json token and fetches live Step Plan quota", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempHome = yield* fs.makeTempDirectoryScoped();
      const stepDir = path.join(tempHome, ".stepcode");
      yield* fs.makeDirectory(stepDir, { recursive: true });
      const loginPath = path.join(stepDir, "step-login.json");
      yield* fs.writeFileString(
        loginPath,
        JSON.stringify({
          version: 1,
          profile: "step_plan",
          appId: "10300",
          deviceId: "dev-test",
          accessToken: "expired-access",
          refreshToken: "valid-refresh",
          accessExpiresAt: 1,
          refreshExpiresAt: 9999999999,
        }),
      );

      let refreshedCalls = 0;
      const mockClient = HttpClient.make((request) =>
        Effect.sync(() => {
          if (request.url.includes("RefreshToken")) {
            refreshedCalls += 1;
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  accessToken: { raw: "fresh-access", mode: 2, duration: 1800 },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }
          if (request.url.includes("GetStepPlanStatus")) {
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  status: 1,
                  subscription: { name: "Max" },
                  plan_definition: { duration_days: 30 },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                status: 1,
                plan_credit_rate_limit: {
                  credit_buckets: [
                    {
                      type: 1,
                      credit_total: "1000",
                      credit_residual: "600",
                      expire_at: "1798622379",
                    },
                  ],
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }),
      );

      const limits = yield* probeStepUsageLimits({ HOME: tempHome }).pipe(
        Effect.provideService(HttpClient.HttpClient, mockClient),
        Effect.provideService(HostProcess.HomeDirectory, tempHome),
      );

      expect(refreshedCalls).toBe(1);
      expect(limits?.windows).toHaveLength(1);
      expect(limits?.windows[0]).toMatchObject({
        id: "step_plan_credits",
        label: "Step Plan (Max)",
        usedPercent: 40,
      });

      const persisted = JSON.parse(yield* fs.readFileString(loginPath)) as {
        accessToken: string;
      };
      expect(persisted.accessToken).toBe("fresh-access");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
