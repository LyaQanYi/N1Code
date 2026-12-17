import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type Project as ProjectRecord,
} from "@n1code/contracts";
import * as Effect from "effect/Effect";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "@effect/vitest";

import * as ServerConfig from "../config.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as HandoffImport from "../peer/handoff/HandoffImport.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as Project from "../project/ProjectService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolExposure from "./McpToolExposure.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import * as ProjectHandlers from "./toolkits/project/handlers.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";

const makeThreadScope = (
  orchestrationMode?: "solo" | "orchestrate",
): McpInvocationContext.McpThreadInvocationScope => ({
  environmentId: EnvironmentId.make("env-local"),
  capabilities: new Set(["orchestration", "worktree"]),
  issuedAt: 1_700_000_000_000,
  requestNamespace: "ns-test",
  thread: {
    threadId: ThreadId.make("thread-lead"),
    providerSessionId: "session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
    ...(orchestrationMode === undefined ? {} : { orchestrationMode }),
  },
  client: undefined,
});

const makeClientScope = (): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-local"),
  capabilities: new Set(["orchestration", "worktree"]),
  issuedAt: 1_700_000_000_000,
  requestNamespace: "ns-test",
  thread: undefined,
  client: {
    sessionId: "client-session-1",
    label: "Authorized Client",
    access: "full-access",
  },
});

const makeScope = (
  orchestrationMode?: "solo" | "orchestrate",
  withThread = true,
): McpInvocationContext.McpInvocationScope =>
  withThread ? makeThreadScope(orchestrationMode) : makeClientScope();

const makeProjectLaunchHarness = (input: {
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly callerShell?: OrchestrationV2ThreadShell;
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
}) => {
  const projectId = ProjectId.make("project-solo-gating");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  };
  const dependencies = Layer.mergeAll(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([]),
      refreshWorkspaceSnapshot: () => Effect.succeed([]),
    }),
    ServerSettings.layerTest(),
    Layer.succeed(McpInvocationContext.McpInvocationContext, input.scope),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.succeed(threadId === input.callerShell?.id ? input.callerShell : null),
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      checkWorktreeBase: () => Effect.void,
      launch: (launch) => {
        input.launched.push(launch);
        return Effect.succeed({
          threadId: launch.threadId,
          projection: {
            thread: {
              id: launch.threadId,
              projectId: launch.projectId,
              title: launch.title,
              modelSelection: launch.modelSelection,
            },
            runs: [],
          },
          resumed: false,
        } as unknown as ThreadLaunch.ThreadLaunchResult);
      },
    }),
    Layer.mock(Project.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id,
                workspaceRoot: "/projects/solo-gating",
                defaultModelSelection: modelSelection,
              } as unknown as ProjectRecord)
            : Option.none(),
        ),
      workspaceScanDirectory: Effect.succeed,
    }),
    Layer.mock(PeerForwarding.PeerForwarding)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
    }),
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
    Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
    Layer.mock(ThreadImportService.ThreadImportService)({}),
    Layer.mock(HandoffImport.HandoffImport)({}),
    DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  ).pipe(
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "n1-solo-gating-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return { projectId, modelSelection, dependencies };
};

const makeCallerShell = (
  orchestrationMode?: "solo" | "orchestrate",
  options?: {
    readonly sideChat?: boolean;
    readonly relationshipToParent?: "fork" | "subagent" | null;
  },
): OrchestrationV2ThreadShell => {
  const sideChat = options?.sideChat === true;
  const relationshipToParent = options?.relationshipToParent ?? (sideChat ? "fork" : null);
  const hasParent = relationshipToParent !== null;
  return {
    id: ThreadId.make("thread-lead"),
    projectId: ProjectId.make("project-solo-gating"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    activeRunId: RunId.make("run-active"),
    archivedAt: null,
    deletedAt: null,
    pendingBackgroundTasks: [],
    lineage: {
      parentThreadId: hasParent ? ThreadId.make("thread-parent") : null,
      relationshipToParent,
      rootThreadId: ThreadId.make(hasParent ? "thread-parent" : "thread-lead"),
      ...(sideChat ? { sideChat: true } : {}),
    },
    ...(orchestrationMode === undefined ? {} : { orchestrationMode }),
  } as unknown as OrchestrationV2ThreadShell;
};

describe("Solo / Orchestrate MCP gating", () => {
  it.effect("hides delegation tools in Solo mode and exposes them in Orchestrate mode", () =>
    Effect.gen(function* () {
      const check = (scope: McpInvocationContext.McpInvocationScope) =>
        Effect.sync(() => McpInvocationContext.hiddenInSoloMode()).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        );

      expect(yield* check(makeScope("solo"))).toBe(false);
      expect(yield* check(makeScope("orchestrate"))).toBe(true);
      expect(yield* check(makeScope(undefined))).toBe(true);
      expect(yield* check(makeScope("orchestrate", false))).toBe(false);

      // Side chats and subagents always resolve to Solo for MCP gating even if orchestrate was inherited.
      expect(
        McpInvocationContext.threadOrchestrationMode(
          makeCallerShell("orchestrate", { sideChat: true }),
        ),
      ).toBe("solo");
      expect(
        McpInvocationContext.threadOrchestrationMode(
          makeCallerShell("orchestrate", { relationshipToParent: "subagent" }),
        ),
      ).toBe("solo");
      expect(
        McpInvocationContext.threadOrchestrationMode(
          makeCallerShell("orchestrate", { relationshipToParent: "fork" }),
        ),
      ).toBe("orchestrate");
    }),
  );

  it.effect(
    "hides t3_thread_launch in Solo threads while exposing it to Orchestrate threads and outside clients",
    () =>
      Effect.gen(function* () {
        const check = (scope: McpInvocationContext.McpInvocationScope) =>
          Effect.sync(() => McpToolAccess.hiddenFromSoloThreads()).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          );

        expect(yield* check(makeScope("solo"))).toBe(false);
        expect(yield* check(makeScope("orchestrate"))).toBe(true);
        expect(yield* check(makeScope(undefined))).toBe(true);
        expect(yield* check(makeScope(undefined, false))).toBe(true);
      }),
  );

  it.effect(
    "excludes t3_thread_launch from MCP tools/list for Solo threads and includes it for Orchestrate threads and non-thread clients",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const threadScopesByToken: Record<string, McpInvocationContext.McpThreadInvocationScope> =
            {
              soloToken: makeThreadScope("solo"),
              orchestrateToken: makeThreadScope("orchestrate"),
            };
          const { dependencies } = makeProjectLaunchHarness({
            scope: makeScope("orchestrate"),
            launched: [],
          });
          const serverLayer = McpHttpServer.layerMcpTransport(
            McpHttpServer.toolkitRegistration(ProjectToolkit, ProjectHandlers.layer),
          ).pipe(
            Layer.provide(dependencies),
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                  resolve: (token) => Effect.succeed(threadScopesByToken[token]),
                }),
                Layer.succeed(McpHttpServer.McpClientAuthenticator, {
                  authenticate: (request) =>
                    Effect.succeed(
                      request.headers.authorization === "Bearer clientToken"
                        ? makeClientScope()
                        : undefined,
                    ),
                }),
              ),
            ),
          );
          yield* HttpRouter.serve(serverLayer, {
            disableListenLog: true,
            disableLogger: true,
          }).pipe(Layer.build);

          const httpClient = yield* HttpClient.HttpClient;
          const listToolNames = (token: string) =>
            Effect.gen(function* () {
              const headers = {
                accept: "application/json, text/event-stream",
                authorization: `Bearer ${token}`,
              };
              const init = yield* httpClient.post("/mcp", {
                headers,
                body: HttpBody.text(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: {
                      protocolVersion: "2025-06-18",
                      capabilities: {},
                      clientInfo: { name: "probe", version: "1.0.0" },
                    },
                  }),
                  "application/json",
                ),
              });
              const sessionHeaders = {
                ...headers,
                "mcp-session-id": init.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              };
              yield* httpClient.post("/mcp", {
                headers: sessionHeaders,
                body: HttpBody.text(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    method: "notifications/initialized",
                    params: {},
                  }),
                  "application/json",
                ),
              });
              const list = yield* httpClient.post("/mcp", {
                headers: sessionHeaders,
                body: HttpBody.text(
                  JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
                  "application/json",
                ),
              });
              const text = yield* list.text;
              const messages = text.startsWith("data:")
                ? text
                    .split("\n")
                    .filter((line) => line.startsWith("data:"))
                    .map((line) => JSON.parse(line.slice(5)))
                : [JSON.parse(text)];
              const reply = messages.find((entry) => entry.id === 2) as {
                result: { tools: ReadonlyArray<{ name: string }> };
              };
              return reply.result.tools.map((tool) => tool.name);
            });

          expect(yield* listToolNames("soloToken")).not.toContain("t3_thread_launch");
          expect(yield* listToolNames("orchestrateToken")).toContain("t3_thread_launch");
          expect(yield* listToolNames("clientToken")).toContain("t3_thread_launch");
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "rejects direct t3_thread_launch calls from Solo threads server-side while allowing Orchestrate threads and non-thread clients",
    () =>
      Effect.gen(function* () {
        const invokeLaunch = (input: {
          readonly scope: McpInvocationContext.McpInvocationScope;
          readonly callerShell?: OrchestrationV2ThreadShell;
        }) =>
          Effect.gen(function* () {
            const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
            const { projectId, dependencies } = makeProjectLaunchHarness({
              scope: input.scope,
              ...(input.callerShell === undefined ? {} : { callerShell: input.callerShell }),
              launched,
            });
            const toolkit = yield* ProjectToolkit.pipe(
              Effect.provide(
                McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
                  Layer.provide(dependencies),
                ),
              ),
            );
            const result = yield* toolkit
              .handle("t3_thread_launch", {
                projectId,
                title: "Spawned worktree",
                workspaceStrategy: { type: "worktree", baseRef: "main" },
              })
              .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
            return { result: result.at(-1)?.result, launched };
          });

        // Solo via invocation scope
        const soloViaScope = yield* invokeLaunch({
          scope: makeScope("solo"),
          callerShell: makeCallerShell("solo"),
        });
        expect(soloViaScope.result).toMatchObject({
          code: "invalid_request",
          message: expect.stringMatching(/solo mode/i),
        });
        expect(soloViaScope.launched).toHaveLength(0);

        // Solo via persisted thread shell even when scope omits orchestrationMode
        const soloViaShell = yield* invokeLaunch({
          scope: makeScope(undefined),
          callerShell: makeCallerShell("solo"),
        });
        expect(soloViaShell.result).toMatchObject({
          code: "invalid_request",
          message: expect.stringMatching(/solo mode/i),
        });
        expect(soloViaShell.launched).toHaveLength(0);

        // A side chat keeps the Orchestrate mode it copied at fork, yet launches nothing.
        const sideChat = yield* invokeLaunch({
          scope: makeScope("orchestrate"),
          callerShell: makeCallerShell("orchestrate", { sideChat: true }),
        });
        expect(sideChat.result).toMatchObject({
          code: "invalid_request",
          message: expect.stringMatching(/solo mode/i),
        });
        expect(sideChat.launched).toHaveLength(0);

        // A subagent thread inherits Orchestrate from its Lead parent, yet is gated as Solo.
        const subagent = yield* invokeLaunch({
          scope: makeScope("orchestrate"),
          callerShell: makeCallerShell("orchestrate", { relationshipToParent: "subagent" }),
        });
        expect(subagent.result).toMatchObject({
          code: "invalid_request",
          message: expect.stringMatching(/solo mode/i),
        });
        expect(subagent.launched).toHaveLength(0);

        // Orchestrate thread succeeds
        const orchestrate = yield* invokeLaunch({
          scope: makeScope("orchestrate"),
          callerShell: makeCallerShell("orchestrate"),
        });
        expect(orchestrate.launched).toHaveLength(1);
        expect(orchestrate.launched[0]?.workspaceStrategy.type).toBe("worktree");

        // Non-thread authorized caller succeeds
        const outsideClient = yield* invokeLaunch({
          scope: makeScope(undefined, false),
        });
        expect(outsideClient.launched).toHaveLength(1);
        expect(outsideClient.launched[0]?.workspaceStrategy.type).toBe("worktree");
      }),
  );

  it("exposes collect_and_merge and delegate_task directly in McpToolExposure", () => {
    const exposure = McpToolExposure.make(
      () => [],
      () => Effect.void,
    );
    expect(exposure.isListed("session-1", "delegate_task")).toBe(true);
    expect(exposure.isListed("session-1", "collect_and_merge")).toBe(true);
    expect(exposure.isListed("session-1", "orchestrator_capabilities")).toBe(true);
    expect(OrchestratorToolkit.tools.collect_and_merge).toBeDefined();
    expect(OrchestratorToolkit.tools.delegate_task).toBeDefined();
    expect(ProjectToolkit.tools.t3_thread_launch).toBeDefined();
  });
});
