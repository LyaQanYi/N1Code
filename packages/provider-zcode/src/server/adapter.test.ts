import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
} from "@n1code/contracts";
import * as IdAllocator from "@n1code/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@n1code/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@n1code/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@n1code/provider-testing/TestProviderHost";
import { writeFakeCli } from "@n1code/provider-testing/fakeCli";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ZcodeSettings } from "../settings.ts";
import { makeZcodeAdapterV2, ZCODE_PROVIDER } from "./adapter.ts";

const INSTANCE_ID = ProviderInstanceId.make("zcode_test");
const decodeZcodeSettings = Schema.decodeEffect(ZcodeSettings);
const THREAD_ID = ThreadId.make("thread-zcode-test");
const PROJECT_ID = ProjectId.make("project-zcode-test");
const ENVIRONMENT_ID = EnvironmentId.make("env-zcode-test");

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const MOCK_ZCODE_APP_SERVER_SOURCE = `
import * as readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let sessionCounter = 0;
let turnCounter = 0;
let serverReqCounter = 0;
let eventSeq = 0;

const sessions = new Map();
const pendingServerRequests = new Map();

const AVAILABLE_MODELS = [
  {
    ref: { providerId: "account:bigmodel-individual-coding-plan", modelId: "GLM-5.4" },
    label: "GLM-5.4",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    reasoning: {
      levels: [
        { value: "low", label: "Low" },
        { value: "high", label: "High" },
        { value: "max", label: "Max" },
      ],
      defaultLevel: "max",
    },
  },
  {
    ref: { providerId: "account:bigmodel-individual-coding-plan", modelId: "GLM-5.3-Flash" },
    label: "GLM-5.3-Flash",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    reasoning: {
      levels: [
        { value: "low", label: "Low" },
        { value: "high", label: "High" },
        { value: "max", label: "Max" },
      ],
      defaultLevel: "max",
    },
  },
];

function makeSnapshot(s) {
  return {
    protocol: { name: "ZCode Protocol", version: 1 },
    session: {
      sessionId: s.sessionId,
      workspace: s.workspace,
      sessionKind: s.parentSessionId ? "fork" : "interactive",
      ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
      title: "",
      mode: s.mode,
      status: "idle",
      model: s.model,
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    },
    settings: {
      model: {
        current: s.model,
        available: AVAILABLE_MODELS,
      },
      thoughtLevel: {
        enabled: true,
        current: s.thoughtLevel,
        defaultLevel: "max",
        available: [
          { value: "low", label: "Low" },
          { value: "high", label: "High" },
          { value: "max", label: "Max" },
        ],
      },
      mode: { current: s.mode },
    },
    projection: {
      sessionId: s.sessionId,
      status: "idle",
      mode: s.mode,
      turnCount: s.turnCount,
      totalTokenCount: 0,
      contextUsed: 0,
      contextWindow: 1000000,
      pendingPermissions: [],
      activeToolCalls: [],
      backgroundJobs: [],
    },
    runtime: {
      eventSeq,
      pendingRequestIds: [],
      goalVerifications: [],
      goalVerificationTimeline: [],
      stateRevision: s.stateRevision,
    },
    messages: [],
    slashCommands: [],
  };
}

function emitSessionEvent(sessionId, type, payload, turnId) {
  eventSeq += 1;
  send({
    method: "session/event",
    params: {
      eventId: "evt-" + eventSeq,
      sessionId,
      ...(turnId ? { turnId } : {}),
      seq: eventSeq,
      timestamp: 1700000000000 + eventSeq,
      deliveryKind: "desktop-continuous",
      type,
      payload,
    },
  });
}

function sendServerRequest(method, params, onResult) {
  serverReqCounter += 1;
  const id = "server-" + serverReqCounter;
  pendingServerRequests.set(id, onResult);
  send({ id, method, params });
}

rl.on("close", () => {
  process.exit(0);
});

rl.on("line", (raw) => {
  const line = raw.trim();
  if (!line) return;
  const msg = JSON.parse(line);

  // Enforce ZCode's strict no-"jsonrpc" wire protocol!
  if ("jsonrpc" in msg) {
    if ("id" in msg) {
      send({
        id: msg.id,
        error: { code: -32600, message: "Invalid ZCode Protocol message: jsonrpc field forbidden" },
      });
    }
    return;
  }

  // Response from client to server-to-client request
  if ("id" in msg && !("method" in msg)) {
    const key = String(msg.id);
    const handler = pendingServerRequests.get(key);
    if (handler) {
      pendingServerRequests.delete(key);
      handler(msg.result, msg.error);
    }
    return;
  }

  const { id, method, params = {} } = msg;

  if (method === "runtime/capabilities") {
    send({
      id,
      result: {
        sessionLifecycleWorkspace: true,
        sessionWorkspaceRouting: true,
        independentPlanState: true,
        historyFirst: true,
        worktreeCwd: true,
      },
    });
    return;
  }

  if (method === "provider/updateAccountConfig") {
    send({ id, result: { receivedRevision: params.revision, providerCount: 1, status: "received" } });
    return;
  }

  if (method === "session/create") {
    sessionCounter += 1;
    const sessionId = "zcode-sess-" + sessionCounter;
    const s = {
      sessionId,
      workspace: params.workspace || { workspacePath: process.cwd(), workspaceKey: process.cwd() },
      mode: params.mode || "guarded",
      planEnabled: params.mode === "plan",
      model: {
        providerId: "account:bigmodel-individual-coding-plan",
        modelId: "GLM-5.4",
        options: { reasoningLevel: "max" },
      },
      thoughtLevel: "max",
      turnCount: 0,
      stateRevision: 1,
      controls: [],
      subscribed: false,
      activeTurnId: null,
    };
    sessions.set(sessionId, s);
    send({ id, result: makeSnapshot(s) });
    return;
  }

  if (method === "session/resume") {
    const s = sessions.get(params.sessionId);
    if (!s) {
      send({ id, error: { code: -32001, message: "Session unavailable" } });
      return;
    }
    send({ id, result: makeSnapshot(s) });
    return;
  }

  if (method === "session/subscribe") {
    const s = sessions.get(params.sessionId);
    if (s) s.subscribed = true;
    send({
      id,
      result: {
        sessionId: params.sessionId,
        eventSeq,
        events: [],
      },
    });
    return;
  }

  if (method === "session/setModel") {
    const s = sessions.get(params.sessionId);
    const model = params.model;
    // Enforce ZCode's real requirement: reasoningLevel is REQUIRED for GLM-5.x models!
    if (!model || !model.options || !model.options.reasoningLevel) {
      send({
        id,
        error: { code: -32603, message: "invalid_model_request: Reasoning level is required" },
      });
      return;
    }
    if (s) {
      s.model = model;
      s.thoughtLevel = model.options.reasoningLevel;
      s.stateRevision += 1;
      s.controls.push({ method: "session/setModel", model });
    }
    send({ id, result: makeSnapshot(s) });
    return;
  }

  if (method === "session/setThoughtLevel") {
    const s = sessions.get(params.sessionId);
    if (s) {
      s.thoughtLevel = params.thoughtLevel;
      s.model = {
        ...s.model,
        options: { reasoningLevel: params.thoughtLevel },
      };
      s.stateRevision += 1;
      s.controls.push({ method: "session/setThoughtLevel", thoughtLevel: params.thoughtLevel });
    }
    send({ id, result: makeSnapshot(s) });
    return;
  }

  if (method === "session/setMode") {
    const s = sessions.get(params.sessionId);
    if (s) {
      if (params.mode === "plan") {
        s.planEnabled = true;
      } else {
        s.mode = params.mode;
        s.planEnabled = false;
      }
      s.stateRevision += 1;
      s.controls.push({ method: "session/setMode", mode: params.mode });
    }
    send({ id, result: makeSnapshot(s) });
    return;
  }

  if (method === "session/compact") {
    const s = sessions.get(params.sessionId);
    if (s) {
      s.controls.push({ method: "session/compact", instructions: params.instructions || null });
    }
    send({
      id,
      result: {
        response: "Compacted conversation history",
        snapshot: makeSnapshot(s),
      },
    });
    return;
  }

  if (method === "session/fork") {
    const source = sessions.get(params.sessionId);
    sessionCounter += 1;
    const forkedId = "zcode-sess-fork-" + sessionCounter;
    const forked = {
      sessionId: forkedId,
      parentSessionId: params.sessionId,
      workspace: source.workspace,
      mode: source.mode,
      planEnabled: source.planEnabled,
      model: source.model,
      thoughtLevel: source.thoughtLevel,
      turnCount: source.turnCount,
      stateRevision: 1,
      controls: [{ method: "session/fork", sourceSessionId: params.sessionId }],
      subscribed: false,
      activeTurnId: null,
    };
    sessions.set(forkedId, forked);
    send({
      id,
      result: {
        forkedSessionId: forkedId,
        response: "Forked session",
        snapshot: makeSnapshot(forked),
      },
    });
    return;
  }

  if (method === "session/close") {
    send({ id, result: { closed: true } });
    return;
  }

  if (method === "session/stop") {
    const s = sessions.get(params.sessionId);
    const turnId = s ? s.activeTurnId : undefined;
    if (s) s.activeTurnId = null;
    send({ id, result: {} });
    emitSessionEvent(
      params.sessionId,
      "turn.completed",
      {
        response: "",
        tokenCount: 10,
        toolCallCount: 0,
        duration: 50,
        resultType: "cancelled",
      },
      turnId,
    );
    return;
  }

  if (method === "session/send") {
    const s = sessions.get(params.sessionId);
    if (!s) {
      send({ id, error: { code: -32001, message: "Session not found" } });
      return;
    }
    turnCounter += 1;
    const turnId = "turn-" + turnCounter;
    s.turnCount += 1;
    s.stateRevision += 1;
    s.activeTurnId = turnId;

    send({
      id,
      result: {
        accepted: true,
        sessionId: params.sessionId,
        stateRevision: s.stateRevision,
      },
    });

    const text = String(params.content || "");
    emitSessionEvent(params.sessionId, "turn.started", { inputId: "in-" + turnCounter }, turnId);

    if (text.includes("SCENARIO_STREAM")) {
      emitSessionEvent(params.sessionId, "model.streaming", { kind: "reasoning_start", partId: "r-1" }, turnId);
      emitSessionEvent(params.sessionId, "model.streaming", { kind: "reasoning_delta", partId: "r-1", delta: "Think 1. " }, turnId);
      emitSessionEvent(params.sessionId, "model.streaming", { kind: "reasoning_delta", partId: "r-1", delta: "Think 2." }, turnId);
      // Duplicate part.delta for same partId should be deduplicated cleanly!
      emitSessionEvent(params.sessionId, "part.delta", { messageId: "m-1", partId: "r-1", field: "reasoning", delta: "DUPLICATE" }, turnId);
      emitSessionEvent(params.sessionId, "model.streaming", { kind: "reasoning_end", partId: "r-1" }, turnId);

      emitSessionEvent(params.sessionId, "model.streaming", { kind: "text_start", partId: "t-1" }, turnId);
      emitSessionEvent(params.sessionId, "model.streaming", { kind: "text_delta", partId: "t-1", delta: "Hello " }, turnId);
      emitSessionEvent(params.sessionId, "model.streaming", { kind: "text_delta", partId: "t-1", delta: "ZCode!" }, turnId);
      emitSessionEvent(params.sessionId, "model.streaming", { kind: "text_end", partId: "t-1" }, turnId);

      send({
        method: "v4/telemetry/event",
        params: {
          kind: "usage.delta",
          sessionId: params.sessionId,
          inputTokens: 120,
          outputTokens: 30,
          totalTokens: 150,
          reasoningTokens: 12,
          cacheReadTokens: 40,
          cacheWriteTokens: 0,
        },
      });

      s.activeTurnId = null;
      emitSessionEvent(
        params.sessionId,
        "turn.completed",
        {
          response: "Hello ZCode!",
          tokenCount: 190,
          usage: {
            inputTokens: 120,
            outputTokens: 30,
            totalTokens: 190,
            reasoningTokens: 12,
            cacheReadTokens: 40,
          },
          toolCallCount: 0,
          duration: 120,
          resultType: "success",
        },
        turnId,
      );
      return;
    }

    if (text.includes("SCENARIO_TOOLS")) {
      emitSessionEvent(params.sessionId, "tool.updated", {
        kind: "started",
        toolCallId: "tc-bash",
        toolName: "Bash",
        input: { command: "echo hi" },
      }, turnId);
      emitSessionEvent(params.sessionId, "tool.updated", {
        kind: "progress",
        toolCallId: "tc-bash",
        toolName: "Bash",
        outputPreview: "line1\\n",
      }, turnId);
      emitSessionEvent(params.sessionId, "tool.updated", {
        kind: "progress",
        toolCallId: "tc-bash",
        toolName: "Bash",
        outputPreview: "line1\\nline2\\n",
      }, turnId);
      emitSessionEvent(params.sessionId, "tool.updated", {
        kind: "result",
        toolCallId: "tc-bash",
        toolName: "Bash",
        result: { stdout: "line1\\nline2\\n", exitCode: 0 },
        duration: 25,
      }, turnId);

      emitSessionEvent(params.sessionId, "tool.updated", {
        kind: "started",
        toolCallId: "tc-edit",
        toolName: "Edit",
        input: { file_path: "/repo/app.ts", old_string: "old", new_string: "new" },
      }, turnId);
      emitSessionEvent(params.sessionId, "tool.updated", {
        kind: "result",
        toolCallId: "tc-edit",
        toolName: "Edit",
        result: { fileDiff: "@@ -1,1 +1,1 @@\\n-old\\n+new" },
        duration: 10,
      }, turnId);

      emitSessionEvent(params.sessionId, "tool.updated", {
        kind: "started",
        toolCallId: "tc-read",
        toolName: "Read",
        input: { file_path: "/repo/index.ts" },
      }, turnId);
      emitSessionEvent(params.sessionId, "tool.updated", {
        kind: "result",
        toolCallId: "tc-read",
        toolName: "Read",
        result: "export const a = 1;",
        duration: 5,
      }, turnId);

      emitSessionEvent(params.sessionId, "tool.updated", {
        kind: "started",
        toolCallId: "tc-mcp",
        toolName: "mcp__github__list_issues",
        input: { repo: "n1" },
      }, turnId);
      emitSessionEvent(params.sessionId, "tool.updated", {
        kind: "result",
        toolCallId: "tc-mcp",
        toolName: "mcp__github__list_issues",
        result: "[]",
        duration: 15,
      }, turnId);

      emitSessionEvent(params.sessionId, "tool.updated", {
        kind: "started",
        toolCallId: "tc-todo",
        toolName: "TodoWrite",
        input: {
          todos: [
            { content: "Read protocol", status: "completed" },
            { content: "Run tests", status: "in_progress" },
          ],
        },
      }, turnId);

      s.activeTurnId = null;
      emitSessionEvent(params.sessionId, "turn.completed", {
        response: "",
        tokenCount: 100,
        toolCallCount: 5,
        duration: 80,
        resultType: "success",
      }, turnId);
      return;
    }

    if (text.includes("SCENARIO_PERMISSION_ALLOW")) {
      sendServerRequest(
        "interaction/requestPermission",
        {
          requestId: "perm-1",
          sessionId: params.sessionId,
          turnId,
          toolCallId: "tc-perm-edit",
          toolName: "Edit",
          reason: "Modify file /repo/a.ts",
          riskLevel: "medium",
          input: { file_path: "/repo/a.ts", diff: "@@ -1 +1 @@\\n-a\\n+b" },
          options: [
            {
              optionId: "allowOnce",
              kind: "allow_once",
              name: "Allow once",
              response: { decision: "allow" },
            },
            {
              optionId: "allowAlways",
              kind: "allow_always",
              name: "Always allow",
              response: {
                decision: "allow",
                permissionUpdates: [
                  { type: "addRules", behavior: "allow", rules: [{ toolName: "Edit" }] },
                ],
              },
            },
            {
              optionId: "deny",
              kind: "deny",
              name: "Deny",
              response: { decision: "deny" },
            },
          ],
        },
        (result) => {
          s.activeTurnId = null;
          const ruleCount = Array.isArray(result && result.permissionUpdates)
            ? result.permissionUpdates.length
            : 0;
          emitSessionEvent(params.sessionId, "turn.completed", {
            response: "Perm:" + (result && result.decision) + ":rules=" + ruleCount,
            tokenCount: 20,
            toolCallCount: 1,
            duration: 15,
            resultType: "success",
          }, turnId);
        },
      );
      return;
    }

    if (text.includes("SCENARIO_PERMISSION_DENY")) {
      sendServerRequest(
        "interaction/requestPermission",
        {
          requestId: "perm-2",
          sessionId: params.sessionId,
          turnId,
          toolCallId: "tc-perm-bash",
          toolName: "Bash",
          reason: "Run destructive command",
          riskLevel: "high",
          input: { command: "rm -rf /tmp/danger" },
          options: [
            { optionId: "allowOnce", kind: "allow_once", name: "Allow once", response: { decision: "allow" } },
            { optionId: "deny", kind: "deny", name: "Deny", response: { decision: "deny" } },
          ],
        },
        (result) => {
          s.activeTurnId = null;
          emitSessionEvent(params.sessionId, "turn.completed", {
            response: "Perm:" + (result && result.decision) + ":" + (result && result.reason),
            tokenCount: 20,
            toolCallCount: 1,
            duration: 15,
            resultType: "success",
          }, turnId);
        },
      );
      return;
    }

    if (text.includes("SCENARIO_USER_INPUT_AND_PLAN")) {
      sendServerRequest(
        "interaction/requestUserInput",
        {
          requestId: "ui-ask-1",
          sessionId: params.sessionId,
          turnId,
          toolCallId: "tc-ask-1",
          toolName: "AskUserQuestion",
          questions: [
            {
              header: "Runtime",
              question: "Which runtime?",
              options: [
                { value: "node", label: "Node.js", description: "Node runtime" },
                { value: "bun", label: "Bun", description: "Bun runtime" },
              ],
              multiSelect: false,
            },
          ],
        },
        (askResult) => {
          const chosen =
            askResult && askResult.content && askResult.content.answers
              ? askResult.content.answers["Which runtime?"]
              : "none";
          sendServerRequest(
            "interaction/requestUserInput",
            {
              requestId: "ui-plan-1",
              sessionId: params.sessionId,
              turnId,
              toolCallId: "tc-plan-1",
              toolName: "ExitPlanMode",
              schema: { interaction: "plan_approval", toolName: "ExitPlanMode" },
              input: { plan: "# Plan\\n1. Use " + chosen },
            },
            (planResult) => {
              s.activeTurnId = null;
              emitSessionEvent(params.sessionId, "turn.completed", {
                response: "Runtime=" + chosen + ";Plan=" + (planResult && planResult.action),
                tokenCount: 30,
                toolCallCount: 2,
                duration: 25,
                resultType: "success",
              }, turnId);
            },
          );
        },
      );
      return;
    }

    if (text.includes("SCENARIO_HOLD_FOR_INTERRUPT")) {
      emitSessionEvent(params.sessionId, "model.streaming", { kind: "text_start", partId: "t-hold" }, turnId);
      emitSessionEvent(params.sessionId, "model.streaming", { kind: "text_delta", partId: "t-hold", delta: "Working..." }, turnId);
      return;
    }

    if (text.includes("SCENARIO_ECHO_STATE")) {
      s.activeTurnId = null;
      emitSessionEvent(
        params.sessionId,
        "turn.completed",
        {
          response: JSON.stringify({
            sessionId: s.sessionId,
            subscribed: s.subscribed,
            mode: s.mode,
            planEnabled: s.planEnabled,
            model: s.model,
            thoughtLevel: s.thoughtLevel,
            controls: s.controls,
          }),
          tokenCount: 15,
          toolCallCount: 0,
          duration: 10,
          resultType: "success",
        },
        turnId,
      );
      return;
    }

    s.activeTurnId = null;
    emitSessionEvent(params.sessionId, "turn.completed", {
      response: "OK: " + text,
      tokenCount: 10,
      toolCallCount: 0,
      duration: 10,
      resultType: "success",
    }, turnId);
  }
});
`;

function makeAppThread(now: DateTime.Utc): OrchestrationV2AppThread {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "ZCode test thread",
    titleRegeneration: null,
    titleRenamed: false,
    linkedPullRequest: null,
    pullRequests: [],
    providerInstanceId: INSTANCE_ID,
    modelSelection: {
      instanceId: INSTANCE_ID,
      model: "GLM-5.4",
      options: [],
    },
    runtimeMode: "approval-required",
    interactionMode: "default",
    activeProviderThreadId: null,
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: THREAD_ID,
    },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    autoSettleDisabledAt: null,
    guestShare: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function makeTurnInput(args: {
  readonly appThread: OrchestrationV2AppThread;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly ordinal: number;
  readonly text: string;
  readonly model?: string;
  readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string }>;
  readonly runtimeMode?: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  readonly interactionMode?: "default" | "plan";
}): ProviderAdapter.ProviderAdapterV2TurnInput {
  return {
    appThread: args.appThread,
    threadId: THREAD_ID,
    runId: RunId.make(`run-${args.ordinal}`),
    runOrdinal: args.ordinal,
    providerTurnOrdinal: args.ordinal,
    attemptId: RunAttemptId.make(`attempt-${args.ordinal}`),
    rootNodeId: NodeId.make(`root-${args.ordinal}`),
    providerThread: args.providerThread,
    message: {
      messageId: MessageId.make(`msg-user-${args.ordinal}`),
      text: args.text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection: {
      instanceId: INSTANCE_ID,
      model: args.model ?? "GLM-5.4",
      options: args.options ?? [],
    },
    runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: args.runtimeMode ?? "approval-required",
      interactionMode: args.interactionMode ?? "default",
      cwd: null,
    }),
  };
}

const makeHarness = Effect.fnUntraced(function* (opts?: {
  readonly runtimeMode?: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  readonly interactionMode?: "default" | "plan";
  readonly setupMcp?: boolean;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "zcode-adapter-test-" });
  const binaryPath = writeFakeCli({
    directory: tempDir,
    name: "zcode",
    source: MOCK_ZCODE_APP_SERVER_SOURCE,
  });

  if (opts?.setupMcp) {
    const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
    yield* mcpSessions.set({
      environmentId: ENVIRONMENT_ID,
      threadId: THREAD_ID,
      providerSessionId: "session-zcode-mcp",
      providerInstanceId: INSTANCE_ID,
      endpoint: "http://127.0.0.1:43210/mcp",
      authorizationHeader: "Bearer test-secret",
      browserToolsAvailable: false,
    });
  }

  const settings = yield* decodeZcodeSettings({
    enabled: true,
    binaryPath,
  });
  const adapter = yield* makeZcodeAdapterV2({
    instanceId: INSTANCE_ID,
    settings,
    environment: {
      ...process.env,
      ZCODE_DATA_BASE_DIR: tempDir,
      BIGMODEL_API_KEY: "test-api-key",
    },
    requestTimeoutMs: 10_000,
  });
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: opts?.runtimeMode ?? "approval-required",
    interactionMode: opts?.interactionMode ?? "default",
    cwd: tempDir,
  });
  const runtime = yield* adapter.openSession({
    threadId: THREAD_ID,
    providerSessionId: ProviderSessionId.make("session-zcode-1"),
    modelSelection: { instanceId: INSTANCE_ID, model: "GLM-5.4", options: [] },
    runtimePolicy,
  });

  const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
  yield* runtime.events.pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        collected.push(event);
        yield* Queue.offer(eventQueue, event);
      }),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );

  const waitForEvent = <E extends ProviderAdapter.ProviderAdapterV2Event>(
    predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => event is E,
  ): Effect.Effect<E> =>
    Effect.gen(function* () {
      while (true) {
        const next = yield* Queue.take(eventQueue);
        if (predicate(next)) return next;
      }
    });

  const providerThread = yield* runtime.ensureThread({
    threadId: THREAD_ID,
    modelSelection: { instanceId: INSTANCE_ID, model: "GLM-5.4", options: [] },
    runtimePolicy,
  });
  const now = yield* DateTime.now;
  const appThread = makeAppThread(now);

  return {
    adapter,
    runtime,
    providerThread,
    appThread,
    collected,
    waitForEvent,
    tempDir,
  };
});

describe("ZcodeAdapterV2", () => {
  it.live(
    "streams reasoning & assistant text deltas without duplication, tracks usage, and reads snapshot",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.runtime.startTurn(
          makeTurnInput({
            appThread: h.appThread,
            providerThread: h.providerThread,
            ordinal: 1,
            text: "SCENARIO_STREAM",
          }),
        );

        const terminal = yield* h.waitForEvent(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        );
        assert.strictEqual(terminal.status, "completed");

        const reasoningItems = h.collected.filter(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "turn_item.updated" }
          > => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        assert.isTrue(reasoningItems.length >= 2);
        const finalReasoning = reasoningItems.at(-1)?.turnItem;
        assert.strictEqual(finalReasoning?.type, "reasoning");
        if (finalReasoning?.type === "reasoning") {
          assert.strictEqual(finalReasoning.text, "Think 1. Think 2.");
          assert.strictEqual(finalReasoning.streaming, false);
        }

        const assistantItems = h.collected.filter(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "turn_item.updated" }
          > => event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        );
        assert.isTrue(assistantItems.length >= 2);
        const finalAssistant = assistantItems.at(-1)?.turnItem;
        assert.strictEqual(finalAssistant?.type, "assistant_message");
        if (finalAssistant?.type === "assistant_message") {
          assert.strictEqual(finalAssistant.text, "Hello ZCode!");
          assert.strictEqual(finalAssistant.streaming, false);
        }

        const turnUsageEvent = h.collected.findLast(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          > =>
            event.type === "provider_turn.updated" && event.providerTurn.tokenUsage !== undefined,
        );
        assert.isDefined(turnUsageEvent);
        assert.strictEqual(turnUsageEvent?.providerTurn.tokenUsage?.inputTokens, 160);
        assert.strictEqual(turnUsageEvent?.providerTurn.tokenUsage?.outputTokens, 30);
        assert.strictEqual(turnUsageEvent?.providerTurn.tokenUsage?.reasoningOutputTokens, 12);
        assert.strictEqual(turnUsageEvent?.providerTurn.tokenUsage?.maxTokens, 1_000_000);

        const snapshot = yield* h.runtime.readThreadSnapshot({ providerThread: h.providerThread });
        assert.isTrue(
          snapshot.messages.some((m) => m.role === "user" && m.text === "SCENARIO_STREAM"),
        );
        assert.isTrue(
          snapshot.messages.some((m) => m.role === "assistant" && m.text === "Hello ZCode!"),
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("projects Bash streaming progress, Edit diff, Read, MCP tool cards, and TodoWrite", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.runtime.startTurn(
        makeTurnInput({
          appThread: h.appThread,
          providerThread: h.providerThread,
          ordinal: 1,
          text: "SCENARIO_TOOLS",
        }),
      );

      const terminal = yield* h.waitForEvent(
        (
          event,
        ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
          event.type === "turn.terminal",
      );
      assert.strictEqual(terminal.status, "completed");

      const deltas = h.collected
        .filter(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "command_output.delta" }
          > => event.type === "command_output.delta",
        )
        .map((e) => e.chunk);
      assert.deepStrictEqual(deltas, ["line1\n", "line2\n"]);

      const latestByNativeId = new Map<
        string,
        Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn_item.updated" }>["turnItem"]
      >();
      for (const event of h.collected) {
        if (event.type === "turn_item.updated" && event.turnItem.nativeItemRef?.nativeId) {
          latestByNativeId.set(event.turnItem.nativeItemRef.nativeId, event.turnItem);
        }
      }

      const bash = latestByNativeId.get("tool:tc-bash");
      assert.strictEqual(bash?.type, "command_execution");
      if (bash?.type === "command_execution") {
        assert.strictEqual(bash.input, "echo hi");
        assert.strictEqual(bash.output, "line1\nline2\n");
        assert.strictEqual(bash.exitCode, 0);
        assert.strictEqual(bash.status, "completed");
      }

      const edit = latestByNativeId.get("tool:tc-edit");
      assert.strictEqual(edit?.type, "file_change");
      if (edit?.type === "file_change") {
        assert.strictEqual(edit.fileName, "/repo/app.ts");
        assert.strictEqual(edit.oldStr, "old");
        assert.strictEqual(edit.newStr, "new");
        assert.strictEqual(edit.diffStr, "@@ -1,1 +1,1 @@\n-old\n+new");
        assert.strictEqual(edit.additions, 1);
        assert.strictEqual(edit.deletions, 1);
      }

      const read = latestByNativeId.get("tool:tc-read");
      assert.strictEqual(read?.type, "dynamic_tool");
      assert.strictEqual(read?.title, "Read /repo/index.ts");

      const mcp = latestByNativeId.get("tool:tc-mcp");
      assert.strictEqual(mcp?.type, "dynamic_tool");
      if (mcp?.type === "dynamic_tool") {
        assert.strictEqual(mcp.toolSource?.key, "mcp:github");
      }

      const todoPlan = h.collected.find(
        (
          event,
        ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "plan.updated" }> =>
          event.type === "plan.updated" && event.plan.kind === "todo_list",
      );
      assert.isDefined(todoPlan);
      if (todoPlan?.plan.kind === "todo_list") {
        assert.strictEqual(todoPlan.plan.steps.length, 2);
        assert.strictEqual(todoPlan.plan.steps[0]?.status, "completed");
        assert.strictEqual(todoPlan.plan.steps[1]?.status, "running");
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "handles interaction/requestPermission allowAlways (preserving permissionUpdates) and deny with feedback",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();

        // 1. Allow Edit always
        yield* h.runtime.startTurn(
          makeTurnInput({
            appThread: h.appThread,
            providerThread: h.providerThread,
            ordinal: 1,
            text: "SCENARIO_PERMISSION_ALLOW",
          }),
        );
        const allowReq = yield* h.waitForEvent(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "runtime_request.updated" }
          > =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
        );
        assert.strictEqual(allowReq.runtimeRequest.kind, "file-change");

        yield* h.runtime.respondToRuntimeRequest({
          requestId: allowReq.runtimeRequest.id,
          decision: "acceptAlways",
        });

        const term1 = yield* h.waitForEvent(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        );
        assert.strictEqual(term1.status, "completed");
        const msg1 = h.collected.findLast(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "message.updated" }
          > => event.type === "message.updated",
        );
        assert.strictEqual(msg1?.message.text, "Perm:allow:rules=1");

        // 2. Deny Bash with feedback
        yield* h.runtime.startTurn(
          makeTurnInput({
            appThread: h.appThread,
            providerThread: h.providerThread,
            ordinal: 2,
            text: "SCENARIO_PERMISSION_DENY",
          }),
        );
        const denyReq = yield* h.waitForEvent(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "runtime_request.updated" }
          > =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
        );
        assert.strictEqual(denyReq.runtimeRequest.kind, "command");

        yield* h.runtime.respondToRuntimeRequest({
          requestId: denyReq.runtimeRequest.id,
          decision: "decline",
          feedback: "Too risky",
        });

        const term2 = yield* h.waitForEvent(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        );
        assert.strictEqual(term2.status, "completed");
        const msg2 = h.collected.findLast(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "message.updated" }
          > => event.type === "message.updated",
        );
        assert.strictEqual(msg2?.message.text, "Perm:deny:Too risky");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("handles interaction/requestUserInput for AskUserQuestion and plan_approval", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.runtime.startTurn(
        makeTurnInput({
          appThread: h.appThread,
          providerThread: h.providerThread,
          ordinal: 1,
          text: "SCENARIO_USER_INPUT_AND_PLAN",
        }),
      );

      const askReq = yield* h.waitForEvent(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "runtime_request.updated" }
        > => event.type === "runtime_request.updated" && event.runtimeRequest.kind === "user_input",
      );
      assert.strictEqual(askReq.runtimeRequest.status, "pending");

      yield* h.runtime.respondToRuntimeRequest({
        requestId: askReq.runtimeRequest.id,
        answers: { "Which runtime?": "Node.js" },
      });

      const planReq = yield* h.waitForEvent(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "runtime_request.updated" }
        > =>
          event.type === "runtime_request.updated" &&
          event.runtimeRequest.kind === "permission" &&
          event.runtimeRequest.status === "pending",
      );

      const planEvent = h.collected.findLast(
        (
          event,
        ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "plan.updated" }> =>
          event.type === "plan.updated" && event.plan.kind === "proposed_plan",
      );
      assert.isDefined(planEvent);
      if (planEvent?.plan.kind === "proposed_plan") {
        assert.strictEqual(planEvent.plan.markdown, "# Plan\n1. Use Node.js");
      }

      yield* h.runtime.respondToRuntimeRequest({
        requestId: planReq.runtimeRequest.id,
        decision: "accept",
      });

      const terminal = yield* h.waitForEvent(
        (
          event,
        ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
          event.type === "turn.terminal",
      );
      assert.strictEqual(terminal.status, "completed");
      const finalMsg = h.collected.findLast(
        (
          event,
        ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "message.updated" }> =>
          event.type === "message.updated",
      );
      assert.strictEqual(finalMsg?.message.text, "Runtime=Node.js;Plan=accept");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "syncs live setModel (with required reasoningLevel), setThoughtLevel, setMode (plan/edit/yolo), compact, and fork",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();

        // Turn 1: switches model to GLM-5.3-Flash + reasoningEffort high + auto-accept-edits + plan mode
        yield* h.runtime.startTurn(
          makeTurnInput({
            appThread: h.appThread,
            providerThread: h.providerThread,
            ordinal: 1,
            text: "SCENARIO_ECHO_STATE",
            model: "GLM-5.3-Flash",
            options: [{ id: "reasoningEffort", value: "high" }],
            runtimeMode: "auto-accept-edits",
            interactionMode: "plan",
          }),
        );
        const term1 = yield* h.waitForEvent(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        );
        assert.strictEqual(term1.status, "completed");

        const msg1 = h.collected.findLast(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "message.updated" }
          > => event.type === "message.updated",
        );
        const state1 = JSON.parse(msg1!.message.text) as {
          readonly subscribed: boolean;
          readonly mode: string;
          readonly planEnabled: boolean;
          readonly model: {
            readonly modelId: string;
            readonly options?: { readonly reasoningLevel?: string };
          };
          readonly thoughtLevel: string;
          readonly controls: ReadonlyArray<Record<string, unknown>>;
        };
        assert.isTrue(state1.subscribed);
        assert.strictEqual(state1.model.modelId, "GLM-5.3-Flash");
        assert.strictEqual(state1.model.options?.reasoningLevel, "high");
        assert.strictEqual(state1.mode, "edit");
        assert.isTrue(state1.planEnabled);

        // Turn 2: same model, changes only thought level to "low" and exits plan mode back to "edit"
        yield* h.runtime.startTurn(
          makeTurnInput({
            appThread: h.appThread,
            providerThread: h.providerThread,
            ordinal: 2,
            text: "SCENARIO_ECHO_STATE",
            model: "GLM-5.3-Flash",
            options: [{ id: "reasoningEffort", value: "low" }],
            runtimeMode: "auto-accept-edits",
            interactionMode: "default",
          }),
        );
        const term2 = yield* h.waitForEvent(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        );
        assert.strictEqual(term2.status, "completed");
        const msg2 = h.collected.findLast(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "message.updated" }
          > => event.type === "message.updated",
        );
        const state2 = JSON.parse(msg2!.message.text) as {
          readonly mode: string;
          readonly planEnabled: boolean;
          readonly thoughtLevel: string;
          readonly controls: ReadonlyArray<Record<string, unknown>>;
        };
        assert.strictEqual(state2.thoughtLevel, "low");
        assert.strictEqual(state2.mode, "edit");
        assert.isFalse(state2.planEnabled);
        assert.isTrue(
          state2.controls.some(
            (c) => c["method"] === "session/setThoughtLevel" && c["thoughtLevel"] === "low",
          ),
        );

        // Compact thread
        yield* h.runtime.compactThread!(
          makeTurnInput({
            appThread: h.appThread,
            providerThread: h.providerThread,
            ordinal: 3,
            text: "/compact keep recent context",
            model: "GLM-5.3-Flash",
            options: [{ id: "reasoningEffort", value: "low" }],
            runtimeMode: "auto-accept-edits",
          }),
        );
        const compactTerm = yield* h.waitForEvent(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        );
        assert.strictEqual(compactTerm.status, "completed");
        const compactionItem = h.collected.find(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "turn_item.updated" }
          > =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "compaction" &&
            event.turnItem.status === "completed",
        );
        assert.isDefined(compactionItem);

        // Fork thread & verify resume/unload
        const forked = yield* h.runtime.forkThread({
          sourceProviderThread: h.providerThread,
          targetThreadId: ThreadId.make("thread-zcode-fork"),
        });
        assert.notStrictEqual(
          forked.nativeThreadRef?.nativeId,
          h.providerThread.nativeThreadRef?.nativeId,
        );
        assert.strictEqual(forked.forkedFrom?.providerThreadId, h.providerThread.id);

        yield* h.runtime.unloadThread!({ providerThread: forked, awaitClosed: true });
        const resumed = yield* h.runtime.resumeThread({
          providerThread: h.providerThread,
        });
        assert.strictEqual(
          resumed.nativeThreadRef?.nativeId,
          h.providerThread.nativeThreadRef?.nativeId,
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("supports interruptTurn via session/stop and reports steerTurn unsupported", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();

      yield* h.runtime.startTurn(
        makeTurnInput({
          appThread: h.appThread,
          providerThread: h.providerThread,
          ordinal: 1,
          text: "SCENARIO_HOLD_FOR_INTERRUPT",
        }),
      );
      const startedTurn = yield* h.waitForEvent(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "provider_turn.updated" }
        > => event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      yield* h.waitForEvent(
        (
          event,
        ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "message.updated" }> =>
          event.type === "message.updated" && event.message.text === "Working...",
      );

      // steerTurn is explicitly unsupported on ZCode v1 session/* protocol
      const steerResult = yield* h.runtime
        .steerTurn({
          threadId: THREAD_ID,
          runId: RunId.make("run-1"),
          providerThread: h.providerThread,
          providerTurnId: startedTurn.providerTurn.id,
          message: {
            messageId: MessageId.make("msg-steer-1"),
            text: "Steer me",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(steerResult));
      if (Result.isFailure(steerResult)) {
        assert.strictEqual(steerResult.failure._tag, "ProviderAdapterSteerRunUnsupportedError");
      }

      // Interrupt active turn via session/stop
      yield* h.runtime.interruptTurn({
        providerThread: h.providerThread,
        providerTurnId: startedTurn.providerTurn.id,
      });
      const interruptedTerminal = yield* h.waitForEvent(
        (
          event,
        ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
          event.type === "turn.terminal",
      );
      assert.strictEqual(interruptedTerminal.status, "interrupted");
      assert.strictEqual(h.adapter.driver, ZCODE_PROVIDER);
      const caps = yield* h.adapter.getCapabilities();
      assert.strictEqual(caps.tools.supportsMcpTools, false);
      assert.deepStrictEqual(caps.orchestration, {
        canRunAsWorker: true,
        canLeadOrchestration: false,
        degradedReason: "provider_unsupported",
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
