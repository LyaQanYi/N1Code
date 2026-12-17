// @effect-diagnostics nodeBuiltinImport:off -- Runs git directly with argv arrays and no shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  GitCollectAndMergeStrategy,
  GitCollectAndMergeWorktreeResult,
} from "@n1code/contracts";
import * as HostProcess from "@n1code/shared/HostProcess";
import * as KeyedLock from "@n1code/shared/KeyedLock";
import * as Effect from "effect/Effect";

const DEFAULT_MAX_DIFF_BYTES = 65_536;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_UNTRACKED_FILE_PREVIEW_BYTES = 32_768;
const MAX_CHANGED_FILES = 500;
const MAX_SNAPSHOT_HASH_FILE_BYTES = 1_048_576;
const MAX_SNAPSHOT_CONTENT_HASH_FILES = 32;
const SNAPSHOT_FINGERPRINT_CONCURRENCY = 16;
const BINARY_SNIFF_BYTES = 8_192;
const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const PROCESS_KILL_GRACE_MS = 500;
const PROCESS_SETTLE_FALLBACK_MS = 1_500;
const WINDOWS_TASKKILL_TIMEOUT_MS = 5_000;

const DEFENSIVE_STATUS_ARGS: ReadonlyArray<string> = [
  "--no-optional-locks",
  "-c",
  "core.quotepath=false",
  "-c",
  "status.showUntrackedFiles=all",
  "status",
  "--porcelain=v1",
  "-z",
  "--untracked-files=all",
];

const IN_PROGRESS_GIT_STATE_PATHS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REBASE_HEAD",
  "REVERT_HEAD",
  "rebase-merge",
  "rebase-apply",
] as const;

const SQUASH_HOOK_NAMES = [
  "pre-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
] as const;

const MERGE_HOOK_NAMES = [
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-merge",
] as const;

const GIT_OID_PATTERN = /^[0-9a-f]{40,64}$/iu;

let repoMergeLock: KeyedLock.KeyedLock<string> | undefined;

const getRepoMergeLock = Effect.fnUntraced(function* () {
  if (repoMergeLock !== undefined) {
    return repoMergeLock;
  }
  const created = yield* KeyedLock.make<string>();
  repoMergeLock ??= created;
  return repoMergeLock;
});

interface GitExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated?: boolean | undefined;
  readonly stdoutBytesRead?: number | undefined;
}

interface RunGitOptions {
  readonly timeoutMs?: number | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Stop buffering stdout and terminate git cleanly once this byte budget is exceeded. */
  readonly maxStdoutBytes?: number | undefined;
  /** Consume stdout chunks incrementally without buffering them in memory. */
  readonly onStdoutChunk?: ((chunk: Buffer) => void) | undefined;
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
  const rawMaxStdout = options?.maxStdoutBytes;
  const maxStdoutBytes =
    rawMaxStdout !== undefined && Number.isFinite(rawMaxStdout) && rawMaxStdout >= 0
      ? Math.min(MAX_BUFFER_BYTES, Math.floor(rawMaxStdout))
      : undefined;
  const onStdoutChunk = options?.onStdoutChunk;

  return Effect.flatMap(HostProcess.isWindows, (isWindows) =>
    Effect.callback<GitExecResult>((resume) => {
      const spawnEnv: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        LC_ALL: "C",
      };
      if (options?.env) {
        for (const [key, value] of Object.entries(options.env)) {
          if (value === undefined) {
            delete spawnEnv[key];
          } else {
            spawnEnv[key] = value;
          }
        }
      }
      const child = NodeChildProcess.spawn("git", args, {
        cwd,
        detached: !isWindows,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: spawnEnv,
      });

      const stdoutChunks: Array<Buffer> = [];
      const stderrChunks: Array<Buffer> = [];
      let stdoutBytes = 0;
      let stdoutBytesRead = 0;
      let stderrBytes = 0;
      let settled = false;
      let timedOut = false;
      let maxBufferExceeded = false;
      let stdoutTruncated = false;
      let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
      let settleFallbackTimer: ReturnType<typeof setTimeout> | undefined;

      // Leaves a pending SIGKILL armed: git exiting does not mean its hooks in the group did.
      const clearAllTimers = () => {
        clearTimeout(timeoutTimer);
        if (settleFallbackTimer !== undefined) {
          clearTimeout(settleFallbackTimer);
          settleFallbackTimer = undefined;
        }
      };

      const decodeOutput = () => {
        const rawStdout = Buffer.concat(stdoutChunks);
        return {
          stdout: (stdoutTruncated ? trimIncompleteTrailingUtf8(rawStdout) : rawStdout).toString(
            "utf8",
          ),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        };
      };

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
            if (stdoutTruncated && !timedOut) {
              settle({
                exitCode: 0,
                stdout,
                stderr,
                stdoutTruncated: true,
                stdoutBytesRead,
              });
              return;
            }
            const detail = timedOut
              ? `Git command timed out after ${timeoutMs}ms (git ${args.join(" ")})`
              : maxBufferExceeded
                ? `Git command output exceeded ${MAX_BUFFER_BYTES} bytes (git ${args.join(" ")})`
                : "Git command terminated";
            settle({
              exitCode: timedOut ? 124 : 1,
              stdout,
              stderr: stderr.trim() ? `${stderr.trim()}\n${detail}` : detail,
              stdoutTruncated: false,
              stdoutBytesRead,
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

      child.stdout?.on("error", () => undefined);
      child.stdout?.on("data", (chunk: Buffer | string) => {
        if (settled || maxBufferExceeded || stdoutTruncated) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        stdoutBytesRead += buf.byteLength;
        if (onStdoutChunk !== undefined) {
          onStdoutChunk(buf);
          return;
        }
        if (maxStdoutBytes !== undefined) {
          if (stdoutBytes + buf.byteLength > maxStdoutBytes) {
            const remaining = Math.max(0, maxStdoutBytes - stdoutBytes);
            if (remaining > 0) {
              stdoutChunks.push(buf.subarray(0, remaining));
              stdoutBytes += remaining;
            }
            stdoutTruncated = true;
            child.stdout?.destroy();
            terminateProcessTree(true);
            return;
          }
          stdoutBytes += buf.byteLength;
          stdoutChunks.push(buf);
          return;
        }
        stdoutBytes += buf.byteLength;
        if (stdoutBytes > MAX_BUFFER_BYTES) {
          maxBufferExceeded = true;
          terminateProcessTree(true);
          return;
        }
        stdoutChunks.push(buf);
      });

      child.stderr?.on("error", () => undefined);
      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (settled || maxBufferExceeded || stdoutTruncated) return;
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
          stdoutTruncated,
          stdoutBytesRead,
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
            stdoutTruncated: false,
            stdoutBytesRead,
          });
          return;
        }
        if (stdoutTruncated) {
          settle({
            exitCode: 0,
            stdout,
            stderr,
            stdoutTruncated: true,
            stdoutBytesRead,
          });
          return;
        }
        if (maxBufferExceeded) {
          const overflowMsg = `Git command output exceeded ${MAX_BUFFER_BYTES} bytes (git ${args.join(" ")})`;
          settle({
            exitCode: 1,
            stdout,
            stderr: stderr.trim() ? `${stderr.trim()}\n${overflowMsg}` : overflowMsg,
            stdoutTruncated: false,
            stdoutBytesRead,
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
          stdoutTruncated: false,
          stdoutBytesRead,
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

function parsePorcelainZPaths(
  output: string,
  options?: { readonly includeUntracked?: boolean },
): ReadonlyArray<string> {
  const includeUntracked = options?.includeUntracked ?? true;
  const files: Array<string> = [];
  const entries = output.split("\0");
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath && (includeUntracked || status !== "??")) {
      files.push(filePath);
    }
    // In `-z` porcelain output, rename/copy entries emit a second NUL-terminated original path.
    if (status.includes("R") || status.includes("C")) {
      i += 1;
    }
  }
  return files;
}

function isPathStrictlyWithin(canonicalRoot: string, candidatePath: string): boolean {
  const relative = NodePath.relative(canonicalRoot, candidatePath);
  return (
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${NodePath.sep}`) &&
    !NodePath.isAbsolute(relative)
  );
}

function isPathWithinOrEqual(canonicalRoot: string, candidatePath: string): boolean {
  return candidatePath === canonicalRoot || isPathStrictlyWithin(canonicalRoot, candidatePath);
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
  const budget = Math.max(
    0,
    Math.min(Math.floor(remainingBytes), MAX_UNTRACKED_FILE_PREVIEW_BYTES),
  );
  if (budget <= 0) {
    return { patch: "", insertions: 0, truncated: true };
  }

  const canonicalRoot = await NodeFSP.realpath(worktreeRoot).catch(() => null);
  if (!canonicalRoot) {
    return { patch: "", insertions: 0, truncated: false };
  }
  const fullPath = NodePath.resolve(canonicalRoot, relPath);
  if (!isPathStrictlyWithin(canonicalRoot, fullPath)) {
    return { patch: "", insertions: 0, truncated: false };
  }
  const entryName = NodePath.basename(fullPath);
  if (entryName.length === 0 || entryName === "." || entryName === "..") {
    return { patch: "", insertions: 0, truncated: false };
  }
  // Ensure intermediate directory components cannot traverse outside the worktree via symlinks.
  const parentReal = await NodeFSP.realpath(NodePath.dirname(fullPath)).catch(() => null);
  if (!parentReal || !isPathWithinOrEqual(canonicalRoot, parentReal)) {
    return { patch: "", insertions: 0, truncated: false };
  }
  const safeEntryPath = NodePath.join(parentReal, entryName);
  if (!isPathStrictlyWithin(canonicalRoot, safeEntryPath)) {
    return { patch: "", insertions: 0, truncated: false };
  }

  const lstat = await NodeFSP.lstat(safeEntryPath).catch(() => null);
  if (!lstat) {
    return { patch: "", insertions: 0, truncated: false };
  }

  if (lstat.isSymbolicLink()) {
    const linkTarget = await NodeFSP.readlink(safeEntryPath).catch(() => null);
    if (linkTarget === null) {
      return { patch: "", insertions: 0, truncated: false };
    }
    const targetBuf = Buffer.from(linkTarget, "utf8");
    const truncated = targetBuf.byteLength > budget;
    const previewBuf = truncated ? sliceUtf8ToByteLimit(targetBuf, budget) : targetBuf;
    const previewTarget = previewBuf.toString("utf8");
    const targetLines = previewTarget.length === 0 ? [] : previewTarget.split(/\r?\n/u);
    const lineCount = targetLines.length;
    const body = targetLines.map((line) => `+${line}`).join("\n");
    const hunkHeader = lineCount === 1 ? "@@ -0,0 +1 @@" : `@@ -0,0 +1,${lineCount} @@`;
    const truncNote = truncated
      ? `... [symlink target truncated: showing ${previewBuf.byteLength} of ${targetBuf.byteLength} bytes]`
      : "";
    const patch = [
      `diff --git a/${relPath} b/${relPath}`,
      "new file mode 120000",
      "--- /dev/null",
      `+++ b/${relPath}`,
      hunkHeader,
      ...(body.length > 0 ? [body] : []),
      "\\ No newline at end of file",
      ...(truncNote ? [truncNote] : []),
    ].join("\n");
    return { patch: `${patch}\n`, insertions: lineCount, truncated };
  }

  if (!lstat.isFile()) {
    return { patch: "", insertions: 0, truncated: false };
  }

  const realFilePath = await NodeFSP.realpath(safeEntryPath).catch(() => null);
  if (!realFilePath || !isPathStrictlyWithin(canonicalRoot, realFilePath)) {
    return { patch: "", insertions: 0, truncated: false };
  }

  // O_NOFOLLOW closes the symlink-swap TOCTOU window between lstat/realpath and open.
  const openFlags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW || 0);
  const handle = await NodeFSP.open(realFilePath, openFlags).catch(() => null);
  if (!handle) {
    return {
      patch: `diff --git a/${relPath} b/${relPath}\nnew file\n# Unable to read untracked file\n`,
      insertions: 0,
      truncated: false,
    };
  }
  try {
    const fstat = await handle.stat().catch(() => null);
    if (!fstat || !fstat.isFile()) {
      return { patch: "", insertions: 0, truncated: false };
    }
    const readLen = Math.min(fstat.size, budget);
    const buf = Buffer.alloc(readLen);
    const { bytesRead } = readLen > 0 ? await handle.read(buf, 0, readLen, 0) : { bytesRead: 0 };
    const slice = buf.subarray(0, bytesRead);
    const sniff = slice.subarray(0, Math.min(bytesRead, BINARY_SNIFF_BYTES));
    if (sniff.includes(0)) {
      return {
        patch: `diff --git a/${relPath} b/${relPath}\nnew file\nBinary file ${relPath} (${fstat.size} bytes)\n`,
        insertions: 0,
        truncated: false,
      };
    }
    const truncated = fstat.size > budget;
    let previewSlice = slice.subarray(0, Math.min(bytesRead, budget));
    if (truncated) {
      previewSlice = trimIncompleteTrailingUtf8(previewSlice);
    }
    const content = previewSlice.toString("utf8");
    const rawLines = content.length === 0 ? [] : content.replace(/\r?\n$/u, "").split(/\r?\n/u);
    const lineCount = rawLines.length;
    const body = rawLines.map((line) => `+${line}`).join("\n");
    const truncNote = truncated
      ? `\n... [untracked file truncated: showing ${previewSlice.byteLength} of ${fstat.size} bytes]`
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

const gitIdentityPrefixArgs = Effect.fn("WorktreeCollectMergeService.gitIdentityPrefixArgs")(
  function* (cwd: string, gitOptions?: RunGitOptions) {
    const [nameRes, emailRes] = yield* Effect.all([
      runGit(cwd, ["--no-optional-locks", "config", "--get", "user.name"], gitOptions),
      runGit(cwd, ["--no-optional-locks", "config", "--get", "user.email"], gitOptions),
    ]);
    const prefix: Array<string> = [];
    if (nameRes.exitCode !== 0 || nameRes.stdout.trim().length === 0) {
      prefix.push("-c", "user.name=N1 Code");
    }
    if (emailRes.exitCode !== 0 || emailRes.stdout.trim().length === 0) {
      prefix.push("-c", "user.email=n1code@local");
    }
    return prefix as ReadonlyArray<string>;
  },
);

const gitCommitArgsWithFallbackIdentity = Effect.fn(
  "WorktreeCollectMergeService.gitCommitArgsWithFallbackIdentity",
)(function* (cwd: string, message: string, gitOptions?: RunGitOptions) {
  const prefix = yield* gitIdentityPrefixArgs(cwd, gitOptions);
  return [...prefix, "commit", "-m", message] as ReadonlyArray<string>;
});

const resolveGitPaths = Effect.fn("WorktreeCollectMergeService.resolveGitPaths")(function* (
  cwd: string,
  names: ReadonlyArray<string>,
  gitOptions?: RunGitOptions,
) {
  const args = [
    "--no-optional-locks",
    "rev-parse",
    ...names.flatMap((name) => ["--git-path", name]),
  ];
  const res = yield* runGit(cwd, args, gitOptions);
  if (res.exitCode !== 0) {
    return null;
  }
  const rawLines = res.stdout.split(/\r?\n/u).filter((line) => line.length > 0);
  if (rawLines.length !== names.length) {
    return null;
  }
  const resolved = new Map<string, string>();
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i];
    const rawPath = rawLines[i];
    if (name !== undefined && rawPath !== undefined) {
      resolved.set(name, NodePath.resolve(cwd, rawPath));
    }
  }
  return resolved;
});

type InProgressGitOpResult =
  | { readonly ok: true; readonly activeOps: ReadonlyArray<string> }
  | { readonly ok: false; readonly detail: string };

const detectInProgressGitOperations = Effect.fn(
  "WorktreeCollectMergeService.detectInProgressGitOperations",
)(function* (cwd: string, gitOptions?: RunGitOptions): Effect.fn.Return<InProgressGitOpResult> {
  const paths = yield* resolveGitPaths(cwd, IN_PROGRESS_GIT_STATE_PATHS, gitOptions);
  if (paths === null) {
    return {
      ok: false,
      detail: "Failed to resolve git state paths while checking for in-progress operations.",
    };
  }
  const checks = yield* Effect.promise(() =>
    Promise.all(
      IN_PROGRESS_GIT_STATE_PATHS.map(async (name) => {
        const target = paths.get(name);
        if (!target) return null;
        const exists = await NodeFSP.lstat(target)
          .then(() => true)
          .catch(() => false);
        return exists ? name : null;
      }),
    ),
  );
  return {
    ok: true,
    activeOps: checks.filter((op) => op !== null),
  };
});

interface ParentStateSnapshot {
  readonly realpath: string;
  readonly symbolicBranch: string | null;
  readonly targetBranch: string;
  readonly headSha: string;
  readonly headTreeSha: string;
  readonly activeOps: ReadonlyArray<string>;
  readonly statusOutput: string;
  readonly cachedDiffOutput: string;
  readonly unmergedOutput: string;
}

type ParentStateResult =
  | { readonly ok: true; readonly snapshot: ParentStateSnapshot }
  | { readonly ok: false; readonly detail: string };

const inspectParentState = Effect.fn("WorktreeCollectMergeService.inspectParentState")(function* (
  parentCwd: string,
  gitOptions?: RunGitOptions,
): Effect.fn.Return<ParentStateResult> {
  const realpath = yield* Effect.promise(() => canonicalizePath(parentCwd));
  const [
    inProgress,
    symbolicRefRes,
    abbrevBranchRes,
    headRes,
    headTreeRes,
    statusRes,
    cachedDiffRes,
    unmergedRes,
  ] = yield* Effect.all([
    detectInProgressGitOperations(realpath, gitOptions),
    runGit(realpath, ["--no-optional-locks", "symbolic-ref", "-q", "HEAD"], gitOptions),
    runGit(realpath, ["--no-optional-locks", "rev-parse", "--abbrev-ref", "HEAD"], gitOptions),
    runGit(realpath, ["--no-optional-locks", "rev-parse", "--verify", "HEAD^{commit}"], gitOptions),
    runGit(realpath, ["--no-optional-locks", "rev-parse", "--verify", "HEAD^{tree}"], gitOptions),
    runGit(realpath, DEFENSIVE_STATUS_ARGS, gitOptions),
    runGit(
      realpath,
      ["--no-optional-locks", "diff-index", "--cached", "--raw", "-z", "HEAD"],
      gitOptions,
    ),
    runGit(realpath, ["--no-optional-locks", "ls-files", "--unmerged", "-z"], gitOptions),
  ]);

  if (!inProgress.ok) {
    return { ok: false, detail: inProgress.detail };
  }
  if (symbolicRefRes.exitCode !== 0 && symbolicRefRes.exitCode !== 1) {
    return {
      ok: false,
      detail: `Failed to inspect parent symbolic HEAD: ${(symbolicRefRes.stderr || symbolicRefRes.stdout).trim() || "git symbolic-ref failed"}`,
    };
  }
  const headSha = headRes.stdout.trim();
  if (headRes.exitCode !== 0 || !GIT_OID_PATTERN.test(headSha)) {
    return {
      ok: false,
      detail: `Failed to resolve parent HEAD commit: ${(headRes.stderr || headRes.stdout).trim() || "git rev-parse HEAD failed"}`,
    };
  }
  const headTreeSha = headTreeRes.stdout.trim();
  if (headTreeRes.exitCode !== 0 || !GIT_OID_PATTERN.test(headTreeSha)) {
    return {
      ok: false,
      detail: `Failed to resolve parent HEAD tree: ${(headTreeRes.stderr || headTreeRes.stdout).trim() || "git rev-parse HEAD^{tree} failed"}`,
    };
  }
  if (statusRes.exitCode !== 0) {
    return {
      ok: false,
      detail: `Failed to inspect parent working tree status: ${(statusRes.stderr || statusRes.stdout).trim() || "git status failed"}`,
    };
  }
  if (cachedDiffRes.exitCode !== 0) {
    return {
      ok: false,
      detail: `Failed to inspect parent index state: ${(cachedDiffRes.stderr || cachedDiffRes.stdout).trim() || "git diff-index failed"}`,
    };
  }
  if (unmergedRes.exitCode !== 0) {
    return {
      ok: false,
      detail: `Failed to inspect parent unmerged entries: ${(unmergedRes.stderr || unmergedRes.stdout).trim() || "git ls-files --unmerged failed"}`,
    };
  }

  return {
    ok: true,
    snapshot: {
      realpath,
      symbolicBranch: symbolicRefRes.exitCode === 0 ? symbolicRefRes.stdout.trim() || null : null,
      targetBranch:
        abbrevBranchRes.exitCode === 0 ? abbrevBranchRes.stdout.trim() || "HEAD" : "HEAD",
      headSha,
      headTreeSha,
      activeOps: inProgress.activeOps,
      statusOutput: statusRes.stdout,
      cachedDiffOutput: cachedDiffRes.stdout,
      unmergedOutput: unmergedRes.stdout,
    },
  };
});

type ParentBaselineCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly errorCode: "DIRTY_WORKING_TREE" | "GIT_ERROR";
      readonly message: string;
    };

const verifyParentBaseline = Effect.fn("WorktreeCollectMergeService.verifyParentBaseline")(
  function* (
    parentCwd: string,
    baseline: ParentStateSnapshot,
    gitOptions?: RunGitOptions,
  ): Effect.fn.Return<ParentBaselineCheckResult> {
    const inspected = yield* inspectParentState(parentCwd, gitOptions);
    if (!inspected.ok) {
      return { ok: false, errorCode: "GIT_ERROR", message: inspected.detail };
    }
    const current = inspected.snapshot;
    if (current.realpath !== baseline.realpath) {
      return {
        ok: false,
        errorCode: "GIT_ERROR",
        message: `Refused to merge into "${baseline.targetBranch}": parent workspace path changed concurrently.`,
      };
    }
    if (current.activeOps.length > 0) {
      return {
        ok: false,
        errorCode: "DIRTY_WORKING_TREE",
        message: `Refused to merge into "${baseline.targetBranch}": an in-progress git operation (${current.activeOps.join(", ")}) started concurrently in the parent repository.`,
      };
    }
    if (current.symbolicBranch !== baseline.symbolicBranch) {
      return {
        ok: false,
        errorCode: "GIT_ERROR",
        message: `Refused to merge into "${baseline.targetBranch}": parent branch changed concurrently from ${baseline.symbolicBranch ?? "detached HEAD"} to ${current.symbolicBranch ?? "detached HEAD"}.`,
      };
    }
    if (current.headSha !== baseline.headSha || current.headTreeSha !== baseline.headTreeSha) {
      return {
        ok: false,
        errorCode: "GIT_ERROR",
        message: `Refused to merge into "${baseline.targetBranch}": parent HEAD moved concurrently from ${baseline.headSha.slice(0, 8)} to ${current.headSha.slice(0, 8)}.`,
      };
    }
    if (
      current.statusOutput.length > 0 ||
      current.cachedDiffOutput.length > 0 ||
      current.unmergedOutput.length > 0
    ) {
      return {
        ok: false,
        errorCode: "DIRTY_WORKING_TREE",
        message: `Refused to merge into "${baseline.targetBranch}": parent working tree or index was modified concurrently before merge.`,
      };
    }
    return { ok: true };
  },
);

type MergeTreeResult =
  | { readonly kind: "clean"; readonly treeSha: string }
  | { readonly kind: "conflict"; readonly conflictFiles: ReadonlyArray<string> }
  | { readonly kind: "unsupported" }
  | { readonly kind: "error"; readonly detail: string };

const computeMergeTree = Effect.fn("WorktreeCollectMergeService.computeMergeTree")(function* (
  cwd: string,
  parentSha: string,
  childSha: string,
  gitOptions?: RunGitOptions,
): Effect.fn.Return<MergeTreeResult> {
  const res = yield* runGit(
    cwd,
    [
      "--no-optional-locks",
      "-c",
      "core.quotepath=false",
      "merge-tree",
      "--write-tree",
      "--name-only",
      "--no-messages",
      "-z",
      parentSha,
      childSha,
    ],
    gitOptions,
  );
  if (res.exitCode === 0) {
    const treeSha = res.stdout.split("\0")[0]?.trim() ?? "";
    if (GIT_OID_PATTERN.test(treeSha)) {
      return { kind: "clean", treeSha };
    }
    return { kind: "error", detail: "git merge-tree returned an invalid tree OID." };
  }
  if (res.exitCode === 1) {
    const parts = res.stdout.split("\0");
    const conflictFiles = Array.from(new Set(parts.slice(1).filter((file) => file.length > 0)));
    if (conflictFiles.length > 0) {
      return { kind: "conflict", conflictFiles };
    }
    return {
      kind: "error",
      detail:
        (res.stderr || res.stdout).trim() ||
        "git merge-tree reported a conflict without file paths.",
    };
  }
  if (res.exitCode === 129 || /unknown option|usage:\s*git merge-tree/iu.test(res.stderr)) {
    return { kind: "unsupported" };
  }
  return {
    kind: "error",
    detail: (res.stderr || res.stdout).trim() || `git merge-tree exited with code ${res.exitCode}`,
  };
});

const hasActiveParentHooksOrSigning = Effect.fn(
  "WorktreeCollectMergeService.hasActiveParentHooksOrSigning",
)(function* (
  cwd: string,
  strategy: "merge" | "squash",
  gitOptions?: RunGitOptions,
): Effect.fn.Return<boolean> {
  const [gpgSignRes, hooksPathConfigRes, defaultHooksRes, isWindows] = yield* Effect.all([
    runGit(cwd, ["--no-optional-locks", "config", "--bool", "--get", "commit.gpgsign"], gitOptions),
    runGit(cwd, ["--no-optional-locks", "config", "--path", "--get", "core.hooksPath"], gitOptions),
    runGit(cwd, ["--no-optional-locks", "rev-parse", "--git-path", "hooks"], gitOptions),
    HostProcess.isWindows,
  ]);
  if (gpgSignRes.exitCode === 0 && gpgSignRes.stdout.trim() === "true") {
    return true;
  }
  const configuredHooksPath =
    hooksPathConfigRes.exitCode === 0 ? hooksPathConfigRes.stdout.trim() : "";
  const defaultHooksPath = defaultHooksRes.exitCode === 0 ? defaultHooksRes.stdout.trim() : "";
  const rawHooksDir = configuredHooksPath || defaultHooksPath;
  if (!rawHooksDir) {
    return true;
  }
  const hooksDir = NodePath.resolve(cwd, rawHooksDir);
  const hookNames = strategy === "squash" ? SQUASH_HOOK_NAMES : MERGE_HOOK_NAMES;
  const activeFlags = yield* Effect.promise(() =>
    Promise.all(
      hookNames.map(async (hookName) => {
        try {
          const stat = await NodeFSP.stat(NodePath.join(hooksDir, hookName));
          if (!stat.isFile()) return false;
          return isWindows ? true : (stat.mode & 0o111) !== 0;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          return code !== "ENOENT" && code !== "ENOTDIR";
        }
      }),
    ),
  );
  return activeFlags.some(Boolean);
});

type IsolatedIndexCommitResult =
  | { readonly kind: "dirty_index"; readonly detail: string }
  | { readonly kind: "executed"; readonly result: GitExecResult };

const runGitWithIsolatedIndexCopy = Effect.fn(
  "WorktreeCollectMergeService.runGitWithIsolatedIndexCopy",
)(function* (
  cwd: string,
  expectedIndexTreeSha: string,
  args: ReadonlyArray<string>,
  gitOptions?: RunGitOptions,
): Effect.fn.Return<IsolatedIndexCommitResult> {
  const indexPathRes = yield* runGit(
    cwd,
    ["--no-optional-locks", "rev-parse", "--git-path", "index"],
    gitOptions,
  );
  const rawIndexPath = indexPathRes.stdout.trim();
  if (indexPathRes.exitCode !== 0 || rawIndexPath.length === 0) {
    return {
      kind: "executed",
      result: {
        exitCode: 1,
        stdout: "",
        stderr:
          (indexPathRes.stderr || indexPathRes.stdout).trim() ||
          "Failed to resolve parent git index path.",
      },
    };
  }
  const realIndexPath = NodePath.resolve(cwd, rawIndexPath);
  const tmpDir = yield* Effect.promise(() =>
    NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n1-wt-idx-")).catch(() => null),
  );
  if (!tmpDir) {
    return {
      kind: "executed",
      result: {
        exitCode: 1,
        stdout: "",
        stderr: "Failed to allocate temporary directory for isolated git index.",
      },
    };
  }
  const tmpIndexPath = NodePath.join(tmpDir, "index");
  return yield* Effect.ensuring(
    Effect.gen(function* () {
      const copied = yield* Effect.promise(() =>
        NodeFSP.copyFile(realIndexPath, tmpIndexPath)
          .then(() => true)
          .catch(() => false),
      );
      if (!copied) {
        return {
          kind: "executed" as const,
          result: {
            exitCode: 1,
            stdout: "",
            stderr: "Failed to snapshot parent git index for isolated commit.",
          },
        };
      }
      const isolatedGitOptions: RunGitOptions = {
        ...gitOptions,
        env: {
          ...gitOptions?.env,
          GIT_INDEX_FILE: tmpIndexPath,
        },
      };
      // Verify the copied index itself matches preCommitIndexTree before committing with it.
      const copyTreeRes = yield* runGit(
        cwd,
        ["--no-optional-locks", "write-tree"],
        isolatedGitOptions,
      );
      const copyTree = copyTreeRes.exitCode === 0 ? copyTreeRes.stdout.trim() : "";
      if (copyTreeRes.exitCode !== 0 || copyTree !== expectedIndexTreeSha) {
        return {
          kind: "dirty_index" as const,
          detail:
            (copyTreeRes.stderr || copyTreeRes.stdout).trim() ||
            "Isolated index copy diverged from verified squash tree.",
        };
      }
      return {
        kind: "executed" as const,
        result: yield* runGit(cwd, args, isolatedGitOptions),
      };
    }),
    Effect.promise(() =>
      NodeFSP.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined),
    ),
  );
});

export const readWorktreeHeadSha = Effect.fn("WorktreeCollectMergeService.readWorktreeHeadSha")(
  function* (cwd: string, gitOptions?: RunGitOptions): Effect.fn.Return<string | null> {
    const res = yield* runGit(
      cwd,
      ["--no-optional-locks", "rev-parse", "--verify", "HEAD^{commit}"],
      gitOptions,
    );
    const sha = res.stdout.trim();
    return res.exitCode === 0 && GIT_OID_PATTERN.test(sha) ? sha : null;
  },
);

type WorktreeOwnershipResult =
  | { readonly ok: true; readonly commonDir: string }
  | {
      readonly ok: false;
      readonly errorCode: "SHARED_CHECKOUT" | "GIT_ERROR";
      readonly message: string;
    };

const verifyWorktreeRepositoryOwnership = Effect.fn(
  "WorktreeCollectMergeService.verifyWorktreeRepositoryOwnership",
)(function* (
  canonicalParent: string,
  canonicalChild: string,
  gitOptions?: RunGitOptions,
): Effect.fn.Return<WorktreeOwnershipResult> {
  const [parentInfoRes, childInfoRes, worktreeListRes] = yield* Effect.all([
    runGit(
      canonicalParent,
      [
        "--no-optional-locks",
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
        "--show-toplevel",
      ],
      gitOptions,
    ),
    runGit(
      canonicalChild,
      [
        "--no-optional-locks",
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
        "--show-toplevel",
      ],
      gitOptions,
    ),
    runGit(canonicalParent, ["--no-optional-locks", "worktree", "list", "--porcelain"], gitOptions),
  ]);

  const parentLines = parentInfoRes.stdout.split(/\r?\n/u).filter((line) => line.length > 0);
  if (parentInfoRes.exitCode !== 0 || parentLines.length < 2) {
    return {
      ok: false,
      errorCode: "GIT_ERROR",
      message: `Failed to verify parent Git repository metadata: ${(parentInfoRes.stderr || parentInfoRes.stdout).trim() || "git rev-parse failed"}`,
    };
  }
  const childLines = childInfoRes.stdout.split(/\r?\n/u).filter((line) => line.length > 0);
  if (childInfoRes.exitCode !== 0 || childLines.length < 2) {
    return {
      ok: false,
      errorCode: "GIT_ERROR",
      message: `Failed to verify child worktree Git repository metadata: ${(childInfoRes.stderr || childInfoRes.stdout).trim() || "git rev-parse failed"}`,
    };
  }
  if (worktreeListRes.exitCode !== 0) {
    return {
      ok: false,
      errorCode: "GIT_ERROR",
      message: `Failed to inspect registered Git worktrees: ${(worktreeListRes.stderr || worktreeListRes.stdout).trim() || "git worktree list failed"}`,
    };
  }

  const [parentCommonDir, parentTopLevel, childCommonDir, childTopLevel] = yield* Effect.promise(
    () =>
      Promise.all([
        canonicalizePath(parentLines[0]!),
        canonicalizePath(parentLines[1]!),
        canonicalizePath(childLines[0]!),
        canonicalizePath(childLines[1]!),
      ]),
  );

  if (parentCommonDir !== childCommonDir) {
    return {
      ok: false,
      errorCode: "GIT_ERROR",
      message: `Child worktree "${canonicalChild}" does not share a Git repository with parent checkout "${canonicalParent}".`,
    };
  }
  if (parentTopLevel === childTopLevel) {
    return {
      ok: false,
      errorCode: "SHARED_CHECKOUT",
      message:
        "Child thread shares the parent checkout and has no separate worktree branch to merge.",
    };
  }
  if (canonicalChild !== childTopLevel) {
    return {
      ok: false,
      errorCode: "GIT_ERROR",
      message: `Child worktree path "${canonicalChild}" is not a Git worktree root (expected "${childTopLevel}").`,
    };
  }

  const rawWorktreePaths = worktreeListRes.stdout
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
  const registeredWorktrees = new Set(
    yield* Effect.promise(() => Promise.all(rawWorktreePaths.map((p) => canonicalizePath(p)))),
  );
  if (!registeredWorktrees.has(canonicalChild)) {
    return {
      ok: false,
      errorCode: "GIT_ERROR",
      message: `Child path "${canonicalChild}" is not a registered Git worktree of "${canonicalParent}".`,
    };
  }

  return { ok: true, commonDir: parentCommonDir };
});

interface SymbolicBranchAndHead {
  readonly symbolicRef: string | null;
  readonly branchName: string | null;
  readonly displayBranch: string;
  readonly headSha: string;
}

type SymbolicBranchAndHeadResult =
  | { readonly ok: true; readonly info: SymbolicBranchAndHead }
  | { readonly ok: false; readonly detail: string };

const readSymbolicBranchAndHead = Effect.fn(
  "WorktreeCollectMergeService.readSymbolicBranchAndHead",
)(function* (
  cwd: string,
  gitOptions?: RunGitOptions,
): Effect.fn.Return<SymbolicBranchAndHeadResult> {
  const [symRes, headRes] = yield* Effect.all([
    runGit(cwd, ["--no-optional-locks", "symbolic-ref", "--quiet", "HEAD"], gitOptions),
    runGit(cwd, ["--no-optional-locks", "rev-parse", "--verify", "HEAD^{commit}"], gitOptions),
  ]);
  if (symRes.exitCode !== 0 && symRes.exitCode !== 1) {
    return {
      ok: false,
      detail: `Failed to read symbolic HEAD: ${(symRes.stderr || symRes.stdout).trim() || "git symbolic-ref failed"}`,
    };
  }
  const headSha = headRes.stdout.trim();
  if (headRes.exitCode !== 0 || !GIT_OID_PATTERN.test(headSha)) {
    return {
      ok: false,
      detail: `Failed to resolve HEAD commit: ${(headRes.stderr || headRes.stdout).trim() || "git rev-parse HEAD failed"}`,
    };
  }
  const symbolicRef = symRes.exitCode === 0 ? symRes.stdout.trim() || null : null;
  const branchName =
    symbolicRef !== null && symbolicRef.startsWith("refs/heads/")
      ? symbolicRef.slice("refs/heads/".length)
      : symbolicRef !== null
        ? symbolicRef
        : null;
  return {
    ok: true,
    info: {
      symbolicRef,
      branchName,
      displayBranch: branchName ?? "HEAD",
      headSha,
    },
  };
});

function displayBranchFromSymbolicRef(symbolicRef: string | null, fallback = "HEAD"): string {
  if (symbolicRef === null) {
    return fallback;
  }
  return symbolicRef.startsWith("refs/heads/")
    ? symbolicRef.slice("refs/heads/".length)
    : symbolicRef;
}

function parseCommitAbbrevSha(stdout: string, branchName: string | null): string | null {
  const expectedPrefix = `[${branchName ?? "detached HEAD"} `;
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line.startsWith(expectedPrefix)) continue;
    const closeIdx = line.indexOf("]", expectedPrefix.length);
    if (closeIdx === -1) continue;
    const candidate = line.slice(expectedPrefix.length, closeIdx).trim();
    if (/^[0-9a-f]{4,64}$/iu.test(candidate)) {
      return candidate.toLowerCase();
    }
  }
  return null;
}

interface ReflogEntry {
  readonly sha: string;
  readonly subject: string;
}

const readRecentHeadReflog = Effect.fn("WorktreeCollectMergeService.readRecentHeadReflog")(
  function* (cwd: string, limit: number, gitOptions?: RunGitOptions) {
    const res = yield* runGit(
      cwd,
      ["--no-optional-locks", "log", "-g", "-n", String(limit), "--format=%H%x1f%gs%x1e", "HEAD"],
      gitOptions,
    );
    if (res.exitCode !== 0) {
      return null;
    }
    const entries: Array<ReflogEntry> = [];
    for (const rawRecord of res.stdout.split("\x1e")) {
      const record = rawRecord.replace(/^[\r\n]+/u, "");
      if (record.length === 0) continue;
      const sepIdx = record.indexOf("\x1f");
      if (sepIdx === -1) continue;
      const sha = record.slice(0, sepIdx).trim();
      const subject = record.slice(sepIdx + 1).replace(/[\r\n]+$/u, "");
      if (GIT_OID_PATTERN.test(sha)) {
        entries.push({ sha, subject });
      }
    }
    return entries as ReadonlyArray<ReflogEntry>;
  },
);

async function hashUntrackedEntryForSnapshot(
  canonicalChild: string,
  relPath: string,
): Promise<string> {
  const fullPath = NodePath.resolve(canonicalChild, relPath);
  if (!isPathStrictlyWithin(canonicalChild, fullPath)) {
    return `${relPath}:outside`;
  }
  const entryName = NodePath.basename(fullPath);
  if (entryName.length === 0 || entryName === "." || entryName === "..") {
    return `${relPath}:invalid`;
  }
  const parentReal = await NodeFSP.realpath(NodePath.dirname(fullPath)).catch(() => null);
  if (!parentReal || !isPathWithinOrEqual(canonicalChild, parentReal)) {
    return `${relPath}:outside-parent`;
  }
  const safeEntryPath = NodePath.join(parentReal, entryName);
  if (!isPathStrictlyWithin(canonicalChild, safeEntryPath)) {
    return `${relPath}:outside-entry`;
  }
  const lstat = await NodeFSP.lstat(safeEntryPath).catch(() => null);
  if (!lstat) {
    return `${relPath}:missing`;
  }
  if (lstat.isSymbolicLink()) {
    const linkTarget = await NodeFSP.readlink(safeEntryPath).catch(() => "");
    return `${relPath}:symlink:${linkTarget}`;
  }
  if (!lstat.isFile()) {
    return `${relPath}:mode:${lstat.mode}`;
  }
  const realFilePath = await NodeFSP.realpath(safeEntryPath).catch(() => null);
  if (!realFilePath || !isPathStrictlyWithin(canonicalChild, realFilePath)) {
    return `${relPath}:outside-real`;
  }
  const openFlags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW || 0);
  const handle = await NodeFSP.open(realFilePath, openFlags).catch(() => null);
  if (!handle) {
    return `${relPath}:unreadable:${lstat.size}:${lstat.mtimeMs}`;
  }
  try {
    const fstat = await handle.stat().catch(() => null);
    if (!fstat || !fstat.isFile()) {
      return `${relPath}:nonfile`;
    }
    const readLen = Math.min(fstat.size, MAX_SNAPSHOT_HASH_FILE_BYTES);
    const buf = Buffer.alloc(readLen);
    const { bytesRead } = await handle.read(buf, 0, readLen, 0);
    const digest = NodeCrypto.createHash("sha256").update(buf.subarray(0, bytesRead)).digest("hex");
    return fstat.size > MAX_SNAPSHOT_HASH_FILE_BYTES
      ? `${relPath}:file:${fstat.size}:${fstat.mtimeMs}:${digest}`
      : `${relPath}:file:${fstat.size}:${digest}`;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function statUntrackedEntryForSnapshot(
  canonicalChild: string,
  relPath: string,
): Promise<string> {
  const fullPath = NodePath.resolve(canonicalChild, relPath);
  if (!isPathStrictlyWithin(canonicalChild, fullPath)) {
    return `${relPath}:outside`;
  }
  const entryName = NodePath.basename(fullPath);
  if (entryName.length === 0 || entryName === "." || entryName === "..") {
    return `${relPath}:invalid`;
  }
  const parentReal = await NodeFSP.realpath(NodePath.dirname(fullPath)).catch(() => null);
  if (!parentReal || !isPathWithinOrEqual(canonicalChild, parentReal)) {
    return `${relPath}:outside-parent`;
  }
  const safeEntryPath = NodePath.join(parentReal, entryName);
  if (!isPathStrictlyWithin(canonicalChild, safeEntryPath)) {
    return `${relPath}:outside-entry`;
  }
  const lstat = await NodeFSP.lstat(safeEntryPath).catch(() => null);
  if (!lstat) {
    return `${relPath}:missing`;
  }
  if (lstat.isSymbolicLink()) {
    const linkTarget = await NodeFSP.readlink(safeEntryPath).catch(() => "");
    return `${relPath}:symlink:${linkTarget}`;
  }
  if (!lstat.isFile()) {
    return `${relPath}:mode:${lstat.mode}`;
  }
  return `${relPath}:stat:${lstat.mode}:${lstat.size}:${lstat.mtimeMs}:${lstat.ctimeMs}:${lstat.ino}`;
}

const computeWorktreeSnapshotId = Effect.fn(
  "WorktreeCollectMergeService.computeWorktreeSnapshotId",
)(function* (input: {
  readonly canonicalParent: string;
  readonly parentSymbolicRef: string | null;
  readonly parentHeadSha: string;
  readonly canonicalChild: string;
  readonly childSymbolicRef: string | null;
  readonly childHeadSha: string;
  readonly gitOptions?: RunGitOptions;
}): Effect.fn.Return<string | null> {
  const childDiffHash = NodeCrypto.createHash("sha256");
  const [childStatusRes, childDiffRes, untrackedRes] = yield* Effect.all([
    runGit(input.canonicalChild, DEFENSIVE_STATUS_ARGS, input.gitOptions),
    runGit(
      input.canonicalChild,
      ["--no-optional-locks", "-c", "core.quotepath=false", "diff", "HEAD"],
      {
        ...input.gitOptions,
        onStdoutChunk: (chunk) => {
          childDiffHash.update(chunk);
        },
      },
    ),
    runGit(
      input.canonicalChild,
      [
        "--no-optional-locks",
        "-c",
        "core.quotepath=false",
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
      ],
      input.gitOptions,
    ),
  ]);
  if (childStatusRes.exitCode !== 0 || childDiffRes.exitCode !== 0 || untrackedRes.exitCode !== 0) {
    return null;
  }
  const untrackedFiles = untrackedRes.stdout
    .split("\0")
    .filter((file) => file.length > 0)
    .toSorted();
  const useStatOnly = untrackedFiles.length > MAX_SNAPSHOT_CONTENT_HASH_FILES;
  const untrackedFingerprints = yield* Effect.forEach(
    untrackedFiles,
    (relPath) =>
      Effect.promise(() =>
        useStatOnly
          ? statUntrackedEntryForSnapshot(input.canonicalChild, relPath)
          : hashUntrackedEntryForSnapshot(input.canonicalChild, relPath),
      ),
    { concurrency: SNAPSHOT_FINGERPRINT_CONCURRENCY },
  );
  const hash = NodeCrypto.createHash("sha256");
  hash.update("v1\0");
  hash.update(
    `${input.canonicalParent}\0${input.parentSymbolicRef ?? "(detached)"}\0${input.parentHeadSha}\0`,
  );
  hash.update(
    `${input.canonicalChild}\0${input.childSymbolicRef ?? "(detached)"}\0${input.childHeadSha}\0`,
  );
  hash.update(childStatusRes.stdout);
  hash.update("\0");
  hash.update(childDiffHash.digest("hex"));
  for (const fp of untrackedFingerprints) {
    hash.update("\0");
    hash.update(fp);
  }
  return `snap_${hash.digest("hex").slice(0, 24)}`;
});

export interface CollectAndMergeWorktreeParams<E = never> {
  readonly parentCwd: string;
  readonly childWorktreePath: string;
  readonly childBranch?: string | null | undefined;
  readonly strategy: GitCollectAndMergeStrategy;
  readonly commitMessage?: string | undefined;
  readonly cleanupWorktree?: boolean | undefined;
  readonly maxDiffBytes?: number | undefined;
  readonly gitTimeoutMs?: number | undefined;
  readonly snapshotId?: string | undefined;
  readonly pinnedChildHeadSha?: string | undefined;
  /** Runs under the repo merge lock just before the first write to `parentCwd`; failing aborts. */
  readonly assertTargetWritable?: Effect.Effect<void, E> | undefined;
}

export const collectAndMergeWorktree = Effect.fn(
  "WorktreeCollectMergeService.collectAndMergeWorktree",
)(function* <E = never>(
  params: CollectAndMergeWorktreeParams<E>,
): Effect.fn.Return<GitCollectAndMergeWorktreeResult, NoInfer<E>> {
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
      targetHeadSha: null,
      childHeadSha: null,
      snapshotId: null,
      commitSha: null,
      changedFiles: [],
      insertions: 0,
      deletions: 0,
      diff: "",
      diffTruncated: false,
      conflictFiles: [],
      abortedCleanly: true,
      worktreeCleaned: false,
      branchDeleted: false,
      branchDeleteError: null,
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
      targetHeadSha: null,
      childHeadSha: null,
      snapshotId: null,
      commitSha: null,
      changedFiles: [],
      insertions: 0,
      deletions: 0,
      diff: "",
      diffTruncated: false,
      conflictFiles: [],
      abortedCleanly: true,
      worktreeCleaned: false,
      branchDeleted: false,
      branchDeleteError: null,
      errorCode: "WORKTREE_MISSING" as const,
      message: `Child worktree path does not exist: ${canonicalChild}`,
    };
  }

  const ownership = yield* verifyWorktreeRepositoryOwnership(
    canonicalParent,
    canonicalChild,
    gitOptions,
  );
  if (!ownership.ok) {
    return {
      merged: false,
      strategy: params.strategy,
      targetBranch: "",
      childBranch: params.childBranch ?? "",
      targetHeadSha: null,
      childHeadSha: null,
      snapshotId: null,
      commitSha: null,
      changedFiles: [],
      insertions: 0,
      deletions: 0,
      diff: "",
      diffTruncated: false,
      conflictFiles: [],
      abortedCleanly: true,
      worktreeCleaned: false,
      branchDeleted: false,
      branchDeleteError: null,
      errorCode: ownership.errorCode,
      message: ownership.message,
    };
  }

  const mergeLock = yield* getRepoMergeLock();

  return yield* mergeLock.withLock(
    ownership.commonDir,
    Effect.gen(function* () {
      const [parentRefResult, childRefResult] = yield* Effect.all([
        readSymbolicBranchAndHead(canonicalParent, gitOptions),
        readSymbolicBranchAndHead(canonicalChild, gitOptions),
      ]);
      const targetBranch = parentRefResult.ok ? parentRefResult.info.displayBranch : "HEAD";
      const targetHeadSha = parentRefResult.ok ? parentRefResult.info.headSha : null;
      const parentSymbolicRef = parentRefResult.ok ? parentRefResult.info.symbolicRef : null;
      const requestedChildBranch = params.childBranch?.trim() ?? "";

      if (!childRefResult.ok) {
        return {
          merged: false,
          strategy: params.strategy,
          targetBranch,
          childBranch: requestedChildBranch,
          targetHeadSha,
          childHeadSha: null,
          snapshotId: null,
          commitSha: null,
          changedFiles: [],
          insertions: 0,
          deletions: 0,
          diff: "",
          diffTruncated: false,
          conflictFiles: [],
          abortedCleanly: true,
          worktreeCleaned: false,
          branchDeleted: false,
          branchDeleteError: null,
          errorCode: "GIT_ERROR" as const,
          message: `Failed to resolve child worktree HEAD: ${childRefResult.detail}`,
        };
      }

      const initialChildRef = childRefResult.info;
      const childHeadSha = initialChildRef.headSha;
      const initialChildBranch = initialChildRef.displayBranch;

      if (requestedChildBranch && requestedChildBranch !== "HEAD") {
        if (initialChildRef.branchName === null) {
          return {
            merged: false,
            strategy: params.strategy,
            targetBranch,
            childBranch: initialChildBranch,
            targetHeadSha,
            childHeadSha,
            snapshotId: null,
            commitSha: null,
            changedFiles: [],
            insertions: 0,
            deletions: 0,
            diff: "",
            diffTruncated: false,
            conflictFiles: [],
            abortedCleanly: true,
            worktreeCleaned: false,
            branchDeleted: false,
            branchDeleteError: null,
            errorCode: "GIT_ERROR" as const,
            message: `Child worktree is on detached HEAD (${childHeadSha.slice(0, 8)}), not requested branch "${requestedChildBranch}".`,
          };
        }
        if (initialChildRef.branchName !== requestedChildBranch) {
          return {
            merged: false,
            strategy: params.strategy,
            targetBranch,
            childBranch: initialChildBranch,
            targetHeadSha,
            childHeadSha,
            snapshotId: null,
            commitSha: null,
            changedFiles: [],
            insertions: 0,
            deletions: 0,
            diff: "",
            diffTruncated: false,
            conflictFiles: [],
            abortedCleanly: true,
            worktreeCleaned: false,
            branchDeleted: false,
            branchDeleteError: null,
            errorCode: "GIT_ERROR" as const,
            message: `Child worktree is checked out on branch "${initialChildRef.branchName}", not requested branch "${requestedChildBranch}".`,
          };
        }
        const branchVerifyRes = yield* execGit(canonicalParent, [
          "--no-optional-locks",
          "rev-parse",
          "--verify",
          `refs/heads/${requestedChildBranch}^{commit}`,
        ]);
        if (branchVerifyRes.exitCode !== 0 || branchVerifyRes.stdout.trim() !== childHeadSha) {
          return {
            merged: false,
            strategy: params.strategy,
            targetBranch,
            childBranch: initialChildBranch,
            targetHeadSha,
            childHeadSha,
            snapshotId: null,
            commitSha: null,
            changedFiles: [],
            insertions: 0,
            deletions: 0,
            diff: "",
            diffTruncated: false,
            conflictFiles: [],
            abortedCleanly: true,
            worktreeCleaned: false,
            branchDeleted: false,
            branchDeleteError: null,
            errorCode: "GIT_ERROR" as const,
            message: `Child branch "${requestedChildBranch}" does not match child worktree HEAD (${childHeadSha.slice(0, 8)}).`,
          };
        }
      }

      const readDiffSummaryWithMeta = Effect.fn("WorktreeCollectMergeService.readDiffSummary")(
        function* (baseRef: string, headRef: string, includeWorkingTree: boolean) {
          const mergeBaseRes = yield* execGit(canonicalParent, [
            "--no-optional-locks",
            "merge-base",
            baseRef,
            headRef,
          ]);
          const rangeStart =
            mergeBaseRes.exitCode === 0 && mergeBaseRes.stdout.trim().length > 0
              ? mergeBaseRes.stdout.trim()
              : baseRef;

          const [numstatRes, patchRes] = yield* Effect.all([
            execGit(canonicalParent, [
              "--no-optional-locks",
              "-c",
              "core.quotepath=false",
              "diff",
              "--numstat",
              `${rangeStart}..${headRef}`,
            ]),
            runGit(
              canonicalParent,
              [
                "--no-optional-locks",
                "-c",
                "core.quotepath=false",
                "diff",
                `${rangeStart}..${headRef}`,
              ],
              { ...gitOptions, maxStdoutBytes: maxDiffBytes },
            ),
          ]);

          const committedStats = parseNumstat(numstatRes.stdout);
          const allFiles = new Set<string>();
          let changedFilesTruncated = false;
          let extraChangedFiles = 0;
          const recordChangedFile = (file: string) => {
            if (allFiles.has(file)) return;
            if (allFiles.size < MAX_CHANGED_FILES) {
              allFiles.add(file);
            } else {
              changedFilesTruncated = true;
              extraChangedFiles += 1;
            }
          };
          for (const file of committedStats.files) {
            recordChangedFile(file);
          }

          let insertions = committedStats.insertions;
          let deletions = committedStats.deletions;
          let combinedDiff = patchRes.stdout;
          let streamTruncated = patchRes.stdoutTruncated === true;
          let previewTruncated = streamTruncated;
          let untrackedSkippedForBudget = 0;

          if (includeWorkingTree) {
            const childStatus = yield* execGit(canonicalChild, DEFENSIVE_STATUS_ARGS);
            if (childStatus.exitCode === 0 && childStatus.stdout.length > 0) {
              for (const file of parsePorcelainZPaths(childStatus.stdout, {
                includeUntracked: false,
              })) {
                recordChangedFile(file);
              }
              const wtNumstat = yield* execGit(canonicalChild, [
                "--no-optional-locks",
                "-c",
                "core.quotepath=false",
                "diff",
                "--numstat",
                "HEAD",
              ]);
              const wtParsed = parseNumstat(wtNumstat.stdout);
              insertions += wtParsed.insertions;
              deletions += wtParsed.deletions;

              let remainingBudget = previewTruncated
                ? 0
                : Math.max(0, maxDiffBytes - Buffer.byteLength(combinedDiff, "utf8"));

              if (wtParsed.files.length > 0) {
                if (remainingBudget <= 0) {
                  previewTruncated = true;
                  streamTruncated = true;
                } else {
                  const wtPatch = yield* runGit(
                    canonicalChild,
                    ["--no-optional-locks", "-c", "core.quotepath=false", "diff", "HEAD"],
                    { ...gitOptions, maxStdoutBytes: remainingBudget },
                  );
                  if (wtPatch.stdoutTruncated === true) {
                    streamTruncated = true;
                    previewTruncated = true;
                  }
                  if (wtPatch.stdout.trim().length > 0) {
                    combinedDiff = combinedDiff
                      ? `${combinedDiff}\n# Uncommitted child worktree changes\n${wtPatch.stdout}`
                      : wtPatch.stdout;
                  }
                  remainingBudget = previewTruncated
                    ? 0
                    : Math.max(0, maxDiffBytes - Buffer.byteLength(combinedDiff, "utf8"));
                }
              }

              const untrackedRes = yield* execGit(canonicalChild, [
                "--no-optional-locks",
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
                for (const relPath of untrackedFiles) {
                  recordChangedFile(relPath);
                  if (remainingBudget <= 0) {
                    previewTruncated = true;
                    untrackedSkippedForBudget += 1;
                    continue;
                  }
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
              } else if (untrackedRes.exitCode !== 0) {
                for (const file of parsePorcelainZPaths(childStatus.stdout)) {
                  recordChangedFile(file);
                }
              }
            }
          }

          const bounded = truncateUtf8(combinedDiff, maxDiffBytes);
          const extraNotes: Array<string> = [];
          if (streamTruncated && !bounded.truncated) {
            extraNotes.push(`diff truncated at ${maxDiffBytes} bytes`);
          }
          if (untrackedSkippedForBudget > 0) {
            extraNotes.push(
              `skipped reading ${untrackedSkippedForBudget} additional untracked file(s); line counts are partial`,
            );
          }
          if (changedFilesTruncated) {
            extraNotes.push(
              `changedFiles capped at ${MAX_CHANGED_FILES} of ${allFiles.size + extraChangedFiles} files`,
            );
          }
          const diffText =
            extraNotes.length === 0
              ? bounded.text
              : bounded.text
                ? `${bounded.text}\n... [${extraNotes.join("; ")}]`
                : `... [${extraNotes.join("; ")}]`;

          return {
            summary: {
              changedFiles: Array.from(allFiles),
              insertions,
              deletions,
              diff: diffText,
              diffTruncated: bounded.truncated || previewTruncated,
            },
            statsIncomplete: untrackedSkippedForBudget > 0,
            changedFilesTruncated,
            totalChangedFiles: allFiles.size + extraChangedFiles,
          };
        },
      );

      const readDiffSummary = (baseRef: string, headRef: string, includeWorkingTree: boolean) =>
        readDiffSummaryWithMeta(baseRef, headRef, includeWorkingTree).pipe(
          Effect.map((result) => result.summary),
        );

      const currentSnapshotId =
        targetHeadSha === null
          ? null
          : yield* computeWorktreeSnapshotId({
              canonicalParent,
              parentSymbolicRef,
              parentHeadSha: targetHeadSha,
              canonicalChild,
              childSymbolicRef: initialChildRef.symbolicRef,
              childHeadSha,
              gitOptions,
            });

      if (params.strategy === "diff_only") {
        const { summary, statsIncomplete, changedFilesTruncated, totalChangedFiles } =
          yield* readDiffSummaryWithMeta(targetHeadSha ?? "HEAD", childHeadSha, true);
        const childLabel =
          initialChildRef.branchName ?? `detached HEAD (${childHeadSha.slice(0, 8)})`;
        const fileCountNote = changedFilesTruncated
          ? `${totalChangedFiles} file(s) (showing first ${summary.changedFiles.length})`
          : `${summary.changedFiles.length} file(s)`;
        const statsNote = statsIncomplete ? " (diff truncated; line counts partial)" : "";
        return {
          merged: false,
          strategy: "diff_only" as const,
          targetBranch,
          childBranch: initialChildBranch,
          targetHeadSha,
          childHeadSha,
          snapshotId: currentSnapshotId,
          commitSha: null,
          ...summary,
          conflictFiles: [],
          abortedCleanly: true,
          worktreeCleaned: false,
          branchDeleted: false,
          branchDeleteError: null,
          errorCode: null,
          message:
            summary.changedFiles.length === 0
              ? `No changes between ${targetBranch} and ${childLabel}.`
              : `Collected diff for ${fileCountNote} from ${childLabel}${statsNote}.`,
        };
      }

      if (params.pinnedChildHeadSha && params.pinnedChildHeadSha !== childHeadSha) {
        const summary = yield* readDiffSummary(targetHeadSha ?? "HEAD", childHeadSha, true);
        return {
          merged: false,
          strategy: params.strategy,
          targetBranch,
          childBranch: initialChildBranch,
          targetHeadSha,
          childHeadSha,
          snapshotId: currentSnapshotId,
          commitSha: null,
          ...summary,
          conflictFiles: [],
          abortedCleanly: true,
          worktreeCleaned: false,
          branchDeleted: false,
          branchDeleteError: null,
          errorCode: "GIT_ERROR" as const,
          message: `Child worktree HEAD moved concurrently from ${params.pinnedChildHeadSha.slice(0, 8)} to ${childHeadSha.slice(0, 8)} after eligibility check. Retry once child work settles.`,
        };
      }

      if (params.snapshotId && params.snapshotId !== currentSnapshotId) {
        const freshSummary = yield* readDiffSummary(targetHeadSha ?? "HEAD", childHeadSha, true);
        return {
          merged: false,
          strategy: params.strategy,
          targetBranch,
          childBranch: initialChildBranch,
          targetHeadSha,
          childHeadSha,
          snapshotId: currentSnapshotId,
          commitSha: null,
          ...freshSummary,
          conflictFiles: [],
          abortedCleanly: true,
          worktreeCleaned: false,
          branchDeleted: false,
          branchDeleteError: null,
          errorCode: "SNAPSHOT_STALE" as const,
          message: `Merge preview is stale because ${targetBranch} or ${initialChildBranch} changed since inspection. Review the updated diff and confirm again.`,
        };
      }

      // Guard 1: Capture parent baseline and refuse if dirty or an in-progress git op exists.
      const initialParent = yield* inspectParentState(params.parentCwd, gitOptions);
      if (!initialParent.ok) {
        return {
          merged: false,
          strategy: params.strategy,
          targetBranch,
          childBranch: initialChildBranch,
          targetHeadSha,
          childHeadSha,
          snapshotId: currentSnapshotId,
          commitSha: null,
          changedFiles: [],
          insertions: 0,
          deletions: 0,
          diff: "",
          diffTruncated: false,
          conflictFiles: [],
          abortedCleanly: true,
          worktreeCleaned: false,
          branchDeleted: false,
          branchDeleteError: null,
          errorCode: "GIT_ERROR" as const,
          message: initialParent.detail,
        };
      }
      const parentBaseline = initialParent.snapshot;
      if (parentBaseline.realpath !== canonicalParent) {
        return {
          merged: false,
          strategy: params.strategy,
          targetBranch,
          childBranch: initialChildBranch,
          targetHeadSha,
          childHeadSha,
          snapshotId: currentSnapshotId,
          commitSha: null,
          changedFiles: [],
          insertions: 0,
          deletions: 0,
          diff: "",
          diffTruncated: false,
          conflictFiles: [],
          abortedCleanly: true,
          worktreeCleaned: false,
          branchDeleted: false,
          branchDeleteError: null,
          errorCode: "GIT_ERROR" as const,
          message: `Refused to merge into "${targetBranch}": parent workspace path changed concurrently.`,
        };
      }
      // Reject even same-SHA branch switches that occurred while computing the child snapshot.
      if (
        !parentRefResult.ok ||
        parentBaseline.symbolicBranch !== parentSymbolicRef ||
        parentBaseline.headSha !== targetHeadSha
      ) {
        const refreshedTargetBranch = displayBranchFromSymbolicRef(
          parentBaseline.symbolicBranch,
          parentBaseline.targetBranch,
        );
        const [refreshedSnapshotId, refreshedSummary] = yield* Effect.all([
          computeWorktreeSnapshotId({
            canonicalParent,
            parentSymbolicRef: parentBaseline.symbolicBranch,
            parentHeadSha: parentBaseline.headSha,
            canonicalChild,
            childSymbolicRef: initialChildRef.symbolicRef,
            childHeadSha,
            gitOptions,
          }),
          readDiffSummary(parentBaseline.headSha, childHeadSha, true),
        ]);
        const driftDetail =
          parentBaseline.symbolicBranch !== parentSymbolicRef
            ? `parent target branch changed from ${parentSymbolicRef ?? "detached HEAD"} to ${parentBaseline.symbolicBranch ?? "detached HEAD"}`
            : `parent target HEAD moved from ${targetHeadSha?.slice(0, 8) ?? "unknown"} to ${parentBaseline.headSha.slice(0, 8)}`;
        return {
          merged: false,
          strategy: params.strategy,
          targetBranch: refreshedTargetBranch,
          childBranch: initialChildBranch,
          targetHeadSha: parentBaseline.headSha,
          childHeadSha,
          snapshotId: refreshedSnapshotId,
          commitSha: null,
          ...refreshedSummary,
          conflictFiles: [],
          abortedCleanly: true,
          worktreeCleaned: false,
          branchDeleted: false,
          branchDeleteError: null,
          errorCode: "SNAPSHOT_STALE" as const,
          message: `Merge preview is stale because ${driftDetail} during inspection. Refresh the preview and confirm again.`,
        };
      }
      if (parentBaseline.activeOps.length > 0) {
        const summary = yield* readDiffSummary(parentBaseline.headSha, childHeadSha, true);
        return {
          merged: false,
          strategy: params.strategy,
          targetBranch,
          childBranch: initialChildBranch,
          targetHeadSha: parentBaseline.headSha,
          childHeadSha,
          snapshotId: currentSnapshotId,
          commitSha: null,
          ...summary,
          conflictFiles: [],
          abortedCleanly: true,
          worktreeCleaned: false,
          branchDeleted: false,
          branchDeleteError: null,
          errorCode: "DIRTY_WORKING_TREE" as const,
          message: `Refused to merge into "${targetBranch}": parent repository has an in-progress git operation (${parentBaseline.activeOps.join(", ")}). Finish or abort it first.`,
        };
      }
      if (
        parentBaseline.statusOutput.length > 0 ||
        parentBaseline.cachedDiffOutput.length > 0 ||
        parentBaseline.unmergedOutput.length > 0
      ) {
        const summary = yield* readDiffSummary(parentBaseline.headSha, childHeadSha, true);
        return {
          merged: false,
          strategy: params.strategy,
          targetBranch,
          childBranch: initialChildBranch,
          targetHeadSha: parentBaseline.headSha,
          childHeadSha,
          snapshotId: currentSnapshotId,
          commitSha: null,
          ...summary,
          conflictFiles: [],
          abortedCleanly: true,
          worktreeCleaned: false,
          branchDeleted: false,
          branchDeleteError: null,
          errorCode: "DIRTY_WORKING_TREE" as const,
          message: `Refused to merge into "${targetBranch}": parent working tree has uncommitted changes. Commit or stash them first.`,
        };
      }

      // Step 2: Auto-commit any uncommitted edits inside the child worktree onto its current HEAD.
      const childStatus = yield* execGit(canonicalChild, DEFENSIVE_STATUS_ARGS);
      if (childStatus.exitCode !== 0) {
        return {
          merged: false,
          strategy: params.strategy,
          targetBranch,
          childBranch: initialChildBranch,
          targetHeadSha: parentBaseline.headSha,
          childHeadSha,
          snapshotId: currentSnapshotId,
          commitSha: null,
          changedFiles: [],
          insertions: 0,
          deletions: 0,
          diff: "",
          diffTruncated: false,
          conflictFiles: [],
          abortedCleanly: true,
          worktreeCleaned: false,
          branchDeleted: false,
          branchDeleteError: null,
          errorCode: "GIT_ERROR" as const,
          message: `Failed to inspect child worktree status: ${(childStatus.stderr || childStatus.stdout).trim() || "git status failed"}`,
        };
      }
      const abortOnUnexpectedChildRef = (message: string) => ({
        merged: false,
        strategy: params.strategy,
        targetBranch,
        childBranch: initialChildBranch,
        targetHeadSha: parentBaseline.headSha,
        childHeadSha,
        snapshotId: currentSnapshotId,
        commitSha: null,
        changedFiles: [],
        insertions: 0,
        deletions: 0,
        diff: "",
        diffTruncated: false,
        conflictFiles: [],
        abortedCleanly: true,
        worktreeCleaned: false,
        branchDeleted: false,
        branchDeleteError: null,
        errorCode: "GIT_ERROR" as const,
        message,
      });

      let autoCommitCreated = false;
      let autoCommitAbbrevSha: string | null = null;
      let preCommitHeadReflog: ReadonlyArray<ReflogEntry> | null = null;

      if (childStatus.stdout.length > 0) {
        const preCommitChildRefResult = yield* readSymbolicBranchAndHead(
          canonicalChild,
          gitOptions,
        );
        if (!preCommitChildRefResult.ok) {
          return abortOnUnexpectedChildRef(
            `Failed to verify child worktree HEAD before snapshot: ${preCommitChildRefResult.detail}`,
          );
        }
        if (
          preCommitChildRefResult.info.symbolicRef !== initialChildRef.symbolicRef ||
          preCommitChildRefResult.info.headSha !== childHeadSha
        ) {
          return abortOnUnexpectedChildRef(
            `Refused to snapshot child worktree: child ref changed concurrently from ${initialChildRef.symbolicRef ?? "detached HEAD"} (${childHeadSha.slice(0, 8)}) to ${preCommitChildRefResult.info.symbolicRef ?? "detached HEAD"} (${preCommitChildRefResult.info.headSha.slice(0, 8)}).`,
          );
        }

        preCommitHeadReflog = yield* readRecentHeadReflog(canonicalChild, 2, gitOptions);

        const addRes = yield* execGit(canonicalChild, ["add", "-A"]);
        if (addRes.exitCode !== 0) {
          return {
            merged: false,
            strategy: params.strategy,
            targetBranch,
            childBranch: initialChildBranch,
            targetHeadSha: parentBaseline.headSha,
            childHeadSha,
            snapshotId: currentSnapshotId,
            commitSha: null,
            changedFiles: [],
            insertions: 0,
            deletions: 0,
            diff: "",
            diffTruncated: false,
            conflictFiles: [],
            abortedCleanly: true,
            worktreeCleaned: false,
            branchDeleted: false,
            branchDeleteError: null,
            errorCode: "GIT_ERROR" as const,
            message: `Failed to stage child worktree changes: ${addRes.stderr.trim()}`,
          };
        }
        const autoCommitMsg =
          params.commitMessage?.trim() ||
          `chore(worktree): snapshot changes from ${initialChildRef.branchName ?? "detached-head"}`;
        const commitArgs = yield* gitCommitArgsWithFallbackIdentity(
          canonicalChild,
          autoCommitMsg,
          gitOptions,
        );
        const commitRes = yield* runGit(canonicalChild, commitArgs, {
          ...gitOptions,
          env: {
            ...gitOptions.env,
            GIT_REFLOG_ACTION: undefined,
          },
        });
        if (commitRes.exitCode === 0) {
          autoCommitCreated = true;
          autoCommitAbbrevSha = parseCommitAbbrevSha(commitRes.stdout, initialChildRef.branchName);
        } else if (!/nothing to commit/iu.test(commitRes.stdout + commitRes.stderr)) {
          return {
            merged: false,
            strategy: params.strategy,
            targetBranch,
            childBranch: initialChildBranch,
            targetHeadSha: parentBaseline.headSha,
            childHeadSha,
            snapshotId: currentSnapshotId,
            commitSha: null,
            changedFiles: [],
            insertions: 0,
            deletions: 0,
            diff: "",
            diffTruncated: false,
            conflictFiles: [],
            abortedCleanly: true,
            worktreeCleaned: false,
            branchDeleted: false,
            branchDeleteError: null,
            errorCode: "GIT_ERROR" as const,
            message: `Failed to commit child worktree changes: ${(commitRes.stderr || commitRes.stdout).trim()}`,
          };
        }
      }

      const postSnapshotChildRefResult = yield* readSymbolicBranchAndHead(
        canonicalChild,
        gitOptions,
      );
      if (!postSnapshotChildRefResult.ok) {
        return abortOnUnexpectedChildRef(
          `Failed to verify child worktree HEAD before merge: ${postSnapshotChildRefResult.detail}`,
        );
      }
      const postSnapshotChildRef = postSnapshotChildRefResult.info;

      // Reject post-commit hook branch switches or HEAD rewrites before merging or deleting branches.
      if (postSnapshotChildRef.symbolicRef !== initialChildRef.symbolicRef) {
        return abortOnUnexpectedChildRef(
          `Refused to merge or clean up: child worktree branch changed unexpectedly from ${initialChildRef.symbolicRef ?? "detached HEAD"} to ${postSnapshotChildRef.symbolicRef ?? "detached HEAD"} during snapshot.`,
        );
      }
      if (initialChildRef.symbolicRef !== null) {
        const symbolicTipRes = yield* execGit(canonicalChild, [
          "--no-optional-locks",
          "rev-parse",
          "--verify",
          `${initialChildRef.symbolicRef}^{commit}`,
        ]);
        if (
          symbolicTipRes.exitCode !== 0 ||
          symbolicTipRes.stdout.trim() !== postSnapshotChildRef.headSha
        ) {
          return abortOnUnexpectedChildRef(
            `Refused to merge or clean up: child branch "${initialChildRef.symbolicRef}" no longer matches child HEAD (${postSnapshotChildRef.headSha.slice(0, 8)}).`,
          );
        }
      }
      if (!autoCommitCreated) {
        if (postSnapshotChildRef.headSha !== childHeadSha) {
          return abortOnUnexpectedChildRef(
            `Refused to merge or clean up: child worktree HEAD moved unexpectedly from ${childHeadSha.slice(0, 8)} to ${postSnapshotChildRef.headSha.slice(0, 8)} without creating a snapshot commit.`,
          );
        }
      } else {
        if (postSnapshotChildRef.headSha === childHeadSha) {
          return abortOnUnexpectedChildRef(
            `Refused to merge or clean up: child snapshot commit did not advance HEAD beyond ${childHeadSha.slice(0, 8)}.`,
          );
        }
        if (
          autoCommitAbbrevSha !== null &&
          !postSnapshotChildRef.headSha.toLowerCase().startsWith(autoCommitAbbrevSha)
        ) {
          return abortOnUnexpectedChildRef(
            `Refused to merge or clean up: child HEAD (${postSnapshotChildRef.headSha.slice(0, 8)}) does not match the created snapshot commit (${autoCommitAbbrevSha}).`,
          );
        }
        const [parentsRes, postCommitHeadReflog] = yield* Effect.all([
          execGit(canonicalChild, [
            "--no-optional-locks",
            "rev-list",
            "--parents",
            "-n",
            "1",
            postSnapshotChildRef.headSha,
          ]),
          readRecentHeadReflog(canonicalChild, 2, gitOptions),
        ]);
        const parentTokens = parentsRes.stdout.trim().split(/\s+/u).filter(Boolean);
        if (
          parentsRes.exitCode !== 0 ||
          parentTokens.length !== 2 ||
          parentTokens[0] !== postSnapshotChildRef.headSha ||
          parentTokens[1] !== childHeadSha
        ) {
          return abortOnUnexpectedChildRef(
            `Refused to merge or clean up: child HEAD (${postSnapshotChildRef.headSha.slice(0, 8)}) is not a single snapshot commit on top of ${childHeadSha.slice(0, 8)}.`,
          );
        }
        if (preCommitHeadReflog !== null && postCommitHeadReflog !== null) {
          const reflogUnchanged =
            preCommitHeadReflog.length === postCommitHeadReflog.length &&
            preCommitHeadReflog.every(
              (entry, idx) =>
                postCommitHeadReflog[idx]?.sha === entry.sha &&
                postCommitHeadReflog[idx]?.subject === entry.subject,
            );
          if (!reflogUnchanged) {
            const preTop = preCommitHeadReflog[0];
            const postTop = postCommitHeadReflog[0];
            const postPrev = postCommitHeadReflog[1];
            const singleSnapshotEntry =
              postTop !== undefined &&
              postTop.sha === postSnapshotChildRef.headSha &&
              postTop.subject.startsWith("commit:") &&
              (preTop === undefined
                ? postCommitHeadReflog.length === 1
                : postPrev !== undefined &&
                  postPrev.sha === preTop.sha &&
                  postPrev.subject === preTop.subject);
            if (!singleSnapshotEntry) {
              return abortOnUnexpectedChildRef(
                `Refused to merge or clean up: child worktree HEAD history was modified after snapshot commit (${postSnapshotChildRef.headSha.slice(0, 8)}).`,
              );
            }
          }
        }
      }

      const expectedChildHeadSha = postSnapshotChildRef.headSha;
      const childBranch = initialChildBranch;
      const postSnapshotChildBranch = initialChildRef.branchName;

      // Confirm child has no remaining uncollected files after snapshot (e.g., late hook writes).
      const postSnapshotChildStatus = yield* execGit(canonicalChild, DEFENSIVE_STATUS_ARGS);
      if (postSnapshotChildStatus.exitCode !== 0) {
        return {
          merged: false,
          strategy: params.strategy,
          targetBranch,
          childBranch,
          targetHeadSha: parentBaseline.headSha,
          childHeadSha: expectedChildHeadSha,
          snapshotId: currentSnapshotId,
          commitSha: null,
          changedFiles: [],
          insertions: 0,
          deletions: 0,
          diff: "",
          diffTruncated: false,
          conflictFiles: [],
          abortedCleanly: true,
          worktreeCleaned: false,
          branchDeleted: false,
          branchDeleteError: null,
          errorCode: "GIT_ERROR" as const,
          message: `Failed to verify child worktree cleanliness after snapshot: ${(postSnapshotChildStatus.stderr || postSnapshotChildStatus.stdout).trim() || "git status failed"}`,
        };
      }
      if (postSnapshotChildStatus.stdout.length > 0) {
        const uncollectedPaths = parsePorcelainZPaths(postSnapshotChildStatus.stdout);
        const dirtySummary = yield* readDiffSummary(
          parentBaseline.headSha,
          expectedChildHeadSha,
          true,
        );
        return {
          merged: false,
          strategy: params.strategy,
          targetBranch,
          childBranch,
          targetHeadSha: parentBaseline.headSha,
          childHeadSha: expectedChildHeadSha,
          snapshotId: currentSnapshotId,
          commitSha: null,
          ...dirtySummary,
          conflictFiles: [],
          abortedCleanly: true,
          worktreeCleaned: false,
          branchDeleted: false,
          branchDeleteError: null,
          errorCode: "DIRTY_WORKING_TREE" as const,
          message: `Refused to proceed: child worktree still has uncollected changes after snapshot (${uncollectedPaths.slice(0, 5).join(", ") || "untracked or modified files"}). Worktree was preserved.`,
        };
      }

      // Always force the exact post-snapshot commit SHA through diff, rev-list, and merge/squash.
      const effectiveChildRef = expectedChildHeadSha;
      const childDisplayLabel = postSnapshotChildBranch ?? expectedChildHeadSha.slice(0, 8);
      const summary = yield* readDiffSummary(parentBaseline.headSha, effectiveChildRef, false);

      // Guard 2: Re-verify the full parent baseline after child snapshot and before any parent mutation.
      const preMutationParentCheck = yield* verifyParentBaseline(
        params.parentCwd,
        parentBaseline,
        gitOptions,
      );
      if (!preMutationParentCheck.ok) {
        return {
          merged: false,
          strategy: params.strategy,
          targetBranch,
          childBranch,
          targetHeadSha: parentBaseline.headSha,
          childHeadSha: expectedChildHeadSha,
          snapshotId: currentSnapshotId,
          commitSha: null,
          ...summary,
          conflictFiles: [],
          abortedCleanly: true,
          worktreeCleaned: false,
          branchDeleted: false,
          branchDeleteError: null,
          errorCode: preMutationParentCheck.errorCode,
          message: preMutationParentCheck.message,
        };
      }
      if (params.assertTargetWritable !== undefined) {
        yield* params.assertTargetWritable;
      }

      type CleanupFailureReason = "status_failed" | "dirty" | "head_moved" | "remove_failed" | null;
      const cleanupAfterSuccess = (): Effect.Effect<{
        readonly cleaned: boolean;
        readonly branchDeleted: boolean;
        readonly branchDeleteError: string | null;
        readonly reason: CleanupFailureReason;
        readonly note: string | null;
      }> => {
        if (params.cleanupWorktree !== true) {
          return Effect.succeed({
            cleaned: false,
            branchDeleted: false,
            branchDeleteError: null,
            reason: null,
            note: null,
          });
        }
        return Effect.gen(function* () {
          // Re-verify child worktree did not receive new files or commits after snapshot/merge.
          const postChildStatus = yield* execGit(canonicalChild, DEFENSIVE_STATUS_ARGS);
          if (postChildStatus.exitCode !== 0) {
            return {
              cleaned: false,
              branchDeleted: false,
              branchDeleteError: null,
              reason: "status_failed" as const,
              note: "Worktree was preserved because child worktree status could not be verified before cleanup.",
            };
          }
          if (postChildStatus.stdout.length > 0) {
            return {
              cleaned: false,
              branchDeleted: false,
              branchDeleteError: null,
              reason: "dirty" as const,
              note: "Worktree was preserved because new uncommitted changes appeared in the child worktree after snapshot.",
            };
          }
          const postChildRef = yield* readSymbolicBranchAndHead(canonicalChild, gitOptions);
          if (
            !postChildRef.ok ||
            postChildRef.info.symbolicRef !== initialChildRef.symbolicRef ||
            postChildRef.info.headSha !== expectedChildHeadSha
          ) {
            return {
              cleaned: false,
              branchDeleted: false,
              branchDeleteError: null,
              reason: "head_moved" as const,
              note: "Worktree was preserved because child worktree branch or HEAD changed after snapshot.",
            };
          }
          // Override status.showUntrackedFiles=no so git worktree remove itself also refuses to delete untracked files.
          const removeRes = yield* execGit(canonicalParent, [
            "-c",
            "status.showUntrackedFiles=all",
            "worktree",
            "remove",
            canonicalChild,
          ]);
          if (removeRes.exitCode !== 0) {
            return {
              cleaned: false,
              branchDeleted: false,
              branchDeleteError: null,
              reason: "remove_failed" as const,
              note: `Worktree was preserved because safe removal failed: ${(removeRes.stderr || removeRes.stdout).trim() || "git worktree remove failed"}.`,
            };
          }
          if (postSnapshotChildBranch !== null && postSnapshotChildBranch !== targetBranch) {
            // Confirm the branch still points at the exact merged commit before deleting it.
            const branchTipRes = yield* execGit(canonicalParent, [
              "--no-optional-locks",
              "rev-parse",
              "--verify",
              `refs/heads/${postSnapshotChildBranch}^{commit}`,
            ]);
            const branchTipSha = branchTipRes.exitCode === 0 ? branchTipRes.stdout.trim() : "";
            if (branchTipRes.exitCode !== 0 || branchTipSha !== expectedChildHeadSha) {
              const branchDeleteError =
                branchTipRes.exitCode !== 0
                  ? `Branch "${postSnapshotChildBranch}" could not be verified before deletion: ${(branchTipRes.stderr || branchTipRes.stdout).trim() || "missing ref"}`
                  : `Branch "${postSnapshotChildBranch}" was preserved because it points to ${branchTipSha.slice(0, 8)} instead of merged commit ${expectedChildHeadSha.slice(0, 8)}`;
              return {
                cleaned: true,
                branchDeleted: false,
                branchDeleteError,
                reason: null,
                note: `Worktree was removed, but ${branchDeleteError}.`,
              };
            }
            const branchDelRes = yield* execGit(canonicalParent, [
              "branch",
              "-D",
              postSnapshotChildBranch,
            ]);
            if (branchDelRes.exitCode !== 0) {
              const detail =
                (branchDelRes.stderr || branchDelRes.stdout).trim() ||
                `git branch -D exited with code ${branchDelRes.exitCode}`;
              const branchDeleteError = `Failed to delete branch "${postSnapshotChildBranch}": ${detail}`;
              return {
                cleaned: true,
                branchDeleted: false,
                branchDeleteError,
                reason: null,
                note: `Worktree was removed, but ${branchDeleteError}.`,
              };
            }
            return {
              cleaned: true,
              branchDeleted: true,
              branchDeleteError: null,
              reason: null,
              note: null,
            };
          }
          return {
            cleaned: true,
            branchDeleted: false,
            branchDeleteError: null,
            reason: null,
            note: null,
          };
        });
      };

      const aheadRes = yield* execGit(canonicalParent, [
        "--no-optional-locks",
        "rev-list",
        "--count",
        `${parentBaseline.headSha}..${effectiveChildRef}`,
      ]);
      const aheadRaw = aheadRes.stdout.trim();
      const aheadCount = aheadRaw.length > 0 ? Number(aheadRaw) : Number.NaN;
      if (aheadRes.exitCode !== 0 || !Number.isInteger(aheadCount) || aheadCount < 0) {
        return {
          merged: false,
          strategy: params.strategy,
          targetBranch,
          childBranch,
          targetHeadSha: parentBaseline.headSha,
          childHeadSha: expectedChildHeadSha,
          snapshotId: currentSnapshotId,
          commitSha: null,
          ...summary,
          conflictFiles: [],
          abortedCleanly: true,
          worktreeCleaned: false,
          branchDeleted: false,
          branchDeleteError: null,
          errorCode: "GIT_ERROR" as const,
          message: `Failed to inspect commits ahead of ${targetBranch} for ${childDisplayLabel}: ${(aheadRes.stderr || aheadRes.stdout).trim() || `git rev-list exited with code ${aheadRes.exitCode}`}`,
        };
      }
      if (aheadCount === 0) {
        // Decouple aheadCount === 0 from safe cleanup: re-check child cleanliness before reporting lossless completion.
        const [recheckStatus, recheckRef] = yield* Effect.all([
          execGit(canonicalChild, DEFENSIVE_STATUS_ARGS),
          readSymbolicBranchAndHead(canonicalChild, gitOptions),
        ]);
        if (recheckStatus.exitCode !== 0 || !recheckRef.ok) {
          return {
            merged: false,
            strategy: params.strategy,
            targetBranch,
            childBranch,
            targetHeadSha: parentBaseline.headSha,
            childHeadSha: expectedChildHeadSha,
            snapshotId: currentSnapshotId,
            commitSha: null,
            ...summary,
            conflictFiles: [],
            abortedCleanly: true,
            worktreeCleaned: false,
            branchDeleted: false,
            branchDeleteError: null,
            errorCode: "GIT_ERROR" as const,
            message:
              "Refused to treat child worktree as cleanly merged: failed to verify child worktree cleanliness.",
          };
        }
        if (
          recheckStatus.stdout.length > 0 ||
          recheckRef.info.symbolicRef !== initialChildRef.symbolicRef ||
          recheckRef.info.headSha !== expectedChildHeadSha
        ) {
          return {
            merged: false,
            strategy: params.strategy,
            targetBranch,
            childBranch,
            targetHeadSha: parentBaseline.headSha,
            childHeadSha: expectedChildHeadSha,
            snapshotId: currentSnapshotId,
            commitSha: null,
            ...summary,
            conflictFiles: [],
            abortedCleanly: true,
            worktreeCleaned: false,
            branchDeleted: false,
            branchDeleteError: null,
            errorCode:
              recheckRef.info.symbolicRef !== initialChildRef.symbolicRef
                ? ("GIT_ERROR" as const)
                : ("DIRTY_WORKING_TREE" as const),
            message:
              recheckRef.info.symbolicRef !== initialChildRef.symbolicRef
                ? `Refused to clean up or report lossless merge: child worktree branch changed from ${initialChildRef.symbolicRef ?? "detached HEAD"} to ${recheckRef.info.symbolicRef ?? "detached HEAD"}. Worktree was preserved.`
                : "Refused to clean up or report lossless merge: uncollected changes appeared in the child worktree after snapshot. Worktree was preserved.",
          };
        }
        const cleanup = yield* cleanupAfterSuccess();
        if (
          cleanup.reason === "status_failed" ||
          cleanup.reason === "dirty" ||
          cleanup.reason === "head_moved"
        ) {
          return {
            merged: false,
            strategy: params.strategy,
            targetBranch,
            childBranch,
            targetHeadSha: parentBaseline.headSha,
            childHeadSha: expectedChildHeadSha,
            snapshotId: currentSnapshotId,
            commitSha: null,
            ...summary,
            conflictFiles: [],
            abortedCleanly: true,
            worktreeCleaned: false,
            branchDeleted: false,
            branchDeleteError: null,
            errorCode:
              cleanup.reason === "status_failed"
                ? ("GIT_ERROR" as const)
                : ("DIRTY_WORKING_TREE" as const),
            message:
              cleanup.note ??
              "Worktree was preserved because child worktree state could not be verified clean.",
          };
        }
        const baseMessage = `Branch ${childDisplayLabel} has no new commits ahead of ${targetBranch}.`;
        return {
          merged: true,
          strategy: params.strategy,
          targetBranch,
          childBranch,
          targetHeadSha: parentBaseline.headSha,
          childHeadSha: expectedChildHeadSha,
          snapshotId: currentSnapshotId,
          commitSha: parentBaseline.headSha,
          ...summary,
          conflictFiles: [],
          abortedCleanly: true,
          worktreeCleaned: cleanup.cleaned,
          branchDeleted: cleanup.branchDeleted,
          branchDeleteError: cleanup.branchDeleteError,
          errorCode: null,
          message: cleanup.note ? `${baseMessage} ${cleanup.note}` : baseMessage,
        };
      }

      const mergeMessage =
        params.commitMessage?.trim() ||
        (params.strategy === "squash"
          ? `squash: integrate ${childDisplayLabel} into ${targetBranch}`
          : `merge: integrate ${childDisplayLabel} into ${targetBranch}`);

      const rollbackStatusSuffix = (clean: boolean, label: string) =>
        clean
          ? `${label} cleanly.`
          : `Automatic rollback was skipped or could not be verified clean; parent working tree and index were preserved intact for manual inspection.`;

      // Compute 3-way merge tree purely in Git's object DB so conflicts never dirty parent.
      const postSnapshotFailureMeta = {
        targetHeadSha: parentBaseline.headSha,
        childHeadSha: expectedChildHeadSha,
        snapshotId: currentSnapshotId,
        branchDeleted: false,
        branchDeleteError: null,
      } as const;

      const mergeTree = yield* computeMergeTree(
        canonicalParent,
        parentBaseline.headSha,
        effectiveChildRef,
        gitOptions,
      );
      if (mergeTree.kind === "conflict") {
        const conflictFiles = [...mergeTree.conflictFiles];
        return {
          merged: false,
          strategy: params.strategy,
          targetBranch,
          childBranch,
          ...postSnapshotFailureMeta,
          commitSha: null,
          ...summary,
          conflictFiles,
          abortedCleanly: true,
          worktreeCleaned: false,
          errorCode: "MERGE_CONFLICT" as const,
          message:
            params.strategy === "squash"
              ? `Squash merge conflict in ${conflictFiles.join(", ")}. Parent working tree was untouched.`
              : `Merge conflict in ${conflictFiles.join(", ")}. Parent working tree was untouched.`,
        };
      }
      if (mergeTree.kind === "error") {
        return {
          merged: false,
          strategy: params.strategy,
          targetBranch,
          childBranch,
          ...postSnapshotFailureMeta,
          commitSha: null,
          ...summary,
          conflictFiles: [],
          abortedCleanly: true,
          worktreeCleaned: false,
          errorCode: "GIT_ERROR" as const,
          message: `Failed to compute ${params.strategy} merge tree: ${mergeTree.detail}`,
        };
      }

      const expectedMergedTreeSha = mergeTree.kind === "clean" ? mergeTree.treeSha : null;
      const needsNativeHooks = yield* hasActiveParentHooksOrSigning(
        canonicalParent,
        params.strategy,
        gitOptions,
      );

      let postCommitHookWarning: string | undefined;
      let landedCommitSha: string | null = null;

      if (expectedMergedTreeSha !== null && !needsNativeHooks) {
        // Pure-object atomic commit + CAS update-ref + safe 2-way read-tree sync so parent mutations never swallow concurrent edits.
        let targetCommitSha = parentBaseline.headSha;
        if (
          !(params.strategy === "squash" && expectedMergedTreeSha === parentBaseline.headTreeSha)
        ) {
          const idArgs = yield* gitIdentityPrefixArgs(canonicalParent, gitOptions);
          const commitTreeArgs: Array<string> = [
            ...idArgs,
            "commit-tree",
            expectedMergedTreeSha,
            "-p",
            parentBaseline.headSha,
            ...(params.strategy === "merge" ? ["-p", effectiveChildRef] : []),
            "-m",
            mergeMessage,
          ];
          const commitTreeRes = yield* execGit(canonicalParent, commitTreeArgs);
          const candidateSha = commitTreeRes.stdout.trim();
          if (commitTreeRes.exitCode !== 0 || !GIT_OID_PATTERN.test(candidateSha)) {
            return {
              merged: false,
              strategy: params.strategy,
              targetBranch,
              childBranch,
              ...postSnapshotFailureMeta,
              commitSha: null,
              ...summary,
              conflictFiles: [],
              abortedCleanly: true,
              worktreeCleaned: false,
              errorCode: "GIT_ERROR" as const,
              message: `Failed to create ${params.strategy} commit: ${(commitTreeRes.stderr || commitTreeRes.stdout).trim() || "git commit-tree failed"}`,
            };
          }
          targetCommitSha = candidateSha;
        }

        if (targetCommitSha !== parentBaseline.headSha) {
          const preRefCheck = yield* verifyParentBaseline(
            params.parentCwd,
            parentBaseline,
            gitOptions,
          );
          if (!preRefCheck.ok) {
            return {
              merged: false,
              strategy: params.strategy,
              targetBranch,
              childBranch,
              ...postSnapshotFailureMeta,
              commitSha: null,
              ...summary,
              conflictFiles: [],
              abortedCleanly: true,
              worktreeCleaned: false,
              errorCode: preRefCheck.errorCode,
              message: preRefCheck.message,
            };
          }

          const reflogMsg = `${params.strategy}: ${childDisplayLabel}`;
          const updateRefArgs =
            parentBaseline.symbolicBranch !== null
              ? [
                  "update-ref",
                  "-m",
                  reflogMsg,
                  parentBaseline.symbolicBranch,
                  targetCommitSha,
                  parentBaseline.headSha,
                ]
              : [
                  "update-ref",
                  "--no-deref",
                  "-m",
                  reflogMsg,
                  "HEAD",
                  targetCommitSha,
                  parentBaseline.headSha,
                ];
          const rollbackRef = () => {
            const rollbackArgs =
              parentBaseline.symbolicBranch !== null
                ? [
                    "update-ref",
                    "-m",
                    `${reflogMsg} (rollback)`,
                    parentBaseline.symbolicBranch,
                    parentBaseline.headSha,
                    targetCommitSha,
                  ]
                : [
                    "update-ref",
                    "--no-deref",
                    "-m",
                    `${reflogMsg} (rollback)`,
                    "HEAD",
                    parentBaseline.headSha,
                    targetCommitSha,
                  ];
            return execCleanupGit(canonicalParent, rollbackArgs);
          };

          // Keep ref update, index/worktree sync, and failure rollback in one uninterruptible
          // region so request cancellation cannot leave HEAD advanced with an old index.
          let refUpdated = false;
          let treeSynced = false;
          const refSyncOutcome = yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const updateRefRes = yield* execGit(canonicalParent, updateRefArgs);
              if (updateRefRes.exitCode !== 0) {
                return {
                  ok: false as const,
                  result: {
                    merged: false,
                    strategy: params.strategy,
                    targetBranch,
                    childBranch,
                    ...postSnapshotFailureMeta,
                    commitSha: null,
                    ...summary,
                    conflictFiles: [],
                    abortedCleanly: true,
                    worktreeCleaned: false,
                    errorCode: "GIT_ERROR" as const,
                    message: `Refused to update "${targetBranch}": branch ref changed concurrently (${(updateRefRes.stderr || updateRefRes.stdout).trim() || "git update-ref failed"}).`,
                  },
                };
              }
              refUpdated = true;

              const [postSymRes, postHeadRes] = yield* Effect.all([
                execCleanupGit(canonicalParent, [
                  "--no-optional-locks",
                  "symbolic-ref",
                  "-q",
                  "HEAD",
                ]),
                execCleanupGit(canonicalParent, [
                  "--no-optional-locks",
                  "rev-parse",
                  "--verify",
                  "HEAD^{commit}",
                ]),
              ]);
              const postSym = postSymRes.exitCode === 0 ? postSymRes.stdout.trim() || null : null;
              const postHead = postHeadRes.exitCode === 0 ? postHeadRes.stdout.trim() : "";
              if (postSym !== parentBaseline.symbolicBranch || postHead !== targetCommitSha) {
                const rbRes = yield* rollbackRef();
                refUpdated = false;
                return {
                  ok: false as const,
                  result: {
                    merged: false,
                    strategy: params.strategy,
                    targetBranch,
                    childBranch,
                    ...postSnapshotFailureMeta,
                    commitSha: null,
                    ...summary,
                    conflictFiles: [],
                    abortedCleanly: rbRes.exitCode === 0,
                    worktreeCleaned: false,
                    errorCode: "GIT_ERROR" as const,
                    message: `Aborted parent sync because HEAD changed concurrently after ref update. ${rollbackStatusSuffix(rbRes.exitCode === 0, "Target branch ref was restored")}`,
                  },
                };
              }

              const readTreeRes = yield* execCleanupGit(canonicalParent, [
                "read-tree",
                "-m",
                "-u",
                parentBaseline.headSha,
                targetCommitSha,
              ]);
              if (readTreeRes.exitCode !== 0) {
                const rbRes = yield* rollbackRef();
                refUpdated = false;
                return {
                  ok: false as const,
                  result: {
                    merged: false,
                    strategy: params.strategy,
                    targetBranch,
                    childBranch,
                    ...postSnapshotFailureMeta,
                    commitSha: null,
                    ...summary,
                    conflictFiles: [],
                    abortedCleanly: rbRes.exitCode === 0,
                    worktreeCleaned: false,
                    errorCode: "DIRTY_WORKING_TREE" as const,
                    message: `Aborted parent working tree sync to preserve concurrent local changes: ${(readTreeRes.stderr || readTreeRes.stdout).trim() || "git read-tree failed"}. ${rollbackStatusSuffix(rbRes.exitCode === 0, "Target branch ref was restored")}`,
                  },
                };
              }

              treeSynced = true;
              return { ok: true as const };
            }).pipe(
              Effect.onError(() =>
                refUpdated && !treeSynced ? Effect.ignore(rollbackRef()) : Effect.void,
              ),
            ),
          );
          if (!refSyncOutcome.ok) {
            return refSyncOutcome.result;
          }
        }
        landedCommitSha = targetCommitSha;
      } else {
        // Native git merge/commit path for repositories with active hooks, signing, or legacy git without merge-tree --write-tree.
        const gitStatePaths = yield* resolveGitPaths(
          canonicalParent,
          ["MERGE_HEAD", "SQUASH_MSG"],
          cleanupGitOptions,
        );
        const mergeHeadPath = gitStatePaths?.get("MERGE_HEAD") ?? null;
        const squashMsgPath = gitStatePaths?.get("SQUASH_MSG") ?? null;

        const pathExists = (targetPath: string | null) =>
          targetPath === null
            ? Effect.succeed(false)
            : Effect.promise(() =>
                NodeFSP.lstat(targetPath)
                  .then(() => true)
                  .catch(() => false),
              );

        const [hadMergeHeadBefore, hadSquashMsgBefore] = yield* Effect.all([
          pathExists(mergeHeadPath),
          pathExists(squashMsgPath),
        ]);
        if (hadMergeHeadBefore || hadSquashMsgBefore) {
          return {
            merged: false,
            strategy: params.strategy,
            targetBranch,
            childBranch,
            ...postSnapshotFailureMeta,
            commitSha: null,
            ...summary,
            conflictFiles: [],
            abortedCleanly: true,
            worktreeCleaned: false,
            errorCode: "DIRTY_WORKING_TREE" as const,
            message: `Refused to merge into "${targetBranch}": parent repository already has ${hadMergeHeadBefore ? "MERGE_HEAD" : "SQUASH_MSG"} present.`,
          };
        }

        const removeOwnedSquashMsg = Effect.fn("WorktreeCollectMergeService.removeOwnedSquashMsg")(
          function* () {
            if (squashMsgPath === null || hadSquashMsgBefore) {
              return;
            }
            yield* Effect.promise(() =>
              NodeFSP.rm(squashMsgPath, { force: true }).catch(() => undefined),
            );
          },
        );

        const readConflictFiles = () =>
          execCleanupGit(canonicalParent, [
            "--no-optional-locks",
            "-c",
            "core.quotepath=false",
            "diff",
            "--name-only",
            "--diff-filter=U",
          ]).pipe(
            Effect.map((res) =>
              res.stdout
                .split(/\r?\n/u)
                .map((line) => line.trim())
                .filter(Boolean),
            ),
          );

        const abortOwnedMerge = Effect.fn("WorktreeCollectMergeService.abortOwnedMerge")(
          function* () {
            const [conflictFiles, inProgress, symRes, headRes, untrackedRes, unstagedRes] =
              yield* Effect.all([
                readConflictFiles(),
                detectInProgressGitOperations(canonicalParent, cleanupGitOptions),
                execCleanupGit(canonicalParent, [
                  "--no-optional-locks",
                  "symbolic-ref",
                  "-q",
                  "HEAD",
                ]),
                execCleanupGit(canonicalParent, [
                  "--no-optional-locks",
                  "rev-parse",
                  "--verify",
                  "HEAD^{commit}",
                ]),
                execCleanupGit(canonicalParent, [
                  "--no-optional-locks",
                  "-c",
                  "core.quotepath=false",
                  "ls-files",
                  "--others",
                  "--exclude-standard",
                  "-z",
                ]),
                execCleanupGit(canonicalParent, [
                  "--no-optional-locks",
                  "-c",
                  "core.quotepath=false",
                  "diff",
                  "--raw",
                  "-z",
                ]),
              ]);

            const currentSym = symRes.exitCode === 0 ? symRes.stdout.trim() || null : null;
            const currentHead = headRes.exitCode === 0 ? headRes.stdout.trim() : "";
            const mergeHeadContent =
              mergeHeadPath === null
                ? null
                : yield* Effect.promise(() =>
                    NodeFSP.readFile(mergeHeadPath, "utf8").catch(() => null),
                  );
            const mergeHeadFirstLine = mergeHeadContent?.split(/\r?\n/u)[0]?.trim() ?? "";

            const exclusivelyOwnedMergeHead =
              inProgress.ok &&
              inProgress.activeOps.length === 1 &&
              inProgress.activeOps[0] === "MERGE_HEAD" &&
              mergeHeadFirstLine === expectedChildHeadSha &&
              currentHead === parentBaseline.headSha &&
              currentSym === parentBaseline.symbolicBranch &&
              untrackedRes.exitCode === 0 &&
              untrackedRes.stdout.length === 0;

            let safeToAbort = false;
            if (exclusivelyOwnedMergeHead) {
              if (expectedMergedTreeSha !== null) {
                const indexTreeRes = yield* execCleanupGit(canonicalParent, [
                  "--no-optional-locks",
                  "write-tree",
                ]);
                safeToAbort =
                  indexTreeRes.exitCode === 0 &&
                  indexTreeRes.stdout.trim() === expectedMergedTreeSha &&
                  unstagedRes.exitCode === 0 &&
                  unstagedRes.stdout.length === 0;
              } else {
                safeToAbort = conflictFiles.length > 0;
              }
            }

            if (!safeToAbort) {
              return { conflictFiles, abortedCleanly: false };
            }

            const abortRes = yield* execCleanupGit(canonicalParent, ["merge", "--abort"]);
            if (abortRes.exitCode !== 0) {
              return { conflictFiles, abortedCleanly: false };
            }
            const verified = yield* verifyParentBaseline(
              params.parentCwd,
              parentBaseline,
              cleanupGitOptions,
            );
            return { conflictFiles, abortedCleanly: verified.ok };
          },
        );

        const abortOwnedSquash = Effect.fn("WorktreeCollectMergeService.abortOwnedSquash")(
          function* (expectedIndexTree: string | null, allowConflictFallback: boolean) {
            const [
              conflictFiles,
              hasSquashMsgNow,
              inProgress,
              symRes,
              headRes,
              untrackedRes,
              unstagedRes,
            ] = yield* Effect.all([
              readConflictFiles(),
              pathExists(squashMsgPath),
              detectInProgressGitOperations(canonicalParent, cleanupGitOptions),
              execCleanupGit(canonicalParent, [
                "--no-optional-locks",
                "symbolic-ref",
                "-q",
                "HEAD",
              ]),
              execCleanupGit(canonicalParent, [
                "--no-optional-locks",
                "rev-parse",
                "--verify",
                "HEAD^{commit}",
              ]),
              execCleanupGit(canonicalParent, [
                "--no-optional-locks",
                "-c",
                "core.quotepath=false",
                "ls-files",
                "--others",
                "--exclude-standard",
                "-z",
              ]),
              execCleanupGit(canonicalParent, [
                "--no-optional-locks",
                "-c",
                "core.quotepath=false",
                "diff",
                "--raw",
                "-z",
              ]),
            ]);

            const currentSym = symRes.exitCode === 0 ? symRes.stdout.trim() || null : null;
            const currentHead = headRes.exitCode === 0 ? headRes.stdout.trim() : "";
            const ownsSquashState =
              hasSquashMsgNow &&
              !hadSquashMsgBefore &&
              inProgress.ok &&
              inProgress.activeOps.length === 0 &&
              currentHead === parentBaseline.headSha &&
              currentSym === parentBaseline.symbolicBranch &&
              untrackedRes.exitCode === 0 &&
              untrackedRes.stdout.length === 0;

            if (!ownsSquashState) {
              return { conflictFiles, abortedCleanly: false };
            }

            if (expectedIndexTree !== null) {
              const indexTreeRes = yield* execCleanupGit(canonicalParent, [
                "--no-optional-locks",
                "write-tree",
              ]);
              if (
                indexTreeRes.exitCode !== 0 ||
                indexTreeRes.stdout.trim() !== expectedIndexTree ||
                unstagedRes.exitCode !== 0 ||
                unstagedRes.stdout.length > 0
              ) {
                return { conflictFiles, abortedCleanly: false };
              }
              const rollbackRes = yield* execCleanupGit(canonicalParent, [
                "read-tree",
                "-m",
                "-u",
                expectedIndexTree,
                parentBaseline.headSha,
              ]);
              if (rollbackRes.exitCode !== 0) {
                return { conflictFiles, abortedCleanly: false };
              }
              yield* removeOwnedSquashMsg();
              const verified = yield* verifyParentBaseline(
                params.parentCwd,
                parentBaseline,
                cleanupGitOptions,
              );
              return { conflictFiles, abortedCleanly: verified.ok };
            }

            if (allowConflictFallback && conflictFiles.length > 0) {
              const resetRes = yield* execCleanupGit(canonicalParent, [
                "read-tree",
                "--reset",
                "-u",
                parentBaseline.headSha,
              ]);
              if (resetRes.exitCode !== 0) {
                return { conflictFiles, abortedCleanly: false };
              }
              yield* removeOwnedSquashMsg();
              const verified = yield* verifyParentBaseline(
                params.parentCwd,
                parentBaseline,
                cleanupGitOptions,
              );
              return { conflictFiles, abortedCleanly: verified.ok };
            }

            return { conflictFiles, abortedCleanly: false };
          },
        );

        if (params.strategy === "merge") {
          const idArgs = yield* gitIdentityPrefixArgs(canonicalParent, gitOptions);
          const mergeRes = yield* execGit(canonicalParent, [
            ...idArgs,
            "merge",
            "--no-ff",
            "--no-edit",
            "-m",
            mergeMessage,
            expectedChildHeadSha,
          ]);
          if (mergeRes.exitCode !== 0) {
            // A slow post-merge hook can fail/time out AFTER git already advanced HEAD.
            const [postHeadRes, parent1Res, parent2Res] = yield* Effect.all([
              execCleanupGit(canonicalParent, [
                "--no-optional-locks",
                "rev-parse",
                "--verify",
                "HEAD^{commit}",
              ]),
              execCleanupGit(canonicalParent, [
                "--no-optional-locks",
                "rev-parse",
                "--verify",
                "HEAD^1^{commit}",
              ]),
              execCleanupGit(canonicalParent, [
                "--no-optional-locks",
                "rev-parse",
                "--verify",
                "HEAD^2^{commit}",
              ]),
            ]);
            const postHead = postHeadRes.exitCode === 0 ? postHeadRes.stdout.trim() : "";
            const landedBeforeHookExit =
              GIT_OID_PATTERN.test(postHead) &&
              postHead !== parentBaseline.headSha &&
              parent1Res.exitCode === 0 &&
              parent1Res.stdout.trim() === parentBaseline.headSha &&
              parent2Res.exitCode === 0 &&
              parent2Res.stdout.trim() === expectedChildHeadSha;
            if (landedBeforeHookExit) {
              landedCommitSha = postHead;
              postCommitHookWarning = `Note: git merge committed to HEAD, but a post-merge hook exited with code ${mergeRes.exitCode} (${(mergeRes.stderr || mergeRes.stdout).trim() || "timed out"}).`;
            } else {
              const { conflictFiles, abortedCleanly } = yield* abortOwnedMerge();
              const isConflict = conflictFiles.length > 0;
              const detail = (mergeRes.stderr || mergeRes.stdout).trim();
              return {
                merged: false,
                strategy: "merge" as const,
                targetBranch,
                childBranch,
                ...postSnapshotFailureMeta,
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
          const squashRes = yield* execGit(canonicalParent, [
            "merge",
            "--squash",
            effectiveChildRef,
          ]);
          if (squashRes.exitCode !== 0) {
            const { conflictFiles, abortedCleanly } = yield* abortOwnedSquash(
              null,
              expectedMergedTreeSha === null,
            );
            const isConflict = conflictFiles.length > 0;
            const detail = (squashRes.stderr || squashRes.stdout).trim();
            return {
              merged: false,
              strategy: "squash" as const,
              targetBranch,
              childBranch,
              ...postSnapshotFailureMeta,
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

          // Verify index & working tree before committing so concurrent parent edits are never swept into squash.
          const [
            preCommitInProgress,
            preCommitSymRes,
            preCommitHeadRes,
            preCommitTreeRes,
            preCommitUnstagedRes,
            preCommitUntrackedRes,
          ] = yield* Effect.all([
            detectInProgressGitOperations(canonicalParent, cleanupGitOptions),
            execCleanupGit(canonicalParent, ["--no-optional-locks", "symbolic-ref", "-q", "HEAD"]),
            execCleanupGit(canonicalParent, [
              "--no-optional-locks",
              "rev-parse",
              "--verify",
              "HEAD^{commit}",
            ]),
            execCleanupGit(canonicalParent, ["--no-optional-locks", "write-tree"]),
            execCleanupGit(canonicalParent, [
              "--no-optional-locks",
              "-c",
              "core.quotepath=false",
              "diff",
              "--raw",
              "-z",
            ]),
            execCleanupGit(canonicalParent, [
              "--no-optional-locks",
              "-c",
              "core.quotepath=false",
              "ls-files",
              "--others",
              "--exclude-standard",
              "-z",
            ]),
          ]);

          const preCommitSym =
            preCommitSymRes.exitCode === 0 ? preCommitSymRes.stdout.trim() || null : null;
          const preCommitHead =
            preCommitHeadRes.exitCode === 0 ? preCommitHeadRes.stdout.trim() : "";
          const preCommitIndexTree =
            preCommitTreeRes.exitCode === 0 ? preCommitTreeRes.stdout.trim() : "";
          const indexMatchesExpected =
            GIT_OID_PATTERN.test(preCommitIndexTree) &&
            (expectedMergedTreeSha === null || preCommitIndexTree === expectedMergedTreeSha);
          const preCommitClean =
            preCommitInProgress.ok &&
            preCommitInProgress.activeOps.length === 0 &&
            preCommitSym === parentBaseline.symbolicBranch &&
            preCommitHead === parentBaseline.headSha &&
            indexMatchesExpected &&
            preCommitUnstagedRes.exitCode === 0 &&
            preCommitUnstagedRes.stdout.length === 0 &&
            preCommitUntrackedRes.exitCode === 0 &&
            preCommitUntrackedRes.stdout.length === 0;

          if (!preCommitClean) {
            return {
              merged: false,
              strategy: "squash" as const,
              targetBranch,
              childBranch,
              ...postSnapshotFailureMeta,
              commitSha: null,
              ...summary,
              conflictFiles: [],
              abortedCleanly: false,
              worktreeCleaned: false,
              errorCode: "DIRTY_WORKING_TREE" as const,
              message:
                "Aborted squash commit because parent working tree, index, or HEAD changed concurrently after staging squash changes. Parent state was preserved intact.",
            };
          }

          if (preCommitIndexTree === parentBaseline.headTreeSha) {
            yield* removeOwnedSquashMsg();
            landedCommitSha = parentBaseline.headSha;
          } else {
            const commitArgs = yield* gitCommitArgsWithFallbackIdentity(
              canonicalParent,
              mergeMessage,
              gitOptions,
            );
            // Copy first, verify write-tree on the copy, then commit with that exact copy so concurrent `git add` is never swallowed.
            const isolatedCommit = yield* runGitWithIsolatedIndexCopy(
              canonicalParent,
              preCommitIndexTree,
              commitArgs,
              gitOptions,
            );
            if (isolatedCommit.kind === "dirty_index") {
              return {
                merged: false,
                strategy: "squash" as const,
                targetBranch,
                childBranch,
                ...postSnapshotFailureMeta,
                commitSha: null,
                ...summary,
                conflictFiles: [],
                abortedCleanly: false,
                worktreeCleaned: false,
                errorCode: "DIRTY_WORKING_TREE" as const,
                message:
                  "Aborted squash commit because parent working tree, index, or HEAD changed concurrently after staging squash changes. Parent state was preserved intact.",
              };
            }
            const commitRes = isolatedCommit.result;
            const syncIndexAfterHookCommit = Effect.fn(
              "WorktreeCollectMergeService.syncIndexAfterHookCommit",
            )(function* (committedSha: string) {
              const committedTreeRes = yield* execCleanupGit(canonicalParent, [
                "--no-optional-locks",
                "rev-parse",
                "--verify",
                `${committedSha}^{tree}`,
              ]);
              const committedTree =
                committedTreeRes.exitCode === 0 ? committedTreeRes.stdout.trim() : "";
              if (GIT_OID_PATTERN.test(committedTree) && committedTree !== preCommitIndexTree) {
                yield* execCleanupGit(canonicalParent, [
                  "read-tree",
                  "-m",
                  "-i",
                  preCommitIndexTree,
                  committedSha,
                ]);
              }
              yield* removeOwnedSquashMsg();
            });

            if (
              commitRes.exitCode !== 0 &&
              !/nothing to commit/iu.test(commitRes.stdout + commitRes.stderr)
            ) {
              // A slow post-commit hook can fail/time out AFTER git already created the squash commit.
              const [postHeadRes, postParent1Res] = yield* Effect.all([
                execCleanupGit(canonicalParent, [
                  "--no-optional-locks",
                  "rev-parse",
                  "--verify",
                  "HEAD^{commit}",
                ]),
                execCleanupGit(canonicalParent, [
                  "--no-optional-locks",
                  "rev-parse",
                  "--verify",
                  "HEAD^1^{commit}",
                ]),
              ]);
              const postHead = postHeadRes.exitCode === 0 ? postHeadRes.stdout.trim() : "";
              if (
                GIT_OID_PATTERN.test(postHead) &&
                postHead !== parentBaseline.headSha &&
                postParent1Res.exitCode === 0 &&
                postParent1Res.stdout.trim() === parentBaseline.headSha
              ) {
                landedCommitSha = postHead;
                yield* syncIndexAfterHookCommit(postHead);
                postCommitHookWarning = `Note: squash commit landed on HEAD, but a post-commit hook exited with code ${commitRes.exitCode} (${(commitRes.stderr || commitRes.stdout).trim() || "timed out"}).`;
              } else {
                const { conflictFiles, abortedCleanly } = yield* abortOwnedSquash(
                  preCommitIndexTree,
                  false,
                );
                const detail = (commitRes.stderr || commitRes.stdout).trim();
                return {
                  merged: false,
                  strategy: "squash" as const,
                  targetBranch,
                  childBranch,
                  ...postSnapshotFailureMeta,
                  commitSha: null,
                  ...summary,
                  conflictFiles,
                  abortedCleanly,
                  worktreeCleaned: false,
                  errorCode: "GIT_ERROR" as const,
                  message: `Squash commit failed (${rollbackStatusSuffix(abortedCleanly, "rolled back")}): ${detail}`,
                };
              }
            } else {
              const postHeadRes = yield* execCleanupGit(canonicalParent, [
                "--no-optional-locks",
                "rev-parse",
                "--verify",
                "HEAD^{commit}",
              ]);
              const postHead = postHeadRes.exitCode === 0 ? postHeadRes.stdout.trim() : "";
              if (GIT_OID_PATTERN.test(postHead) && postHead !== parentBaseline.headSha) {
                landedCommitSha = postHead;
                yield* syncIndexAfterHookCommit(postHead);
              } else {
                yield* removeOwnedSquashMsg();
              }
            }
          }
        }
      }

      const newHeadRes =
        landedCommitSha !== null
          ? null
          : yield* execCleanupGit(canonicalParent, [
              "--no-optional-locks",
              "rev-parse",
              "--verify",
              "HEAD^{commit}",
            ]);
      const commitSha =
        landedCommitSha ??
        (newHeadRes !== null && newHeadRes.exitCode === 0
          ? newHeadRes.stdout.trim() || null
          : null);
      const cleanup = yield* cleanupAfterSuccess();
      const baseMessage = `Integrated ${childDisplayLabel} into ${targetBranch} via ${params.strategy}${commitSha ? ` (${commitSha.slice(0, 8)})` : ""}.`;
      const messageParts = [baseMessage, postCommitHookWarning, cleanup.note].filter(
        (part): part is string => Boolean(part),
      );

      return {
        merged: true,
        strategy: params.strategy,
        targetBranch,
        childBranch,
        targetHeadSha: commitSha ?? parentBaseline.headSha,
        childHeadSha: expectedChildHeadSha,
        snapshotId: currentSnapshotId,
        commitSha,
        ...summary,
        conflictFiles: [],
        abortedCleanly: true,
        worktreeCleaned: cleanup.cleaned,
        branchDeleted: cleanup.branchDeleted,
        branchDeleteError: cleanup.branchDeleteError,
        errorCode: null,
        message: messageParts.join(" "),
      };
    }),
  );
});

export const __testing = {
  activeMergeLockKeys: Effect.flatMap(getRepoMergeLock(), (lock) => lock.activeKeys),
  runGit,
  MAX_CHANGED_FILES,
};
