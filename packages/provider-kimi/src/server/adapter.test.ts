// @effect-diagnostics-next-line nodeBuiltinImport:off - Mock local KAP HTTP server in unit tests.
import * as NodeHttp from "node:http";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  McpServerName,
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
  type OrchestrationV2ProviderTurn,
} from "@n1code/contracts";
import * as IdAllocator from "@n1code/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@n1code/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@n1code/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@n1code/provider-core/server/ProviderHost";
import * as TestProviderHost from "@n1code/provider-testing/TestProviderHost";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { WebSocketServer, type WebSocket } from "ws";

import { KimiSettings } from "../settings.ts";
import {
  KIMI_PROVIDER,
  kimiN1McpServerName,
  kimiUserMcpServerName,
  makeKimiAdapterV2,
} from "./adapter.ts";
import { kimiContinuationIdentity } from "./driver.ts";
import {
  buildKimiApprovalResponsePayload,
  buildKimiQuestionResponsePayload,
  kimiToolPresentation,
} from "./itemPresentation.ts";

const INSTANCE_ID = ProviderInstanceId.make("kimi_test");
const decodeKimiSettings = Schema.decodeEffect(KimiSettings);
const THREAD_ID = ThreadId.make("thread-kimi-test");
const PROJECT_ID = ProjectId.make("project-kimi-test");
const MOCK_TOKEN = "kimi-test-secret-token";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

interface MockSessionRecord {
  readonly id: string;
  readonly workspace_id: string;
  readonly workspace_root: string;
  title: string;
  archived: boolean;
  activity: "idle" | "turn" | "background";
  model: string;
  thinking?: string;
  permission_mode: "manual" | "yolo" | "auto";
  plan_mode: boolean;
  profile_revision: number;
  turns: Array<Record<string, unknown>>;
  activeTurnId?: string | undefined;
  pendingInteractionWaiters: Map<string, (body: Record<string, unknown>) => void>;
}

interface MockKapServer {
  readonly origin: string;
  readonly token: string;
  readonly requests: Array<{
    readonly method: string;
    readonly path: string;
    readonly body: unknown;
  }>;
  readonly wsCommands: Array<Record<string, unknown>>;
  readonly receivedPongs: { count: number };
  readonly sessions: Map<string, MockSessionRecord>;
  readonly mcpServers: Map<string, Record<string, unknown>>;
  readonly setFailMcpUpsert: (fail: boolean) => void;
  readonly setMetaMcpSupported: (supported: boolean) => void;
  readonly broadcastToSession: (sessionId: string, frame: Record<string, unknown>) => void;
  readonly close: () => Promise<void>;
}

function makeEnvelope(data: unknown, code = 0, msg = "success") {
  return JSON.stringify({ code, msg, data, request_id: "req-mock" });
}

function extractPromptText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: string; text: string } =>
      Boolean(part && typeof part === "object" && "type" in part && part.type === "text"),
    )
    .map((part) => part.text)
    .join("\n");
}

function readHttpBody(req: NodeHttp.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function startMockKapServer(workspaceCwd: string): Promise<MockKapServer> {
  const requests: MockKapServer["requests"] = [];
  const wsCommands: Array<Record<string, unknown>> = [];
  const receivedPongs = { count: 0 };
  const sessions = new Map<string, MockSessionRecord>();
  const mcpServers = new Map<string, Record<string, unknown>>();
  let failMcpUpsert = false;
  let metaMcpSupported = true;
  const subscribers = new Map<string, Set<WebSocket>>();
  let sessionSeq = 0;
  let turnSeq = 0;
  let fileSeq = 0;

  const broadcastToSession = (sessionId: string, frame: Record<string, unknown>) => {
    const sockets = subscribers.get(sessionId);
    if (!sockets) return;
    const raw = JSON.stringify({
      event_created_at: "2026-01-01T00:00:00.000Z",
      ...frame,
    });
    for (const socket of sockets) {
      if (socket.readyState === 1) {
        socket.send(raw);
      }
    }
  };

  const makeSessionJson = (s: MockSessionRecord) => ({
    id: s.id,
    workspace_id: s.workspace_id,
    workspace_root: s.workspace_root,
    cwd: s.workspace_root,
    title: s.title,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    activity: s.activity,
    archived: s.archived,
  });

  const makeAgentJson = (s: MockSessionRecord) => ({
    status: s.activity === "turn" ? "running" : "idle",
    compacting: false,
    model: s.model,
    ...(s.thinking !== undefined ? { thinking: s.thinking } : {}),
    permission_mode: s.permission_mode,
    plan_mode: s.plan_mode,
    swarm_mode: false,
    tower_mode: false,
    profile_revision: s.profile_revision,
  });

  const server = NodeHttp.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    if (pathname === "/api/v1/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(makeEnvelope({ ok: true }));
      return;
    }

    if (req.headers.authorization !== `Bearer ${MOCK_TOKEN}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(makeEnvelope(null, 40112, "Unauthorized"));
      return;
    }

    const rawBody = await readHttpBody(req);
    const contentType = req.headers["content-type"] ?? "";
    let parsedBody: unknown = undefined;
    if (contentType.includes("application/json") && rawBody.length > 0) {
      parsedBody = JSON.parse(rawBody.toString("utf8"));
    }
    requests.push({ method, path: pathname, body: parsedBody });

    if (method === "GET" && pathname === "/api/v1/meta") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        makeEnvelope({
          kimi_agent_protocol_version: "1.0.0",
          server_version: "2.9.0-mock",
          product: "kimi-code",
          capabilities: {
            websocket: true,
            file_upload: true,
            fs_query: true,
            mcp: metaMcpSupported,
            tasks: true,
            interactions_list: true,
            session_wait: true,
            agent_close: true,
            session_continue: true,
          },
        }),
      );
      return;
    }

    if (method === "GET" && pathname === "/api/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        makeEnvelope({
          items: [
            {
              provider: "kimi-code",
              model: "kimi-code/k3.1-pro",
              display_name: "Kimi K3.1 Pro",
              max_context_size: 262144,
              capabilities: ["thinking"],
              support_efforts: ["low", "high", "max"],
              default_effort: "high",
            },
            {
              provider: "kimi-code",
              model: "kimi-code/k3-256k",
              display_name: "Kimi K3 256K",
              max_context_size: 262144,
              capabilities: [],
            },
          ],
        }),
      );
      return;
    }

    if (method === "GET" && pathname === "/api/v1/workspaces") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        makeEnvelope({
          items: [
            {
              id: "wd_implicit_000000000001",
              root: workspaceCwd,
              name: "Implicit Project",
              kind: "implicit",
              additional_dirs: [],
              created_at: "2026-01-01T00:00:00.000Z",
              last_opened_at: "2026-01-01T00:00:00.000Z",
              session_count: 1,
            },
            {
              id: "wm_11111111-2222-3333-4444-555555555555",
              root: workspaceCwd,
              name: "Managed Project",
              kind: "managed",
              additional_dirs: [],
              created_at: "2026-01-01T00:00:00.000Z",
              last_opened_at: "2026-01-01T00:00:00.000Z",
              session_count: 3,
            },
          ],
        }),
      );
      return;
    }

    if (method === "POST" && pathname === "/api/v1/files") {
      fileSeq += 1;
      const bodyStr = rawBody.toString("latin1");
      const filenameMatch = /filename="([^"]+)"/.exec(bodyStr);
      const filename = filenameMatch?.[1] ?? `upload-${fileSeq}.bin`;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        makeEnvelope({
          id: `file-${fileSeq}`,
          name: filename,
          media_type: filename.endsWith(".png") ? "image/png" : "application/octet-stream",
          size: rawBody.length,
          created_at: "2026-01-01T00:00:00.000Z",
        }),
      );
      return;
    }

    const mcpServerListPayload = () => ({
      items: [...mcpServers.entries()].map(([name, config]) => ({
        name,
        config,
        source: "caller",
        origin: "mock",
        mutable: true,
      })),
    });

    if (method === "GET" && pathname === "/api/v1/mcp/servers") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(makeEnvelope(mcpServerListPayload()));
      return;
    }

    if (method === "POST" && pathname === "/api/v1/mcp/servers") {
      if (failMcpUpsert) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(makeEnvelope(null, 50001, "Transient MCP upsert error"));
        return;
      }
      const body = (parsedBody ?? {}) as Record<string, unknown>;
      const name = typeof body.name === "string" ? body.name : "";
      const { name: _ignored, ...config } = body;
      if (name) mcpServers.set(name, config);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(makeEnvelope(mcpServerListPayload()));
      return;
    }

    const mcpMatch = /^\/api\/v1\/mcp\/servers\/([^/]+)$/.exec(pathname);
    if (mcpMatch) {
      const name = decodeURIComponent(mcpMatch[1]!);
      if (method === "PUT") {
        if (failMcpUpsert) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(makeEnvelope(null, 50001, "Transient MCP upsert error"));
          return;
        }
        mcpServers.set(name, (parsedBody ?? {}) as Record<string, unknown>);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(makeEnvelope(mcpServerListPayload()));
        return;
      }
      if (method === "DELETE") {
        mcpServers.delete(name);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(makeEnvelope(mcpServerListPayload()));
        return;
      }
    }

    if (method === "POST" && pathname === "/api/v1/sessions") {
      const body = (parsedBody ?? {}) as Record<string, unknown>;
      const agentConfig = (body.agent_config ?? {}) as Record<string, unknown>;
      const id = `kimi-sess-${++sessionSeq}`;
      const record: MockSessionRecord = {
        id,
        workspace_id:
          typeof body.workspace_id === "string" ? body.workspace_id : "wd_implicit_000000000001",
        workspace_root:
          typeof body.workspace_root === "string" ? body.workspace_root : workspaceCwd,
        title: typeof body.title === "string" ? body.title : "New Kimi Session",
        archived: false,
        activity: "idle",
        model: typeof agentConfig.model === "string" ? agentConfig.model : "kimi-code/k3.1-pro",
        ...(typeof agentConfig.thinking === "string" ? { thinking: agentConfig.thinking } : {}),
        permission_mode:
          agentConfig.permission_mode === "manual" ||
          agentConfig.permission_mode === "yolo" ||
          agentConfig.permission_mode === "auto"
            ? agentConfig.permission_mode
            : "auto",
        plan_mode: agentConfig.plan_mode === true,
        profile_revision: 1,
        turns: [],
        pendingInteractionWaiters: new Map(),
      };
      sessions.set(id, record);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(makeEnvelope(makeSessionJson(record)));
      return;
    }

    // Session-scoped endpoints
    const sessionActionMatch = /^\/api\/v1\/sessions\/([^/:]+)(?::([a-z-]+)|(\/.*))?$/.exec(
      pathname,
    );
    if (sessionActionMatch) {
      const sid = decodeURIComponent(sessionActionMatch[1]!);
      const action = sessionActionMatch[2];
      const subPath = sessionActionMatch[3];
      const session = sessions.get(sid);
      if (!session) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(makeEnvelope(null, 40401, "Session not found"));
        return;
      }

      if (method === "GET" && !action && !subPath) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(makeEnvelope(makeSessionJson(session)));
        return;
      }

      if (method === "POST" && subPath === "/profile") {
        const body = (parsedBody ?? {}) as Record<string, unknown>;
        if (typeof body.title === "string" && body.title.trim().length > 0) {
          session.title = body.title.trim();
        }
        const cfg = (body.agent_config ?? {}) as Record<string, unknown>;
        if (typeof cfg.model === "string") session.model = cfg.model;
        if (typeof cfg.thinking === "string") session.thinking = cfg.thinking;
        if (
          cfg.permission_mode === "manual" ||
          cfg.permission_mode === "yolo" ||
          cfg.permission_mode === "auto"
        ) {
          session.permission_mode = cfg.permission_mode;
        }
        if (typeof cfg.plan_mode === "boolean") session.plan_mode = cfg.plan_mode;
        session.profile_revision += 1;
        const agent = makeAgentJson(session);
        broadcastToSession(sid, {
          type: "agent",
          session_id: sid,
          agent_id: "main",
          ...agent,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(makeEnvelope({ session: makeSessionJson(session), agent }));
        return;
      }

      if (method === "GET" && subPath === "/agents/main/turns") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(makeEnvelope({ turns: session.turns, has_more: false }));
        return;
      }

      if (method === "POST" && action === "archive") {
        session.archived = true;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(makeEnvelope({ archived: true }));
        return;
      }

      if (method === "POST" && action === "fork") {
        const body = (parsedBody ?? {}) as Record<string, unknown>;
        const turnIndex = typeof body.turn_index === "number" ? body.turn_index : undefined;
        const forkedId = `kimi-sess-${++sessionSeq}`;
        const copiedTurns =
          turnIndex !== undefined
            ? session.turns.filter((t) => (t.ordinal as number) <= turnIndex)
            : [...session.turns];
        const forked: MockSessionRecord = {
          ...session,
          id: forkedId,
          title: typeof body.title === "string" ? body.title : `${session.title} (fork)`,
          turns: structuredClone(copiedTurns),
          profile_revision: 1,
          pendingInteractionWaiters: new Map(),
        };
        sessions.set(forkedId, forked);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(makeEnvelope(makeSessionJson(forked)));
        return;
      }

      if (method === "POST" && action === "undo") {
        const body = (parsedBody ?? {}) as Record<string, unknown>;
        const targetTurnId = typeof body.turn_id === "string" ? body.turn_id : "";
        const idx = session.turns.findIndex((t) => t.turn_id === targetTurnId);
        if (idx === -1) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(makeEnvelope(null, 40421, "Turn not found"));
          return;
        }
        const removed = session.turns.splice(idx).map((t) => String(t.turn_id));
        broadcastToSession(sid, {
          type: "turns.removed",
          session_id: sid,
          agent_id: "main",
          turn_ids: removed,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(makeEnvelope({ removed_turn_ids: removed }));
        return;
      }

      if (method === "POST" && action === "cancel") {
        const activeId = session.activeTurnId;
        session.activity = "idle";
        session.activeTurnId = undefined;
        if (activeId) {
          const turnObj = session.turns.find((t) => t.turn_id === activeId);
          if (turnObj) {
            turnObj.status = "ended";
            turnObj.outcome = "interrupted";
            turnObj.end_reason = "user_cancelled";
          }
          broadcastToSession(sid, {
            type: "turn.ended",
            session_id: sid,
            agent_id: "main",
            turn: {
              turn_id: activeId,
              ordinal: turnObj ? turnObj.ordinal : 0,
              kind: "agent",
              status: "ended",
              outcome: "interrupted",
              end_reason: "user_cancelled",
              continuation: "none",
              started_at: "2026-01-01T00:00:00.000Z",
              ended_at: "2026-01-01T00:00:01.000Z",
              steps: [],
            },
          });
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(makeEnvelope({ cancelled: true }));
        return;
      }

      if (method === "POST" && action === "compact") {
        const body = (parsedBody ?? {}) as Record<string, unknown>;
        const turnId = `turn-${++turnSeq}`;
        const ordinal = session.turns.length;
        const compactItem = {
          type: "system",
          item_id: `compact-${turnId}`,
          status: "ended",
          outcome: "completed",
          created_at: "2026-01-01T00:00:00.000Z",
          kind: "compaction",
          trigger: "manual",
          ...(typeof body.instruction === "string" ? { instruction: body.instruction } : {}),
          tokens_before: 42000,
          tokens_after: 9500,
          compacted_count: 6,
          summary: "Compacted conversation history cleanly.",
        };
        const turnRecord = {
          turn_id: turnId,
          ordinal,
          kind: "system",
          status: "ended",
          outcome: "completed",
          continuation: "none",
          started_at: "2026-01-01T00:00:00.000Z",
          ended_at: "2026-01-01T00:00:01.000Z",
          steps: [],
          items: [compactItem],
        };
        session.turns.push(turnRecord);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(makeEnvelope({}));

        queueMicrotask(() => {
          broadcastToSession(sid, {
            type: "turn.started",
            session_id: sid,
            agent_id: "main",
            turn: {
              turn_id: turnId,
              ordinal,
              kind: "system",
              status: "running",
              started_at: "2026-01-01T00:00:00.000Z",
              steps: [],
            },
          });
          broadcastToSession(sid, {
            type: "item.ended",
            session_id: sid,
            agent_id: "main",
            turn_id: turnId,
            item: compactItem,
          });
          broadcastToSession(sid, {
            type: "turn.ended",
            session_id: sid,
            agent_id: "main",
            turn: {
              turn_id: turnId,
              ordinal,
              kind: "system",
              status: "ended",
              outcome: "completed",
              continuation: "none",
              started_at: "2026-01-01T00:00:00.000Z",
              ended_at: "2026-01-01T00:00:01.000Z",
              steps: [],
            },
          });
        });
        return;
      }

      const interactionMatch = subPath ? /^\/interactions\/([^/]+)$/.exec(subPath) : null;
      if (method === "POST" && interactionMatch) {
        const iid = decodeURIComponent(interactionMatch[1]!);
        const body = (parsedBody ?? {}) as Record<string, unknown>;
        const outcome =
          body.kind === "question"
            ? body.dismissed === true
              ? "dismissed"
              : "answered"
            : body.decision === "approved"
              ? "approved"
              : body.decision === "cancelled"
                ? "cancelled"
                : "rejected";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(makeEnvelope({ outcome, ended_at: "2026-01-01T00:00:02.000Z" }));

        const waiter = session.pendingInteractionWaiters.get(iid);
        if (waiter) {
          session.pendingInteractionWaiters.delete(iid);
          waiter(body);
        }
        return;
      }

      if (method === "POST" && subPath === "/steer") {
        const body = (parsedBody ?? {}) as Record<string, unknown>;
        const steerText = extractPromptText(body.content);
        const promptId = typeof body.prompt_id === "string" ? body.prompt_id : "steer-auto";
        const activeId = session.activeTurnId ?? `turn-${turnSeq}`;

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          makeEnvelope({
            prompt_id: promptId,
            user_message_id: `umsg-${promptId}`,
            status: "running",
            content: body.content ?? [],
            created_at: "2026-01-01T00:00:00.000Z",
          }),
        );

        queueMicrotask(() => {
          broadcastToSession(sid, {
            type: "item.ended",
            session_id: sid,
            agent_id: "main",
            turn_id: activeId,
            item: {
              type: "user_message",
              item_id: `umsg-${promptId}`,
              status: "ended",
              outcome: "completed",
              created_at: "2026-01-01T00:00:00.000Z",
              prompt_ids: [promptId],
              placement: "steer",
              origin: { kind: "user" },
              text: steerText,
              attachments: [],
              skills: [],
            },
          });
          const replyItem = {
            type: "assistant_message",
            item_id: `amsg-steer-${activeId}`,
            status: "ended",
            outcome: "completed",
            created_at: "2026-01-01T00:00:01.000Z",
            text: `Steered: ${steerText}`,
          };
          const turnObj = session.turns.find((t) => t.turn_id === activeId);
          if (turnObj) {
            (turnObj.items as Array<unknown>).push(replyItem);
            turnObj.status = "ended";
            turnObj.outcome = "completed";
          }
          broadcastToSession(sid, {
            type: "item.ended",
            session_id: sid,
            agent_id: "main",
            turn_id: activeId,
            item: replyItem,
          });
          session.activity = "idle";
          session.activeTurnId = undefined;
          broadcastToSession(sid, {
            type: "turn.ended",
            session_id: sid,
            agent_id: "main",
            turn: {
              turn_id: activeId,
              ordinal: turnObj ? turnObj.ordinal : 0,
              kind: "agent",
              status: "ended",
              outcome: "completed",
              continuation: "none",
              started_at: "2026-01-01T00:00:00.000Z",
              ended_at: "2026-01-01T00:00:02.000Z",
              steps: [],
            },
          });
        });
        return;
      }

      if (method === "POST" && subPath === "/prompts") {
        const body = (parsedBody ?? {}) as Record<string, unknown>;
        const promptText = extractPromptText(body.content);
        const promptId = typeof body.prompt_id === "string" ? body.prompt_id : "prompt-auto";
        const turnId = `turn-${++turnSeq}`;
        const ordinal = session.turns.length;
        const userItem = {
          type: "user_message",
          item_id: `umsg-${turnId}`,
          status: "ended",
          outcome: "completed",
          created_at: "2026-01-01T00:00:00.000Z",
          prompt_ids: [promptId],
          placement: "opener",
          origin: { kind: "user" },
          text: promptText,
          attachments: [],
          skills: [],
        };
        const turnRecord: Record<string, unknown> = {
          turn_id: turnId,
          ordinal,
          kind: "agent",
          status: "running",
          started_at: "2026-01-01T00:00:00.000Z",
          steps: [],
          items: [userItem],
        };
        session.turns.push(turnRecord);
        session.activity = "turn";
        session.activeTurnId = turnId;

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          makeEnvelope({
            prompt_id: promptId,
            user_message_id: userItem.item_id,
            status: "running",
            content: body.content ?? [],
            created_at: "2026-01-01T00:00:00.000Z",
          }),
        );

        queueMicrotask(() => {
          broadcastToSession(sid, {
            type: "turn.started",
            session_id: sid,
            agent_id: "main",
            turn: {
              turn_id: turnId,
              ordinal,
              kind: "agent",
              status: "running",
              started_at: "2026-01-01T00:00:00.000Z",
              steps: [],
            },
          });

          if (promptText.includes("WAIT_FOR_STEER") || promptText.includes("WAIT_FOR_CANCEL")) {
            // Hold turn open until /steer or :cancel arrives.
            return;
          }

          if (promptText.includes("INTERACTIVE_FLOW")) {
            const shellId = `tool-shell-${turnId}`;
            broadcastToSession(sid, {
              type: "item.started",
              session_id: sid,
              agent_id: "main",
              turn_id: turnId,
              item: {
                type: "tool_call",
                item_id: shellId,
                status: "running",
                created_at: "2026-01-01T00:00:00.000Z",
                started_at: "2026-01-01T00:00:00.000Z",
                name: "Shell",
                stage: "awaiting_approval",
                input: { command: "rm -rf ./tmp-cache" },
              },
            });
            const approvalId = `int-approval-${turnId}`;
            const questionId = `int-question-${turnId}`;
            session.pendingInteractionWaiters.set(approvalId, () => {
              broadcastToSession(sid, {
                type: "interaction",
                session_id: sid,
                agent_id: "main",
                interaction_id: approvalId,
                status: "ended",
                outcome: "approved",
                tool_call_id: shellId,
                kind: "approval",
                request: {
                  tool_name: "Shell",
                  action: "Run shell command",
                  tool_input_display: "rm -rf ./tmp-cache",
                  expires_at: "2026-01-01T01:00:00.000Z",
                },
              });
              broadcastToSession(sid, {
                type: "item.ended",
                session_id: sid,
                agent_id: "main",
                turn_id: turnId,
                item: {
                  type: "tool_call",
                  item_id: shellId,
                  status: "ended",
                  outcome: "completed",
                  created_at: "2026-01-01T00:00:00.000Z",
                  started_at: "2026-01-01T00:00:00.000Z",
                  ended_at: "2026-01-01T00:00:01.000Z",
                  name: "Shell",
                  input: { command: "rm -rf ./tmp-cache" },
                  output: "cleaned\n",
                  fields: { exit_code: 0 },
                },
              });
              // Next trigger a structured question interaction.
              session.pendingInteractionWaiters.set(questionId, () => {
                broadcastToSession(sid, {
                  type: "interaction",
                  session_id: sid,
                  agent_id: "main",
                  interaction_id: questionId,
                  status: "ended",
                  outcome: "answered",
                  kind: "question",
                  request: {
                    questions: [
                      {
                        id: "q_0",
                        header: "Target",
                        question: "Which environment?",
                        options: [
                          { id: "opt_0_0", label: "Staging", description: "Staging env" },
                          { id: "opt_0_1", label: "Production", description: "Prod env" },
                        ],
                      },
                      {
                        id: "q_1",
                        header: "Checks",
                        question: "Which checks?",
                        multi_select: true,
                        allow_other: true,
                        options: [
                          { id: "opt_1_0", label: "Lint", description: "Run linter" },
                          { id: "opt_1_1", label: "Tests", description: "Run tests" },
                        ],
                      },
                    ],
                  },
                });
                const replyItem = {
                  type: "assistant_message",
                  item_id: `amsg-${turnId}`,
                  status: "ended",
                  outcome: "completed",
                  created_at: "2026-01-01T00:00:02.000Z",
                  text: "Interactive steps complete.",
                };
                (turnRecord.items as Array<unknown>).push(replyItem);
                turnRecord.status = "ended";
                turnRecord.outcome = "completed";
                session.activity = "idle";
                session.activeTurnId = undefined;
                broadcastToSession(sid, {
                  type: "item.ended",
                  session_id: sid,
                  agent_id: "main",
                  turn_id: turnId,
                  item: replyItem,
                });
                broadcastToSession(sid, {
                  type: "turn.ended",
                  session_id: sid,
                  agent_id: "main",
                  turn: {
                    turn_id: turnId,
                    ordinal,
                    kind: "agent",
                    status: "ended",
                    outcome: "completed",
                    continuation: "none",
                    started_at: "2026-01-01T00:00:00.000Z",
                    ended_at: "2026-01-01T00:00:03.000Z",
                    steps: [],
                  },
                });
              });
              broadcastToSession(sid, {
                type: "interaction",
                session_id: sid,
                agent_id: "main",
                interaction_id: questionId,
                status: "pending",
                kind: "question",
                request: {
                  questions: [
                    {
                      id: "q_0",
                      header: "Target",
                      question: "Which environment?",
                      options: [
                        { id: "opt_0_0", label: "Staging", description: "Staging env" },
                        { id: "opt_0_1", label: "Production", description: "Prod env" },
                      ],
                    },
                    {
                      id: "q_1",
                      header: "Checks",
                      question: "Which checks?",
                      multi_select: true,
                      allow_other: true,
                      options: [
                        { id: "opt_1_0", label: "Lint", description: "Run linter" },
                        { id: "opt_1_1", label: "Tests", description: "Run tests" },
                      ],
                    },
                  ],
                },
              });
            });

            broadcastToSession(sid, {
              type: "interaction",
              session_id: sid,
              agent_id: "main",
              interaction_id: approvalId,
              status: "pending",
              tool_call_id: shellId,
              kind: "approval",
              request: {
                tool_name: "Shell",
                action: "Run shell command",
                tool_input_display: "rm -rf ./tmp-cache",
                expires_at: "2026-01-01T01:00:00.000Z",
              },
            });
            return;
          }

          if (promptText.includes("RICH_STREAM")) {
            const reasoningId = `reason-${turnId}`;
            const shellId = `shell-${turnId}`;
            const editId = `edit-${turnId}`;
            const webId = `web-${turnId}`;
            const readId = `read-${turnId}`;
            const mcpId = `mcp-${turnId}`;
            const answerId = `amsg-${turnId}`;

            // Stream reasoning deltas
            broadcastToSession(sid, {
              type: "item.started",
              session_id: sid,
              agent_id: "main",
              turn_id: turnId,
              item: {
                type: "reasoning",
                item_id: reasoningId,
                status: "running",
                created_at: "2026-01-01T00:00:00.000Z",
                started_at: "2026-01-01T00:00:00.000Z",
                text: "",
              },
            });
            broadcastToSession(sid, {
              type: "item.delta",
              session_id: sid,
              agent_id: "main",
              turn_id: turnId,
              item_id: reasoningId,
              field: "text",
              delta: "Thinking step ",
            });
            broadcastToSession(sid, {
              type: "item.delta",
              session_id: sid,
              agent_id: "main",
              turn_id: turnId,
              item_id: reasoningId,
              field: "text",
              delta: "done.",
            });
            const reasoningFinal = {
              type: "reasoning",
              item_id: reasoningId,
              status: "ended",
              outcome: "completed",
              created_at: "2026-01-01T00:00:00.000Z",
              started_at: "2026-01-01T00:00:00.000Z",
              text: "Thinking step done.",
            };
            broadcastToSession(sid, {
              type: "item.ended",
              session_id: sid,
              agent_id: "main",
              turn_id: turnId,
              item: reasoningFinal,
            });

            // Todo list frame
            broadcastToSession(sid, {
              type: "todo",
              session_id: sid,
              agent_id: "main",
              items: [
                { title: "Inspect files", status: "done" },
                { title: "Run build", status: "in_progress" },
              ],
            });

            // Shell tool with streaming output delta
            broadcastToSession(sid, {
              type: "item.started",
              session_id: sid,
              agent_id: "main",
              turn_id: turnId,
              item: {
                type: "tool_call",
                item_id: shellId,
                status: "running",
                created_at: "2026-01-01T00:00:00.000Z",
                started_at: "2026-01-01T00:00:00.000Z",
                name: "Shell",
                stage: "executing",
                input: { command: "echo hello" },
              },
            });
            broadcastToSession(sid, {
              type: "item.delta",
              session_id: sid,
              agent_id: "main",
              turn_id: turnId,
              item_id: shellId,
              field: "output",
              delta: "hello\n",
            });
            broadcastToSession(sid, {
              type: "item.ended",
              session_id: sid,
              agent_id: "main",
              turn_id: turnId,
              item: {
                type: "tool_call",
                item_id: shellId,
                status: "ended",
                outcome: "completed",
                created_at: "2026-01-01T00:00:00.000Z",
                started_at: "2026-01-01T00:00:00.000Z",
                ended_at: "2026-01-01T00:00:01.000Z",
                name: "Shell",
                input: { command: "echo hello" },
                output: "hello\n",
                fields: { exit_code: 0 },
              },
            });

            // StrReplaceFile, SearchWeb, ReadFile, MCP tool calls
            broadcastToSession(sid, {
              type: "item.ended",
              session_id: sid,
              agent_id: "main",
              turn_id: turnId,
              item: {
                type: "tool_call",
                item_id: editId,
                status: "ended",
                outcome: "completed",
                created_at: "2026-01-01T00:00:01.000Z",
                started_at: "2026-01-01T00:00:01.000Z",
                name: "StrReplaceFile",
                input: { path: "src/app.ts", edit: { old: "foo", new: "bar" } },
              },
            });
            broadcastToSession(sid, {
              type: "item.ended",
              session_id: sid,
              agent_id: "main",
              turn_id: turnId,
              item: {
                type: "tool_call",
                item_id: webId,
                status: "ended",
                outcome: "completed",
                created_at: "2026-01-01T00:00:01.000Z",
                started_at: "2026-01-01T00:00:01.000Z",
                name: "SearchWeb",
                input: { query: "kimi kap spec" },
                output: JSON.stringify({
                  results: [{ title: "KAP", url: "https://example.com/kap", snippet: "Protocol" }],
                }),
              },
            });
            broadcastToSession(sid, {
              type: "item.ended",
              session_id: sid,
              agent_id: "main",
              turn_id: turnId,
              item: {
                type: "tool_call",
                item_id: readId,
                status: "ended",
                outcome: "completed",
                created_at: "2026-01-01T00:00:01.000Z",
                started_at: "2026-01-01T00:00:01.000Z",
                name: "ReadFile",
                input: { path: "README.md" },
                output: "# README",
              },
            });
            broadcastToSession(sid, {
              type: "item.ended",
              session_id: sid,
              agent_id: "main",
              turn_id: turnId,
              item: {
                type: "tool_call",
                item_id: mcpId,
                status: "ended",
                outcome: "completed",
                created_at: "2026-01-01T00:00:01.000Z",
                started_at: "2026-01-01T00:00:01.000Z",
                name: "mcp__github__list_prs",
                input: { state: "open" },
                output: "[]",
              },
            });

            // Subagent lifecycle
            broadcastToSession(sid, {
              type: "task",
              session_id: sid,
              agent_id: "main",
              task_id: "subtask-1",
              kind: "subagent",
              status: "running",
              detached: false,
              description: "Explore repository",
              model: "kimi-code/k3.1-pro",
              started_at: "2026-01-01T00:00:01.000Z",
            });
            broadcastToSession(sid, {
              type: "task",
              session_id: sid,
              agent_id: "main",
              task_id: "subtask-1",
              kind: "subagent",
              status: "ended",
              outcome: "completed",
              detached: false,
              description: "Explore repository",
              result_summary: "Found 3 modules",
              started_at: "2026-01-01T00:00:01.000Z",
              ended_at: "2026-01-01T00:00:02.000Z",
            });

            // Context frame
            broadcastToSession(sid, {
              type: "context",
              session_id: sid,
              agent_id: "main",
              context_tokens: 12345,
              max_context_tokens: 262144,
            });

            // Assistant message streaming deltas
            broadcastToSession(sid, {
              type: "item.started",
              session_id: sid,
              agent_id: "main",
              turn_id: turnId,
              item: {
                type: "assistant_message",
                item_id: answerId,
                status: "running",
                created_at: "2026-01-01T00:00:02.000Z",
                text: "",
              },
            });
            broadcastToSession(sid, {
              type: "item.delta",
              session_id: sid,
              agent_id: "main",
              turn_id: turnId,
              item_id: answerId,
              field: "text",
              delta: "Hello ",
            });
            broadcastToSession(sid, {
              type: "item.delta",
              session_id: sid,
              agent_id: "main",
              turn_id: turnId,
              item_id: answerId,
              field: "text",
              delta: "from Kimi!",
            });
            const answerFinal = {
              type: "assistant_message",
              item_id: answerId,
              status: "ended",
              outcome: "completed",
              created_at: "2026-01-01T00:00:02.000Z",
              text: "Hello from Kimi!",
            };
            broadcastToSession(sid, {
              type: "item.ended",
              session_id: sid,
              agent_id: "main",
              turn_id: turnId,
              item: answerFinal,
            });

            (turnRecord.items as Array<unknown>).push(reasoningFinal, answerFinal);
            turnRecord.status = "ended";
            turnRecord.outcome = "completed";
            session.activity = "idle";
            session.activeTurnId = undefined;

            broadcastToSession(sid, {
              type: "turn.ended",
              session_id: sid,
              agent_id: "main",
              turn: {
                turn_id: turnId,
                ordinal,
                kind: "agent",
                status: "ended",
                outcome: "completed",
                continuation: "none",
                started_at: "2026-01-01T00:00:00.000Z",
                ended_at: "2026-01-01T00:00:03.000Z",
                usage: {
                  input_other: 1000,
                  output: 250,
                  input_cache_read: 500,
                  input_cache_creation: 100,
                },
                steps: [],
              },
            });
            return;
          }

          // Default simple turn reply
          const replyText = `Echo: ${promptText.split("\n").at(-1) ?? ""}`;
          const replyItem = {
            type: "assistant_message",
            item_id: `amsg-${turnId}`,
            status: "ended",
            outcome: "completed",
            created_at: "2026-01-01T00:00:01.000Z",
            text: replyText,
          };
          (turnRecord.items as Array<unknown>).push(replyItem);
          turnRecord.status = "ended";
          turnRecord.outcome = "completed";
          session.activity = "idle";
          session.activeTurnId = undefined;
          broadcastToSession(sid, {
            type: "item.ended",
            session_id: sid,
            agent_id: "main",
            turn_id: turnId,
            item: replyItem,
          });
          broadcastToSession(sid, {
            type: "turn.ended",
            session_id: sid,
            agent_id: "main",
            turn: {
              turn_id: turnId,
              ordinal,
              kind: "agent",
              status: "ended",
              outcome: "completed",
              continuation: "none",
              started_at: "2026-01-01T00:00:00.000Z",
              ended_at: "2026-01-01T00:00:02.000Z",
              steps: [],
            },
          });
        });
        return;
      }
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(makeEnvelope(null, 40401, `Unhandled route ${method} ${pathname}`));
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (req.headers.authorization !== `Bearer ${MOCK_TOKEN}`) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws) => {
    // Verify client handles server heartbeat pings cleanly.
    ws.send(JSON.stringify({ type: "ping" }));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      if (msg.type === "pong") {
        receivedPongs.count += 1;
        return;
      }
      wsCommands.push(msg);
      if (msg.type === "subscribe" && typeof msg.session_id === "string") {
        const sid = msg.session_id;
        const session = sessions.get(sid);
        if (!session) {
          ws.send(
            JSON.stringify({
              type: "response",
              request_id: msg.request_id,
              code: 40401,
              msg: "Session not found",
            }),
          );
          return;
        }
        let set = subscribers.get(sid);
        if (!set) {
          set = new Set();
          subscribers.set(sid, set);
        }
        set.add(ws);
        ws.send(JSON.stringify({ type: "response", request_id: msg.request_id, code: 0 }));
        ws.send(
          JSON.stringify({
            type: "turns",
            session_id: sid,
            agent_id: "main",
            turns: session.turns,
            has_more: false,
            event_created_at: "2026-01-01T00:00:00.000Z",
          }),
        );
        ws.send(
          JSON.stringify({
            type: "agent",
            session_id: sid,
            agent_id: "main",
            ...makeAgentJson(session),
            event_created_at: "2026-01-01T00:00:00.000Z",
          }),
        );
        return;
      }
      if (msg.type === "unsubscribe" && typeof msg.session_id === "string") {
        subscribers.get(msg.session_id)?.delete(ws);
        ws.send(JSON.stringify({ type: "response", request_id: msg.request_id, code: 0 }));
      }
    });
    ws.on("close", () => {
      for (const set of subscribers.values()) {
        set.delete(ws);
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind mock KAP server");
  }
  const origin = `http://127.0.0.1:${address.port}`;

  return {
    origin,
    token: MOCK_TOKEN,
    requests,
    wsCommands,
    receivedPongs,
    sessions,
    mcpServers,
    setFailMcpUpsert: (fail) => {
      failMcpUpsert = fail;
    },
    setMetaMcpSupported: (supported) => {
      metaMcpSupported = supported;
    },
    broadcastToSession,
    close: async () => {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeTestAppThread(now: DateTime.Utc): OrchestrationV2AppThread {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Kimi test thread",
    providerInstanceId: INSTANCE_ID,
    modelSelection: {
      instanceId: INSTANCE_ID,
      model: "kimi-code/k3.1-pro",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: THREAD_ID,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function makeTurnInput(input: {
  readonly appThread: OrchestrationV2AppThread;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly runOrdinal: number;
  readonly text: string;
  readonly model?: string;
  readonly runtimeMode?: "approval-required" | "auto-accept-edits" | "full-access";
  readonly interactionMode?: "default" | "plan";
  readonly cwd: string;
  readonly attachments?: ProviderAdapter.ProviderAdapterV2TurnMessage["attachments"];
}): ProviderAdapter.ProviderAdapterV2TurnInput {
  return {
    appThread: input.appThread,
    threadId: THREAD_ID,
    runId: RunId.make(`run-${input.runOrdinal}`),
    runOrdinal: input.runOrdinal,
    providerTurnOrdinal: input.runOrdinal,
    attemptId: RunAttemptId.make(`attempt-${input.runOrdinal}`),
    rootNodeId: NodeId.make(`root-node-${input.runOrdinal}`),
    providerThread: input.providerThread,
    message: {
      messageId: MessageId.make(`msg-${input.runOrdinal}`),
      text: input.text,
      attachments: input.attachments ?? [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection: {
      instanceId: INSTANCE_ID,
      model: input.model ?? "kimi-code/k3.1-pro",
    },
    runtimePolicy: {
      runtimeMode: input.runtimeMode ?? "full-access",
      interactionMode: input.interactionMode ?? "default",
      cwd: input.cwd,
    },
  };
}

const collectUntil = Effect.fn("collectUntil")(function* (
  queue: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>,
  predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean,
  onEvent?: (
    event: ProviderAdapter.ProviderAdapterV2Event,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error>,
) {
  const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
  while (true) {
    const event = yield* Queue.take(queue).pipe(
      Effect.timeoutOrElse({
        duration: Duration.seconds(5),
        orElse: () => Effect.die(new Error("Timed out waiting for expected Kimi adapter event")),
      }),
    );
    collected.push(event);
    if (onEvent !== undefined) {
      yield* onEvent(event);
    }
    if (predicate(event)) {
      return collected;
    }
  }
});

describe("KimiAdapterV2 & KimiDriver", () => {
  it.live(
    "streams reasoning/text deltas, tool calls, todo, context, subagents, and reads snapshot",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceCwd = yield* fs.makeTempDirectoryScoped({ prefix: "n1-kimi-test-ws-" });
        const mockServer = yield* Effect.acquireRelease(
          Effect.promise(() => startMockKapServer(workspaceCwd)),
          (server) => Effect.promise(() => server.close()),
        );

        const settings = yield* decodeKimiSettings({
          enabled: true,
          serverUrl: mockServer.origin,
          serverToken: mockServer.token,
        });

        const adapter = yield* makeKimiAdapterV2({
          instanceId: INSTANCE_ID,
          settings,
          environment: {},
        });

        const caps = yield* adapter.getCapabilities();
        assert.strictEqual(adapter.driver, KIMI_PROVIDER);
        assert.strictEqual(caps.runtimePolicy.enforcement, "native");
        assert.strictEqual(caps.threads.canRollbackThread, true);
        assert.strictEqual(caps.threads.canForkThread, true);
        assert.strictEqual(caps.turns.supportsActiveSteering, true);
        assert.strictEqual(caps.planning.supportsStructuredQuestions, true);
        assert.strictEqual(caps.subagents.emitsSubagentLifecycle, true);

        const session = yield* adapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: ProviderSessionId.make("psess-1"),
          modelSelection: {
            instanceId: INSTANCE_ID,
            model: "kimi-code/k3.1-pro",
          },
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: workspaceCwd,
          },
        });

        const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(eventQueue, event)),
          Effect.ignore,
          Effect.forkScoped,
        );

        const thread = yield* session.ensureThread({
          threadId: THREAD_ID,
          title: "Rich stream test",
          modelSelection: {
            instanceId: INSTANCE_ID,
            model: "kimi-code/k3.1-pro",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: workspaceCwd,
          },
        });

        // Verify ensureThread preferred the managed workspace_id over implicit.
        const createReq = mockServer.requests.find(
          (r) => r.method === "POST" && r.path === "/api/v1/sessions",
        );
        assert.isDefined(createReq);
        const createBody = createReq!.body as Record<string, unknown>;
        assert.strictEqual(createBody.workspace_id, "wm_11111111-2222-3333-4444-555555555555");
        assert.isUndefined(createBody.workspace_root);

        const now = yield* DateTime.now;
        const appThread = makeTestAppThread(now);
        yield* session.startTurn(
          makeTurnInput({
            appThread,
            providerThread: thread,
            runOrdinal: 1,
            text: "RICH_STREAM",
            cwd: workspaceCwd,
          }),
        );

        const events = yield* collectUntil(eventQueue, (event) => event.type === "turn.terminal");

        // Terminal completed
        const terminal = events.find((e) => e.type === "turn.terminal");
        assert.isDefined(terminal);
        assert.strictEqual(terminal!.type === "turn.terminal" ? terminal!.status : "", "completed");

        // Reasoning + Assistant message
        const reasoningItem = events.find(
          (e) =>
            e.type === "turn_item.updated" &&
            e.turnItem.type === "reasoning" &&
            !e.turnItem.streaming,
        );
        assert.isDefined(reasoningItem);
        assert.strictEqual(
          reasoningItem!.type === "turn_item.updated" &&
            reasoningItem!.turnItem.type === "reasoning"
            ? reasoningItem!.turnItem.text
            : "",
          "Thinking step done.",
        );

        const assistantItem = events.find(
          (e) =>
            e.type === "turn_item.updated" &&
            e.turnItem.type === "assistant_message" &&
            !e.turnItem.streaming,
        );
        assert.isDefined(assistantItem);
        assert.strictEqual(
          assistantItem!.type === "turn_item.updated" &&
            assistantItem!.turnItem.type === "assistant_message"
            ? assistantItem!.turnItem.text
            : "",
          "Hello from Kimi!",
        );

        // Streaming command_output.delta + mapped tools
        assert.isTrue(
          events.some((e) => e.type === "command_output.delta" && e.chunk === "hello\n"),
        );
        assert.isTrue(
          events.some(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.type === "command_execution" &&
              e.turnItem.input === "echo hello" &&
              e.turnItem.exitCode === 0,
          ),
        );
        assert.isTrue(
          events.some(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.type === "file_change" &&
              e.turnItem.fileName === "src/app.ts" &&
              e.turnItem.oldStr === "foo" &&
              e.turnItem.newStr === "bar",
          ),
        );
        assert.isTrue(
          events.some(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.type === "web_search" &&
              e.turnItem.patterns?.[0] === "kimi kap spec" &&
              e.turnItem.results?.[0]?.url === "https://example.com/kap",
          ),
        );
        assert.isTrue(
          events.some(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.type === "dynamic_tool" &&
              e.turnItem.toolName === "ReadFile" &&
              e.turnItem.title === "Read README.md",
          ),
        );
        assert.isTrue(
          events.some(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.type === "dynamic_tool" &&
              e.turnItem.toolName === "mcp__github__list_prs" &&
              e.turnItem.toolSource?.key === "mcp:github",
          ),
        );

        // Todo plan + context usage + subagent lifecycle
        assert.isTrue(
          events.some(
            (e) =>
              e.type === "plan.updated" && e.plan.kind === "todo_list" && e.plan.steps.length === 2,
          ),
        );
        assert.isTrue(
          events.some(
            (e) =>
              e.type === "provider_thread.updated" &&
              e.providerThread.contextUsage?.usedTokens === 12345 &&
              e.providerThread.contextUsage?.maxTokens === 262144,
          ),
        );
        assert.isTrue(
          events.some((e) => e.type === "subagent.updated" && e.subagent.status === "completed"),
        );

        // Verify heartbeat pong was sent back
        assert.isTrue(mockServer.receivedPongs.count >= 1);

        // Verify readThreadSnapshot maps server turns into messages + reasoningMessageIds
        const snapshot = yield* session.readThreadSnapshot({ providerThread: thread });
        assert.strictEqual(snapshot.messages.length, 3);
        assert.strictEqual(snapshot.messages[0]!.role, "user");
        assert.strictEqual(snapshot.messages[1]!.text, "Thinking step done.");
        assert.strictEqual(snapshot.messages[2]!.text, "Hello from Kimi!");
        assert.strictEqual(snapshot.reasoningMessageIds?.length, 1);
        assert.strictEqual(snapshot.reasoningMessageIds?.[0], snapshot.messages[1]!.id);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("handles interactive approval and structured question roundtrips", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceCwd = yield* fs.makeTempDirectoryScoped({ prefix: "n1-kimi-int-" });
      const mockServer = yield* Effect.acquireRelease(
        Effect.promise(() => startMockKapServer(workspaceCwd)),
        (server) => Effect.promise(() => server.close()),
      );
      const settings = yield* decodeKimiSettings({
        enabled: true,
        serverUrl: mockServer.origin,
        serverToken: mockServer.token,
      });
      const adapter = yield* makeKimiAdapterV2({
        instanceId: INSTANCE_ID,
        settings,
        environment: {},
      });
      const session = yield* adapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: ProviderSessionId.make("psess-int"),
        modelSelection: {
          instanceId: INSTANCE_ID,
          model: "kimi-code/k3.1-pro",
        },
        runtimePolicy: {
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: workspaceCwd,
        },
      });
      const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* session.events.pipe(
        Stream.runForEach((event) => Queue.offer(eventQueue, event)),
        Effect.ignore,
        Effect.forkScoped,
      );

      const thread = yield* session.ensureThread({
        threadId: THREAD_ID,
        modelSelection: {
          instanceId: INSTANCE_ID,
          model: "kimi-code/k3.1-pro",
        },
        runtimePolicy: {
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: workspaceCwd,
        },
      });

      const now = yield* DateTime.now;
      const appThread = makeTestAppThread(now);
      yield* session.startTurn(
        makeTurnInput({
          appThread,
          providerThread: thread,
          runOrdinal: 1,
          text: "INTERACTIVE_FLOW",
          runtimeMode: "approval-required",
          cwd: workspaceCwd,
        }),
      );

      const respondedIds = new Set<string>();
      const events = yield* collectUntil(
        eventQueue,
        (event) => event.type === "turn.terminal",
        (event) => {
          if (
            event.type === "runtime_request.updated" &&
            event.runtimeRequest.status === "pending" &&
            !respondedIds.has(event.runtimeRequest.id)
          ) {
            respondedIds.add(event.runtimeRequest.id);
            if (event.runtimeRequest.kind === "user_input") {
              return session.respondToRuntimeRequest({
                requestId: event.runtimeRequest.id,
                answers: {
                  q_0: "opt_0_1",
                  q_1: ["opt_1_0", "custom choice"],
                },
              });
            }
            return session.respondToRuntimeRequest({
              requestId: event.runtimeRequest.id,
              decision: "acceptForSession",
              feedback: "go ahead",
            });
          }
          return Effect.void;
        },
      );

      assert.isTrue(events.some((e) => e.type === "turn.terminal" && e.status === "completed"));

      const interactionPosts = mockServer.requests.filter(
        (r) => r.method === "POST" && r.path.includes("/interactions/"),
      );
      assert.strictEqual(interactionPosts.length, 2);
      assert.deepStrictEqual(interactionPosts[0]!.body, {
        kind: "approval",
        decision: "approved",
        scope: "session",
        feedback: "go ahead",
        selected_label: "Allow for session",
      });
      assert.deepStrictEqual(interactionPosts[1]!.body, {
        kind: "question",
        answers: {
          q_0: { kind: "single", option_id: "opt_0_1" },
          q_1: {
            kind: "multi_with_other",
            option_ids: ["opt_1_0"],
            other_text: "custom choice",
          },
        },
        method: "click",
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("supports steerTurn and interruptTurn (:cancel)", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceCwd = yield* fs.makeTempDirectoryScoped({ prefix: "n1-kimi-ctrl-" });
      const mockServer = yield* Effect.acquireRelease(
        Effect.promise(() => startMockKapServer(workspaceCwd)),
        (server) => Effect.promise(() => server.close()),
      );
      const settings = yield* decodeKimiSettings({
        enabled: true,
        serverUrl: mockServer.origin,
        serverToken: mockServer.token,
      });
      const adapter = yield* makeKimiAdapterV2({
        instanceId: INSTANCE_ID,
        settings,
        environment: {},
      });
      const session = yield* adapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: ProviderSessionId.make("psess-ctrl"),
        modelSelection: {
          instanceId: INSTANCE_ID,
          model: "kimi-code/k3.1-pro",
        },
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspaceCwd,
        },
      });
      const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* session.events.pipe(
        Stream.runForEach((event) => Queue.offer(eventQueue, event)),
        Effect.ignore,
        Effect.forkScoped,
      );
      const thread = yield* session.ensureThread({
        threadId: THREAD_ID,
        modelSelection: {
          instanceId: INSTANCE_ID,
          model: "kimi-code/k3.1-pro",
        },
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspaceCwd,
        },
      });
      const now = yield* DateTime.now;
      const appThread = makeTestAppThread(now);

      // 1. Steer mid-turn
      yield* session.startTurn(
        makeTurnInput({
          appThread,
          providerThread: thread,
          runOrdinal: 1,
          text: "WAIT_FOR_STEER",
          cwd: workspaceCwd,
        }),
      );
      const startedEvents = yield* collectUntil(
        eventQueue,
        (e) =>
          e.type === "provider_turn.updated" && e.providerTurn.nativeTurnRef?.strength === "strong",
      );
      const runningTurn = startedEvents.find(
        (
          e,
        ): e is Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "provider_turn.updated" }
        > => e.type === "provider_turn.updated",
      )!.providerTurn;

      yield* session.steerTurn({
        threadId: THREAD_ID,
        runId: RunId.make("run-1"),
        providerThread: thread,
        providerTurnId: runningTurn.id,
        message: {
          messageId: MessageId.make("steer-msg-1"),
          text: "Focus on tests",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });

      const steerEvents = yield* collectUntil(eventQueue, (e) => e.type === "turn.terminal");
      assert.isTrue(
        steerEvents.some(
          (e) =>
            e.type === "steer.updated" &&
            e.messageId === MessageId.make("steer-msg-1") &&
            e.status === "completed",
        ),
      );
      assert.isTrue(
        steerEvents.some(
          (e) =>
            e.type === "turn_item.updated" &&
            e.turnItem.type === "assistant_message" &&
            e.turnItem.text === "Steered: Focus on tests",
        ),
      );

      // 2. Interrupt mid-turn
      yield* session.startTurn(
        makeTurnInput({
          appThread,
          providerThread: thread,
          runOrdinal: 2,
          text: "WAIT_FOR_CANCEL",
          cwd: workspaceCwd,
        }),
      );
      const startedCancelEvents = yield* collectUntil(
        eventQueue,
        (e) =>
          e.type === "provider_turn.updated" && e.providerTurn.nativeTurnRef?.strength === "strong",
      );
      const cancelTurn = startedCancelEvents.find(
        (
          e,
        ): e is Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "provider_turn.updated" }
        > => e.type === "provider_turn.updated",
      )!.providerTurn;

      yield* session.interruptTurn({
        providerThread: thread,
        providerTurnId: cancelTurn.id,
      });

      const cancelEvents = yield* collectUntil(eventQueue, (e) => e.type === "turn.terminal");
      assert.isTrue(
        cancelEvents.some((e) => e.type === "turn.terminal" && e.status === "interrupted"),
      );
      const cancelReq = mockServer.requests.find(
        (r) => r.method === "POST" && r.path.endsWith(":cancel"),
      );
      assert.isDefined(cancelReq);
      assert.deepStrictEqual(cancelReq!.body, { include_background: true });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "supports compactThread, applyModelSelection, applyThreadTitle, profile_revision guard, forkThread, rollbackThread (:undo), resumeThread, and unloadThread (archive)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceCwd = yield* fs.makeTempDirectoryScoped({ prefix: "n1-kimi-life-" });
        const mockServer = yield* Effect.acquireRelease(
          Effect.promise(() => startMockKapServer(workspaceCwd)),
          (server) => Effect.promise(() => server.close()),
        );
        const settings = yield* decodeKimiSettings({
          enabled: true,
          serverUrl: mockServer.origin,
          serverToken: mockServer.token,
        });
        const adapter = yield* makeKimiAdapterV2({
          instanceId: INSTANCE_ID,
          settings,
          environment: {},
        });
        const session = yield* adapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: ProviderSessionId.make("psess-life"),
          modelSelection: {
            instanceId: INSTANCE_ID,
            model: "kimi-code/k3.1-pro",
          },
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: workspaceCwd,
          },
        });
        const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(eventQueue, event)),
          Effect.ignore,
          Effect.forkScoped,
        );

        const thread = yield* session.ensureThread({
          threadId: THREAD_ID,
          title: "Initial title",
          modelSelection: {
            instanceId: INSTANCE_ID,
            model: "kimi-code/k3.1-pro",
          },
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: workspaceCwd,
          },
        });
        const nativeSessionId = thread.nativeThreadRef!.nativeId!;
        const now = yield* DateTime.now;
        const appThread = makeTestAppThread(now);

        // Turn 1
        yield* session.startTurn(
          makeTurnInput({
            appThread,
            providerThread: thread,
            runOrdinal: 1,
            text: "First message",
            cwd: workspaceCwd,
          }),
        );
        const turn1Events = yield* collectUntil(eventQueue, (e) => e.type === "turn.terminal");
        const turn1 = [...turn1Events]
          .reverse()
          .find(
            (
              e,
            ): e is Extract<
              ProviderAdapter.ProviderAdapterV2Event,
              { type: "provider_turn.updated" }
            > => e.type === "provider_turn.updated",
          )!.providerTurn;

        // Turn 2
        yield* session.startTurn(
          makeTurnInput({
            appThread,
            providerThread: thread,
            runOrdinal: 2,
            text: "Second message",
            cwd: workspaceCwd,
          }),
        );
        const turn2Events = yield* collectUntil(eventQueue, (e) => e.type === "turn.terminal");
        const turn2 = [...turn2Events]
          .reverse()
          .find(
            (
              e,
            ): e is Extract<
              ProviderAdapter.ProviderAdapterV2Event,
              { type: "provider_turn.updated" }
            > => e.type === "provider_turn.updated",
          )!.providerTurn;

        // applyModelSelection & applyThreadTitle
        yield* session.applyModelSelection!({
          providerThread: thread,
          modelSelection: {
            instanceId: INSTANCE_ID,
            model: "kimi-code/k3-256k",
          },
        });
        yield* session.applyThreadTitle!({
          providerThread: thread,
          title: "Renamed Kimi Thread",
        });

        const serverSess = mockServer.sessions.get(nativeSessionId)!;
        assert.strictEqual(serverSess.model, "kimi-code/k3-256k");
        assert.strictEqual(serverSess.title, "Renamed Kimi Thread");

        // Send stale lower profile_revision WS frame before compactThread (same ordered WS stream) -> must NOT regress model!
        mockServer.broadcastToSession(nativeSessionId, {
          type: "agent",
          session_id: nativeSessionId,
          agent_id: "main",
          status: "idle",
          compacting: false,
          model: "kimi-code/stale-old-model",
          permission_mode: "auto",
          plan_mode: false,
          swarm_mode: false,
          tower_mode: false,
          profile_revision: 1,
        });

        // compactThread
        yield* session.compactThread!(
          makeTurnInput({
            appThread,
            providerThread: thread,
            runOrdinal: 3,
            text: "/compact keep API notes",
            model: "kimi-code/k3-256k",
            cwd: workspaceCwd,
          }),
        );
        const compactEvents = yield* collectUntil(eventQueue, (e) => e.type === "turn.terminal");
        assert.isTrue(
          compactEvents.some(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.type === "compaction" &&
              e.turnItem.beforeTokenCount === 42000 &&
              e.turnItem.afterTokenCount === 9500,
          ),
        );
        assert.isFalse(
          compactEvents.some(
            (e) =>
              e.type === "provider_session.updated" &&
              e.providerSession.model === "kimi-code/stale-old-model",
          ),
        );

        // forkThread at turn1
        const forkedThread = yield* session.forkThread({
          sourceProviderThread: thread,
          sourceProviderTurns: [turn1, turn2] as ReadonlyArray<OrchestrationV2ProviderTurn>,
          providerTurnId: turn1.id,
          targetThreadId: ThreadId.make("thread-kimi-forked"),
        });
        assert.notStrictEqual(forkedThread.nativeThreadRef?.nativeId, nativeSessionId);
        const forkReq = mockServer.requests.find(
          (r) => r.method === "POST" && r.path.endsWith(":fork"),
        );
        assert.isDefined(forkReq);
        assert.deepStrictEqual(forkReq!.body, { turn_index: 0 });

        const forkedSnapshot = yield* session.readThreadSnapshot({ providerThread: forkedThread });
        // Forked at turn_index 0 -> only turn 1's user + assistant messages (2 messages)
        assert.strictEqual(forkedSnapshot.messages.length, 2);

        // Resume original thread, rollback to keep turn1 (undo from turn2 onward)
        const resumedThread = yield* session.resumeThread({
          providerThread: thread,
        });
        const rolledBackSnapshot = yield* session.rollbackThread({
          providerThread: resumedThread,
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("cp-1"),
            appRunOrdinal: 1,
            providerTurn: turn1,
          },
          providerThreadTurns: [turn1, turn2],
        });
        const undoReq = mockServer.requests.find(
          (r) => r.method === "POST" && r.path.endsWith(":undo"),
        );
        assert.isDefined(undoReq);
        assert.strictEqual(
          (undoReq!.body as Record<string, unknown>).turn_id,
          turn2.nativeTurnRef?.nativeId,
        );
        assert.strictEqual(rolledBackSnapshot.messages.length, 2);

        // unloadThread with archive: true -> unsubscribes and calls :archive
        yield* session.unloadThread!({ providerThread: resumedThread, archive: true });
        assert.isTrue(
          mockServer.wsCommands.some(
            (c) => c.type === "unsubscribe" && c.session_id === nativeSessionId,
          ),
        );
        assert.isTrue(mockServer.sessions.get(nativeSessionId)!.archived);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("uploads image attachments via POST /api/v1/files and references file_id in prompt", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const host = yield* ProviderHost.ProviderHost;
      const workspaceCwd = yield* fs.makeTempDirectoryScoped({ prefix: "n1-kimi-att-" });
      const mockServer = yield* Effect.acquireRelease(
        Effect.promise(() => startMockKapServer(workspaceCwd)),
        (server) => Effect.promise(() => server.close()),
      );

      // Write a tiny valid PNG header into TestProviderHost's attachmentsDir
      const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
      yield* fs.writeFile(`${host.paths.attachmentsDir}/att-1`, pngBytes);

      const settings = yield* decodeKimiSettings({
        enabled: true,
        serverUrl: mockServer.origin,
        serverToken: mockServer.token,
      });
      const adapter = yield* makeKimiAdapterV2({
        instanceId: INSTANCE_ID,
        settings,
        environment: {},
      });
      const sessionScope = yield* Scope.make();
      const session = yield* adapter
        .openSession({
          threadId: THREAD_ID,
          providerSessionId: ProviderSessionId.make("psess-att"),
          modelSelection: {
            instanceId: INSTANCE_ID,
            model: "kimi-code/k3.1-pro",
          },
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: workspaceCwd,
          },
        })
        .pipe(Effect.provideService(Scope.Scope, sessionScope));

      const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* session.events.pipe(
        Stream.runForEach((event) => Queue.offer(eventQueue, event)),
        Effect.ignore,
        Effect.forkIn(sessionScope),
      );

      const thread = yield* session.ensureThread({
        threadId: THREAD_ID,
        modelSelection: {
          instanceId: INSTANCE_ID,
          model: "kimi-code/k3.1-pro",
        },
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspaceCwd,
        },
      });
      const now = yield* DateTime.now;
      const appThread = makeTestAppThread(now);
      yield* session.startTurn(
        makeTurnInput({
          appThread,
          providerThread: thread,
          runOrdinal: 1,
          text: "Describe this image",
          cwd: workspaceCwd,
          attachments: [
            {
              type: "image",
              id: "att-1",
              name: "sample.png",
              mimeType: "image/png",
              sizeBytes: pngBytes.length,
            },
          ],
        }),
      );

      yield* collectUntil(eventQueue, (e) => e.type === "turn.terminal");

      assert.isTrue(
        mockServer.requests.some((r) => r.method === "POST" && r.path === "/api/v1/files"),
      );
      const promptReq = mockServer.requests.find(
        (r) => r.method === "POST" && r.path.endsWith("/prompts"),
      );
      assert.isDefined(promptReq);
      const promptContent = (promptReq!.body as { content: ReadonlyArray<Record<string, unknown>> })
        .content;
      assert.isTrue(
        promptContent.some(
          (part) =>
            part.type === "image" &&
            (part.source as Record<string, unknown>).kind === "file" &&
            (part.source as Record<string, unknown>).file_id === "file-1",
        ),
      );

      // Clean shutdown via scope close
      yield* Scope.close(sessionScope, yield* Effect.exit(Effect.void));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it("isolates kimiContinuationIdentity by serverUrl and homeDir", () => {
    const def = kimiContinuationIdentity({});
    const homeA = kimiContinuationIdentity({ homeDir: "/tmp/kimi-a" });
    const homeB = kimiContinuationIdentity({ homeDir: "/tmp/kimi-b" });
    const srvA = kimiContinuationIdentity({ serverUrl: "http://127.0.0.1:5000/" });
    const srvASame = kimiContinuationIdentity({ serverUrl: "http://127.0.0.1:5000" });

    assert.strictEqual(def.continuationKey, "kimi:default");
    assert.notStrictEqual(homeA.continuationKey, homeB.continuationKey);
    assert.notStrictEqual(homeA.continuationKey, def.continuationKey);
    assert.strictEqual(srvA.continuationKey, srvASame.continuationKey);
    assert.notStrictEqual(srvA.continuationKey, homeA.continuationKey);
  });

  it("builds KAP interaction payloads and tool presentations cleanly", () => {
    assert.deepStrictEqual(buildKimiApprovalResponsePayload({ decision: "accept" }), {
      kind: "approval",
      decision: "approved",
      selected_label: "Allow once",
    });
    assert.deepStrictEqual(
      buildKimiApprovalResponsePayload({ decision: "decline", feedback: "unsafe" }),
      { kind: "approval", decision: "rejected", feedback: "unsafe", selected_label: "Deny" },
    );
    assert.deepStrictEqual(buildKimiApprovalResponsePayload({ decision: "cancel" }), {
      kind: "approval",
      decision: "cancelled",
      selected_label: "Cancel",
    });

    const questionReq = {
      questions: [
        {
          id: "q_0",
          question: "Pick one",
          options: [
            { id: "opt_a", label: "Alpha" },
            { id: "opt_b", label: "Beta" },
          ],
        },
        {
          id: "q_1",
          question: "Pick any",
          multi_select: true,
          options: [
            { id: "opt_x", label: "X" },
            { id: "opt_y", label: "Y" },
          ],
        },
      ],
    };

    assert.deepStrictEqual(
      buildKimiQuestionResponsePayload({
        request: questionReq,
        answers: { q_0: "Alpha" },
      }),
      {
        kind: "question",
        answers: {
          q_0: { kind: "single", option_id: "opt_a" },
          q_1: { kind: "skipped" },
        },
        method: "click",
      },
    );

    assert.deepStrictEqual(
      buildKimiQuestionResponsePayload({
        request: questionReq,
        answers: { q_0: "Custom answer", q_1: ["opt_x", "opt_y"] },
      }),
      {
        kind: "question",
        answers: {
          q_0: { kind: "other", text: "Custom answer" },
          q_1: { kind: "multi", option_ids: ["opt_x", "opt_y"] },
        },
        method: "click",
      },
    );

    assert.deepStrictEqual(
      buildKimiQuestionResponsePayload({
        request: questionReq,
        decision: "cancel",
      }),
      { kind: "question", dismissed: true },
    );

    const editPres = kimiToolPresentation({
      toolName: "WriteFile",
      input: { path: "hello.txt", content: "hi" },
      status: "completed",
    });
    assert.strictEqual(editPres.type, "file_change");
    if (editPres.type === "file_change") {
      assert.strictEqual(editPres.fileName, "hello.txt");
      assert.strictEqual(editPres.newStr, "hi");
    }

    const fetchPres = kimiToolPresentation({
      toolName: "FetchURL",
      input: { url: "https://kimi.moonshot.cn" },
      output: "Homepage text",
      status: "completed",
    });
    assert.strictEqual(fetchPres.type, "web_search");
    if (fetchPres.type === "web_search") {
      assert.strictEqual(fetchPres.patterns?.[0], "https://kimi.moonshot.cn");
      assert.strictEqual(fetchPres.results?.[0]?.url, "https://kimi.moonshot.cn");
    }
  });

  it.effect(
    "injects thread-isolated N1 MCP servers with per-thread credentials and cleans up on close",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceCwd = yield* fs.makeTempDirectoryScoped({ prefix: "kimi-mcp-iso-" });
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() => startMockKapServer(workspaceCwd)),
          (srv) => Effect.promise(() => srv.close()),
        );

        const settings = yield* decodeKimiSettings({
          enabled: true,
          serverUrl: mock.origin,
          serverToken: mock.token,
        });
        const adapter = yield* makeKimiAdapterV2({
          instanceId: INSTANCE_ID,
          settings,
          environment: {},
        });

        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const threadA = ThreadId.make("thread-kimi-lead-a");
        const threadB = ThreadId.make("thread-kimi-lead-b");
        const expectedNameA = kimiN1McpServerName(threadA);
        const expectedNameB = kimiN1McpServerName(threadB);
        assert.notStrictEqual(expectedNameA, expectedNameB);
        assert.isFalse(expectedNameA.includes("_"));
        assert.isFalse(expectedNameB.includes("_"));

        yield* mcpSessions.set({
          environmentId: "env-local" as never,
          threadId: threadA,
          providerSessionId: "prov-sess-a",
          providerInstanceId: INSTANCE_ID,
          endpoint: "http://127.0.0.1:4321/mcp/thread-a",
          authorizationHeader: "Bearer token-thread-a",
          browserToolsAvailable: false,
        });
        yield* mcpSessions.set({
          environmentId: "env-local" as never,
          threadId: threadB,
          providerSessionId: "prov-sess-b",
          providerInstanceId: INSTANCE_ID,
          endpoint: "http://127.0.0.1:4321/mcp/thread-b",
          authorizationHeader: "Bearer token-thread-b",
          browserToolsAvailable: false,
        });

        const scopeA = yield* Scope.make();
        const scopeB = yield* Scope.make();
        const now = yield* DateTime.now;
        const selection = {
          instanceId: INSTANCE_ID,
          model: "kimi-code/k3.1-pro",
        };
        const runtimePolicy = {
          cwd: workspaceCwd,
          runtimeMode: "auto" as const,
          interactionMode: "default" as const,
        };

        const sessionA = yield* adapter
          .openSession({
            providerSessionId: ProviderSessionId.make("prov-sess-a"),
            threadId: threadA,
            modelSelection: selection,
            runtimePolicy,
          })
          .pipe(Effect.provideService(Scope.Scope, scopeA));
        const providerThreadA = yield* sessionA.ensureThread({
          threadId: threadA,
          modelSelection: selection,
          runtimePolicy,
        });

        const sessionB = yield* adapter
          .openSession({
            providerSessionId: ProviderSessionId.make("prov-sess-b"),
            threadId: threadB,
            modelSelection: selection,
            runtimePolicy,
          })
          .pipe(Effect.provideService(Scope.Scope, scopeB));
        yield* sessionB.ensureThread({
          threadId: threadB,
          modelSelection: selection,
          runtimePolicy,
        });

        // Both threads must have distinct registered MCP server entries with isolated credentials.
        assert.deepStrictEqual(mock.mcpServers.get(expectedNameA), {
          transport: "http",
          url: "http://127.0.0.1:4321/mcp/thread-a",
          headers: { Authorization: "Bearer token-thread-a" },
          enabled: true,
        });
        assert.deepStrictEqual(mock.mcpServers.get(expectedNameB), {
          transport: "http",
          url: "http://127.0.0.1:4321/mcp/thread-b",
          headers: { Authorization: "Bearer token-thread-b" },
          enabled: true,
        });

        // Verify startTurn injects N1 orchestration instructions when MCP is active.
        yield* sessionA.startTurn({
          threadId: threadA,
          appThread: { ...makeTestAppThread(now), id: threadA },
          providerThread: providerThreadA,
          runId: RunId.make("run-mcp-a"),
          runOrdinal: 1,
          attemptId: RunAttemptId.make("attempt-mcp-a"),
          rootNodeId: NodeId.make("node-mcp-a"),
          providerTurnOrdinal: 1,
          modelSelection: selection,
          runtimePolicy,
          message: {
            messageId: MessageId.make("msg-mcp-a"),
            text: "Coordinate work",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        const promptReq = mock.requests.find(
          (req) => req.method === "POST" && req.path.endsWith("/prompts"),
        );
        const promptText = extractPromptText(
          (promptReq?.body as { content?: unknown } | undefined)?.content,
        );
        assert.include(promptText, "N1 Code");

        // Closing sessionA deletes only threadA's MCP server; threadB stays untouched.
        yield* Scope.close(scopeA, Exit.void);
        assert.isUndefined(mock.mcpServers.get(expectedNameA));
        assert.isDefined(mock.mcpServers.get(expectedNameB));

        // Closing sessionB deletes threadB's MCP server as well.
        yield* Scope.close(scopeB, Exit.void);
        assert.isUndefined(mock.mcpServers.get(expectedNameB));
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "re-injects orchestration instructions after transient MCP sync failure and after /compact",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceCwd = yield* fs.makeTempDirectoryScoped({ prefix: "kimi-mcp-recover-" });
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() => startMockKapServer(workspaceCwd)),
          (srv) => Effect.promise(() => srv.close()),
        );
        // Simulate transient MCP registration failure on ensureThread and turn 1.
        mock.setFailMcpUpsert(true);

        const settings = yield* decodeKimiSettings({
          enabled: true,
          serverUrl: mock.origin,
          serverToken: mock.token,
        });
        const adapter = yield* makeKimiAdapterV2({
          instanceId: INSTANCE_ID,
          settings,
          environment: {},
        });

        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const threadId = ThreadId.make("thread-kimi-mcp-recovery");
        yield* mcpSessions.set({
          environmentId: "env-local" as never,
          threadId,
          providerSessionId: "prov-sess-recover",
          providerInstanceId: INSTANCE_ID,
          endpoint: "http://127.0.0.1:4321/mcp/recover",
          authorizationHeader: "Bearer token-recover",
          browserToolsAvailable: false,
        });

        const now = yield* DateTime.now;
        const appThread = { ...makeTestAppThread(now), id: threadId };
        const selection = { instanceId: INSTANCE_ID, model: "kimi-code/k3.1-pro" };
        const runtimePolicy = {
          cwd: workspaceCwd,
          runtimeMode: "auto" as const,
          interactionMode: "default" as const,
        };

        const session = yield* adapter.openSession({
          providerSessionId: ProviderSessionId.make("prov-sess-recover"),
          threadId,
          modelSelection: selection,
          runtimePolicy,
        });
        assert.strictEqual(session.providerSession.capabilities.tools.supportsMcpTools, false);
        assert.deepStrictEqual(session.providerSession.capabilities.orchestration, {
          canRunAsWorker: true,
          canLeadOrchestration: false,
          mcpReady: false,
          degradedReason: "mcp_unavailable",
        });
        const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(eventQueue, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection: selection,
          runtimePolicy,
        });

        const turnInput = (runOrdinal: number, text: string) => ({
          ...makeTurnInput({
            appThread,
            providerThread,
            runOrdinal,
            text,
            cwd: workspaceCwd,
          }),
          threadId,
        });

        // Turn 1: MCP sync still failing -> runtime instructions sent, orchestration prompt omitted, capabilities degraded.
        yield* session.startTurn(turnInput(1, "First turn while MCP is down"));
        yield* collectUntil(eventQueue, (e) => e.type === "turn.terminal");
        assert.strictEqual(session.providerSession.capabilities.tools.supportsMcpTools, false);
        assert.deepStrictEqual(session.providerSession.capabilities.orchestration, {
          canRunAsWorker: true,
          canLeadOrchestration: false,
          mcpReady: false,
          degradedReason: "mcp_unavailable",
        });

        const promptRequests = () =>
          mock.requests.filter((req) => req.method === "POST" && req.path.endsWith("/prompts"));
        const turn1Prompt = extractPromptText(
          (promptRequests()[0]?.body as { content?: unknown } | undefined)?.content,
        );
        assert.include(turn1Prompt, "<runtime_info>");
        assert.notInclude(turn1Prompt, "## N1 Code orchestration");

        // Turn 2: MCP recovers -> live providerSession capabilities update & orchestration prompt is injected.
        mock.setFailMcpUpsert(false);
        yield* session.startTurn(turnInput(2, "Second turn after MCP recovers"));
        const turn2Events = yield* collectUntil(eventQueue, (e) => e.type === "turn.terminal");
        assert.strictEqual(session.providerSession.capabilities.tools.supportsMcpTools, true);
        assert.deepStrictEqual(session.providerSession.capabilities.orchestration, {
          canRunAsWorker: true,
          canLeadOrchestration: true,
          mcpReady: true,
          degradedReason: null,
        });
        assert.isTrue(
          turn2Events.some(
            (event) =>
              event.type === "provider_session.updated" &&
              event.providerSession.capabilities.orchestration?.mcpReady === true,
          ),
        );

        const turn2Prompt = extractPromptText(
          (promptRequests()[1]?.body as { content?: unknown } | undefined)?.content,
        );
        assert.notInclude(turn2Prompt, "<runtime_info>");
        assert.include(turn2Prompt, "## N1 Code orchestration");

        // Turn 3: Steady state -> neither runtime nor orchestration instructions duplicated.
        yield* session.startTurn(turnInput(3, "Third turn steady state"));
        yield* collectUntil(eventQueue, (e) => e.type === "turn.terminal");
        const turn3Prompt = extractPromptText(
          (promptRequests()[2]?.body as { content?: unknown } | undefined)?.content,
        );
        assert.notInclude(turn3Prompt, "<runtime_info>");
        assert.notInclude(turn3Prompt, "## N1 Code orchestration");

        // Run /compact -> resets instruction flags so the next turn re-injects both.
        yield* session.compactThread!(turnInput(4, "/compact keep essential state"));
        yield* collectUntil(eventQueue, (e) => e.type === "turn.terminal");

        // Turn 5 (post-compact): both runtime and orchestration instructions are re-injected.
        yield* session.startTurn(turnInput(5, "Post-compact turn"));
        yield* collectUntil(eventQueue, (e) => e.type === "turn.terminal");
        const postCompactPrompt = extractPromptText(
          (promptRequests()[3]?.body as { content?: unknown } | undefined)?.content,
        );
        assert.include(postCompactPrompt, "<runtime_info>");
        assert.include(postCompactPrompt, "## N1 Code orchestration");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "assigns distinct Kimi MCP server names to colliding user server names like my_db and my-db",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceCwd = yield* fs.makeTempDirectoryScoped({ prefix: "kimi-mcp-collision-" });
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() => startMockKapServer(workspaceCwd)),
          (srv) => Effect.promise(() => srv.close()),
        );
        const settings = yield* decodeKimiSettings({
          enabled: true,
          serverUrl: mock.origin,
          serverToken: mock.token,
        });
        const adapter = yield* makeKimiAdapterV2({
          instanceId: INSTANCE_ID,
          settings,
          environment: {},
        });

        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const threadId = ThreadId.make("thread-kimi-user-mcp-collision");
        const threadServerName = kimiN1McpServerName(threadId);
        const underscoreKey = kimiUserMcpServerName(threadServerName, "my_db");
        const hyphenKey = kimiUserMcpServerName(threadServerName, "my-db");
        assert.notStrictEqual(underscoreKey, hyphenKey);

        yield* mcpSessions.set({
          environmentId: "env-local" as never,
          threadId,
          providerSessionId: "prov-sess-collision",
          providerInstanceId: INSTANCE_ID,
          endpoint: "http://127.0.0.1:4321/mcp/collision",
          authorizationHeader: "Bearer token-collision",
          browserToolsAvailable: false,
          tools: {
            servers: [
              {
                name: McpServerName.make("my_db"),
                transport: {
                  type: "http",
                  url: "http://127.0.0.1:5001/mcp",
                  headers: [],
                },
              },
              {
                name: McpServerName.make("my-db"),
                transport: {
                  type: "http",
                  url: "http://127.0.0.1:5002/mcp",
                  headers: [],
                },
              },
            ],
            disabledSkills: [],
            fingerprint: "fp-collision-1",
          },
        });

        const selection = { instanceId: INSTANCE_ID, model: "kimi-code/k3.1-pro" };
        const runtimePolicy = {
          cwd: workspaceCwd,
          runtimeMode: "auto" as const,
          interactionMode: "default" as const,
        };

        const session = yield* adapter.openSession({
          providerSessionId: ProviderSessionId.make("prov-sess-collision"),
          threadId,
          modelSelection: selection,
          runtimePolicy,
        });
        yield* session.ensureThread({
          threadId,
          modelSelection: selection,
          runtimePolicy,
        });

        assert.deepStrictEqual(mock.mcpServers.get(underscoreKey), {
          transport: "http",
          url: "http://127.0.0.1:5001/mcp",
          enabled: true,
        });
        assert.deepStrictEqual(mock.mcpServers.get(hyphenKey), {
          transport: "http",
          url: "http://127.0.0.1:5002/mcp",
          enabled: true,
        });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "degrades live session capabilities to mcp_unavailable and skips MCP registration when server meta disables MCP",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceCwd = yield* fs.makeTempDirectoryScoped({ prefix: "kimi-mcp-disabled-" });
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() => startMockKapServer(workspaceCwd)),
          (srv) => Effect.promise(() => srv.close()),
        );
        mock.setMetaMcpSupported(false);

        const settings = yield* decodeKimiSettings({
          enabled: true,
          serverUrl: mock.origin,
          serverToken: mock.token,
        });
        const adapter = yield* makeKimiAdapterV2({
          instanceId: INSTANCE_ID,
          settings,
          environment: {},
        });

        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const threadId = ThreadId.make("thread-kimi-meta-no-mcp");
        yield* mcpSessions.set({
          environmentId: "env-local" as never,
          threadId,
          providerSessionId: "prov-sess-no-mcp",
          providerInstanceId: INSTANCE_ID,
          endpoint: "http://127.0.0.1:4321/mcp/no-mcp",
          authorizationHeader: "Bearer token-no-mcp",
          browserToolsAvailable: false,
        });

        const now = yield* DateTime.now;
        const appThread = { ...makeTestAppThread(now), id: threadId };
        const selection = { instanceId: INSTANCE_ID, model: "kimi-code/k3.1-pro" };
        const runtimePolicy = {
          cwd: workspaceCwd,
          runtimeMode: "auto" as const,
          interactionMode: "default" as const,
        };

        const session = yield* adapter.openSession({
          providerSessionId: ProviderSessionId.make("prov-sess-no-mcp"),
          threadId,
          modelSelection: selection,
          runtimePolicy,
        });
        assert.strictEqual(session.providerSession.capabilities.tools.supportsMcpTools, false);
        assert.deepStrictEqual(session.providerSession.capabilities.orchestration, {
          canRunAsWorker: true,
          canLeadOrchestration: false,
          mcpReady: false,
          degradedReason: "mcp_unavailable",
        });

        const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(eventQueue, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection: selection,
          runtimePolicy,
        });
        yield* session.startTurn({
          ...makeTurnInput({
            appThread,
            providerThread,
            runOrdinal: 1,
            text: "Run without MCP",
            cwd: workspaceCwd,
          }),
          threadId,
        });
        yield* collectUntil(eventQueue, (e) => e.type === "turn.terminal");

        assert.strictEqual(mock.mcpServers.size, 0);
        const promptReq = mock.requests.find(
          (req) => req.method === "POST" && req.path.endsWith("/prompts"),
        );
        const promptText = extractPromptText(
          (promptReq?.body as { content?: unknown } | undefined)?.content,
        );
        assert.notInclude(promptText, "## N1 Code orchestration");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
