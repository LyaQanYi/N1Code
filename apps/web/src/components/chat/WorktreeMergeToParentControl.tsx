import type {
  EnvironmentId,
  GitCollectAndMergeStrategy,
  GitCollectAndMergeWorktreeResult,
  ThreadId,
} from "@n1code/contracts";
import { errorDisplayMessage } from "@n1code/client-runtime/errors";
import { threadRuntimeIsActive } from "@n1code/client-runtime/state/shell";
import { squashAtomCommandFailure } from "@n1code/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowDownToLineIcon,
  CheckCircle2Icon,
  Loader2Icon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useOrchestrationPreferences } from "~/orchestrationPreferences";
import { useQuietThreadShell } from "~/state/entities";
import { gitEnvironment } from "~/state/git";
import { useAtomCommand } from "~/state/use-atom-command";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

function mergeActionKey(strategy: GitCollectAndMergeStrategy, cleanupWorktree: boolean): string {
  return `${strategy}:${cleanupWorktree ? "clean" : "keep"}`;
}

function formatShortSha(sha: string | null | undefined): string | null {
  const trimmed = sha?.trim();
  return trimmed && trimmed.length > 0 ? trimmed.slice(0, 8) : null;
}

function formatBranchLabel(branch: string | null | undefined, detachedLabel: string): string {
  const trimmed = branch?.trim();
  if (!trimmed || trimmed === "HEAD") {
    return detachedLabel;
  }
  return trimmed;
}

export function formatWorktreeMergeRoute(input: {
  readonly childBranch: string | null | undefined;
  readonly parentBranch: string | null | undefined;
  readonly routeSource: Pick<
    GitCollectAndMergeWorktreeResult,
    "childBranch" | "targetBranch" | "childHeadSha" | "targetHeadSha"
  > | null;
  readonly detachedLabel: string;
}): {
  readonly childLabel: string;
  readonly targetLabel: string | null;
} {
  const displayChildBranch = formatBranchLabel(
    input.routeSource?.childBranch ?? input.childBranch,
    input.detachedLabel,
  );
  const displayTargetBranch = input.routeSource?.targetBranch
    ? formatBranchLabel(input.routeSource.targetBranch, input.detachedLabel)
    : input.parentBranch
      ? formatBranchLabel(input.parentBranch, input.detachedLabel)
      : null;
  const childShortSha = formatShortSha(input.routeSource?.childHeadSha);
  const targetShortSha = formatShortSha(input.routeSource?.targetHeadSha);
  return {
    childLabel: childShortSha ? `${displayChildBranch}@${childShortSha}` : displayChildBranch,
    targetLabel:
      displayTargetBranch === null
        ? null
        : targetShortSha
          ? `${displayTargetBranch}@${targetShortSha}`
          : displayTargetBranch,
  };
}

export function resolveWorktreeMergeClick(input: {
  readonly strategy: GitCollectAndMergeStrategy;
  readonly cleanupWorktree: boolean;
  readonly confirmCleanupKey: string | null;
  readonly confirmStaleKey: string | null;
}):
  | {
      readonly type: "run";
      readonly strategy: GitCollectAndMergeStrategy;
      readonly cleanupWorktree: boolean;
    }
  | { readonly type: "confirm_cleanup"; readonly actionKey: string } {
  const actionKey = mergeActionKey(input.strategy, input.cleanupWorktree);
  if (input.strategy === "diff_only") {
    return { type: "run", strategy: "diff_only", cleanupWorktree: false };
  }
  if (input.confirmStaleKey === actionKey) {
    return { type: "run", strategy: input.strategy, cleanupWorktree: input.cleanupWorktree };
  }
  if (input.cleanupWorktree && input.confirmCleanupKey !== actionKey) {
    return { type: "confirm_cleanup", actionKey };
  }
  return { type: "run", strategy: input.strategy, cleanupWorktree: input.cleanupWorktree };
}

export function reduceWorktreeMergeResult(input: {
  readonly actionKey: string;
  readonly currentPreviewSnapshot: GitCollectAndMergeWorktreeResult | null;
  readonly result: GitCollectAndMergeWorktreeResult;
}): {
  readonly lastResult: GitCollectAndMergeWorktreeResult;
  readonly previewSnapshot: GitCollectAndMergeWorktreeResult | null;
  readonly confirmStaleKey: string | null;
} {
  if (input.result.strategy === "diff_only" && input.result.errorCode === null) {
    return {
      lastResult: input.result,
      previewSnapshot: input.result,
      confirmStaleKey: null,
    };
  }
  if (input.result.errorCode === "SNAPSHOT_STALE") {
    return {
      lastResult: input.result,
      previewSnapshot: input.result,
      confirmStaleKey: input.actionKey,
    };
  }
  if (input.result.merged) {
    return {
      lastResult: input.result,
      previewSnapshot: null,
      confirmStaleKey: null,
    };
  }
  return {
    lastResult: input.result,
    previewSnapshot: input.currentPreviewSnapshot,
    confirmStaleKey: null,
  };
}

export function WorktreeMergeToParentControl(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly worktreePath: string | null;
}) {
  // Key on environmentId + threadId so switching threads or environments unmounts the old control
  // (invalidating any in-flight merge response) and resets all local confirmation/result state.
  return (
    <WorktreeMergeToParentControlInner
      key={`${props.environmentId}:${props.threadId}`}
      {...props}
    />
  );
}

function WorktreeMergeToParentControlInner(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly worktreePath: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const [orchestrationPreferences] = useOrchestrationPreferences();
  const shell = useQuietThreadShell({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const parentShell = useQuietThreadShell(
    shell?.lineage.parentThreadId
      ? { environmentId: props.environmentId, threadId: shell.lineage.parentThreadId }
      : null,
  );
  const collectAndMerge = useAtomCommand(gitEnvironment.collectAndMergeWorktree, {
    reportFailure: false,
  });
  const [pendingStrategy, setPendingStrategy] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<GitCollectAndMergeWorktreeResult | null>(null);
  const [previewSnapshot, setPreviewSnapshot] = useState<GitCollectAndMergeWorktreeResult | null>(
    null,
  );
  const [errorText, setErrorText] = useState<string | null>(null);
  /** The clean action awaiting its second click, so one stray click cannot delete a worktree. */
  const [confirmCleanupKey, setConfirmCleanupKey] = useState<string | null>(null);
  /** Action awaiting re-confirmation after a SNAPSHOT_STALE response updated the preview. */
  const [confirmStaleKey, setConfirmStaleKey] = useState<string | null>(null);
  const childRunning = threadRuntimeIsActive(shell?.runtime ?? null);

  if (childRunning && confirmCleanupKey !== null) {
    setConfirmCleanupKey(null);
  }
  if (childRunning && confirmStaleKey !== null) {
    setConfirmStaleKey(null);
  }
  const mountedRef = useRef(true);
  const requestGenerationRef = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount lifetime so an async merge response for a switched-away thread never writes back
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (shell?.lineage.relationshipToParent !== "subagent" || props.worktreePath === null) {
    return null;
  }

  const runMerge = async (strategy: GitCollectAndMergeStrategy, cleanupWorktree: boolean) => {
    const actionKey = mergeActionKey(strategy, cleanupWorktree);
    const requestGeneration = ++requestGenerationRef.current;
    const snapshotId =
      strategy !== "diff_only" ? (previewSnapshot?.snapshotId ?? undefined) : undefined;
    setPendingStrategy(actionKey);
    setErrorText(null);
    setConfirmCleanupKey(null);
    setConfirmStaleKey(null);
    const result = await collectAndMerge({
      environmentId: props.environmentId,
      input: {
        childThreadId: props.threadId,
        strategy,
        cleanupWorktree,
        ...(snapshotId ? { snapshotId } : {}),
      },
    });
    if (!mountedRef.current || requestGenerationRef.current !== requestGeneration) return;
    setPendingStrategy(null);
    if (result._tag === "Success") {
      const next = reduceWorktreeMergeResult({
        actionKey,
        currentPreviewSnapshot: previewSnapshot,
        result: result.value,
      });
      setLastResult(next.lastResult);
      setPreviewSnapshot(next.previewSnapshot);
      setConfirmStaleKey(next.confirmStaleKey);
    } else {
      setErrorText(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          gt`Could not merge worktree branch into parent.`,
      );
    }
  };

  const handleMergeClick = (strategy: GitCollectAndMergeStrategy, cleanupWorktree: boolean) => {
    const decision = resolveWorktreeMergeClick({
      strategy,
      cleanupWorktree,
      confirmCleanupKey,
      confirmStaleKey,
    });
    if (decision.type === "confirm_cleanup") {
      setConfirmCleanupKey(decision.actionKey);
      return;
    }
    void runMerge(decision.strategy, decision.cleanupWorktree);
  };

  const preferredStrategy = orchestrationPreferences.defaultMergeStrategy;
  // diff_only is read-only inspection; never pair it with destructive worktree cleanup.
  const preferredCleanup =
    preferredStrategy !== "diff_only" && orchestrationPreferences.cleanupWorktreeAfterMerge;
  const primaryLabel =
    preferredStrategy === "diff_only"
      ? gt`Inspect Diff`
      : preferredStrategy === "merge"
        ? preferredCleanup
          ? gt`Merge & Clean`
          : gt`Merge Commit`
        : preferredCleanup
          ? gt`Squash & Clean`
          : gt`Squash Merge`;
  const primaryKey = mergeActionKey(preferredStrategy, preferredCleanup);

  // A diff without cleanup only reads; every other action rewrites the parent or deletes the branch.
  const runningLocked = (strategy: GitCollectAndMergeStrategy, cleanupWorktree: boolean) =>
    childRunning && (strategy !== "diff_only" || cleanupWorktree);
  const confirmCleanRequested = confirmCleanupKey !== null;
  const confirmStaleRequested = confirmStaleKey !== null;
  const cleanTooltipLabel = (actionKey: string) =>
    confirmCleanupKey === actionKey
      ? gt`Click again to remove this child's worktree and branch.`
      : gt`Asks for a second click: this removes the child's worktree and branch.`;
  const isResultError = lastResult !== null && lastResult.errorCode !== null;
  const isResultSuccess =
    lastResult !== null &&
    lastResult.errorCode === null &&
    (lastResult.merged || lastResult.strategy === "diff_only");

  const detachedLabel = gt`detached HEAD`;
  const route = formatWorktreeMergeRoute({
    childBranch: shell.branch,
    parentBranch: parentShell?.branch,
    routeSource: previewSnapshot ?? lastResult,
    detachedLabel,
  });

  const mergeButtonClassName = (actionKey: string, destructive: boolean) =>
    cn(
      "inline-flex h-6 items-center gap-1 rounded border px-2 font-medium transition-colors disabled:opacity-50",
      destructive || confirmCleanupKey === actionKey || confirmStaleKey === actionKey
        ? "border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/20"
        : "border-border/70 bg-background text-foreground hover:bg-accent",
    );

  const primaryButton = (() => {
    const locked = runningLocked(preferredStrategy, preferredCleanup);
    const button = (
      <button
        type="button"
        disabled={pendingStrategy !== null || locked}
        onClick={() => handleMergeClick(preferredStrategy, preferredCleanup)}
        className={mergeButtonClassName(primaryKey, false)}
      >
        {pendingStrategy === primaryKey ? (
          <Loader2Icon className="size-3 animate-spin" />
        ) : confirmCleanupKey === primaryKey || confirmStaleKey === primaryKey ? (
          <AlertTriangleIcon className="size-3" />
        ) : null}
        {primaryLabel}
      </button>
    );
    return preferredCleanup ? (
      <SharedTooltipTrigger render={button} label={cleanTooltipLabel(primaryKey)} side="top" />
    ) : (
      button
    );
  })();

  return (
    <div
      data-n1-worktree-merge-control
      className="mt-2 flex flex-col gap-1.5 rounded-md border border-border/60 bg-muted/20 p-2 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <ArrowDownToLineIcon className="size-3.5 text-primary" />
          {gt`Merge Worktree to Parent`}
        </span>
        <div
          data-n1-worktree-merge-route
          className="flex flex-wrap items-center gap-1 font-mono text-2xs text-muted-foreground"
        >
          <code className="max-w-44 truncate rounded bg-muted px-1 py-0.5 text-foreground">
            {route.childLabel}
          </code>
          {route.targetLabel ? (
            <>
              <span aria-hidden="true">→</span>
              <code className="max-w-44 truncate rounded bg-muted px-1 py-0.5 text-foreground">
                {route.targetLabel}
              </code>
            </>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {primaryButton}
        {preferredStrategy !== "diff_only" ? (
          <button
            type="button"
            disabled={pendingStrategy !== null}
            onClick={() => handleMergeClick("diff_only", false)}
            className="inline-flex h-6 items-center gap-1 rounded border border-border/70 bg-background px-2 font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
          >
            {pendingStrategy === "diff_only:keep" ? (
              <Loader2Icon className="size-3 animate-spin" />
            ) : null}
            {gt`Inspect Diff`}
          </button>
        ) : null}
        {preferredStrategy !== "squash" || preferredCleanup ? (
          <button
            type="button"
            disabled={pendingStrategy !== null || childRunning}
            onClick={() => handleMergeClick("squash", false)}
            className={mergeButtonClassName("squash:keep", false)}
          >
            {pendingStrategy === "squash:keep" ? (
              <Loader2Icon className="size-3 animate-spin" />
            ) : confirmStaleKey === "squash:keep" ? (
              <AlertTriangleIcon className="size-3" />
            ) : null}
            {gt`Squash Merge`}
          </button>
        ) : null}
        {preferredStrategy !== "merge" || preferredCleanup ? (
          <button
            type="button"
            disabled={pendingStrategy !== null || childRunning}
            onClick={() => handleMergeClick("merge", false)}
            className={mergeButtonClassName("merge:keep", false)}
          >
            {pendingStrategy === "merge:keep" ? (
              <Loader2Icon className="size-3 animate-spin" />
            ) : confirmStaleKey === "merge:keep" ? (
              <AlertTriangleIcon className="size-3" />
            ) : null}
            {gt`Merge Commit`}
          </button>
        ) : null}
        {preferredStrategy !== "squash" || !preferredCleanup ? (
          <SharedTooltipTrigger
            render={
              <button
                type="button"
                disabled={pendingStrategy !== null || childRunning}
                onClick={() => handleMergeClick("squash", true)}
                className={mergeButtonClassName("squash:clean", true)}
              >
                {pendingStrategy === "squash:clean" ? (
                  <Loader2Icon className="size-3 animate-spin" />
                ) : confirmCleanupKey === "squash:clean" || confirmStaleKey === "squash:clean" ? (
                  <AlertTriangleIcon className="size-3" />
                ) : null}
                {gt`Squash & Clean`}
              </button>
            }
            label={cleanTooltipLabel("squash:clean")}
            side="top"
          />
        ) : null}
      </div>

      {childRunning ? (
        <p className="text-2xs text-muted-foreground">
          {gt`This thread is still running. Merging unlocks when its run finishes.`}
        </p>
      ) : null}
      {confirmCleanRequested ? (
        <p className="rounded bg-destructive/10 p-1.5 text-destructive">
          {gt`Cleaning deletes this child's worktree and its branch. Click the highlighted button again to confirm.`}
        </p>
      ) : null}
      {confirmStaleRequested ? (
        <p className="rounded bg-destructive/10 p-1.5 text-destructive">
          {gt`Branch or worktree state changed since your last diff preview. Review the updated diff and click the highlighted button again to confirm.`}
        </p>
      ) : null}

      {errorText ? (
        <div className="flex items-start gap-1.5 rounded bg-destructive/10 p-1.5 text-destructive">
          <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
          <span>{errorText}</span>
        </div>
      ) : null}

      {lastResult ? (
        <div
          className={
            isResultError
              ? "flex flex-col gap-1.5 rounded bg-destructive/10 p-1.5 text-destructive"
              : isResultSuccess
                ? "flex flex-col gap-1.5 rounded bg-primary/10 p-1.5 text-primary"
                : "flex flex-col gap-1.5 rounded bg-muted/60 p-1.5 text-foreground"
          }
        >
          <div className="flex items-start gap-1.5">
            {isResultError ? (
              <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
            ) : (
              <CheckCircle2Icon className="mt-0.5 size-3.5 shrink-0" />
            )}
            <div className="min-w-0 flex-1 space-y-0.5">
              <p className="break-words">{lastResult.message}</p>
              {lastResult.changedFiles.length > 0 ? (
                <p className="font-mono text-2xs opacity-85">
                  {lastResult.diffTruncated
                    ? gt`${lastResult.changedFiles.length} file(s) · +${lastResult.insertions} -${lastResult.deletions} (truncated)`
                    : gt`${lastResult.changedFiles.length} file(s) · +${lastResult.insertions} -${lastResult.deletions}`}
                </p>
              ) : null}
              {lastResult.conflictFiles.length > 0 ? (
                <p className="font-mono text-2xs opacity-85">
                  {lastResult.conflictFiles.join(", ")}
                </p>
              ) : null}
              {lastResult.worktreeCleaned &&
              lastResult.branchDeleted === false &&
              lastResult.branchDeleteError ? (
                <p className="rounded bg-destructive/10 p-1 font-mono text-2xs text-destructive">
                  {lastResult.branchDeleteError}
                </p>
              ) : null}
            </div>
          </div>
          {lastResult.diff ? (
            <pre className="max-h-56 overflow-auto rounded border border-border/60 bg-background/90 p-1.5 font-mono text-2xs whitespace-pre text-foreground">
              {lastResult.diff}
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
