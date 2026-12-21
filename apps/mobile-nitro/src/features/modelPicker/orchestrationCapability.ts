import {
  findActiveProviderSessionForInstance,
  resolveEffectiveOrchestrationState,
  type EffectiveOrchestrationState,
  type OrchestrationDegradedReason,
  type OrchestrationMode,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type ProviderInstanceId,
  type ServerProvider,
} from "@n1code/contracts";
import { mFallback, msg, type M } from "gt-i18n";

export interface ResolveNitroOrchestrationStateInput {
  readonly preferredMode: OrchestrationMode | undefined;
  readonly isSubagentThread: boolean;
  readonly isSideChatThread?: boolean | undefined;
  readonly providerInstanceId: ProviderInstanceId | null | undefined;
  readonly providers: ReadonlyArray<
    Pick<ServerProvider, "instanceId" | "orchestrationCapabilities">
  >;
  readonly projection?:
    | {
        readonly thread: Pick<OrchestrationV2AppThread, "activeProviderThreadId">;
        readonly providerThreads: ReadonlyArray<
          Pick<OrchestrationV2ProviderThread, "id" | "providerInstanceId" | "providerSessionId">
        >;
        readonly providerSessions: ReadonlyArray<OrchestrationV2ProviderSession>;
      }
    | null
    | undefined;
}

export function resolveNitroOrchestrationState(
  input: ResolveNitroOrchestrationStateInput,
): EffectiveOrchestrationState {
  const provider = input.providerInstanceId
    ? (input.providers.find((candidate) => candidate.instanceId === input.providerInstanceId) ??
      null)
    : null;
  const activeSession = findActiveProviderSessionForInstance(
    input.projection,
    input.providerInstanceId,
  );
  return resolveEffectiveOrchestrationState({
    preferredMode: input.preferredMode,
    isSubagentThread: input.isSubagentThread,
    isSideChatThread: input.isSideChatThread,
    providerCapabilities: provider?.orchestrationCapabilities,
    sessionCapabilities: activeSession?.capabilities,
  });
}

export function nitroOrchestrationValueLabel(
  state: EffectiveOrchestrationState,
  resolve: M = mFallback,
): string {
  if (state.effectiveOrchestrationMode === "orchestrate") {
    return resolve(msg("Orchestrate"));
  }
  if (state.orchestrationDegradedReason !== null) {
    return resolve(msg("Solo (degraded)"));
  }
  return resolve(msg("Solo"));
}

export function nitroOrchestrationRoleLabel(
  state: EffectiveOrchestrationState,
  resolve: M = mFallback,
): string {
  if (state.effectiveOrchestrationMode === "orchestrate") {
    return resolve(msg("Lead / Orchestrate"));
  }
  if (state.orchestrationDegradedReason !== null) {
    return resolve(msg("Solo (degraded)"));
  }
  if (state.leadUnavailableReason === "subagent_thread") {
    return resolve(msg("Worker (Solo)"));
  }
  return resolve(msg("Solo"));
}

export function nitroOrchestrationDegradedNotice(
  reason: OrchestrationDegradedReason,
  resolve: M = mFallback,
): string {
  switch (reason) {
    case "provider_unsupported":
      return resolve(
        msg(
          "Running in Solo mode because this provider does not support Lead MCP orchestration. Your Orchestrate preference is saved.",
        ),
      );
    case "mcp_unavailable":
      return resolve(
        msg(
          "Running in Solo mode because the N1 MCP server is unavailable for this session. Your Orchestrate preference is saved.",
        ),
      );
    case "subagent_thread":
      return resolve(msg("Subagent threads run in Solo mode."));
    case "side_chat":
      return resolve(msg("Side chats run in Solo mode."));
  }
}

export function nitroWorkspaceDirectoryLabel(cwd: string): string {
  const normalized = cwd.replace(/[\\/]+$/, "");
  if (normalized.length === 0) return cwd;
  const parts = normalized.split(/[\\/]/);
  return parts[parts.length - 1] || normalized;
}
