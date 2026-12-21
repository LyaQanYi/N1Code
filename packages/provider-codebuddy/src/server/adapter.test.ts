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
import * as TestProviderHost from "@n1code/provider-testing/TestProviderHost";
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

import { CodebuddySettings } from "../settings.ts";
import {
  CODEBUDDY_MODE_CONFIG_ID,
  CODEBUDDY_MODEL_CONFIG_ID,
  CODEBUDDY_THOUGHT_LEVEL_CONFIG_ID,
  codebuddyApprovalOptions,
  codebuddyModeValue,
  codebuddyPermissionDisposition,
} from "./acpSupport.ts";
import {
  CODEBUDDY_PROVIDER,
  makeCodebuddyAdapterV2,
  makeCodebuddyAdapterV2Driver,
} from "./adapter.ts";

const encoder = new TextEncoder();
const decodeSettings = Schema.decodeSync(CodebuddySettings);
const decodeJson = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isOpenSessionError = Schema.is(ProviderAdapter.ProviderAdapterOpenSessionError);

function makeFakeCodebuddyAcpSpawner(options?: {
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
          id: CODEBUDDY_MODE_CONFIG_ID,
          name: "Mode",
          category: "mode",
          currentValue: "default",
          options: [
            { value: "default", name: "Default" },
            { value: "acceptEdits", name: "Accept edits" },
            { value: "plan", name: "Plan" },
            { value: "auto", name: "Auto" },
            { value: "bypassPermissions", name: "Full access" },
          ],
        },
        {
          type: "select",
          id: CODEBUDDY_MODEL_CONFIG_ID,
          name: "Model",
          category: "model",
          currentValue: "auto",
          options: [
            { value: "auto", name: "Auto" },
            { value: "glm-5.1", name: "GLM-5.1" },
          ],
        },
        {
          type: "select",
          id: CODEBUDDY_THOUGHT_LEVEL_CONFIG_ID,
          name: "Thought level",
          category: "thought_level",
          currentValue: "low",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
      ];

      const pushRaw = (line: string) =>
        Queue.offer(stdout, encoder.encode(`${line}\n`)).pipe(Effect.asVoid);
      const push = (record: unknown) => pushRaw(encodeJson(record));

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
              // Emit a non-JSON banner line to exercise stripCodebuddyStdoutNoise end-to-end.
              yield* pushRaw("CodeBuddy HTTP bridge listening on http://127.0.0.1:0");
              yield* push({
                jsonrpc: "2.0",
                id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: {},
                  agentInfo: { name: "codebuddy", version: "2.181.0" },
                },
              });
            } else if (method === "session/new") {
              yield* push({
                jsonrpc: "2.0",
                id,
                result: {
                  sessionId: "cb-session-1",
                  configOptions,
                },
              });
            } else if (method === "session/set_config_option") {
              const configId = String(params["configId"] ?? "");
              const value = params["value"];
              configCalls.push({ configId, value });
              if (configId === CODEBUDDY_THOUGHT_LEVEL_CONFIG_ID && options?.rejectEffort) {
                yield* push({
                  jsonrpc: "2.0",
                  id,
                  error: { code: -32602, message: "Thought level unsupported" },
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
                  sessionId: "cb-session-1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "cb-msg-1",
                    content: {
                      type: "text",
                      text: options?.promptText ?? "Hello from CodeBuddy",
                    },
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
        pid: ChildProcessSpawner.ProcessId(900_000_051),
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

describe("provider-codebuddy adapter", () => {
  it("maps runtime/interaction policies to CodeBuddy mode values and approval options", () => {
    expect(codebuddyModeValue({ runtimeMode: "approval-required" })).toBe("default");
    expect(codebuddyModeValue({ runtimeMode: "auto-accept-edits" })).toBe("acceptEdits");
    expect(codebuddyModeValue({ runtimeMode: "auto" })).toBe("auto");
    expect(codebuddyModeValue({ runtimeMode: "full-access" })).toBe("bypassPermissions");
    expect(codebuddyModeValue({ runtimeMode: "full-access", interactionMode: "plan" })).toBe(
      "plan",
    );
    expect(
      codebuddyModeValue({ runtimeMode: "full-access", sandboxPolicy: { type: "readOnly" } }),
    ).toBe("default");

    const requestWithOnce = {
      sessionId: "s1",
      toolCall: { toolCallId: "tc1", kind: "execute" as const },
      options: [
        { optionId: "once", kind: "allow_once" as const, name: "Once" },
        { optionId: "deny", kind: "reject_once" as const, name: "Deny" },
      ],
    };
    expect(codebuddyApprovalOptions(requestWithOnce)).toEqual([
      { decision: "accept", label: "Allow once" },
      { decision: "decline", label: "Deny" },
      { decision: "cancel", label: "Cancel" },
    ]);
    expect(
      codebuddyPermissionDisposition({ runtimeMode: "full-access", cwd: "/tmp" }, requestWithOnce),
    ).toBe("allow");
    expect(
      codebuddyPermissionDisposition(
        { runtimeMode: "full-access", cwd: "/tmp" },
        { ...requestWithOnce, options: [] },
      ),
    ).toBe("ask");
  });

  it.effect(
    "exposes capabilities, strips stdout noise, applies model/thought_level, and completes a turn",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-codebuddy-adapter-" });
        const now = yield* DateTime.now;
        const { spawner, configCalls, spawnedArgs } = makeFakeCodebuddyAcpSpawner({
          promptText: "CodeBuddy response ok",
        });

        const adapterLayer = Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          SecureRandom.layerWebCrypto,
          TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const services = yield* Layer.build(adapterLayer);

        const adapter = yield* makeCodebuddyAdapterV2({
          instanceId: ProviderInstanceId.make("codebuddy"),
          settings: decodeSettings({
            enabled: true,
            binaryPath: "/fake/codebuddy",
            launchArgs: "--verbose",
          }),
          environment: { HOME: tempDir },
          homeDirectory: tempDir,
          selfInvocation: { command: process.execPath, entrypoint: undefined },
        }).pipe(Effect.provide(services));

        const capabilities = yield* adapter.getCapabilities();
        expect(capabilities.sessions.supportsModelSwitchInSession).toBe(true);
        expect(capabilities.threads.canForkThread).toBe(true);
        expect(capabilities.tools.supportsMcpTools).toBe(true);

        const threadId = ThreadId.make("thread-cb-1");
        const modelSelection = {
          instanceId: ProviderInstanceId.make("codebuddy"),
          model: "glm-5.1",
          options: [{ id: "reasoningEffort", value: "high" }],
        };
        const runtimePolicy = {
          runtimeMode: "auto-accept-edits" as const,
          interactionMode: "plan" as const,
          cwd: tempDir,
        };

        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("ps-cb-1"),
          modelSelection,
          runtimePolicy,
        });

        const thread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        expect(thread.nativeThreadRef?.nativeId).toBe("cb-session-1");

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
          projectId: ProjectId.make("proj-cb"),
          title: "CodeBuddy test",
          modelSelection,
          runtimeMode: "auto-accept-edits",
          interactionMode: "plan",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: thread.id,
          createdAt: now,
          updatedAt: now,
        } as unknown as OrchestrationV2AppThread;

        yield* session.startTurn({
          appThread,
          threadId,
          runId: RunId.make("run-cb-1"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt-cb-1"),
          rootNodeId: NodeId.make("node-cb-1"),
          providerThread: thread,
          runtimePolicy,
          modelSelection,
          message: {
            messageId: MessageId.make("msg-cb-1"),
            text: "Plan this refactor",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });

        const settled = yield* Deferred.await(turnCompleted);
        expect(settled.status).toBe("completed");
        expect(assistantTexts.at(-1)).toContain("CodeBuddy response ok");
        expect(spawnedArgs[0]).toEqual(["--acp", "--acp-transport", "stdio", "--verbose"]);
        expect(configCalls).toContainEqual({
          configId: CODEBUDDY_MODE_CONFIG_ID,
          value: "plan",
        });
        expect(configCalls).toContainEqual({
          configId: CODEBUDDY_MODEL_CONFIG_ID,
          value: "glm-5.1",
        });
        expect(configCalls).toContainEqual({
          configId: CODEBUDDY_THOUGHT_LEVEL_CONFIG_ID,
          value: "high",
        });

        yield* Fiber.interrupt(eventFiber);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("translates ACP prompt errors and tolerates rejected thought_level changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-codebuddy-err-" });
      const now = yield* DateTime.now;
      const { spawner } = makeFakeCodebuddyAcpSpawner({
        rejectEffort: true,
        promptError: { code: -32002, message: "Upstream model unavailable" },
      });

      const adapterLayer = Layer.mergeAll(
        IdAllocator.layer,
        McpProviderSessions.layer,
        SecureRandom.layerWebCrypto,
        TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const services = yield* Layer.build(adapterLayer);

      const adapter = yield* makeCodebuddyAdapterV2({
        instanceId: ProviderInstanceId.make("codebuddy"),
        settings: decodeSettings({ enabled: true, binaryPath: "/fake/codebuddy" }),
        environment: { HOME: tempDir },
        homeDirectory: tempDir,
        selfInvocation: { command: process.execPath, entrypoint: undefined },
      }).pipe(Effect.provide(services));

      const threadId = ThreadId.make("thread-cb-err");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codebuddy"),
        model: "auto",
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      const runtimePolicy = {
        runtimeMode: "approval-required" as const,
        interactionMode: "default" as const,
        cwd: tempDir,
      };

      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("ps-cb-err"),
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
        projectId: ProjectId.make("proj-cb"),
        title: "CodeBuddy error test",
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
        runId: RunId.make("run-cb-err"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-cb-err"),
        rootNodeId: NodeId.make("node-cb-err"),
        providerThread: thread,
        runtimePolicy,
        modelSelection,
        message: {
          messageId: MessageId.make("msg-cb-err"),
          text: "Trigger error",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });

      const failedTurn = yield* Deferred.await(turnFailed);
      expect(failedTurn.status).toBe("failed");
      expect(failedTurn.failure?.class).toBe("provider_error");
      expect(failedTurn.failure?.message).toBe("Upstream model unavailable");
      expect(failedTurn.failure?.code).toBe("-32002");

      yield* Fiber.interrupt(eventFiber);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails openSession with ProviderAdapterOpenSessionError on invalid or unclosed launchArgs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-codebuddy-bad-args-" });
        let spawnCount = 0;
        const spawner = ChildProcessSpawner.make(() => {
          spawnCount += 1;
          return Effect.die("spawner should not be invoked");
        });

        const adapterLayer = Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          SecureRandom.layerWebCrypto,
          TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const services = yield* Layer.build(adapterLayer);

        for (const launchArgs of ["--acp", '--verbose "unclosed']) {
          const adapter = yield* makeCodebuddyAdapterV2({
            instanceId: ProviderInstanceId.make("codebuddy"),
            settings: decodeSettings({ enabled: true, binaryPath: "/fake/codebuddy", launchArgs }),
            environment: { HOME: tempDir },
            homeDirectory: tempDir,
            selfInvocation: { command: process.execPath, entrypoint: undefined },
          }).pipe(Effect.provide(services));

          const exit = yield* adapter
            .openSession({
              threadId: ThreadId.make("thread-cb-bad"),
              providerSessionId: ProviderSessionId.make("ps-cb-bad"),
              modelSelection: {
                instanceId: ProviderInstanceId.make("codebuddy"),
                model: "auto",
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

  it.effect("creates an adapter via makeCodebuddyAdapterV2Driver with default config", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-codebuddy-adapter-drv-" });
      const driver = makeCodebuddyAdapterV2Driver();
      expect(driver.driverKind).toBe(CODEBUDDY_PROVIDER);
      expect(driver.defaultConfig().binaryPath).toBe("codebuddy");

      const adapter = yield* driver
        .create({
          instanceId: ProviderInstanceId.make("codebuddy_1"),
          displayName: "CodeBuddy",
          accentColor: "#00B894",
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
              TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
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
