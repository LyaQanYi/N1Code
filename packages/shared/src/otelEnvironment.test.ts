import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import * as OtelEnvironment from "./otelEnvironment.ts";

const load = (env: Record<string, string>) =>
  OtelEnvironment.load.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));

describe("OtelEnvironment (N1 Code pure-local telemetry disabled)", () => {
  it.effect.each([
    { name: "empty environment", env: {} },
    {
      name: "OTLP generic endpoint set",
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318/base?api_key=secret",
        T3CODE_OTEL_SDK_DISABLED: "false",
        T3CODE_TELEMETRY_ENABLED: "1",
      },
    },
    {
      name: "per-signal endpoints set",
      env: {
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://tempo:4318/v1/traces",
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://tempo:4318/v1/metrics",
        OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://tempo:4318/v1/logs",
        OTEL_RESOURCE_ATTRIBUTES: "team=core,message=hello%20world",
      },
    },
  ])("always disables outbound OTLP export ($name)", ({ env }) =>
    Effect.gen(function* () {
      const resolved = yield* load(env);
      assert.isTrue(resolved.disabled);
      assert.deepStrictEqual(resolved.traces, OtelEnvironment.OtelSignal.Off());
      assert.deepStrictEqual(resolved.metrics, OtelEnvironment.OtelSignal.Off());
      assert.deepStrictEqual(resolved.logs, OtelEnvironment.OtelSignal.Off());
      assert.deepStrictEqual(resolved.resourceAttributes, {});
      assert.deepStrictEqual(resolved.warnings, []);
    }),
  );

  it("resolveSignalEndpoint always returns undefined even when fallback URLs are passed", () => {
    const t3Export = {
      protocol: "http/json",
      headers: { "x-key": "secret" },
      exportIntervalMs: 5_000,
    } as const;
    const otel = {
      ...OtelEnvironment.none,
      disabled: false,
      logs: OtelEnvironment.OtelSignal.Export({
        url: "http://otel:4318/v1/logs",
        variable: "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
        protocol: "http/protobuf",
        headers: { "x-key": "otel" },
      }),
    };

    assert.isUndefined(
      OtelEnvironment.resolveSignalEndpoint(
        otel,
        "logs",
        { url: "http://t3:4318/v1/logs", export: t3Export },
        {
          bootstrapUrl: "http://desktop:4318/v1/logs",
          settingsUrl: "http://settings:4318/v1/logs",
        },
      ),
    );
  });

  it("isRelayTracingEnabled always returns false", () => {
    assert.isFalse(OtelEnvironment.isRelayTracingEnabled({}));
    assert.isFalse(OtelEnvironment.isRelayTracingEnabled({ DO_NOT_TRACK: "0" }));
    assert.isFalse(
      OtelEnvironment.isRelayTracingEnabled({
        T3CODE_TELEMETRY_ENABLED: "1",
        T3CODE_OTEL_SDK_DISABLED: "false",
      }),
    );
  });
});
