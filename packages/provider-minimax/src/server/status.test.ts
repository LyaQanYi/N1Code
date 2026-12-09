import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@n1code/contracts";
import * as HostProcess from "@n1code/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { minimaxClient } from "../client.ts";
import { resolveMinimaxLaunchArgs, type MinimaxSettings } from "../settings.ts";
import { minimaxPermissionModeValue, resolveMinimaxBinaryPath } from "./acpSupport.ts";
import {
  checkMinimaxProviderStatus,
  makePendingMinimaxProvider,
  parseMinimaxAcpCommandsAndSkills,
  parseMinimaxAcpModels,
  parseMinimaxProviderList,
} from "./status.ts";
import { makeMinimaxTextGeneration } from "./textGeneration.ts";

const encoder = new TextEncoder();
const decodeJson = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const BASE_SETTINGS: MinimaxSettings = {
  enabled: true,
  binaryPath: "",
  launchArgs: "",
  customModels: [],
};

function processHandle(input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}) {
  const bytes = (value: string | undefined) =>
    value === undefined || value.length === 0
      ? Stream.empty
      : Stream.succeed(encoder.encode(value));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_011),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
    exitStatus: Effect.succeed({
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(input.exitCode ?? 0),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: bytes(input.stdout),
    stderr: bytes(input.stderr),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeFakeMinimaxAcpHandle() {
  return Effect.gen(function* () {
    const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    let buffer = "";
    const push = (record: unknown) =>
      Queue.offer(stdout, encoder.encode(`${encodeJson(record)}\n`));

    const stdin = Sink.forEach((chunk: Uint8Array) =>
      Effect.gen(function* () {
        buffer += new TextDecoder().decode(chunk);
        while (true) {
          const nl = buffer.indexOf("\n");
          if (nl === -1) return;
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          const msg = decodeJson(line);
          const id = msg["id"];
          const method = msg["method"];
          if (method === "initialize") {
            yield* push({
              jsonrpc: "2.0",
              id,
              result: {
                protocolVersion: 1,
                agentCapabilities: {
                  loadSession: true,
                  promptCapabilities: { image: true, audio: false, embeddedContext: false },
                  sessionCapabilities: { list: {}, fork: {}, resume: {}, close: {} },
                },
                agentInfo: { name: "minimax-code", title: "MiniMax Code", version: "0.8.4" },
              },
            });
          } else if (method === "session/new") {
            yield* push({
              jsonrpc: "2.0",
              id,
              result: {
                sessionId: "mvs_probe_1",
                modes: {
                  currentModeId: "default",
                  availableModes: [
                    { id: "default", name: "Default" },
                    { id: "plan", name: "Plan" },
                  ],
                },
                configOptions: [
                  {
                    type: "select",
                    id: "permissionMode",
                    name: "Permission mode",
                    category: "_permission",
                    currentValue: "bypassPermissions",
                    options: [
                      { value: "default", name: "Ask" },
                      { value: "auto", name: "Auto" },
                      { value: "bypassPermissions", name: "Full access" },
                    ],
                  },
                  {
                    type: "select",
                    id: "model",
                    name: "Model",
                    category: "model",
                    currentValue: "minimax/MiniMax-M4",
                    options: [
                      {
                        value: "minimax/MiniMax-M4",
                        name: "M4",
                        _meta: {
                          "minimax-code/model": {
                            thinking: {
                              defaultEffort: "default",
                              effortOptions: ["default", "low", "medium", "high", "xhigh", "max"],
                            },
                          },
                        },
                      },
                      {
                        value: "minimax/MiniMax-M3.1-Flash",
                        name: "M3.1-Flash",
                        _meta: {
                          "minimax-code/model": {
                            thinking: {
                              defaultEffort: "high",
                              effortOptions: ["low", "medium", "high"],
                            },
                          },
                        },
                      },
                    ],
                  },
                ],
              },
            });
            yield* push({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "mvs_probe_1",
                update: {
                  sessionUpdate: "available_commands_update",
                  availableCommands: [
                    {
                      name: "compact",
                      description: "Shorten the active conversation",
                      input: { hint: "[instructions]" },
                    },
                    { name: "status", description: "Show account and model status" },
                    { name: "agent-manage", description: "[Skill] Manage agents" },
                  ],
                },
              },
            });
          }
        }
      }),
    );

    return ChildProcessSpawner.makeHandle({
      ...processHandle({}),
      exitCode: Effect.never,
      exitStatus: Effect.never,
      isRunning: Effect.succeed(true),
      stdin,
      stdout: Stream.fromQueue(stdout),
    });
  });
}

const emptyHttpClient = HttpClient.make((request) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}", { status: 404 }))),
);

describe("MiniMax Code settings, client, and parsers", () => {
  it("defines client metadata, validates launch args, and maps permission modes", () => {
    assert.equal(minimaxClient.driverKind, "minimax");
    assert.equal(minimaxClient.label, "MiniMax Code");
    assert.include(minimaxClient.acpRegistryAgentIds ?? [], "mcode");
    assert.equal(minimaxClient.icon?.viewBox, "0 0 24 24");

    assert.deepEqual(resolveMinimaxLaunchArgs(""), { ok: true, args: [] });
    assert.deepEqual(resolveMinimaxLaunchArgs("--append-system-prompt hello"), {
      ok: true,
      args: ["--append-system-prompt", "hello"],
    });
    assert.isFalse(resolveMinimaxLaunchArgs("--version").ok);
    assert.isFalse(resolveMinimaxLaunchArgs("--").ok);

    assert.equal(minimaxPermissionModeValue({ runtimeMode: "approval-required" }), "default");
    assert.equal(minimaxPermissionModeValue({ runtimeMode: "auto" }), "auto");
    assert.equal(minimaxPermissionModeValue({ runtimeMode: "full-access" }), "bypassPermissions");
    assert.equal(
      minimaxPermissionModeValue({ runtimeMode: "full-access", approvalPolicy: "on-request" }),
      "default",
    );
  });

  it("parses provider list auth, ACP models/efforts, and commands/skills", () => {
    const oauth = parseMinimaxProviderList(
      "* minimax_oauth\tactive\tmanaged login\n  minimax_api\tenabled\tno key\n",
    );
    assert.equal(oauth.status, "authenticated");
    assert.equal(oauth.type, "oauth");

    const apiKey = parseMinimaxProviderList(
      "  minimax_oauth\tenabled\tnot signed in\n  minimax_api\tenabled\tno key\n",
      { MINIMAX_API_KEY: "sk-test" },
    );
    assert.equal(apiKey.status, "authenticated");
    assert.equal(apiKey.type, "apiKey");

    const unauth = parseMinimaxProviderList("  minimax_oauth\tenabled\tnot signed in\n");
    assert.equal(unauth.status, "unauthenticated");

    const models = parseMinimaxAcpModels({
      models: {
        currentModelId: "minimax/MiniMax-M4",
        availableModels: [
          {
            modelId: "minimax/MiniMax-M4",
            name: "M4",
            _meta: {
              "minimax-code/model": {
                thinking: { defaultEffort: "default", effortOptions: ["default", "low", "max"] },
              },
            },
          },
          { modelId: "minimax/MiniMax-M3#none-thinking", name: "M3" },
        ],
      },
    });
    assert.deepEqual(
      models.map((m) => [m.slug, m.isDefault ?? false]),
      [
        ["minimax/MiniMax-M4", true],
        ["minimax/MiniMax-M3#none-thinking", false],
      ],
    );
    assert.equal(models[0]?.capabilities?.optionDescriptors?.[0]?.id, "reasoningEffort");

    const { slashCommands, skills } = parseMinimaxAcpCommandsAndSkills([
      { name: "status", description: "Show account status" },
      { name: "agent-manage", description: "[Skill] Manage desktop agents" },
    ]);
    assert.deepEqual(
      slashCommands.map((c) => c.name),
      ["compact", "status"],
    );
    assert.equal(skills[0]?.name, "agent-manage");
    assert.equal(skills[0]?.description, "Manage desktop agents");
  });

  it.effect("auto-discovers ~/.minimax-code/bin/mcode when mcode is not on PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "n1-minimax-home-" });
      const binDir = path.join(home, ".minimax-code", "bin");
      yield* fs.makeDirectory(binDir, { recursive: true });
      const isWindows = yield* HostProcess.isWindows;
      const expected = path.join(binDir, isWindows ? "mcode.cmd" : "mcode");
      yield* fs.writeFileString(expected, "#!/bin/sh\necho 0.8.4\n");

      const resolved = yield* resolveMinimaxBinaryPath(BASE_SETTINGS, { PATH: "" }, home);
      assert.equal(resolved, expected);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("MiniMax Code status probe & text generation", () => {
  it.effect("builds pending snapshots without T3 strings", () =>
    Effect.gen(function* () {
      const disabled = yield* makePendingMinimaxProvider({ ...BASE_SETTINGS, enabled: false });
      assert.equal(disabled.status, "disabled");
      assert.include(disabled.message ?? "", "N1 Code");
      assert.notInclude(disabled.message ?? "", "T3");
    }),
  );

  it.effect("reports missing binary cleanly", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
          }),
        ),
      );
      const snapshot = yield* checkMinimaxProviderStatus(BASE_SETTINGS, {
        PATH: "",
        HOME: "/nonexistent",
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(HttpClient.HttpClient, emptyHttpClient),
        Effect.provide(SecureRandom.layerWebCrypto),
      );
      assert.equal(snapshot.installed, false);
      assert.equal(snapshot.status, "error");
      assert.include(snapshot.message ?? "", "mcode");
      assert.include(snapshot.message ?? "", "@minimax-ai/code");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("discovers models, commands, and skills over ACP when authenticated", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make((command) => {
        const args = ChildProcess.isStandardCommand(command) ? command.args : [];
        if (args.includes("--version")) {
          return Effect.succeed(processHandle({ stdout: "0.8.4\n" }));
        }
        if (args[0] === "provider" && args[1] === "list") {
          return Effect.succeed(
            processHandle({ stdout: "* minimax_oauth\tactive\tmanaged login\n" }),
          );
        }
        if (args[0] === "acp") {
          return makeFakeMinimaxAcpHandle();
        }
        return Effect.die(`Unexpected command: ${args.join(" ")}`);
      });

      const snapshot = yield* checkMinimaxProviderStatus(
        { ...BASE_SETTINGS, binaryPath: "/fake/mcode" },
        { PATH: "", HOME: "/nonexistent" },
        "/tmp",
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(HttpClient.HttpClient, emptyHttpClient),
        Effect.provide(SecureRandom.layerWebCrypto),
      );

      assert.equal(snapshot.status, "ready");
      assert.equal(snapshot.version, "0.8.4");
      assert.equal(snapshot.auth.status, "authenticated");
      assert.deepEqual(
        snapshot.models.map((m) => m.slug),
        ["minimax/MiniMax-M4", "minimax/MiniMax-M3.1-Flash"],
      );
      assert.deepEqual(
        snapshot.slashCommands.map((c) => c.name),
        ["compact", "status"],
      );
      assert.equal(snapshot.skills[0]?.name, "agent-manage");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("runs mcode exec --mode lightweight --permission off for text generation", () =>
    Effect.gen(function* () {
      const capturedArgs: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command))
          return Effect.die("Expected standard command");
        capturedArgs.push(command.args.map(String));
        return Effect.succeed(
          processHandle({ stdout: JSON.stringify({ title: "Add MiniMax Code driver" }) }),
        );
      });

      const textGen = yield* makeMinimaxTextGeneration(
        { ...BASE_SETTINGS, binaryPath: "/fake/mcode" },
        {},
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const result = yield* textGen.generateThreadTitle({
        cwd: "/tmp",
        message: "Integrate MiniMax Code CLI",
        modelSelection: {
          instanceId: ProviderInstanceId.make("minimax"),
          model: "default",
          options: [{ id: "reasoningEffort", value: "low" }],
        },
      });
      assert.equal(result.title, "Add MiniMax Code driver");
      assert.include(capturedArgs[0]!, "exec");
      assert.include(capturedArgs[0]!, "lightweight");
      assert.include(capturedArgs[0]!, "off");
      assert.include(capturedArgs[0]!, "minimax/MiniMax-M3.1-Flash");
      assert.include(capturedArgs[0]!, "low");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
