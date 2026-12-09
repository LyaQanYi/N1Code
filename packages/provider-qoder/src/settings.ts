// Shared with the client settings form; keep schema code browser-safe.
import {
  CustomModelSetting,
  makeProviderSettingsSchema,
  type ProviderSettingsFormOption,
  TrimmedString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const QODER_DEFAULT_MODEL = "auto";
export const QODER_DEFAULT_TEXT_GENERATION_MODEL = "fast";

export const QODER_EDITIONS = [
  { value: "global", label: "Global (qodercli)" },
  { value: "cn", label: "CN (qoderclicn)" },
] as const satisfies ReadonlyArray<ProviderSettingsFormOption>;

export const QoderEdition = Schema.Literals(["global", "cn"]);
export type QoderEdition = typeof QoderEdition.Type;

export interface QoderBrand {
  readonly edition: QoderEdition;
  readonly defaultBinary: string;
  readonly npmPackageName: string;
  readonly configDirName: string;
  readonly projectConfigDirName: ".qoder";
  readonly configDirEnv: string;
  readonly cliHomeEnv: string;
  readonly accessTokenEnv: string;
  readonly displayName: string;
}

export const QODER_EDITION_BRANDS: Readonly<Record<QoderEdition, QoderBrand>> = {
  global: {
    edition: "global",
    defaultBinary: "qodercli",
    npmPackageName: "@qoder-ai/qodercli",
    configDirName: ".qoder",
    projectConfigDirName: ".qoder",
    configDirEnv: "QODER_CONFIG_DIR",
    cliHomeEnv: "QODER_CLI_HOME",
    accessTokenEnv: "QODER_PERSONAL_ACCESS_TOKEN",
    displayName: "Qoder",
  },
  cn: {
    edition: "cn",
    defaultBinary: "qoderclicn",
    npmPackageName: "@qodercn-ai/qoderclicn",
    configDirName: ".qoder-cn",
    projectConfigDirName: ".qoder",
    configDirEnv: "QODERCN_CONFIG_DIR",
    cliHomeEnv: "QODERCN_CLI_HOME",
    accessTokenEnv: "QODERCN_PERSONAL_ACCESS_TOKEN",
    displayName: "Qoder CN",
  },
};

export type QoderAuthPayload =
  | { readonly type: "accessToken"; readonly accessToken: string }
  | { readonly type: "qodercli" };

export const QoderSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    edition: QoderEdition.pipe(
      Schema.withDecodingDefault(Effect.succeed("global" as const)),
      Schema.annotateKey({
        title: "Edition",
        description: "Choose Qoder Global (qodercli) or Qoder CN (qoderclicn).",
        providerSettingsForm: {
          control: "select",
          options: QODER_EDITIONS,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    binaryPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Binary path",
        description:
          "Optional custom path to the Qoder CLI binary. Leave blank to auto-resolve from Edition.",
        providerSettingsForm: { placeholder: "qodercli", clearWhenEmpty: "omit" },
      }),
    ),
    configDir: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Config directory",
        description: "Optional custom user config directory passed via --config-dir.",
        providerSettingsForm: { placeholder: "~/.qoder", clearWhenEmpty: "omit" },
      }),
    ),
    launchArgs: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Additional CLI arguments passed to Qoder worker sessions on start.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["edition", "binaryPath", "configDir", "launchArgs"],
  },
);
export type QoderSettings = typeof QoderSettings.Type;

export function resolveQoderBrand(edition: QoderEdition | undefined): QoderBrand {
  return QODER_EDITION_BRANDS[edition === "cn" ? "cn" : "global"];
}

export function resolveQoderBinaryPath(
  settings: Pick<QoderSettings, "edition" | "binaryPath">,
): string {
  const custom = settings.binaryPath.trim();
  return custom.length > 0 ? custom : resolveQoderBrand(settings.edition).defaultBinary;
}

export function resolveQoderConfigDir(
  settings: Pick<QoderSettings, "edition" | "configDir">,
  environment?: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const configured = settings.configDir.trim();
  if (configured.length > 0) return configured;
  const envValue = environment?.[resolveQoderBrand(settings.edition).configDirEnv]?.trim();
  return envValue && envValue.length > 0 ? envValue : undefined;
}

export function resolveQoderAuthPayload(
  edition: QoderEdition | undefined,
  environment?: Readonly<Record<string, string | undefined>>,
): QoderAuthPayload {
  const brand = resolveQoderBrand(edition);
  const accessToken = environment?.[brand.accessTokenEnv]?.trim();
  if (accessToken && accessToken.length > 0) {
    return { type: "accessToken", accessToken };
  }
  return { type: "qodercli" };
}
