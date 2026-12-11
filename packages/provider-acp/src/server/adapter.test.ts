import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, McpServerName, ProviderInstanceId, ThreadId } from "@n1code/contracts";

import {
  acpMcpContext,
  acpShouldExposeTerminalFallback,
  acpUnnamedTextEndsInsideCode,
} from "./adapter.ts";

describe("acpMcpContext", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/t3",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });

  it("omits bearer token and endpoint from processEnvironment when terminal fallback is disabled", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const session = {
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread-secure"),
      providerSessionId: "session",
      providerInstanceId: ProviderInstanceId.make("fx"),
      endpoint,
      authorizationHeader: "Bearer secret-thread-token",
      browserToolsAvailable: false,
    };
    const restricted = acpMcpContext(
      session,
      { command: "/usr/bin/node", entrypoint: "/srv/t3/bin.mjs" },
      true,
      undefined,
      "C:\\state\\acp\\acp-mcp-call.cmd",
      undefined,
      { exposeTerminalFallback: false },
    );
    expect(restricted.processEnvironment).toEqual({
      T3CODE_THREAD_ID: "thread-secure",
    });
    expect(restricted.processEnvironment?.T3_ACP_MCP_AUTHORIZATION).toBeUndefined();
    expect(restricted.processEnvironment?.T3_ACP_MCP_ENDPOINT).toBeUndefined();
    expect(restricted.processEnvironment?.T3_ACP_MCP_NODE).toBeUndefined();
    expect(restricted.processEnvironment?.T3_ACP_MCP_ENTRYPOINT).toBeUndefined();
    expect(restricted.processEnvironment?.T3_ACP_MCP_CALL).toBeUndefined();
    // Native transports still carry credentials strictly inside their server definitions.
    expect(restricted.httpServers[0]).toMatchObject({
      type: "http",
      name: "t3-code",
      url: endpoint,
      headers: [{ name: "Authorization", value: "Bearer secret-thread-token" }],
    });
    expect(restricted.servers[0]).toMatchObject({
      name: "t3-code",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: endpoint },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer secret-thread-token" },
      ]),
    });

    const fallbackAllowed = acpMcpContext(
      session,
      { command: "/usr/bin/node", entrypoint: "/srv/t3/bin.mjs" },
      false,
      undefined,
      undefined,
      undefined,
      { exposeTerminalFallback: true },
    );
    expect(fallbackAllowed.processEnvironment).toMatchObject({
      T3CODE_THREAD_ID: "thread-secure",
      T3_ACP_MCP_ENDPOINT: endpoint,
      T3_ACP_MCP_AUTHORIZATION: "Bearer secret-thread-token",
      T3_ACP_MCP_NODE: "/usr/bin/node",
      T3_ACP_MCP_ENTRYPOINT: "/srv/t3/bin.mjs",
    });
  });
});

describe("acpShouldExposeTerminalFallback", () => {
  it("withholds terminal fallback credentials when native ACP or enabled HTTP MCP is negotiated", () => {
    expect(
      acpShouldExposeTerminalFallback({
        mcpCapabilities: { acp: true },
      }),
    ).toBe(false);
    expect(
      acpShouldExposeTerminalFallback({
        mcpOverHttp: true,
        mcpCapabilities: { http: true },
      }),
    ).toBe(false);
    // HTTP capability alone does not activate HTTP transport unless the flavor opts into mcpOverHttp.
    expect(
      acpShouldExposeTerminalFallback({
        mcpOverHttp: false,
        initialized: true,
        mcpCapabilities: { http: true },
      }),
    ).toBe(true);
    // Before `initialize` completes, never leak terminal fallback bearer tokens into child env.
    expect(acpShouldExposeTerminalFallback({})).toBe(false);
    expect(acpShouldExposeTerminalFallback({ initialized: false })).toBe(false);
    // Once initialized without native ACP/HTTP MCP support (even when mcpCapabilities is omitted),
    // terminal fallback is enabled for `terminal/create`.
    expect(acpShouldExposeTerminalFallback({ initialized: true })).toBe(true);
    expect(acpShouldExposeTerminalFallback({ mcpCapabilities: {} })).toBe(true);
    // Explicit flavor setting takes precedence.
    expect(
      acpShouldExposeTerminalFallback({
        allowMcpTerminalFallback: false,
        initialized: true,
      }),
    ).toBe(false);
    expect(
      acpShouldExposeTerminalFallback({
        allowMcpTerminalFallback: true,
        mcpOverHttp: true,
        mcpCapabilities: { acp: true, http: true },
      }),
    ).toBe(true);
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});
