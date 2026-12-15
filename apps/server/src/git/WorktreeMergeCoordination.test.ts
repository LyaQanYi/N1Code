// @effect-diagnostics nodeBuiltinImport:off -- Uses temporary real git repos for end-to-end worktree merge coordination tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@n1code/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  NON_TERMINAL_MERGE_BLOCKING_RUN_STATUSES,
  assertChildMergeEligibleAndPinHead,
  collectAndMergeChildWorktree,
  resolveMergeTarget,
  type MergeTargetDependencies,
} from "./WorktreeMergeCoordination.ts";

function git(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  }).trim();
}

function makeShell(input: {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly parentThreadId?: ThreadId | null;
  readonly rootThreadId?: ThreadId | null;
  readonly activeRunId?: RunId | null;
  readonly interactionMode?: OrchestrationV2ThreadShell["interactionMode"];
  readonly deletedAt?: DateTime.Utc | null;
}): OrchestrationV2ThreadShell {
  return {
    id: input.id,
    projectId: input.projectId,
    branch: input.branch,
    worktreePath: input.worktreePath,
    activeRunId: input.activeRunId ?? null,
    interactionMode: input.interactionMode ?? "default",
    runtimeMode: "full-access",
    deletedAt: input.deletedAt ?? null,
    lineage: {
      relationshipToParent: input.parentThreadId ? "subagent" : null,
      parentThreadId: input.parentThreadId ?? null,
      rootThreadId: input.rootThreadId ?? input.parentThreadId ?? input.id,
    },
  } as unknown as OrchestrationV2ThreadShell;
}

describe("WorktreeMergeCoordination", () => {
  const tempDirs: Array<string> = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      await NodeFSP.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function createRepoWithParentAndChildWorktrees() {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n1-wt-coord-"));
    tempDirs.push(root);
    const projectRoot = NodePath.join(root, "project-root");
    const parentWtDir = NodePath.join(root, "parent-wt");
    const childWtDir = NodePath.join(root, "child-wt");
    await NodeFSP.mkdir(projectRoot, { recursive: true });
    git(projectRoot, ["init", "-b", "main"]);
    git(projectRoot, ["config", "user.name", "Test User"]);
    git(projectRoot, ["config", "user.email", "test@example.com"]);
    await NodeFSP.writeFile(NodePath.join(projectRoot, "README.md"), "base\n");
    git(projectRoot, ["add", "-A"]);
    git(projectRoot, ["commit", "-m", "initial commit"]);

    git(projectRoot, ["worktree", "add", "-b", "parent/feature", parentWtDir, "main"]);
    git(projectRoot, ["worktree", "add", "-b", "worker/child", childWtDir, "parent/feature"]);
    return { root, projectRoot, parentWtDir, childWtDir };
  }

  it.effect(
    "fails closed without touching project workspaceRoot when parent thread lookup throws or returns null",
    () =>
      Effect.gen(function* () {
        const { projectRoot, parentWtDir, childWtDir } = yield* Effect.promise(() =>
          createRepoWithParentAndChildWorktrees(),
        );
        const projectId = ProjectId.make("project-fail-closed");
        const parentThreadId = ThreadId.make("thread-parent-wt");
        const childThreadId = ThreadId.make("thread-child-wt");

        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(childWtDir, "child-edit.txt"), "from child\n"),
        );
        const projectRootHeadBefore = git(projectRoot, ["rev-parse", "HEAD"]);
        const parentWtHeadBefore = git(parentWtDir, ["rev-parse", "HEAD"]);

        const childShell = makeShell({
          id: childThreadId,
          projectId,
          branch: "worker/child",
          worktreePath: childWtDir,
          parentThreadId,
        });

        let projectLookupCalls = 0;
        const throwingDeps: MergeTargetDependencies = {
          threadManagement: {
            getThreadShell: (id) =>
              id === childThreadId
                ? Effect.succeed(childShell)
                : Effect.fail(new Error("SQLITE_BUSY: parent shell unavailable") as never),
            getThreadRecords: () => Effect.succeed({ runs: [] } as never),
          },
          projectService: {
            getById: () =>
              Effect.sync(() => {
                projectLookupCalls += 1;
                return Option.some({ id: projectId, workspaceRoot: projectRoot } as never);
              }),
          },
        };

        const thrownError = yield* collectAndMergeChildWorktree(
          {
            childThreadId,
            strategy: "squash",
            cleanupWorktree: true,
          },
          throwingDeps,
        ).pipe(Effect.flip);

        expect(thrownError.code).toBe("parent_lookup_failed");
        expect(thrownError.detail).toContain("SQLITE_BUSY");
        expect(projectLookupCalls).toBe(0);
        expect(git(projectRoot, ["rev-parse", "HEAD"])).toBe(projectRootHeadBefore);
        expect(git(projectRoot, ["status", "--porcelain"])).toBe("");
        expect(git(parentWtDir, ["rev-parse", "HEAD"])).toBe(parentWtHeadBefore);

        // Missing (null) parent shell must also fail closed without falling back to project.workspaceRoot.
        const missingParentDeps: MergeTargetDependencies = {
          threadManagement: {
            getThreadShell: (id) => Effect.succeed(id === childThreadId ? childShell : null),
            getThreadRecords: () => Effect.succeed({ runs: [] } as never),
          },
          projectService: {
            getById: () =>
              Effect.sync(() => {
                projectLookupCalls += 1;
                return Option.some({ id: projectId, workspaceRoot: projectRoot } as never);
              }),
          },
        };
        const missingError = yield* resolveMergeTarget({ childThreadId }, missingParentDeps).pipe(
          Effect.flip,
        );

        expect(missingError.code).toBe("parent_not_found");
        expect(projectLookupCalls).toBe(0);
        expect(git(projectRoot, ["rev-parse", "HEAD"])).toBe(projectRootHeadBefore);
      }),
  );

  it.effect(
    "resolves confirmed parent worktree vs confirmed project root without cross-contaminating checkouts",
    () =>
      Effect.gen(function* () {
        const { projectRoot, parentWtDir, childWtDir } = yield* Effect.promise(() =>
          createRepoWithParentAndChildWorktrees(),
        );
        const projectId = ProjectId.make("project-confirmed-target");
        const parentThreadId = ThreadId.make("thread-parent");
        const childThreadId = ThreadId.make("thread-child");

        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(childWtDir, "feature.txt"), "into parent wt\n"),
        );
        const projectRootHeadBefore = git(projectRoot, ["rev-parse", "HEAD"]);

        const childShell = makeShell({
          id: childThreadId,
          projectId,
          branch: "worker/child",
          worktreePath: childWtDir,
          parentThreadId,
        });
        const parentWithWt = makeShell({
          id: parentThreadId,
          projectId,
          branch: "parent/feature",
          worktreePath: parentWtDir,
        });

        const depsWithParentWt: MergeTargetDependencies = {
          threadManagement: {
            getThreadShell: (id) =>
              Effect.succeed(id === childThreadId ? childShell : parentWithWt),
            getThreadRecords: () => Effect.succeed({ runs: [] }),
          },
          projectService: {
            getById: () =>
              Effect.succeedSome({ id: projectId, workspaceRoot: projectRoot } as never),
          },
        };

        const { target, result } = yield* collectAndMergeChildWorktree(
          { childThreadId, strategy: "squash", cleanupWorktree: false },
          depsWithParentWt,
        );

        expect(target.parentCwd).toBe(parentWtDir);
        expect(result.merged).toBe(true);
        expect(result.targetBranch).toBe("parent/feature");
        expect(
          yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(parentWtDir, "feature.txt"), "utf8"),
          ),
        ).toBe("into parent wt\n");
        // Project workspace root stays completely untouched.
        expect(git(projectRoot, ["rev-parse", "HEAD"])).toBe(projectRootHeadBefore);
        const featureInRoot = yield* Effect.promise(() =>
          NodeFSP.stat(NodePath.join(projectRoot, "feature.txt"))
            .then(() => true)
            .catch(() => false),
        );
        expect(featureInRoot).toBe(false);

        // Confirmed parent thread with worktreePath === null resolves to project.workspaceRoot.
        const parentNoWt = makeShell({
          id: parentThreadId,
          projectId,
          branch: "main",
          worktreePath: null,
        });
        const resolvedRootTarget = yield* resolveMergeTarget(
          { childThreadId },
          {
            threadManagement: {
              getThreadShell: (id) =>
                Effect.succeed(id === childThreadId ? childShell : parentNoWt),
              getThreadRecords: () => Effect.succeed({ runs: [] }),
            },
            projectService: {
              getById: () =>
                Effect.succeedSome({ id: projectId, workspaceRoot: projectRoot } as never),
            },
          },
        );
        expect(resolvedRootTarget.parentCwd).toBe(projectRoot);
      }),
  );

  it.effect(
    "re-checks an intermediate parent inside the merge lock after it turns busy or restricted",
    () =>
      Effect.gen(function* () {
        const { projectRoot, parentWtDir, childWtDir } = yield* Effect.promise(() =>
          createRepoWithParentAndChildWorktrees(),
        );
        const projectId = ProjectId.make("project-intermediate");
        const leadThreadId = ThreadId.make("thread-lead");
        const parentThreadId = ThreadId.make("thread-intermediate");
        const childThreadId = ThreadId.make("thread-grandchild");

        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(childWtDir, "grandchild.txt"), "from grandchild\n"),
        );
        const parentHeadBefore = git(parentWtDir, ["rev-parse", "HEAD"]);

        const childShell = makeShell({
          id: childThreadId,
          projectId,
          branch: "worker/child",
          worktreePath: childWtDir,
          parentThreadId,
          rootThreadId: leadThreadId,
        });
        type ParentState = "idle" | "running" | "plan";
        let parentState: ParentState = "idle";
        let stateAfterChildCheck: ParentState = "idle";
        const deps: MergeTargetDependencies = {
          threadManagement: {
            getThreadShell: (id) =>
              Effect.sync(() =>
                id === childThreadId
                  ? childShell
                  : makeShell({
                      id: parentThreadId,
                      projectId,
                      branch: "parent/feature",
                      worktreePath: parentWtDir,
                      parentThreadId: leadThreadId,
                      activeRunId:
                        parentState === "running" ? RunId.make("run-intermediate") : null,
                      interactionMode: parentState === "plan" ? "plan" : "default",
                    }),
              ),
            // The child check runs after the early parent check and before the merge starts.
            getThreadRecords: (id) =>
              Effect.sync(() => {
                if (id === childThreadId) parentState = stateAfterChildCheck;
                return { runs: [] };
              }),
          },
          projectService: {
            getById: () =>
              Effect.succeedSome({ id: projectId, workspaceRoot: projectRoot } as never),
          },
        };

        for (const attempt of [
          { state: "running", strategy: "squash", code: "intermediate_parent_busy" },
          { state: "plan", strategy: "merge", code: "intermediate_parent_restricted" },
        ] as const) {
          parentState = "idle";
          stateAfterChildCheck = attempt.state;
          const err = yield* collectAndMergeChildWorktree(
            { childThreadId, expectedParentThreadId: leadThreadId, strategy: attempt.strategy },
            deps,
          ).pipe(Effect.flip);
          expect(err.code).toBe(attempt.code);
          expect(git(parentWtDir, ["rev-parse", "HEAD"])).toBe(parentHeadBefore);
          expect(git(parentWtDir, ["status", "--porcelain"])).toBe("");
        }

        parentState = "idle";
        stateAfterChildCheck = "idle";
        const { result } = yield* collectAndMergeChildWorktree(
          { childThreadId, expectedParentThreadId: leadThreadId, strategy: "squash" },
          deps,
        );
        expect(result.merged).toBe(true);
        expect(
          yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(parentWtDir, "grandchild.txt"), "utf8"),
          ),
        ).toBe("from grandchild\n");
      }),
  );

  it.effect(
    "rejects mutating merge and cleanup when child has waiting or queued runs in SQLite ProjectionStore while allowing read-only diff_only",
    () =>
      Effect.gen(function* () {
        const { projectRoot, parentWtDir, childWtDir } = yield* Effect.promise(() =>
          createRepoWithParentAndChildWorktrees(),
        );
        const projectId = ProjectId.make("project-eligibility");
        const parentThreadId = ThreadId.make("thread-parent-elig");
        const childThreadId = ThreadId.make("thread-child-elig");
        const now = DateTime.makeUnsafe("2026-12-13T00:00:00.000Z");

        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(childWtDir, "wip.txt"), "child wip\n"),
        );

        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const providerInstanceId = ProviderInstanceId.make("codex");
        const modelSelection = {
          provider: "codex" as const,
          instanceId: providerInstanceId,
          model: "gpt-5.4",
        };
        const rootNodeId = NodeId.make("node-child-1");
        const providerThreadId = ProviderThreadId.make("provider-thread-child-1");

        // Create parent + child threads in SQLite ProjectionStore.
        yield* projections.apply({
          id: EventId.make("evt-1"),
          type: "thread.created",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: parentThreadId,
            projectId,
            title: "Parent",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "parent/feature",
            worktreePath: parentWtDir,
            activeProviderThreadId: null,
            lineage: {
              relationshipToParent: null,
              parentThreadId: null,
              rootThreadId: parentThreadId,
            },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledAt: null,
            settledOverride: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });

        yield* projections.apply({
          id: EventId.make("evt-2"),
          type: "thread.created",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            createdBy: "agent",
            creationSource: "mcp",
            id: childThreadId,
            projectId,
            title: "Child",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "worker/child",
            worktreePath: childWtDir,
            activeProviderThreadId: null,
            lineage: {
              relationshipToParent: "subagent",
              parentThreadId,
              rootThreadId: parentThreadId,
            },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledAt: null,
            settledOverride: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });

        const runId = RunId.make("run-queued-1");
        const baseRun = {
          id: runId,
          threadId: childThreadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("msg-1"),
          rootNodeId,
          activeAttemptId: null,
          requestedAt: now,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        };

        yield* projections.apply({
          id: EventId.make("evt-3"),
          type: "run.updated",
          threadId: childThreadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId,
          occurredAt: now,
          payload: {
            ...baseRun,
            status: "queued",
          },
        });

        const deps: MergeTargetDependencies = {
          threadManagement: {
            getThreadShell: (id) => projections.getThreadShell(id),
            getThreadRecords: (threadId, fields, filter) =>
              projections.getThreadRecords(threadId, fields, filter),
          },
          projectService: {
            getById: () =>
              Effect.succeedSome({ id: projectId, workspaceRoot: projectRoot } as never),
          },
        };

        // Shell reports activeRunId === null for queued runs, yet SQLite eligibility check must reject mutating actions.
        const queuedShell = yield* projections.getThreadShell(childThreadId);
        expect(queuedShell?.activeRunId).toBeNull();

        for (const attempt of [
          { strategy: "squash" as const, cleanupWorktree: false },
          { strategy: "merge" as const, cleanupWorktree: false },
          { strategy: "merge" as const, cleanupWorktree: true },
        ]) {
          const err = yield* collectAndMergeChildWorktree({ childThreadId, ...attempt }, deps).pipe(
            Effect.flip,
          );
          expect(err.code).toBe("child_runs_active");
          expect(err.detail).toContain("queued");
        }

        // Read-only diff_only without cleanup stays allowed while queued.
        const queuedDiff = yield* collectAndMergeChildWorktree(
          { childThreadId, strategy: "diff_only", cleanupWorktree: false },
          deps,
        );
        expect(queuedDiff.result.errorCode).toBeNull();
        expect(queuedDiff.result.changedFiles).toContain("wip.txt");

        // Transition run to "waiting" — activeRunId is still null, and mutating merge/cleanup must still be rejected.
        yield* projections.apply({
          id: EventId.make("evt-4"),
          type: "run.updated",
          threadId: childThreadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId,
          occurredAt: now,
          payload: {
            ...baseRun,
            status: "waiting",
            startedAt: now,
          },
        });

        const waitingShell = yield* projections.getThreadShell(childThreadId);
        expect(waitingShell?.activeRunId).toBeNull();

        const waitingErr = yield* collectAndMergeChildWorktree(
          { childThreadId, strategy: "squash", cleanupWorktree: false },
          deps,
        ).pipe(Effect.flip);
        expect(waitingErr.code).toBe("child_runs_active");
        expect(waitingErr.detail).toContain("waiting");

        const diffCleanupErr = yield* collectAndMergeChildWorktree(
          { childThreadId, strategy: "diff_only", cleanupWorktree: true },
          deps,
        ).pipe(Effect.flip);
        expect(diffCleanupErr.code).toBe("invalid_strategy_options");

        // Once the run completes, eligibility passes and pins the child worktree HEAD SHA.
        yield* projections.apply({
          id: EventId.make("evt-5"),
          type: "run.updated",
          threadId: childThreadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId,
          occurredAt: now,
          payload: {
            ...baseRun,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        });

        const completedShell = yield* projections.getThreadShell(childThreadId);
        expect(completedShell).not.toBeNull();
        const pinned = yield* assertChildMergeEligibleAndPinHead(
          { childShell: completedShell!, childWorktreePath: childWtDir, mutating: true },
          deps,
        );
        expect(pinned.pinnedChildHeadSha).toBe(git(childWtDir, ["rev-parse", "HEAD"]));

        const nonTerminalAfterComplete = yield* projections.getThreadRecords(
          childThreadId,
          ["runs"],
          { runStatuses: NON_TERMINAL_MERGE_BLOCKING_RUN_STATUSES },
        );
        expect(nonTerminalAfterComplete.runs).toEqual([]);
      }).pipe(
        Effect.provide(
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layer),
            Layer.provideMerge(SqlitePersistence.layerMemory),
          ),
        ),
      ),
  );
});
