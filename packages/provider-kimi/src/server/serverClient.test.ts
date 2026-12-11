// @effect-diagnostics-next-line nodeBuiltinImport:off - Mock local KAP HTTP server in unit tests.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import { WebSocketServer, type WebSocket } from "ws";

import { KIMI_ERROR_CODES } from "./protocol.ts";
import { KimiServerError, makeKimiServerClient } from "./serverClient.ts";

const isKimiServerError = Schema.is(KimiServerError);

interface MockKapServerHandle {
  readonly origin: string;
  readonly token: string;
  readonly requests: Array<{
    readonly method: string;
    readonly url: string;
    readonly body?: unknown;
  }>;
  readonly wsPongsReceived: () => number;
  readonly sendWsToAll: (payload: unknown) => void;
  readonly close: () => Promise<void>;
}

async function startMockKapServer(options?: {
  readonly token?: string;
  readonly onSubscribe?: (ws: WebSocket, sessionId: string, requestId: string) => void;
}): Promise<MockKapServerHandle> {
  const token = options?.token ?? "test-kap-token";
  const requests: Array<{
    readonly method: string;
    readonly url: string;
    readonly body?: unknown;
  }> = [];
  const mcpServers = new Map<
    string,
    {
      name: string;
      config: Record<string, unknown>;
      source: "global";
      origin: string;
      mutable: true;
    }
  >();
  let pongCount = 0;
  const sockets = new Set<WebSocket>();

  const envelope = (data: unknown, code = 0, msg = "success") =>
    JSON.stringify({ code, msg, data, request_id: "mock-req-1" });

  const server = NodeHttp.createServer((req, res) => {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(envelope(null, KIMI_ERROR_CODES.AUTH_TOKEN_UNAUTHORIZED, "unauthorized"));
      return;
    }

    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const url = req.url ?? "/";
      const contentType = req.headers["content-type"] ?? "";
      let parsedBody: unknown;
      if (contentType.includes("application/json") && rawBody.trim().length > 0) {
        parsedBody = JSON.parse(rawBody);
      }
      requests.push({
        method: req.method ?? "GET",
        url,
        ...(parsedBody !== undefined ? { body: parsedBody } : {}),
      });

      res.setHeader("Content-Type", "application/json");

      if (req.method === "GET" && url === "/api/v1/meta") {
        res.end(
          envelope({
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
            home_dir: "/tmp/mock-kimi",
          }),
        );
        return;
      }

      if (req.method === "GET" && url === "/api/v1/auth") {
        res.end(
          envelope({
            models_ready: true,
            providers_count: 1,
            managed_provider: { name: "managed:kimi-code", status: "authenticated" },
          }),
        );
        return;
      }

      if (req.method === "GET" && url.startsWith("/api/v1/oauth/userinfo")) {
        res.end(
          envelope({
            kind: "ok",
            userInfo: {
              userId: "u-1",
              nickname: "Tester",
              status: "USER_STATUS_NORMAL",
              region: "REGION_CN",
              userLevel: 15,
              userLevelName: "Andante",
              domain: 0,
              domainName: "",
            },
          }),
        );
        return;
      }

      if (req.method === "GET" && url.startsWith("/api/v1/oauth/usage")) {
        res.end(
          envelope({
            kind: "ok",
            quota: {
              usages: {
                limit5h: { usedRatio: 0.25, resetAt: "2026-12-08T10:00:00Z" },
                limit7d: { usedRatio: 0.1, resetAt: "2026-12-15T10:00:00Z" },
              },
              extraUsage: null,
            },
          }),
        );
        return;
      }

      if (req.method === "GET" && url === "/api/v1/config") {
        res.end(
          envelope({
            default_model: "kimi-code/k3.1-pro",
            providers: { "managed:kimi-code": { type: "kimi", has_api_key: true } },
          }),
        );
        return;
      }

      if (req.method === "GET" && url === "/api/v1/models") {
        res.end(
          envelope({
            items: [
              {
                provider: "managed:kimi-code",
                model: "kimi-code/k3.1-pro",
                display_name: "K3.1 Pro",
                max_context_size: 1_048_576,
                capabilities: ["thinking", "always_thinking"],
                support_efforts: ["low", "high", "max"],
                default_effort: "high",
              },
            ],
          }),
        );
        return;
      }

      if (req.method === "GET" && url === "/api/v1/workspaces") {
        res.end(
          envelope({
            items: [
              {
                id: "wm_12345678-1234-1234-1234-123456789abc",
                root: "/tmp/project",
                name: "project",
                kind: "managed",
                additional_dirs: [],
                created_at: "2026-12-08T00:00:00Z",
                last_opened_at: "2026-12-08T00:00:00Z",
                session_count: 1,
              },
            ],
          }),
        );
        return;
      }

      if (req.method === "POST" && url === "/api/v1/sessions") {
        res.end(
          envelope({
            id: "sess-1",
            workspace_id: "wm_12345678-1234-1234-1234-123456789abc",
            workspace_root: "/tmp/project",
            cwd: "/tmp/project",
            title: "Test Session",
            created_at: "2026-12-08T00:00:00Z",
            updated_at: "2026-12-08T00:00:00Z",
            activity: "idle",
          }),
        );
        return;
      }

      if (req.method === "GET" && url === "/api/v1/sessions/missing") {
        res.writeHead(404);
        res.end(envelope(null, KIMI_ERROR_CODES.SESSION_NOT_FOUND, "session not found"));
        return;
      }

      if (req.method === "POST" && url === "/api/v1/sessions/sess-1/profile") {
        const bodyObj = (parsedBody ?? {}) as Record<string, unknown>;
        const cfg = (bodyObj["agent_config"] ?? {}) as Record<string, unknown>;
        res.end(
          envelope({
            session: {
              id: "sess-1",
              workspace_id: "wm_12345678-1234-1234-1234-123456789abc",
              cwd: "/tmp/project",
              title: typeof bodyObj["title"] === "string" ? bodyObj["title"] : "Test Session",
              activity: "idle",
            },
            agent: {
              status: "idle",
              compacting: false,
              model: typeof cfg["model"] === "string" ? cfg["model"] : "kimi-code/k3.1-pro",
              permission_mode:
                typeof cfg["permission_mode"] === "string" ? cfg["permission_mode"] : "manual",
              plan_mode: Boolean(cfg["plan_mode"]),
              swarm_mode: false,
              tower_mode: false,
              profile_revision: 2,
            },
          }),
        );
        return;
      }

      if (
        req.method === "POST" &&
        (url === "/api/v1/sessions/sess-1/prompts" || url === "/api/v1/sessions/sess-1/steer")
      ) {
        const bodyObj = (parsedBody ?? {}) as Record<string, unknown>;
        res.end(
          envelope({
            prompt_id: typeof bodyObj["prompt_id"] === "string" ? bodyObj["prompt_id"] : "p-1",
            user_message_id: "um-1",
            status: "running",
            content: Array.isArray(bodyObj["content"]) ? bodyObj["content"] : [],
            created_at: "2026-12-08T00:00:00Z",
          }),
        );
        return;
      }

      if (req.method === "POST" && url === "/api/v1/sessions/sess-1:cancel") {
        res.end(envelope({ cancelled: true }));
        return;
      }
      if (req.method === "POST" && url === "/api/v1/sessions/sess-1:continue") {
        res.end(envelope({ continued: true }));
        return;
      }
      if (req.method === "POST" && url === "/api/v1/sessions/sess-1:compact") {
        res.end(envelope({}));
        return;
      }
      if (req.method === "POST" && url === "/api/v1/sessions/sess-1:fork") {
        res.end(
          envelope({
            id: "sess-fork-1",
            workspace_id: "wm_12345678-1234-1234-1234-123456789abc",
            cwd: "/tmp/project",
            title: "Forked",
            activity: "idle",
          }),
        );
        return;
      }
      if (req.method === "POST" && url === "/api/v1/sessions/sess-1:undo") {
        res.end(envelope({ removed_turn_ids: ["turn-2"] }));
        return;
      }
      if (req.method === "POST" && url === "/api/v1/sessions/sess-1:archive") {
        res.end(envelope({ archived: true }));
        return;
      }
      if (req.method === "POST" && url === "/api/v1/sessions/sess-1:delete") {
        res.end(envelope({ deleted: true }));
        return;
      }
      if (req.method === "POST" && url === "/api/v1/sessions/sess-1:wait") {
        res.end(
          envelope({
            session: {
              id: "sess-1",
              workspace_id: "wm_12345678-1234-1234-1234-123456789abc",
              cwd: "/tmp/project",
              title: "Test Session",
              activity: "idle",
              last_turn_outcome: "completed",
            },
            pending_interactions: [],
            timed_out: false,
          }),
        );
        return;
      }
      if (req.method === "GET" && url.startsWith("/api/v1/sessions/sess-1/agents/main/turns")) {
        res.end(
          envelope({
            turns: [
              {
                turn_id: "turn-1",
                ordinal: 0,
                kind: "agent",
                status: "ended",
                outcome: "completed",
                started_at: "2026-12-08T00:00:00Z",
                steps: [],
                items: [
                  {
                    type: "assistant_message",
                    item_id: "a-1",
                    status: "ended",
                    created_at: "2026-12-08T00:00:01Z",
                    text: "Done",
                  },
                ],
              },
            ],
            has_more: false,
          }),
        );
        return;
      }
      if (req.method === "POST" && url === "/api/v1/sessions/sess-1/interactions/int-1") {
        res.end(envelope({ outcome: "approved", ended_at: "2026-12-08T00:00:05Z" }));
        return;
      }
      if (req.method === "POST" && url === "/api/v1/files") {
        res.end(
          envelope({
            id: "file-1",
            name: "hello.txt",
            media_type: "text/plain",
            size: 5,
            created_at: "2026-12-08T00:00:00Z",
          }),
        );
        return;
      }
      if (req.method === "GET" && url.startsWith("/api/v1/mcp/servers")) {
        res.end(envelope([...mcpServers.values()]));
        return;
      }
      if (req.method === "PUT" && url.startsWith("/api/v1/mcp/servers/")) {
        const name = decodeURIComponent(url.slice("/api/v1/mcp/servers/".length).split("?")[0]!);
        if (!mcpServers.has(name)) {
          res.writeHead(404);
          res.end(envelope(null, KIMI_ERROR_CODES.MCP_SERVER_NOT_FOUND, "mcp server not found"));
          return;
        }
        mcpServers.set(name, {
          name,
          config: parsedBody as Record<string, unknown>,
          source: "global",
          origin: "/tmp/mcp.json",
          mutable: true,
        });
        res.end(envelope([...mcpServers.values()]));
        return;
      }
      if (req.method === "POST" && url.startsWith("/api/v1/mcp/servers")) {
        const { name, ...cfg } = parsedBody as Record<string, unknown>;
        const serverName = String(name);
        mcpServers.set(serverName, {
          name: serverName,
          config: cfg,
          source: "global",
          origin: "/tmp/mcp.json",
          mutable: true,
        });
        res.end(envelope([...mcpServers.values()]));
        return;
      }
      if (req.method === "DELETE" && url.startsWith("/api/v1/mcp/servers/")) {
        const name = decodeURIComponent(url.slice("/api/v1/mcp/servers/".length).split("?")[0]!);
        mcpServers.delete(name);
        res.end(envelope([...mcpServers.values()]));
        return;
      }
      if (req.method === "POST" && url === "/api/v1/shutdown") {
        res.end(envelope({ ok: true }));
        return;
      }

      res.writeHead(404);
      res.end(envelope(null, 40401, `unhandled ${req.method} ${url}`));
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws);
      ws.on("close", () => sockets.delete(ws));
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg["type"] === "pong") {
          pongCount += 1;
          return;
        }
        if (msg["type"] === "subscribe") {
          const sessionId = String(msg["session_id"]);
          const requestId = String(msg["request_id"]);
          if (options?.onSubscribe) {
            options.onSubscribe(ws, sessionId, requestId);
            return;
          }
          if (sessionId === "missing") {
            ws.send(
              JSON.stringify({
                type: "response",
                request_id: requestId,
                code: KIMI_ERROR_CODES.SESSION_NOT_FOUND,
                msg: "session not found",
              }),
            );
            return;
          }
          ws.send(JSON.stringify({ type: "response", request_id: requestId, code: 0 }));
          ws.send(
            JSON.stringify({
              type: "turns",
              session_id: sessionId,
              agent_id: "main",
              turns: [],
              has_more: false,
              event_created_at: "2026-12-08T00:00:00Z",
            }),
          );
          ws.send(
            JSON.stringify({
              type: "item.delta",
              session_id: sessionId,
              agent_id: "main",
              turn_id: "turn-1",
              item_id: "item-1",
              field: "text",
              delta: "Hello KAP!",
              event_created_at: "2026-12-08T00:00:01Z",
            }),
          );
          return;
        }
        if (msg["type"] === "unsubscribe") {
          ws.send(
            JSON.stringify({
              type: "response",
              request_id: String(msg["request_id"]),
              code: 0,
            }),
          );
        }
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as NodeNet.AddressInfo;
  const origin = `http://127.0.0.1:${address.port}`;

  return {
    origin,
    token,
    requests,
    wsPongsReceived: () => pongCount,
    sendWsToAll: (payload) => {
      const encoded = JSON.stringify(payload);
      for (const ws of sockets) {
        ws.send(encoded);
      }
    },
    close: async () => {
      for (const ws of sockets) {
        ws.close();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("KimiServerClient", () => {
  it.effect(
    "calls typed REST endpoints, handles KAP error codes, uploads files, and upserts MCP servers",
    () =>
      Effect.gen(function* () {
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() => startMockKapServer()),
          (handle) => Effect.promise(() => handle.close()),
        );

        const client = yield* makeKimiServerClient({
          serverUrl: mock.origin,
          serverToken: mock.token,
        });
        assert.strictEqual(client.managed, false);

        const meta = yield* client.getMeta();
        assert.strictEqual(meta.server_version, "2.9.0");
        const auth = yield* client.getAuth();
        assert.strictEqual(auth.managed_provider?.status, "authenticated");
        const user = yield* client.getUserInfo();
        assert.strictEqual(user.kind, "ok");
        const usage = yield* client.getUsage();
        assert.strictEqual(usage.kind, "ok");
        const config = yield* client.getConfig();
        assert.strictEqual(config.default_model, "kimi-code/k3.1-pro");
        const models = yield* client.listModels();
        assert.strictEqual(models[0]?.model, "kimi-code/k3.1-pro");
        const workspaces = yield* client.listWorkspaces();
        assert.strictEqual(workspaces.length, 1);

        const session = yield* client.createSession({
          workspaceId: workspaces[0]!.id,
          title: "Test Session",
          agentConfig: { permission_mode: "yolo", model: "kimi-code/k3.1-pro" },
        });
        assert.strictEqual(session.id, "sess-1");

        const profile = yield* client.updateSessionProfile(session.id, {
          title: "Renamed",
          agentConfig: { permission_mode: "auto", plan_mode: true },
        });
        assert.strictEqual(profile.agent.profile_revision, 2);
        assert.strictEqual(profile.agent.permission_mode, "auto");

        const promptRes = yield* client.submitPrompt(session.id, {
          promptId: "p-1",
          content: [{ type: "text", text: "Hello" }],
        });
        assert.strictEqual(promptRes.prompt_id, "p-1");
        yield* client.steerSession(session.id, {
          promptId: "steer-1",
          content: [{ type: "text", text: "Adjust" }],
        });
        const cancelled = yield* client.cancelSession(session.id, { includeBackground: true });
        assert.strictEqual(cancelled.cancelled, true);
        const continued = yield* client.continueSession(session.id);
        assert.strictEqual(continued.continued, true);
        yield* client.compactSession(session.id);
        const forked = yield* client.forkSession(session.id, { turnIndex: 0 });
        assert.strictEqual(forked.id, "sess-fork-1");
        const undone = yield* client.undoSession(session.id, { turnId: "turn-2" });
        assert.deepStrictEqual(undone.removed_turn_ids, ["turn-2"]);
        const archived = yield* client.archiveSession(session.id);
        assert.strictEqual(archived.archived, true);
        const deleted = yield* client.deleteSession(session.id);
        assert.strictEqual(deleted.deleted, true);

        const turns = yield* client.listTurns(session.id, { pageSize: 5 });
        assert.strictEqual(turns.turns.length, 1);
        const answer = yield* client.answerInteraction(session.id, "int-1", {
          kind: "approval",
          decision: "approved",
        });
        assert.strictEqual(answer.outcome, "approved");

        const uploaded = yield* client.uploadFile({
          data: new TextEncoder().encode("hello"),
          filename: "hello.txt",
          mediaType: "text/plain",
        });
        assert.strictEqual(uploaded.id, "file-1");

        // Upsert falls back from PUT 40408 to POST create, then PUT updates cleanly.
        const createdMcp = yield* client.upsertMcpServer("docs", {
          transport: "stdio",
          command: "npx",
          args: ["-y", "docs-mcp"],
        });
        assert.strictEqual(createdMcp.length, 1);
        const updatedMcp = yield* client.upsertMcpServer("docs", {
          transport: "stdio",
          command: "node",
          args: ["docs.js"],
        });
        assert.strictEqual(updatedMcp[0]?.config.transport, "stdio");
        const afterDeleteMcp = yield* client.deleteMcpServer("docs");
        assert.strictEqual(afterDeleteMcp.length, 0);

        // Non-zero KAP error surfaces typed KimiServerError with kapCode.
        const missingExit = yield* Effect.exit(client.getSession("missing"));
        assert.strictEqual(Exit.isFailure(missingExit), true);
        if (Exit.isFailure(missingExit)) {
          const failure = missingExit.cause.reasons[0];
          assert.isDefined(failure);
          if (failure && failure._tag === "Fail") {
            assert.strictEqual(isKimiServerError(failure.error), true);
            if (isKimiServerError(failure.error)) {
              assert.strictEqual(failure.error.kapCode, KIMI_ERROR_CODES.SESSION_NOT_FOUND);
            }
          }
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "streams WebSocket session frames race-free, auto-replies ping->pong, and surfaces subscribe errors",
    () =>
      Effect.gen(function* () {
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() => startMockKapServer()),
          (handle) => Effect.promise(() => handle.close()),
        );

        const client = yield* makeKimiServerClient({
          serverUrl: mock.origin,
          serverToken: mock.token,
        });
        const ws = yield* client.connectWebSocket();

        // Server ping gets an automatic pong reply without polluting queues.
        mock.sendWsToAll({ type: "ping" });

        const stream = yield* ws.openSessionStream("sess-1");
        const first = yield* Queue.take(stream.events);
        const second = yield* Queue.take(stream.events);
        assert.strictEqual(first.type, "turns");
        assert.strictEqual(second.type, "item.delta");
        if (second.type === "item.delta") {
          assert.strictEqual(second.delta, "Hello KAP!");
        }
        assert.isAtLeast(mock.wsPongsReceived(), 1);

        // Subscribe to a nonexistent session returns KAP 40401 failure.
        const badSubExit = yield* Effect.exit(ws.openSessionStream("missing"));
        assert.strictEqual(Exit.isFailure(badSubExit), true);

        yield* stream.unsubscribe();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "spawns managed `kimi web --port 0 --json`, reads ready JSON, and calls POST /api/v1/shutdown on scope exit",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-kimi-client-test-" });
        const markerFile = pathService.join(tempDir, "shutdown-called.txt");
        const mockBin = pathService.join(tempDir, "mock-kimi.mjs");

        const script = `#!/usr/bin/env node
import http from "node:http";
import fs from "node:fs";

const args = process.argv.slice(2);
if (args[0] !== "web" || !args.includes("--json")) {
  process.exit(2);
}
const token = "ephemeral-tok";
const server = http.createServer((req, res) => {
  res.setHeader("Content-Type", "application/json");
  if (req.headers.authorization !== "Bearer " + token) {
    res.writeHead(401);
    res.end(JSON.stringify({ code: 40112, msg: "unauthorized", data: null, request_id: "r0" }));
    return;
  }
  if (req.url === "/api/v1/auth") {
    res.end(JSON.stringify({
      code: 0,
      msg: "success",
      data: {
        models_ready: true,
        providers_count: 1,
        managed_provider: { name: "managed:kimi-code", status: "authenticated" },
      },
      request_id: "r1",
    }));
    return;
  }
  if (req.method === "POST" && req.url === "/api/v1/shutdown") {
    fs.writeFileSync(${JSON.stringify(markerFile)}, process.env.KIMI_CODE_HOME || "no-home");
    res.end(JSON.stringify({ code: 0, msg: "success", data: { ok: true }, request_id: "r2" }));
    setTimeout(() => { server.close(() => process.exit(0)); }, 10);
    return;
  }
  res.writeHead(404);
  res.end(JSON.stringify({ code: 40401, msg: "not found", data: null, request_id: "r3" }));
});
server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  process.stdout.write(JSON.stringify({
    origin: "http://127.0.0.1:" + port,
    ws_url: "ws://127.0.0.1:" + port + "/api/v1/ws",
    token,
    kimi_agent_protocol_version: "1.0.0",
  }) + "\\n");
});
`;
        yield* fs.writeFileString(mockBin, script);
        yield* fs.chmod(mockBin, 0o755);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* makeKimiServerClient({
              binaryPath: mockBin,
              env: { ...process.env, KIMI_CODE_HOME: "/custom/kimi-home" },
            });
            assert.strictEqual(client.managed, true);
            assert.strictEqual(client.protocolVersion, "1.0.0");
            const auth = yield* client.getAuth();
            assert.strictEqual(auth.models_ready, true);
          }),
        );

        const marker = yield* fs.readFileString(markerFile);
        assert.strictEqual(marker, "/custom/kimi-home");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails startup immediately with KimiServerError when managed process exits before ready JSON",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-kimi-crash-test-" });
        const mockBin = pathService.join(tempDir, "crash-kimi.mjs");
        yield* fs.writeFileString(mockBin, "#!/usr/bin/env node\nprocess.exit(3);\n");
        yield* fs.chmod(mockBin, 0o755);

        const exit = yield* Effect.exit(
          Effect.scoped(makeKimiServerClient({ binaryPath: mockBin })),
        );
        assert.strictEqual(Exit.isFailure(exit), true);
        if (Exit.isFailure(exit)) {
          const failure = exit.cause.reasons[0];
          assert.isDefined(failure);
          if (failure && failure._tag === "Fail") {
            assert.strictEqual(isKimiServerError(failure.error), true);
            if (isKimiServerError(failure.error)) {
              assert.strictEqual(failure.error.operation, "startup");
              assert.strictEqual(failure.error.detail?.includes("code 3"), true);
            }
          }
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
