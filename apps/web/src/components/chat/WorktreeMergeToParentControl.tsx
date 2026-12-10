import type {
  EnvironmentId,
  GitCollectAndMergeStrategy,
  GitCollectAndMergeWorktreeResult,
  ThreadId,
} from "@n1code/contracts";
import { useGT } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowDownToLineIcon,
  CheckCircle2Icon,
  Loader2Icon,
} from "lucide-react";
import { useState } from "react";

import { useOrchestrationPreferences } from "~/orchestrationPreferences";
import { useQuietThreadShell } from "~/state/entities";
import { gitEnvironment } from "~/state/git";
import { useAtomCommand } from "~/state/use-atom-command";

export function WorktreeMergeToParentControl(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly worktreePath: string | null;
}) {
  const gt = useGT();
  const [orchestrationPreferences] = useOrchestrationPreferences();
  const shell = useQuietThreadShell({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const collectAndMerge = useAtomCommand(gitEnvironment.collectAndMergeWorktree, {
    reportFailure: false,
  });
  const [pendingStrategy, setPendingStrategy] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<GitCollectAndMergeWorktreeResult | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  if (shell?.lineage.relationshipToParent !== "subagent" || props.worktreePath === null) {
    return null;
  }

  const runMerge = async (strategy: GitCollectAndMergeStrategy, cleanupWorktree: boolean) => {
    const label = `${strategy}:${cleanupWorktree ? "clean" : "keep"}`;
    setPendingStrategy(label);
    setErrorText(null);
    const result = await collectAndMerge({
      environmentId: props.environmentId,
      input: {
        childThreadId: props.threadId,
        strategy,
        cleanupWorktree,
      },
    });
    setPendingStrategy(null);
    if (result._tag === "Success") {
      setLastResult(result.value);
    } else {
      setErrorText(gt`Could not merge worktree branch into parent.`);
    }
  };

  const preferredStrategy = orchestrationPreferences.defaultMergeStrategy;
  const preferredCleanup = orchestrationPreferences.cleanupWorktreeAfterMerge;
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
  const primaryKey = `${preferredStrategy}:${preferredCleanup ? "clean" : "keep"}`;

  const isResultError = lastResult !== null && lastResult.errorCode !== null;
  const isResultSuccess =
    lastResult !== null &&
    lastResult.errorCode === null &&
    (lastResult.merged || lastResult.strategy === "diff_only");

  return (
    <div
      data-n1-worktree-merge-control
      className="mt-2 flex flex-col gap-1.5 rounded-md border border-border/60 bg-muted/20 p-2 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <ArrowDownToLineIcon className="size-3.5 text-primary" />
          {gt`Merge Worktree to Parent`}
        </span>
        {shell.branch ? (
          <code className="max-w-36 truncate rounded bg-muted px-1 py-0.5 font-mono text-2xs text-muted-foreground">
            {shell.branch}
          </code>
        ) : null}
      </div>

      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          disabled={pendingStrategy !== null}
          onClick={() => void runMerge(preferredStrategy, preferredCleanup)}
          className="inline-flex h-6 items-center gap-1 rounded border border-primary/40 bg-primary/10 px-2 font-medium text-primary transition-colors hover:bg-primary/20 disabled:opacity-50"
        >
          {pendingStrategy === primaryKey ? <Loader2Icon className="size-3 animate-spin" /> : null}
          {primaryLabel}
        </button>
        {preferredStrategy !== "squash" || preferredCleanup ? (
          <button
            type="button"
            disabled={pendingStrategy !== null}
            onClick={() => void runMerge("squash", false)}
            className="inline-flex h-6 items-center gap-1 rounded border border-border/70 bg-background px-2 font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
          >
            {pendingStrategy === "squash:keep" ? (
              <Loader2Icon className="size-3 animate-spin" />
            ) : null}
            {gt`Squash Merge`}
          </button>
        ) : null}
        {preferredStrategy !== "merge" || preferredCleanup ? (
          <button
            type="button"
            disabled={pendingStrategy !== null}
            onClick={() => void runMerge("merge", false)}
            className="inline-flex h-6 items-center gap-1 rounded border border-border/70 bg-background px-2 font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
          >
            {pendingStrategy === "merge:keep" ? (
              <Loader2Icon className="size-3 animate-spin" />
            ) : null}
            {gt`Merge Commit`}
          </button>
        ) : null}
        {preferredStrategy !== "squash" || !preferredCleanup ? (
          <button
            type="button"
            disabled={pendingStrategy !== null}
            onClick={() => void runMerge("squash", true)}
            className="inline-flex h-6 items-center gap-1 rounded border border-border/70 bg-background px-2 font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
          >
            {pendingStrategy === "squash:clean" ? (
              <Loader2Icon className="size-3 animate-spin" />
            ) : null}
            {gt`Squash & Clean`}
          </button>
        ) : null}
      </div>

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
