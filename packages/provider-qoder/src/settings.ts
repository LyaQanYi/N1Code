// Shared with the client settings form; keep schema code browser-safe.
import {
  CustomModelSetting,
  makeProviderSettingsSchema,
  type ProviderSettingsFormOption,
  TrimmedString,
} from "@n1code/contracts";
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
        description:
          "Choose Qoder Global (qodercli, ~/.qoder) or Qoder CN (qoderclicn, ~/.qoder-cn). Controls default CLI binary, credentials directory, and PAT variable.",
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
          "Optional custom path to the matching Edition CLI binary. Leave blank to auto-resolve from Edition.",
        providerSettingsForm: { placeholder: "qodercli", clearWhenEmpty: "omit" },
      }),
    ),
    configDir: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Config directory",
        description:
          "Optional custom user config and credentials directory passed via --config-dir (overrides ~/.qoder or ~/.qoder-cn).",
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

export type QoderPatSource = "instance-env" | "host-env";

export interface QoderEditionBinaryMismatch {
  readonly configuredEdition: QoderEdition;
  readonly inferredEdition: QoderEdition;
  readonly binaryPath: string;
}

export function resolveQoderBrand(edition: QoderEdition | undefined): QoderBrand {
  return QODER_EDITION_BRANDS[edition === "cn" ? "cn" : "global"];
}

export function inferQoderEditionFromBinaryPath(binaryPath: string): QoderEdition | undefined {
  const cleaned = binaryPath.trim().replace(/^["']|["']$/g, "");
  if (cleaned.length === 0) return undefined;
  const normalized = cleaned.replaceAll("\\", "/").replace(/\/+$/, "");
  const baseName = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  const stem = baseName.replace(/\.(?:exe|cmd|bat|ps1|com|sh)$/i, "");
  if (stem === "qoderclicn") return "cn";
  if (stem === "qodercli") return "global";
  const lowerPath = normalized.toLowerCase();
  if (
    lowerPath.includes("/@qodercn-ai/qoderclicn/") ||
    lowerPath.endsWith("/@qodercn-ai/qoderclicn")
  ) {
    return "cn";
  }
  if (lowerPath.includes("/@qoder-ai/qodercli/") || lowerPath.endsWith("/@qoder-ai/qodercli")) {
    return "global";
  }
  return undefined;
}

export function detectQoderEditionBinaryMismatch(
  settings: Pick<QoderSettings, "edition" | "binaryPath">,
): QoderEditionBinaryMismatch | undefined {
  const configuredEdition: QoderEdition = settings.edition === "cn" ? "cn" : "global";
  const binaryPath = settings.binaryPath.trim();
  const inferredEdition = inferQoderEditionFromBinaryPath(binaryPath);
  if (inferredEdition === undefined || inferredEdition === configuredEdition) {
    return undefined;
  }
  return {
    configuredEdition,
    inferredEdition,
    binaryPath,
  };
}

export function formatQoderEditionMismatchMessage(
  mismatch: QoderEditionBinaryMismatch,
  configDir?: string,
): string {
  const configuredBrand = resolveQoderBrand(mismatch.configuredEdition);
  const inferredBrand = resolveQoderBrand(mismatch.inferredEdition);
  const credentialLocation = configDir ?? `~/${configuredBrand.configDirName}`;
  return `Binary path "${mismatch.binaryPath}" targets ${inferredBrand.displayName} (${inferredBrand.defaultBinary}), but Edition is set to ${configuredBrand.displayName} (${configuredBrand.defaultBinary}). Credentials resolve from Edition (${credentialLocation}). Change Edition to ${inferredBrand.displayName} or update Binary path before signing in or out.`;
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
