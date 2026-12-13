import type {
  ProviderInstanceEnvironmentVariable,
  ProviderInstanceId,
  ServerProvider,
} from "@n1code/contracts";

export type QoderEditionValue = "global" | "cn";

export interface QoderEditionBinaryMismatchSummary {
  readonly configuredEdition: QoderEditionValue;
  readonly inferredEdition: QoderEditionValue;
  readonly binaryPath: string;
}

export type QoderAuthSourceKind =
  | "mismatch"
  | "instance-pat"
  | "host-pat"
  | "cli-oauth"
  | "unauthenticated"
  | "unknown";

export interface QoderInstanceAuthSummary {
  readonly edition: QoderEditionValue;
  readonly defaultBinary: "qodercli" | "qoderclicn";
  readonly accessTokenEnvName: "QODER_PERSONAL_ACCESS_TOKEN" | "QODERCN_PERSONAL_ACCESS_TOKEN";
  readonly binaryPath: string;
  readonly mismatch: QoderEditionBinaryMismatchSummary | null;
  readonly credentialsDirectory: string;
  readonly hasInstancePat: boolean;
  readonly authSourceKind: QoderAuthSourceKind;
}

export type KimiAuthSourceKind =
  | "instance-api-key"
  | "host-api-key"
  | "external-server"
  | "isolated-oauth"
  | "default-oauth"
  | "unauthenticated"
  | "unknown";

export interface KimiInstanceAuthSummary {
  readonly isDefaultInstance: boolean;
  readonly hasCustomHomeDir: boolean;
  readonly isIsolatedByDefault: boolean;
  readonly explicitInheritHostAuthEnv: boolean | undefined;
  readonly effectiveInheritHostAuthEnv: boolean;
  readonly hasExternalServer: boolean;
  readonly homeDirectory: string;
  readonly credentialsPath: string;
  readonly hasInstanceApiKey: boolean;
  readonly authSourceKind: KimiAuthSourceKind;
}

function readConfigRecord(config: unknown): Record<string, unknown> {
  return config !== null && typeof config === "object" && !Array.isArray(config)
    ? (config as Record<string, unknown>)
    : {};
}

function readTrimmedString(config: Record<string, unknown>, key: string): string {
  const value = config[key];
  return typeof value === "string" ? value.trim() : "";
}

function joinSubpath(base: string, ...segments: ReadonlyArray<string>): string {
  const trimmed = base.replace(/[\\/]+$/, "");
  const sep = trimmed.includes("\\") && !trimmed.includes("/") ? "\\" : "/";
  return [trimmed, ...segments].join(sep);
}

function hasConfiguredEnvVariable(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined,
  targetName: string,
  caseInsensitive = false,
): boolean {
  if (!environment) return false;
  const upperTarget = targetName.toUpperCase();
  return environment.some((variable) => {
    const matches = caseInsensitive
      ? variable.name.toUpperCase() === upperTarget
      : variable.name === targetName;
    if (!matches) return false;
    if (variable.valueRedacted === true) return true;
    if (typeof variable.value === "object") return true;
    return variable.value.trim().length > 0;
  });
}

function readPlainEnvVariable(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined,
  targetName: string,
  caseInsensitive = false,
): string {
  if (!environment) return "";
  const upperTarget = targetName.toUpperCase();
  const entry = environment.find((variable) =>
    caseInsensitive ? variable.name.toUpperCase() === upperTarget : variable.name === targetName,
  );
  if (!entry || entry.valueRedacted === true || typeof entry.value !== "string") return "";
  return entry.value.trim();
}

function inferQoderEditionFromBinaryPath(binaryPath: string): QoderEditionValue | undefined {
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

export function deriveQoderInstanceAuthSummary(input: {
  readonly config: unknown;
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined;
  readonly liveProvider: ServerProvider | undefined;
}): QoderInstanceAuthSummary {
  const record = readConfigRecord(input.config);
  const edition: QoderEditionValue = record.edition === "cn" ? "cn" : "global";
  const defaultBinary = edition === "cn" ? "qoderclicn" : "qodercli";
  const accessTokenEnvName =
    edition === "cn" ? "QODERCN_PERSONAL_ACCESS_TOKEN" : "QODER_PERSONAL_ACCESS_TOKEN";
  const configDirEnvName = edition === "cn" ? "QODERCN_CONFIG_DIR" : "QODER_CONFIG_DIR";
  const defaultConfigDir = edition === "cn" ? "~/.qoder-cn" : "~/.qoder";
  const binaryPath = readTrimmedString(record, "binaryPath");
  const inferredEdition = inferQoderEditionFromBinaryPath(binaryPath);
  const mismatch: QoderEditionBinaryMismatchSummary | null =
    inferredEdition !== undefined && inferredEdition !== edition
      ? {
          configuredEdition: edition,
          inferredEdition,
          binaryPath,
        }
      : null;

  const configDirBase =
    input.liveProvider?.runtimePaths?.homePath ??
    (readTrimmedString(record, "configDir") ||
      readPlainEnvVariable(input.environment, configDirEnvName) ||
      defaultConfigDir);
  const credentialsDirectory = joinSubpath(configDirBase, ".auth");
  const hasInstancePat = hasConfiguredEnvVariable(input.environment, accessTokenEnvName);

  const authSourceKind: QoderAuthSourceKind =
    mismatch !== null
      ? "mismatch"
      : hasInstancePat
        ? "instance-pat"
        : input.liveProvider?.auth.type === "accessToken"
          ? "host-pat"
          : input.liveProvider?.auth.status === "authenticated"
            ? "cli-oauth"
            : input.liveProvider?.auth.status === "unauthenticated"
              ? "unauthenticated"
              : "unknown";

  return {
    edition,
    defaultBinary,
    accessTokenEnvName,
    binaryPath,
    mismatch,
    credentialsDirectory,
    hasInstancePat,
    authSourceKind,
  };
}

export function deriveKimiInstanceAuthSummary(input: {
  readonly instanceId: ProviderInstanceId;
  readonly config: unknown;
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined;
  readonly liveProvider: ServerProvider | undefined;
}): KimiInstanceAuthSummary {
  const record = readConfigRecord(input.config);
  const isDefaultInstance = String(input.instanceId) === "kimi";
  const configuredHomeDir = readTrimmedString(record, "homeDir");
  const envHomeDir = readPlainEnvVariable(input.environment, "KIMI_CODE_HOME", true);
  const hasCustomHomeDir =
    configuredHomeDir.length > 0 ||
    hasConfiguredEnvVariable(input.environment, "KIMI_CODE_HOME", true);
  const isIsolatedByDefault = !isDefaultInstance || hasCustomHomeDir;
  const explicitInheritHostAuthEnv =
    typeof record.inheritHostAuthEnv === "boolean" ? record.inheritHostAuthEnv : undefined;
  const effectiveInheritHostAuthEnv = explicitInheritHostAuthEnv ?? !isIsolatedByDefault;
  const hasExternalServer = readTrimmedString(record, "serverUrl").length > 0;
  const homeDirectory =
    input.liveProvider?.runtimePaths?.homePath ??
    (configuredHomeDir || envHomeDir || "~/.kimi-code");
  const credentialsPath = joinSubpath(homeDirectory, "credentials", "kimi-code.json");
  const hasInstanceApiKey = hasConfiguredEnvVariable(input.environment, "KIMI_API_KEY", true);
  const serverReportsHostApiKey =
    input.liveProvider?.auth.type === "apiKey" ||
    Boolean(input.liveProvider?.auth.label?.startsWith("Host env")) ||
    (effectiveInheritHostAuthEnv &&
      input.liveProvider?.installed === true &&
      input.liveProvider.setup?.canAuthenticate === false &&
      !hasExternalServer);

  const authSourceKind: KimiAuthSourceKind = hasInstanceApiKey
    ? "instance-api-key"
    : serverReportsHostApiKey
      ? "host-api-key"
      : hasExternalServer && input.liveProvider?.auth.status === "authenticated"
        ? "external-server"
        : input.liveProvider?.auth.status === "authenticated"
          ? isIsolatedByDefault
            ? "isolated-oauth"
            : "default-oauth"
          : input.liveProvider?.auth.status === "unauthenticated"
            ? "unauthenticated"
            : "unknown";

  return {
    isDefaultInstance,
    hasCustomHomeDir,
    isIsolatedByDefault,
    explicitInheritHostAuthEnv,
    effectiveInheritHostAuthEnv,
    hasExternalServer,
    homeDirectory,
    credentialsPath,
    hasInstanceApiKey,
    authSourceKind,
  };
}

export function nextQoderConfigWithEdition(
  config: unknown,
  edition: QoderEditionValue,
): Record<string, unknown> {
  const next = { ...readConfigRecord(config) };
  if (edition === "global") {
    delete next.edition;
  } else {
    next.edition = edition;
  }
  return next;
}

export function nextKimiConfigWithInheritHostAuthEnv(
  config: unknown,
  inheritHostAuthEnv: boolean,
): Record<string, unknown> {
  return {
    ...readConfigRecord(config),
    inheritHostAuthEnv,
  };
}
