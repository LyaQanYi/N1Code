// @effect-diagnostics nodeBuiltinImport:off -- Creates real temporary git repos to test worktree merging.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@n1code/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import {
  __testing as worktreeCollectMergeTesting,
  collectAndMergeWorktree,
} from "./WorktreeCollectMergeService.ts";

vi.mock("node:child_process", { spy: true });
vi.mock("node:fs/promises", { spy: true });

function git(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  }).trim();
}

function gitRaw(cwd: string, args: ReadonlyArray<string>) {
  return NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

describe("WorktreeCollectMergeService", () => {
  const tempDirs: Array<string> = [];

  const createRepoWithWorktree = async (branchName = "worker/task-1", directoryName?: string) => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n1-wt-merge-"));
    tempDirs.push(root);
    const repoDir = NodePath.join(root, "repo");
    const wtDir = NodePath.join(root, directoryName ?? `wt-${branchName.replaceAll("/", "-")}`);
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
      const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
        createRepoWithWorktree(
          "worker/preview",
          HostProcess.Platform.defaultValue() === "win32" ? "预览" : "预览\nworktree",
        ),
      );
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

  it.effect(
    "refuses merge without aborting pre-existing in-progress git operations in parent",
    () =>
      Effect.gen(function* () {
        // Case 1: Pre-existing --no-commit merge whose tree matches HEAD (clean git status, MERGE_HEAD present).
        const mergeRepo = yield* Effect.promise(() =>
          createRepoWithWorktree("worker/preexisting-merge"),
        );
        git(mergeRepo.repoDir, ["checkout", "-b", "side-empty"]);
        git(mergeRepo.repoDir, ["commit", "--allow-empty", "-m", "empty side commit"]);
        const sideSha = git(mergeRepo.repoDir, ["rev-parse", "HEAD"]);
        git(mergeRepo.repoDir, ["checkout", "main"]);
        git(mergeRepo.repoDir, ["merge", "--no-commit", "--no-ff", "side-empty"]);
        const parentHeadBefore = git(mergeRepo.repoDir, ["rev-parse", "HEAD"]);
        const mergeHeadPath = NodePath.resolve(
          mergeRepo.repoDir,
          git(mergeRepo.repoDir, ["rev-parse", "--git-path", "MERGE_HEAD"]),
        );
        expect(git(mergeRepo.repoDir, ["status", "--porcelain"])).toBe("");

        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(mergeRepo.wtDir, "child.txt"), "child change\n"),
        );

        for (const strategy of ["merge", "squash"] as const) {
          const result = yield* collectAndMergeWorktree({
            parentCwd: mergeRepo.repoDir,
            childWorktreePath: mergeRepo.wtDir,
            childBranch: mergeRepo.branchName,
            strategy,
          });

          expect(result.merged).toBe(false);
          expect(result.errorCode).toBe("DIRTY_WORKING_TREE");
          expect(result.abortedCleanly).toBe(true);
          expect(result.worktreeCleaned).toBe(false);
          expect(result.changedFiles).toEqual(["child.txt"]);
          expect(git(mergeRepo.repoDir, ["rev-parse", "HEAD"])).toBe(parentHeadBefore);
          expect(yield* Effect.promise(() => NodeFSP.readFile(mergeHeadPath, "utf8"))).toContain(
            sideSha,
          );
          expect(git(mergeRepo.repoDir, ["diff", "--cached", "--name-only"])).toBe("");
        }

        // Case 2: Pre-existing conflicted cherry-pick (CHERRY_PICK_HEAD present).
        const cpRepo = yield* Effect.promise(() => createRepoWithWorktree("worker/preexisting-cp"));
        git(cpRepo.repoDir, ["checkout", "-b", "cp-source"]);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(cpRepo.repoDir, "README.md"), "cp-source\nline2\n"),
        );
        git(cpRepo.repoDir, ["add", "-A"]);
        git(cpRepo.repoDir, ["commit", "-m", "cp source"]);
        const cpSha = git(cpRepo.repoDir, ["rev-parse", "HEAD"]);
        git(cpRepo.repoDir, ["checkout", "main"]);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(cpRepo.repoDir, "README.md"), "main-edit\nline2\n"),
        );
        git(cpRepo.repoDir, ["add", "-A"]);
        git(cpRepo.repoDir, ["commit", "-m", "main edit"]);
        const cpHeadBefore = git(cpRepo.repoDir, ["rev-parse", "HEAD"]);
        const cpRun = gitRaw(cpRepo.repoDir, ["cherry-pick", cpSha]);
        expect(cpRun.status).not.toBe(0);
        const cpHeadPath = NodePath.resolve(
          cpRepo.repoDir,
          git(cpRepo.repoDir, ["rev-parse", "--git-path", "CHERRY_PICK_HEAD"]),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(cpRepo.wtDir, "worker.txt"), "worker\n"),
        );

        const cpResult = yield* collectAndMergeWorktree({
          parentCwd: cpRepo.repoDir,
          childWorktreePath: cpRepo.wtDir,
          childBranch: cpRepo.branchName,
          strategy: "merge",
        });

        expect(cpResult.merged).toBe(false);
        expect(cpResult.errorCode).toBe("DIRTY_WORKING_TREE");
        expect(cpResult.abortedCleanly).toBe(true);
        expect(git(cpRepo.repoDir, ["rev-parse", "HEAD"])).toBe(cpHeadBefore);
        expect(yield* Effect.promise(() => NodeFSP.readFile(cpHeadPath, "utf8"))).toContain(cpSha);

        // Case 3: Pre-existing conflicted rebase (rebase-merge / REBASE_HEAD present).
        const rbRepo = yield* Effect.promise(() =>
          createRepoWithWorktree("worker/preexisting-rebase"),
        );
        git(rbRepo.repoDir, ["checkout", "-b", "rb-base"]);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(rbRepo.repoDir, "README.md"), "rb-base\nline2\n"),
        );
        git(rbRepo.repoDir, ["add", "-A"]);
        git(rbRepo.repoDir, ["commit", "-m", "rb base"]);
        git(rbRepo.repoDir, ["checkout", "main"]);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(rbRepo.repoDir, "README.md"), "rb-main\nline2\n"),
        );
        git(rbRepo.repoDir, ["add", "-A"]);
        git(rbRepo.repoDir, ["commit", "-m", "rb main"]);
        const rbRun = gitRaw(rbRepo.repoDir, ["rebase", "rb-base"]);
        expect(rbRun.status).not.toBe(0);
        const rbMergeDir = NodePath.resolve(
          rbRepo.repoDir,
          git(rbRepo.repoDir, ["rev-parse", "--git-path", "rebase-merge"]),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(rbRepo.wtDir, "worker.txt"), "worker\n"),
        );

        const rbResult = yield* collectAndMergeWorktree({
          parentCwd: rbRepo.repoDir,
          childWorktreePath: rbRepo.wtDir,
          childBranch: rbRepo.branchName,
          strategy: "squash",
        });

        expect(rbResult.merged).toBe(false);
        expect(rbResult.errorCode).toBe("DIRTY_WORKING_TREE");
        expect(rbResult.abortedCleanly).toBe(true);
        const rbDirStillExists = yield* Effect.promise(() =>
          NodeFSP.stat(rbMergeDir)
            .then((stat) => stat.isDirectory())
            .catch(() => false),
        );
        expect(rbDirStillExists).toBe(true);
      }),
  );

  it.effect(
    "guards concurrent parent unstaged edit, staged edit, branch switch, in-progress merge, hook failure, and conflict during hook-blocked child commit",
    () =>
      Effect.gen(function* () {
        const installOneShotChildPreCommitHook = async (
          repoDir: string,
          markerFile: string,
          body: string,
        ) => {
          const hookPath = NodePath.join(repoDir, ".git", "hooks", "pre-commit");
          const script = [
            "#!/bin/sh",
            "set -e",
            `if [ ! -f ${shellQuote(markerFile)} ]; then`,
            `  : > ${shellQuote(markerFile)}`,
            "  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_PREFIX",
            body,
            "fi",
            "exit 0",
            "",
          ].join("\n");
          await NodeFSP.writeFile(hookPath, script, { mode: 0o755 });
        };

        // 1. Unstaged edit in parent during hook-blocked child commit.
        for (const strategy of ["squash", "merge"] as const) {
          const { root, repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree(`worker/unstaged-${strategy}`),
          );
          const parentHeadBefore = git(repoDir, ["rev-parse", "HEAD"]);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "child-feature.txt"), "from child\n"),
          );
          yield* Effect.promise(() =>
            installOneShotChildPreCommitHook(
              repoDir,
              NodePath.join(root, "marker"),
              `printf 'user-unstaged-edit\\n' > ${shellQuote(NodePath.join(repoDir, "README.md"))}`,
            ),
          );

          const result = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy,
          });

          expect(result.merged).toBe(false);
          expect(result.errorCode).toBe("DIRTY_WORKING_TREE");
          expect(result.abortedCleanly).toBe(true);
          expect(result.worktreeCleaned).toBe(false);
          expect(result.changedFiles).toEqual(["child-feature.txt"]);
          expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(parentHeadBefore);
          expect(git(repoDir, ["diff", "--cached", "--name-only"])).toBe("");
          expect(
            yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(repoDir, "README.md"), "utf8"),
            ),
          ).toBe("user-unstaged-edit\n");
          const childInParent = yield* Effect.promise(() =>
            NodeFSP.stat(NodePath.join(repoDir, "child-feature.txt"))
              .then(() => true)
              .catch(() => false),
          );
          expect(childInParent).toBe(false);
        }

        // 2. Staged edit in parent during hook-blocked child commit.
        for (const strategy of ["squash", "merge"] as const) {
          const { root, repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree(`worker/staged-${strategy}`),
          );
          const parentHeadBefore = git(repoDir, ["rev-parse", "HEAD"]);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "child-feature.txt"), "from child\n"),
          );
          yield* Effect.promise(() =>
            installOneShotChildPreCommitHook(
              repoDir,
              NodePath.join(root, "marker"),
              [
                `printf 'keep-my-staged-work\\n' > ${shellQuote(NodePath.join(repoDir, "user-staged.txt"))}`,
                `git -C ${shellQuote(repoDir)} add user-staged.txt`,
              ].join("\n"),
            ),
          );

          const result = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy,
          });

          expect(result.merged).toBe(false);
          expect(result.errorCode).toBe("DIRTY_WORKING_TREE");
          expect(result.abortedCleanly).toBe(true);
          expect(result.changedFiles).toEqual(["child-feature.txt"]);
          expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(parentHeadBefore);
          expect(git(repoDir, ["diff", "--cached", "--name-only"])).toBe("user-staged.txt");
          expect(
            yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(repoDir, "user-staged.txt"), "utf8"),
            ),
          ).toBe("keep-my-staged-work\n");
        }

        // 3. Branch switch in parent (even to a branch at the same commit SHA) during hook-blocked child commit.
        for (const strategy of ["squash", "merge"] as const) {
          const { root, repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree(`worker/switch-${strategy}`),
          );
          const parentHeadBefore = git(repoDir, ["rev-parse", "HEAD"]);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "child-feature.txt"), "from child\n"),
          );
          yield* Effect.promise(() =>
            installOneShotChildPreCommitHook(
              repoDir,
              NodePath.join(root, "marker"),
              `git -C ${shellQuote(repoDir)} checkout -q -b other-branch`,
            ),
          );

          const result = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy,
          });

          expect(result.merged).toBe(false);
          expect(result.errorCode).toBe("GIT_ERROR");
          expect(result.abortedCleanly).toBe(true);
          expect(result.changedFiles).toEqual(["child-feature.txt"]);
          expect(git(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("other-branch");
          expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(parentHeadBefore);
          expect(git(repoDir, ["rev-parse", "refs/heads/main"])).toBe(parentHeadBefore);
          expect(git(repoDir, ["status", "--porcelain"])).toBe("");
        }

        // 4. In-progress merge started in parent during hook-blocked child commit.
        {
          const { root, repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree("worker/concurrent-merge-op"),
          );
          git(repoDir, ["checkout", "-b", "side-feature"]);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(repoDir, "side.txt"), "from side\n"),
          );
          git(repoDir, ["add", "-A"]);
          git(repoDir, ["commit", "-m", "side commit"]);
          const sideSha = git(repoDir, ["rev-parse", "HEAD"]);
          git(repoDir, ["checkout", "main"]);
          const parentHeadBefore = git(repoDir, ["rev-parse", "HEAD"]);
          const mergeHeadPath = NodePath.resolve(
            repoDir,
            git(repoDir, ["rev-parse", "--git-path", "MERGE_HEAD"]),
          );

          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "child-feature.txt"), "from child\n"),
          );
          yield* Effect.promise(() =>
            installOneShotChildPreCommitHook(
              repoDir,
              NodePath.join(root, "marker"),
              `git -C ${shellQuote(repoDir)} merge --no-commit --no-ff side-feature >/dev/null 2>&1`,
            ),
          );

          const result = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy: "merge",
          });

          expect(result.merged).toBe(false);
          expect(result.errorCode).toBe("DIRTY_WORKING_TREE");
          expect(result.abortedCleanly).toBe(true);
          expect(result.changedFiles).toEqual(["child-feature.txt"]);
          expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(parentHeadBefore);
          expect(yield* Effect.promise(() => NodeFSP.readFile(mergeHeadPath, "utf8"))).toContain(
            sideSha,
          );
          expect(git(repoDir, ["diff", "--cached", "--name-only"])).toBe("side.txt");
          expect(
            yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(repoDir, "side.txt"), "utf8"),
            ),
          ).toBe("from side\n");
        }

        // 5. Hook failure during child commit while parent also receives concurrent staged work.
        {
          const { root, repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree("worker/child-hook-fail"),
          );
          const parentHeadBefore = git(repoDir, ["rev-parse", "HEAD"]);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "child-feature.txt"), "from child\n"),
          );
          yield* Effect.promise(() =>
            installOneShotChildPreCommitHook(
              repoDir,
              NodePath.join(root, "marker"),
              [
                `printf 'parent-wip\\n' > ${shellQuote(NodePath.join(repoDir, "parent-wip.txt"))}`,
                `git -C ${shellQuote(repoDir)} add parent-wip.txt`,
                "echo 'child pre-commit rejected' >&2",
                "exit 1",
              ].join("\n"),
            ),
          );

          const result = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy: "squash",
          });

          expect(result.merged).toBe(false);
          expect(result.errorCode).toBe("GIT_ERROR");
          expect(result.abortedCleanly).toBe(true);
          expect(result.changedFiles).toEqual([]);
          expect(result.message).toContain("child pre-commit rejected");
          expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(parentHeadBefore);
          expect(git(repoDir, ["diff", "--cached", "--name-only"])).toBe("parent-wip.txt");
          expect(
            yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(repoDir, "parent-wip.txt"), "utf8"),
            ),
          ).toBe("parent-wip\n");
        }

        // 6. Merge conflict abort after hook-blocked child commit completes cleanly.
        for (const strategy of ["merge", "squash"] as const) {
          const { root, repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree(`worker/conflict-hook-${strategy}`),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(repoDir, "README.md"), "parent-conflict-line\nline2\n"),
          );
          git(repoDir, ["add", "-A"]);
          git(repoDir, ["commit", "-m", "parent conflict commit"]);
          const parentHeadBefore = git(repoDir, ["rev-parse", "HEAD"]);

          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "README.md"), "child-conflict-line\nline2\n"),
          );
          yield* Effect.promise(() =>
            installOneShotChildPreCommitHook(repoDir, NodePath.join(root, "marker"), ":"),
          );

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
          expect(result.changedFiles).toEqual(["README.md"]);
          expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(parentHeadBefore);
          expect(git(repoDir, ["status", "--porcelain"])).toBe("");
          expect(git(repoDir, ["diff", "--cached", "--name-only"])).toBe("");
          expect(
            yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(repoDir, "README.md"), "utf8"),
            ),
          ).toBe("parent-conflict-line\nline2\n");
        }
      }),
  );

  it.effect(
    "isolates squash commits from concurrent parent staging during parent hooks and preserves concurrent edits when rollback is unsafe",
    () =>
      Effect.gen(function* () {
        // Case 1: Succeeding parent pre-commit hook stages a concurrent file into real .git/index during squash.
        {
          const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree("worker/isolated-squash-idx"),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "child-only.txt"), "from child\n"),
          );
          git(wtDir, ["add", "-A"]);
          git(wtDir, ["commit", "-m", "child commit"]);

          const hookPath = NodePath.join(repoDir, ".git", "hooks", "pre-commit");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              hookPath,
              [
                "#!/bin/sh",
                "set -e",
                "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_PREFIX",
                `printf 'concurrent-user-staged\\n' > ${shellQuote(NodePath.join(repoDir, "user-staged.txt"))}`,
                `git -C ${shellQuote(repoDir)} add user-staged.txt`,
                "exit 0",
                "",
              ].join("\n"),
              { mode: 0o755 },
            ),
          );

          const result = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy: "squash",
            commitMessage: "feat: child only squash",
          });

          expect(result.merged).toBe(true);
          expect(result.errorCode).toBeNull();
          expect(result.changedFiles).toEqual(["child-only.txt"]);
          expect(result.commitSha).toBeTruthy();
          expect(
            git(repoDir, ["diff-tree", "--no-commit-id", "--name-only", "-r", result.commitSha!]),
          ).toBe("child-only.txt");
          expect(git(repoDir, ["diff", "--cached", "--name-only"])).toBe("user-staged.txt");
          expect(
            yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(repoDir, "user-staged.txt"), "utf8"),
            ),
          ).toBe("concurrent-user-staged\n");
        }

        // Case 1b: Concurrent `git add` in parent between pre-commit check and isolated index copy aborts with DIRTY_WORKING_TREE.
        {
          const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree("worker/squash-precopy-race"),
          );
          const parentHeadBefore = git(repoDir, ["rev-parse", "HEAD"]);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "child-only.txt"), "from child\n"),
          );
          git(wtDir, ["add", "-A"]);
          git(wtDir, ["commit", "-m", "child commit"]);
          // An active parent hook selects the hook-respecting squash commit path that uses runGitWithIsolatedIndexCopy.
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(repoDir, ".git", "hooks", "pre-commit"),
              "#!/bin/sh\nexit 0\n",
              { mode: 0o755 },
            ),
          );

          let injected = false;
          const copySpy = vi.spyOn(NodeFSP, "copyFile");
          copySpy.mockImplementation(async (src, dest) => {
            if (!injected && String(dest).includes("n1-wt-idx-")) {
              injected = true;
              await NodeFSP.writeFile(
                NodePath.join(repoDir, "raced-user.txt"),
                "staged-before-copy\n",
              );
              git(repoDir, ["add", "raced-user.txt"]);
              copySpy.mockRestore();
              return NodeFSP.copyFile(src, dest);
            }
            copySpy.mockRestore();
            return NodeFSP.copyFile(src, dest);
          });
          const result = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy: "squash",
            commitMessage: "feat: child only squash",
          }).pipe(Effect.ensuring(Effect.sync(() => copySpy.mockRestore())));

          expect(injected).toBe(true);
          expect(result.merged).toBe(false);
          expect(result.errorCode).toBe("DIRTY_WORKING_TREE");
          expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(parentHeadBefore);
          expect(git(repoDir, ["diff", "--cached", "--name-only"]).split(/\r?\n/u)).toContain(
            "raced-user.txt",
          );
          expect(
            yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(repoDir, "raced-user.txt"), "utf8"),
            ),
          ).toBe("staged-before-copy\n");
        }

        // Case 1c: Pre-commit hook modifies committed child file via isolated index while user concurrently stages another file in real index.
        {
          const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree("worker/squash-hook-edit-and-user-stage"),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "child-only.txt"), "from child\n"),
          );
          git(wtDir, ["add", "-A"]);
          git(wtDir, ["commit", "-m", "child commit"]);

          const hookPath = NodePath.join(repoDir, ".git", "hooks", "pre-commit");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              hookPath,
              [
                "#!/bin/sh",
                "set -e",
                `printf 'formatted-by-hook\\n' > ${shellQuote(NodePath.join(repoDir, "child-only.txt"))}`,
                `git -C ${shellQuote(repoDir)} add child-only.txt`,
                "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_PREFIX",
                `printf 'concurrent-user-staged\\n' > ${shellQuote(NodePath.join(repoDir, "user-staged.txt"))}`,
                `git -C ${shellQuote(repoDir)} add user-staged.txt`,
                "exit 0",
                "",
              ].join("\n"),
              { mode: 0o755 },
            ),
          );

          const result = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy: "squash",
            commitMessage: "feat: hook formatted child",
          });

          expect(result.merged).toBe(true);
          expect(result.errorCode).toBeNull();
          expect(
            git(repoDir, ["diff-tree", "--no-commit-id", "--name-only", "-r", result.commitSha!]),
          ).toBe("child-only.txt");
          expect(git(repoDir, ["show", `${result.commitSha!}:child-only.txt`])).toBe(
            "formatted-by-hook",
          );
          expect(git(repoDir, ["diff", "--cached", "--name-only"])).toBe("user-staged.txt");
        }

        // Case 2: Failing parent pre-commit hook (squash) after concurrent staging preserves parent state with abortedCleanly=false.
        {
          const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree("worker/squash-unsafe-rollback"),
          );
          const parentHeadBefore = git(repoDir, ["rev-parse", "HEAD"]);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "child-only.txt"), "from child\n"),
          );
          git(wtDir, ["add", "-A"]);
          git(wtDir, ["commit", "-m", "child commit"]);

          const hookPath = NodePath.join(repoDir, ".git", "hooks", "pre-commit");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              hookPath,
              [
                "#!/bin/sh",
                "set -e",
                "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_PREFIX",
                `printf 'do-not-wipe-squash\\n' > ${shellQuote(NodePath.join(repoDir, "user-staged.txt"))}`,
                `git -C ${shellQuote(repoDir)} add user-staged.txt`,
                "echo 'reject after user staged' >&2",
                "exit 1",
                "",
              ].join("\n"),
              { mode: 0o755 },
            ),
          );

          const result = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy: "squash",
          });

          expect(result.merged).toBe(false);
          expect(result.errorCode).toBe("GIT_ERROR");
          expect(result.abortedCleanly).toBe(false);
          expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(parentHeadBefore);
          expect(git(repoDir, ["diff", "--cached", "--name-only"]).split(/\r?\n/u)).toContain(
            "user-staged.txt",
          );
          expect(
            yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(repoDir, "user-staged.txt"), "utf8"),
            ),
          ).toBe("do-not-wipe-squash\n");
        }

        // Case 3: Failing parent commit-msg hook (merge) after concurrent staging preserves parent state with abortedCleanly=false.
        {
          const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree("worker/merge-unsafe-rollback"),
          );
          const parentHeadBefore = git(repoDir, ["rev-parse", "HEAD"]);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "child-only.txt"), "from child\n"),
          );
          git(wtDir, ["add", "-A"]);
          git(wtDir, ["commit", "-m", "child commit"]);

          const hookPath = NodePath.join(repoDir, ".git", "hooks", "commit-msg");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              hookPath,
              [
                "#!/bin/sh",
                "set -e",
                "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_PREFIX",
                `printf 'do-not-wipe-merge\\n' > ${shellQuote(NodePath.join(repoDir, "user-staged.txt"))}`,
                `git -C ${shellQuote(repoDir)} add user-staged.txt`,
                "echo 'commit-msg reject after user staged' >&2",
                "exit 1",
                "",
              ].join("\n"),
              { mode: 0o755 },
            ),
          );

          const result = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy: "merge",
          });

          expect(result.merged).toBe(false);
          expect(result.errorCode).toBe("GIT_ERROR");
          expect(result.abortedCleanly).toBe(false);
          expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(parentHeadBefore);
          expect(git(repoDir, ["diff", "--cached", "--name-only"]).split(/\r?\n/u)).toContain(
            "user-staged.txt",
          );
          expect(
            yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(repoDir, "user-staged.txt"), "utf8"),
            ),
          ).toBe("do-not-wipe-merge\n");
        }
      }),
  );

  it.effect(
    "collects untracked files and preserves post-snapshot writes across default, no, normal, and all status.showUntrackedFiles settings",
    () =>
      Effect.gen(function* () {
        const showUntrackedModes = [undefined, "no", "normal", "all"] as const;

        for (const mode of showUntrackedModes) {
          const suffix = mode ?? "default";

          // Scenario A: Only untracked new file (nested directory) with cleanupWorktree=true.
          {
            const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
              createRepoWithWorktree(`worker/untracked-only-${suffix}`),
            );
            if (mode !== undefined) {
              git(repoDir, ["config", "status.showUntrackedFiles", mode]);
            }
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(NodePath.join(wtDir, "nested"), { recursive: true });
              await NodeFSP.writeFile(
                NodePath.join(wtDir, "nested", "untracked-only.txt"),
                `only-untracked-${suffix}\n`,
              );
            });

            const result = yield* collectAndMergeWorktree({
              parentCwd: repoDir,
              childWorktreePath: wtDir,
              childBranch: branchName,
              strategy: "squash",
              cleanupWorktree: true,
            });

            expect(result.merged).toBe(true);
            expect(result.errorCode).toBeNull();
            expect(result.worktreeCleaned).toBe(true);
            expect(result.changedFiles).toContain("nested/untracked-only.txt");
            expect(
              yield* Effect.promise(() =>
                NodeFSP.readFile(NodePath.join(repoDir, "nested", "untracked-only.txt"), "utf8"),
              ),
            ).toBe(`only-untracked-${suffix}\n`);
          }

          // Scenario B: Modified tracked file + untracked new file with cleanupWorktree=true.
          {
            const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
              createRepoWithWorktree(`worker/mod-and-untracked-${suffix}`),
            );
            if (mode !== undefined) {
              git(repoDir, ["config", "status.showUntrackedFiles", mode]);
            }
            yield* Effect.promise(async () => {
              await NodeFSP.writeFile(NodePath.join(wtDir, "README.md"), `mod-${suffix}\nline2\n`);
              await NodeFSP.mkdir(NodePath.join(wtDir, "extra"), { recursive: true });
              await NodeFSP.writeFile(
                NodePath.join(wtDir, "extra", "untracked.txt"),
                `extra-${suffix}\n`,
              );
            });

            const result = yield* collectAndMergeWorktree({
              parentCwd: repoDir,
              childWorktreePath: wtDir,
              childBranch: branchName,
              strategy: "squash",
              cleanupWorktree: true,
            });

            expect(result.merged).toBe(true);
            expect(result.errorCode).toBeNull();
            expect(result.worktreeCleaned).toBe(true);
            expect(result.changedFiles).toContain("README.md");
            expect(result.changedFiles).toContain("extra/untracked.txt");
            expect(
              yield* Effect.promise(() =>
                NodeFSP.readFile(NodePath.join(repoDir, "README.md"), "utf8"),
              ),
            ).toBe(`mod-${suffix}\nline2\n`);
            expect(
              yield* Effect.promise(() =>
                NodeFSP.readFile(NodePath.join(repoDir, "extra", "untracked.txt"), "utf8"),
              ),
            ).toBe(`extra-${suffix}\n`);
          }

          // Scenario C1: File written into child immediately after child snapshot (post-commit hook).
          {
            const { root, repoDir, wtDir, branchName } = yield* Effect.promise(() =>
              createRepoWithWorktree(`worker/post-snap-${suffix}`),
            );
            if (mode !== undefined) {
              git(repoDir, ["config", "status.showUntrackedFiles", mode]);
            }
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(wtDir, "initial.txt"), "initial\n"),
            );
            const marker = NodePath.join(root, "post-commit-marker");
            const postCommitHook = NodePath.join(repoDir, ".git", "hooks", "post-commit");
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                postCommitHook,
                [
                  "#!/bin/sh",
                  "set -e",
                  `if [ ! -f ${shellQuote(marker)} ]; then`,
                  `  : > ${shellQuote(marker)}`,
                  `  printf 'written-after-snapshot\\n' > ${shellQuote(NodePath.join(wtDir, "late-after-snapshot.txt"))}`,
                  "fi",
                  "exit 0",
                  "",
                ].join("\n"),
                { mode: 0o755 },
              ),
            );

            const result = yield* collectAndMergeWorktree({
              parentCwd: repoDir,
              childWorktreePath: wtDir,
              childBranch: branchName,
              strategy: "squash",
              cleanupWorktree: true,
            });

            expect(result.merged).toBe(false);
            expect(result.errorCode).toBe("DIRTY_WORKING_TREE");
            expect(result.worktreeCleaned).toBe(false);
            expect(
              yield* Effect.promise(() =>
                NodeFSP.readFile(NodePath.join(wtDir, "late-after-snapshot.txt"), "utf8"),
              ),
            ).toBe("written-after-snapshot\n");
          }

          // Scenario C2: File written into child after snapshot during parent merge before cleanup.
          {
            const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
              createRepoWithWorktree(`worker/during-merge-${suffix}`),
            );
            if (mode !== undefined) {
              git(repoDir, ["config", "status.showUntrackedFiles", mode]);
            }
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(wtDir, "committed.txt"), "committed\n"),
            );
            git(wtDir, ["add", "-A"]);
            git(wtDir, ["commit", "-m", "committed in child"]);

            const preCommitHook = NodePath.join(repoDir, ".git", "hooks", "pre-commit");
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                preCommitHook,
                [
                  "#!/bin/sh",
                  "set -e",
                  `printf 'written-during-merge\\n' > ${shellQuote(NodePath.join(wtDir, "late-during-merge.txt"))}`,
                  "exit 0",
                  "",
                ].join("\n"),
                { mode: 0o755 },
              ),
            );

            const result = yield* collectAndMergeWorktree({
              parentCwd: repoDir,
              childWorktreePath: wtDir,
              childBranch: branchName,
              strategy: "squash",
              cleanupWorktree: true,
            });

            expect(result.merged).toBe(true);
            expect(result.worktreeCleaned).toBe(false);
            expect(
              yield* Effect.promise(() =>
                NodeFSP.readFile(NodePath.join(wtDir, "late-during-merge.txt"), "utf8"),
              ),
            ).toBe("written-during-merge\n");
          }
        }

        // Parent untracked file must also be detected when status.showUntrackedFiles=no.
        const parentNoUntracked = yield* Effect.promise(() =>
          createRepoWithWorktree("worker/parent-untracked-no"),
        );
        git(parentNoUntracked.repoDir, ["config", "status.showUntrackedFiles", "no"]);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(parentNoUntracked.wtDir, "child.txt"), "child\n"),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(parentNoUntracked.repoDir, "parent-untracked.txt"),
            "keep-parent-untracked\n",
          ),
        );

        const parentDirtyRes = yield* collectAndMergeWorktree({
          parentCwd: parentNoUntracked.repoDir,
          childWorktreePath: parentNoUntracked.wtDir,
          childBranch: parentNoUntracked.branchName,
          strategy: "squash",
        });

        expect(parentDirtyRes.merged).toBe(false);
        expect(parentDirtyRes.errorCode).toBe("DIRTY_WORKING_TREE");
        expect(
          yield* Effect.promise(() =>
            NodeFSP.readFile(
              NodePath.join(parentNoUntracked.repoDir, "parent-untracked.txt"),
              "utf8",
            ),
          ),
        ).toBe("keep-parent-untracked\n");
      }),
  );

  it.effect(
    "renders untracked symlinks as mode 120000 target previews without reading external files",
    () =>
      Effect.gen(function* () {
        const { root, repoDir, wtDir, branchName } = yield* Effect.promise(() =>
          createRepoWithWorktree("worker/symlink-preview"),
        );
        const secretSentinel = "TOP_SECRET_HOST_CREDENTIAL_DO_NOT_LEAK_987654";
        const externalSecretPath = NodePath.join(root, "outside-secret.txt");
        const relativeSecretTarget = NodePath.relative(
          NodePath.join(wtDir, "nested"),
          externalSecretPath,
        );
        const danglingTarget = "/nonexistent/outside-dangling-target";

        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(externalSecretPath, `${secretSentinel}\n`);
          await NodeFSP.symlink(externalSecretPath, NodePath.join(wtDir, "abs-secret-link"));
          await NodeFSP.mkdir(NodePath.join(wtDir, "nested"), { recursive: true });
          await NodeFSP.symlink(
            relativeSecretTarget,
            NodePath.join(wtDir, "nested", "rel-secret-link"),
          );
          await NodeFSP.symlink(danglingTarget, NodePath.join(wtDir, "dangling-link"));
          await NodeFSP.writeFile(NodePath.join(wtDir, "normal.txt"), "safe regular content\n");
        });

        const result = yield* collectAndMergeWorktree({
          parentCwd: repoDir,
          childWorktreePath: wtDir,
          childBranch: branchName,
          strategy: "diff_only",
        });

        expect(result.merged).toBe(false);
        expect(result.errorCode).toBeNull();
        expect(result.changedFiles).toContain("abs-secret-link");
        expect(result.changedFiles).toContain("nested/rel-secret-link");
        expect(result.changedFiles).toContain("dangling-link");
        expect(result.changedFiles).toContain("normal.txt");
        expect(result.diff).toContain("new file mode 120000");
        expect(result.diff).toContain(`+${externalSecretPath}`);
        expect(result.diff).toContain(`+${relativeSecretTarget}`);
        expect(result.diff).toContain(`+${danglingTarget}`);
        expect(result.diff).toContain("+safe regular content");
        expect(result.diff).not.toContain(secretSentinel);
      }),
  );

  it.effect(
    "rejects same-SHA-different-branch drift, handles detached HEAD auto-commit without dangling commits, and verifies git-common-dir ownership",
    () =>
      Effect.gen(function* () {
        // Case 1: Same-SHA-different-branch — stale childBranch points to same SHA as current HEAD on another branch.
        {
          const { repoDir, wtDir } = yield* Effect.promise(() =>
            createRepoWithWorktree("worker/branch-a"),
          );
          const parentHeadBefore = git(repoDir, ["rev-parse", "HEAD"]);
          git(wtDir, ["checkout", "-b", "worker/branch-b"]);
          expect(git(repoDir, ["rev-parse", "worker/branch-a"])).toBe(
            git(wtDir, ["rev-parse", "HEAD"]),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "branch-b-work.txt"), "branch b work\n"),
          );

          const result = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: "worker/branch-a",
            strategy: "squash",
            cleanupWorktree: true,
          });

          expect(result.merged).toBe(false);
          expect(result.errorCode).toBe("GIT_ERROR");
          expect(result.worktreeCleaned).toBe(false);
          expect(result.branchDeleted).toBe(false);
          expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(parentHeadBefore);
          expect(
            git(repoDir, ["rev-parse", "--verify", "refs/heads/worker/branch-a"]),
          ).toBeTruthy();
          expect(
            yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(wtDir, "branch-b-work.txt"), "utf8"),
            ),
          ).toBe("branch b work\n");
        }

        // Case 2: Detached HEAD auto-commit merges exact post-snapshot SHA into parent without losing or dangling commits.
        for (const strategy of ["merge", "squash"] as const) {
          const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree(`worker/detached-${strategy}`),
          );
          git(wtDir, ["checkout", "--detach", "HEAD"]);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(wtDir, `detached-${strategy}.txt`),
              `detached-${strategy}\n`,
            ),
          );

          // Stale branch name on detached HEAD must be refused.
          const staleRefusal = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy,
          });
          expect(staleRefusal.merged).toBe(false);
          expect(staleRefusal.errorCode).toBe("GIT_ERROR");

          // Detached HEAD with childBranch=null auto-commits and merges the exact new SHA.
          const mergedRes = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: null,
            strategy,
            cleanupWorktree: true,
          });

          expect(mergedRes.merged).toBe(true);
          expect(mergedRes.errorCode).toBeNull();
          expect(mergedRes.childBranch).toBe("HEAD");
          expect(mergedRes.worktreeCleaned).toBe(true);
          expect(mergedRes.branchDeleted).toBe(false);
          expect(mergedRes.branchDeleteError).toBeNull();
          expect(mergedRes.changedFiles).toEqual([`detached-${strategy}.txt`]);
          expect(
            yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(repoDir, `detached-${strategy}.txt`), "utf8"),
            ),
          ).toBe(`detached-${strategy}\n`);
          // Original unused branch ref must stay untouched.
          expect(
            git(repoDir, ["rev-parse", "--verify", `refs/heads/${branchName}^{commit}`]),
          ).toBeTruthy();
          if (strategy === "merge") {
            expect(mergedRes.childHeadSha).toBeTruthy();
            expect(git(repoDir, ["rev-parse", "HEAD^2"])).toBe(mergedRes.childHeadSha);
          }
        }

        // Case 3: Unrelated Git repository (git-common-dir mismatch) is refused even for diff_only.
        {
          const { root, repoDir } = yield* Effect.promise(() =>
            createRepoWithWorktree("worker/common-dir-check"),
          );
          const unrelatedRepo = NodePath.join(root, "unrelated-repo");
          yield* Effect.promise(() => NodeFSP.mkdir(unrelatedRepo, { recursive: true }));
          git(unrelatedRepo, ["init", "-b", "main"]);
          git(unrelatedRepo, ["config", "user.name", "Test"]);
          git(unrelatedRepo, ["config", "user.email", "test@example.com"]);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(unrelatedRepo, "other.txt"), "other\n"),
          );
          git(unrelatedRepo, ["add", "-A"]);
          git(unrelatedRepo, ["commit", "-m", "unrelated"]);

          const result = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: unrelatedRepo,
            strategy: "diff_only",
          });
          expect(result.merged).toBe(false);
          expect(result.errorCode).toBe("GIT_ERROR");
          expect(result.message).toContain("does not share a Git repository");
        }
      }),
  );

  it.effect(
    "detects branch switch after preview via snapshotId, enforces pinnedChildHeadSha, and reports branch deletion failures",
    () =>
      Effect.gen(function* () {
        // Case 1: Branch switch after diff_only preview triggers SNAPSHOT_STALE and re-confirmation succeeds cleanly.
        {
          const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree("worker/preview-a"),
          );
          const parentHeadBefore = git(repoDir, ["rev-parse", "HEAD"]);
          yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(wtDir, "a.txt"), "a\n"));

          const preview = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy: "diff_only",
          });
          expect(preview.errorCode).toBeNull();
          expect(preview.targetBranch).toBe("main");
          expect(preview.childBranch).toBe("worker/preview-a");
          expect(preview.targetHeadSha).toBe(parentHeadBefore);
          expect(preview.childHeadSha).toBe(git(wtDir, ["rev-parse", "HEAD"]));
          expect(preview.snapshotId).toMatch(/^snap_[0-9a-f]{24}$/u);

          // Switch child worktree to a new branch at the same SHA and add another file.
          git(wtDir, ["checkout", "-b", "worker/preview-b"]);
          yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(wtDir, "b.txt"), "b\n"));

          const staleAttempt = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            strategy: "squash",
            cleanupWorktree: true,
            snapshotId: preview.snapshotId!,
          });
          expect(staleAttempt.merged).toBe(false);
          expect(staleAttempt.errorCode).toBe("SNAPSHOT_STALE");
          expect(staleAttempt.abortedCleanly).toBe(true);
          expect(staleAttempt.worktreeCleaned).toBe(false);
          expect(staleAttempt.childBranch).toBe("worker/preview-b");
          expect(staleAttempt.snapshotId).toBeTruthy();
          expect(staleAttempt.snapshotId).not.toBe(preview.snapshotId);
          expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(parentHeadBefore);

          // Re-confirming with the updated snapshotId merges cleanly and deletes only worker/preview-b.
          const confirmed = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            strategy: "squash",
            cleanupWorktree: true,
            snapshotId: staleAttempt.snapshotId!,
          });
          expect(confirmed.merged).toBe(true);
          expect(confirmed.errorCode).toBeNull();
          expect(confirmed.worktreeCleaned).toBe(true);
          expect(confirmed.branchDeleted).toBe(true);
          expect(confirmed.branchDeleteError).toBeNull();
          expect(
            yield* Effect.promise(() => NodeFSP.readFile(NodePath.join(repoDir, "a.txt"), "utf8")),
          ).toBe("a\n");
          expect(
            yield* Effect.promise(() => NodeFSP.readFile(NodePath.join(repoDir, "b.txt"), "utf8")),
          ).toBe("b\n");
          expect(
            gitRaw(repoDir, ["rev-parse", "--verify", "refs/heads/worker/preview-b"]).status,
          ).not.toBe(0);
          expect(
            gitRaw(repoDir, ["rev-parse", "--verify", "refs/heads/worker/preview-a"]).status,
          ).toBe(0);
        }

        // Case 2: pinnedChildHeadSha mismatch refuses before mutating parent or child.
        {
          const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree("worker/pinned-head"),
          );
          const staleSha = git(wtDir, ["rev-parse", "HEAD"]);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "race.txt"), "race commit\n"),
          );
          git(wtDir, ["add", "-A"]);
          git(wtDir, ["commit", "-m", "late child commit"]);
          const parentHeadBefore = git(repoDir, ["rev-parse", "HEAD"]);

          const result = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy: "squash",
            pinnedChildHeadSha: staleSha,
          });
          expect(result.merged).toBe(false);
          expect(result.errorCode).toBe("GIT_ERROR");
          expect(result.message).toContain("moved concurrently");
          expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(parentHeadBefore);
        }

        // Case 3: git branch -D failure after worktree removal is explicitly reported via branchDeleted + branchDeleteError.
        {
          const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree("worker/branch-del-fail"),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "feature.txt"), "feature\n"),
          );
          git(wtDir, ["add", "-A"]);
          git(wtDir, ["commit", "-m", "child feature"]);

          const refLockPath = NodePath.join(repoDir, ".git", "refs", "heads", `${branchName}.lock`);
          yield* Effect.promise(() => NodeFSP.writeFile(refLockPath, "locked\n"));
          try {
            const result = yield* collectAndMergeWorktree({
              parentCwd: repoDir,
              childWorktreePath: wtDir,
              childBranch: branchName,
              strategy: "squash",
              cleanupWorktree: true,
            });
            expect(result.merged).toBe(true);
            expect(result.errorCode).toBeNull();
            expect(result.worktreeCleaned).toBe(true);
            expect(result.branchDeleted).toBe(false);
            expect(result.branchDeleteError).toContain(`Failed to delete branch "${branchName}"`);
            expect(result.message).toContain(`Failed to delete branch "${branchName}"`);
          } finally {
            yield* Effect.promise(() =>
              NodeFSP.rm(refLockPath, { force: true }).catch(() => undefined),
            );
          }
        }

        // Case 4: Branch ref moved away from merged SHA before deletion is preserved and reported via branchDeleteError.
        {
          const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree("worker/branch-moved-before-del"),
          );
          const baseSha = git(repoDir, ["rev-parse", "HEAD"]);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "feature.txt"), "feature\n"),
          );
          git(wtDir, ["add", "-A"]);
          git(wtDir, ["commit", "-m", "child feature"]);

          // Move child branch ref back to baseSha during parent squash pre-commit so tip != merged SHA.
          const hookPath = NodePath.join(repoDir, ".git", "hooks", "pre-commit");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              hookPath,
              [
                "#!/bin/sh",
                "set -e",
                "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_PREFIX",
                `git -C ${shellQuote(repoDir)} update-ref ${shellQuote(`refs/heads/${branchName}`)} ${shellQuote(baseSha)}`,
                "exit 0",
                "",
              ].join("\n"),
              { mode: 0o755 },
            ),
          );

          const result = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy: "squash",
            cleanupWorktree: true,
          });
          expect(result.merged).toBe(true);
          expect(result.worktreeCleaned).toBe(false);
          expect(result.branchDeleted).toBe(false);
          expect(result.message).toContain("Worktree was preserved");
          expect(git(repoDir, ["rev-parse", `refs/heads/${branchName}`])).toBe(baseSha);
        }
      }),
  );

  it.effect(
    "stops opening untracked files once maxDiffBytes is exhausted and caps changedFiles for 1,000 untracked files",
    () =>
      Effect.gen(function* () {
        const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
          createRepoWithWorktree("worker/many-untracked"),
        );
        const fileCount = 1_000;
        const payload = `${"line of untracked content\n".repeat(10)}`;
        yield* Effect.promise(async () => {
          const batchSize = 100;
          for (let start = 0; start < fileCount; start += batchSize) {
            await Promise.all(
              Array.from({ length: Math.min(batchSize, fileCount - start) }, (_, offset) =>
                NodeFSP.writeFile(
                  NodePath.join(wtDir, `file-${String(start + offset).padStart(4, "0")}.txt`),
                  payload,
                  "utf8",
                ),
              ),
            );
          }
        });

        const actualFsp = yield* Effect.promise(() =>
          vi.importActual<typeof import("node:fs/promises")>("node:fs/promises"),
        );
        let openedFiles = 0;
        let totalBytesRead = 0;
        const openSpy = vi.spyOn(NodeFSP, "open").mockImplementation(async (...args) => {
          openedFiles += 1;
          const handle = await actualFsp.open(...args);
          const originalRead = handle.read.bind(handle);
          handle.read = (async (...readArgs: Parameters<typeof handle.read>) => {
            const readResult = await originalRead(...readArgs);
            totalBytesRead += readResult.bytesRead;
            return readResult;
          }) as typeof handle.read;
          return handle;
        });

        try {
          const budget = 1_024;
          const result = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy: "diff_only",
            maxDiffBytes: budget,
          });

          expect(result.errorCode).toBeNull();
          expect(result.diffTruncated).toBe(true);
          expect(result.changedFiles.length).toBe(worktreeCollectMergeTesting.MAX_CHANGED_FILES);
          expect(openedFiles).toBeGreaterThan(0);
          expect(openedFiles).toBeLessThanOrEqual(20);
          expect(totalBytesRead).toBeGreaterThan(0);
          expect(totalBytesRead).toBeLessThanOrEqual(budget * 2);
          expect(result.diff).toContain("line counts are partial");
          expect(result.diff).toContain(
            `changedFiles capped at ${worktreeCollectMergeTesting.MAX_CHANGED_FILES}`,
          );
          expect(result.message).toContain("line counts partial");
          expect(result.diff).not.toContain("\uFFFD");
        } finally {
          openSpy.mockRestore();
        }
      }),
  );

  it.effect("stream-truncates large tracked diffs early instead of buffering megabytes", () =>
    Effect.gen(function* () {
      const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
        createRepoWithWorktree("worker/large-tracked-diff"),
      );
      const largeContent = `${"0123456789abcdef中文测试🚀\n".repeat(80_000)}`; // ~2.5 MiB
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(wtDir, "big-tracked.txt"), largeContent, "utf8"),
      );
      git(wtDir, ["add", "big-tracked.txt"]);
      git(wtDir, ["commit", "-m", "add large tracked file"]);

      const budget = 2_048;
      const direct = yield* worktreeCollectMergeTesting.runGit(
        repoDir,
        ["--no-optional-locks", "-c", "core.quotepath=false", "diff", `main..${branchName}`],
        { maxStdoutBytes: budget },
      );
      expect(direct.exitCode).toBe(0);
      expect(direct.stdoutTruncated).toBe(true);
      expect(Buffer.byteLength(direct.stdout, "utf8")).toBeLessThanOrEqual(budget);
      expect(direct.stdout).not.toContain("\uFFFD");
      // Stops reading after the first pipe chunk(s), well below the full ~2.5 MiB diff.
      expect(direct.stdoutBytesRead ?? 0).toBeLessThan(512 * 1024);

      const preview = yield* collectAndMergeWorktree({
        parentCwd: repoDir,
        childWorktreePath: wtDir,
        childBranch: branchName,
        strategy: "diff_only",
        maxDiffBytes: budget,
      });
      expect(preview.errorCode).toBeNull();
      expect(preview.diffTruncated).toBe(true);
      expect(preview.changedFiles).toEqual(["big-tracked.txt"]);
      expect(preview.insertions).toBe(80_000);
      expect(preview.diff).toContain(`diff truncated at ${budget} bytes`);
      expect(preview.diff).not.toContain("\uFFFD");
      expect(Buffer.byteLength(preview.diff, "utf8")).toBeLessThan(budget + 512);
    }),
  );

  it.effect("releases repository merge locks back to 0 once merges complete", () =>
    Effect.gen(function* () {
      const repoA = yield* Effect.promise(() => createRepoWithWorktree("worker/lock-a"));
      const repoB = yield* Effect.promise(() => createRepoWithWorktree("worker/lock-b"));
      yield* Effect.promise(() =>
        Promise.all([
          NodeFSP.writeFile(NodePath.join(repoA.wtDir, "a.txt"), "alpha\n"),
          NodeFSP.writeFile(NodePath.join(repoB.wtDir, "b.txt"), "beta\n"),
        ]),
      );

      const [resA, resB] = yield* Effect.all(
        [
          collectAndMergeWorktree({
            parentCwd: repoA.repoDir,
            childWorktreePath: repoA.wtDir,
            childBranch: repoA.branchName,
            strategy: "squash",
          }),
          collectAndMergeWorktree({
            parentCwd: repoB.repoDir,
            childWorktreePath: repoB.wtDir,
            childBranch: repoB.branchName,
            strategy: "merge",
          }),
        ],
        { concurrency: "unbounded" },
      );

      expect(resA.merged).toBe(true);
      expect(resB.merged).toBe(true);
      expect(yield* worktreeCollectMergeTesting.activeMergeLockKeys).toEqual([]);
    }),
  );

  it.effect(
    "aborts cleanly when parent switches to another clean branch at the same SHA during snapshot fingerprinting",
    () =>
      Effect.gen(function* () {
        const actualFsp = yield* Effect.promise(() =>
          vi.importActual<typeof import("node:fs/promises")>("node:fs/promises"),
        );

        for (const strategy of ["squash", "merge"] as const) {
          const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree(`worker/parent-switch-fp-${strategy}`),
          );
          const shaBefore = git(repoDir, ["rev-parse", "HEAD"]);
          git(repoDir, ["branch", "branch-b", "main"]);
          expect(git(repoDir, ["rev-parse", "refs/heads/branch-b"])).toBe(shaBefore);

          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "untracked-trigger.txt"), "child work\n"),
          );

          const preview = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy: "diff_only",
          });
          expect(preview.errorCode).toBeNull();
          expect(preview.targetBranch).toBe("main");
          expect(preview.targetHeadSha).toBe(shaBefore);
          expect(preview.snapshotId).toMatch(/^snap_[0-9a-f]{24}$/u);

          let switchedDuringFingerprint = false;
          const openSpy = vi.spyOn(NodeFSP, "open").mockImplementation(async (...args) => {
            if (!switchedDuringFingerprint && String(args[0]).endsWith("untracked-trigger.txt")) {
              switchedDuringFingerprint = true;
              git(repoDir, ["checkout", "-q", "branch-b"]);
            }
            return actualFsp.open(...args);
          });

          const abortedResult = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy,
            cleanupWorktree: true,
            snapshotId: preview.snapshotId!,
          }).pipe(Effect.ensuring(Effect.sync(() => openSpy.mockRestore())));

          expect(switchedDuringFingerprint).toBe(true);
          expect(abortedResult.merged).toBe(false);
          expect(abortedResult.errorCode).toBe("SNAPSHOT_STALE");
          expect(abortedResult.abortedCleanly).toBe(true);
          expect(abortedResult.worktreeCleaned).toBe(false);
          expect(abortedResult.branchDeleted).toBe(false);
          expect(abortedResult.targetBranch).toBe("branch-b");
          expect(abortedResult.targetHeadSha).toBe(shaBefore);
          expect(abortedResult.snapshotId).toBeTruthy();
          expect(abortedResult.snapshotId).not.toBe(preview.snapshotId);
          expect(git(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("branch-b");
          expect(git(repoDir, ["rev-parse", "refs/heads/main"])).toBe(shaBefore);
          expect(git(repoDir, ["rev-parse", "refs/heads/branch-b"])).toBe(shaBefore);
          expect(git(repoDir, ["status", "--porcelain"])).toBe("");
          expect(
            yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(wtDir, "untracked-trigger.txt"), "utf8"),
            ),
          ).toBe("child work\n");

          // Confirming again with the refreshed snapshotId merges cleanly into branch-b while leaving main untouched.
          const confirmed = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy,
            cleanupWorktree: true,
            snapshotId: abortedResult.snapshotId!,
          });
          expect(confirmed.merged).toBe(true);
          expect(confirmed.errorCode).toBeNull();
          expect(confirmed.targetBranch).toBe("branch-b");
          expect(git(repoDir, ["rev-parse", "refs/heads/main"])).toBe(shaBefore);
          expect(git(repoDir, ["rev-parse", "refs/heads/branch-b"])).not.toBe(shaBefore);
        }
      }),
  );

  it.effect(
    "aborts merge and cleanup when child post-commit hook switches branches or rewrites HEAD",
    () =>
      Effect.gen(function* () {
        // Case 1: Child post-commit hook checks out another clean branch.
        for (const strategy of ["squash", "merge"] as const) {
          const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree(`worker/post-commit-switch-${strategy}`),
          );
          const innocentBranch = `innocent/other-${strategy}`;
          git(repoDir, ["checkout", "-q", "-b", innocentBranch]);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(repoDir, "innocent.txt"), "do not merge or delete\n"),
          );
          git(repoDir, ["add", "-A"]);
          git(repoDir, ["commit", "-m", "innocent branch commit"]);
          const innocentSha = git(repoDir, ["rev-parse", "HEAD"]);
          git(repoDir, ["checkout", "-q", "main"]);
          const parentHeadBefore = git(repoDir, ["rev-parse", "HEAD"]);

          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "child-work.txt"), "from child\n"),
          );

          const postCommitHook = NodePath.join(repoDir, ".git", "hooks", "post-commit");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              postCommitHook,
              [
                "#!/bin/sh",
                "set -e",
                "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_PREFIX",
                `git -C ${shellQuote(wtDir)} checkout -q ${shellQuote(innocentBranch)}`,
                "exit 0",
                "",
              ].join("\n"),
              { mode: 0o755 },
            ),
          );

          const result = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy,
            cleanupWorktree: true,
          });

          expect(result.merged).toBe(false);
          expect(result.errorCode).toBe("GIT_ERROR");
          expect(result.abortedCleanly).toBe(true);
          expect(result.worktreeCleaned).toBe(false);
          expect(result.branchDeleted).toBe(false);
          expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(parentHeadBefore);
          expect(git(repoDir, ["status", "--porcelain"])).toBe("");
          expect(git(repoDir, ["rev-parse", "--verify", `refs/heads/${innocentBranch}`])).toBe(
            innocentSha,
          );
          expect(
            gitRaw(repoDir, ["rev-parse", "--verify", `refs/heads/${branchName}`]).status,
          ).toBe(0);
          expect(
            yield* Effect.promise(() =>
              NodeFSP.stat(wtDir)
                .then((stat) => stat.isDirectory())
                .catch(() => false),
            ),
          ).toBe(true);
          expect(
            yield* Effect.promise(() =>
              NodeFSP.stat(NodePath.join(repoDir, "innocent.txt"))
                .then(() => true)
                .catch(() => false),
            ),
          ).toBe(false);
        }

        // Case 2: Child post-commit hook stays on the same branch but resets HEAD to a sibling commit.
        {
          const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree("worker/post-commit-sibling"),
          );
          const childBaseSha = git(wtDir, ["rev-parse", "HEAD"]);
          git(repoDir, ["checkout", "-q", "-b", "sibling-source", childBaseSha]);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(repoDir, "sibling.txt"), "wrong sibling commit\n"),
          );
          git(repoDir, ["add", "-A"]);
          git(repoDir, ["commit", "-m", "sibling commit"]);
          const siblingSha = git(repoDir, ["rev-parse", "HEAD"]);
          git(repoDir, ["checkout", "-q", "main"]);
          const parentHeadBefore = git(repoDir, ["rev-parse", "HEAD"]);

          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "child-real.txt"), "real child work\n"),
          );

          const postCommitHook = NodePath.join(repoDir, ".git", "hooks", "post-commit");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              postCommitHook,
              [
                "#!/bin/sh",
                "set -e",
                "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_PREFIX",
                `git -C ${shellQuote(wtDir)} reset -q --hard ${shellQuote(siblingSha)}`,
                "exit 0",
                "",
              ].join("\n"),
              { mode: 0o755 },
            ),
          );

          const result = yield* collectAndMergeWorktree({
            parentCwd: repoDir,
            childWorktreePath: wtDir,
            childBranch: branchName,
            strategy: "squash",
            cleanupWorktree: true,
          });

          expect(result.merged).toBe(false);
          expect(result.errorCode).toBe("GIT_ERROR");
          expect(result.abortedCleanly).toBe(true);
          expect(result.worktreeCleaned).toBe(false);
          expect(result.branchDeleted).toBe(false);
          expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(parentHeadBefore);
          expect(git(repoDir, ["status", "--porcelain"])).toBe("");
          expect(
            yield* Effect.promise(() =>
              NodeFSP.stat(NodePath.join(repoDir, "sibling.txt"))
                .then(() => true)
                .catch(() => false),
            ),
          ).toBe(false);
        }
      }),
  );

  it.effect(
    "keeps HEAD, index, and working tree consistent when cancelled right after git update-ref succeeds",
    () =>
      Effect.gen(function* () {
        const actualChildProcess = yield* Effect.promise(() =>
          vi.importActual<typeof import("node:child_process")>("node:child_process"),
        );

        const interceptUpdateRefClose = () => {
          let resolveUpdateRefExited!: () => void;
          const updateRefExited = new Promise<void>((resolve) => {
            resolveUpdateRefExited = resolve;
          });
          let resolveReleaseClose!: () => void;
          const releaseClose = new Promise<void>((resolve) => {
            resolveReleaseClose = resolve;
          });

          let intercepted = false;
          const spawnSpy = vi
            .spyOn(NodeChildProcess, "spawn")
            .mockImplementation((command, args, options) => {
              const child = actualChildProcess.spawn(command, args, options);
              if (
                !intercepted &&
                command === "git" &&
                Array.isArray(args) &&
                args[0] === "update-ref" &&
                !args.some((arg) => arg.includes("(rollback)"))
              ) {
                intercepted = true;
                const origEmit: (
                  this: NodeChildProcess.ChildProcess,
                  event: string | symbol,
                  ...emitArgs: ReadonlyArray<unknown>
                ) => boolean = child.emit;
                child.emit = ((event: string | symbol, ...emitArgs: ReadonlyArray<unknown>) => {
                  if (event === "close") {
                    resolveUpdateRefExited();
                    void releaseClose.then(() => {
                      origEmit.call(child, "close", ...emitArgs);
                    });
                    return true;
                  }
                  return origEmit.call(child, event, ...emitArgs);
                }) as typeof child.emit;
              }
              return child;
            });

          return {
            updateRefExited,
            releaseClose: resolveReleaseClose,
            cleanup: Effect.sync(() => {
              resolveReleaseClose();
              spawnSpy.mockRestore();
            }),
          };
        };

        // Case 1: Cancelled after update-ref succeeds while read-tree sync succeeds inside the uninterruptible region.
        {
          const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree("worker/interrupt-sync-ok"),
          );
          const parentHeadBefore = git(repoDir, ["rev-parse", "HEAD"]);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "child-feature.txt"), "from child\n"),
          );
          git(wtDir, ["add", "-A"]);
          git(wtDir, ["commit", "-m", "child feature"]);

          const gate = interceptUpdateRefClose();
          yield* Effect.gen(function* () {
            const mergeFiber = yield* Effect.forkChild(
              collectAndMergeWorktree({
                parentCwd: repoDir,
                childWorktreePath: wtDir,
                childBranch: branchName,
                strategy: "squash",
                cleanupWorktree: true,
              }),
            );
            yield* Effect.promise(() => gate.updateRefExited);

            const headAfterUpdateRef = git(repoDir, ["rev-parse", "HEAD"]);
            expect(headAfterUpdateRef).not.toBe(parentHeadBefore);

            const interruptFiber = yield* Fiber.interrupt(mergeFiber).pipe(
              Effect.forkChild({ startImmediately: true }),
            );
            yield* Effect.yieldNow;
            gate.releaseClose();

            yield* Fiber.await(interruptFiber);
            const mergeExit = yield* Fiber.await(mergeFiber);

            expect(Exit.isFailure(mergeExit) && Cause.hasInterruptsOnly(mergeExit.cause)).toBe(
              true,
            );
            expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(headAfterUpdateRef);
            expect(git(repoDir, ["diff", "--cached"])).toBe("");
            expect(git(repoDir, ["status", "--porcelain"])).toBe("");
            expect(
              yield* Effect.promise(() =>
                NodeFSP.readFile(NodePath.join(repoDir, "child-feature.txt"), "utf8"),
              ),
            ).toBe("from child\n");
            expect(yield* worktreeCollectMergeTesting.activeMergeLockKeys).toEqual([]);
          }).pipe(Effect.ensuring(gate.cleanup));
        }

        // Case 2: Cancelled after update-ref succeeds while read-tree fails, ensuring rollbackRef still completes.
        {
          const { repoDir, wtDir, branchName } = yield* Effect.promise(() =>
            createRepoWithWorktree("worker/interrupt-sync-rollback"),
          );
          const parentHeadBefore = git(repoDir, ["rev-parse", "HEAD"]);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(wtDir, "child-feature.txt"), "from child\n"),
          );
          git(wtDir, ["add", "-A"]);
          git(wtDir, ["commit", "-m", "child feature"]);

          const gate = interceptUpdateRefClose();
          yield* Effect.gen(function* () {
            const mergeFiber = yield* Effect.forkChild(
              collectAndMergeWorktree({
                parentCwd: repoDir,
                childWorktreePath: wtDir,
                childBranch: branchName,
                strategy: "squash",
                cleanupWorktree: true,
              }),
            );
            yield* Effect.promise(() => gate.updateRefExited);

            expect(git(repoDir, ["rev-parse", "HEAD"])).not.toBe(parentHeadBefore);
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(repoDir, "child-feature.txt"),
                "concurrent-parent-file\n",
              ),
            );

            const interruptFiber = yield* Fiber.interrupt(mergeFiber).pipe(
              Effect.forkChild({ startImmediately: true }),
            );
            yield* Effect.yieldNow;
            gate.releaseClose();

            yield* Fiber.await(interruptFiber);
            const mergeExit = yield* Fiber.await(mergeFiber);

            expect(Exit.isFailure(mergeExit) && Cause.hasInterruptsOnly(mergeExit.cause)).toBe(
              true,
            );
            expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(parentHeadBefore);
            expect(git(repoDir, ["diff", "--cached"])).toBe("");
            expect(git(repoDir, ["status", "--porcelain"])).toBe("?? child-feature.txt");
            expect(
              yield* Effect.promise(() =>
                NodeFSP.readFile(NodePath.join(repoDir, "child-feature.txt"), "utf8"),
              ),
            ).toBe("concurrent-parent-file\n");
            expect(yield* worktreeCollectMergeTesting.activeMergeLockKeys).toEqual([]);
          }).pipe(Effect.ensuring(gate.cleanup));
        }
      }),
  );
});
