// @effect-diagnostics-next-line nodeBuiltinImport:off - Mock local KAP HTTP server in unit tests.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@n1code/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { KimiSettings } from "../settings.ts";
import { checkKimiProviderStatus, makePendingKimiProvider } from "./status.ts";
import { makeKimiTextGeneration } from "./textGeneration.ts";

const encoder = new TextEncoder();

const BASE_SETTINGS: KimiSettings = {
  enabled: true,
  binaryPath: "",
  homeDir: "",
  serverUrl: "",
  serverToken: "",
  launchArgs: "",
  customModels: [],
};

const BROKEN_ADVISORY = {
  status: "broken",
  message: null,
  recommendedVersion: null,
  recommendedRange: ">=3.0.0",
} as const;

function processHandle(input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}) {
  const bytes = (value: string | undefined) =>
    value === undefined || value.length === 0
      ? Stream.empty
      : Stream.succeed(encoder.encode(value));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_101),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
    exitStatus: Effect.succeed({
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(input.exitCode ?? 0),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: bytes(input.stdout),
    stderr: bytes(input.stderr),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

describe("makePendingKimiProvider", () => {
  it.effect("builds disabled and pending drafts cleanly", () =>
    Effect.gen(function* () {
      const disabled = yield* makePendingKimiProvider({ ...BASE_SETTINGS, enabled: false });
      assert.strictEqual(disabled.status, "disabled");
      assert.strictEqual(disabled.installed, false);
      assert.strictEqual(disabled.message?.includes("N1 Code"), true);

      const pending = yield* makePendingKimiProvider(BASE_SETTINGS);
      assert.strictEqual(pending.status, "warning");
      assert.strictEqual(pending.installed, true);
      assert.strictEqual(pending.displayName, "Kimi Code");
      assert.deepStrictEqual(pending.supportedRuntimeModes, [
        "approval-required",
        "auto-accept-edits",
        "full-access",
      ]);
    }),
  );
});

describe("checkKimiProviderStatus", () => {
  it.effect("reports missing binary cleanly when kimi is not installed", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
            pathOrDescriptor: "kimi",
          }),
        ),
      );
      const draft = yield* checkKimiProviderStatus(BASE_SETTINGS, {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.strictEqual(draft.installed, false);
      assert.strictEqual(draft.status, "error");
      assert.strictEqual(draft.message?.includes("not installed"), true);
    }),
  );

  it.effect("respects broken version compatibility advisory and rejects reserved launchArgs", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(processHandle({ stdout: "2.9.0\n", exitCode: 0 })),
      );

      const brokenDraft = yield* checkKimiProviderStatus(BASE_SETTINGS, {}, undefined, () =>
        Effect.succeed(BROKEN_ADVISORY),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      assert.strictEqual(brokenDraft.status, "error");
      assert.strictEqual(brokenDraft.version, "2.9.0");

      const badArgsDraft = yield* checkKimiProviderStatus(
        { ...BASE_SETTINGS, launchArgs: "--port 9999" },
        {},
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      assert.strictEqual(badArgsDraft.status, "error");
      assert.strictEqual(badArgsDraft.message?.includes("--port"), true);
    }),
  );

  it.effect(
    "probes auth, userinfo, usageLimits (limit5h & limit7d), models, and skills via real local mock kimi binary",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-kimi-status-test-" });
        const mockBin = pathService.join(tempDir, "mock-kimi.mjs");

        const script = `#!/usr/bin/env node
import http from "node:http";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("2.9.0\\n");
  process.exit(0);
}
if (args[0] === "web") {
  const token = "probe-tok";
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    const env = (data) => JSON.stringify({ code: 0, msg: "success", data, request_id: "r1" });
    if (req.url === "/api/v1/meta") {
      res.end(env({
        kimi_agent_protocol_version: "1.0.0",
        server_version: "2.9.0",
        product: "kimi-code-cli",
        capabilities: {
          websocket: true, file_upload: true, fs_query: true, mcp: true,
          tasks: true, interactions_list: true, session_wait: true,
          agent_close: true, session_continue: true,
        },
      }));
      return;
    }
    if (req.url === "/api/v1/auth") {
      res.end(env({
        models_ready: true,
        providers_count: 1,
        managed_provider: { name: "managed:kimi-code", status: "authenticated" },
      }));
      return;
    }
    if (req.url === "/api/v1/oauth/userinfo") {
      res.end(env({
        kind: "ok",
        userInfo: {
          userId: "u1", nickname: "LyaQanYi", status: "USER_STATUS_NORMAL",
          region: "REGION_CN", userLevel: 15, userLevelName: "Andante",
          domain: 0, domainName: "",
        },
      }));
      return;
    }
    if (req.url === "/api/v1/oauth/usage") {
      res.end(env({
        kind: "ok",
        quota: {
          usages: {
            limit5h: { usedRatio: 0.35, resetAt: "2026-12-08T08:57:45Z" },
            limit7d: { usedRatio: 0.12, resetAt: "2026-12-15T03:57:45Z" },
          },
          extraUsage: null,
        },
      }));
      return;
    }
    if (req.url === "/api/v1/config") {
      res.end(env({
        default_model: "kimi-code/k3.1-pro",
        providers: { "managed:kimi-code": { type: "kimi", has_api_key: true } },
      }));
      return;
    }
    if (req.url === "/api/v1/models") {
      res.end(env({
        items: [
          {
            provider: "managed:kimi-code",
            model: "kimi-code/k3.1-pro",
            display_name: "K3.1 Pro",
            max_context_size: 1048576,
            capabilities: ["thinking", "always_thinking", "tool_use"],
            support_efforts: ["low", "high", "max"],
            default_effort: "high",
          },
          {
            provider: "managed:kimi-code",
            model: "kimi-code/k3-256k",
            display_name: "K3-256k",
            max_context_size: 262144,
            capabilities: ["thinking", "always_thinking", "tool_use"],
            support_efforts: ["low", "high", "max"],
            default_effort: "high",
          },
        ],
      }));
      return;
    }
    if (req.url === "/api/v1/workspaces") {
      res.end(env({
        items: [{
          id: "wm_12345678-1234-1234-1234-123456789abc",
          root: ${JSON.stringify(tempDir)},
          name: "probe",
          kind: "managed",
          additional_dirs: [],
          session_count: 0,
        }],
      }));
      return;
    }
    if (req.url === "/api/v1/workspaces/wm_12345678-1234-1234-1234-123456789abc/skills") {
      res.end(env({
        skills: [{
          name: "deploy",
          description: "Deploy service",
          path: "/tmp/deploy/SKILL.md",
          source: "project",
        }],
      }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/v1/shutdown") {
      res.end(env({ ok: true }));
      setTimeout(() => server.close(() => process.exit(0)), 10);
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ code: 40401, msg: "not found", data: null, request_id: "r404" }));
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
}
`;
        yield* fs.writeFileString(mockBin, script);
        yield* fs.chmod(mockBin, 0o755);

        const draft = yield* checkKimiProviderStatus(
          { ...BASE_SETTINGS, binaryPath: mockBin },
          process.env,
          tempDir,
        );
        assert.strictEqual(draft.installed, true);
        assert.strictEqual(draft.version, "2.9.0");
        assert.strictEqual(draft.status, "ready");
        assert.strictEqual(draft.auth.status, "authenticated");
        assert.strictEqual(draft.auth.label, "LyaQanYi");
        assert.strictEqual(draft.auth.type, "Andante");
        assert.strictEqual(draft.models.length, 2);
        assert.strictEqual(draft.models[0]?.slug, "kimi-code/k3.1-pro");
        assert.strictEqual(draft.models[0]?.isDefault, true);
        assert.strictEqual(draft.skills.length, 1);
        assert.strictEqual(draft.skills[0]?.name, "deploy");
        assert.strictEqual(draft.usageLimits?.windows.length, 2);
        assert.strictEqual(draft.usageLimits?.windows[0]?.id, "kimi_5h");
        assert.strictEqual(draft.usageLimits?.windows[0]?.usedPercent, 35);
        assert.strictEqual(draft.usageLimits?.windows[1]?.id, "kimi_7d");
        assert.strictEqual(draft.usageLimits?.windows[1]?.usedPercent, 12);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("falls back cleanly to `kimi provider list --json` when KAP server probe fails", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make((command) => {
        const args = ChildProcess.isStandardCommand(command) ? [...command.args] : [];
        if (args[0] === "--version") {
          return Effect.succeed(processHandle({ stdout: "2.9.0\n", exitCode: 0 }));
        }
        if (args[0] === "web") {
          return Effect.succeed(processHandle({ stderr: "failed to bind", exitCode: 1 }));
        }
        if (args[0] === "provider" && args[1] === "list") {
          return Effect.succeed(
            processHandle({
              stdout: JSON.stringify({
                providers: { "managed:kimi-code": { type: "kimi" } },
                models: {
                  "kimi-code/k3.1-pro": {
                    provider: "managed:kimi-code",
                    model: "k3.1-pro",
                    maxContextSize: 1_048_576,
                    displayName: "K3.1 Pro",
                    supportEfforts: ["low", "high", "max"],
                    defaultEffort: "high",
                  },
                },
              }),
              exitCode: 0,
            }),
          );
        }
        return Effect.succeed(processHandle({ exitCode: 1 }));
      });

      const draft = yield* checkKimiProviderStatus(BASE_SETTINGS, {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.strictEqual(draft.status, "ready");
      assert.strictEqual(draft.version, "2.9.0");
      assert.strictEqual(draft.models.length, 1);
      assert.strictEqual(draft.models[0]?.slug, "kimi-code/k3.1-pro");
    }),
  );

  it.effect("handles external serverUrl authentication errors without requiring local binary", () =>
    Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const srv = NodeHttp.createServer((_req, res) => {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({ code: 40112, msg: "unauthorized", data: null, request_id: "r0" }),
            );
          });
          await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
          return srv;
        }),
        (srv) => Effect.promise(() => new Promise<void>((resolve) => srv.close(() => resolve()))),
      );
      const port = (server.address() as NodeNet.AddressInfo).port;
      const draft = yield* checkKimiProviderStatus(
        {
          ...BASE_SETTINGS,
          serverUrl: `http://127.0.0.1:${port}`,
          serverToken: "wrong-token",
        },
        {},
      ).pipe(Effect.provide(NodeServices.layer));

      assert.strictEqual(draft.status, "error");
      assert.strictEqual(draft.auth.status, "unauthenticated");
      assert.strictEqual(draft.message?.includes("rejected authentication"), true);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reports warning and unauthenticated status when managed OAuth session is expired",
    () =>
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.promise(async () => {
            const srv = NodeHttp.createServer((req, res) => {
              res.setHeader("Content-Type", "application/json");
              const env = (data: unknown) =>
                JSON.stringify({ code: 0, msg: "success", data, request_id: "r1" });
              if (req.url === "/api/v1/meta") {
                res.end(
                  env({
                    kimi_agent_protocol_version: "1.0.0",
                    server_version: "2.9.0",
                    product: "kimi-code-cli",
                    capabilities: {
                      websocket: true,
                      file_upload: true,
                      fs_query: true,
                      mcp: true,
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
              if (req.url === "/api/v1/auth") {
                res.end(
                  env({
                    models_ready: false,
                    providers_count: 1,
                    managed_provider: { name: "managed:kimi-code", status: "expired" },
                  }),
                );
                return;
              }
              if (req.url === "/api/v1/models") {
                res.end(env({ items: [] }));
                return;
              }
              if (req.url === "/api/v1/config") {
                res.end(env({ providers: {} }));
                return;
              }
              res.writeHead(404);
              res.end(
                JSON.stringify({ code: 40401, msg: "not found", data: null, request_id: "x" }),
              );
            });
            await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
            return srv;
          }),
          (srv) => Effect.promise(() => new Promise<void>((resolve) => srv.close(() => resolve()))),
        );
        const port = (server.address() as NodeNet.AddressInfo).port;
        const draft = yield* checkKimiProviderStatus(
          {
            ...BASE_SETTINGS,
            serverUrl: `http://127.0.0.1:${port}`,
          },
          {},
        ).pipe(Effect.provide(NodeServices.layer));

        assert.strictEqual(draft.status, "warning");
        assert.strictEqual(draft.auth.status, "unauthenticated");
        assert.strictEqual(draft.message?.includes("expired"), true);
      }).pipe(Effect.scoped),
  );
});

describe("makeKimiTextGeneration", () => {
  it.effect(
    "generates structured JSON via ephemeral KAP session and deletes session afterward",
    () =>
      Effect.gen(function* () {
        let deletedSessionId: string | undefined;
        let capturedAgentConfig: Record<string, unknown> | undefined;
        const server = yield* Effect.acquireRelease(
          Effect.promise(async () => {
            const srv = NodeHttp.createServer((req, res) => {
              const chunks: Buffer[] = [];
              req.on("data", (c: Buffer) => chunks.push(c));
              req.on("end", () => {
                const raw = Buffer.concat(chunks).toString("utf8");
                const body = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
                res.setHeader("Content-Type", "application/json");
                const env = (data: unknown) =>
                  JSON.stringify({ code: 0, msg: "success", data, request_id: "tg-1" });
                if (req.method === "POST" && req.url === "/api/v1/sessions") {
                  capturedAgentConfig = body["agent_config"] as Record<string, unknown> | undefined;
                  res.end(
                    env({
                      id: "ephemeral-tg-1",
                      workspace_id: "wd_tmp_111111111111",
                      cwd: "/tmp",
                      title: "N1 Code text generation",
                      activity: "idle",
                    }),
                  );
                  return;
                }
                if (
                  req.method === "POST" &&
                  req.url === "/api/v1/sessions/ephemeral-tg-1/prompts"
                ) {
                  res.end(
                    env({
                      prompt_id: String(body["prompt_id"] ?? "p1"),
                      user_message_id: "um1",
                      status: "running",
                      content: [],
                    }),
                  );
                  return;
                }
                if (req.method === "POST" && req.url === "/api/v1/sessions/ephemeral-tg-1:wait") {
                  res.end(
                    env({
                      session: {
                        id: "ephemeral-tg-1",
                        workspace_id: "wd_tmp_111111111111",
                        cwd: "/tmp",
                        title: "N1 Code text generation",
                        activity: "idle",
                        last_turn_outcome: "completed",
                      },
                      pending_interactions: [],
                      timed_out: false,
                    }),
                  );
                  return;
                }
                if (
                  req.method === "GET" &&
                  req.url?.startsWith("/api/v1/sessions/ephemeral-tg-1/agents/main/turns")
                ) {
                  res.end(
                    env({
                      turns: [
                        {
                          turn_id: "t1",
                          ordinal: 0,
                          kind: "agent",
                          status: "ended",
                          outcome: "completed",
                          steps: [],
                          items: [
                            {
                              type: "assistant_message",
                              item_id: "a1",
                              status: "ended",
                              text: '{"title":"Add Kimi KAP driver"}',
                            },
                          ],
                        },
                      ],
                      has_more: false,
                    }),
                  );
                  return;
                }
                if (req.method === "POST" && req.url === "/api/v1/sessions/ephemeral-tg-1:delete") {
                  deletedSessionId = "ephemeral-tg-1";
                  res.end(env({ deleted: true }));
                  return;
                }
                res.writeHead(404);
                res.end(
                  JSON.stringify({ code: 40401, msg: "not found", data: null, request_id: "x" }),
                );
              });
            });
            await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
            return srv;
          }),
          (srv) => Effect.promise(() => new Promise<void>((resolve) => srv.close(() => resolve()))),
        );
        const port = (server.address() as NodeNet.AddressInfo).port;
        const textGen = yield* makeKimiTextGeneration({
          ...BASE_SETTINGS,
          serverUrl: `http://127.0.0.1:${port}`,
          serverToken: "tok",
        });

        const titleResult = yield* textGen.generateThreadTitle({
          cwd: "/tmp",
          message: "Implement native Kimi KAP 1.0.0 provider driver",
          modelSelection: {
            instanceId: ProviderInstanceId.make("kimi"),
            model: "kimi-code/k3-256k",
            options: [{ id: "reasoningEffort", value: "low" }],
          },
        });
        assert.strictEqual(titleResult.title, "Add Kimi KAP driver");
        assert.strictEqual(deletedSessionId, "ephemeral-tg-1");
        assert.deepStrictEqual(capturedAgentConfig, {
          permission_mode: "manual",
          plan_mode: false,
          model: "kimi-code/k3-256k",
          thinking: "low",
        });

        // Review guide investigation is explicitly unsupported.
        const reviewExit = yield* Effect.exit(
          textGen.generateReviewGuide({
            cwd: "/tmp",
            projectCwd: "/tmp",
            number: 1,
            title: "Test PR",
            description: "",
            baseBranch: "main",
            baseCommit: "abc",
            settledReview: "",
            modelSelection: {
              instanceId: ProviderInstanceId.make("kimi"),
              model: "default",
            },
          }),
        );
        assert.strictEqual(Exit.isFailure(reviewExit), true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects pending interactions during text generation, cancels, and cleans up session",
    () =>
      Effect.gen(function* () {
        let answeredDecision: string | undefined;
        let cancelled = false;
        let deleted = false;
        const server = yield* Effect.acquireRelease(
          Effect.promise(async () => {
            const srv = NodeHttp.createServer((req, res) => {
              const chunks: Buffer[] = [];
              req.on("data", (c: Buffer) => chunks.push(c));
              req.on("end", () => {
                const raw = Buffer.concat(chunks).toString("utf8");
                const body = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
                res.setHeader("Content-Type", "application/json");
                const env = (data: unknown) =>
                  JSON.stringify({ code: 0, msg: "success", data, request_id: "tg-2" });
                if (req.method === "POST" && req.url === "/api/v1/sessions") {
                  res.end(
                    env({
                      id: "ephemeral-tg-2",
                      workspace_id: "wd_tmp_111111111111",
                      cwd: "/tmp",
                      title: "N1 Code text generation",
                      activity: "idle",
                    }),
                  );
                  return;
                }
                if (
                  req.method === "POST" &&
                  req.url === "/api/v1/sessions/ephemeral-tg-2/prompts"
                ) {
                  res.end(
                    env({
                      prompt_id: String(body["prompt_id"] ?? "p1"),
                      user_message_id: "um1",
                      status: "running",
                      content: [],
                    }),
                  );
                  return;
                }
                if (req.method === "POST" && req.url === "/api/v1/sessions/ephemeral-tg-2:wait") {
                  res.end(
                    env({
                      session: {
                        id: "ephemeral-tg-2",
                        workspace_id: "wd_tmp_111111111111",
                        cwd: "/tmp",
                        title: "N1 Code text generation",
                        activity: "turn",
                        pending_interaction: "approval",
                      },
                      pending_interactions: [
                        {
                          interaction_id: "int-deny",
                          session_id: "ephemeral-tg-2",
                          agent_id: "main",
                          kind: "approval",
                          request: {
                            tool_name: "Shell",
                            action: "run command",
                            expires_at: "2026-12-08T07:00:00Z",
                          },
                        },
                      ],
                      timed_out: false,
                    }),
                  );
                  return;
                }
                if (
                  req.method === "POST" &&
                  req.url === "/api/v1/sessions/ephemeral-tg-2/interactions/int-deny"
                ) {
                  answeredDecision = String(body["decision"]);
                  res.end(env({ outcome: "rejected" }));
                  return;
                }
                if (req.method === "POST" && req.url === "/api/v1/sessions/ephemeral-tg-2:cancel") {
                  cancelled = true;
                  res.end(env({ cancelled: true }));
                  return;
                }
                if (req.method === "POST" && req.url === "/api/v1/sessions/ephemeral-tg-2:delete") {
                  deleted = true;
                  res.end(env({ deleted: true }));
                  return;
                }
                res.writeHead(404);
                res.end(
                  JSON.stringify({ code: 40401, msg: "not found", data: null, request_id: "x" }),
                );
              });
            });
            await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
            return srv;
          }),
          (srv) => Effect.promise(() => new Promise<void>((resolve) => srv.close(() => resolve()))),
        );
        const port = (server.address() as NodeNet.AddressInfo).port;
        const textGen = yield* makeKimiTextGeneration({
          ...BASE_SETTINGS,
          serverUrl: `http://127.0.0.1:${port}`,
        });

        const exit = yield* Effect.exit(
          textGen.generateBranchName({
            cwd: "/tmp",
            message: "Fix login redirect bug",
            modelSelection: {
              instanceId: ProviderInstanceId.make("kimi"),
              model: "default",
            },
          }),
        );
        assert.strictEqual(Exit.isFailure(exit), true);
        assert.strictEqual(answeredDecision, "rejected");
        assert.strictEqual(cancelled, true);
        assert.strictEqual(deleted, true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
