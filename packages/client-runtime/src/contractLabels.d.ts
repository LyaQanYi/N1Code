/**
 * Translatable copies of the English labels in `@n1code/contracts` helpers. Same ids, same
 * English; apps call these instead of the contracts helpers so the text follows the UI language.
 */
import {
  type BrowserImportFailureReason,
  type ManagedPolicySummary,
  type ProjectCloneSnapshot,
  type ProjectCloneStage,
  type ProviderRuntimeModeLimit,
  type RuntimeMode,
  type WorktreeSetupStageId,
} from "@n1code/contracts";
import type { IdleCompactionMode } from "@n1code/contracts/settings";
import type { M } from "gt-i18n";
/** @public */
export declare function worktreeSetupStageLabel(id: WorktreeSetupStageId, resolve?: M): string;
export declare function runStopReasonLabel(reason: string, resolve?: M): string;
/** @public */
export declare function projectCloneStageLabel(stage: ProjectCloneStage, resolve?: M): string;
/** @public */
export declare function projectCloneProgressSummary(
  snapshot: Pick<ProjectCloneSnapshot, "stage" | "percent" | "detail" | "stalled">,
  resolve?: M,
): string;
/** @public */
export declare function managedUpdatesMessage(organization: string, resolve?: M): string;
/** @public */
export declare function managedNightlyDeniedMessage(organization: string, resolve?: M): string;
/** @public */
export declare function managedUpdatesDenial(
  summary: ManagedPolicySummary | undefined,
  resolve?: M,
): string | undefined;
/** @public */
export declare function managedRuntimeModeCeilingMessage(
  organization: string,
  ceiling: RuntimeMode,
  resolve?: M,
): string;
/** @public */
export declare function managedRuntimeModeDenial(
  summary: ManagedPolicySummary | undefined,
  mode: RuntimeMode,
  resolve?: M,
): string | undefined;
/** Why a provider cannot run `mode` in the current folder, or undefined when it can. */
export declare function providerRuntimeModeLimitMessage(
  limits: ReadonlyArray<ProviderRuntimeModeLimit> | undefined,
  mode: RuntimeMode,
  resolve?: M,
): string | undefined;
export type ManagedCapability =
  | "remoteClients"
  | "connect"
  | "webhookTasks"
  | "browserCookieImport"
  | "previewTunnel"
  | "worktreeLayoutCommands";
/** @public */
export declare function managedCapabilityDenial(
  summary: ManagedPolicySummary | undefined,
  capability: ManagedCapability,
  resolve?: M,
): string | undefined;
/** @public Labels for `IDLE_COMPACTION_MODES` values, plus the per-instance "default". */
export declare function idleCompactionModeLabel(
  mode: IdleCompactionMode | "default",
  resolve?: M,
): string;
/** @public `BROWSER_IMPORT_FAILURE_COPY[reason]`, translated. */
export declare function browserImportFailureMessage(
  reason: BrowserImportFailureReason,
  resolve?: M,
): string;
/** @public A source-control `installHint`, translated when it is one of the server's fixed hints. */
export declare function sourceControlInstallHintText(hint: string, resolve?: M): string;
