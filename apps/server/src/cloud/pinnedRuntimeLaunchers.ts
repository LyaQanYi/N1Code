import {
  CLI_COMMAND_NAME,
  CLI_WINDOWS_SHIM_NAME,
  cliExecutableName,
} from "@n1code/shared/cliRelease";
import * as HostProcess from "@n1code/shared/HostProcess";
import { resolveCommandPath } from "@n1code/shared/shell";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

export const PINNED_RUNTIME_DIR = "runtime";
/**
 * One launcher path per line, appended by the install scripts and by updates/prunes that find a
 * launcher on PATH. A service does not see the installer's `T3CODE_INSTALL_BIN_DIR` or the
 * interactive PATH, so this is how it finds custom ones.
 */
const PINNED_RUNTIME_LAUNCHERS_FILE = "launchers";

/** Launcher command names managed for an N1 home (includes legacy `t3` links only when pointing into this home). */
const MANAGED_POSIX_LAUNCHER_NAMES = [CLI_COMMAND_NAME, "t3"] as const;
const MANAGED_WINDOWS_LAUNCHER_NAMES = [CLI_WINDOWS_SHIM_NAME, "t3.cmd"] as const;

/** Public CLI command names checked during `n1 install` shadowing/presence checks. */
const INSTALL_POSIX_LAUNCHER_NAMES = [CLI_COMMAND_NAME] as const;
const INSTALL_WINDOWS_LAUNCHER_NAMES = [CLI_WINDOWS_SHIM_NAME, "n1.exe"] as const;

export interface PinnedRuntimePaths {
  readonly versionDir: string;
  readonly entryPath: string;
  readonly sentinelPath: string;
}

export function pinnedRuntimeVersionsDir(path: Path.Path, baseDir: string): string {
  return path.join(baseDir, PINNED_RUNTIME_DIR, "versions");
}

export function pinnedRuntimePaths(
  path: Path.Path,
  baseDir: string,
  version: string,
  platform: NodeJS.Platform,
): PinnedRuntimePaths {
  const versionDir = path.join(pinnedRuntimeVersionsDir(path, baseDir), version);
  return {
    versionDir,
    entryPath: path.join(versionDir, cliExecutableName(platform)),
    sentinelPath: path.join(versionDir, ".install-complete"),
  };
}

function legacyPinnedRuntimeEntryPath(
  path: Path.Path,
  versionDir: string,
  platform: NodeJS.Platform,
): string {
  return path.join(versionDir, platform === "win32" ? "t3.exe" : "t3");
}

/** Prefers canonical `n1`/`n1.exe` in `versionDir`, falling back to legacy `t3`/`t3.exe` only when present. */
export const resolvePinnedRuntimeEntryPath = Effect.fn("cloud.pinned_runtime.resolve_entry_path")(
  function* (input: {
    readonly fs: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly versionDir: string;
    readonly platform: NodeJS.Platform;
  }) {
    const primary = input.path.join(input.versionDir, cliExecutableName(input.platform));
    if (yield* input.fs.exists(primary)) return primary;
    const legacy = legacyPinnedRuntimeEntryPath(input.path, input.versionDir, input.platform);
    if (yield* input.fs.exists(legacy)) return legacy;
    return primary;
  },
);

export const resolvePinnedRuntimePaths = Effect.fn("cloud.pinned_runtime.resolve_paths")(
  function* (input: {
    readonly fs: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly baseDir: string;
    readonly version: string;
    readonly platform: NodeJS.Platform;
  }) {
    const base = pinnedRuntimePaths(input.path, input.baseDir, input.version, input.platform);
    const entryPath = yield* resolvePinnedRuntimeEntryPath({
      fs: input.fs,
      path: input.path,
      versionDir: base.versionDir,
      platform: input.platform,
    });
    return { ...base, entryPath } satisfies PinnedRuntimePaths;
  },
);

/**
 * Starts on a fresh line whatever the file ends with when the append lands: another process's
 * append may have been cut short since this one read the file. Readers skip the blank lines.
 */
const launcherRecords = (launchers: ReadonlyArray<string>) =>
  `\n${launchers.map((launcher) => `${launcher}\n`).join("")}`;

export function launcherOwnsVersionsDir(
  path: Path.Path,
  versionsDir: string,
  candidate: string,
): boolean {
  const relative = path.relative(versionsDir, path.resolve(candidate));
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** Whether `candidate` is a version's own executable, `<versionsDir>/<version>/(n1|t3)[.exe]`. */
export function isVersionExecutable(
  path: Path.Path,
  versionsDir: string,
  candidate: string,
): boolean {
  const relative = path.relative(versionsDir, path.resolve(candidate));
  // On another Windows drive, relative() returns the absolute path, like `D:\n1.exe`.
  return !path.isAbsolute(relative) && /^(?!\.\.)[^\\/]+[\\/](?:n1|t3)(?:\.exe)?$/i.test(relative);
}

export const windowsShimScript = (executable: string) => `@echo off\r\n"${executable}" %*`;

/** The executable a `.cmd` shim written by the install script or `n1 update` runs. */
const windowsShimTarget = (contents: string) => /^"([^"]+)"/m.exec(contents)?.[1];

/** Like {@link windowsShimTarget}, but only for a shim exactly as written; never a user's wrapper. */
export const generatedWindowsShimTarget = (contents: string) =>
  /^@echo off\r?\n"([^"]+)" %\*\s*$/.exec(contents)?.[1];

/**
 * The POSIX script the install scripts and `n1 update` write on macOS and Linux. Exec by absolute
 * path: through a symlink, argv0 is the link, and provider helpers resolve beside it.
 */
export const posixLauncherScript = (executable: string) =>
  `#!/bin/sh\nexec '${executable.replaceAll("'", "'\\''")}' "$@"\n`;

/** The executable a script exactly as {@link posixLauncherScript} writes it runs; never a user's wrapper. */
export const readPosixLauncherTarget = Effect.fn("cloud.pinned_runtime.read_posix_launcher")(
  function* (launcher: string) {
    const fs = yield* FileSystem.FileSystem;
    // Stat first so a runtime binary found the same way is never read whole.
    const info = yield* fs.stat(launcher).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File" || info.value.size > 4096n) {
      return undefined;
    }
    const contents = yield* fs.readFileString(launcher).pipe(Effect.option);
    if (Option.isNone(contents)) return undefined;
    const quoted = /^#!\/bin\/sh\nexec '((?:[^']|'\\'')*)' "\$@"\n$/.exec(contents.value)?.[1];
    return quoted?.replaceAll("'\\''", "'");
  },
);

/** Writes {@link posixLauncherScript} at `launcher` in one rename, replacing a legacy symlink rather than writing through it. */
export const writePosixLauncher = Effect.fn("cloud.pinned_runtime.write_posix_launcher")(
  function* (input: {
    readonly launcher: string;
    readonly executable: string;
    /** Fail instead of replacing a file that is there, even one created after the caller looked. */
    readonly exclusive: boolean;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const staging = yield* fs.makeTempFileScoped({
      directory: path.dirname(input.launcher),
      prefix: ".n1-",
    });
    yield* fs.writeFileString(staging, posixLauncherScript(input.executable));
    yield* fs.chmod(staging, 0o755);
    yield* input.exclusive ? fs.link(staging, input.launcher) : fs.rename(staging, input.launcher);
  },
  Effect.scoped,
);

/** Node preserves argv0's spelling; resolve bare names on PATH to find the launcher symlink. */
export const resolveLauncherPath = Effect.gen(function* () {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const invokedAs = yield* HostProcess.InvokedAs;
  const cwd = yield* HostProcess.WorkingDirectory;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  if (invokedAs.includes("/") || invokedAs.includes("\\")) {
    return path.resolve(cwd, invokedAs);
  }
  const delimiter = platform === "win32" ? ";" : ":";
  const searchPath = environment["PATH"] ?? "";
  for (const directory of searchPath.split(delimiter)) {
    // POSIX shells search the working directory for an empty entry of a nonempty PATH.
    if (directory.length === 0 && (platform === "win32" || searchPath.length === 0)) continue;
    const candidate = path.resolve(cwd, directory || ".", invokedAs);
    const info = yield* fs.stat(candidate).pipe(Effect.option);
    // Like the shell, pass over directories and non-executable files named the same.
    if (
      Option.isSome(info) &&
      info.value.type === "File" &&
      (platform === "win32" || (info.value.mode & 0o111) !== 0)
    ) {
      return candidate;
    }
  }
  return undefined;
});

/**
 * Records a managed launcher in `runtime/launchers` so pruning never removes the runtime it runs,
 * even when the launcher lives outside PATH or the default bin dir.
 */
export const recordPinnedRuntimeLauncher = Effect.fn("cloud.pinned_runtime.record_launcher")(
  function* (input: { readonly baseDir: string; readonly launcher: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const launchersFile = path.join(
      input.baseDir,
      PINNED_RUNTIME_DIR,
      PINNED_RUNTIME_LAUNCHERS_FILE,
    );
    // Prune may run in another process, such as the service, whose working directory differs.
    const launcher = path.resolve(input.launcher);
    const recorded = yield* fs.readFileString(launchersFile).pipe(Effect.orElseSucceed(() => ""));
    if (recorded.split(/\r?\n/).includes(launcher)) return;
    yield* fs.writeFileString(launchersFile, launcherRecords([launcher]), { flag: "a" });
  },
);

const readRecordedLaunchers = Effect.fn("cloud.pinned_runtime.read_recorded_launchers")(function* (
  versionsDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recorded = yield* fs
    .readFileString(path.join(path.dirname(versionsDir), PINNED_RUNTIME_LAUNCHERS_FILE))
    .pipe(Effect.orElseSucceed(() => ""));
  return recorded.split(/\r?\n/).filter((entry) => entry.trim().length > 0);
});

const isManagedWindowsShimName = (fileName: string): boolean => {
  const lower = fileName.toLowerCase();
  return MANAGED_WINDOWS_LAUNCHER_NAMES.some((name) => name === lower);
};

const defaultInstallBinDir = (input: {
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly home: string | undefined;
}): string | undefined => {
  const configured = input.environment["T3CODE_INSTALL_BIN_DIR"]?.trim();
  if (configured) return configured;
  const userHome =
    input.platform === "win32"
      ? input.environment["USERPROFILE"]?.trim() || input.home
      : input.environment["HOME"]?.trim() || input.home;
  return userHome ? input.path.join(userHome, ".local", "bin") : undefined;
};

const readSearchPathEntries = (
  platform: NodeJS.Platform,
  environment: Readonly<Record<string, string | undefined>>,
): ReadonlyArray<string> => {
  const raw =
    platform === "win32"
      ? (environment["PATH"] ?? environment["Path"] ?? "")
      : (environment["PATH"] ?? "");
  if (raw.length === 0) return [];
  return raw.split(platform === "win32" ? ";" : ":");
};

const listManagedPathCandidates = (input: {
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly cwd: string | undefined;
  readonly names: ReadonlyArray<string>;
  readonly absoluteOnly?: boolean;
}): ReadonlyArray<string> => {
  const entries = readSearchPathEntries(input.platform, input.environment);
  const results: Array<string> = [];
  for (const entry of entries) {
    if (input.platform === "win32") {
      if (entry.trim().length === 0) continue;
      if (input.absoluteOnly === true && !input.path.isAbsolute(entry)) continue;
      for (const name of input.names) results.push(input.path.join(entry, name));
      continue;
    }
    if (input.absoluteOnly === true) {
      if (!input.path.isAbsolute(entry)) continue;
      for (const name of input.names) results.push(input.path.join(entry, name));
      continue;
    }
    const dir = input.path.isAbsolute(entry)
      ? entry
      : input.cwd !== undefined
        ? input.path.resolve(input.cwd, entry || ".")
        : undefined;
    if (dir === undefined) continue;
    for (const name of input.names) results.push(input.path.join(dir, name));
  }
  return results;
};

const isInVersionsDir = (
  path: Path.Path,
  versionsDir: string,
  realVersionsDir: string,
  candidate: string,
): boolean =>
  isVersionExecutable(path, versionsDir, candidate) ||
  isVersionExecutable(path, realVersionsDir, candidate);

const readRealPathOptional = (fs: FileSystem.FileSystem, file: string) =>
  fs.realPath(file).pipe(Effect.orElseSucceed(() => undefined));

/**
 * Whether `launcher` is an unedited symlink, POSIX launcher script, or Windows `.cmd` shim
 * pointing into `versionsDir` (or its resolved real path).
 */
export const ownsLauncher = Effect.fn("cloud.pinned_runtime.owns_launcher")(function* (
  launcher: string,
  versionsDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const realVersionsDir = yield* fs
    .realPath(versionsDir)
    .pipe(Effect.orElseSucceed(() => versionsDir));
  const scriptTarget = platform === "win32" ? undefined : yield* readPosixLauncherTarget(launcher);
  // The link or script text keeps a pruned (dangling) target; the real path sees through a
  // symlinked N1 home.
  const targets =
    platform === "win32"
      ? [
          yield* fs.readFileString(launcher).pipe(
            Effect.map(generatedWindowsShimTarget),
            Effect.orElseSucceed(() => undefined),
          ),
        ]
      : [
          yield* fs.readLink(launcher).pipe(
            Effect.map((link) => path.resolve(path.dirname(launcher), link)),
            Effect.orElseSucceed(() => undefined),
          ),
          yield* readRealPathOptional(fs, launcher),
          scriptTarget,
          scriptTarget !== undefined ? yield* readRealPathOptional(fs, scriptTarget) : undefined,
        ];
  return targets.some(
    (target) => target !== undefined && isInVersionsDir(path, versionsDir, realVersionsDir, target),
  );
});

/** Windows executables see their own path, so locate an installer shim matching its target. */
const findWindowsShim = Effect.fn("cloud.pinned_runtime.find_windows_shim")(function* (
  executablePath: string,
  versionsDir?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const home = yield* Effect.catchDefect(HostProcess.HomeDirectory, () => Effect.undefined);
  const installBinDir = defaultInstallBinDir({ path, platform: "win32", environment, home });
  const candidates: Array<{
    readonly shimPath: string;
    readonly parseTarget: (contents: string) => string | undefined;
  }> = [
    ...(installBinDir !== undefined
      ? MANAGED_WINDOWS_LAUNCHER_NAMES.map((name) => ({
          shimPath: path.join(installBinDir, name),
          parseTarget: windowsShimTarget,
        }))
      : []),
    ...listManagedPathCandidates({
      path,
      platform: "win32",
      environment,
      cwd: undefined,
      names: MANAGED_WINDOWS_LAUNCHER_NAMES,
    }).map((shimPath) => ({ shimPath, parseTarget: windowsShimTarget })),
  ];
  if (versionsDir !== undefined) {
    for (const shimPath of yield* readRecordedLaunchers(versionsDir)) {
      if (path.isAbsolute(shimPath) && isManagedWindowsShimName(path.basename(shimPath))) {
        candidates.push({ shimPath, parseTarget: generatedWindowsShimTarget });
      }
    }
  }
  const seen = new Set<string>();
  const expected = path.resolve(executablePath).toLowerCase();
  for (const { shimPath, parseTarget } of candidates) {
    const key = `${path.resolve(shimPath).toLowerCase()}:${parseTarget === generatedWindowsShimTarget ? "g" : "w"}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const contents = yield* fs.readFileString(shimPath).pipe(Effect.option);
    if (Option.isNone(contents)) continue;
    const target = parseTarget(contents.value);
    if (target !== undefined && path.resolve(target).toLowerCase() === expected) {
      return shimPath;
    }
  }
  return undefined;
});

/**
 * The POSIX launcher this executable was started through on macOS or Linux: a legacy symlink into
 * this home's `runtime/versions`, or an unedited {@link posixLauncherScript} that runs it.
 */
export const findPosixLauncher = Effect.fn("cloud.pinned_runtime.find_posix_launcher")(
  function* (input: { readonly launchedAs: string; readonly versionsDir: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const environment = yield* HostProcess.Environment;
    const realVersionsDir = yield* fs
      .realPath(input.versionsDir)
      .pipe(Effect.orElseSucceed(() => input.versionsDir));
    const linkTarget = yield* fs.readLink(input.launchedAs).pipe(Effect.option);
    if (Option.isSome(linkTarget)) {
      const resolved = path.resolve(path.dirname(input.launchedAs), linkTarget.value);
      const realResolved = yield* readRealPathOptional(fs, resolved);
      return isInVersionsDir(path, input.versionsDir, realVersionsDir, resolved) ||
        (realResolved !== undefined &&
          isInVersionsDir(path, input.versionsDir, realVersionsDir, realResolved))
        ? input.launchedAs
        : undefined;
    }
    const executable = yield* readRealPathOptional(fs, input.launchedAs);
    if (
      executable === undefined ||
      !isInVersionsDir(path, input.versionsDir, realVersionsDir, executable)
    ) {
      return undefined;
    }
    const cwd = yield* HostProcess.WorkingDirectory;
    const home = yield* Effect.catchDefect(HostProcess.HomeDirectory, () => Effect.undefined);
    const installBinDir = defaultInstallBinDir({ path, platform: "linux", environment, home });
    const recorded = yield* readRecordedLaunchers(input.versionsDir);
    const candidates = [
      // PATH first, resolved like the shell does: it decides which launcher the user runs.
      ...listManagedPathCandidates({
        path,
        platform: "linux",
        environment,
        cwd,
        names: MANAGED_POSIX_LAUNCHER_NAMES,
      }),
      ...(installBinDir !== undefined
        ? MANAGED_POSIX_LAUNCHER_NAMES.map((name) => path.join(installBinDir, name))
        : []),
      ...recorded,
    ].filter((candidate) => path.isAbsolute(candidate));
    for (const candidate of candidates) {
      // The script itself, so an alias that links to it keeps working.
      const script = yield* readRealPathOptional(fs, candidate);
      if (script === undefined) continue;
      // Like the shell, pass over a script nobody can execute.
      const info = yield* fs.stat(script).pipe(Effect.option);
      if (Option.isNone(info) || info.value.type !== "File" || (info.value.mode & 0o111) === 0) {
        continue;
      }
      const target = yield* readPosixLauncherTarget(script);
      if (target !== undefined && (yield* readRealPathOptional(fs, target)) === executable) {
        return script;
      }
    }
    return undefined;
  },
);

/** Locates the managed launcher that started `launchedAs` on POSIX or Windows. */
export const findOwnedLauncher = Effect.fn("cloud.pinned_runtime.find_owned_launcher")(
  function* (input: { readonly launchedAs: string | undefined; readonly versionsDir: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    if (input.launchedAs === undefined) return undefined;
    const realVersionsDir = yield* fs
      .realPath(input.versionsDir)
      .pipe(Effect.orElseSucceed(() => input.versionsDir));
    if (platform === "win32") {
      const shimPath = yield* findWindowsShim(input.launchedAs, input.versionsDir);
      if (shimPath === undefined) return undefined;
      const contents = yield* fs.readFileString(shimPath).pipe(Effect.option);
      const target = Option.isSome(contents)
        ? generatedWindowsShimTarget(contents.value)
        : undefined;
      return target !== undefined &&
        isInVersionsDir(path, input.versionsDir, realVersionsDir, target)
        ? shimPath
        : undefined;
    }
    return yield* findPosixLauncher({
      launchedAs: input.launchedAs,
      versionsDir: input.versionsDir,
    });
  },
);

/**
 * Launchers recorded in `runtime/launchers` by install scripts and `n1 install` that still
 * point into `versionsDir`.
 */
export const findRecordedLaunchers = Effect.fn("cloud.pinned_runtime.find_recorded_launchers")(
  function* (versionsDir: string) {
    const recorded = yield* readRecordedLaunchers(versionsDir);
    const owned: Array<string> = [];
    for (const launcher of recorded) {
      if (yield* ownsLauncher(launcher, versionsDir)) owned.push(launcher);
    }
    return owned;
  },
);

/** Returns the file to rewrite in place: a legacy symlink directly into `versionsDir`, or the script realpath so aliases stay intact. */
const resolveOwnedPosixLauncherToRewrite = Effect.fn(
  "cloud.pinned_runtime.resolve_owned_posix_launcher",
)(function* (input: {
  readonly candidate: string;
  readonly versionsDir: string;
  readonly realVersionsDir: string;
  readonly requireExecutableBit: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const linkTarget = yield* fs.readLink(input.candidate).pipe(Effect.option);
  if (Option.isSome(linkTarget)) {
    const resolved = path.resolve(path.dirname(input.candidate), linkTarget.value);
    const realResolved = yield* readRealPathOptional(fs, resolved);
    if (
      isInVersionsDir(path, input.versionsDir, input.realVersionsDir, resolved) ||
      (realResolved !== undefined &&
        isInVersionsDir(path, input.versionsDir, input.realVersionsDir, realResolved))
    ) {
      return input.candidate;
    }
  }
  const script = yield* readRealPathOptional(fs, input.candidate);
  if (script === undefined) return undefined;
  const info = yield* fs.stat(script).pipe(Effect.option);
  if (Option.isNone(info) || info.value.type !== "File") return undefined;
  if (input.requireExecutableBit && (info.value.mode & 0o111) === 0) return undefined;
  const target = yield* readPosixLauncherTarget(script);
  if (target === undefined) return undefined;
  const realTarget = yield* readRealPathOptional(fs, target);
  return isInVersionsDir(path, input.versionsDir, input.realVersionsDir, target) ||
    (realTarget !== undefined &&
      isInVersionsDir(path, input.versionsDir, input.realVersionsDir, realTarget))
    ? script
    : undefined;
});

/**
 * Discovers ALL managed launchers owned by `baseDir/runtime/versions` across `launchedAs`,
 * `runtime/launchers`, `T3CODE_INSTALL_BIN_DIR` / `~/.local/bin`, and every directory on `PATH`.
 * Upstream `t3` binaries, foreign homes, plain copies, and edited wrappers are never returned.
 */
const discoverOwnedLaunchers = Effect.fn("cloud.pinned_runtime.discover_owned_launchers")(
  function* (input: { readonly baseDir: string; readonly launchedAs?: string | undefined }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const environment = yield* HostProcess.Environment;
    const home = yield* Effect.catchDefect(HostProcess.HomeDirectory, () => Effect.undefined);
    const cwd = yield* Effect.catchDefect(HostProcess.WorkingDirectory, () => Effect.undefined);
    const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
    const realVersionsDir = yield* fs
      .realPath(versionsDir)
      .pipe(Effect.orElseSucceed(() => versionsDir));
    const installBinDir = defaultInstallBinDir({ path, platform, environment, home });
    const recorded = yield* readRecordedLaunchers(versionsDir);

    const owned: Array<string> = [];
    const seen = new Set<string>();
    const addOwned = (launcher: string) => {
      const normalized =
        platform === "win32" ? path.resolve(launcher).toLowerCase() : path.resolve(launcher);
      if (seen.has(normalized)) return;
      seen.add(normalized);
      owned.push(launcher);
    };

    const launchedFrom = yield* findOwnedLauncher({
      launchedAs: input.launchedAs,
      versionsDir,
    });
    if (launchedFrom !== undefined) addOwned(launchedFrom);

    if (platform === "win32") {
      const candidates = [
        ...(installBinDir !== undefined
          ? MANAGED_WINDOWS_LAUNCHER_NAMES.map((name) => path.join(installBinDir, name))
          : []),
        ...listManagedPathCandidates({
          path,
          platform: "win32",
          environment,
          cwd,
          names: MANAGED_WINDOWS_LAUNCHER_NAMES,
        }),
        ...recorded.filter((shim) => isManagedWindowsShimName(path.basename(shim))),
      ].filter((candidate) => path.isAbsolute(candidate));
      for (const candidate of candidates) {
        const contents = yield* fs.readFileString(candidate).pipe(Effect.option);
        if (Option.isNone(contents)) continue;
        const target = generatedWindowsShimTarget(contents.value);
        if (target !== undefined && isInVersionsDir(path, versionsDir, realVersionsDir, target)) {
          addOwned(path.resolve(candidate));
        }
      }
      return owned;
    }

    if (platform !== "linux" && platform !== "darwin") return owned;

    const pathCandidates = listManagedPathCandidates({
      path,
      platform,
      environment,
      cwd,
      names: MANAGED_POSIX_LAUNCHER_NAMES,
    }).map((candidate) => ({ candidate, requireExecutableBit: true }));
    const knownCandidates = [
      ...(installBinDir !== undefined
        ? MANAGED_POSIX_LAUNCHER_NAMES.map((name) => path.join(installBinDir, name))
        : []),
      ...recorded,
    ].map((candidate) => ({ candidate, requireExecutableBit: false }));

    for (const { candidate, requireExecutableBit } of [...pathCandidates, ...knownCandidates]) {
      if (!path.isAbsolute(candidate)) continue;
      const resolved = yield* resolveOwnedPosixLauncherToRewrite({
        candidate,
        versionsDir,
        realVersionsDir,
        requireExecutableBit,
      });
      if (resolved !== undefined) addOwned(resolved);
    }

    return owned;
  },
);

/**
 * Repoints ALL managed launchers owned by `baseDir/runtime/versions` to `targetEntryPath`,
 * recording each one in `runtime/launchers` before rewriting so pruning keeps the target runtime.
 */
export const repointOwnedLaunchers = Effect.fn("cloud.pinned_runtime.repoint_owned_launchers")(
  function* (input: {
    readonly baseDir: string;
    readonly targetEntryPath: string;
    readonly launchedAs?: string | undefined;
    /** Best-effort mode logs and continues on per-launcher failures instead of failing the whole batch. */
    readonly bestEffort?: boolean;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const launchers = yield* discoverOwnedLaunchers({
      baseDir: input.baseDir,
      launchedAs: input.launchedAs,
    });
    const repointed: Array<string> = [];
    for (const launcher of launchers) {
      const rewrite = Effect.gen(function* () {
        yield* recordPinnedRuntimeLauncher({ baseDir: input.baseDir, launcher });
        if (platform === "win32") {
          yield* fs.writeFileString(launcher, windowsShimScript(input.targetEntryPath));
        } else {
          yield* writePosixLauncher({
            launcher,
            executable: input.targetEntryPath,
            exclusive: false,
          });
        }
        repointed.push(launcher);
      });
      if (input.bestEffort === true) {
        yield* rewrite.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.interrupt
              : Effect.logWarning("Could not move the n1 command to the updated version", {
                  launchedAs: launcher,
                  cause,
                }),
          ),
        );
      } else {
        yield* rewrite;
      }
    }
    return repointed;
  },
);

/** Where all managed launchers for `baseDir` currently point, used by runtime pruning. */
export const collectManagedLauncherTargets = Effect.fn(
  "cloud.pinned_runtime.shell_launcher_targets",
)(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const launcherNames =
    platform === "win32" ? MANAGED_WINDOWS_LAUNCHER_NAMES : MANAGED_POSIX_LAUNCHER_NAMES;
  const versionsDir = pinnedRuntimeVersionsDir(path, baseDir);
  const launchersFile = path.join(baseDir, PINNED_RUNTIME_DIR, PINNED_RUNTIME_LAUNCHERS_FILE);
  const recorded = yield* readRecordedLaunchers(versionsDir);
  const installBinDir = defaultInstallBinDir({ path, platform, environment, home });
  const found = [
    ...(installBinDir !== undefined && path.isAbsolute(installBinDir)
      ? launcherNames.map((name) => path.join(installBinDir, name))
      : []),
    ...listManagedPathCandidates({
      path,
      platform,
      environment,
      cwd: undefined,
      names: launcherNames,
      absoluteOnly: true,
    }),
  ];
  const realVersionsDir = yield* fs
    .realPath(versionsDir)
    .pipe(Effect.orElseSucceed(() => versionsDir));
  const inVersionsDir = (candidate: string) =>
    launcherOwnsVersionsDir(path, versionsDir, candidate) ||
    launcherOwnsVersionsDir(path, realVersionsDir, candidate);
  const unrecorded: Array<string> = [];
  const targets: Array<string> = [];
  for (const launcher of [...recorded, ...found]) {
    const resolved =
      platform === "win32"
        ? yield* fs.readFileString(launcher).pipe(
            Effect.map(windowsShimTarget),
            Effect.orElseSucceed(() => undefined),
          )
        : // Fully resolved, through chained links and a symlinked N1 home alike.
          yield* readRealPathOptional(fs, launcher);
    if (resolved === undefined) continue;
    const scriptTarget =
      platform === "win32" ? undefined : yield* readPosixLauncherTarget(resolved);
    const target =
      scriptTarget === undefined
        ? resolved
        : yield* fs.realPath(scriptTarget).pipe(Effect.orElseSucceed(() => scriptTarget));
    // A runtime's own entry, on the macOS service PATH or recorded by an earlier prune, is no launcher.
    const entryDir = path.dirname(path.resolve(launcher));
    const parent = path.dirname(entryDir);
    if (
      platform !== "win32" &&
      scriptTarget === undefined &&
      (parent === versionsDir || parent === realVersionsDir) &&
      target === path.join(realVersionsDir, path.basename(entryDir), path.basename(launcher))
    ) {
      continue;
    }
    targets.push(target);
    if (inVersionsDir(target) && !recorded.includes(launcher) && !unrecorded.includes(launcher)) {
      unrecorded.push(launcher);
    }
  }
  if (unrecorded.length > 0) {
    yield* fs
      .writeFileString(launchersFile, launcherRecords(unrecorded), { flag: "a" })
      .pipe(Effect.ignore);
  }
  return targets;
});

/**
 * Checks PATH for an `n1` command that shadows `recordedLink` (ignoring package-runner caches).
 * Returns `null` when `recordedLink` runs first, the shadowing command path when another `n1`
 * runs first, or `undefined` when no `n1` is on PATH.
 */
export const findShadowingCliOnPath = Effect.fn("cloud.pinned_runtime.find_shadowing_cli")(
  function* (input: {
    readonly binDir: string;
    readonly recordedLink: string;
    readonly isRunnerCacheDir: (dir: string) => boolean;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const environment = yield* HostProcess.Environment;
    const windows = platform === "win32";
    const normalize = (value: string) =>
      windows ? path.resolve(value).toLowerCase() : path.resolve(value);
    const same = (entry: string) => entry !== "" && normalize(entry) === normalize(input.binDir);
    const entries = readSearchPathEntries(platform, environment);
    let cwd = yield* Effect.catchDefect(HostProcess.WorkingDirectory, () => Effect.undefined);
    const names = windows ? INSTALL_WINDOWS_LAUNCHER_NAMES : INSTALL_POSIX_LAUNCHER_NAMES;

    for (const entry of entries) {
      const absolute = path.isAbsolute(entry);
      if ((windows || absolute) && same(entry)) return null;
      const dir = absolute ? entry : windows || !cwd ? undefined : path.resolve(cwd, entry);
      if (dir === undefined || input.isRunnerCacheDir(dir)) continue;
      for (const name of names) {
        const candidate = path.join(dir, name);
        if (!(yield* resolveCommandPath(candidate, { env: environment }))) continue;
        if (windows) return candidate;
        const resolved = yield* fs.realPath(candidate).pipe(Effect.orElseSucceed(() => candidate));
        if (normalize(resolved) !== normalize(input.recordedLink)) return candidate;
        if (absolute) return null;
        cwd = undefined; // Ours already won in cwd; later relative entries lose.
      }
    }
    return undefined;
  },
);

/** Whether any installed `n1` launcher exists (recorded, desktop bin, or on PATH outside runner caches). */
export const hasInstalledCli = Effect.fn("cloud.pinned_runtime.has_installed_cli")(
  function* (input: {
    readonly runtimeDir: string;
    readonly isRunnerCacheDir: (dir: string) => boolean;
  }) {
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const environment = yield* HostProcess.Environment;
    const windows = platform === "win32";
    const names = windows ? INSTALL_WINDOWS_LAUNCHER_NAMES : INSTALL_POSIX_LAUNCHER_NAMES;
    const recorded = yield* readRecordedLaunchers(path.join(input.runtimeDir, "versions"));
    const candidates = [
      ...recorded.filter((launcher) => path.isAbsolute(launcher)),
      path.join(
        path.dirname(input.runtimeDir),
        "bin",
        windows ? CLI_WINDOWS_SHIM_NAME : CLI_COMMAND_NAME,
      ),
      ...readSearchPathEntries(platform, environment)
        .filter((directory) => path.isAbsolute(directory) && !input.isRunnerCacheDir(directory))
        .flatMap((directory) => names.map((name) => path.join(directory, name))),
    ];
    for (const candidate of candidates) {
      if (yield* resolveCommandPath(candidate, { env: environment })) return true;
    }
    return false;
  },
);
