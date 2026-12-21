// @effect-diagnostics-next-line nodeBuiltinImport:off -- Same lease key as turn startup.
import * as NodePath from "node:path";

import type {
  GitCollectAndMergeStrategy,
  GitCollectAndMergeWorktreeResult,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
  ProjectId,
  ThreadId,
} from "@n1code/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { collectAndMergeWorktree, readWorktreeHeadSha } from "./WorktreeCollectMergeService.ts";

export type WorktreeMergeThreadLookupError =
  | Orchestrator.OrchestratorV2Error
  | ProjectionStore.ProjectionStoreV2Error
  | Error;

export const NON_TERMINAL_MERGE_BLOCKING_RUN_STATUSES = [
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
] as const satisfies ReadonlyArray<OrchestrationV2Run["status"]>;

const NON_TERMINAL_MERGE_BLOCKING_RUN_STATUS_SET = new Set<OrchestrationV2Run["status"]>(
  NON_TERMINAL_MERGE_BLOCKING_RUN_STATUSES,
);

const WorktreeMergeCoordinationErrorCode = Schema.Literals([
  "child_lookup_failed",
  "child_not_found",
  "not_delegated_child",
  "child_missing_worktree",
  "child_snapshot_stale",
  "child_runs_lookup_failed",
  "child_runs_active",
  "parent_lookup_failed",
  "parent_not_found",
  "project_lookup_failed",
  "parent_workspace_unresolvable",
  "intermediate_parent_busy",
  "intermediate_parent_restricted",
  "invalid_strategy_options",
]);
export type WorktreeMergeCoordinationErrorCode = typeof WorktreeMergeCoordinationErrorCode.Type;

export class WorktreeMergeCoordinationError extends Schema.TaggedError<
  WorktreeMergeCoordinationError,
  { readonly brand: unique symbol }
>()("WorktreeMergeCoordinationError", {
  code: WorktreeMergeCoordinationErrorCode,
  detail: Schema.String,
  cwd: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface MergeTargetDependencies {
  readonly threadManagement: {
    readonly getThreadShell: (
      threadId: ThreadId,
    ) => Effect.Effect<OrchestrationV2ThreadShell | null, WorktreeMergeThreadLookupError>;
    readonly getThreadRecords: (
      threadId: ThreadId,
      fields: ReadonlyArray<"runs">,
      filter?: { readonly runStatuses?: ReadonlyArray<OrchestrationV2Run["status"]> },
    ) => Effect.Effect<
      { readonly runs: ReadonlyArray<OrchestrationV2Run> },
      WorktreeMergeThreadLookupError
    >;
  };
  readonly projectService: Pick<ProjectService.ProjectService["Service"], "getById">;
}

export interface KnownParentThreadRef {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly deletedAt: unknown;
}

export interface ResolveMergeTargetInput {
  readonly childThreadId: ThreadId;
  readonly expectedParentThreadId?: ThreadId | undefined;
  readonly knownParentThread?: KnownParentThreadRef | undefined;
}

export interface ResolvedMergeTarget {
  readonly childShell: OrchestrationV2ThreadShell;
  readonly childWorktreePath: string;
  readonly parentThreadId: ThreadId | null;
  readonly parentCwd: string;
}

function errorCauseDetail(cause: unknown): string {
  if (cause instanceof Error && cause.message.length > 0) {
    return cause.message;
  }
  if (
    typeof cause === "object" &&
    cause !== null &&
    "message" in cause &&
    typeof cause.message === "string" &&
    cause.message.length > 0
  ) {
    return cause.message;
  }
  return String(cause);
}

/**
 * Resolves the merge target checkout for a child worktree thread fail-closed.
 * Only falls back to project.workspaceRoot when the parent thread is confirmed to exist with no worktree
 * (or the child thread has no parentThreadId in lineage). Never masks lookup failures or missing parent records.
 */
export const resolveMergeTarget = Effect.fn("WorktreeMergeCoordination.resolveMergeTarget")(
  function* (
    input: ResolveMergeTargetInput,
    deps: MergeTargetDependencies,
  ): Effect.fn.Return<ResolvedMergeTarget, WorktreeMergeCoordinationError> {
    const childShell = yield* deps.threadManagement.getThreadShell(input.childThreadId).pipe(
      Effect.mapError(
        (cause) =>
          new WorktreeMergeCoordinationError({
            code: "child_lookup_failed",
            cwd: "",
            detail: `Failed to load child thread ${input.childThreadId}: ${errorCauseDetail(cause)}`,
            cause,
          }),
      ),
    );
    if (
      childShell === null ||
      (childShell.deletedAt !== null && childShell.deletedAt !== undefined)
    ) {
      return yield* new WorktreeMergeCoordinationError({
        code: "child_not_found",
        cwd: "",
        detail: `Child thread ${input.childThreadId} was not found.`,
      });
    }
    if (
      input.expectedParentThreadId !== undefined &&
      childShell.lineage.parentThreadId !== input.expectedParentThreadId &&
      childShell.lineage.rootThreadId !== input.expectedParentThreadId
    ) {
      return yield* new WorktreeMergeCoordinationError({
        code: "not_delegated_child",
        cwd: childShell.worktreePath ?? "",
        detail: `Thread ${input.childThreadId} is not a delegated child of ${input.expectedParentThreadId}.`,
      });
    }
    if (childShell.worktreePath === null) {
      return yield* new WorktreeMergeCoordinationError({
        code: "child_missing_worktree",
        cwd: "",
        detail: `Thread ${input.childThreadId} does not run in an isolated worktree.`,
      });
    }

    const resolveProjectWorkspaceRoot = (projectId: ProjectId) =>
      deps.projectService.getById(projectId).pipe(
        Effect.mapError(
          (cause) =>
            new WorktreeMergeCoordinationError({
              code: "project_lookup_failed",
              cwd: childShell.worktreePath ?? "",
              detail: `Failed to resolve project ${projectId}: ${errorCauseDetail(cause)}`,
              cause,
            }),
        ),
        Effect.flatMap((project) => {
          const workspaceRoot = Option.getOrUndefined(project)?.workspaceRoot;
          if (!workspaceRoot) {
            return Effect.fail(
              new WorktreeMergeCoordinationError({
                code: "parent_workspace_unresolvable",
                cwd: childShell.worktreePath ?? "",
                detail: `Could not resolve parent workspace directory for thread ${input.childThreadId}.`,
              }),
            );
          }
          return Effect.succeed(workspaceRoot);
        }),
      );

    const parentThreadId = childShell.lineage.parentThreadId;
    let parentCwd: string;
    if (parentThreadId !== null) {
      const parentThread =
        input.knownParentThread !== undefined && input.knownParentThread.id === parentThreadId
          ? input.knownParentThread
          : yield* deps.threadManagement.getThreadShell(parentThreadId).pipe(
              Effect.mapError(
                (cause) =>
                  new WorktreeMergeCoordinationError({
                    code: "parent_lookup_failed",
                    cwd: childShell.worktreePath ?? "",
                    detail: `Failed to resolve parent thread ${parentThreadId}: ${errorCauseDetail(cause)}`,
                    cause,
                  }),
              ),
            );
      if (
        parentThread === null ||
        (parentThread.deletedAt !== null && parentThread.deletedAt !== undefined)
      ) {
        return yield* new WorktreeMergeCoordinationError({
          code: "parent_not_found",
          cwd: childShell.worktreePath,
          detail: `Parent thread ${parentThreadId} for child ${input.childThreadId} could not be found.`,
        });
      }
      parentCwd =
        parentThread.worktreePath !== null
          ? parentThread.worktreePath
          : yield* resolveProjectWorkspaceRoot(parentThread.projectId);
    } else {
      parentCwd = yield* resolveProjectWorkspaceRoot(childShell.projectId);
    }

    return {
      childShell,
      childWorktreePath: childShell.worktreePath,
      parentThreadId,
      parentCwd,
    };
  },
);

export const assertChildMergeEligibleAndPinHead = Effect.fn(
  "WorktreeMergeCoordination.assertChildMergeEligibleAndPinHead",
)(function* (
  input: {
    readonly childShell: OrchestrationV2ThreadShell;
    readonly childWorktreePath: string;
    readonly mutating: boolean;
  },
  deps: MergeTargetDependencies,
): Effect.fn.Return<
  { readonly pinnedChildHeadSha: string | undefined },
  WorktreeMergeCoordinationError
> {
  if (!input.mutating) {
    return { pinnedChildHeadSha: undefined };
  }

  const expectedWorktreePath = NodePath.resolve(input.childWorktreePath);
  // Shares assertChildMergeEligibleAndPinHead's enclosing span.
  const checkChildFreshAndIdle = Effect.fnUntraced(function* () {
    const freshShell = yield* deps.threadManagement.getThreadShell(input.childShell.id).pipe(
      Effect.mapError(
        (cause) =>
          new WorktreeMergeCoordinationError({
            code: "child_lookup_failed",
            cwd: input.childWorktreePath,
            detail: `Failed to load child thread ${input.childShell.id}: ${errorCauseDetail(cause)}`,
            cause,
          }),
      ),
    );
    if (
      freshShell === null ||
      (freshShell.deletedAt !== null && freshShell.deletedAt !== undefined)
    ) {
      return yield* new WorktreeMergeCoordinationError({
        code: "child_not_found",
        cwd: input.childWorktreePath,
        detail: `Child thread ${input.childShell.id} was deleted before merge could proceed.`,
      });
    }
    if (freshShell.worktreePath === null) {
      return yield* new WorktreeMergeCoordinationError({
        code: "child_missing_worktree",
        cwd: input.childWorktreePath,
        detail: `Child thread ${input.childShell.id} no longer has an isolated worktree.`,
      });
    }
    if (
      NodePath.resolve(freshShell.worktreePath) !== expectedWorktreePath ||
      freshShell.branch !== input.childShell.branch
    ) {
      return yield* new WorktreeMergeCoordinationError({
        code: "child_snapshot_stale",
        cwd: input.childWorktreePath,
        detail: `Child thread ${input.childShell.id} worktree or branch changed before merge lock was acquired.`,
      });
    }
    const { runs } = yield* deps.threadManagement
      .getThreadRecords(input.childShell.id, ["runs"], {
        runStatuses: NON_TERMINAL_MERGE_BLOCKING_RUN_STATUSES,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new WorktreeMergeCoordinationError({
              code: "child_runs_lookup_failed",
              cwd: input.childWorktreePath,
              detail: `Failed to verify non-terminal runs for child thread ${input.childShell.id}: ${errorCauseDetail(cause)}`,
              cause,
            }),
        ),
      );
    const blockingRuns = runs.filter((run) =>
      NON_TERMINAL_MERGE_BLOCKING_RUN_STATUS_SET.has(run.status),
    );
    if (blockingRuns.length > 0) {
      const summary = blockingRuns.map((run) => `${run.id} (${run.status})`).join(", ");
      return yield* new WorktreeMergeCoordinationError({
        code: "child_runs_active",
        cwd: input.childWorktreePath,
        detail: `Child thread ${input.childShell.id} still has non-terminal run(s): ${summary}. Wait for them to finish or interrupt them before merging or cleaning up its worktree.`,
      });
    }
    if (freshShell.activeRunId !== null) {
      return yield* new WorktreeMergeCoordinationError({
        code: "child_runs_active",
        cwd: input.childWorktreePath,
        detail: `Child thread ${input.childShell.id} still has an active run (${freshShell.activeRunId}). Wait for it to finish or interrupt it before merging or cleaning up its worktree.`,
      });
    }
  });

  yield* checkChildFreshAndIdle();
  const headSha = yield* readWorktreeHeadSha(input.childWorktreePath);
  yield* checkChildFreshAndIdle();
  return { pinnedChildHeadSha: headSha ?? undefined };
});

/**
 * A caller writing into another thread's checkout requires that thread to be idle; MCP callers
 * also respect plan and approval-required mode gates on the target thread.
 * Reads the thread fresh on every call so the in-lock re-check never reuses a stale snapshot.
 */
const assertIntermediateParentMergeable = Effect.fn(
  "WorktreeMergeCoordination.assertIntermediateParentMergeable",
)(function* (
  parentThreadId: ThreadId,
  target: ResolvedMergeTarget,
  deps: MergeTargetDependencies,
  options: { readonly enforceModeRestrictions: boolean },
): Effect.fn.Return<OrchestrationV2ThreadShell, WorktreeMergeCoordinationError> {
  const parent = yield* deps.threadManagement.getThreadShell(parentThreadId).pipe(
    Effect.mapError(
      (cause) =>
        new WorktreeMergeCoordinationError({
          code: "parent_lookup_failed",
          cwd: target.parentCwd,
          detail: `Failed to resolve parent thread ${parentThreadId}: ${errorCauseDetail(cause)}`,
          cause,
        }),
    ),
  );
  if (parent === null || (parent.deletedAt !== null && parent.deletedAt !== undefined)) {
    return yield* new WorktreeMergeCoordinationError({
      code: "parent_not_found",
      cwd: target.parentCwd,
      detail: `Parent thread ${parentThreadId} for child ${target.childShell.id} could not be found.`,
    });
  }
  if (
    options.enforceModeRestrictions &&
    (parent.interactionMode === "plan" || parent.runtimeMode === "approval-required")
  ) {
    return yield* new WorktreeMergeCoordinationError({
      code: "intermediate_parent_restricted",
      cwd: target.parentCwd,
      detail: `Thread ${parent.id} owns the merge target checkout and is in ${parent.interactionMode === "plan" ? "plan mode" : "approval-required mode"}, so a merge into it is refused. Merge from that thread instead.`,
    });
  }
  const nonTerminalRuns = deps.threadManagement.getThreadRecords(parent.id, ["runs"], {
    runStatuses: NON_TERMINAL_MERGE_BLOCKING_RUN_STATUSES,
  });
  const { runs } = yield* nonTerminalRuns.pipe(
    Effect.mapError(
      (cause) =>
        new WorktreeMergeCoordinationError({
          code: "child_runs_lookup_failed",
          cwd: target.parentCwd,
          detail: `Failed to verify non-terminal runs for thread ${parent.id}: ${errorCauseDetail(cause)}`,
          cause,
        }),
    ),
  );
  const busy =
    parent.activeRunId !== null ||
    runs.some((run) => NON_TERMINAL_MERGE_BLOCKING_RUN_STATUS_SET.has(run.status));
  if (busy) {
    return yield* new WorktreeMergeCoordinationError({
      code: "intermediate_parent_busy",
      cwd: target.parentCwd,
      detail: `Thread ${parent.id} owns the merge target checkout and still has a non-terminal run. Wait for it to finish before merging ${target.childShell.id} into it.`,
    });
  }
  return parent;
});

export interface CollectAndMergeChildWorktreeInput extends ResolveMergeTargetInput {
  readonly strategy: GitCollectAndMergeStrategy;
  readonly commitMessage?: string | undefined;
  readonly cleanupWorktree?: boolean | undefined;
  readonly maxDiffBytes?: number | undefined;
  readonly snapshotId?: string | undefined;
}

export const collectAndMergeChildWorktree = Effect.fn(
  "WorktreeMergeCoordination.collectAndMergeChildWorktree",
)(function* (
  input: CollectAndMergeChildWorktreeInput,
  deps: MergeTargetDependencies,
): Effect.fn.Return<
  {
    readonly target: ResolvedMergeTarget;
    readonly result: GitCollectAndMergeWorktreeResult;
  },
  WorktreeMergeCoordinationError
> {
  if (input.strategy === "diff_only" && input.cleanupWorktree === true) {
    return yield* new WorktreeMergeCoordinationError({
      code: "invalid_strategy_options",
      cwd: "",
      detail:
        "cleanupWorktree only applies after a successful squash or merge; diff_only never removes the child worktree.",
    });
  }
  const target = yield* resolveMergeTarget(input, deps);
  const mutating = input.strategy !== "diff_only";
  const guardedParentId =
    mutating &&
    target.parentThreadId !== null &&
    target.parentThreadId !== input.expectedParentThreadId
      ? target.parentThreadId
      : null;
  const enforceModeRestrictions = input.expectedParentThreadId !== undefined;
  if (guardedParentId !== null) {
    yield* assertIntermediateParentMergeable(guardedParentId, target, deps, {
      enforceModeRestrictions,
    });
  }

  // Local threads write to the project root, even when no parent thread owns the checkout.
  const parentLeaseKey = mutating ? NodePath.resolve(target.parentCwd) : null;
  const childLeaseKey = mutating ? NodePath.resolve(target.childWorktreePath) : null;

  const mergeWithChildCheck = Effect.gen(function* () {
    const { pinnedChildHeadSha } = yield* assertChildMergeEligibleAndPinHead(
      {
        childShell: target.childShell,
        childWorktreePath: target.childWorktreePath,
        mutating,
      },
      deps,
    );

    return yield* collectAndMergeWorktree({
      parentCwd: target.parentCwd,
      childWorktreePath: target.childWorktreePath,
      childBranch: target.childShell.branch,
      strategy: input.strategy,
      ...(input.commitMessage === undefined ? {} : { commitMessage: input.commitMessage }),
      ...(input.cleanupWorktree === undefined ? {} : { cleanupWorktree: input.cleanupWorktree }),
      ...(input.maxDiffBytes === undefined ? {} : { maxDiffBytes: input.maxDiffBytes }),
      ...(input.snapshotId === undefined ? {} : { snapshotId: input.snapshotId }),
      ...(pinnedChildHeadSha === undefined ? {} : { pinnedChildHeadSha }),
      ...(guardedParentId === null
        ? {}
        : {
            assertTargetWritable: Effect.asVoid(
              assertIntermediateParentMergeable(guardedParentId, target, deps, {
                enforceModeRestrictions,
              }),
            ),
          }),
    });
  });

  // Always acquire parent lease before child lease so concurrent merges and turn startups stay deadlock-free.
  const childLeased =
    childLeaseKey === null || childLeaseKey === parentLeaseKey
      ? mergeWithChildCheck
      : withWorkspaceLease(childLeaseKey, mergeWithChildCheck);
  const result = yield* parentLeaseKey === null
    ? childLeased
    : withWorkspaceLease(parentLeaseKey, childLeased);

  return { target, result };
});
