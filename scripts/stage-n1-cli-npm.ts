#!/usr/bin/env node
// Stages a clean, self-contained `@n1-code/cli` npm package directory from `apps/server/dist`
// with only the public external runtime dependencies (no workspace:* or catalog: specifiers).
// Usage: node scripts/stage-n1-cli-npm.ts --output-dir <dir> [--version <semver>]

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { fromJsonStringPretty } from "@n1code/shared/schemaJson";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import { selectCliRuntimeExternalDependencies } from "./lib/cli-external-packages.ts";

class StageN1CliNpmError extends Schema.TaggedError<StageN1CliNpmError>()("StageN1CliNpmError", {
  message: Schema.String,
}) {}

const PackageJsonSchema = Schema.Record(Schema.String, Schema.Unknown);
const PackageJsonPretty = fromJsonStringPretty(PackageJsonSchema);
const decodePackageJson = Schema.decodeUnknownEffect(PackageJsonPretty);
const encodePackageJson = Schema.encodeEffect(PackageJsonPretty);

function readCatalogVersions(text: string): Record<string, string> {
  const catalog: Record<string, string> = {};
  let inCatalog = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      inCatalog = line.trim() === "catalog:";
      continue;
    }
    if (!inCatalog) continue;
    const match = /^\s+["']?([^"':\s]+)["']?:\s+["']?([^"'\s#]+)["']?/.exec(line);
    if (match?.[1] && match[2]) {
      catalog[match[1]] = match[2];
    }
  }
  return catalog;
}

const stageN1CliNpm = Effect.fn("stageN1CliNpm")(function* (input: {
  readonly outputDir: string;
  readonly version: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const resolvedOutputDir = path.resolve(repoRoot, input.outputDir);
  const serverDir = path.join(repoRoot, "apps/server");
  const serverDistDir = path.join(serverDir, "dist");
  const binPath = path.join(serverDistDir, "bin.mjs");

  if (!(yield* fs.exists(binPath))) {
    return yield* new StageN1CliNpmError({
      message: `Missing ${binPath}. Run \`vp run --filter @n1-code/cli build\` first.`,
    });
  }

  const serverPkg = yield* decodePackageJson(
    yield* fs.readFileString(path.join(serverDir, "package.json")),
  );
  const rootPkg = yield* decodePackageJson(
    yield* fs.readFileString(path.join(repoRoot, "package.json")),
  );
  const catalog = readCatalogVersions(
    yield* fs.readFileString(path.join(repoRoot, "pnpm-workspace.yaml")),
  );

  const rawDeps =
    typeof serverPkg.dependencies === "object" && serverPkg.dependencies !== null
      ? (serverPkg.dependencies as Record<string, string>)
      : {};
  const externalDeps = selectCliRuntimeExternalDependencies(rawDeps);
  const resolvedDeps: Record<string, string> = {};
  for (const [depName, spec] of Object.entries(externalDeps)) {
    if (spec.startsWith("workspace:")) {
      return yield* new StageN1CliNpmError({
        message: `Refusing to publish workspace dependency: ${depName}@${spec}`,
      });
    }
    if (spec === "catalog:") {
      const pinned = catalog[depName];
      if (!pinned) {
        return yield* new StageN1CliNpmError({
          message: `Missing catalog version for external CLI dependency: ${depName}`,
        });
      }
      resolvedDeps[depName] = pinned;
    } else {
      resolvedDeps[depName] = spec;
    }
  }

  const migrationsDir = path.join(serverDir, "src/persistence/Migrations");
  const migrationIds = (yield* fs.readDirectory(migrationsDir)).flatMap((name) => {
    const id = /^(\d+)_\w+\.ts$/.exec(name)?.[1];
    return id === undefined ? [] : [Number(id)];
  });
  const databaseMigration = Math.max(0, ...migrationIds);

  const versionOverride = Option.isSome(input.version) ? input.version.value.trim() : "";
  const resolvedVersion =
    versionOverride || (typeof serverPkg.version === "string" ? serverPkg.version : "0.1.0");
  const pkgName = typeof serverPkg.name === "string" ? serverPkg.name : "@n1-code/cli";
  const stagedPkg: Record<string, unknown> = {
    name: pkgName,
    version: resolvedVersion,
    description:
      "N1 Code — local-first, zero-telemetry AI coding workbench & multi-agent orchestrator CLI.",
    license: typeof serverPkg.license === "string" ? serverPkg.license : "MIT",
    type: typeof serverPkg.type === "string" ? serverPkg.type : "module",
    publishConfig: { access: "public" },
    repository: serverPkg.repository ?? {
      type: "git",
      url: "https://github.com/LyaQanYi/N1Code.git",
      directory: "apps/server",
    },
    homepage: "https://github.com/LyaQanYi/N1Code",
    bugs: { url: "https://github.com/LyaQanYi/N1Code/issues" },
    engines: rootPkg.engines ?? { node: ">=24.0.0" },
    bin: serverPkg.bin ?? { n1: "./dist/bin.mjs" },
    files: ["dist", "README.md", "LICENSE"],
    t3code: { databaseMigration },
    dependencies: resolvedDeps,
  };

  yield* fs.remove(resolvedOutputDir, { recursive: true, force: true });
  yield* fs.makeDirectory(resolvedOutputDir, { recursive: true });
  const stagedDistDir = path.join(resolvedOutputDir, "dist");
  yield* fs.copy(serverDistDir, stagedDistDir);

  // Strip .map sourcemaps from the published CLI package to cut tarball size ~50%.
  const pendingDirs: Array<string> = [stagedDistDir];
  while (pendingDirs.length > 0) {
    const dir = pendingDirs.pop()!;
    const entries = yield* fs.readDirectory(dir);
    for (const entry of entries) {
      const fullPath = path.join(dir, entry);
      const stat = yield* fs.stat(fullPath);
      if (stat.type === "Directory") {
        pendingDirs.push(fullPath);
      } else if (entry.endsWith(".map")) {
        yield* fs.remove(fullPath, { force: true });
      }
    }
  }

  yield* fs.copyFile(path.join(repoRoot, "README.md"), path.join(resolvedOutputDir, "README.md"));
  yield* fs.copyFile(path.join(repoRoot, "LICENSE"), path.join(resolvedOutputDir, "LICENSE"));
  const encodedPkg = yield* encodePackageJson(stagedPkg);
  yield* fs.writeFileString(path.join(resolvedOutputDir, "package.json"), `${encodedPkg}\n`);

  yield* Console.log(
    `[stage-n1-cli-npm] Staged ${pkgName}@${resolvedVersion} -> ${resolvedOutputDir} (${Object.keys(resolvedDeps).length} external deps)`,
  );
});

const command = Command.make(
  "stage-n1-cli-npm",
  {
    outputDir: Flag.String("output-dir").pipe(
      Flag.withDescription("Target directory for the staged npm package."),
    ),
    version: Flag.String("version").pipe(
      Flag.withDescription("Optional version override (defaults to apps/server/package.json)."),
      Flag.optional,
    ),
  },
  stageN1CliNpm,
).pipe(
  Command.withDescription(
    "Stage a clean, self-contained @n1-code/cli npm package directory from apps/server/dist.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
