import * as NodeServices from "@effect/platform-node/NodeServices";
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
  type RuntimeRequestId,
} from "@n1code/contracts";
import * as IdAllocator from "@n1code/provider-core/server/IdAllocator";
import * as ProviderHost from "@n1code/provider-core/server/ProviderHost";
import * as HostProcess from "@n1code/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "@effect/vitest";

import { StepSettings } from "../settings.ts";
import { STEP_PROVIDER, makeStepAdapterV2, runtimeModeToStepPermissionPreset } from "./adapter.ts";
import { stepContinuationIdentity } from "./driver.ts";
import {
  StepRpcError,
  makeStepRpcConnection,
  type StepRpcConnection,
  type StepRpcRecord,
} from "./rpc.ts";

const decodeStepSettings = Schema.decodeSync(StepSettings);

describe("provider-step adapter & driver helpers", () => {
  it("maps runtime modes to Step Code permission presets", () => {
    expect(runtimeModeToStepPermissionPreset("approval-required")).toEqual({
      preset: "ask",
      approvalMode: "confirm",
      nonInteractiveApproval: "deny",
    });
    expect(runtimeModeToStepPermissionPreset("auto-accept-edits")).toEqual({
      preset: "approve-for-me",
      approvalMode: "auto",
      nonInteractiveApproval: "allow",
    });
    expect(runtimeModeToStepPermissionPreset("full-access")).toEqual({
      preset: "full-access",
      approvalMode: "auto",
      nonInteractiveApproval: "allow",
    });
  });

  it("isolates continuation identity by STEP_CODING_AGENT_DIR", () => {
    expect(stepContinuationIdentity({})).toEqual({
      driverKind: STEP_PROVIDER,
      continuationKey: "step",
    });
    expect(stepContinuationIdentity({ agentDir: "/tmp/step-work" })).toEqual({
      driverKind: STEP_PROVIDER,
      continuationKey: "step:agentDir:/tmp/step-work",
    });
  });

  it.effect("streams thinking, assistant text, tool execution, and approval round-trip", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped();
      const now = yield* DateTime.now;
      const fakeEvents = yield* Queue.unbounded<StepRpcRecord, StepRpcError>();
      const sentRecords: StepRpcRecord[] = [];
      const approvalReplied = yield* Deferred.make<StepRpcRecord>();

      const fakeConnection: StepRpcConnection = {
        send: (record) =>
          Effect.gen(function* () {
            sentRecords.push(record);
            if (record["type"] === "extension_ui_response") {
              yield* Deferred.succeed(approvalReplied, record);
            }
          }),
        request: (record) =>
          Effect.gen(function* () {
            sentRecords.push(record);
            if (record["type"] === "get_state") {
              return {
                model: { provider: "step", id: "step-5" },
                thinkingLevel: "max",
                sessionFile: `${tempDir}/session-1.jsonl`,
              };
            }
            if (record["type"] === "get_available_models") {
              return {
                models: [
                  {
                    provider: "step",
                    id: "step-5",
                    name: "step-5",
                    contextWindow: 1024000,
                    reasoning: true,
                  },
                ],
              };
            }
            if (record["type"] === "prompt") {
              yield* Queue.offer(fakeEvents, { type: "agent_start" });
              yield* Queue.offer(fakeEvents, {
                type: "message_start",
                message: { role: "assistant" },
              });
              yield* Queue.offer(fakeEvents, {
                type: "message_update",
                assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
              });
              yield* Queue.offer(fakeEvents, {
                type: "message_update",
                assistantMessageEvent: {
                  type: "thinking_delta",
                  contentIndex: 0,
                  delta: "Checking workspace",
                },
              });
              yield* Queue.offer(fakeEvents, {
                type: "message_update",
                assistantMessageEvent: {
                  type: "thinking_end",
                  contentIndex: 0,
                  thinking: "Checking workspace",
                },
              });
              yield* Queue.offer(fakeEvents, {
                type: "extension_ui_request",
                id: "ui-confirm-1",
                method: "confirm",
                title: "Run bash command",
                message: "echo hello",
              });
              yield* Queue.offer(fakeEvents, {
                type: "tool_execution_start",
                toolCallId: "tc-1",
                toolName: "bash",
                args: { command: "echo hello" },
              });
              yield* Queue.offer(fakeEvents, {
                type: "tool_execution_end",
                toolCallId: "tc-1",
                toolName: "bash",
                result: { content: [{ type: "text", text: "hello" }] },
                isError: false,
              });
              yield* Queue.offer(fakeEvents, {
                type: "message_update",
                assistantMessageEvent: { type: "text_start", contentIndex: 1 },
              });
              yield* Queue.offer(fakeEvents, {
                type: "message_update",
                assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Done!" },
              });
              yield* Queue.offer(fakeEvents, {
                type: "message_update",
                assistantMessageEvent: { type: "text_end", contentIndex: 1, content: "Done!" },
              });
              yield* Queue.offer(fakeEvents, {
                type: "message_end",
                message: {
                  role: "assistant",
                  provider: "step",
                  model: "step-5",
                  usage: { input: 100, output: 20, cacheRead: 10, totalTokens: 130 },
                },
              });
              return {};
            }
            return {};
          }),
        events: fakeEvents,
        exited: Effect.never,
        terminate: Effect.void,
      };

      const fakeHost = {
        paths: {
          providerStatusCacheDir: tempDir,
          stateDir: tempDir,
          attachmentsDir: tempDir,
        },
        compatibility: () => Effect.undefined,
        resolveAttachmentPath: () => null,
      } as unknown as ProviderHost.ProviderHost["Service"];

      const modelSelection = {
        instanceId: ProviderInstanceId.make("step"),
        model: "step/step-5",
      };
      const runtimePolicy = {
        runtimeMode: "approval-required" as const,
        interactionMode: "default" as const,
        cwd: tempDir,
      };

      const adapter = yield* makeStepAdapterV2({
        instanceId: ProviderInstanceId.make("step"),
        settings: decodeStepSettings({ enabled: true }),
        environment: { HOME: tempDir },
        createRpcConnection: () => Effect.succeed(fakeConnection),
      }).pipe(
        Effect.provide(IdAllocator.layer),
        Effect.provideService(ProviderHost.ProviderHost, fakeHost),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.HomeDirectory, tempDir),
        Effect.provideService(HostProcess.Environment, { HOME: tempDir }),
        Effect.provideService(HostProcess.WorkingDirectory, tempDir),
      );

      const threadId = ThreadId.make("thread-1");
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("ps-1"),
        modelSelection,
        runtimePolicy,
      });

      const thread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      expect(thread.nativeThreadRef?.nativeId).toBe(`${tempDir}/session-1.jsonl`);

      const collected: Array<string> = [];
      const approvalSeen = yield* Deferred.make<RuntimeRequestId>();
      const turnDone = yield* Deferred.make<void>();

      const eventFiber = yield* session.events.pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            collected.push(event.type);
            if (
              event.type === "runtime_request.updated" &&
              event.runtimeRequest.status === "pending"
            ) {
              yield* Deferred.succeed(approvalSeen, event.runtimeRequest.id);
            }
            if (
              event.type === "provider_turn.updated" &&
              event.providerTurn.status === "completed"
            ) {
              yield* Deferred.succeed(turnDone, undefined);
            }
          }),
        ),
        Effect.forkScoped,
      );

      const appThread = {
        id: threadId,
        projectId: ProjectId.make("proj-1"),
        title: "Test",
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
        runId: RunId.make("run-1"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-1"),
        rootNodeId: NodeId.make("node-1"),
        providerThread: thread,
        runtimePolicy,
        modelSelection,
        message: {
          messageId: MessageId.make("msg-1"),
          text: "Say hello",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });

      const pendingRequestId = yield* Deferred.await(approvalSeen);
      yield* session.respondToRuntimeRequest({
        requestId: pendingRequestId,
        decision: "accept",
      });

      const replyRecord = yield* Deferred.await(approvalReplied);
      expect(replyRecord).toEqual({
        type: "extension_ui_response",
        id: "ui-confirm-1",
        confirmed: true,
      });

      yield* Queue.offer(fakeEvents, { type: "agent_settled" });
      yield* Deferred.await(turnDone);
      yield* Fiber.interrupt(eventFiber);

      expect(collected).toContain("turn_item.updated");
      expect(collected).toContain("message.updated");
      expect(collected).toContain("runtime_request.updated");
      expect(collected).toContain("provider_turn.updated");

      const caps = yield* adapter.getCapabilities();
      expect(caps.tools.supportsMcpTools).toBe(false);
      expect(caps.orchestration).toEqual({
        canRunAsWorker: true,
        canLeadOrchestration: false,
        degradedReason: "provider_unsupported",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "surfaces switch_session RPC failures and cancellations as ProviderAdapterV2Error instead of swallowing them",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped();
        const fakeEvents = yield* Queue.unbounded<StepRpcRecord, StepRpcError>();
        let switchBehavior: "fail" | "cancel" = "fail";

        const fakeConnection: StepRpcConnection = {
          send: () => Effect.void,
          request: (record) => {
            if (record["type"] === "get_state") {
              return Effect.succeed({
                model: { provider: "step", id: "step-5" },
                thinkingLevel: "max",
                sessionFile: `${tempDir}/session-initial.jsonl`,
              });
            }
            if (record["type"] === "get_available_models") {
              return Effect.succeed({ models: [] });
            }
            if (record["type"] === "switch_session") {
              return switchBehavior === "fail"
                ? Effect.fail(
                    new StepRpcError({ operation: "switch_session", detail: "session missing" }),
                  )
                : Effect.succeed({ cancelled: true });
            }
            return Effect.succeed({});
          },
          events: fakeEvents,
          exited: Effect.never,
          terminate: Effect.void,
        };

        const fakeHost = {
          paths: {
            providerStatusCacheDir: tempDir,
            stateDir: tempDir,
            attachmentsDir: tempDir,
          },
          compatibility: () => Effect.undefined,
          resolveAttachmentPath: () => null,
        } as unknown as ProviderHost.ProviderHost["Service"];

        const modelSelection = {
          instanceId: ProviderInstanceId.make("step"),
          model: "step/step-5",
        };
        const runtimePolicy = {
          runtimeMode: "approval-required" as const,
          interactionMode: "default" as const,
          cwd: tempDir,
        };

        const adapter = yield* makeStepAdapterV2({
          instanceId: ProviderInstanceId.make("step"),
          settings: decodeStepSettings({ enabled: true }),
          environment: { HOME: tempDir },
          createRpcConnection: () => Effect.succeed(fakeConnection),
        }).pipe(
          Effect.provide(IdAllocator.layer),
          Effect.provideService(ProviderHost.ProviderHost, fakeHost),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.HomeDirectory, tempDir),
          Effect.provideService(HostProcess.Environment, { HOME: tempDir }),
          Effect.provideService(HostProcess.WorkingDirectory, tempDir),
        );

        const threadId = ThreadId.make("thread-resume-fail");
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("ps-resume-fail"),
          modelSelection,
          runtimePolicy,
        });
        const initialThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const foreignThread = {
          ...initialThread,
          nativeThreadRef: {
            driver: STEP_PROVIDER,
            nativeId: `${tempDir}/missing-session.jsonl`,
            strength: "strong" as const,
          },
        };

        const resumeError = yield* Effect.flip(
          session.resumeThread({
            providerThread: foreignThread,
            threadId,
            modelSelection,
            runtimePolicy,
          }),
        );
        expect(resumeError._tag).toBe("ProviderAdapterResumeThreadError");
        expect(String(resumeError.cause)).toContain("session_resume_failed");

        const ensureError = yield* Effect.flip(
          session.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
            existingProviderThread: foreignThread,
          }),
        );
        expect(ensureError._tag).toBe("ProviderAdapterEnsureThreadError");
        expect(String(ensureError.cause)).toContain("session_resume_failed");

        switchBehavior = "cancel";
        const cancelError = yield* Effect.flip(
          session.resumeThread({
            providerThread: foreignThread,
            threadId,
            modelSelection,
            runtimePolicy,
          }),
        );
        expect(cancelError._tag).toBe("ProviderAdapterResumeThreadError");
        expect(String(cancelError.cause)).toContain("session_resume_failed");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "forwards resolveExtractedTextPath for non-image attachments and sends runtime instructions once per session",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped();
        const now = yield* DateTime.now;
        const fakeEvents = yield* Queue.unbounded<StepRpcRecord, StepRpcError>();
        const promptMessages: Array<string> = [];
        const steerMessages: Array<string> = [];
        let failNextPrompt = true;

        const fakeConnection: StepRpcConnection = {
          send: () => Effect.void,
          request: (record) => {
            if (record["type"] === "get_state") {
              return Effect.succeed({
                model: { provider: "step", id: "step-5" },
                thinkingLevel: "max",
                sessionFile: `${tempDir}/session-inst.jsonl`,
              });
            }
            if (record["type"] === "get_available_models") {
              return Effect.succeed({ models: [] });
            }
            if (record["type"] === "prompt") {
              const message = String(record["message"] ?? "");
              promptMessages.push(message);
              if (failNextPrompt) {
                failNextPrompt = false;
                return Effect.fail(
                  new StepRpcError({ operation: "prompt", detail: "transient failure" }),
                );
              }
              return Effect.succeed({});
            }
            if (record["type"] === "steer") {
              steerMessages.push(String(record["message"] ?? ""));
              return Effect.succeed({});
            }
            return Effect.succeed({});
          },
          events: fakeEvents,
          exited: Effect.never,
          terminate: Effect.void,
        };

        const pdfPath = `${tempDir}/spec.pdf`;
        const extractedPath = `${tempDir}/spec.pdf.txt`;
        const fakeHost = {
          paths: {
            providerStatusCacheDir: tempDir,
            stateDir: tempDir,
            attachmentsDir: tempDir,
          },
          compatibility: () => Effect.undefined,
          resolveAttachmentPath: () => pdfPath,
          resolveExtractedTextPath: (path: string) =>
            Effect.succeed(path === pdfPath ? extractedPath : undefined),
        } as unknown as ProviderHost.ProviderHost["Service"];

        const modelSelection = {
          instanceId: ProviderInstanceId.make("step"),
          model: "step/step-5",
        };
        const runtimePolicy = {
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          cwd: tempDir,
        };

        const adapter = yield* makeStepAdapterV2({
          instanceId: ProviderInstanceId.make("step"),
          settings: decodeStepSettings({ enabled: true }),
          environment: { HOME: tempDir },
          createRpcConnection: () => Effect.succeed(fakeConnection),
        }).pipe(
          Effect.provide(IdAllocator.layer),
          Effect.provideService(ProviderHost.ProviderHost, fakeHost),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.HomeDirectory, tempDir),
          Effect.provideService(HostProcess.Environment, { HOME: tempDir }),
          Effect.provideService(HostProcess.WorkingDirectory, tempDir),
        );

        const threadId = ThreadId.make("thread-inst");
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("ps-inst"),
          modelSelection,
          runtimePolicy,
        });
        const thread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const appThread = {
          id: threadId,
          projectId: ProjectId.make("proj-1"),
          title: "Test",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: thread.id,
          createdAt: now,
          updatedAt: now,
        } as unknown as OrchestrationV2AppThread;

        const pdfAttachment = {
          type: "file" as const,
          id: "att-pdf-1",
          name: "spec.pdf",
          mimeType: "application/pdf",
          sizeBytes: 128,
        };

        const turn2Started = yield* Deferred.make<string>();
        const turn2Done = yield* Deferred.make<void>();
        const eventFiber = yield* session.events.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              if (
                event.type === "provider_turn.updated" &&
                event.providerTurn.ordinal === 2 &&
                event.providerTurn.status === "running"
              ) {
                yield* Deferred.succeed(turn2Started, event.providerTurn.id);
              }
              if (
                event.type === "provider_turn.updated" &&
                event.providerTurn.ordinal === 2 &&
                event.providerTurn.status === "completed"
              ) {
                yield* Deferred.succeed(turn2Done, undefined);
              }
            }),
          ),
          Effect.forkScoped,
        );

        // Turn 1 fails on prompt RPC -> runtimeInstructionsSent remains false.
        yield* session.startTurn({
          appThread,
          threadId,
          runId: RunId.make("run-1"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt-1"),
          rootNodeId: NodeId.make("node-1"),
          providerThread: thread,
          runtimePolicy,
          modelSelection,
          message: {
            messageId: MessageId.make("msg-1"),
            text: "Read the PDF",
            attachments: [pdfAttachment],
            createdBy: "user",
            creationSource: "web",
          },
        });
        expect(promptMessages[0]).toContain(`(text extracted to: ${extractedPath})`);
        expect(promptMessages[0]).toContain("Read the PDF");
        expect(promptMessages[0]!.length).toBeGreaterThan(
          "Read the PDF".length + extractedPath.length + 40,
        );

        // Turn 2 succeeds -> still sends runtime instructions because turn 1 failed.
        yield* session.startTurn({
          appThread,
          threadId,
          runId: RunId.make("run-2"),
          runOrdinal: 2,
          providerTurnOrdinal: 2,
          attemptId: RunAttemptId.make("attempt-2"),
          rootNodeId: NodeId.make("node-2"),
          providerThread: thread,
          runtimePolicy,
          modelSelection,
          message: {
            messageId: MessageId.make("msg-2"),
            text: "Second attempt",
            attachments: [pdfAttachment],
            createdBy: "user",
            creationSource: "web",
          },
        });
        const turn2Id = yield* Deferred.await(turn2Started);
        expect(promptMessages[1]).toContain(`(text extracted to: ${extractedPath})`);
        expect(promptMessages[1]!.length).toBeGreaterThan(
          "Second attempt".length + extractedPath.length + 40,
        );

        // Steer during turn 2 also forwards resolveExtractedTextPath.
        yield* session.steerTurn({
          threadId,
          runId: RunId.make("run-2"),
          providerThread: thread,
          providerTurnId: turn2Id as never,
          message: {
            messageId: MessageId.make("msg-steer-2"),
            text: "Check page 2",
            attachments: [pdfAttachment],
            createdBy: "user",
            creationSource: "web",
          },
        });
        expect(steerMessages[0]).toContain(`(text extracted to: ${extractedPath})`);

        yield* Queue.offer(fakeEvents, { type: "agent_settled" });
        yield* Deferred.await(turn2Done);
        yield* Fiber.interrupt(eventFiber);

        // Turn 3 must NOT re-send full runtime instructions.
        yield* session.startTurn({
          appThread,
          threadId,
          runId: RunId.make("run-3"),
          runOrdinal: 3,
          providerTurnOrdinal: 3,
          attemptId: RunAttemptId.make("attempt-3"),
          rootNodeId: NodeId.make("node-3"),
          providerThread: thread,
          runtimePolicy,
          modelSelection,
          message: {
            messageId: MessageId.make("msg-3"),
            text: "Follow-up turn",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        expect(promptMessages[2]).toBe("Follow-up turn");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "propagates /plan toggle errors and only updates currentInteractionMode after RPC succeeds",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped();
        const now = yield* DateTime.now;
        const fakeEvents = yield* Queue.unbounded<StepRpcRecord, StepRpcError>();
        const promptCalls: Array<string> = [];
        let failPlanToggle = true;

        const fakeConnection: StepRpcConnection = {
          send: () => Effect.void,
          request: (record) => {
            if (record["type"] === "get_state") {
              return Effect.succeed({
                model: { provider: "step", id: "step-5" },
                thinkingLevel: "max",
                sessionFile: `${tempDir}/session-plan.jsonl`,
              });
            }
            if (record["type"] === "get_available_models") {
              return Effect.succeed({ models: [] });
            }
            if (record["type"] === "prompt") {
              const message = String(record["message"] ?? "");
              promptCalls.push(message);
              if (message === "/plan on" && failPlanToggle) {
                return Effect.fail(
                  new StepRpcError({ operation: "prompt", detail: "plan mode unavailable" }),
                );
              }
              return Effect.succeed({});
            }
            return Effect.succeed({});
          },
          events: fakeEvents,
          exited: Effect.never,
          terminate: Effect.void,
        };

        const fakeHost = {
          paths: {
            providerStatusCacheDir: tempDir,
            stateDir: tempDir,
            attachmentsDir: tempDir,
          },
          compatibility: () => Effect.undefined,
          resolveAttachmentPath: () => null,
        } as unknown as ProviderHost.ProviderHost["Service"];

        const modelSelection = {
          instanceId: ProviderInstanceId.make("step"),
          model: "step/step-5",
        };
        const defaultPolicy = {
          runtimeMode: "approval-required" as const,
          interactionMode: "default" as const,
          cwd: tempDir,
        };
        const planPolicy = {
          ...defaultPolicy,
          interactionMode: "plan" as const,
        };

        const adapter = yield* makeStepAdapterV2({
          instanceId: ProviderInstanceId.make("step"),
          settings: decodeStepSettings({ enabled: true }),
          environment: { HOME: tempDir },
          createRpcConnection: () => Effect.succeed(fakeConnection),
        }).pipe(
          Effect.provide(IdAllocator.layer),
          Effect.provideService(ProviderHost.ProviderHost, fakeHost),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.HomeDirectory, tempDir),
          Effect.provideService(HostProcess.Environment, { HOME: tempDir }),
          Effect.provideService(HostProcess.WorkingDirectory, tempDir),
        );

        const threadId = ThreadId.make("thread-plan");
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("ps-plan"),
          modelSelection,
          runtimePolicy: defaultPolicy,
        });
        const thread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: defaultPolicy,
        });
        const appThread = {
          id: threadId,
          projectId: ProjectId.make("proj-1"),
          title: "Plan Test",
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "plan",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: thread.id,
          createdAt: now,
          updatedAt: now,
        } as unknown as OrchestrationV2AppThread;

        const turn2Done = yield* Deferred.make<void>();
        const eventFiber = yield* session.events.pipe(
          Stream.runForEach((event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.ordinal === 2 &&
            event.providerTurn.status === "completed"
              ? Deferred.succeed(turn2Done, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
          Effect.forkScoped,
        );

        // First attempt to switch to plan mode fails -> error is surfaced and user prompt is not sent.
        const err = yield* Effect.flip(
          session.startTurn({
            appThread,
            threadId,
            runId: RunId.make("run-plan-1"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-plan-1"),
            rootNodeId: NodeId.make("node-plan-1"),
            providerThread: thread,
            runtimePolicy: planPolicy,
            modelSelection,
            message: {
              messageId: MessageId.make("msg-plan-1"),
              text: "Draft a plan",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          }),
        );
        expect(err._tag).toBe("ProviderAdapterTurnStartError");
        expect(promptCalls).toEqual(["/plan on"]);

        // Second attempt retries `/plan on` because currentInteractionMode was NOT mutated on failure.
        failPlanToggle = false;
        yield* session.startTurn({
          appThread,
          threadId,
          runId: RunId.make("run-plan-2"),
          runOrdinal: 2,
          providerTurnOrdinal: 2,
          attemptId: RunAttemptId.make("attempt-plan-2"),
          rootNodeId: NodeId.make("node-plan-2"),
          providerThread: thread,
          runtimePolicy: planPolicy,
          modelSelection,
          message: {
            messageId: MessageId.make("msg-plan-2"),
            text: "Draft a plan again",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        expect(promptCalls[1]).toBe("/plan on");
        expect(promptCalls[2]).toContain("Draft a plan again");

        yield* Queue.offer(fakeEvents, { type: "agent_settled" });
        yield* Deferred.await(turn2Done);
        yield* Fiber.interrupt(eventFiber);

        // Third turn in plan mode does NOT resend `/plan on` because mode is now confirmed.
        yield* session.startTurn({
          appThread,
          threadId,
          runId: RunId.make("run-plan-3"),
          runOrdinal: 3,
          providerTurnOrdinal: 3,
          attemptId: RunAttemptId.make("attempt-plan-3"),
          rootNodeId: NodeId.make("node-plan-3"),
          providerThread: thread,
          runtimePolicy: planPolicy,
          modelSelection,
          message: {
            messageId: MessageId.make("msg-plan-3"),
            text: "Refine the plan",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        expect(promptCalls[3]).toBe("Refine the plan");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("terminates spawned Step RPC child processes without stalling under TestClock", () =>
    Effect.gen(function* () {
      const connection = yield* makeStepRpcConnection({
        command: process.execPath,
        args: ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 10_000);"],
        cwd: undefined,
        env: process.env,
      });
      // Never advances TestClock; terminateStepProcess must poll wall-clock time and escalate to SIGKILL.
      yield* connection.terminate;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
