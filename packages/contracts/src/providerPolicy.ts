import {
  ChatImageAttachment,
  ChatFileAttachment,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "./chatAttachment.ts";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ProviderApprovalPolicy = Schema.Literals([
  "untrusted",
  "on-failure",
  "on-request",
  "never",
]);
export type ProviderApprovalPolicy = typeof ProviderApprovalPolicy.Type;

export const ProviderSandboxMode = Schema.Literals([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
export type ProviderSandboxMode = typeof ProviderSandboxMode.Type;

export const RuntimeMode = Schema.Literals([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type RuntimeMode = typeof RuntimeMode.Type;
export const DEFAULT_RUNTIME_MODE: RuntimeMode = "full-access";

const RUNTIME_MODE_RANK: Record<RuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

/** Whether `mode` grants the agent more than `ceiling`; no ceiling allows every mode. */
export const isRuntimeModeAbove = (mode: RuntimeMode, ceiling: RuntimeMode | undefined): boolean =>
  ceiling !== undefined && RUNTIME_MODE_RANK[mode] > RUNTIME_MODE_RANK[ceiling];

export const ProviderInteractionMode = Schema.Literals(["default", "plan"]);
export type ProviderInteractionMode = typeof ProviderInteractionMode.Type;
export const DEFAULT_PROVIDER_INTERACTION_MODE: ProviderInteractionMode = "default";

export const OrchestrationMode = Schema.Literals(["solo", "orchestrate"]);
export type OrchestrationMode = typeof OrchestrationMode.Type;
export const DEFAULT_ORCHESTRATION_MODE: OrchestrationMode = "orchestrate";

/** Resolves an omitted/legacy thread orchestration mode to the canonical default (`orchestrate`). */
export const resolveOrchestrationMode = (mode: OrchestrationMode | undefined): OrchestrationMode =>
  mode ?? DEFAULT_ORCHESTRATION_MODE;

export const OrchestrationDegradedReason = Schema.Literals([
  "subagent_thread",
  "side_chat",
  "provider_unsupported",
  "mcp_unavailable",
]);
export type OrchestrationDegradedReason = typeof OrchestrationDegradedReason.Type;

export const ProviderOrchestrationCapabilities = Schema.Struct({
  /** Whether this provider can execute delegated worker/subagent tasks. */
  canRunAsWorker: Schema.Boolean,
  /** Whether this provider can lead multi-CLI Orchestrate mode via N1 MCP tools. */
  canLeadOrchestration: Schema.Boolean,
  /** Live MCP injection readiness reported by an active session when known. */
  mcpReady: Schema.optional(Schema.Boolean),
  /** Static or runtime reason Lead orchestration is unavailable when `canLeadOrchestration` is false. */
  degradedReason: Schema.optional(Schema.NullOr(OrchestrationDegradedReason)),
});
export type ProviderOrchestrationCapabilities = typeof ProviderOrchestrationCapabilities.Type;

export const EffectiveOrchestrationState = Schema.Struct({
  preferredOrchestrationMode: OrchestrationMode,
  effectiveOrchestrationMode: OrchestrationMode,
  canRunAsWorker: Schema.Boolean,
  canLeadOrchestration: Schema.Boolean,
  /** Non-null when preferred `orchestrate` mode degrades to effective `solo`. */
  orchestrationDegradedReason: Schema.NullOr(OrchestrationDegradedReason),
  /** Non-null whenever the current thread/provider/session cannot lead orchestration. */
  leadUnavailableReason: Schema.NullOr(OrchestrationDegradedReason),
});
export type EffectiveOrchestrationState = typeof EffectiveOrchestrationState.Type;

export interface ProviderOrchestrationCapabilitySource {
  readonly tools?: { readonly supportsMcpTools?: boolean | undefined } | undefined;
  readonly orchestration?: ProviderOrchestrationCapabilities | undefined;
}

/**
 * Normalizes multi-dimensional orchestration capabilities from an adapter's declared
 * or session-negotiated capability object.
 */
export function resolveProviderOrchestrationCapabilities(
  capabilities: ProviderOrchestrationCapabilitySource | null | undefined,
): ProviderOrchestrationCapabilities {
  const declared = capabilities?.orchestration;
  const canRunAsWorker = declared?.canRunAsWorker ?? true;
  const declaredLead = declared?.canLeadOrchestration ?? capabilities?.tools?.supportsMcpTools;
  const mcpReady = declared?.mcpReady;

  if (mcpReady === false || declared?.degradedReason === "mcp_unavailable") {
    return {
      canRunAsWorker,
      canLeadOrchestration: false,
      mcpReady: false,
      degradedReason: "mcp_unavailable",
    };
  }
  if (declaredLead === false) {
    return {
      canRunAsWorker,
      canLeadOrchestration: false,
      ...(mcpReady !== undefined ? { mcpReady } : {}),
      degradedReason: declared?.degradedReason ?? "provider_unsupported",
    };
  }
  return {
    canRunAsWorker,
    canLeadOrchestration: true,
    ...(mcpReady !== undefined ? { mcpReady } : {}),
    degradedReason: null,
  };
}

export interface ResolveEffectiveOrchestrationStateInput {
  readonly preferredMode: OrchestrationMode | undefined;
  readonly isSubagentThread?: boolean | undefined;
  /** Side chats are asides inside their parent's view and never lead orchestration. */
  readonly isSideChatThread?: boolean | undefined;
  readonly providerCapabilities?: ProviderOrchestrationCapabilities | null | undefined;
  readonly sessionCapabilities?: ProviderOrchestrationCapabilitySource | null | undefined;
  /** Explicit runtime MCP readiness check (e.g. from `McpProviderSessions`). */
  readonly mcpReady?: boolean | undefined;
}

/**
 * Single source of truth for resolving a thread's effective orchestration mode and
 * degradation reason across server prompt assembly, adapter MCP injection, and all clients.
 * Always preserves `preferredOrchestrationMode` while computing `effectiveOrchestrationMode`.
 */
export function resolveEffectiveOrchestrationState(
  input: ResolveEffectiveOrchestrationStateInput,
): EffectiveOrchestrationState {
  const preferredOrchestrationMode = resolveOrchestrationMode(input.preferredMode);
  const providerCaps =
    input.providerCapabilities != null
      ? resolveProviderOrchestrationCapabilities({ orchestration: input.providerCapabilities })
      : null;
  const sessionCaps =
    input.sessionCapabilities != null
      ? resolveProviderOrchestrationCapabilities(input.sessionCapabilities)
      : null;

  const canRunAsWorker = sessionCaps?.canRunAsWorker ?? providerCaps?.canRunAsWorker ?? true;

  let leadUnavailableReason: OrchestrationDegradedReason | null = null;
  if (input.isSubagentThread === true) {
    leadUnavailableReason = "subagent_thread";
  } else if (input.isSideChatThread === true) {
    leadUnavailableReason = "side_chat";
  } else if (
    (sessionCaps !== null &&
      !sessionCaps.canLeadOrchestration &&
      sessionCaps.degradedReason !== "mcp_unavailable") ||
    (providerCaps !== null &&
      !providerCaps.canLeadOrchestration &&
      providerCaps.degradedReason !== "mcp_unavailable")
  ) {
    leadUnavailableReason = "provider_unsupported";
  } else if (
    input.mcpReady === false ||
    sessionCaps?.mcpReady === false ||
    sessionCaps?.degradedReason === "mcp_unavailable" ||
    providerCaps?.mcpReady === false ||
    providerCaps?.degradedReason === "mcp_unavailable"
  ) {
    leadUnavailableReason = "mcp_unavailable";
  }

  const canLeadOrchestration = leadUnavailableReason === null;
  const effectiveOrchestrationMode: OrchestrationMode =
    preferredOrchestrationMode === "orchestrate" && canLeadOrchestration ? "orchestrate" : "solo";
  const orchestrationDegradedReason: OrchestrationDegradedReason | null =
    preferredOrchestrationMode === "orchestrate" && !canLeadOrchestration
      ? leadUnavailableReason
      : null;

  return {
    preferredOrchestrationMode,
    effectiveOrchestrationMode,
    canRunAsWorker,
    canLeadOrchestration,
    orchestrationDegradedReason,
    leadUnavailableReason,
  };
}

export const ProviderRequestKind = Schema.Literals([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
]);
export type ProviderRequestKind = typeof ProviderRequestKind.Type;

export const ProviderApprovalDecision = Schema.Literals([
  "accept",
  "acceptForSession",
  "acceptAlways",
  "decline",
  "cancel",
]);
export type ProviderApprovalDecision = typeof ProviderApprovalDecision.Type;

// Why an approval reached the user although the thread runs with full access:
// the user's own ask rule, or a check the provider enforces even when bypassed.
export const ProviderApprovalFullAccessOverride = Schema.Literals(["ask_rule", "provider_check"]);
export type ProviderApprovalFullAccessOverride = typeof ProviderApprovalFullAccessOverride.Type;

export const ProviderApprovalOption = Schema.Struct({
  decision: ProviderApprovalDecision,
  label: TrimmedNonEmptyString,
  warning: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderApprovalOption = typeof ProviderApprovalOption.Type;

/**
 * What an approval to run a repository's push hooks names. Clients show it as the request's
 * details; the item's `prompt` stays the whole question in one sentence.
 */
export const ProviderApprovalPushHooks = Schema.Struct({
  branch: Schema.String,
  /** Hook files, relative to the checkout when they are in it. */
  files: Schema.Array(Schema.String),
  /** Hooks Git's configuration defines. */
  commands: Schema.Array(Schema.Struct({ name: Schema.String, command: Schema.String })),
});
export type ProviderApprovalPushHooks = typeof ProviderApprovalPushHooks.Type;

export const ProviderUserInputAnswers = Schema.Record(Schema.String, Schema.Unknown);
export type ProviderUserInputAnswers = typeof ProviderUserInputAnswers.Type;

export const UserInputAttachments = Schema.Record(
  Schema.String,
  Schema.Array(Schema.Union([ChatImageAttachment, ChatFileAttachment])).pipe(
    Schema.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS)),
  ),
);
export type UserInputAttachments = typeof UserInputAttachments.Type;

export const UserInputAttachmentAnswerPayload = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  questionTextById: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  answers: ProviderUserInputAnswers,
  attachmentsByQuestionId: UserInputAttachments,
});
export type UserInputAttachmentAnswerPayload = typeof UserInputAttachmentAnswerPayload.Type;
