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
        entry.name === "dist-electron" ||
        entry.name === "fixtures" ||
        entry.name === "__fixtures__"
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
    const packagesDir = NodePath.join(REPO_ROOT, "packages");
    const packageEntries = await NodeFSP.readdir(packagesDir, { withFileTypes: true });
    const providerSourceRoots = packageEntries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("provider-"))
      .map((entry) => NodePath.join(packagesDir, entry.name, "src"))
      .toSorted();
    expect(providerSourceRoots.length).toBeGreaterThan(0);

    const roots = [
      NodePath.join(REPO_ROOT, "apps/server/src"),
      NodePath.join(REPO_ROOT, "apps/server/scripts"),
      NodePath.join(REPO_ROOT, "apps/desktop/src"),
      NodePath.join(REPO_ROOT, "apps/web/src"),
      NodePath.join(REPO_ROOT, "apps/mobile/src"),
      NodePath.join(REPO_ROOT, "apps/mobile-nitro/src"),
      NodePath.join(REPO_ROOT, "apps/mobile-nitro/Modules"),
      NodePath.join(REPO_ROOT, "packages/shared/src"),
      NodePath.join(REPO_ROOT, "packages/client-runtime/src"),
      NodePath.join(REPO_ROOT, "packages/ssh/src"),
      NodePath.join(REPO_ROOT, "packages/tailscale/src"),
      ...providerSourceRoots,
    ];
    const extraFiles = [NodePath.join(REPO_ROOT, "apps/mobile/app.config.ts")];
    const violations: Array<string> = [];
    for (const root of roots) {
      const files = await collectSourceFiles(root);
      expect(files.length, `expected scanned source files under ${root}`).toBeGreaterThan(0);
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

describe("N1 Code fork invariants", () => {
  it("keeps desktop, server, and worktree defaults aligned on ~/.n1 and n1 identity", async () => {
    const [desktopStatePaths, desktopCliShim, bootService, devHome] = await Promise.all([
      NodeFSP.readFile(
        NodePath.join(REPO_ROOT, "apps/desktop/src/app/DesktopStatePaths.ts"),
        "utf8",
      ),
      NodeFSP.readFile(NodePath.join(REPO_ROOT, "apps/desktop/src/app/DesktopCliShim.ts"), "utf8"),
      NodeFSP.readFile(NodePath.join(REPO_ROOT, "apps/server/src/cloud/bootService.ts"), "utf8"),
      NodeFSP.readFile(NodePath.join(REPO_ROOT, "packages/shared/src/devHome.ts"), "utf8"),
    ]);

    expect(devHome).toContain('export const DEFAULT_BASE_DIR_NAME = ".n1"');
    expect(devHome).not.toMatch(/path\.join\([^)]*["']\.t3["']\)/);

    expect(desktopStatePaths).toContain("DEFAULT_BASE_DIR_NAME");
    expect(desktopStatePaths).not.toMatch(/joinPath\([^)]*["']\.t3["']\)/);

    expect(desktopCliShim).toContain('"n1.cmd" : "n1"');
    expect(desktopCliShim).not.toContain('"t3.cmd" : "t3"');

    expect(bootService).toContain('const BOOT_SERVICE_NAME = "n1code"');
    expect(bootService).toContain('BOOT_SERVICE_LAUNCHD_LABEL = "com.n1code.n1code.service"');
  });

  it("prevents runtime release/manifest lookups from targeting upstream T3 Code", async () => {
    const [npmRelease, modelManifest] = await Promise.all([
      NodeFSP.readFile(NodePath.join(REPO_ROOT, "apps/server/src/cloud/npmRelease.ts"), "utf8"),
      NodeFSP.readFile(
        NodePath.join(REPO_ROOT, "apps/server/src/provider/ModelManifest.ts"),
        "utf8",
      ),
    ]);

    expect(npmRelease).toContain('"@n1-code/cli"');
    expect(npmRelease).not.toContain("registry.npmjs.org/t3/");
    expect(npmRelease).not.toContain("`t3@${");

    expect(modelManifest).toContain("LyaQanYi/N1Code");
    expect(modelManifest).not.toContain("pingdotgg/t3code");
  });

  it("freezes cloud, Clerk, Relay, and OTLP defines in server build config and mobile publicConfig", async () => {
    const [serverViteConfig, mobilePublicConfig] = await Promise.all([
      NodeFSP.readFile(NodePath.join(REPO_ROOT, "apps/server/vite.config.ts"), "utf8"),
      NodeFSP.readFile(
        NodePath.join(REPO_ROOT, "apps/mobile/src/features/cloud/publicConfig.ts"),
        "utf8",
      ),
    ]);

    for (const key of [
      "__T3CODE_BUILD_RELAY_URL__",
      "__T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__",
      "__T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__",
      "__T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__",
      "__T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__",
      "__T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__",
    ]) {
      expect(serverViteConfig).toContain(`${key}: JSON.stringify("")`);
    }

    expect(mobilePublicConfig).toMatch(
      /export function hasCloudPublicConfig\(\): boolean \{\s*return false;\s*\}/,
    );
    expect(mobilePublicConfig).toMatch(
      /export function hasTracingPublicConfig\([\s\S]*?\):[\s\S]*?\{\s*return false;\s*\}/,
    );
  });
});
