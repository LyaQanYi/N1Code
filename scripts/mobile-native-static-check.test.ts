import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { Command } from "effect/cli";

import {
  classifyNativeSources,
  collectAllNativeSources,
  collectSources,
  defaultNativeSourceScanTargets,
  makeMobileNativeStaticCheckCommand,
  NativeStaticCheckCommandError,
  NativeStaticCheckMissingToolError,
  NativeStaticCheckProcessError,
  requireKotlinTools,
  requireNativeTools,
  runNativeStaticChecks,
  type NativeToolCommand,
} from "./mobile-native-static-check.ts";

const makeFixtureRepo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* fs.makeTempDirectoryScoped({ prefix: "mobile-native-static-check-" });
  const mobileRoot = path.join(repoRoot, "apps/mobile");
  const nitroModulesRoot = path.join(repoRoot, "apps/mobile-nitro/Modules");

  const files = [
    // apps/mobile handwritten sources
    "apps/mobile/modules/t3-terminal/ios/TerminalView.swift",
    "apps/mobile/modules/t3-review-diff/tests/ios/main.swift",
    "apps/mobile/modules/t3-terminal/android/TerminalView.kt",
    "apps/mobile/modules/t3-highlights/cpp/HybridT3Highlights.cpp",
    // apps/mobile generated folders (must be skipped)
    "apps/mobile/ios/GeneratedAppDelegate.swift",
    "apps/mobile/android/GeneratedActivity.kt",
    // apps/mobile-nitro/Modules handwritten sources (must be discovered)
    "apps/mobile-nitro/Modules/T3Platform/ios/HybridT3Platform.swift",
    "apps/mobile-nitro/Modules/T3Platform/android/src/main/java/HybridT3Platform.kt",
    "apps/mobile-nitro/Modules/T3Highlights/cpp/HybridT3Highlights.cpp",
    "apps/mobile-nitro/Modules/T3Highlights/cpp/SourceText.hpp",
    // apps/mobile-nitro/Modules generated/vendored/manifests (must be skipped)
    "apps/mobile-nitro/Modules/T3Highlights/Package.swift",
    "apps/mobile-nitro/Modules/T3Highlights/nitrogen/generated/Generated.swift",
    "apps/mobile-nitro/Modules/T3Highlights/lexer/t3_highlights.c",
    "apps/mobile-nitro/Modules/T3Markdown/Vendor/Vendored.cpp",
  ];

  for (const relativeFile of files) {
    const fullPath = path.join(repoRoot, relativeFile);
    yield* fs.makeDirectory(path.dirname(fullPath), { recursive: true });
    yield* fs.writeFileString(fullPath, "// fixture\n");
  }

  return {
    repoRoot,
    mobileRoot,
    nitroModulesRoot,
    targets: [
      {
        label: "apps/mobile",
        directory: mobileRoot,
        skipGeneratedTopLevelDirs: true,
        enforcement: "strict" as const,
      },
      {
        label: "apps/mobile-nitro/Modules",
        directory: nitroModulesRoot,
        skipGeneratedTopLevelDirs: false,
        enforcement: "advisory" as const,
      },
    ] as const,
  };
});

it.layer(NodeServices.layer)("mobile-native-static-check", (it) => {
  it.effect(
    "discovers Swift, Kotlin, and C/C++ sources in both apps/mobile and apps/mobile-nitro/Modules",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const targets = yield* defaultNativeSourceScanTargets();
        assert.deepStrictEqual(
          targets.map((target) => ({ label: target.label, enforcement: target.enforcement })),
          [
            { label: "apps/mobile", enforcement: "strict" },
            { label: "apps/mobile-nitro/Modules", enforcement: "advisory" },
          ],
        );

        const sources = yield* collectAllNativeSources(targets);
        const { swiftSources, kotlinSources, cppSources } = classifyNativeSources(sources, path);
        const normalized = sources.map((source) => source.replaceAll("\\", "/"));

        assert.isAbove(swiftSources.length, 60);
        assert.isAbove(kotlinSources.length, 80);
        assert.isAbove(cppSources.length, 10);

        assert.isTrue(
          normalized.some((source) =>
            source.endsWith("/apps/mobile-nitro/Modules/T3Platform/ios/HybridT3Platform.swift"),
          ),
        );
        assert.isTrue(
          normalized.some((source) =>
            source.endsWith(
              "/apps/mobile-nitro/Modules/T3Platform/android/src/main/java/com/margelo/nitro/app/t3platform/HybridT3Platform.kt",
            ),
          ),
        );
        assert.isTrue(
          normalized.some((source) =>
            source.endsWith("/apps/mobile-nitro/Modules/T3Highlights/cpp/HybridT3Highlights.cpp"),
          ),
        );

        assert.isFalse(normalized.some((source) => source.endsWith("/Package.swift")));
        assert.isFalse(normalized.some((source) => source.includes("/nitrogen/")));
        assert.isFalse(normalized.some((source) => source.includes("/lexer/")));
        assert.isFalse(normalized.some((source) => source.includes("/Vendor/")));
      }),
  );

  it.effect("excludes generated and vendored directories while keeping Nitro module sources", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fixture = yield* makeFixtureRepo;

      const mobileOnly = yield* collectSources(fixture.mobileRoot, fixture.mobileRoot);
      assert.deepStrictEqual(
        mobileOnly.map((file) => path.relative(fixture.repoRoot, file).replaceAll("\\", "/")),
        [
          "apps/mobile/modules/t3-highlights/cpp/HybridT3Highlights.cpp",
          "apps/mobile/modules/t3-review-diff/tests/ios/main.swift",
          "apps/mobile/modules/t3-terminal/android/TerminalView.kt",
          "apps/mobile/modules/t3-terminal/ios/TerminalView.swift",
        ],
      );

      const combined = yield* collectAllNativeSources(fixture.targets);
      assert.deepStrictEqual(
        combined.map((file) => path.relative(fixture.repoRoot, file).replaceAll("\\", "/")),
        [
          "apps/mobile-nitro/Modules/T3Highlights/cpp/HybridT3Highlights.cpp",
          "apps/mobile-nitro/Modules/T3Highlights/cpp/SourceText.hpp",
          "apps/mobile-nitro/Modules/T3Platform/android/src/main/java/HybridT3Platform.kt",
          "apps/mobile-nitro/Modules/T3Platform/ios/HybridT3Platform.swift",
          "apps/mobile/modules/t3-highlights/cpp/HybridT3Highlights.cpp",
          "apps/mobile/modules/t3-review-diff/tests/ios/main.swift",
          "apps/mobile/modules/t3-terminal/android/TerminalView.kt",
          "apps/mobile/modules/t3-terminal/ios/TerminalView.swift",
        ],
      );
    }),
  );

  it.effect("enforces --strict-tools for missing swiftlint, ktlint, and detekt", () =>
    Effect.gen(function* () {
      // Non-strict preserves default behavior: missing swiftlint is tolerated while ktlint/detekt remain required.
      yield* requireNativeTools({
        strictTools: false,
        hasSwiftSources: true,
        hasKotlinSources: true,
        available: { swiftlint: false, ktlint: true, detekt: true },
      });

      const missingKotlinError = yield* requireKotlinTools({
        ktlint: true,
        detekt: false,
      }).pipe(Effect.flip);
      assert.instanceOf(missingKotlinError, NativeStaticCheckMissingToolError);
      assert.deepStrictEqual(missingKotlinError.commands, ["detekt"]);

      // Strict mode rejects missing swiftlint explicitly.
      const strictSwiftError = yield* requireNativeTools({
        strictTools: true,
        hasSwiftSources: true,
        hasKotlinSources: true,
        available: { swiftlint: false, ktlint: true, detekt: true },
      }).pipe(Effect.flip);
      assert.instanceOf(strictSwiftError, NativeStaticCheckMissingToolError);
      assert.deepStrictEqual(strictSwiftError.commands, ["swiftlint"]);
      assert.include(strictSwiftError.message, "swiftlint is not installed");

      // Strict mode reports all missing tools together.
      const strictAllMissingError = yield* requireNativeTools({
        strictTools: true,
        hasSwiftSources: true,
        hasKotlinSources: true,
        available: { swiftlint: false, ktlint: false, detekt: false },
      }).pipe(Effect.flip);
      assert.instanceOf(strictAllMissingError, NativeStaticCheckMissingToolError);
      assert.deepStrictEqual(strictAllMissingError.commands, ["swiftlint", "ktlint", "detekt"]);
      assert.include(
        strictAllMissingError.message,
        "swiftlint, ktlint, and detekt are not installed",
      );
    }),
  );

  it.effect(
    "runs linters per target, honors .swiftlint.yml scoping, and enforces strictTools",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixtureRepo;
        const invoked: Array<{
          readonly command: string;
          readonly args: ReadonlyArray<string>;
          readonly cwd: string;
        }> = [];
        const recordCommand = (command: string, args: ReadonlyArray<string>, cwd: string) =>
          Effect.sync(() => {
            invoked.push({ command, args, cwd });
          });

        // Strict mode fails fast without invoking any linter when swiftlint is absent.
        const strictError = yield* runNativeStaticChecks({
          strictTools: true,
          repoRoot: fixture.repoRoot,
          mobileConfigRoot: fixture.mobileRoot,
          targets: fixture.targets,
          checkTool: (tool: NativeToolCommand) => Effect.succeed(tool !== "swiftlint"),
          execCommand: recordCommand,
        }).pipe(Effect.flip);
        assert.instanceOf(strictError, NativeStaticCheckMissingToolError);
        assert.deepStrictEqual(strictError.commands, ["swiftlint"]);
        assert.strictEqual(invoked.length, 0);

        // Default mode skips missing swiftlint once and runs ktlint + detekt per target.
        const defaultResult = yield* runNativeStaticChecks({
          strictTools: false,
          repoRoot: fixture.repoRoot,
          mobileConfigRoot: fixture.mobileRoot,
          targets: fixture.targets,
          checkTool: (tool: NativeToolCommand) => Effect.succeed(tool !== "swiftlint"),
          execCommand: recordCommand,
        });
        assert.deepStrictEqual(defaultResult.skippedTools, ["swiftlint"]);
        assert.deepStrictEqual(defaultResult.advisoryFailures, []);
        assert.deepStrictEqual(
          invoked.map((entry) => ({
            command: entry.command,
            cwd: entry.cwd,
            args: entry.args.map((arg) => arg.replaceAll("\\", "/")),
          })),
          [
            {
              command: "ktlint",
              cwd: fixture.mobileRoot,
              args: ["modules/t3-terminal/android/TerminalView.kt"],
            },
            {
              command: "detekt",
              cwd: fixture.mobileRoot,
              args: [
                "--config",
                "detekt.yml",
                "--input",
                "modules/t3-terminal/android/TerminalView.kt",
                "--build-upon-default-config",
              ],
            },
            {
              command: "ktlint",
              cwd: fixture.repoRoot,
              args: [
                "apps/mobile-nitro/Modules/T3Platform/android/src/main/java/HybridT3Platform.kt",
              ],
            },
            {
              command: "detekt",
              cwd: fixture.repoRoot,
              args: [
                "--config",
                "apps/mobile/detekt.yml",
                "--input",
                "apps/mobile-nitro/Modules/T3Platform/android/src/main/java/HybridT3Platform.kt",
                "--build-upon-default-config",
              ],
            },
          ],
        );

        // When all tools are present:
        // - apps/mobile runs swiftlint without explicit paths from apps/mobile so .swiftlint.yml
        //   included/excluded rules filter out tests/ios/main.swift.
        // - apps/mobile-nitro/Modules runs swiftlint without --strict in advisory mode.
        invoked.length = 0;
        const fullResult = yield* runNativeStaticChecks({
          strictTools: true,
          repoRoot: fixture.repoRoot,
          mobileConfigRoot: fixture.mobileRoot,
          targets: fixture.targets,
          checkTool: () => Effect.succeed(true),
          execCommand: recordCommand,
        });
        assert.deepStrictEqual(fullResult.skippedTools, []);
        assert.deepStrictEqual(fullResult.advisoryFailures, []);
        assert.deepStrictEqual(
          invoked.map((entry) => ({
            command: entry.command,
            cwd: entry.cwd,
            args: entry.args.map((arg) => arg.replaceAll("\\", "/")),
          })),
          [
            {
              command: "swiftlint",
              cwd: fixture.mobileRoot,
              args: ["lint", "--config", ".swiftlint.yml", "--strict"],
            },
            {
              command: "ktlint",
              cwd: fixture.mobileRoot,
              args: ["modules/t3-terminal/android/TerminalView.kt"],
            },
            {
              command: "detekt",
              cwd: fixture.mobileRoot,
              args: [
                "--config",
                "detekt.yml",
                "--input",
                "modules/t3-terminal/android/TerminalView.kt",
                "--build-upon-default-config",
              ],
            },
            {
              command: "swiftlint",
              cwd: fixture.repoRoot,
              args: [
                "lint",
                "--config",
                "apps/mobile/.swiftlint.yml",
                "apps/mobile-nitro/Modules/T3Platform/ios/HybridT3Platform.swift",
              ],
            },
            {
              command: "ktlint",
              cwd: fixture.repoRoot,
              args: [
                "apps/mobile-nitro/Modules/T3Platform/android/src/main/java/HybridT3Platform.kt",
              ],
            },
            {
              command: "detekt",
              cwd: fixture.repoRoot,
              args: [
                "--config",
                "apps/mobile/detekt.yml",
                "--input",
                "apps/mobile-nitro/Modules/T3Platform/android/src/main/java/HybridT3Platform.kt",
                "--build-upon-default-config",
              ],
            },
          ],
        );
      }),
  );

  it.effect(
    "keeps apps/mobile strict while treating apps/mobile-nitro/Modules command exits as advisory",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixtureRepo;

        // Non-zero lint exits on advisory mobile-nitro target are reported without failing strict checks.
        const advisoryResult = yield* runNativeStaticChecks({
          strictTools: true,
          repoRoot: fixture.repoRoot,
          mobileConfigRoot: fixture.mobileRoot,
          targets: fixture.targets,
          checkTool: () => Effect.succeed(true),
          execCommand: (command, args, cwd) =>
            cwd === fixture.repoRoot
              ? Effect.fail(
                  new NativeStaticCheckCommandError({
                    command,
                    argumentCount: args.length,
                    cwd,
                    shell: false,
                    exitCode: command === "ktlint" ? 1 : 2,
                  }),
                )
              : Effect.void,
        });
        assert.deepStrictEqual(advisoryResult.advisoryFailures, [
          { target: "apps/mobile-nitro/Modules", tool: "swiftlint", exitCode: 2 },
          { target: "apps/mobile-nitro/Modules", tool: "ktlint", exitCode: 1 },
          { target: "apps/mobile-nitro/Modules", tool: "detekt", exitCode: 2 },
        ]);

        // Non-zero lint exits on strict apps/mobile still fail the check.
        const strictFailure = yield* runNativeStaticChecks({
          strictTools: true,
          repoRoot: fixture.repoRoot,
          mobileConfigRoot: fixture.mobileRoot,
          targets: fixture.targets,
          checkTool: () => Effect.succeed(true),
          execCommand: (command, args, cwd) =>
            cwd === fixture.mobileRoot && command === "swiftlint"
              ? Effect.fail(
                  new NativeStaticCheckCommandError({
                    command,
                    argumentCount: args.length,
                    cwd,
                    shell: false,
                    exitCode: 2,
                  }),
                )
              : Effect.void,
        }).pipe(Effect.flip);
        assert.instanceOf(strictFailure, NativeStaticCheckCommandError);
        assert.strictEqual(strictFailure.command, "swiftlint");

        // Process spawn errors on advisory targets still fail rather than being swallowed.
        const spawnFailure = yield* runNativeStaticChecks({
          strictTools: true,
          repoRoot: fixture.repoRoot,
          mobileConfigRoot: fixture.mobileRoot,
          targets: fixture.targets,
          checkTool: () => Effect.succeed(true),
          execCommand: (command, args, cwd) =>
            cwd === fixture.repoRoot && command === "swiftlint"
              ? Effect.fail(
                  new NativeStaticCheckProcessError({
                    operation: "spawn",
                    command,
                    argumentCount: args.length,
                    cwd,
                    shell: false,
                    cause: new Error("ENOENT"),
                  }),
                )
              : Effect.void,
        }).pipe(Effect.flip);
        assert.instanceOf(spawnFailure, NativeStaticCheckProcessError);
        assert.strictEqual(spawnFailure.command, "swiftlint");
      }),
  );

  it.effect("parses the --strict-tools CLI flag with false as default", () =>
    Effect.gen(function* () {
      const seen: Array<boolean | undefined> = [];
      const command = makeMobileNativeStaticCheckCommand((options) =>
        Effect.sync(() => {
          seen.push(options.strictTools);
        }),
      );
      const runWith = Command.runWith(command, { version: "0.0.0" });

      yield* runWith([]);
      yield* runWith(["--strict-tools"]);

      assert.deepStrictEqual(seen, [false, true]);
    }),
  );
});
