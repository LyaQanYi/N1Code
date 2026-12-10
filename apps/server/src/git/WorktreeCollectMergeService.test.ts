// @effect-diagnostics nodeBuiltinImport:off -- Creates real temporary git repos to test worktree merging.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "@effect/vitest";

import { collectAndMergeWorktree } from "./WorktreeCollectMergeService.ts";

function git(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  }).trim();
}

describe("WorktreeCollectMergeService", () => {
  const tempDirs: Array<string> = [];

  const createRepoWithWorktree = async (branchName = "worker/task-1") => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n1-wt-merge-"));
    tempDirs.push(root);
    const repoDir = NodePath.join(root, "repo");
    const wtDir = NodePath.join(root, `wt-${branchName.replaceAll("/", "-")}`);
    await NodeFSP.mkdir(repoDir, { recursive: true });
    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["config", "user.name", "Test User"]);
    git(repoDir, ["config", "user.email", "test@local"]);
    await NodeFSP.writeFile(NodePath.join(repoDir, "README.md"), "line1\nline2\n");
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "initial"]);
    git(repoDir, ["worktree", "add", "-b", branchName, wtDir, "main"]);
    return { root, repoDir, wtDir, branchName };
  };

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await NodeFSP.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it.effect("collects diff_only without mutating parent or child worktree", () =>
    Effect.gen(function* () {
      const { repoDir, wtDir, branchName } = yield* Effect.promise(() => createRepoWithWorktree());
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(wtDir, "feature.txt"), "hello world\n"),
      );

      const result = yield* collectAndMergeWorktree({
        parentCwd: repoDir,
        childWorktreePath: wtDir,
        childBranch: branchName,
        strategy: "diff_only",
      });

      expect(result.merged).toBe(false);
      expect(result.errorCode).toBeNull();
      expect(result.changedFiles).toContain("feature.txt");
      expect(git(repoDir, ["status", "--porcelain"])).toBe("");
      expect(git(wtDir, ["status", "--porcelain"])).toContain("feature.txt");
    }),
  );

  it.effect("refuses merge with DIRTY_WORKING_TREE when parent has uncommitted edits", () =>
    Effect.gen(function* () {
      const { repoDir, wtDir, branchName } = yield* Effect.promise(() => createRepoWithWorktree());
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(wtDir, "worker.txt"), "from worker\n"),
      );
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(repoDir, "dirty.txt"), "uncommitted\n"),
      );

      const result = yield* collectAndMergeWorktree({
        parentCwd: repoDir,
        childWorktreePath: wtDir,
        childBranch: branchName,
        strategy: "squash",
      });

      expect(result.merged).toBe(false);
      expect(result.errorCode).toBe("DIRTY_WORKING_TREE");
      expect(result.abortedCleanly).toBe(true);
      expect(
        yield* Effect.promise(() => NodeFSP.readFile(NodePath.join(repoDir, "dirty.txt"), "utf8")),
      ).toBe("uncommitted\n");
      const workerExists = yield* Effect.promise(() =>
        NodeFSP.stat(NodePath.join(repoDir, "worker.txt"))
          .then(() => true)
          .catch(() => false),
      );
      expect(workerExists).toBe(false);
    }),
  );

  it.effect(
    "squash-merges uncommitted child worktree changes and cleans up worktree when requested",
    () =>
      Effect.gen(function* () {
        const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
          createRepoWithWorktree(),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(wtDir, "module.ts"), "export const x = 42;\n"),
        );

        const result = yield* collectAndMergeWorktree({
          parentCwd: repoDir,
          childWorktreePath: wtDir,
          childBranch: branchName,
          strategy: "squash",
          commitMessage: "feat: add module",
          cleanupWorktree: true,
        });

        expect(result.merged).toBe(true);
        expect(result.errorCode).toBeNull();
        expect(result.commitSha).toBeTruthy();
        expect(result.worktreeCleaned).toBe(true);
        expect(
          yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(repoDir, "module.ts"), "utf8"),
          ),
        ).toBe("export const x = 42;\n");
        expect(git(repoDir, ["status", "--porcelain"])).toBe("");
        const wtExists = yield* Effect.promise(() =>
          NodeFSP.stat(wtDir)
            .then(() => true)
            .catch(() => false),
        );
        expect(wtExists).toBe(false);
      }),
  );

  it.effect(
    "aborts cleanly on merge and squash conflicts leaving parent working tree spotless",
    () =>
      Effect.gen(function* () {
        const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
          createRepoWithWorktree("worker/conflict"),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(repoDir, "README.md"), "parent-change\nline2\n"),
        );
        git(repoDir, ["add", "-A"]);
        git(repoDir, ["commit", "-m", "parent edit"]);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(wtDir, "README.md"), "child-change\nline2\n"),
        );
        git(wtDir, ["add", "-A"]);
        git(wtDir, ["commit", "-m", "child edit"]);

        for (const strategy of ["merge", "squash"] as const) {
          const result = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy,
          });

          expect(result.merged).toBe(false);
          expect(result.errorCode).toBe("MERGE_CONFLICT");
          expect(result.conflictFiles).toEqual(["README.md"]);
          expect(result.abortedCleanly).toBe(true);
          expect(git(repoDir, ["status", "--porcelain"])).toBe("");
          expect(
            yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(repoDir, "README.md"), "utf8"),
            ),
          ).toBe("parent-change\nline2\n");
        }
      }),
  );

  it.effect("serializes concurrent worktree merges into the same repository", () =>
    Effect.gen(function* () {
      const {
        root,
        repoDir,
        wtDir: wt1,
        branchName: b1,
      } = yield* Effect.promise(() => createRepoWithWorktree("worker/a"));
      const wt2 = NodePath.join(root, "wt-worker-b");
      git(repoDir, ["worktree", "add", "-b", "worker/b", wt2, "main"]);

      yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(wt1, "a.txt"), "alpha\n"));
      yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(wt2, "b.txt"), "beta\n"));

      const [r1, r2] = yield* Effect.all(
        [
          collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wt1,
            childBranch: b1,
            strategy: "merge",
          }),
          collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wt2,
            childBranch: "worker/b",
            strategy: "merge",
          }),
        ],
        { concurrency: "unbounded" },
      );

      expect(r1.merged).toBe(true);
      expect(r2.merged).toBe(true);
      expect(
        yield* Effect.promise(() => NodeFSP.readFile(NodePath.join(repoDir, "a.txt"), "utf8")),
      ).toBe("alpha\n");
      expect(
        yield* Effect.promise(() => NodeFSP.readFile(NodePath.join(repoDir, "b.txt"), "utf8")),
      ).toBe("beta\n");
      expect(git(repoDir, ["status", "--porcelain"])).toBe("");
    }),
  );

  it.effect("returns GIT_ERROR and does not clean up when childBranch does not exist", () =>
    Effect.gen(function* () {
      const { repoDir, wtDir } = yield* Effect.promise(() => createRepoWithWorktree());
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(wtDir, "unsaved.txt"), "keep me\n"),
      );

      const result = yield* collectAndMergeWorktree({
        parentCwd: repoDir,
        childWorktreePath: wtDir,
        childBranch: "worker/nonexistent-branch",
        strategy: "squash",
        cleanupWorktree: true,
      });

      expect(result.merged).toBe(false);
      expect(result.errorCode).toBe("GIT_ERROR");
      expect(result.worktreeCleaned).toBe(false);
      const stillExists = yield* Effect.promise(() =>
        NodeFSP.readFile(NodePath.join(wtDir, "unsaved.txt"), "utf8"),
      );
      expect(stillExists).toBe("keep me\n");
    }),
  );

  it.effect("respects repository pre-commit hooks on squash merge instead of bypassing them", () =>
    Effect.gen(function* () {
      const { repoDir, wtDir, branchName } = yield* Effect.promise(() => createRepoWithWorktree());
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(wtDir, "checked.ts"), "export const ok = true;\n"),
      );
      git(wtDir, ["add", "-A"]);
      git(wtDir, ["commit", "-m", "worker commit"]);

      const hookPath = NodePath.join(repoDir, ".git", "hooks", "pre-commit");
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(
          hookPath,
          "#!/bin/sh\necho 'pre-commit rejected by test hook' >&2\nexit 1\n",
          { mode: 0o755 },
        );
      });

      const result = yield* collectAndMergeWorktree({
        parentCwd: repoDir,
        childWorktreePath: wtDir,
        childBranch: branchName,
        strategy: "squash",
        commitMessage: "feat: checked",
        cleanupWorktree: true,
      });

      expect(result.merged).toBe(false);
      expect(result.errorCode).toBe("GIT_ERROR");
      expect(result.abortedCleanly).toBe(true);
      expect(result.worktreeCleaned).toBe(false);
      expect(result.message).toContain("pre-commit rejected by test hook");
      expect(git(repoDir, ["status", "--porcelain"])).toBe("");
    }),
  );

  it.effect("includes untracked text content and binary notice in diff_only preview", () =>
    Effect.gen(function* () {
      const { repoDir, wtDir, branchName } = yield* Effect.promise(() => createRepoWithWorktree());
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(wtDir, "new-file.ts"), "const a = 1;\nconst b = 2;\n"),
      );
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(wtDir, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03])),
      );

      const result = yield* collectAndMergeWorktree({
        parentCwd: repoDir,
        childWorktreePath: wtDir,
        childBranch: branchName,
        strategy: "diff_only",
      });

      expect(result.merged).toBe(false);
      expect(result.errorCode).toBeNull();
      expect(result.changedFiles).toContain("new-file.ts");
      expect(result.changedFiles).toContain("blob.bin");
      expect(result.insertions).toBe(2);
      expect(result.diff).toContain("+const a = 1;");
      expect(result.diff).toContain("Binary file blob.bin (4 bytes)");
    }),
  );
});
