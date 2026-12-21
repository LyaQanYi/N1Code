import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { qoderClient } from "../client.ts";
import {
  QODER_DEFAULT_MODEL,
  QODER_DEFAULT_TEXT_GENERATION_MODEL,
  QODER_EDITION_BRANDS,
  QoderSettings,
  detectQoderEditionBinaryMismatch,
  inferQoderEditionFromBinaryPath,
  resolveQoderAuthPayload,
  resolveQoderBinaryPath,
  resolveQoderBrand,
  resolveQoderConfigDir,
} from "../settings.ts";
import {
  formatQoderContextWindowLabel,
  parseQoderInitializeModels,
  parseQoderListModelsOutput,
  qoderModelCapabilities,
  qoderModelsFromSettings,
  resolveQoderContextWindow,
  resolveQoderReasoningEffort,
} from "./modelCatalog.ts";
import {
  buildControlErrorResponseEnvelope,
  buildControlRequestEnvelope,
  buildControlSuccessResponseEnvelope,
  buildDaemonInitializeRequest,
  buildDaemonOpenSessionRequest,
  buildQoderSessionWorkerArgs,
  buildUserMessageFrame,
  extractSessionIdFromRecord,
  makeNdjsonFramer,
  parseCanUseToolRequest,
  parseControlResponse,
  parseDaemonInitializeResponse,
  parseIncomingControlRequest,
  parseQoderDiscoveredCommands,
  parseQoderJsonRecord,
  parseQoderPrintJsonResult,
  parseQoderSdkPermissionMode,
  parseQoderStatusJson,
  parseQoderUsageInfo,
  parseSessionInitializeResponse,
  qoderCliToSdkPermissionMode,
  qoderPermissionModeToRuntimeMode,
  qoderSdkToCliPermissionMode,
  resolveQoderLaunchArgs,
  runtimeModeToQoderCliPermissionMode,
  runtimeModeToQoderSdkPermissionMode,
} from "./protocol.ts";

const decodeQoderSettings = Schema.decodeSync(QoderSettings);

describe("Qoder settings & client metadata", () => {
  it("decodes QoderSettings defaults and exposes Global/CN brand isolation", () => {
    const defaults = decodeQoderSettings({});
    assert.deepEqual(defaults, {
      enabled: false,
      edition: "global",
      binaryPath: "",
      configDir: "",
      launchArgs: "",
      customModels: [],
    });
    assert.equal(QODER_DEFAULT_MODEL, "auto");
    assert.equal(QODER_DEFAULT_TEXT_GENERATION_MODEL, "fast");

    assert.equal(resolveQoderBrand("global").defaultBinary, "qodercli");
    assert.equal(resolveQoderBrand("global").npmPackageName, "@qoder-ai/qodercli");
    assert.equal(resolveQoderBrand("global").configDirName, ".qoder");
    assert.equal(resolveQoderBrand("global").accessTokenEnv, "QODER_PERSONAL_ACCESS_TOKEN");

    assert.equal(resolveQoderBrand("cn").defaultBinary, "qoderclicn");
    assert.equal(resolveQoderBrand("cn").npmPackageName, "@qodercn-ai/qoderclicn");
    assert.equal(resolveQoderBrand("cn").configDirName, ".qoder-cn");
    assert.equal(resolveQoderBrand("cn").projectConfigDirName, ".qoder");
    assert.equal(resolveQoderBrand("cn").accessTokenEnv, "QODERCN_PERSONAL_ACCESS_TOKEN");
    assert.equal(QODER_EDITION_BRANDS.cn.displayName, "Qoder CN");
  });

  it("resolves binaryPath, configDir, and edition-scoped auth payloads", () => {
    assert.equal(resolveQoderBinaryPath({ edition: "global", binaryPath: "" }), "qodercli");
    assert.equal(resolveQoderBinaryPath({ edition: "cn", binaryPath: "   " }), "qoderclicn");
    assert.equal(
      resolveQoderBinaryPath({ edition: "cn", binaryPath: "/opt/bin/qoderclicn" }),
      "/opt/bin/qoderclicn",
    );

    assert.equal(
      resolveQoderConfigDir(
        { edition: "global", configDir: "/custom/dir" },
        { QODER_CONFIG_DIR: "/env/dir" },
      ),
      "/custom/dir",
    );
    assert.equal(
      resolveQoderConfigDir({ edition: "global", configDir: "" }, { QODER_CONFIG_DIR: "/env/dir" }),
      "/env/dir",
    );
    assert.equal(
      resolveQoderConfigDir(
        { edition: "cn", configDir: "" },
        { QODER_CONFIG_DIR: "/global-only", QODERCN_CONFIG_DIR: "/cn-dir" },
      ),
      "/cn-dir",
    );

    // Global PAT must not leak into CN and vice versa.
    assert.deepEqual(
      resolveQoderAuthPayload("global", { QODER_PERSONAL_ACCESS_TOKEN: "pat-global" }),
      { type: "accessToken", accessToken: "pat-global" },
    );
    assert.deepEqual(resolveQoderAuthPayload("cn", { QODER_PERSONAL_ACCESS_TOKEN: "pat-global" }), {
      type: "qodercli",
    });
    assert.deepEqual(resolveQoderAuthPayload("cn", { QODERCN_PERSONAL_ACCESS_TOKEN: "pat-cn" }), {
      type: "accessToken",
      accessToken: "pat-cn",
    });
    assert.deepEqual(
      resolveQoderAuthPayload("global", { QODERCN_PERSONAL_ACCESS_TOKEN: "pat-cn" }),
      { type: "qodercli" },
    );
  });

  it("defines qoderClient with driverKind, SVG icon, and sensitive PAT environment fields", () => {
    assert.equal(qoderClient.driverKind, "qoder");
    assert.equal(qoderClient.label, "Qoder");
    assert.isDefined(qoderClient.icon);
    assert.deepEqual(
      qoderClient.environmentFields?.map((field) => [field.name, field.sensitive]),
      [
        ["QODER_PERSONAL_ACCESS_TOKEN", true],
        ["QODERCN_PERSONAL_ACCESS_TOKEN", true],
      ],
    );
  });

  it("detects binaryPath vs edition mismatches without false positives on generic wrappers", () => {
    assert.isUndefined(inferQoderEditionFromBinaryPath(""));
    assert.isUndefined(inferQoderEditionFromBinaryPath("/tmp/mock-qoder.mjs"));
    assert.isUndefined(inferQoderEditionFromBinaryPath("/usr/local/bin/my-qoder-wrapper"));
    assert.equal(inferQoderEditionFromBinaryPath("qodercli"), "global");
    assert.equal(inferQoderEditionFromBinaryPath("qoderclicn"), "cn");
    assert.equal(
      inferQoderEditionFromBinaryPath("C:\\Users\\alice\\AppData\\Roaming\\npm\\qoderclicn.cmd"),
      "cn",
    );
    assert.equal(
      inferQoderEditionFromBinaryPath("/opt/node_modules/@qodercn-ai/qoderclicn/cli.js"),
      "cn",
    );
    assert.equal(
      inferQoderEditionFromBinaryPath("/opt/node_modules/@qoder-ai/qodercli/cli.js"),
      "global",
    );

    assert.isUndefined(detectQoderEditionBinaryMismatch({ edition: "global", binaryPath: "" }));
    assert.isUndefined(
      detectQoderEditionBinaryMismatch({ edition: "cn", binaryPath: "/usr/local/bin/qoderclicn" }),
    );
    assert.deepEqual(
      detectQoderEditionBinaryMismatch({ edition: "global", binaryPath: "qoderclicn" }),
      {
        configuredEdition: "global",
        inferredEdition: "cn",
        binaryPath: "qoderclicn",
      },
    );
    assert.deepEqual(
      detectQoderEditionBinaryMismatch({ edition: "cn", binaryPath: "/usr/local/bin/qodercli" }),
      {
        configuredEdition: "cn",
        inferredEdition: "global",
        binaryPath: "/usr/local/bin/qodercli",
      },
    );
  });
});

describe("Qoder NDJSON framing & permission mode mapping", () => {
  it("frames LF/CRLF chunks, splits across boundaries, and drops oversized records", () => {
    const frame = makeNdjsonFramer(32);
    const first = frame('{"a":1}\r\n{"b":');
    assert.deepEqual(first.lines, ['{"a":1}']);
    assert.deepEqual(first.droppedLengths, []);

    const second = frame('2}\n{"oversized":"012345678901234567890123456789"}\n{"c":3}');
    assert.deepEqual(second.lines, ['{"b":2}']);
    assert.equal(second.droppedLengths.length, 1);

    const flushed = frame("\n");
    assert.deepEqual(flushed.lines, ['{"c":3}']);
    assert.deepEqual(parseQoderJsonRecord('{"ok":true}'), { ok: true });
    assert.isUndefined(parseQoderJsonRecord("[1,2,3]"));
    assert.isUndefined(parseQoderJsonRecord("not json"));
  });

  it("maps RuntimeMode <-> CLI snake_case <-> SDK camelCase permission modes accurately", () => {
    assert.equal(runtimeModeToQoderCliPermissionMode("approval-required"), "default");
    assert.equal(runtimeModeToQoderCliPermissionMode("auto-accept-edits"), "accept_edits");
    assert.equal(runtimeModeToQoderCliPermissionMode("auto"), "auto");
    assert.equal(runtimeModeToQoderCliPermissionMode("full-access"), "bypass_permissions");

    assert.equal(runtimeModeToQoderSdkPermissionMode("approval-required"), "default");
    assert.equal(runtimeModeToQoderSdkPermissionMode("auto-accept-edits"), "acceptEdits");
    assert.equal(runtimeModeToQoderSdkPermissionMode("auto"), "auto");
    assert.equal(runtimeModeToQoderSdkPermissionMode("full-access"), "bypassPermissions");
    assert.equal(runtimeModeToQoderSdkPermissionMode("full-access", "plan"), "plan");

    assert.equal(qoderCliToSdkPermissionMode("accept_edits"), "acceptEdits");
    assert.equal(qoderCliToSdkPermissionMode("bypass_permissions"), "bypassPermissions");
    assert.equal(qoderCliToSdkPermissionMode("dont_ask"), "dontAsk");

    assert.equal(qoderSdkToCliPermissionMode("acceptEdits"), "accept_edits");
    assert.equal(qoderSdkToCliPermissionMode("bypassPermissions"), "bypass_permissions");
    assert.equal(qoderSdkToCliPermissionMode("yolo"), "bypass_permissions");
    assert.equal(qoderSdkToCliPermissionMode("dontAsk"), "dont_ask");
    assert.equal(qoderSdkToCliPermissionMode("plan"), "default");

    assert.equal(parseQoderSdkPermissionMode("accept_edits"), "acceptEdits");
    assert.equal(parseQoderSdkPermissionMode("bypassPermissions"), "bypassPermissions");
    assert.equal(parseQoderSdkPermissionMode("unknown"), undefined);

    assert.equal(qoderPermissionModeToRuntimeMode("bypassPermissions"), "full-access");
    assert.equal(qoderPermissionModeToRuntimeMode("yolo"), "full-access");
    assert.equal(qoderPermissionModeToRuntimeMode("accept_edits"), "auto-accept-edits");
    assert.equal(qoderPermissionModeToRuntimeMode("auto"), "auto");
    assert.equal(qoderPermissionModeToRuntimeMode("plan"), "approval-required");
    assert.equal(qoderPermissionModeToRuntimeMode("dontAsk"), "approval-required");
  });

  it("validates launch arguments and builds session worker_args", () => {
    assert.deepEqual(resolveQoderLaunchArgs("--debug --output-style concise"), {
      ok: true,
      args: ["--debug", "--output-style", "concise"],
    });

    const reserved = resolveQoderLaunchArgs("--sdk");
    assert.isFalse(reserved.ok);
    if (!reserved.ok) {
      assert.include(reserved.message, "N1 Code");
      assert.notInclude(reserved.message, "T3");
    }

    const positional = resolveQoderLaunchArgs("hello");
    assert.isFalse(positional.ok);

    const missingVal = resolveQoderLaunchArgs("--output-style");
    assert.isFalse(missingVal.ok);

    const workerArgs = buildQoderSessionWorkerArgs({
      model: "ultimate",
      permissionMode: "accept_edits",
      reasoningEffort: "high",
      contextWindow: 400_000,
      permissionPromptToolStdio: true,
      resumeSessionId: "sess-123",
      forkSession: true,
      configDir: "/tmp/qoder-cfg",
      addDirs: ["/repo/a", "/repo/b"],
      mcpConfig: "/tmp/mcp.json",
      extraArgs: ["--debug"],
    });
    assert.deepEqual(workerArgs, [
      "--print",
      "--output-format",
      "stream-json",
      "--input-format",
      "stream-json",
      "--include-partial-messages",
      "--permission-prompt-tool",
      "stdio",
      "--permission-mode",
      "accept_edits",
      "--model",
      "ultimate",
      "--reasoning-effort",
      "high",
      "--context-window",
      "400000",
      "--resume",
      "sess-123",
      "--fork-session",
      "--config-dir",
      "/tmp/qoder-cfg",
      "--add-dir",
      "/repo/a",
      "--add-dir",
      "/repo/b",
      "--mcp-config",
      "/tmp/mcp.json",
      "--debug",
    ]);
  });
});

describe("Qoder control frames, initialize parsing & model catalog", () => {
  it("builds and parses control_request / control_response / can_use_tool / user frames", () => {
    const req = buildControlRequestEnvelope({
      requestId: "r1",
      request: buildDaemonInitializeRequest({ type: "qodercli" }),
    });
    assert.equal(req.type, "control_request");
    assert.equal(req.request_id, "r1");
    assert.equal(req.request["daemon_protocol_version"], 2);

    const openReq = buildDaemonOpenSessionRequest({
      cwd: "/tmp",
      workerArgs: ["--print"],
      configDir: "/custom/qoder",
    });
    assert.equal(openReq["config_dir"], "/custom/qoder");

    const okResp = parseControlResponse(
      buildControlSuccessResponseEnvelope({
        requestId: "r2",
        sessionId: "sess-top",
        response: { ok: true },
      }),
    );
    assert.equal(okResp?.subtype, "success");
    assert.equal(okResp?.sessionId, "sess-top");

    const nestedSessionId = extractSessionIdFromRecord({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "r2",
        response: { session_id: "sess-nested" },
      },
    });
    assert.equal(nestedSessionId, "sess-nested");

    const errResp = parseControlResponse(
      buildControlErrorResponseEnvelope({
        requestId: "r3",
        error: "denied",
        code: "FORBIDDEN",
      }),
    );
    assert.equal(errResp?.subtype, "error");
    assert.equal(errResp?.error, "denied");
    assert.equal(errResp?.code, "FORBIDDEN");

    const incomingCanUse = parseCanUseToolRequest({
      type: "control_request",
      request_id: "perm-1",
      session_id: "sess-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "Edit",
        tool_use_id: "tu-1",
        display_name: "Edit file",
        description: "Update README.md",
        input: { file_path: "README.md" },
        details: { fileDiff: "-old\n+new" },
      },
    });
    assert.equal(incomingCanUse?.requestId, "perm-1");
    assert.equal(incomingCanUse?.sessionId, "sess-1");
    assert.equal(incomingCanUse?.toolName, "Edit");
    assert.equal(incomingCanUse?.displayName, "Edit file");
    assert.deepEqual(incomingCanUse?.details, { fileDiff: "-old\n+new" });

    const incomingElicitation = parseIncomingControlRequest({
      type: "control_request",
      request_id: "elic-1",
      session_id: "sess-1",
      request: { subtype: "elicitation", message: "Pick one" },
    });
    assert.equal(incomingElicitation?.subtype, "elicitation");

    const userFrame = buildUserMessageFrame({
      sessionId: "sess-1",
      content: "Hello",
      priority: "next",
    });
    assert.deepEqual(userFrame, {
      type: "user",
      session_id: "sess-1",
      message: { role: "user", content: "Hello" },
      priority: "next",
    });

    const daemonInit = parseDaemonInitializeResponse({
      daemon_protocol_version: 2,
      daemon_version: "1.1.106",
      capabilities: ["multi_session_v2"],
    });
    assert.deepEqual(daemonInit, {
      daemonProtocolVersion: 2,
      daemonVersion: "1.1.106",
      capabilities: ["multi_session_v2"],
    });
  });

  it("parses initialize models, sorts efforts, maps contextWindow, and extracts commands/skills", () => {
    const init = parseSessionInitializeResponse({
      models: [
        {
          value: "auto",
          displayName: "Auto",
          isDefault: true,
          isEnabled: true,
          availableContextWindows: [200_000, 400_000, 1_000_000],
          defaultContextWindow: 200_000,
        },
        {
          value: "ultimate",
          displayName: "Ultimate",
          isEnabled: true,
          isReasoning: true,
          efforts: ["xhigh", "high", "low", "max", "medium"],
          defaultEffort: "high",
          availableContextWindows: [1_000_000, 200_000, 400_000],
          defaultContextWindow: 200_000,
        },
        {
          value: "efficient",
          displayName: "Efficient",
          isEnabled: true,
          availableContextWindows: [200_000],
          defaultContextWindow: 200_000,
        },
        {
          value: "disabled-model",
          displayName: "Disabled",
          isEnabled: false,
        },
      ],
      commands: [{ name: "review", description: "Review code", argumentHint: "[scope]" }],
      skills: [
        { name: "simplify", description: "Simplify diff", source: "built-in" },
        {
          name: "custom",
          description: "Custom skill",
          source: "project",
          path: "/repo/.qoder/skills/custom/SKILL.md",
        },
      ],
      account: {
        userId: "u-1",
        name: "Alice",
        email: "alice@example.com",
        subscriptionType: "Ultra",
      },
      permissionPolicy: {
        disabledModes: ["yolo"],
        disabledModeMessages: { yolo: "Managed by org" },
      },
    });

    const models = parseQoderInitializeModels(init.models);
    assert.deepEqual(
      models.map((m) => m.slug),
      ["auto", "ultimate", "efficient"],
    );
    assert.isTrue(models[0]?.isDefault);

    const ultimateDescriptors = models[1]?.capabilities?.optionDescriptors ?? [];
    assert.deepEqual(
      ultimateDescriptors.map((d) => d.id),
      ["reasoningEffort", "contextWindow"],
    );
    const effortDesc = ultimateDescriptors[0];
    assert.equal(effortDesc?.type, "select");
    if (effortDesc?.type === "select") {
      assert.deepEqual(
        effortDesc.options.map((o) => o.id),
        ["low", "medium", "high", "xhigh", "max"],
      );
      assert.equal(effortDesc.currentValue, "high");
      assert.equal(effortDesc.role, "reasoning");
    }
    const windowDesc = ultimateDescriptors[1];
    assert.equal(windowDesc?.type, "select");
    if (windowDesc?.type === "select") {
      assert.deepEqual(
        windowDesc.options.map((o) => [o.id, o.label]),
        [
          ["200000", "200K"],
          ["400000", "400K"],
          ["1000000", "1M"],
        ],
      );
      assert.equal(windowDesc.currentValue, "200000");
    }

    // Efficient has only 1 context window and no efforts -> empty capabilities.
    assert.deepEqual(models[2]?.capabilities?.optionDescriptors, []);

    assert.equal(resolveQoderReasoningEffort(models[1]?.capabilities, "xhigh"), "xhigh");
    assert.equal(resolveQoderContextWindow(models[1]?.capabilities, "400000"), 400_000);
    assert.equal(formatQoderContextWindowLabel(1_000_000), "1M");
    assert.equal(formatQoderContextWindowLabel(200_000), "200K");
    assert.deepEqual(qoderModelCapabilities().optionDescriptors, []);

    const { slashCommands, skills } = parseQoderDiscoveredCommands(init);
    assert.deepEqual(
      slashCommands.map((c) => c.name),
      ["compact", "review"],
    );
    assert.equal(slashCommands[1]?.input?.hint, "[scope]");
    assert.equal(skills[0]?.scope, "builtin");
    assert.equal(skills[0]?.path, "qoder:skill:builtin:simplify");
    assert.equal(skills[1]?.scope, "project");
    assert.equal(skills[1]?.path, "/repo/.qoder/skills/custom/SKILL.md");
  });

  it("parses --list-models fallback, status -o json, and --print -o json", () => {
    const listed = parseQoderListModelsOutput(
      "\u001b[1mMODEL\u001b[0m\nAuto\nUltimate\nFast\nQwen4-Max\nAuto\n",
    );
    assert.deepEqual(
      listed.map((m) => [m.slug, m.name, m.isDefault ?? false]),
      [
        ["auto", "Auto", true],
        ["ultimate", "Ultimate", false],
        ["fast", "Fast", false],
        ["Qwen4-Max", "Qwen4-Max", false],
      ],
    );

    const withCustom = qoderModelsFromSettings(["my-custom-model"], []);
    assert.deepEqual(
      withCustom.map((m) => [m.slug, m.isCustom]),
      [
        ["auto", false],
        ["my-custom-model", true],
      ],
    );

    const status = parseQoderStatusJson(
      JSON.stringify({
        logged_in: true,
        version: "1.1.106",
        username: "LyaQanYi",
        email: "user@example.com",
        user_type: "personal_ultra",
      }),
    );
    assert.deepEqual(status, {
      loggedIn: true,
      version: "1.1.106",
      username: "LyaQanYi",
      email: "user@example.com",
      userType: "personal_ultra",
    });

    const printResult = parseQoderPrintJsonResult(
      '{"type":"result","subtype":"success","is_error":false,"result":"{\\"title\\":\\"Hello\\"}"}\n',
    );
    assert.equal(printResult?.isError, false);
    assert.equal(printResult?.result, '{"title":"Hello"}');

    const printError = parseQoderPrintJsonResult(
      '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["Not logged in"]}\n',
    );
    assert.equal(printError?.isError, true);
    assert.deepEqual(printError?.errors, ["Not logged in"]);
  });

  it("parses get_usage_info payload into plan, add-on, dedicated packages, and total fallback", () => {
    const checkedAt = "2026-12-08T07:00:00.000Z";
    const parsed = parseQoderUsageInfo(
      {
        usage: {
          userType: "personal_ultra",
          totalUsagePercentage: 6,
          expiresAt: 1798819200000,
          userQuota: {
            total: 20000,
            used: 1896,
            remaining: 18104,
            percentage: 9,
            unit: "credits",
          },
          addOnQuota: {
            total: 700,
            used: 100,
            remaining: 600,
            percentage: 14,
            unit: "credits",
          },
          dedicatedResourcePackages: [
            {
              id: "pkg-active-1",
              name: "act-20261207-924",
              total: 10000,
              used: 30,
              remaining: 9970,
              percentage: 1,
              expiresAt: 1796831939000,
              available: true,
              status: "QUOTA_DETAIL_STATUS_ACTIVE",
              displayLabels: [
                {
                  dimension: "title",
                  value: "sota model series",
                  valueI18n: {
                    "en-US": "SOTA Exclusive Credits",
                    "zh-CN": "SOTA 专属积分",
                  },
                },
              ],
            },
            {
              id: "pkg-unused-2",
              name: "zero-used-pack",
              total: 1000,
              used: 0,
              remaining: 1000,
              percentage: 1,
              available: true,
              status: "QUOTA_DETAIL_STATUS_ACTIVE",
            },
            {
              id: "pkg-expired",
              name: "expired-pack",
              total: 500,
              used: 500,
              remaining: 0,
              available: false,
              status: "QUOTA_DETAIL_STATUS_EXPIRED",
            },
          ],
        },
      },
      checkedAt,
    );

    assert.isDefined(parsed);
    assert.equal(parsed?.checkedAt, checkedAt);
    assert.isUndefined(parsed?.unavailable);
    assert.deepEqual(
      parsed?.windows.map((w) => ({
        id: w.id,
        kind: w.kind,
        label: w.label,
        usedPercent: Number(w.usedPercent.toFixed(2)),
        resetsAt: w.resetsAt,
      })),
      [
        {
          id: "qoder_plan",
          kind: "monthly",
          label: "Plan Credits",
          usedPercent: 9.48,
          resetsAt: "2027-01-01T16:00:00.000Z",
        },
        {
          id: "qoder_addon",
          kind: "other",
          label: "Add-on Credits",
          usedPercent: 14.29,
          resetsAt: undefined,
        },
        {
          id: "qoder_pkg_pkg-active-1",
          kind: "other",
          label: "SOTA Exclusive Credits",
          usedPercent: 0.3,
          resetsAt: "2026-12-09T15:58:59.000Z",
        },
        {
          id: "qoder_pkg_pkg-unused-2",
          kind: "other",
          label: "zero-used-pack",
          usedPercent: 0,
          resetsAt: undefined,
        },
      ],
    );

    const fallback = parseQoderUsageInfo(
      { usage: { totalUsagePercentage: 42, expiresAt: 1798819200000 } },
      checkedAt,
    );
    assert.deepEqual(fallback?.windows, [
      {
        id: "qoder_total",
        kind: "monthly",
        label: "Credits",
        usedPercent: 42,
        resetsAt: "2027-01-01T16:00:00.000Z",
      },
    ]);

    assert.isUndefined(parseQoderUsageInfo({}, checkedAt));
    assert.isUndefined(parseQoderUsageInfo(null, checkedAt));
  });
});
