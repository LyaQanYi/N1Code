import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Path from "effect/Path";

import {
  parseMinimaxCodingPlanRemains,
  probeMinimaxUsageLimits,
  readMinimaxStoredOAuthCredential,
} from "./usageLimits.ts";

describe("MiniMax Token Plan usage limits", () => {
  it("parses real /v1/api/openplatform/coding_plan/remains payload into 5-hour and weekly windows", () => {
    const checkedAt = "2026-12-08T07:45:00.000Z";
    const parsed = parseMinimaxCodingPlanRemains(
      {
        model_remains: [
          {
            start_time: 1796713200000,
            end_time: 1796731200000,
            remains_time: 15182681,
            current_interval_total_count: 0,
            current_interval_usage_count: 0,
            model_name: "general",
            current_weekly_total_count: 0,
            current_weekly_usage_count: 0,
            weekly_start_time: 1796547848121,
            weekly_end_time: 1797152648121,
            weekly_remains_time: 436630802,
            current_interval_status: 3,
            current_interval_remaining_percent: 100,
            current_weekly_status: 1,
            current_weekly_remaining_percent: 19,
          },
        ],
        base_resp: { status_code: 0, status_msg: "success" },
      },
      checkedAt,
    );

    assert.isDefined(parsed);
    assert.equal(parsed?.checkedAt, checkedAt);
    assert.isUndefined(parsed?.unavailable);
    assert.deepEqual(parsed?.windows, [
      {
        id: "minimax_5h",
        kind: "session",
        label: "5-hour",
        usedPercent: 0,
        windowDurationMins: 300,
        resetsAt: "2026-12-08T12:00:00.000Z",
      },
      {
        id: "minimax_weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 81,
        windowDurationMins: 10080,
        resetsAt: "2026-12-13T09:04:08.121Z",
      },
    ]);

    // Rejects non-zero API status codes and empty payloads.
    assert.isUndefined(
      parseMinimaxCodingPlanRemains(
        { base_resp: { status_code: 1004 }, model_remains: [] },
        checkedAt,
      ),
    );
    assert.isUndefined(parseMinimaxCodingPlanRemains({}, checkedAt));
  });

  it.effect("reads stored OAuth credentials and probes the regional quota endpoint", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "n1-minimax-quota-" });
      const authDir = path.join(home, ".minimax", "auth", "prod", "cn", "mcode-public");
      yield* fs.makeDirectory(authDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(authDir, "auth-state.json"),
        JSON.stringify({ status: "authenticated", region: "cn" }),
      );
      yield* fs.writeFileString(
        path.join(authDir, "auth.json"),
        JSON.stringify({
          schemaVersion: 1,
          records: {
            "cn-record": {
              accessToken: "test-oauth-token",
              expiresAtMs: Date.parse("2099-01-01T00:00:00.000Z"),
            },
          },
        }),
      );

      const stored = yield* readMinimaxStoredOAuthCredential(path.join(home, ".minimax"));
      assert.equal(stored?.accessToken, "test-oauth-token");
      assert.equal(stored?.region, "cn");

      let requestedUrl = "";
      let requestedAuth = "";
      const fakeHttpClient = HttpClient.make((request) => {
        requestedUrl = request.url;
        requestedAuth = request.headers["authorization"] ?? "";
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                base_resp: { status_code: 0, status_msg: "success" },
                model_remains: [
                  {
                    model_name: "general",
                    current_interval_remaining_percent: 72,
                    end_time: 1796731200000,
                    current_weekly_remaining_percent: 45,
                    weekly_end_time: 1797152648121,
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          ),
        );
      });

      const limits = yield* probeMinimaxUsageLimits({
        environment: {},
        homeDirectory: home,
      }).pipe(Effect.provideService(HttpClient.HttpClient, fakeHttpClient));

      assert.include(
        requestedUrl,
        "https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains",
      );
      assert.equal(requestedAuth, "Bearer test-oauth-token");
      assert.equal(limits?.windows[0]?.usedPercent, 28);
      assert.equal(limits?.windows[1]?.usedPercent, 55);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
