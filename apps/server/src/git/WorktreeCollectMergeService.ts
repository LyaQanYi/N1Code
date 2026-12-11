// @effect-diagnostics nodeBuiltinImport:off -- Runs git directly with argv arrays and no shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  GitCollectAndMergeStrategy,
  GitCollectAndMergeWorktreeResult,
} from "@n1code/contracts";
import * as HostProcess from "@n1code/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

const DEFAULT_MAX_DIFF_BYTES = 65_536;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_UNTRACKED_FILE_PREVIEW_BYTES = 32_768;
const BINARY_SNIFF_BYTES = 8_192;
const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const PROCESS_KILL_GRACE_MS = 500;
const PROCESS_SETTLE_FALLBACK_MS = 1_500;
const WINDOWS_TASKKILL_TIMEOUT_MS = 5_000;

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

interface RunGitOptions {
  readonly timeoutMs?: number | undefined;
}

function killWindowsProcessTree(pid: number): void {
  try {
    NodeChildProcess.execFile(
      "taskkill",
      ["/PID", String(pid), "/T", "/F"],
      { timeout: WINDOWS_TASKKILL_TIMEOUT_MS, windowsHide: true },
      () => undefined,
    );
  } catch {
    // Process may have already exited.
  }
}

function sendSignalToProcessGroup(
  child: NodeChildProcess.ChildProcess,
  signal: NodeJS.Signals,
  isWindows: boolean,
): void {
  const pid = child.pid;
  if (pid === undefined) {
    try {
      child.kill(signal);
    } catch {
      // Process may have already exited.
    }
    return;
  }
  if (isWindows) {
    killWindowsProcessTree(pid);
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Process may have already exited.
    }
  }
}

function runGit(
  cwd: string,
  args: ReadonlyArray<string>,
  options?: RunGitOptions,
): Effect.Effect<GitExecResult> {
  const rawTimeout = options?.timeoutMs;
  const timeoutMs =
    rawTimeout !== undefined && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.floor(rawTimeout)
      : DEFAULT_GIT_TIMEOUT_MS;

  return Effect.flatMap(HostProcess.isWindows, (isWindows) =>
    Effect.callback<GitExecResult>((resume) => {
      const child = NodeChildProcess.spawn("git", args, {
        cwd,
        detached: !isWindows,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          LC_ALL: "C",
        },
      });

      const stdoutChunks: Array<Buffer> = [];
      const stderrChunks: Array<Buffer> = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let settled = false;
      let timedOut = false;
      let maxBufferExceeded = false;
      let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
      let settleFallbackTimer: ReturnType<typeof setTimeout> | undefined;

      const clearAllTimers = () => {
        clearTimeout(timeoutTimer);
        if (sigkillTimer !== undefined) {
          clearTimeout(sigkillTimer);
          sigkillTimer = undefined;
        }
        if (settleFallbackTimer !== undefined) {
          clearTimeout(settleFallbackTimer);
          settleFallbackTimer = undefined;
        }
      };

      const decodeOutput = () => ({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });

      const settle = (result: GitExecResult) => {
        clearAllTimers();
        if (settled) return;
        settled = true;
        resume(Effect.succeed(result));
      };

      const terminateProcessTree = (scheduleFallbackSettle: boolean) => {
        sendSignalToProcessGroup(child, "SIGTERM", isWindows);
        if (!isWindows && sigkillTimer === undefined) {
          // @effect-diagnostics-next-line globalTimers:off -- Node child-process SIGKILL grace timer runs inside Effect.callback outside the Effect clock.
          sigkillTimer = setTimeout(() => {
            sigkillTimer = undefined;
            sendSignalToProcessGroup(child, "SIGKILL", isWindows);
          }, PROCESS_KILL_GRACE_MS);
          sigkillTimer.unref();
        }
        if (scheduleFallbackSettle && settleFallbackTimer === undefined) {
          // @effect-diagnostics-next-line globalTimers:off -- Node child-process fallback settle timer runs inside Effect.callback outside the Effect clock.
          settleFallbackTimer = setTimeout(() => {
            settleFallbackTimer = undefined;
            child.stdout?.destroy();
            child.stderr?.destroy();
            const { stdout, stderr } = decodeOutput();
            const detail = timedOut
              ? `Git command timed out after ${timeoutMs}ms (git ${args.join(" ")})`
              : maxBufferExceeded
                ? `Git command output exceeded ${MAX_BUFFER_BYTES} bytes (git ${args.join(" ")})`
                : "Git command terminated";
            settle({
              exitCode: timedOut ? 124 : 1,
              stdout,
              stderr: stderr.trim() ? `${stderr.trim()}\n${detail}` : detail,
            });
          }, PROCESS_KILL_GRACE_MS + PROCESS_SETTLE_FALLBACK_MS);
          settleFallbackTimer.unref();
        }
      };

      // @effect-diagnostics-next-line globalTimersInEffect:off -- Node child-process execution deadline runs inside Effect.callback outside the Effect clock.
      const timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        terminateProcessTree(true);
      }, timeoutMs);
      timeoutTimer.unref();

      child.stdout?.on("data", (chunk: Buffer | string) => {
        if (settled || maxBufferExceeded) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        stdoutBytes += buf.byteLength;
        if (stdoutBytes > MAX_BUFFER_BYTES) {
          maxBufferExceeded = true;
          terminateProcessTree(true);
          return;
        }
        stdoutChunks.push(buf);
      });

      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (settled || maxBufferExceeded) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        stderrBytes += buf.byteLength;
        if (stderrBytes > MAX_BUFFER_BYTES) {
          maxBufferExceeded = true;
          terminateProcessTree(true);
          return;
        }
        stderrChunks.push(buf);
      });

      child.on("error", (error) => {
        const { stdout, stderr } = decodeOutput();
        settle({
          exitCode: 1,
          stdout,
          stderr: stderr.trim() ? `${stderr.trim()}\n${error.message}` : error.message,
        });
      });

      child.on("close", (code, signal) => {
        const { stdout, stderr } = decodeOutput();
        if (timedOut) {
          const timeoutMsg = `Git command timed out after ${timeoutMs}ms (git ${args.join(" ")})`;
          settle({
            exitCode: 124,
            stdout,
            stderr: stderr.trim() ? `${stderr.trim()}\n${timeoutMsg}` : timeoutMsg,
          });
          return;
        }
        if (maxBufferExceeded) {
          const overflowMsg = `Git command output exceeded ${MAX_BUFFER_BYTES} bytes (git ${args.join(" ")})`;
          settle({
            exitCode: 1,
            stdout,
            stderr: stderr.trim() ? `${stderr.trim()}\n${overflowMsg}` : overflowMsg,
          });
          return;
        }
        const exitCode = typeof code === "number" ? code : 1;
        const signalNote =
          code === null && signal ? `Git command terminated by signal ${signal}` : "";
        settle({
          exitCode,
          stdout,
          stderr: stderr.trim() || !signalNote ? stderr : signalNote,
        });
      });

      return Effect.sync(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (settleFallbackTimer !== undefined) {
          clearTimeout(settleFallbackTimer);
          settleFallbackTimer = undefined;
        }
        terminateProcessTree(false);
      });
    }),
  );
}

async function canonicalizePath(targetPath: string): Promise<string> {
  try {
    return await NodeFSP.realpath(targetPath);
  } catch {
    return NodePath.resolve(targetPath);
  }
}

function trimIncompleteTrailingUtf8<T extends ArrayBufferLike>(buf: Buffer<T>): Buffer<T> {
  const len = buf.byteLength;
  if (len === 0) {
    return buf;
  }
  // Walk back over at most 3 UTF-8 continuation bytes (10xxxxxx) to locate the leading byte.
  let leadIdx = len - 1;
  while (leadIdx >= 0 && len - 1 - leadIdx < 3 && ((buf[leadIdx] ?? 0) & 0xc0) === 0x80) {
    leadIdx -= 1;
  }
  if (leadIdx < 0) {
    return buf;
  }
  const lead = buf[leadIdx] ?? 0;
  let expectedLen: number;
  if ((lead & 0x80) === 0x00) {
    expectedLen = 1;
  } else if ((lead & 0xe0) === 0xc0) {
    expectedLen = 2;
  } else if ((lead & 0xf0) === 0xe0) {
    expectedLen = 3;
  } else if ((lead & 0xf8) === 0xf0) {
    expectedLen = 4;
  } else {
    return buf;
  }
  const actualLen = len - leadIdx;
  if (actualLen < expectedLen) {
    return buf.subarray(0, leadIdx);
  }
  return buf;
}

function sliceUtf8ToByteLimit<T extends ArrayBufferLike>(
  buf: Buffer<T>,
  maxBytes: number,
): Buffer<T> {
  if (maxBytes <= 0) {
    return buf.subarray(0, 0);
  }
  if (buf.byteLength <= maxBytes) {
    return buf;
  }
  return trimIncompleteTrailingUtf8(buf.subarray(0, maxBytes));
}

function truncateUtf8(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  const sliced = sliceUtf8ToByteLimit(buf, maxBytes);
  return {
    text: `${sliced.toString("utf8")}\n... [diff truncated at ${maxBytes} bytes]`,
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

function parsePorcelainZPaths(output: string): ReadonlyArray<string> {
  const files: Array<string> = [];
  const entries = output.split("\0");
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath) files.push(filePath);
    // In `-z` porcelain output, rename/copy entries emit a second NUL-terminated original path.
    if (status.includes("R") || status.includes("C")) {
      i += 1;
    }
  }
  return files;
}

async function readUntrackedFilePreview(
  worktreeRoot: string,
  relPath: string,
  remainingBytes: number,
): Promise<{
  readonly patch: string;
  readonly insertions: number;
  readonly truncated: boolean;
}> {
  const fullPath = NodePath.join(worktreeRoot, relPath);
  const stat = await NodeFSP.stat(fullPath).catch(() => null);
  if (!stat || !stat.isFile()) {
    return { patch: "", insertions: 0, truncated: false };
  }
  const budget = Math.max(0, Math.min(remainingBytes, MAX_UNTRACKED_FILE_PREVIEW_BYTES));
  const handle = await NodeFSP.open(fullPath, "r").catch(() => null);
  if (!handle) {
    return {
      patch: `diff --git a/${relPath} b/${relPath}\nnew file\n# Unable to read untracked file\n`,
      insertions: 0,
      truncated: false,
    };
  }
  try {
    const readLen = Math.min(stat.size, Math.max(BINARY_SNIFF_BYTES, budget));
    const buf = Buffer.alloc(readLen);
    const { bytesRead } = await handle.read(buf, 0, readLen, 0);
    const slice = buf.subarray(0, bytesRead);
    const sniff = slice.subarray(0, Math.min(bytesRead, BINARY_SNIFF_BYTES));
    if (sniff.includes(0)) {
      return {
        patch: `diff --git a/${relPath} b/${relPath}\nnew file\nBinary file ${relPath} (${stat.size} bytes)\n`,
        insertions: 0,
        truncated: false,
      };
    }
    const truncated = stat.size > budget;
    let previewSlice = slice.subarray(0, Math.min(bytesRead, budget));
    if (truncated) {
      previewSlice = trimIncompleteTrailingUtf8(previewSlice);
    }
    const content = previewSlice.toString("utf8");
    const rawLines = content.length === 0 ? [] : content.replace(/\r?\n$/u, "").split(/\r?\n/u);
    const lineCount = rawLines.length;
    const body = rawLines.map((line) => `+${line}`).join("\n");
    const truncNote = truncated
      ? `\n... [untracked file truncated: showing ${previewSlice.byteLength} of ${stat.size} bytes]`
      : "";
    const patch = [
      `diff --git a/${relPath} b/${relPath}`,
      "new file",
      "--- /dev/null",
      `+++ b/${relPath}`,
      `@@ -0,0 +1,${lineCount} @@`,
      ...(body.length > 0 ? [body] : []),
      ...(truncNote ? [truncNote] : []),
    ].join("\n");
    return { patch: `${patch}\n`, insertions: lineCount, truncated };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

const gitCommitArgsWithFallbackIdentity = Effect.fn(
  "WorktreeCollectMergeService.gitCommitArgsWithFallbackIdentity",
)(function* (cwd: string, message: string, gitOptions?: RunGitOptions) {
  const [nameRes, emailRes] = yield* Effect.all([
    runGit(cwd, ["config", "--get", "user.name"], gitOptions),
    runGit(cwd, ["config", "--get", "user.email"], gitOptions),
  ]);
  const prefix: Array<string> = [];
  if (nameRes.exitCode !== 0 || nameRes.stdout.trim().length === 0) {
    prefix.push("-c", "user.name=N1 Code");
  }
  if (emailRes.exitCode !== 0 || emailRes.stdout.trim().length === 0) {
    prefix.push("-c", "user.email=n1code@local");
  }
  return [...prefix, "commit", "-m", message] as ReadonlyArray<string>;
});

export interface CollectAndMergeWorktreeParams {
  readonly parentCwd: string;
  readonly childWorktreePath: string;
  readonly childBranch?: string | null | undefined;
  readonly strategy: GitCollectAndMergeStrategy;
  readonly commitMessage?: string | undefined;
  readonly cleanupWorktree?: boolean | undefined;
  readonly maxDiffBytes?: number | undefined;
  readonly gitTimeoutMs?: number | undefined;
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
  const gitOptions: RunGitOptions = { timeoutMs: params.gitTimeoutMs };
  const cleanupGitOptions: RunGitOptions = {
    timeoutMs:
      params.gitTimeoutMs !== undefined &&
      Number.isFinite(params.gitTimeoutMs) &&
      params.gitTimeoutMs > 0
        ? Math.max(params.gitTimeoutMs, 10_000)
        : DEFAULT_GIT_TIMEOUT_MS,
  };
  const execGit = (cwd: string, args: ReadonlyArray<string>) => runGit(cwd, args, gitOptions);
  const execCleanupGit = (cwd: string, args: ReadonlyArray<string>) =>
    runGit(cwd, args, cleanupGitOptions);
  const [canonicalParent, canonicalChild] = yield* Effect.promise(() =>
    Promise.all([canonicalizePath(params.parentCwd), canonicalizePath(params.childWorktreePath)]),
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

  const commonDirRes = yield* execGit(canonicalParent, [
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
      const targetBranchRes = yield* execGit(canonicalParent, [
        "rev-parse",
        "--abbrev-ref",
        "HEAD",
      ]);
      const targetBranch = targetBranchRes.exitCode === 0 ? targetBranchRes.stdout.trim() : "HEAD";

      const detectedChildBranchRes = yield* execGit(canonicalChild, [
        "rev-parse",
        "--abbrev-ref",
        "HEAD",
      ]);
      const detectedChildBranch =
        detectedChildBranchRes.exitCode === 0 ? detectedChildBranchRes.stdout.trim() : "";
      const requestedChildBranch = params.childBranch?.trim() ?? "";
      const childBranch = requestedChildBranch || detectedChildBranch;

      const childHeadRes = yield* execGit(canonicalChild, ["rev-parse", "HEAD"]);
      const childHeadSha = childHeadRes.exitCode === 0 ? childHeadRes.stdout.trim() : "";
      if (!childHeadSha) {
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
          message: `Failed to resolve child worktree HEAD: ${(childHeadRes.stderr || childHeadRes.stdout).trim() || "unknown git error"}`,
        };
      }

      if (requestedChildBranch && requestedChildBranch !== "HEAD") {
        const branchVerifyRes = yield* execGit(canonicalParent, [
          "rev-parse",
          "--verify",
          `${requestedChildBranch}^{commit}`,
        ]);
        if (branchVerifyRes.exitCode !== 0 || branchVerifyRes.stdout.trim().length === 0) {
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
            message: `Child branch "${requestedChildBranch}" could not be resolved: ${(branchVerifyRes.stderr || branchVerifyRes.stdout).trim() || "missing ref"}`,
          };
        }
        if (branchVerifyRes.stdout.trim() !== childHeadSha) {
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
            message: `Child branch "${requestedChildBranch}" (${branchVerifyRes.stdout.trim().slice(0, 8)}) does not match child worktree HEAD (${childHeadSha.slice(0, 8)}).`,
          };
        }
      }

      const childRef = childBranch && childBranch !== "HEAD" ? childBranch : childHeadSha;

      const readDiffSummary = Effect.fn("WorktreeCollectMergeService.readDiffSummary")(function* (
        baseRef: string,
        headRef: string,
        includeWorkingTree: boolean,
      ) {
        const mergeBaseRes = yield* execGit(canonicalParent, ["merge-base", baseRef, headRef]);
        const rangeStart =
          mergeBaseRes.exitCode === 0 && mergeBaseRes.stdout.trim().length > 0
            ? mergeBaseRes.stdout.trim()
            : baseRef;

        const [numstatRes, patchRes] = yield* Effect.all([
          execGit(canonicalParent, [
            "-c",
            "core.quotepath=false",
            "diff",
            "--numstat",
            `${rangeStart}..${headRef}`,
          ]),
          execGit(canonicalParent, [
            "-c",
            "core.quotepath=false",
            "diff",
            `${rangeStart}..${headRef}`,
          ]),
        ]);

        const committedStats = parseNumstat(numstatRes.stdout);
        const allFiles = new Set(committedStats.files);
        let insertions = committedStats.insertions;
        let deletions = committedStats.deletions;
        let combinedDiff = patchRes.stdout;
        let previewTruncated = false;

        if (includeWorkingTree) {
          const childStatus = yield* execGit(canonicalChild, [
            "-c",
            "core.quotepath=false",
            "status",
            "--porcelain=v1",
            "-z",
            "-uall",
          ]);
          if (childStatus.exitCode === 0 && childStatus.stdout.length > 0) {
            for (const file of parsePorcelainZPaths(childStatus.stdout)) {
              allFiles.add(file);
            }
            const wtNumstat = yield* execGit(canonicalChild, [
              "-c",
              "core.quotepath=false",
              "diff",
              "--numstat",
              "HEAD",
            ]);
            const wtParsed = parseNumstat(wtNumstat.stdout);
            insertions += wtParsed.insertions;
            deletions += wtParsed.deletions;
            const wtPatch = yield* execGit(canonicalChild, [
              "-c",
              "core.quotepath=false",
              "diff",
              "HEAD",
            ]);
            if (wtPatch.stdout.trim().length > 0) {
              combinedDiff = combinedDiff
                ? `${combinedDiff}\n# Uncommitted child worktree changes\n${wtPatch.stdout}`
                : wtPatch.stdout;
            }

            const untrackedRes = yield* execGit(canonicalChild, [
              "-c",
              "core.quotepath=false",
              "ls-files",
              "--others",
              "--exclude-standard",
              "-z",
            ]);
            if (untrackedRes.exitCode === 0 && untrackedRes.stdout.length > 0) {
              const untrackedFiles = untrackedRes.stdout.split("\0").filter(Boolean);
              const untrackedPatches: Array<string> = [];
              let remainingBudget = Math.max(
                0,
                maxDiffBytes - Buffer.byteLength(combinedDiff, "utf8"),
              );
              for (const relPath of untrackedFiles) {
                allFiles.add(relPath);
                const preview = yield* Effect.promise(() =>
                  readUntrackedFilePreview(canonicalChild, relPath, remainingBudget),
                );
                insertions += preview.insertions;
                if (preview.truncated) {
                  previewTruncated = true;
                }
                if (preview.patch.length > 0) {
                  untrackedPatches.push(preview.patch);
                  remainingBudget = Math.max(
                    0,
                    remainingBudget - Buffer.byteLength(preview.patch, "utf8"),
                  );
                }
              }
              if (untrackedPatches.length > 0) {
                const section = untrackedPatches.join("\n");
                combinedDiff = combinedDiff
                  ? `${combinedDiff}\n# Untracked child worktree files\n${section}`
                  : section;
              }
            }
          }
        }

        const bounded = truncateUtf8(combinedDiff, maxDiffBytes);
        return {
          changedFiles: Array.from(allFiles),
          insertions,
          deletions,
          diff: bounded.text,
          diffTruncated: bounded.truncated || previewTruncated,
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
      const parentStatus = yield* execGit(canonicalParent, [
        "-c",
        "core.quotepath=false",
        "status",
        "--porcelain",
      ]);
      if (parentStatus.exitCode !== 0) {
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
          message: `Failed to inspect parent working tree status: ${(parentStatus.stderr || parentStatus.stdout).trim() || "git status failed"}`,
        };
      }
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
      const childStatus = yield* execGit(canonicalChild, [
        "-c",
        "core.quotepath=false",
        "status",
        "--porcelain",
      ]);
      if (childStatus.exitCode !== 0) {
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
          message: `Failed to inspect child worktree status: ${(childStatus.stderr || childStatus.stdout).trim() || "git status failed"}`,
        };
      }
      if (childStatus.stdout.trim().length > 0) {
        const addRes = yield* execGit(canonicalChild, ["add", "-A"]);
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
          gitOptions,
        );
        const commitRes = yield* execGit(canonicalChild, commitArgs);
        if (
          commitRes.exitCode !== 0 &&
          !/nothing to commit/iu.test(commitRes.stdout + commitRes.stderr)
        ) {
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

      const updatedChildHeadRes = yield* execGit(canonicalChild, ["rev-parse", "HEAD"]);
      const expectedChildHeadSha =
        updatedChildHeadRes.exitCode === 0 ? updatedChildHeadRes.stdout.trim() : "";
      if (!expectedChildHeadSha) {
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
          message: `Failed to verify child worktree HEAD before merge: ${(updatedChildHeadRes.stderr || updatedChildHeadRes.stdout).trim() || "unknown git error"}`,
        };
      }
      const effectiveChildRef =
        childBranch && childBranch !== "HEAD" ? childBranch : expectedChildHeadSha;
      const summary = yield* readDiffSummary("HEAD", effectiveChildRef, false);

      const cleanupAfterSuccess = (): Effect.Effect<{
        readonly cleaned: boolean;
        readonly note: string | null;
      }> => {
        if (params.cleanupWorktree !== true) {
          return Effect.succeed({ cleaned: false, note: null });
        }
        return Effect.gen(function* () {
          // Re-verify child worktree did not receive new files or commits after snapshot/merge.
          const postChildStatus = yield* execGit(canonicalChild, [
            "-c",
            "core.quotepath=false",
            "status",
            "--porcelain",
          ]);
          if (postChildStatus.exitCode !== 0 || postChildStatus.stdout.trim().length > 0) {
            return {
              cleaned: false,
              note: "Worktree was preserved because new uncommitted changes appeared in the child worktree after merge.",
            };
          }
          const postChildHead = yield* execGit(canonicalChild, ["rev-parse", "HEAD"]);
          if (
            postChildHead.exitCode !== 0 ||
            postChildHead.stdout.trim() !== expectedChildHeadSha
          ) {
            return {
              cleaned: false,
              note: "Worktree was preserved because new commits appeared in the child worktree after merge.",
            };
          }
          // Use non-force removal so git rejects deleting any concurrent writes.
          const removeRes = yield* execGit(canonicalParent, ["worktree", "remove", canonicalChild]);
          if (removeRes.exitCode !== 0) {
            return {
              cleaned: false,
              note: `Worktree was preserved because safe removal failed: ${(removeRes.stderr || removeRes.stdout).trim() || "git worktree remove failed"}.`,
            };
          }
          if (childBranch && childBranch !== "HEAD" && childBranch !== targetBranch) {
            yield* execGit(canonicalParent, ["branch", "-D", childBranch]);
          }
          return { cleaned: true, note: null };
        });
      };

      const aheadRes = yield* execGit(canonicalParent, [
        "rev-list",
        "--count",
        `HEAD..${effectiveChildRef}`,
      ]);
      const aheadRaw = aheadRes.stdout.trim();
      const aheadCount = aheadRaw.length > 0 ? Number(aheadRaw) : Number.NaN;
      if (aheadRes.exitCode !== 0 || !Number.isInteger(aheadCount) || aheadCount < 0) {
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
          errorCode: "GIT_ERROR" as const,
          message: `Failed to inspect commits ahead of ${targetBranch} for ${childBranch || effectiveChildRef}: ${(aheadRes.stderr || aheadRes.stdout).trim() || `git rev-list exited with code ${aheadRes.exitCode}`}`,
        };
      }
      if (aheadCount === 0) {
        const headRes = yield* execGit(canonicalParent, ["rev-parse", "HEAD"]);
        const cleanup = yield* cleanupAfterSuccess();
        const baseMessage = `Branch ${childBranch || effectiveChildRef} has no new commits ahead of ${targetBranch}.`;
        return {
          merged: true,
          strategy: params.strategy,
          targetBranch,
          childBranch,
          commitSha: headRes.exitCode === 0 ? headRes.stdout.trim() || null : null,
          ...summary,
          conflictFiles: [],
          abortedCleanly: true,
          worktreeCleaned: cleanup.cleaned,
          errorCode: null,
          message: cleanup.note ? `${baseMessage} ${cleanup.note}` : baseMessage,
        };
      }

      const mergeMessage =
        params.commitMessage?.trim() ||
        (params.strategy === "squash"
          ? `squash: integrate ${childBranch || "worker worktree"} into ${targetBranch}`
          : `merge: integrate ${childBranch || "worker worktree"} into ${targetBranch}`);

      const removeSquashMsg = Effect.fn("WorktreeCollectMergeService.removeSquashMsg")(
        function* () {
          const squashMsgPathRes = yield* execCleanupGit(canonicalParent, [
            "rev-parse",
            "--git-path",
            "SQUASH_MSG",
          ]);
          const rawSquashMsgPath = squashMsgPathRes.stdout.trim();
          if (squashMsgPathRes.exitCode === 0 && rawSquashMsgPath.length > 0) {
            const resolvedPath = NodePath.resolve(canonicalParent, rawSquashMsgPath);
            yield* Effect.promise(() =>
              NodeFSP.rm(resolvedPath, { force: true }).catch(() => undefined),
            );
          }
        },
      );

      const abortAndVerifyClean = Effect.fn("WorktreeCollectMergeService.abortAndVerifyClean")(
        function* (isSquash: boolean) {
          const unmergedRes = yield* execCleanupGit(canonicalParent, [
            "-c",
            "core.quotepath=false",
            "diff",
            "--name-only",
            "--diff-filter=U",
          ]);
          const conflictFiles = unmergedRes.stdout
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter(Boolean);

          if (isSquash) {
            yield* execCleanupGit(canonicalParent, ["reset", "--merge"]);
            yield* removeSquashMsg();
          } else {
            const abortRes = yield* execCleanupGit(canonicalParent, ["merge", "--abort"]);
            if (abortRes.exitCode !== 0) {
              yield* execCleanupGit(canonicalParent, ["reset", "--merge"]);
            }
          }

          const postStatus = yield* execCleanupGit(canonicalParent, [
            "-c",
            "core.quotepath=false",
            "status",
            "--porcelain",
          ]);
          return {
            conflictFiles,
            abortedCleanly: postStatus.exitCode === 0 && postStatus.stdout.trim().length === 0,
          };
        },
      );

      const parentHeadBeforeRes = yield* execGit(canonicalParent, ["rev-parse", "HEAD"]);
      const parentHeadBefore =
        parentHeadBeforeRes.exitCode === 0 ? parentHeadBeforeRes.stdout.trim() : "";
      let postCommitHookWarning: string | undefined;

      const rollbackStatusSuffix = (clean: boolean, label: string) =>
        clean
          ? `${label} cleanly.`
          : `Automatic rollback could not be verified clean; inspect parent working tree manually before retrying.`;

      if (params.strategy === "merge") {
        const [nameRes, emailRes] = yield* Effect.all([
          execGit(canonicalParent, ["config", "--get", "user.name"]),
          execGit(canonicalParent, ["config", "--get", "user.email"]),
        ]);
        const idArgs: Array<string> = [];
        if (nameRes.exitCode !== 0 || nameRes.stdout.trim().length === 0) {
          idArgs.push("-c", "user.name=N1 Code");
        }
        if (emailRes.exitCode !== 0 || emailRes.stdout.trim().length === 0) {
          idArgs.push("-c", "user.email=n1code@local");
        }
        const mergeRes = yield* execGit(canonicalParent, [
          ...idArgs,
          "merge",
          "--no-ff",
          "--no-edit",
          "-m",
          mergeMessage,
          effectiveChildRef,
        ]);
        if (mergeRes.exitCode !== 0) {
          // A slow post-merge hook can fail/time out AFTER git already advanced HEAD.
          const postHeadRes = yield* execCleanupGit(canonicalParent, ["rev-parse", "HEAD"]);
          const postHead = postHeadRes.exitCode === 0 ? postHeadRes.stdout.trim() : "";
          const landedBeforeHookExit =
            parentHeadBefore.length > 0 &&
            postHead.length > 0 &&
            postHead !== parentHeadBefore &&
            (yield* execCleanupGit(canonicalParent, [
              "merge-base",
              "--is-ancestor",
              effectiveChildRef,
              "HEAD",
            ])).exitCode === 0;
          if (landedBeforeHookExit) {
            postCommitHookWarning = `Note: git merge committed to HEAD, but a post-merge hook exited with code ${mergeRes.exitCode} (${(mergeRes.stderr || mergeRes.stdout).trim() || "timed out"}).`;
          } else {
            const { conflictFiles, abortedCleanly } = yield* abortAndVerifyClean(false);
            const isConflict = conflictFiles.length > 0;
            const detail = (mergeRes.stderr || mergeRes.stdout).trim();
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
              errorCode: isConflict ? ("MERGE_CONFLICT" as const) : ("GIT_ERROR" as const),
              message: isConflict
                ? `Merge conflict in ${conflictFiles.join(", ")}. ${rollbackStatusSuffix(abortedCleanly, "Parent working tree was automatically restored")}`
                : `Git merge failed (${rollbackStatusSuffix(abortedCleanly, "aborted")}): ${detail}`,
            };
          }
        }
      } else {
        // strategy === "squash"
        const squashRes = yield* execGit(canonicalParent, ["merge", "--squash", effectiveChildRef]);
        if (squashRes.exitCode !== 0) {
          const { conflictFiles, abortedCleanly } = yield* abortAndVerifyClean(true);
          const isConflict = conflictFiles.length > 0;
          const detail = (squashRes.stderr || squashRes.stdout).trim();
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
            errorCode: isConflict ? ("MERGE_CONFLICT" as const) : ("GIT_ERROR" as const),
            message: isConflict
              ? `Squash merge conflict in ${conflictFiles.join(", ")}. ${rollbackStatusSuffix(abortedCleanly, "Parent working tree was automatically restored")}`
              : `Git squash merge failed (${rollbackStatusSuffix(abortedCleanly, "rolled back")}): ${detail}`,
          };
        }
        const commitArgs = yield* gitCommitArgsWithFallbackIdentity(
          canonicalParent,
          mergeMessage,
          gitOptions,
        );
        const commitRes = yield* execGit(canonicalParent, commitArgs);
        if (
          commitRes.exitCode !== 0 &&
          !/nothing to commit/iu.test(commitRes.stdout + commitRes.stderr)
        ) {
          // A slow post-commit hook can fail/time out AFTER git already created the squash commit.
          const postHeadRes = yield* execCleanupGit(canonicalParent, ["rev-parse", "HEAD"]);
          const postHead = postHeadRes.exitCode === 0 ? postHeadRes.stdout.trim() : "";
          if (parentHeadBefore.length > 0 && postHead.length > 0 && postHead !== parentHeadBefore) {
            postCommitHookWarning = `Note: squash commit landed on HEAD, but a post-commit hook exited with code ${commitRes.exitCode} (${(commitRes.stderr || commitRes.stdout).trim() || "timed out"}).`;
          } else {
            const { conflictFiles, abortedCleanly } = yield* abortAndVerifyClean(true);
            const detail = (commitRes.stderr || commitRes.stdout).trim();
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
              message: `Squash commit failed (${rollbackStatusSuffix(abortedCleanly, "rolled back")}): ${detail}`,
            };
          }
        }
        if (commitRes.exitCode !== 0 && postCommitHookWarning === undefined) {
          yield* removeSquashMsg();
        }
      }

      const newHeadRes = yield* execCleanupGit(canonicalParent, ["rev-parse", "HEAD"]);
      const commitSha = newHeadRes.exitCode === 0 ? newHeadRes.stdout.trim() || null : null;
      const cleanup = yield* cleanupAfterSuccess();
      const baseMessage = `Integrated ${childBranch || effectiveChildRef} into ${targetBranch} via ${params.strategy}${commitSha ? ` (${commitSha.slice(0, 8)})` : ""}.`;
      const messageParts = [baseMessage, postCommitHookWarning, cleanup.note].filter(
        (part): part is string => Boolean(part),
      );

      return {
        merged: true,
        strategy: params.strategy,
        targetBranch,
        childBranch,
        commitSha,
        ...summary,
        conflictFiles: [],
        abortedCleanly: true,
        worktreeCleaned: cleanup.cleaned,
        errorCode: null,
        message: messageParts.join(" "),
      };
    }),
  );
});
