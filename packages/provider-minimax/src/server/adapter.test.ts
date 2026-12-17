import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderTurn,
} from "@n1code/contracts";
import * as IdAllocator from "@n1code/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@n1code/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@n1code/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@n1code/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@n1code/provider-core/server/ProviderHost";
import * as HostProcess from "@n1code/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { MinimaxSettings } from "../settings.ts";
import {
  MINIMAX_EFFORT_CONFIG_ID,
  MINIMAX_MODEL_CONFIG_ID,
  MINIMAX_PERMISSION_MODE_CONFIG_ID,
  minimaxApprovalOptions,
  minimaxPermissionDisposition,
  minimaxPermissionModeValue,
} from "./acpSupport.ts";
import { MINIMAX_PROVIDER, makeMinimaxAdapterV2, makeMinimaxAdapterV2Driver } from "./adapter.ts";

const encoder = new TextEncoder();
const decodeSettings = Schema.decodeSync(MinimaxSettings);
const decodeJson = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isOpenSessionError = Schema.is(ProviderAdapter.ProviderAdapterOpenSessionError);

function makeFakeProviderHost(dir: string): ProviderHost.ProviderHost["Service"] {
  return {
    paths: {
      cwd: dir,
      baseDir: dir,
      stateDir: dir,
      providerStatusCacheDir: dir,
      attachmentsDir: dir,
    },
    compatibility: () => Effect.undefined,
    resolveAttachmentPath: () => null,
  } as unknown as ProviderHost.ProviderHost["Service"];
}

function makeFakeMinimaxAcpSpawner(options?: {
  readonly promptText?: string;
  readonly promptError?: { readonly code: number; readonly message: string };
  readonly rejectEffort?: boolean;
}) {
  const configCalls: Array<{ readonly configId: string; readonly value: unknown }> = [];
  const spawnedArgs: Array<ReadonlyArray<string>> = [];

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (!ChildProcess.isStandardCommand(command)) {
        return yield* Effect.die("Expected standard command");
      }
      spawnedArgs.push(command.args.map(String));

      const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exitCodeDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      let closed = false;
      let buffer = "";

      let configOptions = [
        {
          type: "select",
          id: MINIMAX_PERMISSION_MODE_CONFIG_ID,
          name: "Permission mode",
          category: "mode",
          currentValue: "default",
          options: [
            { value: "default", name: "Ask" },
            { value: "auto", name: "Auto" },
            { value: "bypassPermissions", name: "Full access" },
          ],
        },
        {
          type: "select",
          id: MINIMAX_MODEL_CONFIG_ID,
          name: "Model",
          category: "model",
          currentValue: "minimax/MiniMax-M3.1-Flash",
          options: [
            { value: "minimax/MiniMax-M3.1-Flash", name: "MiniMax M3.1 Flash" },
            { value: "minimax/MiniMax-M3.1-Pro", name: "MiniMax M3.1 Pro" },
          ],
        },
        {
          type: "select",
          id: MINIMAX_EFFORT_CONFIG_ID,
          name: "Thinking effort",
          category: "thought_level",
          currentValue: "low",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
      ];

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
            const params = (msg["params"] ?? {}) as Record<string, unknown>;

            if (method === "initialize") {
              yield* push({
                jsonrpc: "2.0",
                id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: {},
                  agentInfo: { name: "mcode", version: "0.9.0" },
                },
              });
            } else if (method === "session/new") {
              yield* push({
                jsonrpc: "2.0",
                id,
                result: {
                  sessionId: "mm-session-1",
                  configOptions,
                },
              });
            } else if (method === "session/set_config_option") {
              const configId = String(params["configId"] ?? "");
              const value = params["value"];
              configCalls.push({ configId, value });
              if (configId === MINIMAX_EFFORT_CONFIG_ID && options?.rejectEffort) {
                yield* push({
                  jsonrpc: "2.0",
                  id,
                  error: { code: -32602, message: "Effort not supported for model" },
                });
                continue;
              }
              configOptions = configOptions.map((opt) =>
                opt.id === configId ? { ...opt, currentValue: String(value) } : opt,
              );
              yield* push({
                jsonrpc: "2.0",
                id,
                result: { configOptions },
              });
            } else if (method === "session/prompt") {
              if (options?.promptError) {
                yield* push({
                  jsonrpc: "2.0",
                  id,
                  error: {
                    code: options.promptError.code,
                    message: options.promptError.message,
                  },
                });
                continue;
              }
              yield* push({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "mm-session-1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "mm-msg-1",
                    content: { type: "text", text: options?.promptText ?? "Hello from MiniMax" },
                  },
                },
              });
              yield* push({
                jsonrpc: "2.0",
                id,
                result: { stopReason: "end_turn" },
              });
            } else if (method === "session/close") {
              yield* push({ jsonrpc: "2.0", id, result: {} });
            }
          }
        }),
      );

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(900_000_041),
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
    }),
  );

  return { spawner, configCalls, spawnedArgs };
}

describe("provider-minimax adapter", () => {
  it("maps runtime policies to MiniMax ACP permissionMode values and approval options", () => {
    expect(minimaxPermissionModeValue({ runtimeMode: "approval-required" })).toBe("default");
    expect(minimaxPermissionModeValue({ runtimeMode: "auto" })).toBe("auto");
    expect(minimaxPermissionModeValue({ runtimeMode: "auto-accept-edits" })).toBe("auto");
    expect(minimaxPermissionModeValue({ runtimeMode: "full-access" })).toBe("bypassPermissions");
    expect(
      minimaxPermissionModeValue({ runtimeMode: "full-access", approvalPolicy: "on-request" }),
    ).toBe("default");

    const requestWithoutOnce = {
      sessionId: "s1",
      toolCall: { toolCallId: "tc1", kind: "execute" as const },
      options: [
        { optionId: "always", kind: "allow_always" as const, name: "Always" },
        { optionId: "deny", kind: "reject_once" as const, name: "Deny" },
      ],
    };
    expect(minimaxApprovalOptions(requestWithoutOnce)).toEqual([
      { decision: "acceptForSession", label: "Allow for session" },
      { decision: "decline", label: "Deny" },
      { decision: "cancel", label: "Cancel" },
    ]);
    expect(
      minimaxPermissionDisposition({ runtimeMode: "full-access", cwd: "/tmp" }, requestWithoutOnce),
    ).toBe("ask");
  });

  it.effect(
    "exposes capabilities, applies model/effort config, streams assistant text, and closes cleanly",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-minimax-adapter-" });
        const now = yield* DateTime.now;
        const { spawner, configCalls, spawnedArgs } = makeFakeMinimaxAcpSpawner({
          promptText: "MiniMax reply complete",
        });

        const baseLayer = Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          SecureRandom.layerWebCrypto,
          Layer.succeed(ProviderHost.ProviderHost, makeFakeProviderHost(tempDir)),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const services = yield* Layer.build(baseLayer);

        const adapter = yield* makeMinimaxAdapterV2({
          instanceId: ProviderInstanceId.make("minimax"),
          settings: decodeSettings({
            enabled: true,
            binaryPath: "/fake/mcode",
            launchArgs: "--append-system-prompt custom",
          }),
          environment: { HOME: tempDir },
          homeDirectory: tempDir,
          selfInvocation: { command: process.execPath, entrypoint: undefined },
        }).pipe(Effect.provide(services));

        const capabilities = yield* adapter.getCapabilities();
        expect(capabilities.sessions.supportsModelSwitchInSession).toBe(true);
        expect(capabilities.threads.canForkThread).toBe(true);
        expect(capabilities.tools.supportsMcpTools).toBe(true);

        const threadId = ThreadId.make("thread-mm-1");
        const modelSelection = {
          instanceId: ProviderInstanceId.make("minimax"),
          model: "minimax/MiniMax-M3.1-Pro",
          options: [{ id: "reasoningEffort", value: "high" }],
        };
        const runtimePolicy = {
          runtimeMode: "auto" as const,
          interactionMode: "default" as const,
          cwd: tempDir,
        };

        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("ps-mm-1"),
          modelSelection,
          runtimePolicy,
        });

        const thread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        expect(thread.nativeThreadRef?.nativeId).toBe("mm-session-1");

        const turnCompleted = yield* Deferred.make<OrchestrationV2ProviderTurn>();
        const assistantTexts: Array<string> = [];
        const eventFiber = yield* session.events.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              if (event.type === "message.updated" && event.message.role === "assistant") {
                assistantTexts.push(event.message.text);
              }
              if (
                event.type === "provider_turn.updated" &&
                (event.providerTurn.status === "completed" ||
                  event.providerTurn.status === "failed")
              ) {
                yield* Deferred.succeed(turnCompleted, event.providerTurn);
              }
            }),
          ),
          Effect.forkScoped,
        );

        const appThread = {
          id: threadId,
          projectId: ProjectId.make("proj-mm"),
          title: "MiniMax test",
          modelSelection,
          runtimeMode: "auto",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: thread.id,
          createdAt: now,
          updatedAt: now,
        } as unknown as OrchestrationV2AppThread;

        yield* session.startTurn({
          appThread,
          threadId,
          runId: RunId.make("run-mm-1"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt-mm-1"),
          rootNodeId: NodeId.make("node-mm-1"),
          providerThread: thread,
          runtimePolicy,
          modelSelection,
          message: {
            messageId: MessageId.make("msg-mm-1"),
            text: "Hello MiniMax",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });

        const settledTurn = yield* Deferred.await(turnCompleted);
        expect(settledTurn.status).toBe("completed");
        expect(assistantTexts.at(-1)).toContain("MiniMax reply complete");
        expect(spawnedArgs[0]).toEqual(["acp", "--append-system-prompt", "custom"]);
        expect(configCalls).toContainEqual({
          configId: MINIMAX_PERMISSION_MODE_CONFIG_ID,
          value: "auto",
        });
        expect(configCalls).toContainEqual({
          configId: MINIMAX_MODEL_CONFIG_ID,
          value: "minimax/MiniMax-M3.1-Pro",
        });
        expect(configCalls).toContainEqual({
          configId: MINIMAX_EFFORT_CONFIG_ID,
          value: "high",
        });

        yield* Fiber.interrupt(eventFiber);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("translates ACP prompt errors into provider_error turn failures", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-minimax-err-" });
      const now = yield* DateTime.now;
      const { spawner } = makeFakeMinimaxAcpSpawner({
        rejectEffort: true,
        promptError: { code: -32001, message: "Rate limit exceeded" },
      });

      const baseLayer = Layer.mergeAll(
        IdAllocator.layer,
        McpProviderSessions.layer,
        SecureRandom.layerWebCrypto,
        Layer.succeed(ProviderHost.ProviderHost, makeFakeProviderHost(tempDir)),
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const services = yield* Layer.build(baseLayer);

      const adapter = yield* makeMinimaxAdapterV2({
        instanceId: ProviderInstanceId.make("minimax"),
        settings: decodeSettings({ enabled: true, binaryPath: "/fake/mcode" }),
        environment: { HOME: tempDir },
        homeDirectory: tempDir,
        selfInvocation: { command: process.execPath, entrypoint: undefined },
      }).pipe(Effect.provide(services));

      const threadId = ThreadId.make("thread-mm-err");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("minimax"),
        model: "default",
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      const runtimePolicy = {
        runtimeMode: "approval-required" as const,
        interactionMode: "default" as const,
        cwd: tempDir,
      };

      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("ps-mm-err"),
        modelSelection,
        runtimePolicy,
      });
      const thread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });

      const turnFailed =
        yield* Deferred.make<
          Extract<ProviderAdapter.ProviderAdapterV2Event, { readonly type: "turn.terminal" }>
        >();
      const eventFiber = yield* session.events.pipe(
        Stream.runForEach((event) =>
          event.type === "turn.terminal" && event.status === "failed"
            ? Deferred.succeed(turnFailed, event).pipe(Effect.asVoid)
            : Effect.void,
        ),
        Effect.forkScoped,
      );

      const appThread = {
        id: threadId,
        projectId: ProjectId.make("proj-mm"),
        title: "MiniMax error test",
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: thread.id,
        createdAt: now,
        updatedAt: now,
      } as unknown as OrchestrationV2AppThread;

      yield* session.startTurn({
        appThread,
        threadId,
        runId: RunId.make("run-mm-err"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-mm-err"),
        rootNodeId: NodeId.make("node-mm-err"),
        providerThread: thread,
        runtimePolicy,
        modelSelection,
        message: {
          messageId: MessageId.make("msg-mm-err"),
          text: "Trigger error",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });

      const failedTurn = yield* Deferred.await(turnFailed);
      expect(failedTurn.status).toBe("failed");
      expect(failedTurn.failure?.class).toBe("provider_error");
      expect(failedTurn.failure?.message).toBe("Rate limit exceeded");
      expect(failedTurn.failure?.code).toBe("-32001");

      yield* Fiber.interrupt(eventFiber);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails openSession with ProviderAdapterOpenSessionError on invalid or unclosed launchArgs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-minimax-bad-args-" });
        let spawnCount = 0;
        const spawner = ChildProcessSpawner.make(() => {
          spawnCount += 1;
          return Effect.die("spawner should not be invoked");
        });

        const baseLayer = Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          SecureRandom.layerWebCrypto,
          Layer.succeed(ProviderHost.ProviderHost, makeFakeProviderHost(tempDir)),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const services = yield* Layer.build(baseLayer);

        for (const launchArgs of ["--version", '--append-system-prompt "unclosed']) {
          const adapter = yield* makeMinimaxAdapterV2({
            instanceId: ProviderInstanceId.make("minimax"),
            settings: decodeSettings({ enabled: true, binaryPath: "/fake/mcode", launchArgs }),
            environment: { HOME: tempDir },
            homeDirectory: tempDir,
            selfInvocation: { command: process.execPath, entrypoint: undefined },
          }).pipe(Effect.provide(services));

          const exit = yield* adapter
            .openSession({
              threadId: ThreadId.make("thread-bad"),
              providerSessionId: ProviderSessionId.make("ps-bad"),
              modelSelection: {
                instanceId: ProviderInstanceId.make("minimax"),
                model: "default",
              },
              runtimePolicy: {
                runtimeMode: "approval-required",
                interactionMode: "default",
                cwd: tempDir,
              },
            })
            .pipe(Effect.exit);

          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const error = Cause.squash(exit.cause);
            expect(isOpenSessionError(error)).toBe(true);
          }
        }
        expect(spawnCount).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("creates an adapter via makeMinimaxAdapterV2Driver with default config", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-minimax-driver-" });
      const driver = makeMinimaxAdapterV2Driver();
      expect(driver.driverKind).toBe(MINIMAX_PROVIDER);
      expect(driver.defaultConfig().binaryPath).toBe("mcode");

      const adapter = yield* driver
        .create({
          instanceId: ProviderInstanceId.make("minimax_1"),
          displayName: "MiniMax Code",
          accentColor: "#FF6B00",
          environment: [],
          enabled: true,
          config: driver.defaultConfig(),
        })
        .pipe(
          Effect.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              McpProviderSessions.layer,
              SecureRandom.layerWebCrypto,
              Layer.succeed(
                ProviderEventLoggers.ProviderEventLoggers,
                ProviderEventLoggers.NoOpProviderEventLoggers,
              ),
              Layer.succeed(ProviderHost.ProviderHost, makeFakeProviderHost(tempDir)),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() => Effect.die("unused")),
              ),
            ),
          ),
          Effect.provideService(HostProcess.Environment, { HOME: tempDir }),
          Effect.provideService(HostProcess.HomeDirectory, tempDir),
        );

      const caps = yield* adapter.getCapabilities();
      expect(caps.tools.supportsMcpTools).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
