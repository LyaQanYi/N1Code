#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot CI check; synchronous Node APIs keep it small.
// Fails when a committed GT catalog drifts from the source (`gt generate --check`), or when an
// apps/web locale exceeds its untranslated long-string budget outside the explicit allowlist.
// Needs no GT credentials or network.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const APPS = ["apps/web", "apps/mobile", "apps/desktop"] as const;
const MIN_UNTRANSLATED_LENGTH = 20;
const ASCII_WORD_RE = /[a-zA-Z]{3,}/;
const MAX_SAMPLE_KEYS = 5;

// Long English spec/brand names that intentionally remain verbatim in non-English locales.
const INTENTIONAL_ENGLISH_VALUES = new Set<string>(["Conventional Commits"]);

// Web locales are enforced at 0 untranslated long strings; zh holds its untouched pre-existing
// baseline ratchet until translated so neither zh nor any other locale can regress.
const ENFORCED_APP_BUDGETS: Readonly<
  Record<string, { defaultMax: number; localeMax?: Readonly<Record<string, number>> }>
> = {
  "apps/web": { defaultMax: 0, localeMax: { zh: 24 } },
};

interface UntranslatedEntry {
  readonly key: string;
  readonly text: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Measures the longest single rendered branch for plural/select AST nodes so one-word cognates
// like French "conversation"/"conversations" are not summed across branches.
function extractRenderedText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    if (value.length === 1 && typeof value[0] === "string") return "";
    if (
      value.length === 3 &&
      typeof value[0] === "string" &&
      (value[1] === "select" || value[1] === "plural") &&
      isRecord(value[2])
    ) {
      let longest = "";
      for (const branch of Object.values(value[2])) {
        const rendered = extractRenderedText(branch);
        if (rendered.length > longest.length) longest = rendered;
      }
      return longest;
    }
    return value.map(extractRenderedText).join("");
  }
  if (isRecord(value) && "c" in value) {
    return extractRenderedText(value.c);
  }
  return "";
}

function findUntranslatedLongEntries(
  enCatalog: Readonly<Record<string, unknown>>,
  localeCatalog: Readonly<Record<string, unknown>>,
): ReadonlyArray<UntranslatedEntry> {
  const untranslated: Array<UntranslatedEntry> = [];
  for (const [key, enValue] of Object.entries(enCatalog)) {
    if (!(key in localeCatalog)) continue;
    if (JSON.stringify(localeCatalog[key]) !== JSON.stringify(enValue)) continue;
    const text = extractRenderedText(enValue).trim();
    if (text.length < MIN_UNTRANSLATED_LENGTH) continue;
    if (!ASCII_WORD_RE.test(text)) continue;
    if (INTENTIONAL_ENGLISH_VALUES.has(text)) continue;
    untranslated.push({ key, text });
  }
  return untranslated;
}

function formatSnippet(text: string): string {
  return text.length > 72 ? `${text.slice(0, 69)}...` : text;
}

const root = NodePath.resolve(import.meta.dirname, "..");
let catalogDriftFailed = false;
let untranslatedGuardFailed = false;
const untranslatedSummaries: Array<string> = [];

for (const app of APPS) {
  // The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
  const gt = NodeChildProcess.spawnSync(
    process.execPath,
    ["node_modules/gt/bin/main.js", "generate", "--check"],
    { cwd: NodePath.join(root, app), encoding: "utf8" },
  );
  if (gt.status !== 0) {
    catalogDriftFailed = true;
    console.error(`${app}: catalogs are out of date\n${gt.stdout}${gt.stderr}`);
  }

  const translationsDir = NodePath.join(root, app, "src/i18n/translations");
  const enPath = NodePath.join(translationsDir, "en.json");
  if (!NodeFS.existsSync(enPath)) continue;

  const enCatalog: Record<string, unknown> = JSON.parse(NodeFS.readFileSync(enPath, "utf8"));
  const localeFiles = NodeFS.readdirSync(translationsDir)
    .filter((file) => file.endsWith(".json") && file !== "en.json")
    .toSorted();

  const budget = ENFORCED_APP_BUDGETS[app];
  const nonZeroCounts: Array<string> = [];
  let zeroCount = 0;

  for (const file of localeFiles) {
    const locale = file.slice(0, -".json".length);
    const localeCatalog: Record<string, unknown> = JSON.parse(
      NodeFS.readFileSync(NodePath.join(translationsDir, file), "utf8"),
    );
    const untranslated = findUntranslatedLongEntries(enCatalog, localeCatalog);
    if (untranslated.length === 0) {
      zeroCount += 1;
    } else {
      nonZeroCounts.push(`${locale}=${untranslated.length}`);
    }

    if (budget !== undefined) {
      const maxAllowed = budget.localeMax?.[locale] ?? budget.defaultMax;
      if (untranslated.length > maxAllowed) {
        untranslatedGuardFailed = true;
        const samples = untranslated
          .slice(0, MAX_SAMPLE_KEYS)
          .map((entry) => `  - ${entry.key}: ${JSON.stringify(formatSnippet(entry.text))}`)
          .join("\n");
        const remaining =
          untranslated.length > MAX_SAMPLE_KEYS
            ? `\n  ... and ${untranslated.length - MAX_SAMPLE_KEYS} more`
            : "";
        console.error(
          `${app}/${locale}.json: ${untranslated.length} untranslated long string(s) (>=${MIN_UNTRANSLATED_LENGTH} chars, max allowed ${maxAllowed}):\n${samples}${remaining}`,
        );
      }
    }
  }

  const detail =
    nonZeroCounts.length === 0
      ? `0 across all ${localeFiles.length} locales`
      : zeroCount > 0
        ? `${nonZeroCounts.join(", ")} (${zeroCount} other locale(s): 0)`
        : nonZeroCounts.join(", ");
  untranslatedSummaries.push(`${app}: ${detail}`);
}

for (const line of untranslatedSummaries) {
  console.log(`i18n untranslated long strings (>=${MIN_UNTRANSLATED_LENGTH} chars): ${line}`);
}

if (catalogDriftFailed || untranslatedGuardFailed) {
  if (catalogDriftFailed) {
    console.error(
      "\nRun `vp run i18n:generate` in the app, then translate any new keys in every locale catalog.",
    );
  }
  if (untranslatedGuardFailed) {
    console.error(
      `\nTranslate the reported long English strings in apps/web/src/i18n/translations/*.json (or add intentional brand/technical copy to INTENTIONAL_ENGLISH_VALUES in scripts/i18n-check.ts).`,
    );
  }
  process.exitCode = 1;
} else {
  console.log(`i18n catalogs match the source in ${APPS.join(", ")}.`);
}
