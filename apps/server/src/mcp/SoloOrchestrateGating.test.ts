import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolExposure from "./McpToolExposure.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";

const makeScope = (
  orchestrationMode?: "solo" | "orchestrate",
  withThread = true,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-local"),
  capabilities: new Set(["orchestration", "worktree"]),
  issuedAt: 1_700_000_000_000,
  requestNamespace: "ns-test",
  thread: withThread
    ? {
        threadId: ThreadId.make("thread-lead"),
        providerSessionId: "session-1",
        providerInstanceId: ProviderInstanceId.make("codex"),
        ...(orchestrationMode === undefined ? {} : { orchestrationMode }),
      }
    : undefined,
  client: undefined,
});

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
  });
});
