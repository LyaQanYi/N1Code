import { assert, describe, it } from "@effect/vitest";

import {
  buildKimiContextWindowMap,
  kimiModelCapabilities,
  kimiModelsFromSettings,
  lookupKimiModelMaxContextSize,
  parseKimiApiModels,
  parseKimiProviderListJson,
  resolveKimiReasoningEffort,
  resolveKimiThinkingOption,
} from "./modelCatalog.ts";
import {
  KIMI_ERROR_CODES,
  deriveKimiWsUrl,
  extractKimiWsFrameSessionId,
  findMatchingKimiWorkspace,
  kimiPermissionModeToRuntimeMode,
  kimiSkillsToServerProviderSkills,
  kimiUsageToUsageLimits,
  normalizeKimiLocalPath,
  parseKimiAuthInfo,
  parseKimiEnvelope,
  parseKimiInteraction,
  parseKimiItem,
  parseKimiMeta,
  parseKimiOauthUsage,
  parseKimiOauthUserInfo,
  parseKimiPermissionMode,
  parseKimiServerReadyLine,
  parseKimiStreamJsonOutput,
  parseKimiWsServerFrame,
  resolveKimiLaunchArgs,
  runtimeModeToKimiPermissionMode,
  shouldApplyKimiAgentProfile,
  type KimiModelItem,
  type KimiWorkspace,
} from "./protocol.ts";

describe("protocol permission modes", () => {
  it("maps N1 RuntimeMode to KAP 1.0.0 permission_mode accurately", () => {
    assert.strictEqual(runtimeModeToKimiPermissionMode("approval-required"), "manual");
    assert.strictEqual(runtimeModeToKimiPermissionMode("auto-accept-edits"), "yolo");
    assert.strictEqual(runtimeModeToKimiPermissionMode("auto"), "yolo");
    assert.strictEqual(runtimeModeToKimiPermissionMode("full-access"), "auto");
  });

  it("maps KAP 1.0.0 permission_mode back to N1 RuntimeMode", () => {
    assert.strictEqual(kimiPermissionModeToRuntimeMode("manual"), "approval-required");
    assert.strictEqual(kimiPermissionModeToRuntimeMode("yolo"), "auto-accept-edits");
    assert.strictEqual(kimiPermissionModeToRuntimeMode("auto"), "full-access");
    assert.strictEqual(kimiPermissionModeToRuntimeMode(undefined), "approval-required");
    assert.strictEqual(parseKimiPermissionMode("  yolo "), "yolo");
    assert.strictEqual(parseKimiPermissionMode("unknown"), undefined);
  });
});

describe("resolveKimiLaunchArgs", () => {
  it("accepts safe kimi web flags", () => {
    const res = resolveKimiLaunchArgs('--log-level debug --host 127.0.0.1 --web-title "My Kimi"');
    assert.deepStrictEqual(res, {
      ok: true,
      args: ["--log-level", "debug", "--host", "127.0.0.1", "--web-title", "My Kimi"],
    });
  });

  it("rejects reserved flags controlled by N1 Code", () => {
    for (const bad of [
      "--port 58627",
      "--port=0",
      "--json",
      "--no-open",
      "--dangerous-bypass-auth",
      "--rc",
      "--help",
      "-V",
    ]) {
      const res = resolveKimiLaunchArgs(bad);
      assert.strictEqual(res.ok, false, `expected ${bad} to be rejected`);
    }
  });

  it("rejects positional arguments and missing flag values", () => {
    assert.strictEqual(resolveKimiLaunchArgs("rotate-token").ok, false);
    assert.strictEqual(resolveKimiLaunchArgs("-- --foo").ok, false);
    assert.strictEqual(resolveKimiLaunchArgs("--log-level").ok, false);
    assert.strictEqual(resolveKimiLaunchArgs("-x").ok, false);
  });
});

describe("ready line, URLs, and KAP envelope", () => {
  it("parses kimi web --port 0 --json ready line", () => {
    const line = JSON.stringify({
      origin: "http://127.0.0.1:54201/",
      ws_url: "ws://127.0.0.1:54201/api/v1/ws",
      token: "tok-123",
      kimi_agent_protocol_version: "1.0.0",
    });
    assert.deepStrictEqual(parseKimiServerReadyLine(line), {
      origin: "http://127.0.0.1:54201",
      wsUrl: "ws://127.0.0.1:54201/api/v1/ws",
      token: "tok-123",
      protocolVersion: "1.0.0",
    });
  });

  it("derives ws/wss URLs from origin", () => {
    assert.strictEqual(
      deriveKimiWsUrl("http://127.0.0.1:58627/"),
      "ws://127.0.0.1:58627/api/v1/ws",
    );
    assert.strictEqual(
      deriveKimiWsUrl("https://kimi.example.com"),
      "wss://kimi.example.com/api/v1/ws",
    );
  });

  it("parses KAP JSON envelopes", () => {
    const ok = parseKimiEnvelope({
      code: 0,
      msg: "success",
      data: { ok: true },
      request_id: "req-1",
    });
    assert.deepStrictEqual(ok, {
      code: 0,
      msg: "success",
      data: { ok: true },
      request_id: "req-1",
    });

    const err = parseKimiEnvelope({
      code: KIMI_ERROR_CODES.VALIDATION_FAILED,
      msg: "invalid body",
      data: null,
      request_id: "req-2",
      details: [{ path: "title", message: "too short" }],
    });
    assert.strictEqual(err?.code, 40001);
    assert.deepStrictEqual(err?.details, [{ path: "title", message: "too short" }]);
    assert.strictEqual(parseKimiEnvelope({ code: 0 }), undefined);
  });
});

describe("REST entity parsers", () => {
  it("parses meta, auth, userinfo, and usage into ServerProviderUsageLimits", () => {
    const meta = parseKimiMeta({
      kimi_agent_protocol_version: "1.0.0",
      server_version: "2.9.0",
      product: "kimi-code-cli",
      capabilities: {
        websocket: true,
        file_upload: true,
        feedback: true,
        fs_query: true,
        mcp: true,
        tasks: true,
        interactions_list: true,
        session_wait: true,
        agent_close: true,
        session_continue: true,
      },
      home_dir: "/Users/me/.kimi-code",
    });
    assert.strictEqual(meta?.server_version, "2.9.0");
    assert.strictEqual(meta?.capabilities.file_upload, true);

    const auth = parseKimiAuthInfo({
      models_ready: true,
      providers_count: 1,
      managed_provider: { name: "managed:kimi-code", status: "authenticated" },
    });
    assert.strictEqual(auth?.managed_provider?.status, "authenticated");

    const userInfo = parseKimiOauthUserInfo({
      kind: "ok",
      userInfo: {
        userId: "u1",
        nickname: "Alice",
        status: "USER_STATUS_NORMAL",
        region: "REGION_CN",
        userLevel: 15,
        userLevelName: "Andante",
        domain: 0,
        domainName: "",
        email: "alice@example.com",
      },
    });
    assert.strictEqual(userInfo?.kind, "ok");
    if (userInfo?.kind === "ok") {
      assert.strictEqual(userInfo.userInfo.nickname, "Alice");
      assert.strictEqual(userInfo.userInfo.email, "alice@example.com");
    }

    const usage = parseKimiOauthUsage({
      kind: "ok",
      quota: {
        usages: {
          limit5h: { usedRatio: 0.42, resetAt: "2026-12-08T08:57:45Z" },
          limit7d: { usedRatio: 0.15, resetAt: "2026-12-15T03:57:45Z" },
        },
        extraUsage: null,
      },
    });
    const limits = kimiUsageToUsageLimits(usage, "2026-12-08T06:00:00.000Z");
    assert.isDefined(limits);
    assert.strictEqual(limits?.windows.length, 2);
    assert.strictEqual(limits?.windows[0]?.id, "kimi_5h");
    assert.strictEqual(limits?.windows[0]?.kind, "session");
    assert.strictEqual(limits?.windows[0]?.usedPercent, 42);
    assert.strictEqual(limits?.windows[0]?.windowDurationMins, 300);
    assert.strictEqual(limits?.windows[1]?.id, "kimi_7d");
    assert.strictEqual(limits?.windows[1]?.kind, "weekly");
    assert.strictEqual(limits?.windows[1]?.usedPercent, 15);
    assert.strictEqual(limits?.windows[1]?.windowDurationMins, 10080);
  });

  it("matches workspaces preferring managed over implicit with normalized paths", () => {
    const workspaces: KimiWorkspace[] = [
      {
        id: "wd_repo_111111111111",
        root: "/Users/dev/repo",
        name: "repo",
        kind: "implicit",
        additional_dirs: [],
        session_count: 2,
      },
      {
        id: "wm_12345678-1234-1234-1234-123456789abc",
        root: "/Users/dev/repo/",
        name: "Managed Repo",
        kind: "managed",
        additional_dirs: [],
        session_count: 5,
      },
    ];
    const matched = findMatchingKimiWorkspace(workspaces, "/Users/dev/repo/");
    assert.strictEqual(matched?.id, "wm_12345678-1234-1234-1234-123456789abc");
    assert.strictEqual(normalizeKimiLocalPath("C:\\Users\\Dev\\Repo\\", true), "c:/users/dev/repo");
    assert.strictEqual(normalizeKimiLocalPath("/"), "/");
  });

  it("enforces KAP profile_revision monotonic ordering", () => {
    assert.strictEqual(shouldApplyKimiAgentProfile(undefined, 3), true);
    assert.strictEqual(shouldApplyKimiAgentProfile(3, 3), true);
    assert.strictEqual(shouldApplyKimiAgentProfile(3, 4), true);
    assert.strictEqual(shouldApplyKimiAgentProfile(4, 3), false);
    assert.strictEqual(shouldApplyKimiAgentProfile(4, undefined), true);
  });

  it("converts KAP skills to ServerProviderSkill entries", () => {
    const converted = kimiSkillsToServerProviderSkills([
      {
        name: "review-pr",
        description: "Review pull requests",
        path: "/repo/.kimi/skills/review-pr/SKILL.md",
        source: "project",
        disable_model_invocation: true,
      },
    ]);
    assert.deepStrictEqual(converted, [
      {
        name: "review-pr",
        description: "Review pull requests",
        path: "/repo/.kimi/skills/review-pr/SKILL.md",
        scope: "project",
        enabled: true,
        userInvocationOnly: true,
      },
    ]);
  });
});

describe("Item, Interaction, and WebSocket frame parsers", () => {
  it("parses every KAP item union variant", () => {
    const userMsg = parseKimiItem({
      type: "user_message",
      item_id: "i1",
      status: "ended",
      created_at: "2026-12-08T06:00:00Z",
      prompt_ids: ["p1"],
      placement: "opener",
      origin: { kind: "user" },
      text: "Hello",
      attachments: [],
      skills: [],
    });
    assert.strictEqual(userMsg?.type, "user_message");

    const assistantMsg = parseKimiItem({
      type: "assistant_message",
      item_id: "i2",
      status: "ended",
      created_at: "2026-12-08T06:00:01Z",
      text: "Hi there",
    });
    assert.strictEqual(assistantMsg?.type, "assistant_message");

    const reasoning = parseKimiItem({
      type: "reasoning",
      item_id: "i3",
      status: "ended",
      created_at: "2026-12-08T06:00:01Z",
      started_at: "2026-12-08T06:00:01Z",
      text: "Thinking...",
      duration_ms: 420,
    });
    assert.strictEqual(reasoning?.type, "reasoning");

    const toolCall = parseKimiItem({
      type: "tool_call",
      item_id: "i4",
      status: "running",
      created_at: "2026-12-08T06:00:02Z",
      started_at: "2026-12-08T06:00:02Z",
      name: "Shell",
      stage: "awaiting_approval",
      input: { command: "ls -la" },
      interaction_id: "int-1",
    });
    assert.strictEqual(toolCall?.type, "tool_call");
    if (toolCall?.type === "tool_call") {
      assert.strictEqual(toolCall.stage, "awaiting_approval");
      assert.strictEqual(toolCall.interaction_id, "int-1");
    }

    const notification = parseKimiItem({
      type: "notification",
      item_id: "i5",
      status: "ended",
      created_at: "2026-12-08T06:00:03Z",
      notification_id: "n1",
      title: "Build finished",
      body: "0 errors",
      severity: "info",
      notification_type: "task",
      source: { kind: "task", id: "t1" },
    });
    assert.strictEqual(notification?.type, "notification");

    const compaction = parseKimiItem({
      type: "system",
      kind: "compaction",
      item_id: "i6",
      status: "ended",
      outcome: "completed",
      created_at: "2026-12-08T06:00:04Z",
      trigger: "manual",
      tokens_before: 50000,
      tokens_after: 12000,
    });
    assert.strictEqual(compaction?.type, "system");
    if (compaction?.type === "system" && compaction.kind === "compaction") {
      assert.strictEqual(compaction.tokens_after, 12000);
    }

    const forkBoundary = parseKimiItem({
      type: "system",
      kind: "fork_boundary",
      item_id: "i7",
      status: "ended",
      created_at: "2026-12-08T06:00:05Z",
      source: "fork",
      forked_from: { agent_id: "main" },
    });
    assert.strictEqual(forkBoundary?.type, "system");
  });

  it("parses approval and question interactions", () => {
    const approval = parseKimiInteraction({
      interaction_id: "int-a",
      session_id: "s1",
      agent_id: "main",
      created_at: "2026-12-08T06:00:00Z",
      tool_call_id: "tc-1",
      kind: "approval",
      request: {
        tool_name: "Shell",
        action: "run command",
        tool_input_display: "rm -rf build",
        expires_at: "2026-12-08T06:10:00Z",
      },
    });
    assert.strictEqual(approval?.kind, "approval");

    const question = parseKimiInteraction({
      interaction_id: "int-q",
      session_id: "s1",
      agent_id: "main",
      status: "pending",
      kind: "question",
      request: {
        questions: [
          {
            id: "q_0",
            question: "Which framework?",
            options: [
              { id: "opt_0_0", label: "Effect" },
              { id: "opt_0_1", label: "Other" },
            ],
          },
        ],
      },
    });
    assert.strictEqual(question?.kind, "question");
    if (question?.kind === "question") {
      assert.strictEqual(question.request.questions[0]?.options.length, 2);
    }
  });

  it("parses WebSocket server frames and extracts session IDs", () => {
    assert.deepStrictEqual(parseKimiWsServerFrame({ type: "ping" }), { type: "ping" });

    const delta = parseKimiWsServerFrame({
      type: "item.delta",
      session_id: "s1",
      agent_id: "main",
      turn_id: "t1",
      item_id: "i1",
      field: "text",
      delta: "Hello",
      event_created_at: "2026-12-08T06:00:00Z",
    });
    assert.strictEqual(delta?.type, "item.delta");
    assert.strictEqual(delta ? extractKimiWsFrameSessionId(delta) : undefined, "s1");

    const agent = parseKimiWsServerFrame({
      type: "agent",
      session_id: "s1",
      agent_id: "main",
      status: "running",
      compacting: false,
      model: "kimi-code/k3.1-pro",
      thinking: "high",
      permission_mode: "yolo",
      plan_mode: false,
      swarm_mode: false,
      tower_mode: false,
      profile_revision: 7,
      event_created_at: "2026-12-08T06:00:00Z",
    });
    assert.strictEqual(agent?.type, "agent");
    if (agent?.type === "agent") {
      assert.strictEqual(agent.profile_revision, 7);
      assert.strictEqual(agent.permission_mode, "yolo");
    }

    const sessionEvt = parseKimiWsServerFrame({
      type: "session",
      change: "updated",
      session: {
        id: "s2",
        workspace_id: "wd_repo_111111111111",
        title: "Updated",
        activity: "turn",
      },
      event_created_at: "2026-12-08T06:00:00Z",
    });
    assert.strictEqual(sessionEvt?.type, "session");
    assert.strictEqual(sessionEvt ? extractKimiWsFrameSessionId(sessionEvt) : undefined, "s2");

    const notice = parseKimiWsServerFrame({
      type: "notice",
      session_id: "s1",
      agent_id: "main",
      level: "warning",
      title: "kimi-code/old-model",
      code: "model.not_configured",
      event_created_at: "2026-12-08T06:00:00Z",
    });
    assert.strictEqual(notice?.type, "notice");
  });

  it("parses kimi -p --output-format stream-json NDJSON output", () => {
    const out = [
      JSON.stringify({ role: "meta", type: "system.version", version: "2.9.0" }),
      JSON.stringify({ role: "assistant", content: "OK" }),
      JSON.stringify({ role: "meta", type: "session.resume_hint", session_id: "session_abc" }),
    ].join("\n");
    assert.deepStrictEqual(parseKimiStreamJsonOutput(out), {
      assistantText: "OK",
      sessionId: "session_abc",
      version: "2.9.0",
    });
  });
});

describe("modelCatalog", () => {
  const sampleItems: KimiModelItem[] = [
    {
      provider: "managed:kimi-code",
      model: "kimi-code/k3.1-pro",
      display_name: "K3.1 Pro",
      max_context_size: 1_048_576,
      capabilities: ["thinking", "always_thinking", "image_in", "tool_use"],
      support_efforts: ["max", "low", "high"],
      default_effort: "high",
    },
    {
      provider: "custom:openai",
      model: "custom/toggle-thinking",
      display_name: "Toggle Thinking",
      max_context_size: 262_144,
      capabilities: ["thinking", "tool_use"],
    },
  ];

  it("maps GET /api/v1/models + default_model into ServerProviderModel with capabilities", () => {
    const models = parseKimiApiModels(sampleItems, "kimi-code/k3.1-pro");
    assert.strictEqual(models.length, 2);
    assert.strictEqual(models[0]?.slug, "kimi-code/k3.1-pro");
    assert.strictEqual(models[0]?.isDefault, true);
    const caps0 = models[0]?.capabilities;
    const desc0 = caps0?.optionDescriptors?.[0];
    assert.strictEqual(caps0?.optionDescriptors?.length, 1);
    assert.strictEqual(desc0?.id, "reasoningEffort");
    if (desc0?.type === "select") {
      assert.deepStrictEqual(
        desc0.options.map((o) => o.id),
        ["low", "high", "max"],
      );
      assert.strictEqual(desc0.currentValue, "high");
    }

    // Model with "thinking" but without "always_thinking" exposes a boolean thinking toggle.
    const caps1 = models[1]?.capabilities;
    const desc1 = caps1?.optionDescriptors?.[0];
    assert.strictEqual(caps1?.optionDescriptors?.length, 1);
    assert.strictEqual(desc1?.id, "thinking");
    assert.strictEqual(desc1?.type, "boolean");
  });

  it("resolves max_context_size and thinking options", () => {
    const map = buildKimiContextWindowMap(sampleItems);
    assert.strictEqual(lookupKimiModelMaxContextSize(map, "kimi-code/k3.1-pro"), 1_048_576);
    assert.strictEqual(
      lookupKimiModelMaxContextSize(sampleItems, "custom/toggle-thinking"),
      262_144,
    );

    const caps = kimiModelCapabilities(sampleItems[0]);
    assert.strictEqual(resolveKimiReasoningEffort(caps, "max"), "max");
    assert.strictEqual(resolveKimiThinkingOption(caps, { reasoningEffort: "low" }), "low");
    assert.strictEqual(resolveKimiThinkingOption(caps, { thinking: false }), "off");
    assert.strictEqual(resolveKimiThinkingOption(undefined, { thinking: true }), "on");
  });

  it("parses fallback `kimi provider list --json` output", () => {
    const json = JSON.stringify({
      providers: { "managed:kimi-code": { type: "kimi" } },
      models: {
        "kimi-code/k3": {
          provider: "managed:kimi-code",
          model: "k3",
          maxContextSize: 1_048_576,
          capabilities: ["thinking", "always_thinking"],
          displayName: "K3",
          supportEfforts: ["low", "high", "max"],
          defaultEffort: "high",
        },
      },
    });
    const parsed = parseKimiProviderListJson(json);
    assert.isDefined(parsed);
    assert.strictEqual(parsed?.hasProviders, true);
    assert.strictEqual(parsed?.models.length, 1);
    assert.strictEqual(parsed?.models[0]?.slug, "kimi-code/k3");
    assert.strictEqual(parsed?.contextWindowBySlug.get("kimi-code/k3"), 1_048_576);

    const fallback = kimiModelsFromSettings([], []);
    assert.strictEqual(fallback[0]?.slug, "default");
  });
});
