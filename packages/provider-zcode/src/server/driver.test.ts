import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@n1code/contracts";
import * as IdAllocator from "@n1code/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@n1code/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@n1code/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@n1code/provider-core/server/ProviderLatestVersions";
import * as TestProviderHost from "@n1code/provider-testing/TestProviderHost";
import { writeFakeCli } from "@n1code/provider-testing/fakeCli";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { ZcodeSettings } from "../settings.ts";
import { ZCODE_PROVIDER } from "./adapter.ts";
import { ZcodeDriver, zcodeContinuationIdentity } from "./driver.ts";

const decodeZcodeSettings = Schema.decodeSync(ZcodeSettings);

const FAKE_ZCODE_CLI_SOURCE = `
import * as readline from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("0.18.3\\n");
  process.exit(0);
}
if (args[0] === "commands" && args[1] === "list") {
  process.stdout.write(JSON.stringify({
    commands: [{ name: "deploy", description: "Deploy app", scope: "project" }]
  }) + "\\n");
  process.exit(0);
}
if (args[0] === "skills" && args[1] === "list") {
  process.stdout.write(JSON.stringify({
    skills: [{ name: "review", description: "Review code", scope: "project", path: "/repo/skills/review" }]
  }) + "\\n");
  process.exit(0);
}
if (args[0] === "app-server") {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  rl.on("close", () => process.exit(0));
  rl.on("line", (raw) => {
    const line = raw.trim();
    if (!line) return;
    const msg = JSON.parse(line);
    if (msg.method === "runtime/capabilities") {
      send({ id: msg.id, result: { independentPlanState: true } });
    } else if (msg.method === "workspace/readPresentation") {
      send({ id: msg.id, result: { workspace: msg.params.workspace, mode: "build", slashCommands: [] } });
    } else if (msg.method === "session/create") {
      send({
        id: msg.id,
        result: {
          session: { sessionId: "probe-1", workspace: msg.params.workspace, mode: "build", status: "idle", title: "" },
          settings: {
            model: {
              current: { providerId: "account:bigmodel-individual-coding-plan", modelId: "GLM-5.4" },
              available: [
                {
                  ref: { providerId: "account:bigmodel-individual-coding-plan", modelId: "GLM-5.4" },
                  label: "GLM-5.4",
                  contextWindow: 1000000,
                  reasoning: {
                    levels: [{ value: "low", label: "Low" }, { value: "high", label: "High" }, { value: "max", label: "Max" }],
                    defaultLevel: "max",
                  },
                },
              ],
            },
            thoughtLevel: { enabled: true, current: "max", defaultLevel: "max", available: [] },
            mode: { current: "build" },
          },
          projection: { sessionId: "probe-1", status: "idle", mode: "build", turnCount: 0, totalTokenCount: 0, contextUsed: 0, contextWindow: 1000000 },
          runtime: { eventSeq: 0, pendingRequestIds: [], stateRevision: 1 },
          messages: [],
          slashCommands: [],
        },
      });
    } else if (msg.method === "session/close") {
      send({ id: msg.id, result: { closed: true } });
    }
  });
}
`;

const mockQuotaHttpClientLayer = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(
          JSON.stringify({
            code: 200,
            success: true,
            data: {
              level: "Pro",
              limits: [
                {
                  type: "TOKENS_LIMIT",
                  unit: 3,
                  number: 5,
                  percentage: 35,
                  nextResetTime: 1_800_000_000_000,
                },
                {
                  type: "TOKENS_LIMIT",
                  unit: 6,
                  percentage: 12,
                  nextResetTime: 1_800_500_000_000,
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    ),
  ),
);

const driverTestLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  ),
  Layer.effect(ProviderLatestVersions.ProviderLatestVersions, ProviderLatestVersions.make()),
  mockQuotaHttpClientLayer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

describe("ZcodeDriver", () => {
  it("exposes driver metadata, default config, and isolates continuation identity by dataBaseDir", () => {
    assert.strictEqual(ZcodeDriver.driverKind, ZCODE_PROVIDER);
    assert.strictEqual(ZcodeDriver.metadata.displayName, "ZCode");
    assert.isTrue(ZcodeDriver.metadata.supportsMultipleInstances);

    const defaults = ZcodeDriver.defaultConfig();
    assert.strictEqual(defaults.enabled, false);
    assert.strictEqual(defaults.binaryPath, "zcode");
    assert.strictEqual(defaults.launchArgs, "");
    assert.deepStrictEqual(defaults.customModels, []);

    assert.strictEqual(zcodeContinuationIdentity({}).continuationKey, "zcode");
    assert.strictEqual(
      zcodeContinuationIdentity({ dataBaseDir: "/custom/zcode" }).continuationKey,
      "zcode:data:/custom/zcode",
    );
  });

  it.live(
    "creates managed provider instance with checkProvider, checkUsageLimits, and snapshotForCwd",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "zcode-driver-test-" });
        const binaryPath = writeFakeCli({
          directory: tempDir,
          name: "zcode",
          source: FAKE_ZCODE_CLI_SOURCE,
        });

        const instance = yield* ZcodeDriver.create({
          instanceId: ProviderInstanceId.make("zcode_main"),
          displayName: "ZCode",
          accentColor: "#3859FF",
          environment: [
            { name: "BIGMODEL_API_KEY", value: "test-quota-key", sensitive: true },
            { name: "ZCODE_DATA_BASE_DIR", value: tempDir, sensitive: false },
          ],
          enabled: true,
          config: decodeZcodeSettings({
            enabled: true,
            binaryPath,
          }),
        });

        assert.strictEqual(instance.driverKind, ZCODE_PROVIDER);
        assert.strictEqual(instance.continuationIdentity.continuationKey, `zcode:data:${tempDir}`);
        assert.isDefined(instance.auth);
        assert.isDefined(instance.orchestrationAdapter);
        assert.isDefined(instance.textGeneration);

        const refreshed = yield* instance.snapshot.refresh;
        assert.strictEqual(refreshed.status, "ready");
        assert.strictEqual(refreshed.version, "0.18.3");
        assert.deepStrictEqual(refreshed.setup, { canAuthenticate: false, canInstall: false });
        assert.strictEqual(refreshed.auth.canLogout, false);
        assert.isTrue(refreshed.models.some((m) => m.slug === "GLM-5.4"));
        assert.isDefined(refreshed.usageLimits);
        assert.strictEqual(refreshed.usageLimits?.windows.length, 2);
        assert.strictEqual(refreshed.usageLimits?.windows[0]?.id, "zcode_5h");
        assert.strictEqual(refreshed.usageLimits?.windows[0]?.usedPercent, 35);

        // Verify Usage page refresh works via checkUsageLimits
        assert.isDefined(instance.snapshot.refreshUsage);
        if (instance.snapshot.refreshUsage !== undefined) {
          yield* instance.snapshot.refreshUsage;
        }
        const afterUsageRefresh = yield* instance.snapshot.getSnapshot;
        assert.strictEqual(afterUsageRefresh.usageLimits?.windows[0]?.usedPercent, 35);
        assert.strictEqual(afterUsageRefresh.usageLimits?.windows[1]?.id, "zcode_weekly");
        assert.strictEqual(afterUsageRefresh.usageLimits?.windows[1]?.usedPercent, 12);

        // Verify workspace-scoped commands/skills discovery
        const cwdSnapshot = yield* instance.snapshotForCwd!(tempDir);
        assert.isTrue(cwdSnapshot.slashCommands?.some((cmd) => cmd.name === "deploy") === true);
        assert.isTrue(cwdSnapshot.skills?.some((skill) => skill.name === "review") === true);

        // Verify setup.canAuthenticate is true when installed without env API key, and false when missing
        const oauthInstance = yield* ZcodeDriver.create({
          instanceId: ProviderInstanceId.make("zcode_oauth"),
          displayName: "ZCode",
          accentColor: "#3859FF",
          environment: [{ name: "ZCODE_DATA_BASE_DIR", value: tempDir, sensitive: false }],
          enabled: true,
          config: decodeZcodeSettings({ enabled: true, binaryPath }),
        });
        assert.isDefined(oauthInstance.auth);
        const oauthSnap = yield* oauthInstance.snapshot.refresh;
        assert.deepStrictEqual(oauthSnap.setup, { canAuthenticate: true, canInstall: false });
        assert.strictEqual(oauthSnap.auth.canLogout, true);

        const missingInstance = yield* ZcodeDriver.create({
          instanceId: ProviderInstanceId.make("zcode_missing"),
          displayName: "ZCode",
          accentColor: "#3859FF",
          environment: [{ name: "ZCODE_DATA_BASE_DIR", value: tempDir, sensitive: false }],
          enabled: true,
          config: decodeZcodeSettings({
            enabled: true,
            binaryPath: `${tempDir}/does-not-exist-zcode`,
          }),
        });
        const missingSnap = yield* missingInstance.snapshot.refresh;
        assert.strictEqual(missingSnap.installed, false);
        assert.deepStrictEqual(missingSnap.setup, { canAuthenticate: false, canInstall: false });
      }).pipe(Effect.scoped, Effect.provide(driverTestLayer)),
  );
});
