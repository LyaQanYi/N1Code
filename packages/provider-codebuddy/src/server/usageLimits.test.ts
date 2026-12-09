import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  parseCodebuddyResourceSummary,
  probeCodebuddyUsageLimits,
  resolveCodebuddyQuotaOrigin,
} from "./usageLimits.ts";

describe("provider-codebuddy usageLimits", () => {
  it("resolves CN vs global quota origins from CODEBUDDY_INTERNET_ENVIRONMENT and bundle type", () => {
    expect(resolveCodebuddyQuotaOrigin({})).toBe("https://www.codebuddy.ai");
    expect(resolveCodebuddyQuotaOrigin({}, true)).toBe("https://www.workbuddy.cn");
    expect(resolveCodebuddyQuotaOrigin({ CODEBUDDY_INTERNET_ENVIRONMENT: "external" }, true)).toBe(
      "https://www.codebuddy.ai",
    );
    expect(resolveCodebuddyQuotaOrigin({ CODEBUDDY_INTERNET_ENVIRONMENT: "internal" })).toBe(
      "https://www.workbuddy.cn",
    );
  });

  it("parses CodeBuddy resource summary packages into usage windows", () => {
    const limits = parseCodebuddyResourceSummary(
      {
        code: 0,
        data: {
          packages: [
            {
              packageCode: "Pro Plan",
              cycleTotal: 1000,
              cycleRemain: 650,
              cycleEndTime: "2026-12-31T00:00:00.000Z",
            },
          ],
        },
      },
      "2026-12-09T01:00:00.000Z",
    );
    expect(limits?.windows).toHaveLength(1);
    expect(limits?.windows[0]).toMatchObject({
      id: "codebuddy_pro_plan",
      label: "Pro Plan",
      usedPercent: 35,
      resetsAt: "2026-12-31T00:00:00.000Z",
    });
  });

  it.effect("probes live resource summary when CODEBUDDY_AUTH_TOKEN is configured", () =>
    Effect.gen(function* () {
      const mockClient = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                code: 0,
                data: {
                  creditsTotal: 500,
                  creditsLeft: 200,
                  expireAt: "2026-12-31T00:00:00.000Z",
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          ),
        ),
      );
      const limits = yield* probeCodebuddyUsageLimits({
        CODEBUDDY_AUTH_TOKEN: "tok-123",
        CODEBUDDY_INTERNET_ENVIRONMENT: "internal",
      }).pipe(Effect.provideService(HttpClient.HttpClient, mockClient));
      expect(limits?.windows[0]).toMatchObject({
        id: "codebuddy_credits",
        usedPercent: 60,
      });

      const fromAcpToken = yield* probeCodebuddyUsageLimits(
        {},
        { accessToken: "acp-tok-456", isWorkbuddyLiteBundle: true },
      ).pipe(Effect.provideService(HttpClient.HttpClient, mockClient));
      expect(fromAcpToken?.windows[0]).toMatchObject({
        id: "codebuddy_credits",
        usedPercent: 60,
      });
    }),
  );
});
