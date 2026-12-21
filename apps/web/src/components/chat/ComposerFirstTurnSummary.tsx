import type { EffectiveOrchestrationState, RuntimeMode } from "@n1code/contracts";
import { msg, useGT, useMessages } from "gt-react";
import {
  FolderIcon,
  GitBranchIcon,
  NetworkIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TriangleAlertIcon,
  UserIcon,
} from "lucide-react";

import { m, type MessageResolver } from "../../i18n/messages";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import {
  formatSummaryDirectoryName,
  orchestrationDegradedPreferenceNote,
  orchestrationDegradedReasonText,
  orchestrationEffectiveRoleLabel,
} from "./orchestrationCapability";
import { runtimeModeConfig } from "./runtimeModeConfig";

export function orchestrationDegradedBannerItem(
  state: EffectiveOrchestrationState,
  resolve: MessageResolver = m,
): ComposerBannerStackItem | null {
  const reason = state.orchestrationDegradedReason;
  if (reason === null || reason === "subagent_thread" || reason === "side_chat") return null;
  return {
    id: `orchestration-degraded:${reason}`,
    variant: "warning",
    group: "environment",
    icon: <TriangleAlertIcon className="text-warning" />,
    title: resolve(msg("Orchestrate degraded to Solo")),
    description: orchestrationDegradedPreferenceNote(reason, resolve),
  };
}

export interface ComposerFirstTurnSummaryProps {
  readonly workspaceCwd: string | null;
  readonly envMode: "local" | "worktree";
  readonly runtimeMode: RuntimeMode;
  readonly orchestrationState: EffectiveOrchestrationState;
}

/**
 * Lightweight pre-first-turn summary surfacing effective workspace directory/mode,
 * runtime permissions (highlighting full access), and effective orchestration role.
 */
export function ComposerFirstTurnSummary({
  workspaceCwd,
  envMode,
  runtimeMode,
  orchestrationState,
}: ComposerFirstTurnSummaryProps) {
  const gt = useGT();
  const messages = useMessages();
  const isFullAccess = runtimeMode === "full-access";
  const isDegraded = orchestrationState.orchestrationDegradedReason !== null;
  const runtimeLabel = messages(runtimeModeConfig[runtimeMode].label);
  const roleLabel = orchestrationEffectiveRoleLabel(orchestrationState, messages);
  const workspaceModeLabel = envMode === "worktree" ? gt`Worktree` : gt`Local`;
  const directoryName = workspaceCwd ? formatSummaryDirectoryName(workspaceCwd) : null;
  const roleTooltip =
    orchestrationState.orchestrationDegradedReason !== null
      ? orchestrationDegradedPreferenceNote(
          orchestrationState.orchestrationDegradedReason,
          messages,
        )
      : orchestrationState.leadUnavailableReason !== null
        ? orchestrationDegradedReasonText(orchestrationState.leadUnavailableReason, messages)
        : orchestrationState.effectiveOrchestrationMode === "orchestrate"
          ? gt`Lead CLI can delegate subtasks and merge child worktrees.`
          : gt`Single-agent mode with multi-CLI delegation disabled.`;

  return (
    <div
      data-composer-first-turn-summary="true"
      data-runtime-mode={runtimeMode}
      data-effective-orchestration-mode={orchestrationState.effectiveOrchestrationMode}
      data-orchestration-degraded-reason={orchestrationState.orchestrationDegradedReason ?? ""}
      className="flex flex-wrap items-center gap-x-2.5 gap-y-1 px-2 pt-1.5 text-2xs text-muted-foreground select-none"
    >
      {directoryName !== null && workspaceCwd !== null ? (
        <SharedTooltipTrigger
          render={
            <span
              data-summary-workspace="true"
              className="inline-flex min-w-0 max-w-56 items-center gap-1"
            />
          }
          label={workspaceCwd}
          side="top"
        >
          {envMode === "worktree" ? (
            <GitBranchIcon aria-hidden="true" className="size-3 shrink-0 opacity-75" />
          ) : (
            <FolderIcon aria-hidden="true" className="size-3 shrink-0 opacity-75" />
          )}
          <span className="truncate">{gt`${{ workspaceModeLabel }} · ${{ directoryName }}`}</span>
        </SharedTooltipTrigger>
      ) : null}

      <SharedTooltipTrigger
        render={
          <span
            data-summary-permissions={runtimeMode}
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5",
              isFullAccess && "bg-warning/12 font-medium text-warning",
            )}
          />
        }
        label={
          isFullAccess
            ? gt`Full access lets the agent run commands and edit files without asking.`
            : messages(runtimeModeConfig[runtimeMode].description)
        }
        side="top"
      >
        {isFullAccess ? (
          <ShieldAlertIcon aria-hidden="true" className="size-3 shrink-0" />
        ) : (
          <ShieldCheckIcon aria-hidden="true" className="size-3 shrink-0 opacity-75" />
        )}
        <span>{runtimeLabel}</span>
      </SharedTooltipTrigger>

      <SharedTooltipTrigger
        render={
          <span
            data-summary-orchestration-role={orchestrationState.effectiveOrchestrationMode}
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5",
              isDegraded && "bg-warning/12 font-medium text-warning",
            )}
          />
        }
        label={roleTooltip}
        side="top"
      >
        {isDegraded ? (
          <TriangleAlertIcon aria-hidden="true" className="size-3 shrink-0" />
        ) : orchestrationState.effectiveOrchestrationMode === "orchestrate" ? (
          <NetworkIcon aria-hidden="true" className="size-3 shrink-0 opacity-75" />
        ) : (
          <UserIcon aria-hidden="true" className="size-3 shrink-0 opacity-75" />
        )}
        <span>{roleLabel}</span>
      </SharedTooltipTrigger>
    </div>
  );
}
