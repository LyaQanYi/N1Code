import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";

import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  findActiveProviderSessionForInstance,
  resolveEffectiveOrchestrationState,
  resolveProviderOrchestrationCapabilities,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
} from "./index.ts";

const makeCapabilities = (
  overrides?: Partial<Pick<OrchestrationV2ProviderCapabilities, "tools" | "orchestration">>,
): OrchestrationV2ProviderCapabilities => ({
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
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
    ...overrides?.tools,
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
    nativeTurnIds: "weak",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
  runtimePolicy: {
    enforcement: "native",
  },
  ...(overrides?.orchestration !== undefined ? { orchestration: overrides.orchestration } : {}),
});

describe("providerPolicy orchestration capability resolution", () => {
  it("normalizes Lead-capable, worker-only, and live MCP-degraded provider capabilities", () => {
    expect(resolveProviderOrchestrationCapabilities({ tools: { supportsMcpTools: true } })).toEqual(
      {
        canRunAsWorker: true,
        canLeadOrchestration: true,
        degradedReason: null,
      },
    );

    expect(
      resolveProviderOrchestrationCapabilities({
        tools: { supportsMcpTools: false },
        orchestration: {
          canRunAsWorker: true,
          canLeadOrchestration: false,
          degradedReason: "provider_unsupported",
        },
      }),
    ).toEqual({
      canRunAsWorker: true,
      canLeadOrchestration: false,
      degradedReason: "provider_unsupported",
    });

    expect(
      resolveProviderOrchestrationCapabilities({
        tools: { supportsMcpTools: false },
        orchestration: {
          canRunAsWorker: true,
          canLeadOrchestration: false,
          mcpReady: false,
          degradedReason: "mcp_unavailable",
        },
      }),
    ).toEqual({
      canRunAsWorker: true,
      canLeadOrchestration: false,
      mcpReady: false,
      degradedReason: "mcp_unavailable",
    });
  });

  it("degrades preferred Orchestrate to effective Solo on worker-only providers while preserving preference", () => {
    const stepCaps = {
      canRunAsWorker: true,
      canLeadOrchestration: false,
      degradedReason: "provider_unsupported" as const,
    };

    expect(
      resolveEffectiveOrchestrationState({
        preferredMode: "orchestrate",
        providerCapabilities: stepCaps,
      }),
    ).toEqual({
      preferredOrchestrationMode: "orchestrate",
      effectiveOrchestrationMode: "solo",
      canRunAsWorker: true,
      canLeadOrchestration: false,
      orchestrationDegradedReason: "provider_unsupported",
      leadUnavailableReason: "provider_unsupported",
    });

    // Explicit Solo preference is not marked degraded, but still reports leadUnavailableReason.
    expect(
      resolveEffectiveOrchestrationState({
        preferredMode: "solo",
        providerCapabilities: stepCaps,
      }),
    ).toEqual({
      preferredOrchestrationMode: "solo",
      effectiveOrchestrationMode: "solo",
      canRunAsWorker: true,
      canLeadOrchestration: false,
      orchestrationDegradedReason: null,
      leadUnavailableReason: "provider_unsupported",
    });
  });

  it("degrades Lead-capable providers when runtime MCP is unavailable and recovers when ready", () => {
    const kimiStaticCaps = {
      canRunAsWorker: true,
      canLeadOrchestration: true,
    };

    const degraded = resolveEffectiveOrchestrationState({
      preferredMode: "orchestrate",
      providerCapabilities: kimiStaticCaps,
      sessionCapabilities: makeCapabilities({
        tools: {
          exposesToolItemIds: true,
          emitsToolStarted: true,
          emitsToolCompleted: true,
          emitsToolOutput: true,
          supportsMcpTools: false,
          supportsDynamicToolCallbacks: false,
        },
        orchestration: {
          canRunAsWorker: true,
          canLeadOrchestration: false,
          mcpReady: false,
          degradedReason: "mcp_unavailable",
        },
      }),
    });
    expect(degraded).toEqual({
      preferredOrchestrationMode: "orchestrate",
      effectiveOrchestrationMode: "solo",
      canRunAsWorker: true,
      canLeadOrchestration: false,
      orchestrationDegradedReason: "mcp_unavailable",
      leadUnavailableReason: "mcp_unavailable",
    });

    const recovered = resolveEffectiveOrchestrationState({
      preferredMode: degraded.preferredOrchestrationMode,
      providerCapabilities: kimiStaticCaps,
      sessionCapabilities: makeCapabilities({
        orchestration: {
          canRunAsWorker: true,
          canLeadOrchestration: true,
          mcpReady: true,
          degradedReason: null,
        },
      }),
      mcpReady: true,
    });
    expect(recovered).toEqual({
      preferredOrchestrationMode: "orchestrate",
      effectiveOrchestrationMode: "orchestrate",
      canRunAsWorker: true,
      canLeadOrchestration: true,
      orchestrationDegradedReason: null,
      leadUnavailableReason: null,
    });
  });

  it("forces subagent threads to effective Solo even on Lead-capable providers", () => {
    expect(
      resolveEffectiveOrchestrationState({
        preferredMode: "orchestrate",
        isSubagentThread: true,
        providerCapabilities: { canRunAsWorker: true, canLeadOrchestration: true },
        mcpReady: true,
      }),
    ).toEqual({
      preferredOrchestrationMode: "orchestrate",
      effectiveOrchestrationMode: "solo",
      canRunAsWorker: true,
      canLeadOrchestration: false,
      orchestrationDegradedReason: "subagent_thread",
      leadUnavailableReason: "subagent_thread",
    });
  });

  it("matches only the provider session belonging to the selected provider instance", () => {
    const now = DateTime.nowUnsafe();
    const kimiId = ProviderInstanceId.make("kimi");
    const codexId = ProviderInstanceId.make("codex");
    const kimiSessionId = ProviderSessionId.make("sess-kimi");
    const kimiProviderThreadId = ProviderThreadId.make("pt-kimi");
    const kimiSession: OrchestrationV2ProviderSession = {
      id: kimiSessionId,
      driver: ProviderDriverKind.make("kimi"),
      providerInstanceId: kimiId,
      status: "ready",
      cwd: "/repo",
      model: "kimi-code/k3.1-pro",
      capabilities: makeCapabilities({
        orchestration: {
          canRunAsWorker: true,
          canLeadOrchestration: false,
          mcpReady: false,
          degradedReason: "mcp_unavailable",
        },
      }),
      extensionStatuses: [],
      createdAt: now,
      updatedAt: now,
      lastError: null,
    };
    const codexSessionId = ProviderSessionId.make("ps-codex-old");
    const codexSession: OrchestrationV2ProviderSession = {
      ...kimiSession,
      id: codexSessionId,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: codexId,
      model: "gpt-5.4",
    };
    const projection = {
      thread: { activeProviderThreadId: kimiProviderThreadId },
      providerThreads: [
        {
          id: kimiProviderThreadId,
          providerInstanceId: kimiId,
          providerSessionId: kimiSessionId,
        },
      ],
      providerSessions: [codexSession, kimiSession],
    };

    expect(findActiveProviderSessionForInstance(projection, kimiId)).toBe(kimiSession);
    expect(findActiveProviderSessionForInstance(projection, codexId)).toBeNull();

    // When the active provider thread belongs to the requested instance but has not opened a session yet, preserve fallback.
    const pendingKimiProjection = {
      thread: { activeProviderThreadId: kimiProviderThreadId },
      providerThreads: [
        {
          id: kimiProviderThreadId,
          providerInstanceId: kimiId,
          providerSessionId: null,
        },
      ],
      providerSessions: [codexSession, kimiSession],
    };
    expect(findActiveProviderSessionForInstance(pendingKimiProjection, kimiId)).toBe(kimiSession);
    expect(findActiveProviderSessionForInstance(pendingKimiProjection, codexId)).toBeNull();
  });
});
