// @effect-diagnostics nodeBuiltinImport:off -- Runs git directly with argv arrays and no shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  GitCollectAndMergeStrategy,
  GitCollectAndMergeWorktreeResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

const DEFAULT_MAX_DIFF_BYTES = 65_536;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

const repoMergeLocks = new Map<string, Semaphore.Semaphore>();

function getRepoMergeLock(repoKey: string): Semaphore.Semaphore {
  let lock = repoMergeLocks.get(repoKey);
  if (!lock) {
    lock = Semaphore.makeUnsafe(1);
    repoMergeLocks.set(repoKey, lock);
  }
  return lock;
}

interface GitExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runGit(cwd: string, args: ReadonlyArray<string>): Effect.Effect<GitExecResult> {
  return Effect.callback<GitExecResult>((resume) => {
    const child = NodeChildProcess.execFile(
      "git",
      args,
      {
        cwd,
        maxBuffer: MAX_BUFFER_BYTES,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          LC_ALL: "C",
        },
      },
      (error, stdout, stderr) => {
        if (!error) {
          resume(Effect.succeed({ exitCode: 0, stdout: String(stdout), stderr: String(stderr) }));
          return;
        }
        const exitCode =
          typeof (error as { code?: unknown }).code === "number"
            ? ((error as { code: number }).code ?? 1)
            : 1;
        resume(
          Effect.succeed({
            exitCode,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? error.message),
          }),
        );
      },
    );
    return Effect.sync(() => {
      child.kill("SIGTERM");
    });
  });
}

async function canonicalizePath(targetPath: string): Promise<string> {
  try {
    return await NodeFSP.realpath(targetPath);
  } catch {
    return NodePath.resolve(targetPath);
  }
}

function truncateUtf8(text: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    text: `${buf.subarray(0, end).toString("utf8")}\n... [diff truncated at ${maxBytes} bytes]`,
    truncated: true,
  };
}

function parseNumstat(output: string): {
  readonly files: ReadonlyArray<string>;
  readonly insertions: number;
  readonly deletions: number;
} {
  const files: Array<string> = [];
  let insertions = 0;
  let deletions = 0;
  for (const line of output.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [insRaw, delRaw, ...fileParts] = parts;
    const file = fileParts.join("\t").trim();
    if (file) files.push(file);
    const ins = Number(insRaw);
    const del = Number(delRaw);
    if (Number.isFinite(ins)) insertions += ins;
    if (Number.isFinite(del)) deletions += del;
  }
  return { files, insertions, deletions };
}

function parsePorcelainPaths(output: string): ReadonlyArray<string> {
  const files: Array<string> = [];
  for (const line of output.split(/\r?\n/u)) {
    if (line.length < 4) continue;
    const pathPart = line.slice(3).trim();
    const renamed = pathPart.includes(" -> ") ? (pathPart.split(" -> ").at(-1) ?? pathPart) : pathPart;
    if (renamed) files.push(renamed);
  }
  return files;
}

const gitCommitArgsWithFallbackIdentity = Effect.fn(
  "WorktreeCollectMergeService.gitCommitArgsWithFallbackIdentity",
)(function* (cwd: string, message: string) {
  const [nameRes, emailRes] = yield* Effect.all([
    runGit(cwd, ["config", "--get", "user.name"]),
    runGit(cwd, ["config", "--get", "user.email"]),
  ]);
  const prefix: Array<string> = [];
  if (nameRes.exitCode !== 0 || nameRes.stdout.trim().length === 0) {
    prefix.push("-c", "user.name=N1 Code");
  }
  if (emailRes.exitCode !== 0 || emailRes.stdout.trim().length === 0) {
    prefix.push("-c", "user.email=n1code@local");
  }
  return [...prefix, "commit", "--no-verify", "-m", message] as ReadonlyArray<string>;
});

export interface CollectAndMergeWorktreeParams {
  readonly parentCwd: string;
  readonly childWorktreePath: string;
  readonly childBranch?: string | null | undefined;
  readonly strategy: GitCollectAndMergeStrategy;
  readonly commitMessage?: string | undefined;
  readonly cleanupWorktree?: boolean | undefined;
  readonly maxDiffBytes?: number | undefined;
}

export const collectAndMergeWorktree = Effect.fn(
  "WorktreeCollectMergeService.collectAndMergeWorktree",
)(function* (
  params: CollectAndMergeWorktreeParams,
): Effect.fn.Return<GitCollectAndMergeWorktreeResult> {
    const maxDiffBytes = Math.max(
      1_024,
      Math.min(512_000, params.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES),
    );
    const [canonicalParent, canonicalChild] = yield* Effect.promise(() =>
      Promise.all([
        canonicalizePath(params.parentCwd),
        canonicalizePath(params.childWorktreePath),
      ]),
    );

    if (canonicalParent === canonicalChild) {
      return {
        merged: false,
        strategy: params.strategy,
        targetBranch: "",
        childBranch: params.childBranch ?? "",
        commitSha: null,
        changedFiles: [],
        insertions: 0,
        deletions: 0,
        diff: "",
        diffTruncated: false,
        conflictFiles: [],
        abortedCleanly: true,
        worktreeCleaned: false,
        errorCode: "SHARED_CHECKOUT" as const,
        message:
          "Child thread shares the parent checkout and has no separate worktree branch to merge.",
      };
    }

    const childExists = yield* Effect.promise(() =>
      NodeFSP.stat(canonicalChild)
        .then((stat) => stat.isDirectory())
        .catch(() => false),
    );
    if (!childExists) {
      return {
        merged: false,
        strategy: params.strategy,
        targetBranch: "",
        childBranch: params.childBranch ?? "",
        commitSha: null,
        changedFiles: [],
        insertions: 0,
        deletions: 0,
        diff: "",
        diffTruncated: false,
        conflictFiles: [],
        abortedCleanly: true,
        worktreeCleaned: false,
        errorCode: "WORKTREE_MISSING" as const,
        message: `Child worktree path does not exist: ${canonicalChild}`,
      };
    }

    const commonDirRes = yield* runGit(canonicalParent, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    const repoLockKey =
      commonDirRes.exitCode === 0 && commonDirRes.stdout.trim().length > 0
        ? yield* Effect.promise(() => canonicalizePath(commonDirRes.stdout.trim()))
        : canonicalParent;

    const lock = getRepoMergeLock(repoLockKey);

    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const targetBranchRes = yield* runGit(canonicalParent, [
          "rev-parse",
          "--abbrev-ref",
          "HEAD",
        ]);
        const targetBranch =
          targetBranchRes.exitCode === 0 ? targetBranchRes.stdout.trim() : "HEAD";

        const detectedChildBranchRes = yield* runGit(canonicalChild, [
          "rev-parse",
          "--abbrev-ref",
          "HEAD",
        ]);
        const childBranch =
          params.childBranch?.trim() ||
          (detectedChildBranchRes.exitCode === 0 ? detectedChildBranchRes.stdout.trim() : "");
        const childHeadRes = yield* runGit(canonicalChild, ["rev-parse", "HEAD"]);
        const childRef =
          childBranch && childBranch !== "HEAD" ? childBranch : childHeadRes.stdout.trim();

        const readDiffSummary = Effect.fn("WorktreeCollectMergeService.readDiffSummary")(function* (
          baseRef: string,
          headRef: string,
          includeWorkingTree: boolean,
        ) {
            const mergeBaseRes = yield* runGit(canonicalParent, ["merge-base", baseRef, headRef]);
            const rangeStart =
              mergeBaseRes.exitCode === 0 && mergeBaseRes.stdout.trim().length > 0
                ? mergeBaseRes.stdout.trim()
                : baseRef;

            const [numstatRes, patchRes] = yield* Effect.all([
              runGit(canonicalParent, ["diff", "--numstat", `${rangeStart}..${headRef}`]),
              runGit(canonicalParent, ["diff", `${rangeStart}..${headRef}`]),
            ]);

            const committedStats = parseNumstat(numstatRes.stdout);
            const allFiles = new Set(committedStats.files);
            let insertions = committedStats.insertions;
            let deletions = committedStats.deletions;
            let combinedDiff = patchRes.stdout;

            if (includeWorkingTree) {
              const childStatus = yield* runGit(canonicalChild, ["status", "--porcelain"]);
              if (childStatus.stdout.trim().length > 0) {
                for (const file of parsePorcelainPaths(childStatus.stdout)) {
                  allFiles.add(file);
                }
                const wtNumstat = yield* runGit(canonicalChild, ["diff", "--numstat", "HEAD"]);
                const wtParsed = parseNumstat(wtNumstat.stdout);
                insertions += wtParsed.insertions;
                deletions += wtParsed.deletions;
                const wtPatch = yield* runGit(canonicalChild, ["diff", "HEAD"]);
                if (wtPatch.stdout.trim().length > 0) {
                  combinedDiff = combinedDiff
                    ? `${combinedDiff}\n# Uncommitted child worktree changes\n${wtPatch.stdout}`
                    : wtPatch.stdout;
                }
              }
            }

            const bounded = truncateUtf8(combinedDiff, maxDiffBytes);
            return {
              changedFiles: Array.from(allFiles),
              insertions,
              deletions,
              diff: bounded.text,
              diffTruncated: bounded.truncated,
            };
        });

        if (params.strategy === "diff_only") {
          const summary = yield* readDiffSummary("HEAD", childRef, true);
          return {
            merged: false,
            strategy: "diff_only" as const,
            targetBranch,
            childBranch,
            commitSha: null,
            ...summary,
            conflictFiles: [],
            abortedCleanly: true,
            worktreeCleaned: false,
            errorCode: null,
            message:
              summary.changedFiles.length === 0
                ? `No changes between ${targetBranch} and ${childBranch || childRef}.`
                : `Collected diff for ${summary.changedFiles.length} file(s) from ${childBranch || childRef}.`,
          };
        }

        // Guard 1: Parent working tree MUST be clean before any mutation.
        const parentStatus = yield* runGit(canonicalParent, ["status", "--porcelain"]);
        if (parentStatus.stdout.trim().length > 0) {
          const summary = yield* readDiffSummary("HEAD", childRef, true);
          return {
            merged: false,
            strategy: params.strategy,
            targetBranch,
            childBranch,
            commitSha: null,
            ...summary,
            conflictFiles: [],
            abortedCleanly: true,
            worktreeCleaned: false,
            errorCode: "DIRTY_WORKING_TREE" as const,
            message: `Refused to merge into "${targetBranch}": parent working tree has uncommitted changes. Commit or stash them first.`,
          };
        }

        // Step 2: Auto-commit any uncommitted edits inside the child worktree onto its branch.
        const childStatus = yield* runGit(canonicalChild, ["status", "--porcelain"]);
        if (childStatus.stdout.trim().length > 0) {
          const addRes = yield* runGit(canonicalChild, ["add", "-A"]);
          if (addRes.exitCode !== 0) {
            return {
              merged: false,
              strategy: params.strategy,
              targetBranch,
              childBranch,
              commitSha: null,
              changedFiles: [],
              insertions: 0,
              deletions: 0,
              diff: "",
              diffTruncated: false,
              conflictFiles: [],
              abortedCleanly: true,
              worktreeCleaned: false,
              errorCode: "GIT_ERROR" as const,
              message: `Failed to stage child worktree changes: ${addRes.stderr.trim()}`,
            };
          }
          const autoCommitMsg =
            params.commitMessage?.trim() ||
            `chore(worktree): snapshot changes from ${childBranch || "worker"}`;
          const commitArgs = yield* gitCommitArgsWithFallbackIdentity(
            canonicalChild,
            autoCommitMsg,
          );
          const commitRes = yield* runGit(canonicalChild, commitArgs);
          if (commitRes.exitCode !== 0 && !/nothing to commit/iu.test(commitRes.stdout + commitRes.stderr)) {
            return {
              merged: false,
              strategy: params.strategy,
              targetBranch,
              childBranch,
              commitSha: null,
              changedFiles: [],
              insertions: 0,
              deletions: 0,
              diff: "",
              diffTruncated: false,
              conflictFiles: [],
              abortedCleanly: true,
              worktreeCleaned: false,
              errorCode: "GIT_ERROR" as const,
              message: `Failed to commit child worktree changes: ${(commitRes.stderr || commitRes.stdout).trim()}`,
            };
          }
        }

        const updatedChildHeadRes = yield* runGit(canonicalChild, ["rev-parse", "HEAD"]);
        const effectiveChildRef =
          childBranch && childBranch !== "HEAD" ? childBranch : updatedChildHeadRes.stdout.trim();
        const summary = yield* readDiffSummary("HEAD", effectiveChildRef, false);

        const cleanupAfterSuccess = (): Effect.Effect<boolean> => {
          if (params.cleanupWorktree !== true) {
            return Effect.succeed(false);
          }
          return Effect.gen(function* () {
            const removeRes = yield* runGit(canonicalParent, [
              "worktree",
              "remove",
              "--force",
              canonicalChild,
            ]);
            if (removeRes.exitCode !== 0) {
              return false;
            }
            if (childBranch && childBranch !== "HEAD" && childBranch !== targetBranch) {
              yield* runGit(canonicalParent, ["branch", "-D", childBranch]);
            }
            return true;
          });
        };

        const aheadRes = yield* runGit(canonicalParent, [
          "rev-list",
          "--count",
          `HEAD..${effectiveChildRef}`,
        ]);
        const aheadCount = Number(aheadRes.stdout.trim());
        if (Number.isFinite(aheadCount) && aheadCount === 0) {
          const headRes = yield* runGit(canonicalParent, ["rev-parse", "HEAD"]);
          const worktreeCleaned = yield* cleanupAfterSuccess();
          return {
            merged: true,
            strategy: params.strategy,
            targetBranch,
            childBranch,
            commitSha: headRes.stdout.trim() || null,
            ...summary,
            conflictFiles: [],
            abortedCleanly: true,
            worktreeCleaned,
            errorCode: null,
            message: `Branch ${childBranch || effectiveChildRef} has no new commits ahead of ${targetBranch}.`,
          };
        }

        const mergeMessage =
          params.commitMessage?.trim() ||
          (params.strategy === "squash"
            ? `squash: integrate ${childBranch || "worker worktree"} into ${targetBranch}`
            : `merge: integrate ${childBranch || "worker worktree"} into ${targetBranch}`);

        const abortAndVerifyClean = Effect.fn("WorktreeCollectMergeService.abortAndVerifyClean")(
          function* (isSquash: boolean) {
            const unmergedRes = yield* runGit(canonicalParent, [
              "diff",
              "--name-only",
              "--diff-filter=U",
            ]);
            const conflictFiles = unmergedRes.stdout
              .split(/\r?\n/u)
              .map((line) => line.trim())
              .filter(Boolean);

            if (isSquash) {
              yield* runGit(canonicalParent, ["reset", "--merge"]);
            } else {
              const abortRes = yield* runGit(canonicalParent, ["merge", "--abort"]);
              if (abortRes.exitCode !== 0) {
                yield* runGit(canonicalParent, ["reset", "--merge"]);
              }
            }

            const postStatus = yield* runGit(canonicalParent, ["status", "--porcelain"]);
            return {
              conflictFiles,
              abortedCleanly: postStatus.stdout.trim().length === 0,
            };
          },
        );

        if (params.strategy === "merge") {
          const [nameRes, emailRes] = yield* Effect.all([
            runGit(canonicalParent, ["config", "--get", "user.name"]),
            runGit(canonicalParent, ["config", "--get", "user.email"]),
          ]);
          const idArgs: Array<string> = [];
          if (nameRes.exitCode !== 0 || nameRes.stdout.trim().length === 0) {
            idArgs.push("-c", "user.name=N1 Code");
          }
          if (emailRes.exitCode !== 0 || emailRes.stdout.trim().length === 0) {
            idArgs.push("-c", "user.email=n1code@local");
          }
          const mergeRes = yield* runGit(canonicalParent, [
            ...idArgs,
            "merge",
            "--no-ff",
            "--no-edit",
            "-m",
            mergeMessage,
            effectiveChildRef,
          ]);
          if (mergeRes.exitCode !== 0) {
            const { conflictFiles, abortedCleanly } = yield* abortAndVerifyClean(false);
            return {
              merged: false,
              strategy: "merge" as const,
              targetBranch,
              childBranch,
              commitSha: null,
              ...summary,
              conflictFiles,
              abortedCleanly,
              worktreeCleaned: false,
              errorCode: "MERGE_CONFLICT" as const,
              message:
                conflictFiles.length > 0
                  ? `Merge conflict in ${conflictFiles.join(", ")}. Parent working tree was automatically restored.`
                  : `Git merge failed and was aborted cleanly: ${(mergeRes.stderr || mergeRes.stdout).trim()}`,
            };
          }
        } else {
          // strategy === "squash"
          const squashRes = yield* runGit(canonicalParent, [
            "merge",
            "--squash",
            effectiveChildRef,
          ]);
          if (squashRes.exitCode !== 0) {
            const { conflictFiles, abortedCleanly } = yield* abortAndVerifyClean(true);
            return {
              merged: false,
              strategy: "squash" as const,
              targetBranch,
              childBranch,
              commitSha: null,
              ...summary,
              conflictFiles,
              abortedCleanly,
              worktreeCleaned: false,
              errorCode: "MERGE_CONFLICT" as const,
              message:
                conflictFiles.length > 0
                  ? `Squash merge conflict in ${conflictFiles.join(", ")}. Parent working tree was automatically restored.`
                  : `Git squash merge failed and was rolled back cleanly: ${(squashRes.stderr || squashRes.stdout).trim()}`,
            };
          }
          const commitArgs = yield* gitCommitArgsWithFallbackIdentity(
            canonicalParent,
            mergeMessage,
          );
          const commitRes = yield* runGit(canonicalParent, commitArgs);
          if (
            commitRes.exitCode !== 0 &&
            !/nothing to commit/iu.test(commitRes.stdout + commitRes.stderr)
          ) {
            const { conflictFiles, abortedCleanly } = yield* abortAndVerifyClean(true);
            return {
              merged: false,
              strategy: "squash" as const,
              targetBranch,
              childBranch,
              commitSha: null,
              ...summary,
              conflictFiles,
              abortedCleanly,
              worktreeCleaned: false,
              errorCode: "GIT_ERROR" as const,
              message: `Squash commit failed and was rolled back cleanly: ${(commitRes.stderr || commitRes.stdout).trim()}`,
            };
          }
        }

        const newHeadRes = yield* runGit(canonicalParent, ["rev-parse", "HEAD"]);
        const commitSha = newHeadRes.stdout.trim() || null;
        const worktreeCleaned = yield* cleanupAfterSuccess();

        return {
          merged: true,
          strategy: params.strategy,
          targetBranch,
          childBranch,
          commitSha,
          ...summary,
          conflictFiles: [],
          abortedCleanly: true,
          worktreeCleaned,
          errorCode: null,
          message: `Integrated ${childBranch || effectiveChildRef} into ${targetBranch} via ${params.strategy}${commitSha ? ` (${commitSha.slice(0, 8)})` : ""}.`,
        };
      }),
    );
});
