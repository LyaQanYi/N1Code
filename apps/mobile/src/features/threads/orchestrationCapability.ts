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
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export interface ResolveMobileOrchestrationStateInput {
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

export function resolveMobileOrchestrationState(
  input: ResolveMobileOrchestrationStateInput,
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

export function mobileOrchestrationModeValueLabel(
  state: EffectiveOrchestrationState,
  resolve: MessageResolver = m,
): string {
  if (state.effectiveOrchestrationMode === "orchestrate") {
    return resolve(msg({ context: "orchestration mode option" })`Orchestrate`);
  }
  if (state.orchestrationDegradedReason !== null) {
    return resolve(msg("Solo (degraded)"));
  }
  return resolve(msg({ context: "orchestration mode option" })`Solo`);
}

export function mobileOrchestrationRoleLabel(
  state: EffectiveOrchestrationState,
  resolve: MessageResolver = m,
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

export function mobileOrchestrationDegradedNotice(
  reason: OrchestrationDegradedReason,
  resolve: MessageResolver = m,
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

export function mobileOrchestrationOptionDescription(
  mode: OrchestrationMode,
  state: EffectiveOrchestrationState,
  resolve: MessageResolver = m,
): string {
  if (mode === "solo") {
    return resolve(msg("Single-agent mode with delegation tools disabled."));
  }
  if (state.leadUnavailableReason !== null) {
    return mobileOrchestrationDegradedNotice(state.leadUnavailableReason, resolve);
  }
  return resolve(msg("Lead thread can delegate tasks to subagents and merge worktrees."));
}

export function mobileWorkspaceDirectoryLabel(cwd: string): string {
  const normalized = cwd.replace(/[\\/]+$/, "");
  if (normalized.length === 0) return cwd;
  const parts = normalized.split(/[\\/]/);
  return parts[parts.length - 1] || normalized;
}
