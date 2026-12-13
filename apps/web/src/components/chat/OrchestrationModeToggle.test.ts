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
  ORCHESTRATION_TOGGLE_COLLAPSE_WIDTH_PX,
  ORCHESTRATION_TOGGLE_EXPAND_WIDTH_PX,
  resolveOrchestrationToggleCompact,
} from "./OrchestrationModeToggle";
import {
  formatSummaryDirectoryName,
  orchestrationEffectiveRoleLabel,
  resolveWebOrchestrationState,
} from "./orchestrationCapability";
import { orchestrationDegradedBannerItem } from "./ComposerFirstTurnSummary";

describe("resolveOrchestrationToggleCompact", () => {
  it("collapses to icon-only below the collapse width threshold", () => {
    expect(
      resolveOrchestrationToggleCompact(ORCHESTRATION_TOGGLE_COLLAPSE_WIDTH_PX - 1, false),
    ).toBe(true);
    expect(resolveOrchestrationToggleCompact(320, false)).toBe(true);
  });

  it("stays expanded at or above the collapse threshold when currently expanded", () => {
    expect(resolveOrchestrationToggleCompact(ORCHESTRATION_TOGGLE_COLLAPSE_WIDTH_PX, false)).toBe(
      false,
    );
    expect(resolveOrchestrationToggleCompact(640, false)).toBe(false);
  });

  it("applies hysteresis between collapse and expand thresholds to prevent boundary jitter", () => {
    const midWidth = Math.floor(
      (ORCHESTRATION_TOGGLE_COLLAPSE_WIDTH_PX + ORCHESTRATION_TOGGLE_EXPAND_WIDTH_PX) / 2,
    );
    expect(resolveOrchestrationToggleCompact(midWidth, true)).toBe(true);
    expect(resolveOrchestrationToggleCompact(midWidth, false)).toBe(false);
    expect(resolveOrchestrationToggleCompact(ORCHESTRATION_TOGGLE_EXPAND_WIDTH_PX - 1, true)).toBe(
      true,
    );
    expect(resolveOrchestrationToggleCompact(ORCHESTRATION_TOGGLE_EXPAND_WIDTH_PX, true)).toBe(
      false,
    );
  });

  it("preserves current state for zero, negative, null, or non-finite widths", () => {
    expect(resolveOrchestrationToggleCompact(null, false)).toBe(false);
    expect(resolveOrchestrationToggleCompact(null, true)).toBe(true);
    expect(resolveOrchestrationToggleCompact(0, false)).toBe(false);
    expect(resolveOrchestrationToggleCompact(0, true)).toBe(true);
    expect(resolveOrchestrationToggleCompact(Number.NaN, true)).toBe(true);
  });
});

describe("resolveWebOrchestrationState and degradation display", () => {
  const stepId = ProviderInstanceId.make("step");
  const zcodeId = ProviderInstanceId.make("zcode");
  const kimiId = ProviderInstanceId.make("kimi");
  const codexId = ProviderInstanceId.make("codex");
  const claudeId = ProviderInstanceId.make("claudeAgent");

  const kimiSession = (mcpReady: boolean): OrchestrationV2ProviderSession => {
    const now = DateTime.nowUnsafe();
    return {
      id: ProviderSessionId.make("sess-kimi"),
      driver: ProviderDriverKind.make("kimi"),
      providerInstanceId: kimiId,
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

  it("recomputes effective orchestration mode across Step, ZCode, Kimi (MCP down/ready), Codex, and Claude while preserving preferred mode", () => {
    const stepState = resolveWebOrchestrationState({
      preferredMode: "orchestrate",
      isSubagentThread: false,
      providerInstanceId: stepId,
      providerStatus: {
        orchestrationCapabilities: {
          canRunAsWorker: true,
          canLeadOrchestration: false,
          degradedReason: "provider_unsupported",
        },
      },
    });
    expect(stepState.preferredOrchestrationMode).toBe("orchestrate");
    expect(stepState.effectiveOrchestrationMode).toBe("solo");
    expect(stepState.orchestrationDegradedReason).toBe("provider_unsupported");
    expect(orchestrationEffectiveRoleLabel(stepState)).toBe("Solo (degraded)");
    expect(orchestrationDegradedBannerItem(stepState)?.id).toBe(
      "orchestration-degraded:provider_unsupported",
    );

    const zcodeState = resolveWebOrchestrationState({
      preferredMode: stepState.preferredOrchestrationMode,
      isSubagentThread: false,
      providerInstanceId: zcodeId,
      providerStatus: {
        orchestrationCapabilities: {
          canRunAsWorker: true,
          canLeadOrchestration: false,
          degradedReason: "provider_unsupported",
        },
      },
    });
    expect(zcodeState.effectiveOrchestrationMode).toBe("solo");
    expect(zcodeState.orchestrationDegradedReason).toBe("provider_unsupported");

    const kimiDownProjection = {
      thread: { activeProviderThreadId: ProviderThreadId.make("pt-kimi") },
      providerThreads: [
        {
          id: ProviderThreadId.make("pt-kimi"),
          providerInstanceId: kimiId,
          providerSessionId: ProviderSessionId.make("sess-kimi"),
        },
      ],
      providerSessions: [kimiSession(false)],
    };
    const kimiDownState = resolveWebOrchestrationState({
      preferredMode: "orchestrate",
      isSubagentThread: false,
      providerInstanceId: kimiId,
      providerStatus: {
        orchestrationCapabilities: { canRunAsWorker: true, canLeadOrchestration: true },
      },
      projection: kimiDownProjection,
    });
    expect(kimiDownState.effectiveOrchestrationMode).toBe("solo");
    expect(kimiDownState.orchestrationDegradedReason).toBe("mcp_unavailable");
    expect(orchestrationDegradedBannerItem(kimiDownState)?.id).toBe(
      "orchestration-degraded:mcp_unavailable",
    );

    // Switching from Kimi (MCP down) to Codex or Claude immediately restores effective Orchestrate without leaking Kimi's session.
    for (const leadId of [codexId, claudeId]) {
      const leadState = resolveWebOrchestrationState({
        preferredMode: kimiDownState.preferredOrchestrationMode,
        isSubagentThread: false,
        providerInstanceId: leadId,
        providerStatus: {
          orchestrationCapabilities: { canRunAsWorker: true, canLeadOrchestration: true },
        },
        projection: kimiDownProjection,
      });
      expect(leadState.effectiveOrchestrationMode).toBe("orchestrate");
      expect(leadState.orchestrationDegradedReason).toBeNull();
      expect(orchestrationEffectiveRoleLabel(leadState)).toBe("Lead / Orchestrate");
      expect(orchestrationDegradedBannerItem(leadState)).toBeNull();
    }

    // Kimi recovering MCP restores effective Orchestrate.
    const kimiReadyState = resolveWebOrchestrationState({
      preferredMode: "orchestrate",
      isSubagentThread: false,
      providerInstanceId: kimiId,
      providerStatus: {
        orchestrationCapabilities: { canRunAsWorker: true, canLeadOrchestration: true },
      },
      projection: {
        ...kimiDownProjection,
        providerSessions: [kimiSession(true)],
      },
    });
    expect(kimiReadyState.effectiveOrchestrationMode).toBe("orchestrate");
    expect(kimiReadyState.orchestrationDegradedReason).toBeNull();
    expect(orchestrationDegradedBannerItem(kimiReadyState)).toBeNull();
  });

  it("extracts readable directory basenames for both POSIX and Windows paths", () => {
    expect(formatSummaryDirectoryName("/home/dev/N1Code/")).toBe("N1Code");
    expect(formatSummaryDirectoryName("C:\\Users\\dev\\N1Code\\")).toBe("N1Code");
  });
});
