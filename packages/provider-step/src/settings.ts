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

export const STEP_DEFAULT_BINARY = "step";
export const STEP_MACOS_APP_BUNDLE_SCRIPT =
  "/Applications/StepCode.app/Contents/Resources/server/node_modules/@step-harness/web/dist/bundle/step.js";
export const STEP_MACOS_ELECTRON_BINARY = "/Applications/StepCode.app/Contents/MacOS/StepCode";

export const STEP_API_KEY_ENV_VAR = "STEP_API_KEY";
export const STEP_BASE_URL_ENV_VAR = "STEP_BASE_URL";
export const STEP_CODING_AGENT_DIR_ENV_VAR = "STEP_CODING_AGENT_DIR";
export const STEP_AUTH_CN_URL_ENV_VAR = "STEPCODE_DEVCENTER_AUTH_CN_URL";
export const STEP_AUTH_OVERSEA_URL_ENV_VAR = "STEPCODE_DEVCENTER_AUTH_OVERSEA_URL";

export const STEP_DEFAULT_MODEL = "step/step-5";
export const STEP_DEFAULT_TEXT_GENERATION_MODEL = "step/step-3.7-flash";

export const StepSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting(STEP_DEFAULT_BINARY).pipe(
      Schema.annotateKey({
        title: "Binary path",
        description:
          "Path to the Step Code CLI binary or bundled `step.js`. Leave blank to auto-detect `step` on PATH or the installed StepCode Desktop app bundle.",
        providerSettingsForm: { placeholder: STEP_DEFAULT_BINARY, clearWhenEmpty: "omit" },
      }),
    ),
    launchArgs: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Additional CLI arguments passed to `step --mode rpc` on session start.",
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
export type StepSettings = typeof StepSettings.Type;

const RESERVED_STEP_RPC_FLAGS = new Set([
  "-h",
  "--help",
  "-v",
  "--version",
  "--mode",
  "--include-live-events",
  "--sdk-stdio",
  "-p",
  "--print",
  "--session",
  "--session-dir",
  "--no-session",
  "--cwd",
  "-C",
]);

export type StepLaunchArgsResolution =
  | { readonly ok: true; readonly args: ReadonlyArray<string> }
  | { readonly ok: false; readonly message: string };

export function resolveStepLaunchArgs(launchArgs: string): StepLaunchArgsResolution {
  const trimmed = trimUnescapedCliArgEdges(launchArgs);
  if (trimmed.length === 0) return { ok: true, args: [] };
  const args = tokenizeCliArgs(trimmed);
  for (const arg of args) {
    if (arg === "--") {
      return {
        ok: false,
        message: "Step Code launch arguments cannot include positional arguments.",
      };
    }
    const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (RESERVED_STEP_RPC_FLAGS.has(flag)) {
      return {
        ok: false,
        message: `Step Code launch argument '${flag}' is controlled by N1 Code and cannot be overridden.`,
      };
    }
  }
  return { ok: true, args };
}
