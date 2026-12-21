import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@n1code/contracts";
import * as IdAllocator from "@n1code/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@n1code/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@n1code/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@n1code/provider-core/server/ProviderLatestVersions";
import * as TestProviderHost from "@n1code/provider-testing/TestProviderHost";
import * as HostProcess from "@n1code/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { CodebuddySettings } from "../settings.ts";
import { CODEBUDDY_PROVIDER } from "./adapter.ts";
import { CodebuddyDriver, codebuddyContinuationIdentity } from "./driver.ts";

const encoder = new TextEncoder();
const decodeCodebuddySettings = Schema.decodeSync(CodebuddySettings);
const decodeJson = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const emptyHttpClientLayer = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}", { status: 404 }))),
  ),
);

function simpleProcessHandle(input: { readonly stdout?: string; readonly exitCode?: number }) {
  const code = ChildProcessSpawner.ExitCode(input.exitCode ?? 0);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_061),
    exitCode: Effect.succeed(code),
    exitStatus: Effect.succeed({ _tag: "Exited", code }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: input.stdout ? Stream.succeed(encoder.encode(input.stdout)) : Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeCodebuddyDriverSpawner(options: {
  readonly binaryPath: string;
  readonly version: string;
}) {
  return ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (!ChildProcess.isStandardCommand(command)) {
        return yield* Effect.die("Expected standard command");
      }
      const args = command.args.map(String);
      if (command.command !== options.binaryPath) {
        return simpleProcessHandle({ exitCode: 1 });
      }
      if (args.includes("--version")) {
        return simpleProcessHandle({ stdout: `${options.version}\n`, exitCode: 0 });
      }
      if (args.includes("--acp")) {
        const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const exitCodeDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        let closed = false;
        let buffer = "";

        const push = (record: unknown) =>
          Queue.offer(stdout, encoder.encode(`${encodeJson(record)}\n`)).pipe(Effect.asVoid);

        const close = Effect.gen(function* () {
          if (closed) return;
          closed = true;
          yield* Deferred.succeed(exitCodeDeferred, ChildProcessSpawner.ExitCode(0));
          yield* Queue.end(stdout);
        });

        const stdin = Sink.forEach((chunk: Uint8Array) =>
          Effect.gen(function* () {
            buffer += new TextDecoder().decode(chunk);
            while (true) {
              const nl = buffer.indexOf("\n");
              if (nl < 0) return;
              const line = buffer.slice(0, nl).trim();
              buffer = buffer.slice(nl + 1);
              if (!line) continue;
              const msg = decodeJson(line);
              const id = msg["id"];
              const method = String(msg["method"] ?? "");
              if (method === "initialize") {
                yield* push({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    protocolVersion: 1,
                    agentCapabilities: {},
                    agentInfo: { name: "codebuddy", version: options.version },
                  },
                });
              } else if (method === "session/new") {
                yield* push({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    sessionId: "cb-driver-probe",
                    models: {
                      currentModelId: "auto",
                      availableModels: [
                        { modelId: "auto", name: "Auto" },
                        { modelId: "glm-5.1", name: "GLM-5.1" },
                      ],
                    },
                  },
                });
                yield* push({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: "cb-driver-probe",
                    update: {
                      sessionUpdate: "available_commands_update",
                      availableCommands: [{ name: "review", description: "Review code" }],
                    },
                  },
                });
              } else if (method === "_codebuddy.ai/getUserInfo") {
                yield* push({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    userInfo: {
                      userId: "uid-1",
                      userNickname: "BuddyDev",
                      authType: "personal",
                    },
                  },
                });
              }
            }
          }),
        );

        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(900_000_062),
          exitCode: Deferred.await(exitCodeDeferred),
          exitStatus: Deferred.await(exitCodeDeferred).pipe(
            Effect.map((code) => ({ _tag: "Exited" as const, code })),
          ),
          isRunning: Effect.sync(() => !closed),
          kill: () => close,
          unref: Effect.succeed(Effect.void),
          stdin,
          stdout: Stream.fromQueue(stdout),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }
      return simpleProcessHandle({ exitCode: 1 });
    }),
  );
}

describe("CodebuddyDriver", () => {
  it("exposes driver metadata, default config, and isolates continuation identity by configDir", () => {
    expect(CodebuddyDriver.driverKind).toBe(CODEBUDDY_PROVIDER);
    expect(CodebuddyDriver.metadata.displayName).toBe("CodeBuddy");
    expect(CodebuddyDriver.metadata.supportsMultipleInstances).toBe(true);

    const defaults = CodebuddyDriver.defaultConfig();
    expect(defaults.enabled).toBe(false);
    expect(defaults.binaryPath).toBe("codebuddy");
    expect(defaults.launchArgs).toBe("");
    expect(defaults.customModels).toEqual([]);

    expect(codebuddyContinuationIdentity({}).continuationKey).toBe("codebuddy");
    expect(codebuddyContinuationIdentity({ configDir: "/custom/codebuddy" }).continuationKey).toBe(
      "codebuddy:config:/custom/codebuddy",
    );
  });

  it.effect(
    "creates isolated provider instances, wires auth/setup flags, and marks WorkBuddy lite bundles manual-only",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-codebuddy-driver-" });

        // Set up a fake WorkBuddy lite-wb layout (`bin/codebuddy` + `dist/codebuddy-lite-wb.mjs`).
        const binDir = path.join(tempDir, "cli", "bin");
        const distDir = path.join(tempDir, "cli", "dist");
        const binaryPath = path.join(binDir, "codebuddy");
        yield* fs.makeDirectory(binDir, { recursive: true });
        yield* fs.makeDirectory(distDir, { recursive: true });
        yield* fs.writeFileString(binaryPath, "#!/bin/sh\n");
        yield* fs.writeFileString(path.join(distDir, "codebuddy-lite-wb.mjs"), "export {};\n");

        const fakeSpawner = makeCodebuddyDriverSpawner({ binaryPath, version: "2.181.0" });
        const driverLayer = Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          SecureRandom.layerWebCrypto,
          Layer.succeed(
            ProviderEventLoggers.ProviderEventLoggers,
            ProviderEventLoggers.NoOpProviderEventLoggers,
          ),
          Layer.effect(
            ProviderLatestVersions.ProviderLatestVersions,
            ProviderLatestVersions.make(),
          ),
          emptyHttpClientLayer,
          TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, fakeSpawner),
        );

        const driverServices = yield* Layer.build(driverLayer);

        const apiKeyInstance = yield* CodebuddyDriver.create({
          instanceId: ProviderInstanceId.make("codebuddy_key"),
          displayName: "CodeBuddy Key",
          accentColor: "#00B894",
          environment: [
            { name: "CODEBUDDY_API_KEY", value: "sk-test-key", sensitive: true },
            { name: "CODEBUDDY_CONFIG_DIR", value: "~/.cb-key", sensitive: false },
          ],
          enabled: true,
          config: decodeCodebuddySettings({ enabled: true, binaryPath }),
        }).pipe(
          Effect.provide(driverServices),
          Effect.provideService(HostProcess.Environment, { HOME: tempDir }),
          Effect.provideService(HostProcess.HomeDirectory, tempDir),
        );

        expect(apiKeyInstance.driverKind).toBe(CODEBUDDY_PROVIDER);
        expect(apiKeyInstance.continuationIdentity.continuationKey).toBe(
          `codebuddy:config:${path.join(tempDir, ".cb-key")}`,
        );
        expect(apiKeyInstance.orchestrationAdapter).toBeDefined();
        expect(apiKeyInstance.textGeneration).toBeDefined();
        expect(apiKeyInstance.auth).toBeDefined();

        const apiKeySnapshot = yield* apiKeyInstance.snapshot.refresh;
        expect(apiKeySnapshot.installed).toBe(true);
        expect(apiKeySnapshot.status).toBe("ready");
        expect(apiKeySnapshot.version).toBe("2.181.0");
        // Env API key disables browser auth/logout controls.
        expect(apiKeySnapshot.setup).toEqual({ canAuthenticate: false, canInstall: false });
        expect(apiKeySnapshot.auth.canLogout).toBe(false);
        // WorkBuddy lite bundle resolves manual-only maintenance capabilities.
        const maintenance = yield* apiKeyInstance.snapshot.resolveMaintenance();
        expect(maintenance.update).toBeNull();
        expect(maintenance.packageName).toBeNull();
        expect(apiKeySnapshot.models.some((m) => m.slug === "glm-5.1")).toBe(true);

        const oauthInstance = yield* CodebuddyDriver.create({
          instanceId: ProviderInstanceId.make("codebuddy_oauth"),
          displayName: "CodeBuddy OAuth",
          accentColor: "#00B894",
          environment: [{ name: "WORKBUDDY_CONFIG_DIR", value: `${tempDir}/wb`, sensitive: false }],
          enabled: true,
          config: decodeCodebuddySettings({ enabled: true, binaryPath }),
        }).pipe(
          Effect.provide(driverServices),
          Effect.provideService(HostProcess.Environment, { HOME: tempDir }),
          Effect.provideService(HostProcess.HomeDirectory, tempDir),
        );

        expect(oauthInstance.continuationIdentity.continuationKey).toBe(
          `codebuddy:config:${tempDir}/wb`,
        );
        const oauthSnapshot = yield* oauthInstance.snapshot.refresh;
        expect(oauthSnapshot.setup).toEqual({ canAuthenticate: true, canInstall: false });
        expect(oauthSnapshot.auth.canLogout).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
