// Shared with the client settings form; keep schema code browser-safe.
import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  secretSetting,
  settingsSecretLiteral,
  SettingsSecretValue,
  TrimmedString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const KIMI_DEFAULT_MODEL = "default";
export const KIMI_DEFAULT_TEXT_GENERATION_MODEL = "default";
export const KIMI_DEFAULT_BINARY = "kimi";
export const KIMI_HOME_ENV_VAR = "KIMI_CODE_HOME";
export const KIMI_API_KEY_ENV_VAR = "KIMI_API_KEY";

export const KimiSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting(KIMI_DEFAULT_BINARY).pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Kimi Code CLI binary.",
        providerSettingsForm: {
          placeholder: KIMI_DEFAULT_BINARY,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    homeDir: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Home directory",
        description: "Optional override for KIMI_CODE_HOME.",
        providerSettingsForm: {
          placeholder: "~/.kimi-code",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    serverUrl: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server URL",
        description:
          "Leave blank to let N1 Code spawn an on-demand `kimi web` server when needed.",
        providerSettingsForm: {
          placeholder: "http://127.0.0.1:58627",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    serverToken: SettingsSecretValue.pipe(
      secretSetting,
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server token",
        description:
          "Optional bearer token for a custom Kimi server URL. Stored separately on the host.",
        providerSettingsForm: {
          control: "password",
          placeholder: "Optional",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    launchArgs: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Additional CLI arguments passed to `kimi web` when spawned by N1 Code.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "homeDir", "serverUrl", "serverToken", "launchArgs"],
  },
);
export type KimiSettings = typeof KimiSettings.Type;

export function resolveKimiBinaryPath(settings: Pick<KimiSettings, "binaryPath">): string {
  const custom = settings.binaryPath.trim();
  return custom.length > 0 ? custom : KIMI_DEFAULT_BINARY;
}

export function resolveKimiHomeDir(
  settings: Pick<KimiSettings, "homeDir">,
  environment?: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const configured = settings.homeDir.trim();
  if (configured.length > 0) return configured;
  const fromEnv = environment?.[KIMI_HOME_ENV_VAR]?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : undefined;
}

export function resolveKimiServerUrl(
  settings: Pick<KimiSettings, "serverUrl">,
): string | undefined {
  const trimmed = settings.serverUrl.trim().replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveKimiServerToken(
  settings: Pick<KimiSettings, "serverToken">,
): string | undefined {
  const literal = settingsSecretLiteral(settings.serverToken)?.trim();
  return literal && literal.length > 0 ? literal : undefined;
}

export function buildKimiEnvironment(
  settings: Pick<KimiSettings, "homeDir">,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const homeDir = resolveKimiHomeDir(settings, environment);
  if (homeDir === undefined) {
    return { ...environment };
  }
  return {
    ...environment,
    [KIMI_HOME_ENV_VAR]: homeDir,
  };
}
