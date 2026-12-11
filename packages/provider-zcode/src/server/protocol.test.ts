// @effect-diagnostics-next-line nodeBuiltinImport:off -- Pure synchronous SHA-256 verification in test.
import * as NodeCrypto from "node:crypto";
import { assert, describe, it } from "@effect/vitest";

import { resolveZcodeLaunchArgs } from "../settings.ts";
import {
  buildZcodeAccountConfigParams,
  buildZcodeAccountProviderId,
  buildZcodeErrorResponseFrame,
  buildZcodeNotificationFrame,
  buildZcodeRequestFrame,
  buildZcodeSuccessResponseFrame,
  classifyZcodeWireMessage,
  computeZcodeBuiltinRevision,
  makeNdjsonFramer,
  parseZcodeAvailableModel,
  parseZcodeAvailableModels,
  parseZcodeCommandsListJson,
  parseZcodePermissionRequest,
  parseZcodePromptJsonOutput,
  parseZcodeSessionEvent,
  parseZcodeSessionSnapshot,
  parseZcodeSkillsListJson,
  parseZcodeUsageDelta,
  parseZcodeUserInputRequest,
  resolveZcodeReasoningLevel,
  runtimeModeToZcodePermissionMode,
  runtimeModeToZcodeSessionMode,
  zcodeSessionModeToRuntimeMode,
} from "./protocol.ts";

describe("ZCode protocol codec & helpers", () => {
  it("builds strict ZCode Protocol v1 frames without jsonrpc field and classifies inbound frames", () => {
    const req = buildZcodeRequestFrame(1, "runtime/capabilities", { hostCapabilities: {} });
    assert.isFalse("jsonrpc" in req);
    assert.deepEqual(req, {
      id: 1,
      method: "runtime/capabilities",
      params: { hostCapabilities: {} },
    });

    const notif = buildZcodeNotificationFrame("client/ready");
    assert.isFalse("jsonrpc" in notif);
    assert.deepEqual(notif, { method: "client/ready" });

    const okResp = buildZcodeSuccessResponseFrame("server-1", { language: null });
    assert.isFalse("jsonrpc" in okResp);
    assert.deepEqual(okResp, { id: "server-1", result: { language: null } });

    const errResp = buildZcodeErrorResponseFrame("server-2", -32601, "Not supported");
    assert.isFalse("jsonrpc" in errResp);
    assert.deepEqual(errResp, {
      id: "server-2",
      error: { code: -32601, message: "Not supported" },
    });

    assert.equal(classifyZcodeWireMessage(req).kind, "server_request");
    assert.equal(classifyZcodeWireMessage(notif).kind, "notification");
    assert.equal(classifyZcodeWireMessage(okResp).kind, "success_response");
    assert.equal(classifyZcodeWireMessage(errResp).kind, "error_response");
    assert.equal(classifyZcodeWireMessage({ foo: "bar" }).kind, "unknown");
  });

  it("frames LF/CRLF NDJSON chunks and drops oversized lines cleanly", () => {
    const frame = makeNdjsonFramer(32);
    const first = frame('{"a":1}\r\n{"b":');
    assert.deepEqual(first.lines, ['{"a":1}']);
    assert.deepEqual(first.droppedLengths, []);

    const second = frame('2}\n{"oversized":"012345678901234567890123456789"}\n{"c":3}\n');
    assert.deepEqual(second.lines, ['{"b":2}', '{"c":3}']);
    assert.equal(second.droppedLengths.length, 1);
  });

  it("computes exact basedOnZCodeBuiltinRevision and strict account config params", () => {
    const configPath =
      "/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json";
    const expectedHash = NodeCrypto.createHash("sha256").update(configPath).digest("hex");
    const rev = computeZcodeBuiltinRevision(47, configPath);
    assert.equal(rev, `zcode-builtin:47:${expectedHash}`);

    const providerId = buildZcodeAccountProviderId("bigmodel", "individual-coding-plan");
    assert.equal(providerId, "account:bigmodel-individual-coding-plan");

    const params = buildZcodeAccountConfigParams({
      revision: "rev-1",
      basedOnZCodeBuiltinRevision: rev,
      primaryProviderId: providerId,
      additionalProviderIds: ["account:zai-individual-coding-plan"],
    });
    assert.deepEqual(params.providers[providerId], {
      access: { type: "zhipu-account", entitled: true },
    });
    assert.equal(params.states[providerId]?.current, true);
    assert.equal(params.states[providerId]?.entitled, true);
    assert.equal(params.states["account:zai-individual-coding-plan"]?.current, false);
  });

  it("maps RuntimeMode <-> ZCode SessionMode accurately including independent plan mode", () => {
    assert.equal(runtimeModeToZcodePermissionMode("approval-required"), "guarded");
    assert.equal(runtimeModeToZcodePermissionMode("auto-accept-edits"), "edit");
    assert.equal(runtimeModeToZcodePermissionMode("auto"), "build");
    assert.equal(runtimeModeToZcodePermissionMode("full-access"), "yolo");

    assert.equal(runtimeModeToZcodeSessionMode("full-access", "plan"), "plan");
    assert.equal(runtimeModeToZcodeSessionMode("full-access", "default"), "yolo");
    assert.equal(runtimeModeToZcodeSessionMode("auto", "default"), "build");

    assert.equal(zcodeSessionModeToRuntimeMode("yolo"), "full-access");
    assert.equal(zcodeSessionModeToRuntimeMode("edit"), "auto-accept-edits");
    assert.equal(zcodeSessionModeToRuntimeMode("build"), "auto");
    assert.equal(zcodeSessionModeToRuntimeMode("guarded"), "approval-required");
    assert.equal(zcodeSessionModeToRuntimeMode("plan"), "approval-required");
  });

  it("parses available models, builds reasoningEffort descriptors, and resolves required reasoningLevel", () => {
    const glm54 = parseZcodeAvailableModel({
      ref: { providerId: "account:bigmodel-individual-coding-plan", modelId: "GLM-5.4" },
      label: "GLM-5.4",
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      reasoning: {
        levels: [
          { value: "max", label: "Max" },
          { value: "low", label: "Low" },
          { value: "high", label: "High" },
        ],
        defaultLevel: "max",
      },
    });
    const disabled = parseZcodeAvailableModel({
      ref: { providerId: "account:bigmodel-individual-coding-plan", modelId: "GLM-Old" },
      label: "GLM-Old",
      disabledReason: "deprecated",
    });
    assert.isDefined(glm54);
    assert.isDefined(disabled);

    const serverModels = parseZcodeAvailableModels([glm54!, disabled!], "GLM-5.4");
    assert.equal(serverModels.length, 1);
    assert.equal(serverModels[0]?.slug, "GLM-5.4");
    assert.equal(serverModels[0]?.isDefault, true);
    const descriptor = serverModels[0]?.capabilities?.optionDescriptors?.[0];
    assert.equal(descriptor?.id, "reasoningEffort");
    assert.equal(descriptor?.type, "select");
    if (descriptor?.type === "select") {
      assert.deepEqual(
        descriptor.options.map((opt) => opt.id),
        ["low", "high", "max"],
      );
      assert.equal(descriptor.currentValue, "max");
    }

    // Must ALWAYS supply a valid level when model declares reasoning.levels.
    assert.equal(resolveZcodeReasoningLevel(glm54, undefined), "max");
    assert.equal(resolveZcodeReasoningLevel(glm54, "HIGH"), "high");
    assert.equal(resolveZcodeReasoningLevel(glm54, "unknown-level"), "max");
  });

  it("parses snapshots, events, usage deltas, reverse requests, CLI lists, and launch args", () => {
    const snap = parseZcodeSessionSnapshot({
      session: {
        sessionId: "sess_1",
        workspace: { workspacePath: "/tmp/proj", workspaceKey: "/tmp/proj" },
        title: "Test",
        mode: "build",
        status: "idle",
      },
      settings: {
        model: {
          current: { providerId: "account:bigmodel-individual-coding-plan", modelId: "GLM-5.4" },
          available: [
            {
              ref: { providerId: "account:bigmodel-individual-coding-plan", modelId: "GLM-5.4" },
              label: "GLM-5.4",
            },
          ],
        },
        thoughtLevel: { enabled: true, current: "max", defaultLevel: "max", available: [] },
        mode: { current: "build" },
      },
      projection: {
        sessionId: "sess_1",
        status: "idle",
        mode: "build",
        turnCount: 1,
        totalTokenCount: 100,
        contextUsed: 100,
        contextWindow: 1_000_000,
      },
      runtime: { eventSeq: 4, pendingRequestIds: [], stateRevision: 2 },
      messages: [],
      slashCommands: [{ name: "/review", description: "Review diff", inputHint: "[scope]" }],
    });
    assert.equal(snap?.session.sessionId, "sess_1");
    assert.equal(snap?.slashCommands[0]?.name, "review");
    assert.equal(snap?.slashCommands[0]?.input?.hint, "[scope]");

    const ev = parseZcodeSessionEvent({
      eventId: "ev_1",
      sessionId: "sess_1",
      turnId: "turn_1",
      seq: 5,
      type: "model.streaming",
      payload: { kind: "text_delta", delta: "hi" },
    });
    assert.equal(ev?.type, "model.streaming");
    assert.equal(ev?.payload["delta"], "hi");

    const usage = parseZcodeUsageDelta({
      kind: "usage.delta",
      sessionId: "sess_1",
      inputTokens: 120,
      outputTokens: 30,
      totalTokens: 150,
      reasoningTokens: 10,
      cacheReadTokens: 80,
      cacheWriteTokens: 0,
    });
    assert.equal(usage?.totalTokens, 150);

    const perm = parseZcodePermissionRequest({
      requestId: "req_1",
      sessionId: "sess_1",
      toolCallId: "tc_1",
      toolName: "Bash",
      reason: "Execute shell command",
      riskLevel: "high",
      input: { command: "ls" },
      options: [
        {
          optionId: "allowOnce",
          kind: "allow_once",
          name: "Allow once",
          response: { decision: "allow" },
        },
      ],
    });
    assert.equal(perm?.options[0]?.response?.decision, "allow");

    const userInput = parseZcodeUserInputRequest({
      requestId: "req_2",
      sessionId: "sess_1",
      prompt: "Choose target",
      questions: [
        {
          question: "Deploy where?",
          header: "Target",
          options: [{ value: "staging", label: "Staging" }],
        },
      ],
    });
    assert.equal(userInput?.questions?.[0]?.options[0]?.value, "staging");

    const cmds = parseZcodeCommandsListJson(
      JSON.stringify({
        commands: [{ name: "site-deploy", description: "Deploy site", argumentHint: "[id]" }],
      }),
    );
    assert.equal(cmds[0]?.name, "site-deploy");
    assert.equal(cmds[0]?.input?.hint, "[id]");

    const skills = parseZcodeSkillsListJson(
      JSON.stringify({
        skills: [
          { name: "deploy", description: "Deploy skill", scope: "project", path: "/tmp/deploy.md" },
        ],
      }),
    );
    assert.equal(skills[0]?.scope, "project");
    assert.equal(skills[0]?.path, "/tmp/deploy.md");

    const promptJson = parseZcodePromptJsonOutput(
      '{"sessionId":"s1","turnId":"t1","response":"{\\"title\\":\\"Hello\\"}"}\n',
    );
    assert.equal(promptJson?.response, '{"title":"Hello"}');

    assert.deepEqual(resolveZcodeLaunchArgs("--locale en-US"), {
      ok: true,
      args: ["--locale", "en-US"],
    });
    assert.equal(resolveZcodeLaunchArgs("--surface terminal").ok, false);
    assert.equal(resolveZcodeLaunchArgs("-- extra").ok, false);
  });
});
