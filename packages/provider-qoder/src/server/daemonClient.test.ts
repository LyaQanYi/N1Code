import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";

import { makeQoderDaemonClient, openQoderSingleSession } from "./daemonClient.ts";
import { parseCanUseToolRequest } from "./protocol.ts";

const MOCK_DAEMON_SCRIPT = `#!/usr/bin/env node
const readline = require("node:readline");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const mode = process.env.MOCK_QODER_MODE || "normal";

let sessionCounter = 0;

rl.on("line", (raw) => {
  const line = raw.trim();
  if (!line) return;
  const msg = JSON.parse(line);

  if (msg.type === "control_request") {
    const req = msg.request || {};
    const requestId = msg.request_id;
    const sessionId = msg.session_id;

    if (req.type === "daemon.initialize") {
      if (process.env.QODER_AGENT_SDK_DAEMON !== "1") {
        send({
          type: "control_response",
          response: { subtype: "error", request_id: requestId, error: "missing daemon env" },
        });
        return;
      }
      if (mode === "bad_version") {
        send({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: requestId,
            response: { daemon_protocol_version: 1, capabilities: [] },
          },
        });
        return;
      }
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: {
            daemon_protocol_version: 2,
            daemon_version: "1.1.106-mock",
            capabilities: ["multi_session_v2", "daemon_queries_v1"],
            echoed_auth: req.auth,
          },
        },
      });
      return;
    }

    if (req.type === "daemon.open_session") {
      sessionCounter += 1;
      const sid = "mock-session-" + sessionCounter;
      if (sessionCounter === 2) {
        // Test nested response.response.session_id extraction too.
        send({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: requestId,
            response: { session_id: sid },
          },
        });
      } else {
        send({
          type: "control_response",
          session_id: sid,
          response: { subtype: "success", request_id: requestId },
        });
      }
      // Immediately emit system.init in the same turn to verify race-free queue routing.
      send({
        type: "system",
        subtype: "init",
        session_id: sid,
        cwd: req.cwd,
        config_dir: req.config_dir || null,
        worker_args: req.worker_args,
      });
      return;
    }

    if (req.type === "initialize") {
      send({
        type: "control_response",
        session_id: sessionId,
        response: {
          subtype: "success",
          request_id: requestId,
          response: {
            models: [
              {
                value: "auto",
                displayName: "Auto",
                isDefault: true,
                isEnabled: true,
                availableContextWindows: [200000, 1000000],
                defaultContextWindow: 200000,
              },
              {
                value: "ultimate",
                displayName: "Ultimate",
                isEnabled: true,
                isReasoning: true,
                efforts: ["high", "low", "medium"],
                defaultEffort: "high",
              },
            ],
            commands: [{ name: "review", description: "Review changes", argumentHint: "[path]" }],
            skills: [{ name: "simplify", description: "Simplify code", source: "built-in" }],
            agents: [{ name: "Explore", description: "Fast search" }],
            account: { userId: "u1", name: "Tester", email: "tester@example.com", subscriptionType: "Ultra" },
            permissionPolicy: { disabledModes: [], disabledModeMessages: {} },
          },
        },
      });
      return;
    }

    if (req.type === "set_model" || req.type === "set_permission_mode" || req.type === "set_max_thinking_tokens" || req.type === "set_context_window" || req.type === "interrupt" || req.type === "rewind" || req.type === "get_usage_info" || req.type === "get_context_usage") {
      if (req.type === "set_model" && req.model === "hang") {
        // Deliberately do not respond so client timeout fires.
        return;
      }
      if (req.type === "set_model" && req.model === "error") {
        send({
          type: "control_response",
          session_id: sessionId,
          response: { subtype: "error", request_id: requestId, error: "Unknown model", code: "MODEL_NOT_FOUND" },
        });
        return;
      }
      send({
        type: "control_response",
        session_id: sessionId,
        response: { subtype: "success", request_id: requestId, response: { echoed: req } },
      });
      return;
    }

    if (req.type === "daemon.close_session") {
      if (!sessionId) {
        send({
          type: "control_response",
          response: { subtype: "error", request_id: requestId, error: "daemon command requires a non-empty session_id" },
        });
        return;
      }
      send({
        type: "control_response",
        session_id: sessionId,
        response: { subtype: "success", request_id: requestId },
      });
      return;
    }

    if (req.type === "daemon.shutdown") {
      send({
        type: "control_response",
        response: { subtype: "success", request_id: requestId },
      });
      process.exit(0);
    }
  }

  if (msg.type === "user") {
    const sid = msg.session_id;
    const text = msg.message && msg.message.content;
    if (text === "ask_permission") {
      send({
        type: "control_request",
        request_id: "cli-perm-1",
        session_id: sid,
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          tool_use_id: "tu-bash-1",
          display_name: "Run command",
          input: { command: "echo hi" },
        },
      });
      return;
    }
    if (text === "crash_now") {
      process.exit(42);
    }
    send({
      type: "stream_event",
      session_id: sid,
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "echo:" + String(text) } },
    });
    send({
      type: "result",
      session_id: sid,
      subtype: "success",
      is_error: false,
      result: "echo:" + String(text),
    });
    return;
  }

  if (msg.type === "control_response") {
    const sid = msg.session_id;
    send({
      type: "result",
      session_id: sid,
      subtype: "success",
      is_error: false,
      permission_reply: msg.response,
    });
  }
});
`;

const makeMockDaemonBinary = Effect.fn("test.makeMockDaemonBinary")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "n1code-qoder-daemon-test-" });
  const scriptPath = path.join(dir, "mock-qodercli.cjs");
  yield* fs.writeFileString(scriptPath, MOCK_DAEMON_SCRIPT);
  yield* fs.chmod(scriptPath, 0o755);
  return scriptPath;
});

describe("QoderDaemonClient (real Node child mock daemon)", () => {
  it.live(
    "multiplexes sessions, routes early system.init & can_use_tool, and shuts down cleanly",
    () =>
      Effect.gen(function* () {
        const binaryPath = yield* makeMockDaemonBinary();
        const client = yield* makeQoderDaemonClient({
          binaryPath,
          env: { ...process.env },
          authPayload: { type: "accessToken", accessToken: "pat-test-123" },
        });

        assert.equal(client.info.daemonProtocolVersion, 2);
        assert.equal(client.info.daemonVersion, "1.1.106-mock");

        // Open two sessions and verify both top-level and nested session_id extraction.
        const session1 = yield* client.openSession({
          cwd: "/tmp/work-1",
          workerArgs: ["--print", "--output-format", "stream-json"],
          configDir: "/tmp/cfg-1",
        });
        const session2 = yield* client.openSession({
          cwd: "/tmp/work-2",
          workerArgs: ["--print", "--output-format", "stream-json"],
        });

        assert.equal(session1.sessionId, "mock-session-1");
        assert.equal(session2.sessionId, "mock-session-2");

        // Early system.init emitted immediately after daemon.open_session must arrive on each session's queue.
        const initEvent1 = yield* Queue.take(session1.events);
        const initEvent2 = yield* Queue.take(session2.events);
        assert.equal(initEvent1["type"], "system");
        assert.equal(initEvent1["cwd"], "/tmp/work-1");
        assert.equal(initEvent1["config_dir"], "/tmp/cfg-1");
        assert.equal(initEvent2["type"], "system");
        assert.equal(initEvent2["cwd"], "/tmp/work-2");

        // Initialize session 1 and verify structured metadata.
        const initialized = yield* session1.initialize();
        assert.equal(initialized.models.length, 2);
        assert.equal(initialized.commands[0]?.name, "review");
        assert.equal(initialized.skills[0]?.name, "simplify");
        assert.equal(initialized.account?.email, "tester@example.com");

        // Session control requests (camelCase permission mode, model, thinking, context window).
        const setModelResp = (yield* session1.setModel("ultimate", { effort: "high" })) as {
          echoed?: Record<string, unknown>;
        };
        assert.equal(setModelResp.echoed?.["model"], "ultimate");
        assert.equal(setModelResp.echoed?.["effort"], "high");

        const setPermResp = (yield* session1.setPermissionMode("acceptEdits")) as {
          echoed?: Record<string, unknown>;
        };
        assert.equal(setPermResp.echoed?.["mode"], "acceptEdits");

        yield* session1.setMaxThinkingTokens(8_000);
        yield* session1.setContextWindow(400_000);
        yield* session1.interrupt();
        yield* session1.rewind({ userMessageId: "msg-1", scope: "turn" });
        yield* session1.getUsageInfo();
        yield* session1.getContextUsage();

        // Session 2 streaming messages do not cross into session 1.
        yield* session2.sendUserMessage({ content: "ping-2" });
        const s2Delta = yield* Queue.take(session2.events);
        const s2Result = yield* Queue.take(session2.events);
        assert.equal(s2Delta["type"], "stream_event");
        assert.equal(s2Result["result"], "echo:ping-2");

        // Bidirectional CLI -> Host can_use_tool control_request -> Host control_response.
        yield* session1.sendUserMessage({ content: "ask_permission" });
        const permFrame = yield* Queue.take(session1.events);
        const canUse = parseCanUseToolRequest(permFrame);
        assert.isDefined(canUse);
        assert.equal(canUse?.requestId, "cli-perm-1");
        assert.equal(canUse?.toolName, "Bash");

        yield* session1.sendControlResponse(canUse!.requestId, {
          behavior: "allow",
          permissionScope: "once",
        });
        const afterPerm = yield* Queue.take(session1.events);
        assert.equal(afterPerm["type"], "result");
        const permReply = afterPerm["permission_reply"] as {
          subtype?: string;
          request_id?: string;
          response?: { behavior?: string; permissionScope?: string };
        };
        assert.equal(permReply.subtype, "success");
        assert.equal(permReply.request_id, "cli-perm-1");
        assert.equal(permReply.response?.behavior, "allow");
        assert.equal(permReply.response?.permissionScope, "once");

        // Close sessions (verifies top-level session_id!) and shutdown daemon cleanly.
        yield* client.closeSession(session1.sessionId);
        yield* client.closeSession(session2.sessionId);
        yield* client.shutdown();
        const exitCode = yield* client.exited;
        assert.equal(exitCode, 0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("surfaces control errors, timeouts, protocol version mismatch, and daemon crashes", () =>
    Effect.gen(function* () {
      const binaryPath = yield* makeMockDaemonBinary();

      // Protocol version mismatch fails daemon.initialize.
      const badVersionExit = yield* makeQoderDaemonClient({
        binaryPath,
        env: { ...process.env, MOCK_QODER_MODE: "bad_version" },
      }).pipe(Effect.scoped, Effect.exit);
      assert.isTrue(Exit.isFailure(badVersionExit));

      // Single-session helper + error + timeout + crash.
      const scope = yield* Scope.make();
      try {
        const { client, session, initialized } = yield* openQoderSingleSession({
          binaryPath,
          env: { ...process.env },
          cwd: "/tmp",
          workerArgs: ["--print"],
        }).pipe(Scope.provide(scope));
        assert.equal(initialized.models.length, 2);

        // Drain early init event.
        yield* Queue.take(session.events);

        const errExit = yield* session.setModel("error").pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(errExit));

        const timeoutExit = yield* session.setModel("hang", { timeoutMs: 150 }).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(timeoutExit));

        // Simulate abrupt daemon crash -> session queue fails cleanly with exit code 42.
        yield* session.sendUserMessage({ content: "crash_now" });
        const queueExit = yield* Queue.take(session.events).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(queueExit));

        const exitCode = yield* client.exited;
        assert.equal(exitCode, 42);
      } finally {
        yield* Scope.close(scope, Exit.void);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
