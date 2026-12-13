import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  type OrchestrationV2ProviderSession,
} from "@n1code/contracts";

import {
  nitroOrchestrationDegradedNotice,
  nitroOrchestrationRoleLabel,
  nitroOrchestrationValueLabel,
  resolveNitroOrchestrationState,
} from "./orchestrationCapability.ts";

const makeKimiSession = (
  instanceId: ProviderInstanceId,
  mcpReady: boolean,
): OrchestrationV2ProviderSession => {
  const now = DateTime.nowUnsafe();
  return {
    id: ProviderSessionId.make("sess-kimi-nitro"),
    driver: ProviderDriverKind.make("kimi"),
    providerInstanceId: instanceId,
    status: "ready",
    cwd: "/repo",
    model: "kimi-code/k3.1-pro",
    capabilities: {
      sessions: {
        supportsMultipleProviderThreadsPerSession: false,
        supportsModelSwitchInSession: true,
        supportsProviderSwitchingViaHandoff: true,
        supportsRuntimeModeSwitchInSession: true,
        pendingRequestsSurviveRestart: false,
      },
      threads: {
        canCreateEmptyThread: true,
        canReadThreadSnapshot: false,
        canRollbackThread: false,
        canForkThread: false,
        canForkFromTurn: false,
        canForkFromSubagentThread: false,
        exposesNativeThreadId: true,
      },
      turns: {
        exposesNativeTurnId: true,
        emitsTurnStarted: true,
        emitsTurnCompleted: true,
        supportsInterrupt: true,
        supportsActiveSteering: false,
        supportsSteeringByInterruptRestart: true,
        supportsQueuedMessages: true,
        terminalStatusQuality: "strong",
      },
      streaming: {
        streamsAssistantText: true,
        streamsReasoning: true,
        streamsToolOutput: true,
        streamsPlanText: false,
        emitsMessageCompleted: true,
      },
      tools: {
        exposesToolItemIds: true,
        emitsToolStarted: true,
        emitsToolCompleted: true,
        emitsToolOutput: true,
        supportsMcpTools: mcpReady,
        supportsDynamicToolCallbacks: false,
      },
      approvals: {
        supportsCommandApproval: true,
        supportsFileReadApproval: true,
        supportsFileChangeApproval: true,
        supportsApplyPatchApproval: false,
        approvalsHaveNativeRequestIds: true,
        approvalCallbacksAreLiveOnly: true,
        approvalsCanOriginateFromSubagents: false,
      },
      planning: {
        emitsPlanUpdated: true,
        emitsTodoList: true,
        emitsProposedPlan: false,
        supportsStructuredQuestions: false,
        planDeltasHaveItemIds: false,
      },
      subagents: {
        supportsSubagents: false,
        exposesSubagentThreadIds: false,
        emitsSubagentLifecycle: false,
        canWaitForSubagents: false,
        canCloseSubagents: false,
        canForkSubagentThread: false,
      },
      context: {
        acceptsSystemContext: false,
        acceptsDeveloperContext: false,
        acceptsSyntheticUserContext: true,
        canGenerateSummaries: true,
        canConsumeHandoffSummaries: true,
        supportsDeltaHandoff: true,
        supportsFullThreadHandoff: true,
        maxRecommendedHandoffChars: null,
      },
      checkpointing: {
        appCanCheckpointFilesystem: true,
        supportsNestedCheckpointScopes: true,
        providerCanRollbackConversation: false,
        providerRollbackReturnsSnapshot: false,
        providerCanReadConversationSnapshot: false,
      },
      identity: {
        nativeThreadIds: "strong",
        nativeTurnIds: "strong",
        nativeItemIds: "strong",
        nativeRequestIds: "strong",
      },
      orchestration: {
        canRunAsWorker: true,
        canLeadOrchestration: mcpReady,
        mcpReady,
        degradedReason: mcpReady ? null : "mcp_unavailable",
      },
      runtimePolicy: { enforcement: "native" },
    },
    extensionStatuses: [],
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };
};

describe("mobile Nitro orchestration capability resolution", () => {
  const providers = [
    {
      instanceId: ProviderInstanceId.make("zcode"),
      orchestrationCapabilities: {
        canRunAsWorker: true,
        canLeadOrchestration: false,
        degradedReason: "provider_unsupported" as const,
      },
    },
    {
      instanceId: ProviderInstanceId.make("kimi"),
      orchestrationCapabilities: { canRunAsWorker: true, canLeadOrchestration: true },
    },
    {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      orchestrationCapabilities: { canRunAsWorker: true, canLeadOrchestration: true },
    },
  ];

  it("recomputes effective orchestration mode cleanly across ZCode, Kimi MCP states, and Claude", () => {
    const zcodeState = resolveNitroOrchestrationState({
      preferredMode: "orchestrate",
      isSubagentThread: false,
      providerInstanceId: ProviderInstanceId.make("zcode"),
      providers,
    });
    expect(zcodeState.preferredOrchestrationMode).toBe("orchestrate");
    expect(zcodeState.effectiveOrchestrationMode).toBe("solo");
    expect(zcodeState.orchestrationDegradedReason).toBe("provider_unsupported");
    expect(nitroOrchestrationValueLabel(zcodeState)).toBe("Solo (degraded)");
    expect(nitroOrchestrationRoleLabel(zcodeState)).toBe("Solo (degraded)");
    expect(nitroOrchestrationDegradedNotice("provider_unsupported")).toContain("Solo");

    const kimiId = ProviderInstanceId.make("kimi");
    const kimiDown = resolveNitroOrchestrationState({
      preferredMode: zcodeState.preferredOrchestrationMode,
      isSubagentThread: false,
      providerInstanceId: kimiId,
      providers,
      projection: {
        thread: { activeProviderThreadId: ProviderThreadId.make("pt-kimi") },
        providerThreads: [
          {
            id: ProviderThreadId.make("pt-kimi"),
            providerInstanceId: kimiId,
            providerSessionId: ProviderSessionId.make("sess-kimi-nitro"),
          },
        ],
        providerSessions: [makeKimiSession(kimiId, false)],
      },
    });
    expect(kimiDown.effectiveOrchestrationMode).toBe("solo");
    expect(kimiDown.orchestrationDegradedReason).toBe("mcp_unavailable");

    const kimiReady = resolveNitroOrchestrationState({
      preferredMode: kimiDown.preferredOrchestrationMode,
      isSubagentThread: false,
      providerInstanceId: kimiId,
      providers,
      projection: {
        thread: { activeProviderThreadId: ProviderThreadId.make("pt-kimi") },
        providerThreads: [
          {
            id: ProviderThreadId.make("pt-kimi"),
            providerInstanceId: kimiId,
            providerSessionId: ProviderSessionId.make("sess-kimi-nitro"),
          },
        ],
        providerSessions: [makeKimiSession(kimiId, true)],
      },
    });
    expect(kimiReady.effectiveOrchestrationMode).toBe("orchestrate");
    expect(kimiReady.orchestrationDegradedReason).toBeNull();
    expect(nitroOrchestrationValueLabel(kimiReady)).toBe("Orchestrate");
    expect(nitroOrchestrationRoleLabel(kimiReady)).toBe("Lead / Orchestrate");

    const claudeState = resolveNitroOrchestrationState({
      preferredMode: kimiDown.preferredOrchestrationMode,
      isSubagentThread: false,
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      providers,
    });
    expect(claudeState.effectiveOrchestrationMode).toBe("orchestrate");
    expect(claudeState.orchestrationDegradedReason).toBeNull();
  });
});
