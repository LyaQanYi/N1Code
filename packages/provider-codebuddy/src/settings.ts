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

export const CODEBUDDY_DEFAULT_BINARY = "codebuddy";
export const CODEBUDDY_NPM_PACKAGE_NAME = "@tencent-ai/codebuddy-code";
export const WORKBUDDY_MACOS_BUNDLED_CLI =
  "/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy";

export const CODEBUDDY_API_KEY_ENV_VAR = "CODEBUDDY_API_KEY";
export const CODEBUDDY_AUTH_TOKEN_ENV_VAR = "CODEBUDDY_AUTH_TOKEN";
export const CODEBUDDY_INTERNET_ENV_VAR = "CODEBUDDY_INTERNET_ENVIRONMENT";
export const CODEBUDDY_CONFIG_DIR_ENV_VAR = "CODEBUDDY_CONFIG_DIR";
export const WORKBUDDY_CONFIG_DIR_ENV_VAR = "WORKBUDDY_CONFIG_DIR";

export const CODEBUDDY_DEFAULT_MODEL = "auto";
export const CODEBUDDY_DEFAULT_TEXT_GENERATION_MODEL = "auto";

export const CodebuddySettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting(CODEBUDDY_DEFAULT_BINARY).pipe(
      Schema.annotateKey({
        title: "Binary path",
        description:
          "Path to the CodeBuddy Code / WorkBuddy CLI binary. Leave blank to auto-detect `codebuddy` on PATH or the bundled WorkBuddy Desktop CLI.",
        providerSettingsForm: { placeholder: CODEBUDDY_DEFAULT_BINARY, clearWhenEmpty: "omit" },
      }),
    ),
    launchArgs: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Extra CLI flags passed to `codebuddy --acp` on session start.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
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
export type CodebuddySettings = typeof CodebuddySettings.Type;

export function resolveCodebuddyConfigDir(
  environment: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const cbDir = environment[CODEBUDDY_CONFIG_DIR_ENV_VAR]?.trim();
  if (cbDir && cbDir.length > 0) return cbDir;
  const wbDir = environment[WORKBUDDY_CONFIG_DIR_ENV_VAR]?.trim();
  if (wbDir && wbDir.length > 0) return wbDir;
  return undefined;
}

const RESERVED_CODEBUDDY_ACP_FLAGS = new Set([
  "-h",
  "--help",
  "-v",
  "--version",
  "--acp",
  "--acp-transport",
  "--a2a",
  "--serve",
  "--open",
  "--port",
  "--host",
  "--auth",
  "-p",
  "--print",
  "--input-format",
  "--output-format",
]);

export type CodebuddyLaunchArgsResolution =
  | { readonly ok: true; readonly args: ReadonlyArray<string> }
  | { readonly ok: false; readonly message: string };

export function resolveCodebuddyLaunchArgs(launchArgs: string): CodebuddyLaunchArgsResolution {
  const trimmed = trimUnescapedCliArgEdges(launchArgs);
  if (trimmed.length === 0) return { ok: true, args: [] };
  const args = tokenizeCliArgs(trimmed);
  for (const arg of args) {
    if (arg === "--") {
      return {
        ok: false,
        message: "CodeBuddy launch arguments cannot include positional arguments.",
      };
    }
    const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (RESERVED_CODEBUDDY_ACP_FLAGS.has(flag)) {
      return {
        ok: false,
        message: `CodeBuddy launch argument '${flag}' is controlled by N1 Code and cannot be overridden.`,
      };
    }
  }
  return { ok: true, args };
}
