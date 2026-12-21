import { EnvironmentId, ThreadId, type GitCollectAndMergeWorktreeResult } from "@n1code/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  DEFAULT_ORCHESTRATION_PREFERENCES,
  type OrchestrationPreferences,
} from "~/orchestrationPreferences";

const state = vi.hoisted(() => ({
  collectAndMerge: vi.fn(),
  preferences: {
    defaultMode: "solo" as const,
    defaultMergeStrategy: "squash" as const,
    cleanupWorktreeAfterMerge: false,
  } as OrchestrationPreferences,
  shells: new Map<string, unknown>(),
}));

vi.mock("gt-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("gt-react")>();
  return {
    ...actual,
    useGT:
      () =>
      (strings: TemplateStringsArray, ...values: ReadonlyArray<unknown>) =>
        strings.reduce(
          (acc, chunk, index) => acc + chunk + (index < values.length ? String(values[index]) : ""),
          "",
        ),
    useMessages: () => (value: unknown) => String(value),
  };
});

vi.mock("~/orchestrationPreferences", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/orchestrationPreferences")>();
  return {
    ...actual,
    useOrchestrationPreferences: () => [state.preferences, vi.fn(), vi.fn()] as const,
  };
});

vi.mock("~/state/entities", () => ({
  useQuietThreadShell: (ref: { readonly threadId: ThreadId } | null) =>
    ref === null ? null : (state.shells.get(ref.threadId) ?? null),
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: () => state.collectAndMerge,
}));

vi.mock("~/state/git", () => ({
  gitEnvironment: { collectAndMergeWorktree: {} },
}));

import {
  WorktreeMergeToParentControl,
  formatWorktreeMergeRoute,
  reduceWorktreeMergeResult,
  resolveWorktreeMergeClick,
} from "./WorktreeMergeToParentControl";

describe("WorktreeMergeToParentControl", () => {
  const environmentId = EnvironmentId.make("env-1");
  const parentThreadId = ThreadId.make("thread-parent");
  const childThreadId = ThreadId.make("thread-child");

  beforeEach(() => {
    state.collectAndMerge.mockReset();
    state.preferences = { ...DEFAULT_ORCHESTRATION_PREFERENCES };
    state.shells.clear();
    state.shells.set(parentThreadId, {
      id: parentThreadId,
      branch: "parent/feature",
      worktreePath: "/repo/parent-wt",
      runtime: { status: "idle" },
      lineage: {
        relationshipToParent: null,
        parentThreadId: null,
        rootThreadId: parentThreadId,
      },
    });
    state.shells.set(childThreadId, {
      id: childThreadId,
      branch: "worker/task-1",
      worktreePath: "/repo/child-wt",
      runtime: { status: "idle" },
      lineage: {
        relationshipToParent: "subagent",
        parentThreadId,
        rootThreadId: parentThreadId,
      },
    });
  });

  it("renders target parent branch route, non-destructive default Squash Merge, and independent Inspect Diff under default preferences", () => {
    const html = renderToStaticMarkup(
      <WorktreeMergeToParentControl
        environmentId={environmentId}
        threadId={childThreadId}
        worktreePath="/repo/child-wt"
      />,
    );

    expect(html).toContain("data-n1-worktree-merge-route");
    expect(html).toContain("worker/task-1");
    expect(html).toContain("parent/feature");
    expect(html).toContain("Inspect Diff");
    expect(html).toContain("Squash Merge");
    expect(html).toContain("Merge Commit");
    expect(html).toContain("Squash &amp; Clean");
    // Under default preferences (cleanupWorktreeAfterMerge=false), the primary button is Squash Merge, not Squash & Clean.
    expect(html.indexOf("Squash Merge")).toBeLessThan(html.indexOf("Inspect Diff"));
    expect(html.indexOf("Inspect Diff")).toBeLessThan(html.indexOf("Squash &amp; Clean"));
  });

  it("keeps Inspect Diff enabled while child is running and disables mutating actions", () => {
    state.shells.set(childThreadId, {
      id: childThreadId,
      branch: null,
      worktreePath: "/repo/child-wt",
      runtime: { status: "running" },
      lineage: {
        relationshipToParent: "subagent",
        parentThreadId,
        rootThreadId: parentThreadId,
      },
    });

    const html = renderToStaticMarkup(
      <WorktreeMergeToParentControl
        environmentId={environmentId}
        threadId={childThreadId}
        worktreePath="/repo/child-wt"
      />,
    );

    expect(html).toContain("detached HEAD");
    expect(html).toContain("parent/feature");
    // Inspect Diff button stays enabled while mutating buttons carry the disabled attribute.
    expect(html).toMatch(/<button[^>]*>Inspect Diff<\/button>/u);
    expect(html).not.toMatch(/<button[^>]*\bdisabled=""[^>]*>Inspect Diff<\/button>/u);
    expect(html).toMatch(/<button[^>]*\bdisabled=""[^>]*>Squash Merge<\/button>/u);
    expect(html).toMatch(/<button[^>]*\bdisabled=""[^>]*>Merge Commit<\/button>/u);
    expect(html).toMatch(/<button[^>]*\bdisabled=""[^>]*>Squash &amp; Clean<\/button>/u);
  });

  it("formats child->target routes with short SHAs and handles detached HEAD", () => {
    expect(
      formatWorktreeMergeRoute({
        childBranch: "worker/task-1",
        parentBranch: "parent/feature",
        routeSource: {
          childBranch: "worker/task-1",
          targetBranch: "parent/feature",
          childHeadSha: "11223344556677889900aabbccdd112233445566",
          targetHeadSha: "aabbccdd11223344556677889900aabbccdd1122",
        },
        detachedLabel: "detached HEAD",
      }),
    ).toEqual({
      childLabel: "worker/task-1@11223344",
      targetLabel: "parent/feature@aabbccdd",
    });

    expect(
      formatWorktreeMergeRoute({
        childBranch: null,
        parentBranch: "main",
        routeSource: {
          childBranch: "HEAD",
          targetBranch: "main",
          childHeadSha: "99887766554433221100ffeeddccbbaa99887766",
          targetHeadSha: "deadbeef00112233445566778899aabbccddeeff",
        },
        detachedLabel: "detached HEAD",
      }),
    ).toEqual({
      childLabel: "detached HEAD@99887766",
      targetLabel: "main@deadbeef",
    });
  });

  it("tracks preview snapshotId, requires re-confirmation on SNAPSHOT_STALE, and gates destructive cleanup on second click", () => {
    const preview: GitCollectAndMergeWorktreeResult = {
      merged: false,
      strategy: "diff_only",
      targetBranch: "parent/feature",
      childBranch: "worker/task-1",
      targetHeadSha: "aabbccdd11223344556677889900aabbccdd1122",
      childHeadSha: "11223344556677889900aabbccdd112233445566",
      snapshotId: "snap_0123456789abcdef01234567",
      commitSha: null,
      changedFiles: ["src/a.ts"],
      insertions: 4,
      deletions: 1,
      diff: "+export const a = 1;\n",
      diffTruncated: false,
      conflictFiles: [],
      abortedCleanly: true,
      worktreeCleaned: false,
      branchDeleted: false,
      branchDeleteError: null,
      errorCode: null,
      message: "Collected diff for 1 file(s).",
    };

    const afterPreview = reduceWorktreeMergeResult({
      actionKey: "diff_only:keep",
      currentPreviewSnapshot: null,
      result: preview,
    });
    expect(afterPreview.previewSnapshot?.snapshotId).toBe("snap_0123456789abcdef01234567");
    expect(afterPreview.confirmStaleKey).toBeNull();

    // Stale snapshot updates preview to fresh snapshotId and arms stale re-confirmation.
    const stale: GitCollectAndMergeWorktreeResult = {
      ...preview,
      strategy: "squash",
      snapshotId: "snap_fedcba9876543210fedcba98",
      errorCode: "SNAPSHOT_STALE",
      message: "Merge preview is stale.",
    };
    const afterStale = reduceWorktreeMergeResult({
      actionKey: "squash:keep",
      currentPreviewSnapshot: afterPreview.previewSnapshot,
      result: stale,
    });
    expect(afterStale.previewSnapshot?.snapshotId).toBe("snap_fedcba9876543210fedcba98");
    expect(afterStale.confirmStaleKey).toBe("squash:keep");

    // Clicking again while confirmStaleKey matches runs the merge with the fresh snapshot.
    expect(
      resolveWorktreeMergeClick({
        strategy: "squash",
        cleanupWorktree: false,
        confirmCleanupKey: null,
        confirmStaleKey: afterStale.confirmStaleKey,
      }),
    ).toEqual({ type: "run", strategy: "squash", cleanupWorktree: false });

    // Destructive cleanup requires two clicks, while diff_only always runs immediately without cleanup.
    expect(
      resolveWorktreeMergeClick({
        strategy: "squash",
        cleanupWorktree: true,
        confirmCleanupKey: null,
        confirmStaleKey: null,
      }),
    ).toEqual({ type: "confirm_cleanup", actionKey: "squash:clean" });
    expect(
      resolveWorktreeMergeClick({
        strategy: "squash",
        cleanupWorktree: true,
        confirmCleanupKey: "squash:clean",
        confirmStaleKey: null,
      }),
    ).toEqual({ type: "run", strategy: "squash", cleanupWorktree: true });
    expect(
      resolveWorktreeMergeClick({
        strategy: "diff_only",
        cleanupWorktree: true,
        confirmCleanupKey: null,
        confirmStaleKey: null,
      }),
    ).toEqual({ type: "run", strategy: "diff_only", cleanupWorktree: false });

    // Successful merge clears previewSnapshot and stale confirmation.
    const afterMerge = reduceWorktreeMergeResult({
      actionKey: "squash:keep",
      currentPreviewSnapshot: afterStale.previewSnapshot,
      result: {
        ...stale,
        merged: true,
        errorCode: null,
        commitSha: "deadbeef00112233445566778899aabbccddeeff",
      },
    });
    expect(afterMerge.previewSnapshot).toBeNull();
    expect(afterMerge.confirmStaleKey).toBeNull();
  });
});
