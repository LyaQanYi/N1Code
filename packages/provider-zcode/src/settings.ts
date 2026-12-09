// Shared with the client settings form; keep schema code browser-safe.
import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  trimUnescapedCliArgEdges,
} from "@t3tools/contracts";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const ZCODE_DEFAULT_BINARY = "zcode";
export const ZCODE_MACOS_APP_BUNDLE_SCRIPT =
  "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs";
export const ZCODE_MACOS_HELPER_BINARY =
  "/Applications/ZCode.app/Contents/Frameworks/ZCode Helper.app/Contents/MacOS/ZCode Helper";
export const ZCODE_MACOS_ELECTRON_BINARY = "/Applications/ZCode.app/Contents/MacOS/ZCode";

export const ZCODE_DATA_BASE_DIR_ENV_VAR = "ZCODE_DATA_BASE_DIR";
export const ZCODE_HOME_ENV_VAR = "ZCODE_HOME";
export const ZCODE_BIGMODEL_API_KEY_ENV_VAR = "BIGMODEL_API_KEY";
export const ZCODE_ZAI_API_KEY_ENV_VAR = "ZAI_API_KEY";
export const ZCODE_BIGMODEL_USAGE_API_KEY_ENV_VAR = "ZCODE_BIGMODEL_USAGE_API_KEY";
export const ZCODE_BIGMODEL_USAGE_QUOTA_URL_ENV_VAR = "ZCODE_BIGMODEL_USAGE_QUOTA_URL";

export const ZCODE_DEFAULT_MODEL = "GLM-5.4";
export const ZCODE_DEFAULT_TEXT_GENERATION_MODEL = "GLM-5.3-Flash";
export const ZCODE_DEFAULT_THOUGHT_LEVELS = ["low", "high", "max"] as const;
export const ZCODE_DEFAULT_THOUGHT_LEVEL = "max";

export const ZcodeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting(ZCODE_DEFAULT_BINARY).pipe(
      Schema.annotateKey({
        title: "Binary path",
        description:
          "Path to the ZCode CLI binary or `zcode.cjs` script. Leave blank to auto-detect `zcode` on PATH or the installed ZCode Desktop app bundle.",
        providerSettingsForm: { placeholder: ZCODE_DEFAULT_BINARY, clearWhenEmpty: "omit" },
      }),
    ),
    launchArgs: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description:
          "Extra CLI flags passed to `zcode app-server` (for example `--locale en-US`).",
        providerSettingsForm: {
          placeholder: "--locale en-US",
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
export type ZcodeSettings = typeof ZcodeSettings.Type;

export function resolveZcodeDataBaseDir(
  environment: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const dataBase = environment[ZCODE_DATA_BASE_DIR_ENV_VAR]?.trim();
  if (dataBase && dataBase.length > 0) return dataBase;
  const home = environment[ZCODE_HOME_ENV_VAR]?.trim();
  if (home && home.length > 0) return home;
  return undefined;
}

const RESERVED_ZCODE_APP_SERVER_FLAGS = new Set([
  "-h",
  "--help",
  "-V",
  "--version",
  "--surface",
  "--cwd",
]);

export type ZcodeLaunchArgsResolution =
  | { readonly ok: true; readonly args: ReadonlyArray<string> }
  | { readonly ok: false; readonly message: string };

export function resolveZcodeLaunchArgs(launchArgs: string): ZcodeLaunchArgsResolution {
  const trimmed = trimUnescapedCliArgEdges(launchArgs);
  if (trimmed.length === 0) return { ok: true, args: [] };
  const args = tokenizeCliArgs(trimmed);
  for (const arg of args) {
    if (arg === "--") {
      return {
        ok: false,
        message: "ZCode launch arguments cannot include positional arguments.",
      };
    }
    const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (RESERVED_ZCODE_APP_SERVER_FLAGS.has(flag)) {
      return {
        ok: false,
        message: `ZCode launch argument '${flag}' is controlled by N1 Code and cannot be overridden.`,
      };
    }
  }
  return { ok: true, args };
}
