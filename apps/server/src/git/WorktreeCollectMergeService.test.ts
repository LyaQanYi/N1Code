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

  it.effect(
    "preserves trailing CJK and emoji bytes in non-truncated untracked file previews without trailing newline",
    () =>
      Effect.gen(function* () {
        const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
          createRepoWithWorktree(),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(wtDir, "cjk.txt"), "中文测试内容", "utf8"),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(wtDir, "emoji.txt"), "状态正常🚀", "utf8"),
        );

        const result = yield* collectAndMergeWorktree({
          parentCwd: repoDir,
          childWorktreePath: wtDir,
          childBranch: branchName,
          strategy: "diff_only",
        });

        expect(result.merged).toBe(false);
        expect(result.errorCode).toBeNull();
        expect(result.diffTruncated).toBe(false);
        expect(result.diff).not.toContain("\uFFFD");
        expect(result.diff).toContain("+中文测试内容");
        expect(result.diff).toContain("+状态正常🚀");
        expect(result.insertions).toBe(2);
      }),
  );

  it.effect(
    "truncates untracked UTF-8 previews on valid character boundaries without replacement characters",
    () =>
      Effect.gen(function* () {
        // Case 1: 3-byte CJK character split after its 2nd byte at the 32,768-byte preview limit.
        const cjkRepo = yield* Effect.promise(() => createRepoWithWorktree("worker/trunc-cjk"));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(cjkRepo.wtDir, "trunc-cjk.txt"),
            `${"a".repeat(32_766)}中文测试`,
            "utf8",
          ),
        );

        const cjkResult = yield* collectAndMergeWorktree({
          parentCwd: cjkRepo.repoDir,
          childWorktreePath: cjkRepo.wtDir,
          childBranch: cjkRepo.branchName,
          strategy: "diff_only",
        });

        expect(cjkResult.errorCode).toBeNull();
        expect(cjkResult.diffTruncated).toBe(true);
        expect(cjkResult.diff).not.toContain("\uFFFD");
        expect(cjkResult.diff).toContain("showing 32766 of 32778 bytes");

        // Case 2: 4-byte emoji split after its 1st byte at the 32,768-byte preview limit.
        const emojiRepo = yield* Effect.promise(() => createRepoWithWorktree("worker/trunc-emoji"));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(emojiRepo.wtDir, "trunc-emoji.txt"),
            `${"b".repeat(32_767)}🚀🔥`,
            "utf8",
          ),
        );

        const emojiResult = yield* collectAndMergeWorktree({
          parentCwd: emojiRepo.repoDir,
          childWorktreePath: emojiRepo.wtDir,
          childBranch: emojiRepo.branchName,
          strategy: "diff_only",
        });

        expect(emojiResult.errorCode).toBeNull();
        expect(emojiResult.diffTruncated).toBe(true);
        expect(emojiResult.diff).not.toContain("\uFFFD");
        expect(emojiResult.diff).toContain("showing 32767 of 32775 bytes");

        // Case 3: overall diff truncation at maxDiffBytes mid-character.
        const smallBudgetResult = yield* collectAndMergeWorktree({
          parentCwd: cjkRepo.repoDir,
          childWorktreePath: cjkRepo.wtDir,
          childBranch: cjkRepo.branchName,
          strategy: "diff_only",
          maxDiffBytes: 1_024,
        });

        expect(smallBudgetResult.errorCode).toBeNull();
        expect(smallBudgetResult.diffTruncated).toBe(true);
        expect(smallBudgetResult.diff).not.toContain("\uFFFD");
      }),
  );

  it.effect(
    "includes untracked and modified CJK filenames in changedFiles and diff with non-zero insertions",
    () =>
      Effect.gen(function* () {
        const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
          createRepoWithWorktree("worker/cjk-paths"),
        );
        const nestedRel = NodePath.join("测试目录", "文件.ts");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(repoDir, "测试目录"), { recursive: true });
          await NodeFSP.writeFile(NodePath.join(repoDir, nestedRel), "export const v = 1;\n");
        });
        git(repoDir, ["add", "-A"]);
        git(repoDir, ["commit", "-m", "add cjk file"]);
        git(wtDir, ["merge", "main"]);

        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(
            NodePath.join(wtDir, nestedRel),
            "export const v = 2;\nexport const extra = '你好';\n",
          );
          await NodeFSP.writeFile(NodePath.join(wtDir, "中文说明.md"), "# 中文标题\n内容行\n");
        });

        const diffResult = yield* collectAndMergeWorktree({
          parentCwd: repoDir,
          childWorktreePath: wtDir,
          childBranch: branchName,
          strategy: "diff_only",
        });

        expect(diffResult.errorCode).toBeNull();
        expect(diffResult.changedFiles).toContain("测试目录/文件.ts");
        expect(diffResult.changedFiles).toContain("中文说明.md");
        expect(diffResult.insertions).toBeGreaterThanOrEqual(4);
        expect(diffResult.diff).toContain("+# 中文标题");
        expect(diffResult.diff).toContain("+内容行");
        expect(diffResult.diff).toContain("+export const extra = '你好';");
        expect(diffResult.diff).not.toContain("\uFFFD");

        // Also verify conflict reporting preserves unquoted CJK paths.
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(repoDir, nestedRel), "export const v = 999;\n"),
        );
        git(repoDir, ["add", "-A"]);
        git(repoDir, ["commit", "-m", "parent cjk conflict"]);

        const conflictResult = yield* collectAndMergeWorktree({
          parentCwd: repoDir,
          childWorktreePath: wtDir,
          childBranch: branchName,
          strategy: "merge",
        });

        expect(conflictResult.merged).toBe(false);
        expect(conflictResult.errorCode).toBe("MERGE_CONFLICT");
        expect(conflictResult.conflictFiles).toEqual(["测试目录/文件.ts"]);
        expect(conflictResult.abortedCleanly).toBe(true);
      }),
  );

  it.effect(
    "times out hung git hooks, kills the hook process group, and releases the repo merge lock",
    () =>
      Effect.gen(function* () {
        const {
          root,
          repoDir,
          wtDir: wt1,
          branchName: b1,
        } = yield* Effect.promise(() => createRepoWithWorktree("worker/hung-hook"));
        const wt2 = NodePath.join(root, "wt-worker-after-timeout");
        git(repoDir, ["worktree", "add", "-b", "worker/after-timeout", wt2, "main"]);

        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(wt1, "hung.txt"), "hung\n"));
        git(wt1, ["add", "-A"]);
        git(wt1, ["commit", "-m", "commit in wt1"]);

        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(wt2, "ok.txt"), "ok\n"));
        git(wt2, ["add", "-A"]);
        git(wt2, ["commit", "-m", "commit in wt2"]);

        const hookPath = NodePath.join(repoDir, ".git", "hooks", "pre-commit");
        yield* Effect.promise(() =>
          NodeFSP.writeFile(hookPath, "#!/bin/sh\ntrap '' TERM\nsh -c 'sleep 30'\n", {
            mode: 0o755,
          }),
        );

        const timedOutResult = yield* collectAndMergeWorktree({
          parentCwd: repoDir,
          childWorktreePath: wt1,
          childBranch: b1,
          strategy: "squash",
          gitTimeoutMs: 300,
        });

        expect(timedOutResult.merged).toBe(false);
        expect(timedOutResult.errorCode).toBe("GIT_ERROR");
        expect(timedOutResult.abortedCleanly).toBe(true);
        expect(timedOutResult.message).toMatch(/timed out/i);
        expect(git(repoDir, ["status", "--porcelain"])).toBe("");

        const squashMsgPath = NodePath.resolve(
          repoDir,
          git(repoDir, ["rev-parse", "--git-path", "SQUASH_MSG"]),
        );
        const squashMsgExists = yield* Effect.promise(() =>
          NodeFSP.stat(squashMsgPath)
            .then(() => true)
            .catch(() => false),
        );
        expect(squashMsgExists).toBe(false);

        // Remove the hanging hook and confirm the repo lock was released for subsequent merges.
        yield* Effect.promise(() => NodeFSP.rm(hookPath, { force: true }));

        const nextResult = yield* collectAndMergeWorktree({
          parentCwd: repoDir,
          childWorktreePath: wt2,
          childBranch: "worker/after-timeout",
          strategy: "squash",
        });

        expect(nextResult.merged).toBe(true);
        expect(nextResult.errorCode).toBeNull();
        expect(
          yield* Effect.promise(() => NodeFSP.readFile(NodePath.join(repoDir, "ok.txt"), "utf8")),
        ).toBe("ok\n");
      }),
  );

  it.effect(
    "classifies strategy=merge hook failures without conflicts as GIT_ERROR instead of MERGE_CONFLICT",
    () =>
      Effect.gen(function* () {
        const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
          createRepoWithWorktree("worker/merge-hook-fail"),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(wtDir, "feature.ts"), "export const feature = 1;\n"),
        );
        git(wtDir, ["add", "-A"]);
        git(wtDir, ["commit", "-m", "worker feature commit"]);

        const hookPath = NodePath.join(repoDir, ".git", "hooks", "commit-msg");
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            hookPath,
            "#!/bin/sh\necho 'commit-msg rejected by test hook' >&2\nexit 1\n",
            { mode: 0o755 },
          ),
        );

        const result = yield* collectAndMergeWorktree({
          parentCwd: repoDir,
          childWorktreePath: wtDir,
          childBranch: branchName,
          strategy: "merge",
          commitMessage: "merge: integrate feature",
        });

        expect(result.merged).toBe(false);
        expect(result.errorCode).toBe("GIT_ERROR");
        expect(result.conflictFiles).toEqual([]);
        expect(result.abortedCleanly).toBe(true);
        expect(result.message).toContain("commit-msg rejected by test hook");
        expect(git(repoDir, ["status", "--porcelain"])).toBe("");
      }),
  );

  it.effect(
    "removes leftover SQUASH_MSG on squash conflict and commit-hook failure in main and linked worktrees",
    () =>
      Effect.gen(function* () {
        const squashMsgExistsAt = async (cwd: string) => {
          const squashMsgPath = NodePath.resolve(
            cwd,
            git(cwd, ["rev-parse", "--git-path", "SQUASH_MSG"]),
          );
          return NodeFSP.stat(squashMsgPath)
            .then(() => true)
            .catch(() => false);
        };

        // Case 1: Squash conflict in main checkout removes .git/SQUASH_MSG.
        const conflictRepo = yield* Effect.promise(() =>
          createRepoWithWorktree("worker/squash-conflict-msg"),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(conflictRepo.repoDir, "README.md"),
            "parent-line\nline2\n",
          ),
        );
        git(conflictRepo.repoDir, ["add", "-A"]);
        git(conflictRepo.repoDir, ["commit", "-m", "parent edit"]);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(conflictRepo.wtDir, "README.md"), "child-line\nline2\n"),
        );
        git(conflictRepo.wtDir, ["add", "-A"]);
        git(conflictRepo.wtDir, ["commit", "-m", "child edit"]);

        const conflictResult = yield* collectAndMergeWorktree({
          parentCwd: conflictRepo.repoDir,
          childWorktreePath: conflictRepo.wtDir,
          childBranch: conflictRepo.branchName,
          strategy: "squash",
        });

        expect(conflictResult.merged).toBe(false);
        expect(conflictResult.errorCode).toBe("MERGE_CONFLICT");
        expect(conflictResult.abortedCleanly).toBe(true);
        expect(yield* Effect.promise(() => squashMsgExistsAt(conflictRepo.repoDir))).toBe(false);

        // Case 2: Squash commit-hook failure in main checkout removes .git/SQUASH_MSG.
        const hookRepo = yield* Effect.promise(() =>
          createRepoWithWorktree("worker/squash-hook-msg"),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(hookRepo.wtDir, "hooked.ts"), "export const h = 1;\n"),
        );
        git(hookRepo.wtDir, ["add", "-A"]);
        git(hookRepo.wtDir, ["commit", "-m", "worker hooked commit"]);

        const hookPath = NodePath.join(hookRepo.repoDir, ".git", "hooks", "pre-commit");
        yield* Effect.promise(() =>
          NodeFSP.writeFile(hookPath, "#!/bin/sh\necho 'pre-commit rejected' >&2\nexit 1\n", {
            mode: 0o755,
          }),
        );

        const hookResult = yield* collectAndMergeWorktree({
          parentCwd: hookRepo.repoDir,
          childWorktreePath: hookRepo.wtDir,
          childBranch: hookRepo.branchName,
          strategy: "squash",
        });

        expect(hookResult.merged).toBe(false);
        expect(hookResult.errorCode).toBe("GIT_ERROR");
        expect(hookResult.abortedCleanly).toBe(true);
        expect(yield* Effect.promise(() => squashMsgExistsAt(hookRepo.repoDir))).toBe(false);

        // Case 3: Squash conflict when parentCwd is itself a linked worktree removes worktree-scoped SQUASH_MSG.
        const linkedRepo = yield* Effect.promise(() =>
          createRepoWithWorktree("worker/linked-child"),
        );
        const parentWtDir = NodePath.join(linkedRepo.root, "wt-parent");
        git(linkedRepo.repoDir, ["worktree", "add", "-b", "parent/base", parentWtDir, "main"]);

        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(parentWtDir, "README.md"), "linked-parent\nline2\n"),
        );
        git(parentWtDir, ["add", "-A"]);
        git(parentWtDir, ["commit", "-m", "linked parent edit"]);

        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(linkedRepo.wtDir, "README.md"), "linked-child\nline2\n"),
        );
        git(linkedRepo.wtDir, ["add", "-A"]);
        git(linkedRepo.wtDir, ["commit", "-m", "linked child edit"]);

        const linkedResult = yield* collectAndMergeWorktree({
          parentCwd: parentWtDir,
          childWorktreePath: linkedRepo.wtDir,
          childBranch: linkedRepo.branchName,
          strategy: "squash",
        });

        expect(linkedResult.merged).toBe(false);
        expect(linkedResult.errorCode).toBe("MERGE_CONFLICT");
        expect(linkedResult.abortedCleanly).toBe(true);
        expect(yield* Effect.promise(() => squashMsgExistsAt(parentWtDir))).toBe(false);
      }),
  );
});
