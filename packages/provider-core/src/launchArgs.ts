// Shared with client settings schemas; keep browser- and React Native-safe.
import { trimUnescapedCliArgEdges } from "@n1code/contracts";
import { tokenizeCliArgs } from "@n1code/shared/cliArgs";

export type LaunchArgsResolution =
  | { readonly ok: true; readonly args: ReadonlyArray<string> }
  | { readonly ok: false; readonly message: string };

export interface ParseLaunchArgsOptions {
  /** Human-readable provider label used in error messages. */
  readonly providerLabel: string;
  /** Flags controlled by N1 Code that may not be overridden (exact match or `--flag=value`). */
  readonly reservedFlags: ReadonlySet<string>;
  /**
   * `"reserved-only"` (default) rejects unclosed quotes, `--`, and reserved flags.
   * `"strict"` also enforces known value/boolean flag shapes and rejects unknown short flags
   * and positional arguments.
   */
  readonly mode?: "reserved-only" | "strict" | undefined;
  /** In `"strict"` mode, flags that require a following value token. */
  readonly flagsWithValues?: ReadonlySet<string> | undefined;
  /** In `"strict"` mode, boolean flags that do not consume a following token. */
  readonly flagsWithoutValues?: ReadonlySet<string> | undefined;
  /** Noun used in positional-argument error messages (defaults to `argument` / `arguments`). */
  readonly positionalLabel?: { readonly singular: string; readonly plural: string } | undefined;
}

function hasUnclosedCliQuote(args: string): boolean {
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const char = args[index];
    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined;
      } else if (char === "\\" && quote === '"') {
        const next = args[index + 1];
        if (next !== undefined && ['"', "\\", "$", "`"].includes(next)) {
          index += 1;
        }
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
    } else if (char === "\\") {
      const next = args[index + 1];
      if (next !== undefined && /[\s'"]/u.test(next)) {
        index += 1;
      }
    }
  }
  return quote !== undefined;
}

function matchReservedFlag(arg: string, reservedFlags: ReadonlySet<string>): string | undefined {
  if (reservedFlags.has(arg)) return arg;
  const equalsIndex = arg.indexOf("=");
  if (equalsIndex > 0) {
    const flag = arg.slice(0, equalsIndex);
    if (reservedFlags.has(flag)) return flag;
  }
  // Short options parse bundled (`-hv`) and with attached values (`-pX`), so any letter can select one.
  if (arg.length > 2 && arg.startsWith("-") && !arg.startsWith("--")) {
    for (const letter of arg.slice(1, equalsIndex > 0 ? equalsIndex : undefined)) {
      const flag = `-${letter}`;
      if (reservedFlags.has(flag)) return flag;
    }
  }
  return undefined;
}

export function parseLaunchArgs(
  launchArgs: string,
  options: ParseLaunchArgsOptions,
): LaunchArgsResolution {
  const { providerLabel, reservedFlags } = options;
  const singular = options.positionalLabel?.singular ?? "argument";
  const plural = options.positionalLabel?.plural ?? "arguments";

  if (hasUnclosedCliQuote(launchArgs)) {
    return {
      ok: false,
      message: `${providerLabel} launch arguments contain an unclosed quote.`,
    };
  }

  const trimmed = trimUnescapedCliArgEdges(launchArgs);
  if (trimmed.length === 0) return { ok: true, args: [] };

  const args = tokenizeCliArgs(trimmed);
  if (options.mode !== "strict") {
    for (const arg of args) {
      if (arg === "--") {
        return {
          ok: false,
          message: `${providerLabel} launch arguments cannot include positional ${plural}.`,
        };
      }
      const reserved = matchReservedFlag(arg, reservedFlags);
      if (reserved !== undefined) {
        return {
          ok: false,
          message: `${providerLabel} launch argument '${reserved}' is controlled by N1 Code and cannot be overridden.`,
        };
      }
    }
    return { ok: true, args };
  }

  const flagsWithValues = options.flagsWithValues;
  const flagsWithoutValues = options.flagsWithoutValues;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    const reserved = matchReservedFlag(arg, reservedFlags);
    if (reserved !== undefined) {
      return {
        ok: false,
        message: `${providerLabel} launch argument '${reserved}' is controlled by N1 Code and cannot be overridden.`,
      };
    }
    if (arg === "--") {
      return {
        ok: false,
        message: `${providerLabel} launch arguments cannot include positional ${plural}.`,
      };
    }
    const equalsIndex = arg.indexOf("=");
    if (equalsIndex > 0 && arg.startsWith("--")) {
      continue;
    }
    if (flagsWithValues?.has(arg)) {
      if (args[index + 1] === undefined) {
        return {
          ok: false,
          message: `${providerLabel} launch argument '${arg}' requires a value.`,
        };
      }
      index += 1;
      continue;
    }
    if (flagsWithoutValues?.has(arg)) {
      continue;
    }
    if (arg.startsWith("--")) {
      if (args[index + 1] !== undefined && !args[index + 1]!.startsWith("-")) {
        index += 1;
      }
      continue;
    }
    if (arg.startsWith("-")) {
      return {
        ok: false,
        message: `${providerLabel} launch argument '${arg}' is not supported by N1 Code.`,
      };
    }
    return {
      ok: false,
      message: `${providerLabel} launch arguments cannot include positional ${singular} '${arg}'.`,
    };
  }
  return { ok: true, args };
}
