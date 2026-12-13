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
import type { StepRpcConnection, StepRpcError, StepRpcRecord } from "./rpc.ts";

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
});
