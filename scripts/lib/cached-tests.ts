// @effect-diagnostics nodeBuiltinImport:off - Vite loads this before dependency installation and service initialization.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

interface CachedTestTask {
  command: string;
  cwd?: string;
  dependsOn?: Array<string>;
  cache:
    | false
    | {
        input: Array<string | { auto: true }>;
        output: Array<string>;
      };
}

interface TaskRunSummary {
  tasks: Array<{
    task_name: string;
    command: string;
    result: { CacheHit?: { source: string; saved_duration_ms: number } };
  }>;
}

// vp keeps one last-summary.json per cache, rewritten by every `vp run`, so a run is
// recognized by an uncached task that every test depends on and that carries its id.
const runTask = "test-cache:run";
const runCommand = (run: string) => `node -e "" ${run}`;

export function readRunSummary(cacheRoot: string, run: string): TaskRunSummary | undefined {
  try {
    for (const entry of NodeFS.readdirSync(cacheRoot)) {
      try {
        const summary: TaskRunSummary = JSON.parse(
          NodeFS.readFileSync(NodePath.join(cacheRoot, entry, "last-summary.json"), "utf8"),
        );
        if (summary.tasks.some((task) => task.command === runCommand(run))) return summary;
      } catch {
        continue;
      }
    }
  } catch {
    return undefined;
  }
}

// Plain relative test paths need no quoting on POSIX shells, Windows cmd.exe, or Vite Task's parser.
const SAFE_UNQUOTED_ARG = /^[A-Za-z0-9._/@:+-]+$/;

function formatTaskArg(filePath: string, platform: NodeJS.Platform): string {
  const normalized = filePath.replaceAll("\\", "/");
  if (/[\0\r\n]/.test(normalized)) {
    throw new Error(`Invalid test path containing control characters: ${JSON.stringify(filePath)}`);
  }
  if (SAFE_UNQUOTED_ARG.test(normalized)) {
    return normalized;
  }
  // Vite+ run.tasks takes a command string (arrays mean sequential `&&` commands, not argv).
  // Windows cmd.exe treats single quotes literally, so quote special Windows paths with double quotes.
  if (platform === "win32") {
    return `"${normalized.replaceAll('"', '\\"')}"`;
  }
  return `'${normalized.replaceAll("'", "'\\''")}'`;
}

export function matchesTestPath(file: string, filters: Array<string>) {
  const normalizedFile = file.replaceAll("\\", "/");
  return (
    filters.length === 0 ||
    filters.some((rawFilter) => {
      const filter = rawFilter.replaceAll("\\", "/");
      return filter === "" || normalizedFile === filter || normalizedFile.startsWith(`${filter}/`);
    })
  );
}

export function cachedTestTasks(
  raw: string | undefined,
  root = NodePath.resolve(import.meta.dirname, "../.."),
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Vite loads this config helper outside an Effect runtime; tests pass the platform explicitly.
  platform: NodeJS.Platform = process.platform,
): Record<string, CachedTestTask> {
  if (!raw) return {};
  const request: unknown = JSON.parse(raw);
  if (
    typeof request !== "object" ||
    request === null ||
    !("files" in request) ||
    !Array.isArray(request.files) ||
    !("groupSize" in request) ||
    typeof request.groupSize !== "number" ||
    !Number.isSafeInteger(request.groupSize) ||
    request.groupSize < 1 ||
    !("run" in request) ||
    typeof request.run !== "string" ||
    !/^[\w-]+$/.test(request.run)
  ) {
    throw new Error("Invalid cached test request");
  }
  const rawUncached = "uncached" in request ? request.uncached : [];
  if (!Array.isArray(rawUncached) || !rawUncached.every((file) => typeof file === "string")) {
    throw new Error("Invalid uncached test files");
  }
  const uncached = new Set(rawUncached.map((file) => file.replaceAll("\\", "/")));
  const files: Array<string> = [];
  for (const file of request.files) {
    if (
      typeof file !== "string" ||
      NodePath.isAbsolute(file) ||
      file.split(/[\\/]/).includes("..") ||
      !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)
    ) {
      throw new Error("Cached tests must be test files inside the checkout");
    }
    files.push(file.replaceAll("\\", "/"));
  }
  const tasks: Record<string, CachedTestTask> = {};
  const sorted = [...new Set(files)].sort();
  const packages = new Map<string, Array<string>>();
  for (const file of sorted) {
    let directory = NodePath.dirname(NodePath.join(root, file));
    while (directory !== root && !NodeFS.existsSync(NodePath.join(directory, "package.json"))) {
      directory = NodePath.dirname(directory);
    }
    const entries = packages.get(directory) ?? [];
    entries.push(file);
    packages.set(directory, entries);
  }
  for (const [directory, entries] of packages) {
    const manifest: unknown = JSON.parse(
      NodeFS.readFileSync(NodePath.join(directory, "package.json"), "utf8"),
    );
    const command =
      directory !== root &&
      typeof manifest === "object" &&
      manifest !== null &&
      "scripts" in manifest &&
      typeof manifest.scripts === "object" &&
      manifest.scripts !== null &&
      "test" in manifest.scripts &&
      typeof manifest.scripts.test === "string"
        ? manifest.scripts.test
        : "vp test run";
    if (!command.startsWith("vp test run")) {
      throw new Error(`Unsupported test command in ${directory}`);
    }
    const cacheable = entries.filter((file) => !uncached.has(file));
    const groups: Array<Array<string>> = [];
    for (let index = 0; index < cacheable.length; index += request.groupSize) {
      groups.push(cacheable.slice(index, index + request.groupSize));
    }
    groups.push(...entries.filter((file) => uncached.has(file)).map((file) => [file]));
    for (const group of groups) {
      const key = NodeCrypto.createHash("sha256").update(group.join("\0")).digest("hex");
      const formattedArgs = group
        .map((file) =>
          formatTaskArg(NodePath.relative(directory, NodePath.join(root, file)), platform),
        )
        .join(" ");
      tasks[`test-cache:${key}`] = {
        dependsOn: [runTask],
        command: `${command} ${formattedArgs}`,
        ...(directory === root
          ? {}
          : { cwd: NodePath.relative(root, directory).replaceAll("\\", "/") }),
        cache: uncached.has(group[0]!)
          ? false
          : {
              // Vitest reads and rewrites these caches while running otherwise unchanged tests.
              input: [
                { auto: true },
                "!**/node_modules/.vite/**",
                "!**/node_modules/.vitest-cache/**",
              ],
              output: [],
            },
      };
    }
  }
  return {
    ...tasks,
    [runTask]: { command: runCommand(request.run), cache: false },
    "test-cache": { command: 'node -e ""', dependsOn: Object.keys(tasks), cache: false },
  };
}
