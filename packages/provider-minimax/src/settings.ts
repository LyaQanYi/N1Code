import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  trimUnescapedCliArgEdges,
} from "@n1code/contracts";
import { tokenizeCliArgs } from "@n1code/shared/cliArgs";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const MINIMAX_DEFAULT_BINARY = "mcode";
export const MINIMAX_NPM_PACKAGE_NAME = "@minimax-ai/code";
export const MINIMAX_API_KEY_ENV_VAR = "MINIMAX_API_KEY";
export const MINIMAX_DATA_DIR_ENV_VAR = "MINIMAX_DATA_DIR";

/** Sentinel slug that lets MiniMax Code keep its session default model. */
export const MINIMAX_DEFAULT_MODEL = "default";
export const MINIMAX_DEFAULT_TEXT_GENERATION_MODEL = "minimax/MiniMax-M3.1-Flash";

export const MinimaxSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting(MINIMAX_DEFAULT_BINARY).pipe(
      Schema.annotateKey({
        title: "Binary path",
        description:
          "Path to the MiniMax Code CLI binary. Leave blank to auto-detect `mcode` on PATH or under `~/.minimax-code/bin/mcode`.",
        providerSettingsForm: { placeholder: MINIMAX_DEFAULT_BINARY, clearWhenEmpty: "omit" },
      }),
    ),
    launchArgs: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description:
          "Extra CLI flags passed to `mcode acp` (for example `--append-system-prompt`).",
        providerSettingsForm: {
          placeholder: '--append-system-prompt "..."',
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "launchArgs"],
  },
);
export type MinimaxSettings = typeof MinimaxSettings.Type;

export function resolveMinimaxDataDir(environment: NodeJS.ProcessEnv): string | undefined {
  const value = environment[MINIMAX_DATA_DIR_ENV_VAR]?.trim();
  return value && value.length > 0 ? value : undefined;
}

const RESERVED_MINIMAX_ACP_FLAGS = new Set(["-h", "--help", "-V", "--version"]);

export type MinimaxLaunchArgsResolution =
  | { readonly ok: true; readonly args: ReadonlyArray<string> }
  | { readonly ok: false; readonly message: string };

export function resolveMinimaxLaunchArgs(launchArgs: string): MinimaxLaunchArgsResolution {
  const trimmed = trimUnescapedCliArgEdges(launchArgs);
  if (trimmed.length === 0) return { ok: true, args: [] };
  const args = tokenizeCliArgs(trimmed);
  for (const arg of args) {
    if (arg === "--") {
      return {
        ok: false,
        message: "MiniMax Code launch arguments cannot include positional arguments.",
      };
    }
    const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (RESERVED_MINIMAX_ACP_FLAGS.has(flag)) {
      return {
        ok: false,
        message: `MiniMax Code launch argument '${flag}' is controlled by N1 Code and cannot be overridden.`,
      };
    }
  }
  return { ok: true, args };
}
