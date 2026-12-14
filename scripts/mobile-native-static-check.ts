#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { isCommandAvailable, resolveSpawnCommand } from "@n1code/shared/shell";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const nativeToolCommands = ["swiftlint", "ktlint", "detekt"] as const;
export type NativeToolCommand = (typeof nativeToolCommands)[number];

interface NativeStaticTool {
  readonly command: NativeToolCommand;
  readonly installHint: string;
}

export interface NativeToolAvailability {
  readonly swiftlint: boolean;
  readonly ktlint: boolean;
  readonly detekt: boolean;
}

export type NativeSourceEnforcement = "strict" | "advisory";

export interface NativeSourceScanTarget {
  readonly label: string;
  readonly directory: string;
  readonly skipGeneratedTopLevelDirs: boolean;
  readonly enforcement?: NativeSourceEnforcement;
}

export interface ClassifiedNativeSources {
  readonly swiftSources: ReadonlyArray<string>;
  readonly kotlinSources: ReadonlyArray<string>;
  readonly cppSources: ReadonlyArray<string>;
}

export interface AdvisoryLintFailure {
  readonly target: string;
  readonly tool: NativeToolCommand;
  readonly exitCode: number;
}

export interface NativeStaticCheckResult extends ClassifiedNativeSources {
  readonly skippedTools: ReadonlyArray<NativeToolCommand>;
  readonly advisoryFailures: ReadonlyArray<AdvisoryLintFailure>;
}

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const formatCommandList = (commands: ReadonlyArray<string>): string => {
  if (commands.length <= 1) return commands[0] ?? "";
  if (commands.length === 2) return `${commands[0]} and ${commands[1]}`;
  return `${commands.slice(0, -1).join(", ")}, and ${commands[commands.length - 1]}`;
};

export class NativeStaticCheckSourceDiscoveryError extends Schema.TaggedError<NativeStaticCheckSourceDiscoveryError>()(
  "NativeStaticCheckSourceDiscoveryError",
  {
    operation: Schema.Literals(["resolve-root", "read-directory", "stat-entry"]),
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Native source discovery operation '${this.operation}' failed.`;
  }
}

export class NativeStaticCheckProcessError extends Schema.TaggedError<NativeStaticCheckProcessError>()(
  "NativeStaticCheckProcessError",
  {
    operation: Schema.Literals(["spawn", "wait-for-exit"]),
    command: Schema.String,
    argumentCount: NonNegativeInt,
    cwd: Schema.String,
    shell: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Native static check process operation '${this.operation}' failed for command '${this.command}'.`;
  }
}

export class NativeStaticCheckCommandError extends Schema.TaggedError<NativeStaticCheckCommandError>()(
  "NativeStaticCheckCommandError",
  {
    command: Schema.String,
    argumentCount: NonNegativeInt,
    cwd: Schema.String,
    shell: Schema.Boolean,
    exitCode: Schema.Int,
  },
) {
  override get message(): string {
    return `Native static check command '${this.command}' exited with code ${this.exitCode}.`;
  }
}

export class NativeStaticCheckMissingToolError extends Schema.TaggedError<NativeStaticCheckMissingToolError>()(
  "NativeStaticCheckMissingToolError",
  {
    commands: Schema.Array(Schema.Literals(nativeToolCommands)),
  },
) {
  override get message(): string {
    const names = formatCommandList(this.commands);
    const verb = this.commands.length === 1 ? "is" : "are";
    return `${names} ${verb} not installed; cannot run required native static analysis. Install via \`brew bundle install --file apps/mobile/Brewfile\` or put the tools on PATH.`;
  }
}

const tools = [
  {
    command: "swiftlint",
    installHint: "brew install swiftlint",
  },
  {
    command: "ktlint",
    installHint: "brew install ktlint",
  },
  {
    command: "detekt",
    installHint: "brew install detekt",
  },
] as const satisfies ReadonlyArray<NativeStaticTool>;

const swiftExtensions = new Set([".swift"]);
const kotlinExtensions = new Set([".kt", ".kts"]);
const cppExtensions = new Set([".c", ".cc", ".cpp", ".cxx", ".h", ".hpp"]);
const sourceExtensions = new Set([...swiftExtensions, ...kotlinExtensions, ...cppExtensions]);
const excludedDirectories = new Set([
  ".build",
  ".expo",
  ".git",
  ".swiftpm",
  "build",
  "DerivedData",
  "lexer",
  "nitrogen",
  "node_modules",
  "Pods",
  "Vendor",
]);
// SwiftPM package manifests live at module roots and are build descriptors, not runtime sources.
const excludedFiles = new Set(["Package.swift"]);
const generatedNativeProjectDirectories = new Set(["android", "ios"]);

const repoRootUrl = new URL("..", import.meta.url);
const mobileAppRootUrl = new URL("../apps/mobile", import.meta.url);
const mobileNitroModulesRootUrl = new URL("../apps/mobile-nitro/Modules", import.meta.url);

const resolveDirectoryUrl = Effect.fn("mobile-native-static-check.resolveDirectoryUrl")(function* (
  url: URL,
) {
  const path = yield* Path.Path;
  return yield* path.fromFileUrl(url).pipe(
    Effect.mapError(
      (cause) =>
        new NativeStaticCheckSourceDiscoveryError({
          operation: "resolve-root",
          path: url.pathname,
          cause,
        }),
    ),
  );
});

export const defaultNativeSourceScanTargets = Effect.fn(
  "mobile-native-static-check.defaultNativeSourceScanTargets",
)(function* (): Effect.fn.Return<
  ReadonlyArray<NativeSourceScanTarget>,
  NativeStaticCheckSourceDiscoveryError,
  Path.Path
> {
  const mobileRoot = yield* resolveDirectoryUrl(mobileAppRootUrl);
  const mobileNitroModulesRoot = yield* resolveDirectoryUrl(mobileNitroModulesRootUrl);
  return [
    {
      label: "apps/mobile",
      directory: mobileRoot,
      skipGeneratedTopLevelDirs: true,
      enforcement: "strict",
    },
    {
      label: "apps/mobile-nitro/Modules",
      directory: mobileNitroModulesRoot,
      skipGeneratedTopLevelDirs: false,
      enforcement: "advisory",
    },
  ];
});

const commandOutputOptions = {
  stdout: "inherit",
  stderr: "inherit",
} as const;

const commandExists = Effect.fn("commandExists")(function* (command: NativeToolCommand) {
  return yield* isCommandAvailable(command);
});

const warnMissingTool = (tool: NativeStaticTool, checkName: string) =>
  Effect.logWarning(
    `${tool.command} is not installed; skipping ${checkName}. Install it with '${tool.installHint}' or run 'brew bundle install --file apps/mobile/Brewfile'.`,
  );

export const requireNativeTools = Effect.fn("requireNativeTools")(function* (input: {
  readonly strictTools: boolean;
  readonly hasSwiftSources: boolean;
  readonly hasKotlinSources: boolean;
  readonly available: NativeToolAvailability;
}) {
  const missing: Array<NativeToolCommand> = [];
  if (input.strictTools && input.hasSwiftSources && !input.available.swiftlint) {
    missing.push("swiftlint");
  }
  if (input.hasKotlinSources) {
    if (!input.available.ktlint) missing.push("ktlint");
    if (!input.available.detekt) missing.push("detekt");
  }
  if (missing.length > 0) {
    return yield* new NativeStaticCheckMissingToolError({ commands: missing });
  }
});

export const requireKotlinTools = Effect.fn("requireKotlinTools")(function* (available: {
  readonly ktlint: boolean;
  readonly detekt: boolean;
}) {
  return yield* requireNativeTools({
    strictTools: false,
    hasSwiftSources: false,
    hasKotlinSources: true,
    available: {
      swiftlint: true,
      ktlint: available.ktlint,
      detekt: available.detekt,
    },
  });
});

export const runCommand = Effect.fn("runCommand")(function* (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
) {
  yield* Console.log(`$ ${[command, ...args].join(" ")}`);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const spawnCommand = yield* resolveSpawnCommand(command, args);
  const processContext = {
    command,
    argumentCount: args.length,
    cwd,
    shell: spawnCommand.shell,
  } as const;
  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        cwd,
        ...commandOutputOptions,
        shell: spawnCommand.shell,
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new NativeStaticCheckProcessError({
            ...processContext,
            operation: "spawn",
            cause,
          }),
      ),
    );
  const exitCode = Number(
    yield* child.exitCode.pipe(
      Effect.mapError(
        (cause) =>
          new NativeStaticCheckProcessError({
            ...processContext,
            operation: "wait-for-exit",
            cause,
          }),
      ),
    ),
  );

  if (exitCode !== 0) {
    return yield* new NativeStaticCheckCommandError({
      ...processContext,
      exitCode,
    });
  }
});

export const collectSources = Effect.fn("mobile-native-static-check.collectSources")(function* (
  directory: string,
  root: string,
  options?: {
    readonly skipGeneratedTopLevelDirs?: boolean;
  },
): Effect.fn.Return<
  ReadonlyArray<string>,
  NativeStaticCheckSourceDiscoveryError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const skipGeneratedTopLevelDirs = options?.skipGeneratedTopLevelDirs ?? true;
  const entries = yield* fs.readDirectory(directory).pipe(
    Effect.mapError(
      (cause) =>
        new NativeStaticCheckSourceDiscoveryError({
          operation: "read-directory",
          path: directory,
          cause,
        }),
    ),
  );
  const sources: Array<string> = [];

  for (const entry of entries) {
    const entryPath = path.join(directory, entry);
    const stat = yield* fs.stat(entryPath).pipe(
      Effect.mapError(
        (cause) =>
          new NativeStaticCheckSourceDiscoveryError({
            operation: "stat-entry",
            path: entryPath,
            cause,
          }),
      ),
    );

    if (stat.type === "Directory") {
      const isGeneratedNativeProjectDirectory =
        skipGeneratedTopLevelDirs &&
        directory === root &&
        generatedNativeProjectDirectories.has(entry);

      if (excludedDirectories.has(entry) || isGeneratedNativeProjectDirectory) {
        continue;
      }

      sources.push(...(yield* collectSources(entryPath, root, { skipGeneratedTopLevelDirs })));
      continue;
    }

    if (
      stat.type === "File" &&
      !excludedFiles.has(entry) &&
      sourceExtensions.has(path.extname(entry))
    ) {
      sources.push(entryPath);
    }
  }

  return sources.toSorted();
});

export const collectAllNativeSources = Effect.fn(
  "mobile-native-static-check.collectAllNativeSources",
)(function* (
  targets: ReadonlyArray<NativeSourceScanTarget>,
): Effect.fn.Return<
  ReadonlyArray<string>,
  NativeStaticCheckSourceDiscoveryError,
  FileSystem.FileSystem | Path.Path
> {
  const allSources = new Set<string>();
  for (const target of targets) {
    const discovered = yield* collectSources(target.directory, target.directory, {
      skipGeneratedTopLevelDirs: target.skipGeneratedTopLevelDirs,
    });
    for (const source of discovered) {
      allSources.add(source);
    }
  }
  return [...allSources].toSorted();
});

export function classifyNativeSources(
  sources: ReadonlyArray<string>,
  path: Pick<Path.Path, "extname">,
): ClassifiedNativeSources {
  const swiftSources: Array<string> = [];
  const kotlinSources: Array<string> = [];
  const cppSources: Array<string> = [];
  for (const source of sources) {
    const extension = path.extname(source);
    if (swiftExtensions.has(extension)) {
      swiftSources.push(source);
    } else if (kotlinExtensions.has(extension)) {
      kotlinSources.push(source);
    } else if (cppExtensions.has(extension)) {
      cppSources.push(source);
    }
  }
  return { swiftSources, kotlinSources, cppSources };
}

export interface RunNativeStaticChecksOptions {
  readonly strictTools?: boolean;
  readonly repoRoot?: string;
  readonly mobileConfigRoot?: string;
  readonly targets?: ReadonlyArray<NativeSourceScanTarget>;
  readonly checkTool?: (
    command: NativeToolCommand,
  ) => Effect.Effect<boolean, never, FileSystem.FileSystem | Path.Path>;
  readonly execCommand?: (
    command: string,
    args: ReadonlyArray<string>,
    cwd: string,
  ) => Effect.Effect<
    void,
    NativeStaticCheckProcessError | NativeStaticCheckCommandError,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  >;
}

export const runNativeStaticChecks = Effect.fn("runNativeStaticChecks")(function* (
  options: RunNativeStaticChecksOptions = {},
) {
  const path = yield* Path.Path;
  const strictTools = options.strictTools ?? false;
  const repoRoot = options.repoRoot ?? (yield* resolveDirectoryUrl(repoRootUrl));
  const mobileConfigRoot =
    options.mobileConfigRoot ?? (yield* resolveDirectoryUrl(mobileAppRootUrl));
  const targets = options.targets ?? (yield* defaultNativeSourceScanTargets());
  const checkTool = options.checkTool ?? commandExists;
  const execCommand = options.execCommand ?? runCommand;

  const discoveredTargets = yield* Effect.forEach(targets, (target) =>
    collectSources(target.directory, target.directory, {
      skipGeneratedTopLevelDirs: target.skipGeneratedTopLevelDirs,
    }).pipe(
      Effect.map((targetSources) => ({
        target,
        enforcement: target.enforcement ?? "strict",
        sources: targetSources,
        classified: classifyNativeSources(targetSources, path),
      })),
    ),
  );

  const uniqueSources = new Set<string>();
  for (const entry of discoveredTargets) {
    for (const source of entry.sources) {
      uniqueSources.add(source);
    }
  }
  const sources = [...uniqueSources].toSorted();
  const { swiftSources, kotlinSources, cppSources } = classifyNativeSources(sources, path);
  const available: NativeToolAvailability = {
    swiftlint: yield* checkTool("swiftlint"),
    ktlint: yield* checkTool("ktlint"),
    detekt: yield* checkTool("detekt"),
  };

  yield* Console.log(
    `Found ${swiftSources.length} Swift, ${kotlinSources.length} Kotlin, and ${cppSources.length} C/C++ native source files across ${targets.map((target) => target.label).join(", ")}.`,
  );

  yield* requireNativeTools({
    strictTools,
    hasSwiftSources: swiftSources.length > 0,
    hasKotlinSources: kotlinSources.length > 0,
    available,
  });

  const skippedTools: Array<NativeToolCommand> = [];
  const advisoryFailures: Array<AdvisoryLintFailure> = [];
  const resolvedMobileConfigRoot = path.resolve(mobileConfigRoot);

  if (swiftSources.length > 0 && !available.swiftlint) {
    skippedTools.push("swiftlint");
    yield* warnMissingTool(tools[0], "SwiftLint");
  }

  const invokeCommand = Effect.fn("mobile-native-static-check.invokeCommand")(function* (
    command: string,
    args: ReadonlyArray<string>,
    cwd: string,
  ) {
    yield* execCommand(command, args, cwd);
  });

  const runTargetCommand = Effect.fn("mobile-native-static-check.runTargetCommand")(function* (
    targetLabel: string,
    enforcement: NativeSourceEnforcement,
    command: NativeToolCommand,
    args: ReadonlyArray<string>,
    cwd: string,
  ) {
    if (enforcement === "strict") {
      yield* invokeCommand(command, args, cwd);
      return;
    }
    yield* invokeCommand(command, args, cwd).pipe(
      Effect.catchTags({
        NativeStaticCheckCommandError: Effect.fn("mobile-native-static-check.recordAdvisory")(
          function* (error) {
            advisoryFailures.push({
              target: targetLabel,
              tool: command,
              exitCode: error.exitCode,
            });
            yield* Effect.logWarning(
              `Advisory ${command} check on ${targetLabel} exited with code ${error.exitCode} (pre-existing upstream lint debt); continuing without failing strict checks.`,
            );
          },
        ),
      }),
    );
  });

  for (const { target, enforcement, classified } of discoveredTargets) {
    const usesMobileConfigRoot = path.resolve(target.directory) === resolvedMobileConfigRoot;

    if (classified.swiftSources.length > 0 && available.swiftlint) {
      if (usesMobileConfigRoot) {
        // Omit explicit file paths so SwiftLint honors apps/mobile/.swiftlint.yml included/excluded rules.
        const args =
          enforcement === "strict"
            ? ["lint", "--config", ".swiftlint.yml", "--strict"]
            : ["lint", "--config", ".swiftlint.yml"];
        yield* runTargetCommand(target.label, enforcement, "swiftlint", args, mobileConfigRoot);
      } else {
        const swiftlintConfig = path.relative(
          repoRoot,
          path.join(mobileConfigRoot, ".swiftlint.yml"),
        );
        const relativeSwiftSources = classified.swiftSources.map((source) =>
          path.relative(repoRoot, source),
        );
        const args =
          enforcement === "strict"
            ? ["lint", "--config", swiftlintConfig, "--strict", ...relativeSwiftSources]
            : ["lint", "--config", swiftlintConfig, ...relativeSwiftSources];
        yield* runTargetCommand(target.label, enforcement, "swiftlint", args, repoRoot);
      }
    }

    if (classified.kotlinSources.length > 0) {
      const commandCwd = usesMobileConfigRoot ? mobileConfigRoot : repoRoot;
      const detektConfig = usesMobileConfigRoot
        ? "detekt.yml"
        : path.relative(repoRoot, path.join(mobileConfigRoot, "detekt.yml"));
      const relativeKotlinSources = classified.kotlinSources.map((source) =>
        path.relative(commandCwd, source),
      );
      yield* runTargetCommand(
        target.label,
        enforcement,
        "ktlint",
        relativeKotlinSources,
        commandCwd,
      );
      yield* runTargetCommand(
        target.label,
        enforcement,
        "detekt",
        [
          "--config",
          detektConfig,
          "--input",
          relativeKotlinSources.join(","),
          "--build-upon-default-config",
        ],
        commandCwd,
      );
    }
  }

  if (advisoryFailures.length > 0) {
    const summary = advisoryFailures
      .map((failure) => `${failure.target} (${failure.tool}: exit ${failure.exitCode})`)
      .join(", ");
    yield* Console.log(`Advisory native checks reported pre-existing violations: ${summary}.`);
  }

  if (skippedTools.length > 0) {
    yield* Console.log(
      `Skipped native checks due to missing tools: ${skippedTools.join(", ")}. Re-run with --strict-tools to fail on missing tools.`,
    );
  }

  yield* Console.log(
    "Skipping generated/vendored native folders: apps/mobile/{android,ios}/, nitrogen/, lexer/, Vendor/.",
  );

  return {
    swiftSources,
    kotlinSources,
    cppSources,
    skippedTools,
    advisoryFailures,
  } satisfies NativeStaticCheckResult;
});

export const makeMobileNativeStaticCheckCommand = <E, R>(
  run: (options: Pick<RunNativeStaticChecksOptions, "strictTools">) => Effect.Effect<unknown, E, R>,
) =>
  Command.make(
    "mobile-native-static-check",
    {
      strictTools: Flag.Boolean("strict-tools").pipe(
        Flag.withDescription(
          "Fail instead of warning when any required native linter (swiftlint, ktlint, detekt) is missing.",
        ),
        Flag.withDefault(false),
      ),
    },
    ({ strictTools }) => run({ strictTools }).pipe(Effect.asVoid),
  ).pipe(
    Command.withDescription(
      "Run mobile and mobile-nitro native static analysis. Pass --strict-tools to fail when swiftlint, ktlint, or detekt is missing.",
    ),
  );

export const mobileNativeStaticCheckCommand = makeMobileNativeStaticCheckCommand((options) =>
  runNativeStaticChecks(options),
);

if (import.meta.main) {
  Command.run(mobileNativeStaticCheckCommand, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide([Logger.layer([Logger.consolePretty()]), NodeServices.layer]),
    NodeRuntime.runMain,
  );
}
