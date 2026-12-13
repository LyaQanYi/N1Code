#!/usr/bin/env node
// Idempotent fork rebrand script: targeted @t3tools/* -> @n1code/* and CLI t3 -> @n1-code/cli (bin: n1) renames.
// Usage: node scripts/rebrand-n1.ts [--check]

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

class RebrandCheckError extends Schema.TaggedError<RebrandCheckError>()("RebrandCheckError", {
  message: Schema.String,
}) {}

const SCAN_DIRS = [
  "apps",
  "packages",
  "scripts",
  "infra",
  "evals",
  "oxlint-plugin-t3code",
  ".github",
  "docs",
  ".devcontainer",
  ".macroscope",
] as const;

const SCAN_ROOT_FILES = [
  "package.json",
  "knip.jsonc",
  "vite.config.ts",
  "pnpm-workspace.yaml",
] as const;

const EXCLUDED_DIRS = new Set([
  "node_modules",
  ".git",
  ".repos",
  ".plans",
  "patches",
  "third-party-licenses",
  "release",
  ".vite-plus",
  ".turbo",
  ".astro",
]);

const EXCLUDED_FILES = new Set([
  "scripts/rebrand-n1.ts",
  "scripts/rebrand-n1.test.ts",
  "LICENSE",
  "pnpm-lock.yaml",
]);

const ALLOWED_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".mjs",
  ".cjs",
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".md",
  ".sh",
  ".astro",
  ".ps1",
]);

// Recorded replay transcript assertion in claude_local_bash_task matches the raw
// `.ndjson` fixture verbatim. Keep that literal intact while updating imports.
const PRESERVED_LITERALS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "apps/server/src/orchestration-v2/testkit/fixtures/claude_local_bash_task/output.ts": [
    "vp run --filter @t3tools/web typecheck",
  ],
};

type RuleName =
  | "scope"
  | "server-manifest"
  | "server-service-keys"
  | "workspace-filters"
  | "task-graph"
  | "workspace-package-refs";

interface FileResult {
  readonly relPath: string;
  readonly counts: Record<RuleName, number>;
  readonly totalReplacements: number;
}

const RULE_NAMES: ReadonlyArray<RuleName> = [
  "scope",
  "server-manifest",
  "server-service-keys",
  "workspace-filters",
  "task-graph",
  "workspace-package-refs",
];

function isExcludedDirName(name: string): boolean {
  return EXCLUDED_DIRS.has(name) || name === "dist" || name.startsWith("dist-");
}

function isI18nTranslationJson(relPath: string): boolean {
  return relPath.endsWith(".json") && relPath.includes("/i18n/translations/");
}

function isTaskGraphFile(relPath: string): boolean {
  if (relPath.startsWith(".github/workflows/") && relPath.endsWith(".yml")) {
    return true;
  }
  return relPath.startsWith("apps/") && relPath.endsWith("/vite.config.ts");
}

function hasAllowedExtension(relPath: string): boolean {
  const dot = relPath.lastIndexOf(".");
  if (dot === -1) return false;
  return ALLOWED_EXTENSIONS.has(relPath.slice(dot));
}

function replaceWithCount(
  text: string,
  pattern: RegExp,
  replacement: string,
): { readonly next: string; readonly count: number } {
  let count = 0;
  const next = text.replace(pattern, (...args) => {
    count += 1;
    // Support $1 capture group substitution when present.
    const match = args[0] as string;
    const capture1 = typeof args[1] === "string" ? args[1] : "";
    return replacement.includes("$1")
      ? replacement.replaceAll("$1", capture1)
      : replacement === match
        ? match
        : replacement;
  });
  return { next, count };
}

function applyRules(
  relPath: string,
  original: string,
): { readonly content: string; readonly counts: Record<RuleName, number> } {
  const counts: Record<RuleName, number> = {
    scope: 0,
    "server-manifest": 0,
    "server-service-keys": 0,
    "workspace-filters": 0,
    "task-graph": 0,
    "workspace-package-refs": 0,
  };

  let text = original;

  // Shield preserved fixture literals before applying @t3tools/ -> @n1code/.
  const preserved = PRESERVED_LITERALS[relPath] ?? [];
  const placeholders: Array<{ readonly token: string; readonly literal: string }> = [];
  for (let i = 0; i < preserved.length; i += 1) {
    const literal = preserved[i]!;
    if (text.includes(literal)) {
      const token = `__N1_REBRAND_PRESERVE_${i}__`;
      placeholders.push({ token, literal });
      text = text.replaceAll(literal, token);
    }
  }

  // Rule 1: @t3tools/ -> @n1code/ across all allowed files.
  {
    const res = replaceWithCount(text, /@t3tools\//g, "@n1code/");
    text = res.next;
    counts.scope += res.count;
  }

  // Restore shielded fixture literals.
  for (const { token, literal } of placeholders) {
    text = text.replaceAll(token, literal);
  }

  // Rule 2: apps/server/package.json npm name ("t3"/"n1code" -> "@n1-code/cli"),
  // bin key ("t3" -> "n1"), and public publishConfig for the scoped package.
  if (relPath === "apps/server/package.json") {
    let nameCount = 0;
    text = text.replace(
      /^(\s*"name":\s*)"(?:t3|n1code)"(,?\s*)$/m,
      (_match, prefix: string, suffix: string) => {
        nameCount += 1;
        return `${prefix}"@n1-code/cli"${suffix}`;
      },
    );
    counts["server-manifest"] += nameCount;

    let binCount = 0;
    text = text.replace(
      /("bin":\s*\{\s*\n\s*)"t3"(:\s*"\.\/dist\/bin\.mjs")/,
      (_match, prefix: string, suffix: string) => {
        binCount += 1;
        return `${prefix}"n1"${suffix}`;
      },
    );
    counts["server-manifest"] += binCount;

    if (!text.includes('"publishConfig"')) {
      let publishConfigCount = 0;
      text = text.replace(/^(\s*"license":\s*"MIT",?\s*)$/m, (_match, line: string) => {
        publishConfigCount += 1;
        return `${line}\n  "publishConfig": {\n    "access": "public"\n  },`;
      });
      counts["server-manifest"] += publishConfigCount;
    }
  }

  // Rule 2b: Effect deterministic service/reference keys in apps/server derive from package.json name ("t3"/"n1code" -> "@n1-code/cli").
  if (relPath.startsWith("apps/server/") && relPath.endsWith(".ts")) {
    const res = replaceWithCount(
      text,
      /(>\s*\(\)\s*\(\s*|>\s*\(\s*)"(?:t3|n1code)\//g,
      '$1"@n1-code/cli/',
    );
    text = res.next;
    counts["server-service-keys"] += res.count;
  }

  // Rule 3: Targeted workspace `--filter` references to the `t3`/`n1code` server package.
  // Matches `--filter t3`, `--filter=t3`, `--filter '!t3'`, `--filter=t3...`,
  // while never matching `--filter t3code-relay` or other longer names.
  if (
    relPath === "package.json" ||
    relPath.startsWith("scripts/") ||
    relPath.startsWith(".github/")
  ) {
    let filterCount = 0;
    text = text.replace(
      /(--filter[= ]['"]?!?)(?:t3|n1code)(?=\.\.\.|['"\s]|$)/g,
      (_match, prefix: string) => {
        filterCount += 1;
        return `${prefix}@n1-code/cli`;
      },
    );
    counts["workspace-filters"] += filterCount;
  }

  // Rule 4: Vite+ task-graph references (`t3#build`/`n1code#build` -> `@n1-code/cli#build`).
  // Covers every apps/**/vite.config.ts and .github/workflows/*.yml, not two hardcoded paths.
  if (isTaskGraphFile(relPath)) {
    const res = replaceWithCount(text, /\b(?:t3|n1code)#build\b/g, "@n1-code/cli#build");
    text = res.next;
    counts["task-graph"] += res.count;
  }

  // Rule 5: Explicit workspace package-name references in workspace-graph tooling.
  if (relPath === "scripts/check-changed.ts") {
    const res = replaceWithCount(
      text,
      /affected\.includes\("(?:t3|n1code)"\)/g,
      'affected.includes("@n1-code/cli")',
    );
    text = res.next;
    counts["workspace-package-refs"] += res.count;
  }

  if (relPath === ".github/scripts/ci-changes.cjs") {
    const quotedRes = replaceWithCount(text, /"(?:t3|n1code)"/g, '"@n1-code/cli"');
    text = quotedRes.next;
    counts["workspace-package-refs"] += quotedRes.count;

    const buildOnlyRes = replaceWithCount(
      text,
      /const BUILD_ONLY_DEPS = \{ (?:t3|n1code): \[/g,
      'const BUILD_ONLY_DEPS = { "@n1-code/cli": [',
    );
    text = buildOnlyRes.next;
    counts["workspace-package-refs"] += buildOnlyRes.count;
  }

  return { content: text, counts };
}

const walkDirectory = Effect.fn("rebrandN1.walkDirectory")(function* (
  repoRoot: string,
  relDir: string,
  collected: Array<string>,
): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fullDir = path.join(repoRoot, relDir);
  const entries = yield* fs.readDirectory(fullDir).pipe(Effect.orElseSucceed(() => []));
  yield* Effect.forEach(
    entries,
    (entry) =>
      Effect.gen(function* () {
        const relChild = `${relDir}/${entry}`;
        if (EXCLUDED_FILES.has(relChild)) return;
        const fullChild = path.join(repoRoot, relChild);
        // Skip symlinks so we never traverse or mutate symlinked targets.
        const isSymlink = Option.isSome(yield* fs.readLink(fullChild).pipe(Effect.option));
        if (isSymlink) return;
        const info = yield* fs.stat(fullChild).pipe(Effect.option);
        if (Option.isNone(info)) return;
        if (info.value.type === "Directory") {
          if (isExcludedDirName(entry)) return;
          yield* walkDirectory(repoRoot, relChild, collected);
        } else if (info.value.type === "File") {
          if (!hasAllowedExtension(relChild)) return;
          if (isI18nTranslationJson(relChild)) return;
          collected.push(relChild);
        }
      }),
    { concurrency: 16 },
  );
});

const collectFiles = Effect.fn("rebrandN1.collectFiles")(function* (repoRoot: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const collected: Array<string> = [];

  for (const relFile of SCAN_ROOT_FILES) {
    if (EXCLUDED_FILES.has(relFile)) continue;
    const full = path.join(repoRoot, relFile);
    if (yield* fs.exists(full)) {
      collected.push(relFile);
    }
  }

  for (const dir of SCAN_DIRS) {
    if (yield* fs.exists(path.join(repoRoot, dir))) {
      yield* walkDirectory(repoRoot, dir, collected);
    }
  }

  collected.sort();
  return collected;
});

export const rebrandN1 = Effect.fn("rebrandN1")(function* (input: {
  readonly check: boolean;
  readonly cwd: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = Option.isSome(input.cwd)
    ? path.resolve(input.cwd.value)
    : yield* path.fromFileUrl(new URL("..", import.meta.url));

  const files = yield* collectFiles(repoRoot);
  const results = yield* Effect.forEach(
    files,
    (relPath) =>
      Effect.gen(function* () {
        const fullPath = path.join(repoRoot, relPath);
        const original = yield* fs.readFileString(fullPath);
        const { content, counts } = applyRules(relPath, original);
        const totalReplacements = RULE_NAMES.reduce((sum, rule) => sum + counts[rule], 0);
        if (totalReplacements === 0 || content === original) {
          return Option.none<FileResult>();
        }
        if (!input.check) {
          yield* fs.writeFileString(fullPath, content);
        }
        return Option.some<FileResult>({ relPath, counts, totalReplacements });
      }),
    { concurrency: 32 },
  );

  const changed = results.filter(Option.isSome).map((item) => item.value);
  const ruleTotals: Record<RuleName, number> = {
    scope: 0,
    "server-manifest": 0,
    "server-service-keys": 0,
    "workspace-filters": 0,
    "task-graph": 0,
    "workspace-package-refs": 0,
  };
  let grandTotal = 0;
  for (const item of changed) {
    grandTotal += item.totalReplacements;
    for (const rule of RULE_NAMES) {
      ruleTotals[rule] += item.counts[rule];
    }
  }

  const modeLabel = input.check ? "DRY RUN (--check)" : "APPLIED";
  yield* Console.log(`[rebrand-n1] ${modeLabel}`);
  yield* Console.log(`  Scanned files:      ${files.length}`);
  yield* Console.log(`  Files to change:    ${changed.length}`);
  yield* Console.log(`  Total replacements: ${grandTotal}`);
  for (const rule of RULE_NAMES) {
    yield* Console.log(`    - ${rule}: ${ruleTotals[rule]}`);
  }

  const targetedFiles = changed.filter(
    (item) =>
      item.counts["server-manifest"] > 0 ||
      item.counts["workspace-filters"] > 0 ||
      item.counts["task-graph"] > 0 ||
      item.counts["workspace-package-refs"] > 0,
  );
  if (targetedFiles.length > 0) {
    yield* Console.log("  Targeted non-scope files:");
    for (const item of targetedFiles) {
      const details = RULE_NAMES.filter((rule) => item.counts[rule] > 0)
        .map((rule) => `${rule}=${item.counts[rule]}`)
        .join(", ");
      yield* Console.log(`    * ${item.relPath} (${details})`);
    }
  }

  if (input.check && changed.length > 0) {
    const paths = changed.map((item) => `    * ${item.relPath}`).join("\n");
    return yield* new RebrandCheckError({
      message: `[rebrand-n1] --check found ${changed.length} file(s) that still need rebranding:\n${paths}`,
    });
  }
});

const command = Command.make(
  "rebrand-n1",
  {
    check: Flag.Boolean("check").pipe(
      Flag.withDescription("Dry-run: report files and replacement counts without writing."),
      Flag.withDefault(false),
    ),
    cwd: Flag.String("cwd").pipe(
      Flag.withDescription("Repository root to scan (defaults to this repository)."),
      Flag.optional,
    ),
  },
  rebrandN1,
).pipe(
  Command.withDescription(
    "Idempotently rename @t3tools/* scope to @n1code/* and CLI workspace package t3 to @n1-code/cli (bin: n1).",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
