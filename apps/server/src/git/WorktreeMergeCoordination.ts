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
  "child_runs_lookup_failed",
  "child_runs_active",
  "parent_lookup_failed",
  "parent_not_found",
  "project_lookup_failed",
  "parent_workspace_unresolvable",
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

  const checkNonTerminalRuns = () =>
    deps.threadManagement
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
        Effect.flatMap(({ runs }) => {
          const blockingRuns = runs.filter((run) =>
            NON_TERMINAL_MERGE_BLOCKING_RUN_STATUS_SET.has(run.status),
          );
          if (blockingRuns.length > 0) {
            const summary = blockingRuns.map((run) => `${run.id} (${run.status})`).join(", ");
            return Effect.fail(
              new WorktreeMergeCoordinationError({
                code: "child_runs_active",
                cwd: input.childWorktreePath,
                detail: `Child thread ${input.childShell.id} still has non-terminal run(s): ${summary}. Wait for them to finish or interrupt them before merging or cleaning up its worktree.`,
              }),
            );
          }
          if (input.childShell.activeRunId !== null) {
            return Effect.fail(
              new WorktreeMergeCoordinationError({
                code: "child_runs_active",
                cwd: input.childWorktreePath,
                detail: `Child thread ${input.childShell.id} still has an active run (${input.childShell.activeRunId}). Wait for it to finish or interrupt it before merging or cleaning up its worktree.`,
              }),
            );
          }
          return Effect.void;
        }),
      );

  yield* checkNonTerminalRuns();
  const headSha = yield* readWorktreeHeadSha(input.childWorktreePath);
  yield* checkNonTerminalRuns();
  return { pinnedChildHeadSha: headSha ?? undefined };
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
  const target = yield* resolveMergeTarget(input, deps);
  const mutating = input.strategy !== "diff_only" || input.cleanupWorktree === true;
  const { pinnedChildHeadSha } = yield* assertChildMergeEligibleAndPinHead(
    {
      childShell: target.childShell,
      childWorktreePath: target.childWorktreePath,
      mutating,
    },
    deps,
  );

  const result = yield* collectAndMergeWorktree({
    parentCwd: target.parentCwd,
    childWorktreePath: target.childWorktreePath,
    childBranch: target.childShell.branch,
    strategy: input.strategy,
    ...(input.commitMessage === undefined ? {} : { commitMessage: input.commitMessage }),
    ...(input.cleanupWorktree === undefined ? {} : { cleanupWorktree: input.cleanupWorktree }),
    ...(input.maxDiffBytes === undefined ? {} : { maxDiffBytes: input.maxDiffBytes }),
    ...(input.snapshotId === undefined ? {} : { snapshotId: input.snapshotId }),
    ...(pinnedChildHeadSha === undefined ? {} : { pinnedChildHeadSha }),
  });

  return { target, result };
});
