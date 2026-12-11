import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@n1code/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";

import { makeZcodeAppServerClient, resolveZcodeLaunchTarget } from "./appServerClient.ts";
import { computeZcodeBuiltinRevision, makeZcodeWorkspaceRef } from "./protocol.ts";

const MOCK_APP_SERVER_SCRIPT = `#!/usr/bin/env node
const readline = require("node:readline");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let serverReqSeq = 0;
const pendingClientResponses = new Map();
let lastAccountConfig = null;

function callHost(method, params) {
  const id = "server-" + (++serverReqSeq);
  return new Promise((resolve) => {
    pendingClientResponses.set(id, resolve);
    send({ id, method, params });
  });
}

function makeSnapshot(sessionId, workspace, modelId = "GLM-5.4", mode = "build") {
  return {
    protocol: { name: "ZCode Protocol", version: 1 },
    session: {
      sessionId,
      workspace,
      title: "Mock Session",
      mode,
      status: "idle",
      model: {
        providerId: "account:bigmodel-individual-coding-plan",
        modelId,
        options: { reasoningLevel: "max" },
      },
    },
    settings: {
      model: {
        current: {
          providerId: "account:bigmodel-individual-coding-plan",
          modelId,
          options: { reasoningLevel: "max" },
        },
        available: [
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
        ],
      },
      thoughtLevel: {
        enabled: true,
        current: "max",
        defaultLevel: "max",
        available: [
          { value: "low", label: "Low" },
          { value: "high", label: "High" },
          { value: "max", label: "Max" },
        ],
      },
      mode: { current: mode },
    },
    projection: {
      sessionId,
      status: "idle",
      mode,
      turnCount: 0,
      totalTokenCount: 0,
      contextUsed: 0,
      contextWindow: 1000000,
    },
    runtime: { eventSeq: 1, pendingRequestIds: [], stateRevision: 1 },
    messages: [],
    slashCommands: [{ name: "review", description: "Review code" }],
  };
}

rl.on("line", async (raw) => {
  const line = raw.trim();
  if (!line) return;
  const msg = JSON.parse(line);

  // Real ZCode rejects "jsonrpc": "2.0" with -32600!
  if ("jsonrpc" in msg) {
    if (msg.id !== undefined) {
      send({ id: msg.id, error: { code: -32600, message: "Invalid ZCode Protocol message: unexpected jsonrpc" } });
    }
    return;
  }

  // Response from host to a server-to-client request.
  if (msg.id !== undefined && msg.method === undefined) {
    const resolver = pendingClientResponses.get(String(msg.id));
    if (resolver) {
      pendingClientResponses.delete(String(msg.id));
      resolver(msg);
    }
    return;
  }

  const { id, method, params } = msg;
  if (method === "runtime/capabilities") {
    send({
      id,
      result: {
        sessionLifecycleWorkspace: true,
        sessionWorkspaceRouting: true,
        independentPlanState: true,
      },
    });
    return;
  }

  if (method === "provider/updateAccountConfig") {
    lastAccountConfig = params;
    send({
      id,
      result: {
        receivedRevision: params.revision,
        providerCount: Object.keys(params.providers || {}).length,
        status: "received",
      },
    });
    return;
  }

  if (method === "workspace/readPresentation") {
    send({
      id,
      result: {
        workspace: params.workspace,
        mode: "build",
        slashCommands: [{ name: "deploy", description: "Deploy site", inputHint: "[env]" }],
      },
    });
    return;
  }

  if (method === "session/create") {
    // Exercise standard reverse requests during session startup!
    const prefs = await callHost("session/requestRuntimePreferences", { sessionId: "sess-1" });
    const lang = await callHost("session/readReplyLanguage", { sessionId: "sess-1" });
    const cipher = await callHost("interaction/requestCredentialCipher", { requestId: "c-1" });
    const mcp = await callHost("interaction/requestOfficialMcpAuthHeaders", { server: "zcode" });
    if (!prefs.result || lang.result?.language !== null || cipher.result?.result?.ok !== false || !mcp.error) {
      send({ id, error: { code: -32000, message: "Reverse startup handshake check failed" } });
      return;
    }
    send({ id, result: makeSnapshot("sess-1", params.workspace) });
    return;
  }

  if (method === "session/subscribe") {
    send({
      id,
      result: { sessionId: params.sessionId, eventSeq: 1, events: [] },
    });
    return;
  }

  if (method === "session/send") {
    if (params.content === "crash_now") {
      process.exit(42);
    }
    if (params.content === "ask_all") {
      send({ id, result: { accepted: true, sessionId: params.sessionId, stateRevision: 2 } });
      const permResp = await callHost("interaction/requestPermission", {
        requestId: "perm-1",
        sessionId: params.sessionId,
        toolCallId: "tc-1",
        toolName: "Bash",
        reason: "Run echo",
        riskLevel: "low",
        input: { command: "echo ok" },
        options: [{ optionId: "allowOnce", kind: "allow_once", name: "Allow once", response: { decision: "allow" } }],
      });
      const inputResp = await callHost("interaction/requestUserInput", {
        requestId: "ui-1",
        sessionId: params.sessionId,
        prompt: "Proceed?",
        questions: [{ question: "Confirm?", header: "Confirm", options: [{ value: "yes", label: "Yes" }] }],
      });
      const hdrResp = await callHost("interaction/requestProviderRuntimeHeaders", {
        requestId: "hdr-1",
        sessionId: params.sessionId,
        providerId: "account:bigmodel-individual-coding-plan",
        accountAccess: { type: "zhipu-account", accountType: "bigmodel", entitled: true },
        reason: "turn",
      });
      send({
        method: "session/event",
        params: {
          eventId: "ev-1",
          sessionId: params.sessionId,
          seq: 2,
          type: "turn.completed",
          payload: {
            response: JSON.stringify({
              perm: permResp.result,
              input: inputResp.result,
              headersApplied: hdrResp.result?.headersApplied,
              hasApiKey: Boolean(hdrResp.result?.requestAuth?.apiKey),
              accountRev: lastAccountConfig?.basedOnZCodeBuiltinRevision,
            }),
            tokenCount: 10,
            toolCallCount: 1,
            duration: 50,
            resultType: "success",
          },
        },
      });
      return;
    }
    send({ id, result: { accepted: true, sessionId: params.sessionId, stateRevision: 2 } });
    return;
  }

  if (method === "session/setModel") {
    if (params.model?.modelId === "hang") {
      return;
    }
    if (!params.model?.options?.reasoningLevel) {
      send({ id, error: { code: -32603, message: "invalid_model_request: Reasoning level is required" } });
      return;
    }
    send({ id, result: makeSnapshot(params.sessionId, { workspacePath: "/tmp", workspaceKey: "/tmp" }, params.model.modelId) });
    return;
  }

  if (method === "session/setMode") {
    send({ id, result: makeSnapshot(params.sessionId, { workspacePath: "/tmp", workspaceKey: "/tmp" }, "GLM-5.4", params.mode) });
    return;
  }

  if (method === "session/close") {
    send({ id, result: { closed: true } });
    return;
  }

  if (method === "workspace/generateText") {
    send({
      id,
      result: {
        text: JSON.stringify({ title: "Mock generated title" }),
        selection: params.selection,
        finishReason: "stop",
      },
    });
    return;
  }

  send({ id, error: { code: -32601, message: "Method not found: " + method } });
});

rl.on("close", () => {
  process.exit(0);
});
`;

const makeFakeZcodeBundle = Effect.fn("test.makeFakeZcodeBundle")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "n1-zcode-bundle-" });
  const resourcesDir = path.join(root, "ZCode.app", "Contents", "Resources");
  const glmDir = path.join(resourcesDir, "glm");
  const providerConfigDir = path.join(resourcesDir, "config", "provider");
  const macOsDir = path.join(root, "ZCode.app", "Contents", "MacOS");
  yield* fs.makeDirectory(glmDir, { recursive: true });
  yield* fs.makeDirectory(providerConfigDir, { recursive: true });
  yield* fs.makeDirectory(macOsDir, { recursive: true });

  const scriptPath = path.join(glmDir, "zcode.cjs");
  const builtinPath = path.join(providerConfigDir, "zcode-builtin.json");
  const electronPath = path.join(macOsDir, "ZCode");

  yield* fs.writeFileString(scriptPath, MOCK_APP_SERVER_SCRIPT);
  yield* fs.chmod(scriptPath, 0o755);
  yield* fs.writeFileString(builtinPath, JSON.stringify({ revision: 47, providers: {} }));
  yield* fs.writeFileString(electronPath, "#!/bin/sh\nexit 0\n");
  yield* fs.chmod(electronPath, 0o755);

  return { root, scriptPath, builtinPath, electronPath };
});

describe("ZcodeAppServerClient (real Node child mock app-server)", () => {
  it.effect(
    "resolves .cjs bundle target, builtin config env overrides, and Electron fallback",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, scriptPath, builtinPath, electronPath } = yield* makeFakeZcodeBundle();

        // With host node on PATH:
        const targetWithNode = yield* resolveZcodeLaunchTarget(
          { binaryPath: scriptPath },
          { ...process.env },
          root,
        );
        assert.deepEqual(targetWithNode.prefixArgs, [scriptPath]);
        assert.equal(targetWithNode.builtinConfigPath, builtinPath);
        assert.equal(
          targetWithNode.envOverrides["ZCODE_BUILTIN_PROVIDER_CONFIG_FILE"],
          builtinPath,
        );
        assert.equal(
          targetWithNode.envOverrides["ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE"],
          builtinPath,
        );
        assert.equal(
          targetWithNode.envOverrides["ZCODE_PERSONAL_PROVIDER_CONFIG_FILE"],
          path.join(root, ".zcode", "v2", "provider_config.json"),
        );

        // Without node on PATH -> falls back to bundled Electron with ELECTRON_RUN_AS_NODE=1:
        const targetElectron = yield* resolveZcodeLaunchTarget(
          { binaryPath: scriptPath },
          { PATH: "" },
          root,
        );
        assert.equal(targetElectron.command, electronPath);
        assert.equal(targetElectron.envOverrides["ELECTRON_RUN_AS_NODE"], "1");

        // When Desktop `app.asar` exists alongside `glm/zcode.cjs`, prefer bundled Electron even
        // with host node on PATH and attach the ESM `@napi-rs/keyring` resolve hook:
        const fs = yield* FileSystem.FileSystem;
        const appAsarPath = path.join(root, "ZCode.app", "Contents", "Resources", "app.asar");
        yield* fs.writeFileString(appAsarPath, "mock-asar");
        const targetAsarElectron = yield* resolveZcodeLaunchTarget(
          { binaryPath: scriptPath },
          { ...process.env },
          root,
        );
        assert.equal(targetAsarElectron.command, electronPath);
        assert.equal(targetAsarElectron.envOverrides["ELECTRON_RUN_AS_NODE"], "1");
        assert.equal(targetAsarElectron.prefixArgs[0], "--import");
        assert.equal(
          decodeURIComponent(targetAsarElectron.prefixArgs[1] ?? "").includes("@napi-rs/keyring"),
          true,
        );
        assert.equal(targetAsarElectron.prefixArgs[2], scriptPath);
        assert.equal(
          targetAsarElectron.envOverrides["NODE_PATH"]?.includes(
            path.join(appAsarPath, "node_modules"),
          ),
          true,
        );

        // On macOS, prefer `ZCode Helper.app` (LSUIElement=1) over `MacOS/ZCode` to avoid Dock icons:
        const helperDir = path.join(
          root,
          "ZCode.app",
          "Contents",
          "Frameworks",
          "ZCode Helper.app",
          "Contents",
          "MacOS",
        );
        const helperPath = path.join(helperDir, "ZCode Helper");
        yield* fs.makeDirectory(helperDir, { recursive: true });
        yield* fs.writeFileString(helperPath, "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(helperPath, 0o755);
        const targetHelperElectron = yield* resolveZcodeLaunchTarget(
          { binaryPath: scriptPath },
          { ...process.env },
          root,
        );
        const platform = yield* HostProcess.Platform;
        if (platform === "darwin") {
          assert.equal(targetHelperElectron.command, helperPath);
          assert.equal(targetHelperElectron.envOverrides["ELECTRON_RUN_AS_NODE"], "1");
          assert.equal(targetHelperElectron.prefixArgs[0], "--import");
        }
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provide(NodeServices.layer),
      ),
  );

  it.live(
    "performs strict no-jsonrpc handshake, pushes account revision, handles reverse requests, and exits 0 on stdin EOF",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, scriptPath, builtinPath } = yield* makeFakeZcodeBundle();

        const client = yield* makeZcodeAppServerClient({
          settings: { binaryPath: scriptPath, launchArgs: "" },
          env: { ...process.env, BIGMODEL_API_KEY: "test-bm-key" },
          cwd: root,
          homeDirectory: root,
          handlers: {
            onPermissionRequest: (req) =>
              Effect.succeed({
                decision: req.toolName === "Bash" ? "allow" : "deny",
              }),
            onUserInputRequest: () =>
              Effect.succeed({
                action: "accept",
                content: { answers: { Confirm: "yes" } },
              }),
          },
        });

        assert.equal(client.capabilities.independentPlanState, true);
        assert.equal(
          client.authContext.basedOnZCodeBuiltinRevision,
          computeZcodeBuiltinRevision(47, path.resolve(builtinPath)),
        );

        const workspace = makeZcodeWorkspaceRef(root);
        const presentation = yield* client.readWorkspacePresentation(workspace);
        assert.equal(presentation.slashCommands[0]?.name, "deploy");

        const snap = yield* client.createSession({ workspace, persistence: "deferred" });
        assert.equal(snap.session.sessionId, "sess-1");
        assert.equal(snap.settings.model.available[0]?.ref.modelId, "GLM-5.4");

        const sessionQueue = yield* client.registerSessionQueue(snap.session.sessionId);
        const sub = yield* client.subscribeSession({
          sessionId: snap.session.sessionId,
          deliveryKind: "desktop-continuous",
        });
        assert.equal(sub.sessionId, "sess-1");

        // Send prompt that triggers permission, userInput, and runtimeHeaders reverse requests.
        const sendRes = yield* client.sendSessionMessage({
          sessionId: snap.session.sessionId,
          content: "ask_all",
        });
        assert.equal(sendRes.accepted, true);

        const notif = yield* Queue.take(sessionQueue);
        assert.equal(notif.method, "session/event");
        const params = notif.params as { readonly payload?: { readonly response?: string } };
        const parsed = JSON.parse(params.payload?.response ?? "{}") as {
          readonly perm?: { readonly decision?: string };
          readonly input?: { readonly action?: string };
          readonly headersApplied?: boolean;
          readonly hasApiKey?: boolean;
          readonly accountRev?: string;
        };
        assert.equal(parsed.perm?.decision, "allow");
        assert.equal(parsed.input?.action, "accept");
        assert.equal(parsed.headersApplied, true);
        assert.equal(parsed.hasApiKey, true);
        assert.equal(parsed.accountRev, computeZcodeBuiltinRevision(47, path.resolve(builtinPath)));

        // Generate text in-process.
        const gen = yield* client.generateText({
          workspace,
          selection: {
            providerId: "account:bigmodel-individual-coding-plan",
            modelId: "GLM-5.3-Flash",
            options: { reasoningLevel: "max" },
          },
          prompt: "title",
          querySource: "n1-text-generation",
        });
        assert.include(gen.text, "Mock generated title");

        yield* client.closeSession(snap.session.sessionId, "deferred");
        yield* client.shutdown();
        const exitCode = yield* client.exited;
        assert.equal(exitCode, 0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("surfaces RPC errors, request timeouts, and abrupt process crashes cleanly", () =>
    Effect.gen(function* () {
      const { root, scriptPath } = yield* makeFakeZcodeBundle();
      const scope = yield* Scope.make();
      try {
        const client = yield* makeZcodeAppServerClient({
          settings: { binaryPath: scriptPath, launchArgs: "" },
          env: { ...process.env },
          cwd: root,
          homeDirectory: root,
        }).pipe(Scope.provide(scope));

        const workspace = makeZcodeWorkspaceRef(root);
        const snap = yield* client.createSession({ workspace, persistence: "deferred" });

        // Missing reasoningLevel -> server returns -32603 error.
        const errExit = yield* client
          .setSessionModel({
            sessionId: snap.session.sessionId,
            model: { providerId: "account:bigmodel-individual-coding-plan", modelId: "GLM-5.4" },
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(errExit));

        // Hanging request -> timeout error.
        const timeoutExit = yield* client
          .setSessionModel(
            {
              sessionId: snap.session.sessionId,
              model: {
                providerId: "account:bigmodel-individual-coding-plan",
                modelId: "hang",
                options: { reasoningLevel: "max" },
              },
            },
            150,
          )
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(timeoutExit));

        // Abrupt crash -> exit code 42.
        const sessionQueue = yield* client.registerSessionQueue(snap.session.sessionId);
        yield* client
          .sendSessionMessage({ sessionId: snap.session.sessionId, content: "crash_now" })
          .pipe(Effect.exit);
        const queueExit = yield* Queue.take(sessionQueue).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(queueExit));
        const exitCode = yield* client.exited;
        assert.equal(exitCode, 42);
      } finally {
        yield* Scope.close(scope, Exit.void);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
