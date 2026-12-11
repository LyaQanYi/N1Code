import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Path from "effect/Path";

import {
  parseZcodeCodingPlanQuota,
  parseZcodeStartPlanBalance,
  probeZcodeUsageLimits,
  readZcodeManualQuotaCredentials,
} from "./usageLimits.ts";

describe("ZCode usage limits & quota parsing", () => {
  it("parses GLM Coding Plan /api/monitor/usage/quota/limit payload (percentage is USED 0..100)", () => {
    const checkedAt = "2026-12-08T09:00:00.000Z";
    const parsed = parseZcodeCodingPlanQuota(
      {
        code: 200,
        success: true,
        data: {
          level: "Max",
          limits: [
            {
              type: "TOKENS_LIMIT",
              unit: 3,
              number: 5,
              percentage: 24,
              nextResetTime: 1796731200000,
            },
            {
              type: "TOKENS_LIMIT",
              unit: 6,
              number: 1,
              percentage: 61,
              nextResetTime: 1797152648121,
            },
            {
              type: "TIME_LIMIT",
              percentage: 12,
              nextResetTime: 1797152648121,
            },
          ],
        },
      },
      checkedAt,
    );

    assert.isDefined(parsed);
    assert.equal(parsed?.checkedAt, checkedAt);
    assert.deepEqual(parsed?.windows, [
      {
        id: "zcode_5h",
        kind: "session",
        label: "5-hour",
        usedPercent: 24,
        windowDurationMins: 300,
        resetsAt: "2026-12-08T12:00:00.000Z",
      },
      {
        id: "zcode_weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 61,
        windowDurationMins: 10080,
        resetsAt: "2026-12-13T09:04:08.121Z",
      },
      {
        id: "zcode_mcp",
        kind: "other",
        label: "MCP / Tools",
        usedPercent: 12,
        resetsAt: "2026-12-13T09:04:08.121Z",
      },
    ]);

    // Rejects error payloads and empty limits.
    assert.isUndefined(
      parseZcodeCodingPlanQuota({ code: 401, success: false, data: { limits: [] } }, checkedAt),
    );
    assert.isUndefined(parseZcodeCodingPlanQuota({}, checkedAt));
  });

  it("parses Start Plan /api/v1/zcode-plan/billing/balance payload", () => {
    const checkedAt = "2026-12-08T09:00:00.000Z";
    const parsed = parseZcodeStartPlanBalance(
      {
        code: 0,
        data: {
          plans: [
            {
              plan_id: "start",
              entitlements: [{ entitlement_id: "ent_month", period: "monthly" }],
            },
          ],
          balances: [
            {
              bucket_id: "b1",
              entitlement_id: "ent_month",
              show_name: "Start Plan Credits",
              total_units: "1000",
              remaining_units: "750",
              expires_at: 1798761600,
            },
          ],
        },
      },
      checkedAt,
    );

    assert.isDefined(parsed);
    assert.equal(parsed?.windows.length, 1);
    assert.equal(parsed?.windows[0]?.id, "zcode_balance_b1");
    assert.equal(parsed?.windows[0]?.kind, "monthly");
    assert.equal(parsed?.windows[0]?.label, "Start Plan Credits");
    assert.equal(parsed?.windows[0]?.usedPercent, 25);
    assert.equal(parsed?.windows[0]?.resetsAt, "2027-01-01T00:00:00.000Z");
  });

  it.effect(
    "probes CN/Global endpoints by credential priority and falls back gracefully on errors",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "n1-zcode-quota-" });
        const v2Dir = path.join(home, ".zcode", "v2");
        yield* fs.makeDirectory(v2Dir, { recursive: true });
        yield* fs.writeFileString(
          path.join(v2Dir, "provider_config.json"),
          JSON.stringify({
            schemaVersion: 1,
            config: {
              providerConfigRules: {
                providerRules: [
                  {
                    providerId: "manual-zai",
                    templateId: "zai-api",
                    config: {
                      access: { type: "zhipu-coding-plan-api-key", apiKey: "manual-zai-key" },
                    },
                  },
                ],
              },
            },
          }),
        );

        const manualCreds = yield* readZcodeManualQuotaCredentials(home);
        assert.equal(manualCreds.length, 1);
        assert.equal(manualCreds[0]?.region, "global");

        const calls: Array<{ readonly url: string; readonly auth: string }> = [];
        const fakeHttpClient = HttpClient.make((request) => {
          calls.push({
            url: request.url,
            auth: request.headers["authorization"] ?? "",
          });
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  code: 200,
                  success: true,
                  data: {
                    limits: [
                      {
                        type: "TOKENS_LIMIT",
                        unit: 3,
                        number: 5,
                        percentage: 18,
                        nextResetTime: 1796731200000,
                      },
                      {
                        type: "TOKENS_LIMIT",
                        unit: 6,
                        number: 1,
                        percentage: 42,
                        nextResetTime: 1797152648121,
                      },
                    ],
                  },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            ),
          );
        });

        // 1. BIGMODEL_API_KEY hits bigmodel.cn first.
        const cnLimits = yield* probeZcodeUsageLimits({
          environment: { BIGMODEL_API_KEY: "bm-test-key" },
          homeDirectory: home,
        }).pipe(Effect.provideService(HttpClient.HttpClient, fakeHttpClient));
        assert.equal(calls[0]?.url, "https://bigmodel.cn/api/monitor/usage/quota/limit");
        assert.equal(calls[0]?.auth, "bm-test-key");
        assert.equal(cnLimits?.windows[0]?.usedPercent, 18);
        assert.equal(cnLimits?.windows[1]?.usedPercent, 42);

        // 2. Without env keys, falls back to manual zai-api provider_config.json -> api.z.ai.
        calls.length = 0;
        const manualLimits = yield* probeZcodeUsageLimits({
          environment: {},
          homeDirectory: home,
        }).pipe(Effect.provideService(HttpClient.HttpClient, fakeHttpClient));
        assert.equal(calls[0]?.url, "https://api.z.ai/api/monitor/usage/quota/limit");
        assert.equal(calls[0]?.auth, "manual-zai-key");
        assert.equal(manualLimits?.windows[0]?.usedPercent, 18);

        // 3. HTTP failure is non-fatal and returns undefined.
        const failingHttpClient = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("error", { status: 503 })),
          ),
        );
        const failedLimits = yield* probeZcodeUsageLimits({
          environment: { ZAI_API_KEY: "zai-test-key" },
          homeDirectory: home,
        }).pipe(Effect.provideService(HttpClient.HttpClient, failingHttpClient));
        assert.isUndefined(failedLimits);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
