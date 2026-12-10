// @effect-diagnostics nodeBuiltinImport:off -- Scans workspace source files for telemetry regressions.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as OtelEnvironment from "@n1code/shared/otelEnvironment";
import * as RelayTracing from "@n1code/shared/relayTracing";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import { describe, expect, it } from "@effect/vitest";

import * as AnalyticsService from "./AnalyticsService.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../../..");

const FORBIDDEN_PATTERNS: ReadonlyArray<{ readonly name: string; readonly regex: RegExp }> = [
  { name: "PostHog ingest URL", regex: /ingest\.t3\.codes/i },
  { name: "PostHog API key", regex: /\bphc_[A-Za-z0-9]{10,}\b/ },
  { name: "Relay host URL", regex: /relay\.t3\.codes/i },
  { name: "Clerk T3 host URL", regex: /clerk\.t3\.codes/i },
  { name: "Upstream Clerk publishable key", regex: /pk_live_Y2xlcmsudDMuY29kZXMk/ },
  { name: "Upstream Expo OTA URL", regex: /u\.expo\.dev\/d763fcb8-d37c-41ea-a773-b54a0ab4a454/i },
  { name: "electron-updater import", regex: /from\s+["']electron-updater["']/ },
  { name: "Clerk Electron main bridge", regex: /\bcreateClerkBridge\s*\(/ },
  { name: "Clerk Electron preload bridge", regex: /\bexposeClerkBridge\s*\(/ },
  { name: "OtlpTracer outbound constructor", regex: /\bOtlpTracer\.(?:make|layer)\s*\(/ },
  { name: "OtlpMetrics outbound constructor", regex: /\bOtlpMetrics\.(?:make|layer)\s*\(/ },
  { name: "OtlpLogger outbound constructor", regex: /\bOtlpLogger\.(?:make|layer)\s*\(/ },
];

async function collectSourceFiles(dir: string): Promise<Array<string>> {
  const results: Array<string> = [];
  let entries;
  try {
    entries = await NodeFSP.readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (
        entry.name === "node_modules" ||
        entry.name === "dist" ||
        entry.name === "dist-electron"
      ) {
        continue;
      }
      results.push(...(await collectSourceFiles(full)));
    } else if (
      /\.(?:ts|tsx|js|mjs|cjs|kt|swift)$/.test(entry.name) &&
      !/\.(?:test|spec)\.(?:ts|tsx|js|mjs|cjs)$/.test(entry.name)
    ) {
      results.push(full);
    }
  }
  return results;
}

describe("Zero telemetry guardrails", () => {
  it.effect("keeps AnalyticsService as a pure local no-op", () =>
    Effect.gen(function* () {
      const analytics = yield* AnalyticsService.AnalyticsService;
      const ok = yield* analytics.record("app.started");
      yield* analytics.flush;
      expect(ok).toBe(false);
    }).pipe(Effect.provide(AnalyticsService.layer)),
  );

  it.effect(
    "hard-locks OtelEnvironment and RelayTracing off regardless of environment variables",
    () =>
      Effect.gen(function* () {
        const env = yield* OtelEnvironment.load;
        expect(env.disabled).toBe(true);
        expect(
          OtelEnvironment.isRelayTracingEnabled({
            OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example.com",
          }),
        ).toBe(false);
        expect(
          OtelEnvironment.resolveSignalEndpoint(
            env,
            "traces",
            {
              url: "https://collector.example.com/v1/traces",
              export: { protocol: "http/json", headers: undefined, exportIntervalMs: 1000 },
            },
            { bootstrapUrl: "https://collector.example.com", settingsUrl: undefined },
          ),
        ).toBeUndefined();

        const failingHttpClient = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die(new Error("Unexpected outbound HTTP call"))),
        );
        const tracer = yield* RelayTracing.RelayClientTracer.pipe(
          Effect.provide(
            RelayTracing.layer(
              {
                tracesUrl: "https://example.invalid/v1/traces",
                tracesDataset: "test",
                tracesToken: "secret",
              },
              {
                serviceName: "n1code-test",
                runtime: "node",
                serviceInstanceId: "inst-1",
                client: "desktop",
              },
            ).pipe(Layer.provide(failingHttpClient)),
          ),
        );
        expect(Option.isNone(tracer)).toBe(true);
      }),
  );

  it("contains zero forbidden telemetry endpoints, keys, or OTLP/updater constructors in runtime source", async () => {
    const roots = [
      NodePath.join(REPO_ROOT, "apps/server/src"),
      NodePath.join(REPO_ROOT, "apps/desktop/src"),
      NodePath.join(REPO_ROOT, "apps/web/src"),
      NodePath.join(REPO_ROOT, "apps/mobile/src"),
      NodePath.join(REPO_ROOT, "apps/mobile-nitro/src"),
      NodePath.join(REPO_ROOT, "apps/mobile-nitro/Modules"),
      NodePath.join(REPO_ROOT, "packages/shared/src"),
    ];
    const extraFiles = [NodePath.join(REPO_ROOT, "apps/mobile/app.config.ts")];
    const violations: Array<string> = [];
    for (const root of roots) {
      const files = await collectSourceFiles(root);
      for (const file of files) {
        const content = await NodeFSP.readFile(file, "utf8");
        for (const pattern of FORBIDDEN_PATTERNS) {
          if (pattern.regex.test(content)) {
            violations.push(`${NodePath.relative(REPO_ROOT, file)}: matched ${pattern.name}`);
          }
        }
      }
    }
    for (const file of extraFiles) {
      const content = await NodeFSP.readFile(file, "utf8");
      for (const pattern of FORBIDDEN_PATTERNS) {
        if (pattern.regex.test(content)) {
          violations.push(`${NodePath.relative(REPO_ROOT, file)}: matched ${pattern.name}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
