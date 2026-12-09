import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  ZCODE_BIGMODEL_API_KEY_ENV_VAR,
  ZCODE_DATA_BASE_DIR_ENV_VAR,
  ZCODE_DEFAULT_BINARY,
  ZCODE_MACOS_APP_BUNDLE_SCRIPT,
  ZCODE_MACOS_ELECTRON_BINARY,
  ZCODE_MACOS_HELPER_BINARY,
  ZCODE_ZAI_API_KEY_ENV_VAR,
  resolveZcodeDataBaseDir,
  resolveZcodeLaunchArgs,
  type ZcodeSettings,
} from "../settings.ts";
import {
  buildZcodeAccountConfigParams,
  buildZcodeAccountProviderId,
  buildZcodeErrorResponseFrame,
  buildZcodeNotificationFrame,
  buildZcodeRequestFrame,
  buildZcodeSuccessResponseFrame,
  classifyZcodeWireMessage,
  computeZcodeBuiltinRevision,
  encodeZcodeJsonLine,
  makeNdjsonFramer,
  parseZcodeJsonRecord,
  parseZcodePermissionRequest,
  parseZcodeProviderRuntimeHeadersRequest,
  parseZcodeRuntimeCapabilities,
  parseZcodeSessionEvent,
  parseZcodeSessionSnapshot,
  parseZcodeUserInputRequest,
  parseZcodeWorkspacePresentation,
  zcodeRecordArray,
  zcodeRecordBoolean,
  zcodeRecordNonEmptyString,
  zcodeRecordNumber,
  zcodeRecordObject,
  zcodeRecordString,
  type ZcodeAccountConfigParams,
  type ZcodeGenerateTextParams,
  type ZcodeGenerateTextResult,
  type ZcodePermissionDecisionResponse,
  type ZcodePermissionRequestParams,
  type ZcodePlanKind,
  type ZcodeProtocolNotification,
  type ZcodeProviderDomain,
  type ZcodeProviderRuntimeHeadersRequestParams,
  type ZcodeProviderRuntimeHeadersResponse,
  type ZcodeRecord,
  type ZcodeRuntimeCapabilities,
  type ZcodeSessionCompactParams,
  type ZcodeSessionCompactResult,
  type ZcodeSessionCreateParams,
  type ZcodeSessionForkParams,
  type ZcodeSessionForkResult,
  type ZcodeSessionListParams,
  type ZcodeSessionReadParams,
  type ZcodeSessionResumeParams,
  type ZcodeSessionSendParams,
  type ZcodeSessionSendResult,
  type ZcodeSessionSetModeParams,
  type ZcodeSessionSetModelParams,
  type ZcodeSessionSetThoughtLevelParams,
  type ZcodeSessionSnapshot,
  type ZcodeSessionSubscribeParams,
  type ZcodeSessionSubscribeResult,
  type ZcodeSessionSummary,
  type ZcodeUserInputRequestParams,
  type ZcodeUserInputResponse,
  type ZcodeWireId,
  type ZcodeWorkspacePresentation,
  type ZcodeWorkspaceRef,
} from "./protocol.ts";

export class ZcodeAppServerError extends Schema.TaggedError<
  ZcodeAppServerError,
  { readonly brand: unique symbol }
>()("ZcodeAppServerError", {
  operation: Schema.String,
  detail: Schema.optional(Schema.String),
  code: Schema.optional(Schema.Number),
  data: Schema.optional(Schema.Unknown),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `ZCode app-server ${this.operation} failed${this.detail === undefined ? "" : `: ${this.detail}`}.`;
  }
}

export class ZcodeAppServerTimeoutError extends Schema.TaggedError<
  ZcodeAppServerTimeoutError,
  { readonly brand: unique symbol }
>()("ZcodeAppServerTimeoutError", {
  operation: Schema.String,
  timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
}) {
  override get message(): string {
    return `ZCode app-server ${this.operation} failed: timed out after ${this.timeoutMs}ms.`;
  }
}

// ── Binary, Runtime & Built-in Config Resolution ──────────────────────────────

export interface ZcodeLaunchTarget {
  readonly command: string;
  readonly prefixArgs: ReadonlyArray<string>;
  readonly binaryPath: string;
  readonly envOverrides: Readonly<Record<string, string>>;
  readonly builtinConfigPath?: string | undefined;
  readonly personalConfigPath: string;
  readonly dataBaseDir: string;
}

const SCRIPT_EXTENSIONS = [".cjs", ".js", ".mjs"] as const;

function isJavaScriptEntry(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return SCRIPT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

const findOnPath = Effect.fn("ZcodeAppServer.findOnPath")(function* (
  candidateNames: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
  isWindows: boolean,
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pathEnv = environment.PATH ?? environment.Path ?? environment.path ?? "";
  const delimiter = isWindows ? ";" : ":";
  for (const dir of pathEnv.split(delimiter)) {
    const trimmed = dir.trim();
    if (trimmed.length === 0) continue;
    for (const name of candidateNames) {
      const candidate = path.join(trimmed, name);
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
        return candidate;
      }
    }
  }
  return undefined;
});

/**
 * Resolves the ZCode CLI binary / `zcode.cjs` script, its JS runtime (`node` or Electron
 * `ELECTRON_RUN_AS_NODE=1` fallback), and required `ZCODE_BUILTIN_PROVIDER_*_CONFIG_FILE`
 * environment overrides for Desktop app bundle launches.
 */
function buildAsarKeyringImportHook(appAsarPath: string, path: Path.Path): string {
  const keyringEntry = path.join(appAsarPath, "node_modules", "@napi-rs", "keyring", "index.js");
  const source = [
    'import module from "node:module";',
    'import { pathToFileURL } from "node:url";',
    'if (typeof module.registerHooks === "function") {',
    "  module.registerHooks({",
    "    resolve(specifier, ctx, next) {",
    `      if (specifier === "@napi-rs/keyring") return { url: pathToFileURL(${JSON.stringify(keyringEntry)}).href, shortCircuit: true };`,
    "      return next(specifier, ctx);",
    "    },",
    "  });",
    "}",
  ].join(" ");
  return `data:text/javascript,${encodeURIComponent(source)}`;
}

export const resolveZcodeLaunchTarget = Effect.fn("ZcodeAppServer.resolveLaunchTarget")(function* (
  settings: Pick<ZcodeSettings, "binaryPath"> | null | undefined,
  environment: NodeJS.ProcessEnv = process.env,
  homeDirectory?: string,
): Effect.fn.Return<ZcodeLaunchTarget, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const isWindows = platform === "win32";

  const resolvedHome =
    homeDirectory?.trim() ||
    environment.HOME?.trim() ||
    environment.USERPROFILE?.trim() ||
    (yield* HostProcess.HomeDirectory);
  const dataBaseDir = resolveZcodeDataBaseDir(environment) ?? resolvedHome;
  const personalConfigPath =
    environment["ZCODE_PERSONAL_PROVIDER_CONFIG_FILE"]?.trim() ||
    path.join(dataBaseDir, ".zcode", "v2", "provider_config.json");

  const configured = settings?.binaryPath?.trim();
  let binaryPath: string | undefined;

  if (configured && configured.length > 0 && configured !== ZCODE_DEFAULT_BINARY) {
    binaryPath = configured;
  } else {
    const cliNames = isWindows
      ? [`${ZCODE_DEFAULT_BINARY}.cmd`, `${ZCODE_DEFAULT_BINARY}.exe`, ZCODE_DEFAULT_BINARY]
      : [ZCODE_DEFAULT_BINARY];
    binaryPath = yield* findOnPath(cliNames, environment, isWindows);

    if (binaryPath === undefined) {
      const fallbackCandidates: string[] = [];
      if (platform === "darwin") {
        fallbackCandidates.push(ZCODE_MACOS_APP_BUNDLE_SCRIPT);
        if (resolvedHome) {
          fallbackCandidates.push(
            path.join(
              resolvedHome,
              "Applications",
              "ZCode.app",
              "Contents",
              "Resources",
              "glm",
              "zcode.cjs",
            ),
          );
        }
      } else if (platform === "win32") {
        const localAppData = environment["LOCALAPPDATA"]?.trim();
        if (localAppData) {
          fallbackCandidates.push(
            path.join(localAppData, "Programs", "ZCode", "resources", "glm", "zcode.cjs"),
          );
        }
        fallbackCandidates.push("C:\\Program Files\\ZCode\\resources\\glm\\zcode.cjs");
      } else {
        fallbackCandidates.push(
          "/opt/ZCode/resources/glm/zcode.cjs",
          "/usr/lib/zcode/resources/glm/zcode.cjs",
        );
        if (resolvedHome) {
          fallbackCandidates.push(
            path.join(resolvedHome, ".local", "share", "ZCode", "resources", "glm", "zcode.cjs"),
          );
        }
      }

      for (const candidate of fallbackCandidates) {
        if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
          binaryPath = candidate;
          break;
        }
      }
    }
  }

  const effectiveBinaryPath = binaryPath ?? ZCODE_DEFAULT_BINARY;
  const envOverrides: Record<string, string> = {};

  if (!environment[ZCODE_DATA_BASE_DIR_ENV_VAR]?.trim() && dataBaseDir !== resolvedHome) {
    envOverrides[ZCODE_DATA_BASE_DIR_ENV_VAR] = dataBaseDir;
  }
  if (!environment["ZCODE_PERSONAL_PROVIDER_CONFIG_FILE"]?.trim()) {
    envOverrides["ZCODE_PERSONAL_PROVIDER_CONFIG_FILE"] = personalConfigPath;
  }

  let command = effectiveBinaryPath;
  let prefixArgs: ReadonlyArray<string> = [];
  let appAsarPath: string | undefined;

  if (isJavaScriptEntry(effectiveBinaryPath)) {
    const scriptDir = path.dirname(effectiveBinaryPath);
    const candidateAppAsar = path.resolve(scriptDir, "..", "app.asar");
    // Electron's ASAR-patched `fs.access` (used by `fs.exists`) returns `ENOENT` on `.asar`
    // archive paths, whereas `fs.stat` succeeds in both standard Node and Electron runtimes.
    const hasAppAsar = yield* fs.stat(candidateAppAsar).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (hasAppAsar) {
      appAsarPath = candidateAppAsar;
    }

    const electronCandidates: string[] = [];
    if (platform === "darwin") {
      // Prefer `ZCode Helper.app` (`LSUIElement=1`, registered as `UIElement`) over the main
      // `ZCode.app` executable so macOS does not bounce `exec` icons in the Dock for background
      // version probes, app-server sessions, or login flows.
      electronCandidates.push(
        path.resolve(
          scriptDir,
          "..",
          "..",
          "Frameworks",
          "ZCode Helper.app",
          "Contents",
          "MacOS",
          "ZCode Helper",
        ),
        path.resolve(scriptDir, "..", "..", "MacOS", "ZCode"),
        ZCODE_MACOS_HELPER_BINARY,
        ZCODE_MACOS_ELECTRON_BINARY,
      );
    } else if (platform === "win32") {
      electronCandidates.push(path.resolve(scriptDir, "..", "..", "ZCode.exe"));
    } else {
      electronCandidates.push(path.resolve(scriptDir, "..", "..", "zcode"));
    }

    let electronPath: string | undefined;
    for (const candidate of electronCandidates) {
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
        electronPath = candidate;
        break;
      }
    }

    // ZCode Desktop bundles `zcode.cjs` for its own Electron runtime (`electron-node`) and keeps
    // `@napi-rs/keyring` inside `app.asar/node_modules`. Prefer ZCode's bundled Electron binary
    // with an ESM resolve hook whenever `app.asar` is present so OS keychain credential access
    // (`login`, `logout`, `app-server`) succeeds without system-node ASAR errors.
    if (appAsarPath !== undefined && electronPath !== undefined) {
      command = electronPath;
      prefixArgs = [
        "--import",
        buildAsarKeyringImportHook(appAsarPath, path),
        effectiveBinaryPath,
      ];
      envOverrides["ELECTRON_RUN_AS_NODE"] = "1";
    } else {
      const nodeNames = isWindows ? ["node.exe", "node"] : ["node"];
      const hostNode = yield* findOnPath(nodeNames, environment, isWindows);
      if (hostNode !== undefined) {
        command = hostNode;
        prefixArgs = [effectiveBinaryPath];
      } else if (electronPath !== undefined) {
        command = electronPath;
        prefixArgs = [effectiveBinaryPath];
        envOverrides["ELECTRON_RUN_AS_NODE"] = "1";
      } else {
        command = "node";
        prefixArgs = [effectiveBinaryPath];
      }
    }
  }

  // Locate `zcode-builtin.json` when running `zcode.cjs` from a Desktop bundle.
  let builtinConfigPath =
    environment["ZCODE_BUILTIN_PROVIDER_CONFIG_FILE"]?.trim() ||
    environment["ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE"]?.trim() ||
    undefined;

  if (builtinConfigPath === undefined && effectiveBinaryPath !== ZCODE_DEFAULT_BINARY) {
    const scriptDir = path.dirname(effectiveBinaryPath);
    const builtinCandidates = [
      path.resolve(scriptDir, "..", "config", "provider", "zcode-builtin.json"),
      path.resolve(scriptDir, "provider", "zcode-builtin.json"),
    ];
    for (const candidate of builtinCandidates) {
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
        builtinConfigPath = candidate;
        break;
      }
    }
  }

  if (builtinConfigPath !== undefined) {
    if (!environment["ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE"]?.trim()) {
      envOverrides["ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE"] = builtinConfigPath;
    }
    if (!environment["ZCODE_BUILTIN_PROVIDER_CONFIG_FILE"]?.trim()) {
      envOverrides["ZCODE_BUILTIN_PROVIDER_CONFIG_FILE"] = builtinConfigPath;
    }
  }

  // Expose Desktop ASAR and unpacked native modules (e.g. @napi-rs/keyring) for CJS `require()`.
  if (effectiveBinaryPath !== ZCODE_DEFAULT_BINARY) {
    const extraNodePaths: string[] = [];
    if (appAsarPath !== undefined) {
      extraNodePaths.push(path.join(appAsarPath, "node_modules"));
    }
    const unpackedNodeModules = path.resolve(
      path.dirname(effectiveBinaryPath),
      "..",
      "app.asar.unpacked",
      "node_modules",
    );
    if (yield* fs.exists(unpackedNodeModules).pipe(Effect.orElseSucceed(() => false))) {
      extraNodePaths.push(unpackedNodeModules);
    }
    if (extraNodePaths.length > 0) {
      const delimiter = isWindows ? ";" : ":";
      const existingNodePath = environment["NODE_PATH"]?.trim();
      envOverrides["NODE_PATH"] = existingNodePath
        ? `${existingNodePath}${delimiter}${extraNodePaths.join(delimiter)}`
        : extraNodePaths.join(delimiter);
    }
  }

  return {
    command,
    prefixArgs,
    binaryPath: effectiveBinaryPath,
    envOverrides,
    ...(builtinConfigPath !== undefined ? { builtinConfigPath } : {}),
    personalConfigPath,
    dataBaseDir,
  };
});

export function mergeZcodeLaunchEnvironment(
  baseEnvironment: NodeJS.ProcessEnv,
  launchTarget: ZcodeLaunchTarget,
): NodeJS.ProcessEnv {
  return {
    ...baseEnvironment,
    ...launchTarget.envOverrides,
  };
}

// ── Local Auth & Account Config Inspection (Read-Only, Zero Secret Logging) ───

export interface ZcodeManualProviderInfo {
  readonly providerId: string;
  readonly templateId?: string | undefined;
  readonly domain: ZcodeProviderDomain;
  readonly hasApiKey: boolean;
}

export interface ZcodeLocalAuthContext {
  readonly domain: ZcodeProviderDomain;
  readonly planKind: ZcodePlanKind;
  readonly hasBigModelEnvKey: boolean;
  readonly hasZaiEnvKey: boolean;
  readonly hasOAuthCredentials: boolean;
  readonly manualProviders: ReadonlyArray<ZcodeManualProviderInfo>;
  readonly primaryAccountProviderId: string;
  readonly additionalAccountProviderIds: ReadonlyArray<string>;
  readonly basedOnZCodeBuiltinRevision?: string | undefined;
}

const OAUTH_CREDENTIAL_KEY_MARKERS = [
  "oauth:active_provider",
  "zcodejwttoken",
  "oauth:zai_cn:access_token",
  "oauth:zai:access_token",
  "oauth:linked_bigmodel",
  "oauth:linked_zai",
] as const;

function normalizePlanKind(raw: string | undefined): ZcodePlanKind {
  switch (raw?.trim().toLowerCase()) {
    case "team-coding-plan":
      return "team-coding-plan";
    case "start-plan":
      return "start-plan";
    default:
      return "individual-coding-plan";
  }
}

function inferManualProviderDomain(
  providerId: string,
  templateId: string | undefined,
): ZcodeProviderDomain {
  const combined = `${providerId} ${templateId ?? ""}`.toLowerCase();
  return combined.includes("zai") ? "zai" : "bigmodel";
}

/**
 * Inspects local `~/.zcode/v2/` metadata and environment variables without decrypting
 * or logging any secrets.
 */
export const readZcodeLocalAuthContext = Effect.fn("ZcodeAppServer.readLocalAuthContext")(
  function* (input: {
    readonly dataBaseDir: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly builtinConfigPath?: string | undefined;
    readonly personalConfigPath?: string | undefined;
  }): Effect.fn.Return<ZcodeLocalAuthContext, never, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const v2Dir = path.join(input.dataBaseDir, ".zcode", "v2");

    const hasBigModelEnvKey = Boolean(input.environment[ZCODE_BIGMODEL_API_KEY_ENV_VAR]?.trim());
    const hasZaiEnvKey = Boolean(input.environment[ZCODE_ZAI_API_KEY_ENV_VAR]?.trim());

    // 1. Read setting.json for domain & plan kind.
    const settingText = yield* fs
      .readFileString(path.join(v2Dir, "setting.json"))
      .pipe(Effect.orElseSucceed(() => undefined));
    const settingObj = settingText !== undefined ? parseZcodeJsonRecord(settingText) : undefined;
    const rawDomain = zcodeRecordNonEmptyString(settingObj, "providerFamilyDomain")?.toLowerCase();
    let domain: ZcodeProviderDomain = rawDomain === "zai" ? "zai" : "bigmodel";

    const selections = zcodeRecordObject(settingObj, "providerFamilyConnectionSelections");
    const domainSelection = zcodeRecordObject(selections, domain);
    const planKind = normalizePlanKind(zcodeRecordNonEmptyString(domainSelection, "kind"));

    // 2. Inspect credentials.json key names only (zero decryption).
    const credentialsPath =
      input.environment["ZCODE_CREDENTIALS_FILE"]?.trim() || path.join(v2Dir, "credentials.json");
    const credentialsText = yield* fs
      .readFileString(credentialsPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    const credentialsObj =
      credentialsText !== undefined ? parseZcodeJsonRecord(credentialsText) : undefined;
    const credentialKeys = credentialsObj !== undefined ? Object.keys(credentialsObj) : [];
    const hasOAuthCredentials = OAUTH_CREDENTIAL_KEY_MARKERS.some((marker) =>
      credentialKeys.includes(marker),
    );
    if (rawDomain === undefined) {
      if (
        credentialKeys.includes("oauth:linked_zai") ||
        credentialKeys.includes("oauth:zai:access_token")
      ) {
        domain = "zai";
      } else if (
        credentialKeys.includes("oauth:linked_bigmodel") ||
        credentialKeys.includes("oauth:zai_cn:access_token")
      ) {
        domain = "bigmodel";
      }
    }

    // 3. Inspect provider_config.json for manual API-key providers.
    const personalConfigPath = input.personalConfigPath ?? path.join(v2Dir, "provider_config.json");
    const personalConfigText = yield* fs
      .readFileString(personalConfigPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    const personalConfigObj =
      personalConfigText !== undefined ? parseZcodeJsonRecord(personalConfigText) : undefined;
    const configObj = zcodeRecordObject(personalConfigObj, "config");
    const rulesObj = zcodeRecordObject(configObj, "providerConfigRules");
    const providerRules = zcodeRecordArray(rulesObj, "providerRules") ?? [];
    const manualProviders: ZcodeManualProviderInfo[] = [];
    for (const rawRule of providerRules) {
      const ruleObj =
        Predicate.isObject(rawRule) && !Array.isArray(rawRule) ? rawRule : undefined;
      if (ruleObj === undefined) continue;
      const providerId = zcodeRecordNonEmptyString(ruleObj, "providerId");
      if (providerId === undefined) continue;
      const templateId = zcodeRecordNonEmptyString(ruleObj, "templateId");
      const ruleConfig = zcodeRecordObject(ruleObj, "config");
      const accessObj = zcodeRecordObject(ruleConfig, "access");
      const apiKey = zcodeRecordNonEmptyString(accessObj, "apiKey");
      if (apiKey !== undefined) {
        manualProviders.push({
          providerId,
          ...(templateId !== undefined ? { templateId } : {}),
          domain: inferManualProviderDomain(providerId, templateId),
          hasApiKey: true,
        });
      }
    }

    // 4. Compute exact basedOnZCodeBuiltinRevision from zcode-builtin.json.
    let basedOnZCodeBuiltinRevision: string | undefined;
    if (input.builtinConfigPath !== undefined) {
      const builtinText = yield* fs
        .readFileString(input.builtinConfigPath)
        .pipe(Effect.orElseSucceed(() => undefined));
      const builtinObj = builtinText !== undefined ? parseZcodeJsonRecord(builtinText) : undefined;
      const rawRevision = builtinObj?.["revision"];
      if (
        (Predicate.isNumber(rawRevision) && Number.isFinite(rawRevision)) ||
        (Predicate.isString(rawRevision) && rawRevision.trim().length > 0)
      ) {
        basedOnZCodeBuiltinRevision = computeZcodeBuiltinRevision(
          rawRevision,
          path.resolve(input.builtinConfigPath),
        );
      }
    }

    const effectiveDomain: ZcodeProviderDomain = hasBigModelEnvKey
      ? "bigmodel"
      : hasZaiEnvKey
        ? "zai"
        : domain;
    const primaryAccountProviderId = buildZcodeAccountProviderId(effectiveDomain, planKind);
    const additionalAccountProviderIds: string[] = [];
    if (hasBigModelEnvKey && hasZaiEnvKey) {
      additionalAccountProviderIds.push(buildZcodeAccountProviderId("zai", planKind));
    }

    return {
      domain: effectiveDomain,
      planKind,
      hasBigModelEnvKey,
      hasZaiEnvKey,
      hasOAuthCredentials,
      manualProviders,
      primaryAccountProviderId,
      additionalAccountProviderIds,
      ...(basedOnZCodeBuiltinRevision !== undefined ? { basedOnZCodeBuiltinRevision } : {}),
    };
  },
);

// ── Scoped App-Server Client ──────────────────────────────────────────────────

export interface ZcodeAppServerHandlers {
  readonly onPermissionRequest?: (
    params: ZcodePermissionRequestParams,
  ) => Effect.Effect<ZcodePermissionDecisionResponse, never>;
  readonly onUserInputRequest?: (
    params: ZcodeUserInputRequestParams,
  ) => Effect.Effect<ZcodeUserInputResponse, never>;
  readonly onProviderRuntimeHeadersRequest?: (
    params: ZcodeProviderRuntimeHeadersRequestParams,
  ) => Effect.Effect<ZcodeProviderRuntimeHeadersResponse, never>;
  readonly onCustomRequest?: (
    method: string,
    params: unknown,
  ) => Effect.Effect<unknown, { readonly code: number; readonly message: string }>;
}

export interface ZcodeAppServerSpawnOptions {
  readonly settings?: Pick<ZcodeSettings, "binaryPath" | "launchArgs"> | null | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string | undefined;
  readonly homeDirectory?: string | undefined;
  readonly surface?: "desktop" | "terminal" | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly syncAccountConfig?: boolean | undefined;
  readonly handlers?: ZcodeAppServerHandlers | undefined;
}

export interface ZcodeAppServerClient {
  readonly capabilities: ZcodeRuntimeCapabilities;
  readonly launchTarget: ZcodeLaunchTarget;
  readonly authContext: ZcodeLocalAuthContext;
  readonly setHandlers: (handlers: ZcodeAppServerHandlers) => void;
  readonly request: <T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
  ) => Effect.Effect<T, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly notify: (method: string, params?: unknown) => Effect.Effect<void, ZcodeAppServerError>;
  readonly readWorkspacePresentation: (
    workspace: ZcodeWorkspaceRef,
    timeoutMs?: number,
  ) => Effect.Effect<ZcodeWorkspacePresentation, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly updateAccountConfig: (
    params: ZcodeAccountConfigParams,
    timeoutMs?: number,
  ) => Effect.Effect<unknown, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly refreshProviderRegistry: (
    reason: string,
    timeoutMs?: number,
  ) => Effect.Effect<unknown, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly createSession: (
    params: ZcodeSessionCreateParams,
    timeoutMs?: number,
  ) => Effect.Effect<ZcodeSessionSnapshot, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly resumeSession: (
    params: ZcodeSessionResumeParams,
    timeoutMs?: number,
  ) => Effect.Effect<ZcodeSessionSnapshot, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly listSessions: (
    params?: ZcodeSessionListParams,
    timeoutMs?: number,
  ) => Effect.Effect<ReadonlyArray<ZcodeSessionSummary>, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly readSession: (
    params: ZcodeSessionReadParams,
    timeoutMs?: number,
  ) => Effect.Effect<ZcodeSessionSnapshot, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly subscribeSession: (
    params: ZcodeSessionSubscribeParams,
    timeoutMs?: number,
  ) => Effect.Effect<ZcodeSessionSubscribeResult, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly sendSessionMessage: (
    params: ZcodeSessionSendParams,
    timeoutMs?: number,
  ) => Effect.Effect<ZcodeSessionSendResult, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly stopSession: (
    sessionId: string,
    timeoutMs?: number,
  ) => Effect.Effect<void, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly forkSession: (
    params: ZcodeSessionForkParams,
    timeoutMs?: number,
  ) => Effect.Effect<ZcodeSessionForkResult, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly compactSession: (
    params: ZcodeSessionCompactParams,
    timeoutMs?: number,
  ) => Effect.Effect<ZcodeSessionCompactResult, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly closeSession: (
    sessionId: string,
    expectedPersistence?: "immediate" | "deferred",
    timeoutMs?: number,
  ) => Effect.Effect<void, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly setSessionModel: (
    params: ZcodeSessionSetModelParams,
    timeoutMs?: number,
  ) => Effect.Effect<ZcodeSessionSnapshot, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly setSessionThoughtLevel: (
    params: ZcodeSessionSetThoughtLevelParams,
    timeoutMs?: number,
  ) => Effect.Effect<ZcodeSessionSnapshot, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly setSessionMode: (
    params: ZcodeSessionSetModeParams,
    timeoutMs?: number,
  ) => Effect.Effect<ZcodeSessionSnapshot, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly ensureSessionReady: (
    sessionId: string,
    workspace?: ZcodeWorkspaceRef,
    timeoutMs?: number,
  ) => Effect.Effect<void, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly getSessionUsage: (
    sessionId: string,
    timeoutMs?: number,
  ) => Effect.Effect<ZcodeRecord, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly getUsageStats: (
    params: { readonly range: "7d" | "30d"; readonly timeZone?: string | undefined },
    timeoutMs?: number,
  ) => Effect.Effect<ZcodeRecord, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly generateText: (
    params: ZcodeGenerateTextParams,
    timeoutMs?: number,
  ) => Effect.Effect<ZcodeGenerateTextResult, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly cancelGenerateText: (
    operationId: string,
    timeoutMs?: number,
  ) => Effect.Effect<void, ZcodeAppServerError | ZcodeAppServerTimeoutError>;
  readonly notifications: Queue.Queue<ZcodeProtocolNotification, ZcodeAppServerError>;
  readonly registerSessionQueue: (
    sessionId: string,
  ) => Effect.Effect<Queue.Queue<ZcodeProtocolNotification, ZcodeAppServerError>>;
  readonly unregisterSessionQueue: (sessionId: string) => Effect.Effect<void>;
  readonly exited: Effect.Effect<number, ZcodeAppServerError>;
  readonly shutdown: (timeoutMs?: number) => Effect.Effect<void>;
  readonly terminate: Effect.Effect<void>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 1_500;
const TERMINATION_GRACE = Duration.seconds(1);
const TERMINATION_POLL_INTERVAL = Duration.millis(20);
const ERROR_DETAIL_MAX_CHARS = 300;

const DEFAULT_RUNTIME_PREFERENCES: ZcodeRecord = {
  nativeSearchEnhancementsEnabled: false,
  toolSearchMode: "off",
  totalTokensReminderEnabled: false,
  agentAlwaysBackgroundEnabled: true,
  memoryEnabled: false,
  askUserQuestionAutoResolutionEnabled: false,
  modelContextBudgetStrategy: "preflight-v1",
};

interface PendingRequest {
  readonly operation: string;
  readonly deferred: Deferred.Deferred<unknown, ZcodeAppServerError>;
}

function summarizeErrorDetail(detail: string | undefined): string | undefined {
  if (detail === undefined) return undefined;
  return detail.length > ERROR_DETAIL_MAX_CHARS
    ? `${detail.slice(0, ERROR_DETAIL_MAX_CHARS)}…`
    : detail;
}

function describeStdoutClosure(exitCode: number | undefined): string {
  if (exitCode === undefined || !Number.isFinite(exitCode)) {
    return "zcode app-server closed stdout";
  }
  return `zcode app-server exited with code ${exitCode}`;
}

function extractNotificationSessionId(notification: ZcodeProtocolNotification): string | undefined {
  const params = notification.params;
  if (!Predicate.isObject(params) || Array.isArray(params)) return undefined;
  return zcodeRecordNonEmptyString(params, "sessionId");
}

function resolveEnvApiKeyForRuntimeHeaders(
  params: ZcodeProviderRuntimeHeadersRequestParams,
  environment: NodeJS.ProcessEnv,
): ZcodeProviderRuntimeHeadersResponse {
  const bigModelKey = environment[ZCODE_BIGMODEL_API_KEY_ENV_VAR]?.trim();
  const zaiKey = environment[ZCODE_ZAI_API_KEY_ENV_VAR]?.trim();
  const accountType = params.accountAccess?.accountType?.toLowerCase();
  const providerLower = params.providerId.toLowerCase();

  let selectedKey: string | undefined;
  if (accountType === "zai" || providerLower.includes("zai")) {
    selectedKey = zaiKey || bigModelKey;
  } else if (accountType === "bigmodel" || providerLower.includes("bigmodel")) {
    selectedKey = bigModelKey || zaiKey;
  } else {
    selectedKey = bigModelKey || zaiKey;
  }

  if (selectedKey && selectedKey.length > 0) {
    return {
      headersApplied: true,
      requestAuth: { apiKey: selectedKey },
    };
  }

  return {
    headersApplied: false,
    errorMessage:
      "Configure BIGMODEL_API_KEY or ZAI_API_KEY in N1 Code ZCode settings (or configure a manual provider in ~/.zcode/v2/provider_config.json).",
  };
}

const logDroppedZcodeRecords = (droppedLengths: ReadonlyArray<number>) =>
  Effect.forEach(
    droppedLengths,
    (recordLength) =>
      Effect.logWarning("Dropping oversized zcode app-server stdout record.", {
        recordLength,
      }),
    { discard: true },
  );

/**
 * `hasExited` is checked before each signal so recycled OS pids never receive SIGKILL.
 */
const terminateZcodeProcess = Effect.fn("ZcodeAppServer.terminateProcess")(function* (
  kill: (signal: NodeJS.Signals) => boolean,
  hasExited: () => boolean,
  groupGone: () => boolean,
) {
  if (hasExited()) return;
  if (!kill("SIGTERM")) return;
  yield* Effect.sleep(TERMINATION_POLL_INTERVAL).pipe(
    Effect.repeat({ until: groupGone }),
    Effect.timeoutOption(TERMINATION_GRACE),
    // Process teardown polls wall-clock time so TestClock tests never stall.
    Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
  );
  if (hasExited()) return;
  kill("SIGKILL");
});

export const makeZcodeAppServerClient = Effect.fn("ZcodeAppServer.makeClient")(function* (
  options: ZcodeAppServerSpawnOptions,
): Effect.fn.Return<
  ZcodeAppServerClient,
  ZcodeAppServerError | ZcodeAppServerTimeoutError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | Scope.Scope
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;
  const defaultTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const resolvedLaunchArgs = resolveZcodeLaunchArgs(options.settings?.launchArgs ?? "");
  if (!resolvedLaunchArgs.ok) {
    return yield* new ZcodeAppServerError({
      operation: "launch",
      detail: resolvedLaunchArgs.message,
    });
  }

  const launchTarget = yield* resolveZcodeLaunchTarget(
    options.settings,
    options.env,
    options.homeDirectory,
  );
  const childEnv = mergeZcodeLaunchEnvironment(options.env, launchTarget);
  const authContext = yield* readZcodeLocalAuthContext({
    dataBaseDir: launchTarget.dataBaseDir,
    environment: childEnv,
    builtinConfigPath: launchTarget.builtinConfigPath,
    personalConfigPath: launchTarget.personalConfigPath,
  });

  const surface = options.surface ?? "desktop";
  const cliArgs = [
    ...launchTarget.prefixArgs,
    "app-server",
    "--surface",
    surface,
    ...(options.cwd !== undefined ? ["--cwd", options.cwd] : []),
    ...resolvedLaunchArgs.args,
  ];
  const spawnCommand = yield* resolveSpawnCommand(launchTarget.command, cliArgs, {
    env: childEnv,
  }).pipe(Effect.mapError((cause) => new ZcodeAppServerError({ operation: "spawn", cause })));

  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: childEnv,
        extendEnv: false,
        shell: spawnCommand.shell,
        detached: platform !== "win32",
        // `endOnDone: true` lets `Queue.end(outgoing)` close child stdin cleanly -> exit 0.
        stdin: { stream: "pipe", endOnDone: true },
      }),
    )
    .pipe(Effect.mapError((cause) => new ZcodeAppServerError({ operation: "spawn", cause })));

  let childExited = false;
  let diagnosingStdoutClose = false;
  let activeHandlers: ZcodeAppServerHandlers = options.handlers ?? {};

  const killProcessGroup = (signal: NodeJS.Signals): boolean => {
    try {
      if (platform === "win32") {
        process.kill(Number(child.pid), signal);
      } else {
        signalProcessGroup(Number(child.pid), signal);
      }
      return true;
    } catch {
      return false;
    }
  };

  const hasExited = (): boolean => {
    if (childExited) return true;
    try {
      if (platform === "win32") process.kill(Number(child.pid), 0);
      else signalProcessGroup(Number(child.pid), 0);
      return false;
    } catch {
      return true;
    }
  };

  const processGroupGone = (): boolean => {
    try {
      signalProcessGroup(Number(child.pid), 0);
      return false;
    } catch (cause) {
      return (cause as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
    }
  };

  const terminateWindowsTree = Effect.gen(function* () {
    if (hasExited()) return;
    const taskkill = yield* spawner.spawn(
      ChildProcess.make(windowsSystem32Path(yield* HostProcess.Environment, "taskkill.exe"), [
        "/PID",
        String(child.pid),
        "/T",
        "/F",
      ]),
    );
    yield* taskkill.exitCode;
  }).pipe(Effect.scoped, Effect.ignore);

  const terminateProcess =
    platform === "win32"
      ? terminateWindowsTree
      : terminateZcodeProcess(killProcessGroup, hasExited, processGroupGone);

  const pendingRequests = new Map<string, PendingRequest>();
  const sessionQueues = new Map<
    string,
    Queue.Queue<ZcodeProtocolNotification, ZcodeAppServerError>
  >();
  const notifications = yield* Queue.unbounded<ZcodeProtocolNotification, ZcodeAppServerError>();
  const outgoing = yield* Queue.unbounded<Uint8Array, Cause.Done | ZcodeAppServerError>();
  const transportDown = yield* Deferred.make<never, ZcodeAppServerError>();
  const exitDeferred = yield* Deferred.make<number, ZcodeAppServerError>();
  let nextRequestId = 0;

  const failTransport = Effect.fn("ZcodeAppServer.failTransport")(function* (
    error: ZcodeAppServerError,
  ) {
    const claimed = yield* Deferred.fail(transportDown, error);
    if (!claimed) return;
    for (const [key, pending] of pendingRequests) {
      pendingRequests.delete(key);
      yield* Deferred.fail(pending.deferred, error);
    }
    yield* Queue.fail(outgoing, error);
    yield* Queue.fail(notifications, error);
    for (const [sessionId, queue] of sessionQueues) {
      sessionQueues.delete(sessionId);
      yield* Queue.fail(queue, error);
    }
  });

  const shutdownGracefully = Effect.fn("ZcodeAppServer.shutdown")(function* (
    timeoutMs: number = DEFAULT_SHUTDOWN_TIMEOUT_MS,
  ): Effect.fn.Return<void> {
    // Closing stdin tells `zcode app-server` (`UBt.onClose`) to drain and exit 0 cleanly.
    yield* Queue.end(outgoing).pipe(Effect.ignore);
    yield* Deferred.await(exitDeferred).pipe(
      Effect.timeoutOption(Duration.millis(timeoutMs)),
      Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
      Effect.ignore,
    );
    yield* failTransport(
      new ZcodeAppServerError({
        operation: "shutdown",
        detail: "zcode app-server was stopped",
      }),
    ).pipe(Effect.ignore);
    yield* terminateProcess.pipe(Effect.ignore);
  });

  // Register teardown immediately after spawn so interrupted initialization never leaks a process.
  yield* Scope.addFinalizer(
    scope,
    shutdownGracefully(DEFAULT_SHUTDOWN_TIMEOUT_MS).pipe(Effect.uninterruptible),
  );

  const sendRaw =
    /* Avoid per-write spans on streaming frames. */
    Effect.fnUntraced(function* (record: ZcodeRecord): Effect.fn.Return<void, ZcodeAppServerError> {
      const accepted = yield* Queue.offer(
        outgoing,
        new TextEncoder().encode(`${encodeZcodeJsonLine(record)}\n`),
      );
      if (!accepted) {
        return yield* Deferred.await(transportDown);
      }
    });

  const handleServerRequest = Effect.fn("ZcodeAppServer.handleServerRequest")(function* (
    id: ZcodeWireId,
    method: string,
    params: unknown,
  ) {
    const replySuccess = (result: unknown) =>
      sendRaw(buildZcodeSuccessResponseFrame(id, result)).pipe(Effect.ignore);
    const replyError = (code: number, message: string) =>
      sendRaw(buildZcodeErrorResponseFrame(id, code, message)).pipe(Effect.ignore);

    if (method === "session/requestRuntimePreferences") {
      yield* replySuccess(DEFAULT_RUNTIME_PREFERENCES);
      return;
    }

    if (method === "session/readReplyLanguage") {
      yield* replySuccess({ language: null });
      return;
    }

    if (method === "interaction/requestCredentialCipher") {
      const reqId =
        Predicate.isObject(params) && !Array.isArray(params)
          ? (zcodeRecordNonEmptyString(params, "requestId") ?? String(id))
          : String(id);
      yield* replySuccess({
        requestId: reqId,
        result: {
          ok: false,
          error: {
            code: "CREDENTIAL_SECURE_STORAGE_UNAVAILABLE",
            message: "No host cipher",
          },
        },
      });
      return;
    }

    if (method === "interaction/requestOfficialMcpAuthHeaders") {
      yield* replyError(-32601, "Official MCP auth headers are not supported by host");
      return;
    }

    if (method === "interaction/requestPermission") {
      const parsed = parseZcodePermissionRequest(params);
      if (parsed === undefined) {
        yield* replyError(-32602, "Invalid interaction/requestPermission params");
        return;
      }
      if (activeHandlers.onPermissionRequest !== undefined) {
        const decision = yield* activeHandlers.onPermissionRequest(parsed);
        yield* replySuccess(decision);
        return;
      }
      yield* replySuccess({
        decision: "deny",
        reason: "No permission handler registered.",
      } satisfies ZcodePermissionDecisionResponse);
      return;
    }

    if (method === "interaction/requestUserInput") {
      const parsed = parseZcodeUserInputRequest(params);
      if (parsed === undefined) {
        yield* replyError(-32602, "Invalid interaction/requestUserInput params");
        return;
      }
      if (activeHandlers.onUserInputRequest !== undefined) {
        const response = yield* activeHandlers.onUserInputRequest(parsed);
        yield* replySuccess(response);
        return;
      }
      yield* replySuccess({
        action: "cancel",
        reason: "No user input handler registered.",
      } satisfies ZcodeUserInputResponse);
      return;
    }

    if (method === "interaction/requestProviderRuntimeHeaders") {
      const parsed = parseZcodeProviderRuntimeHeadersRequest(params);
      if (parsed === undefined) {
        yield* replySuccess({
          headersApplied: false,
          errorMessage: "Invalid provider runtime headers request.",
        } satisfies ZcodeProviderRuntimeHeadersResponse);
        return;
      }
      if (activeHandlers.onProviderRuntimeHeadersRequest !== undefined) {
        const response = yield* activeHandlers.onProviderRuntimeHeadersRequest(parsed);
        yield* replySuccess(response);
        return;
      }
      yield* replySuccess(resolveEnvApiKeyForRuntimeHeaders(parsed, childEnv));
      return;
    }

    if (activeHandlers.onCustomRequest !== undefined) {
      const customResult = yield* activeHandlers.onCustomRequest(method, params).pipe(
        Effect.matchEffect({
          onFailure: (err) => replyError(err.code, err.message),
          onSuccess: (result) => replySuccess(result),
        }),
      );
      return customResult;
    }

    yield* replyError(-32601, `Method not supported by host: ${method}`);
  });

  const routeRecord =
    /* Avoid per-frame tracing spans on streaming stdout records. */
    Effect.fnUntraced(function* (record: ZcodeRecord) {
      const classified = classifyZcodeWireMessage(record);
      switch (classified.kind) {
        case "success_response": {
          const key = String(classified.message.id);
          const pending = pendingRequests.get(key);
          if (pending !== undefined) {
            pendingRequests.delete(key);
            yield* Deferred.succeed(pending.deferred, classified.message.result);
          }
          return;
        }
        case "error_response": {
          const key = String(classified.message.id);
          const pending = pendingRequests.get(key);
          if (pending !== undefined) {
            pendingRequests.delete(key);
            yield* Deferred.fail(
              pending.deferred,
              new ZcodeAppServerError({
                operation: pending.operation,
                detail: summarizeErrorDetail(classified.message.error.message),
                code: classified.message.error.code,
                ...(classified.message.error.data !== undefined
                  ? { data: classified.message.error.data }
                  : {}),
              }),
            );
          }
          return;
        }
        case "server_request": {
          yield* handleServerRequest(
            classified.message.id,
            classified.message.method,
            classified.message.params,
          ).pipe(Effect.forkIn(scope));
          return;
        }
        case "notification": {
          const sessionId = extractNotificationSessionId(classified.message);
          if (sessionId !== undefined) {
            const sessionQueue = sessionQueues.get(sessionId);
            if (sessionQueue !== undefined) {
              yield* Queue.offer(sessionQueue, classified.message);
              return;
            }
          }
          yield* Queue.offer(notifications, classified.message);
          return;
        }
        case "unknown":
          return;
      }
    });

  // Watch exit before reading stdout so immediate crashes populate exitDeferred for diagnosis.
  yield* child.exitCode.pipe(
    Effect.matchEffect({
      onFailure: (cause) =>
        Deferred.fail(exitDeferred, new ZcodeAppServerError({ operation: "exit", cause })),
      onSuccess: (code) =>
        Effect.suspend(() => {
          childExited = true;
          return Deferred.succeed(exitDeferred, Number(code));
        }),
    }),
    Effect.forkIn(scope),
  );

  yield* Effect.gen(function* () {
    const frame = makeNdjsonFramer();
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          const { lines, droppedLengths } = frame(chunk);
          yield* logDroppedZcodeRecords(droppedLengths);
          for (const line of lines) {
            const record = parseZcodeJsonRecord(line);
            if (record === undefined) {
              yield* Effect.logDebug("Dropping non-JSON zcode app-server stdout line.", {
                lineLength: line.length,
              });
              continue;
            }
            yield* routeRecord(record);
          }
        }),
      ),
    );
    const flushed = frame("\n");
    yield* logDroppedZcodeRecords(flushed.droppedLengths);
    for (const line of flushed.lines) {
      const trailing = parseZcodeJsonRecord(line);
      if (trailing !== undefined) yield* routeRecord(trailing);
    }
  }).pipe(
    Effect.matchCauseEffect({
      onFailure: (cause) => failTransport(new ZcodeAppServerError({ operation: "read", cause })),
      onSuccess: Effect.fnUntraced(function* () {
        diagnosingStdoutClose = true;
        const polled = yield* Deferred.poll(exitDeferred);
        const maybeExitCode = Option.isSome(polled)
          ? yield* polled.value.pipe(
              Effect.asSome,
              Effect.orElseSucceed(() => Option.none<number>()),
            )
          : yield* Deferred.await(exitDeferred).pipe(
              Effect.timeoutOption(Duration.millis(250)),
              Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
              Effect.orElseSucceed(() => Option.none<number>()),
            );
        return yield* failTransport(
          new ZcodeAppServerError({
            operation: "read",
            detail: describeStdoutClosure(
              Option.isSome(maybeExitCode) ? maybeExitCode.value : undefined,
            ),
          }),
        );
      }),
    }),
    Effect.forkIn(scope),
  );

  yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      chunk.trim().length === 0
        ? Effect.void
        : // Log stderr length only; raw stderr may carry tokens or prompts.
          Effect.logDebug("zcode app-server stderr", { stderrLength: chunk.length }),
    ),
    Effect.ignore,
    Effect.forkIn(scope),
  );

  yield* Stream.fromQueue(outgoing).pipe(
    Stream.run(child.stdin),
    Effect.catchCause((cause) =>
      diagnosingStdoutClose
        ? Effect.void
        : failTransport(new ZcodeAppServerError({ operation: "write", cause })),
    ),
    Effect.forkIn(scope),
  );

  const request = Effect.fn("ZcodeAppServer.request")(function* <T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs: number = defaultTimeoutMs,
  ): Effect.fn.Return<T, ZcodeAppServerError | ZcodeAppServerTimeoutError> {
    const id = ++nextRequestId;
    const key = String(id);
    const deferred = yield* Deferred.make<unknown, ZcodeAppServerError>();
    pendingRequests.set(key, { operation: method, deferred });

    const frame = buildZcodeRequestFrame(id, method, params);
    yield* sendRaw(frame).pipe(
      Effect.tapError(() => Effect.sync(() => pendingRequests.delete(key))),
    );

    const result = yield* Effect.raceFirst(
      Deferred.await(deferred),
      Deferred.await(transportDown),
    ).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () => Effect.fail(new ZcodeAppServerTimeoutError({ operation: method, timeoutMs })),
      }),
      Effect.onInterrupt(() => Effect.sync(() => pendingRequests.delete(key))),
      Effect.onError(() => Effect.sync(() => pendingRequests.delete(key))),
    );

    return result as T;
  });

  const notify: ZcodeAppServerClient["notify"] = (method, params) =>
    sendRaw(buildZcodeNotificationFrame(method, params));

  const requireSnapshot = (
    operation: string,
    raw: unknown,
  ): Effect.Effect<ZcodeSessionSnapshot, ZcodeAppServerError> => {
    const snapshot = parseZcodeSessionSnapshot(raw);
    if (snapshot === undefined) {
      return Effect.fail(
        new ZcodeAppServerError({
          operation,
          detail: "ZCode app-server response did not contain a valid SessionSnapshot",
        }),
      );
    }
    return Effect.succeed(snapshot);
  };

  const registerSessionQueue: ZcodeAppServerClient["registerSessionQueue"] = Effect.fn(
    "ZcodeAppServer.registerSessionQueue",
  )(function* (sessionId: string) {
    const existing = sessionQueues.get(sessionId);
    if (existing !== undefined) return existing;
    const queue = yield* Queue.unbounded<ZcodeProtocolNotification, ZcodeAppServerError>();
    sessionQueues.set(sessionId, queue);
    return queue;
  });

  const unregisterSessionQueue: ZcodeAppServerClient["unregisterSessionQueue"] = Effect.fn(
    "ZcodeAppServer.unregisterSessionQueue",
  )(function* (sessionId: string) {
    const queue = sessionQueues.get(sessionId);
    sessionQueues.delete(sessionId);
    if (queue !== undefined) {
      yield* Queue.shutdown(queue).pipe(Effect.ignore);
    }
  });

  const terminate: Effect.Effect<void> = failTransport(
    new ZcodeAppServerError({
      operation: "terminate",
      detail: "zcode app-server was terminated",
    }),
  ).pipe(Effect.andThen(terminateProcess), Effect.ignore, Effect.uninterruptible);

  // 1. Handshake: runtime/capabilities
  const rawCapabilities = yield* request("runtime/capabilities", {
    hostCapabilities: {
      sessionDirectorySource: true,
      sessionWorkspaceRouting: true,
    },
  });
  const capabilities = parseZcodeRuntimeCapabilities(rawCapabilities);

  // 2. Push account config snapshot so `account:*` built-in models unlock (fail-closed otherwise).
  const shouldPushAccountConfig =
    options.syncAccountConfig !== false &&
    authContext.basedOnZCodeBuiltinRevision !== undefined &&
    (authContext.hasBigModelEnvKey ||
      authContext.hasZaiEnvKey ||
      authContext.hasOAuthCredentials);

  if (shouldPushAccountConfig && authContext.basedOnZCodeBuiltinRevision !== undefined) {
    const nowMs = yield* Clock.currentTimeMillis;
    const accountParams = buildZcodeAccountConfigParams({
      revision: `n1-account-${nowMs}`,
      basedOnZCodeBuiltinRevision: authContext.basedOnZCodeBuiltinRevision,
      primaryProviderId: authContext.primaryAccountProviderId,
      additionalProviderIds: authContext.additionalAccountProviderIds,
      effectiveAt: nowMs,
    });
    yield* request("provider/updateAccountConfig", accountParams).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("ZCode provider/updateAccountConfig failed; continuing.", {
          cause: String(cause),
        }),
      ),
    );
  }

  return {
    capabilities,
    launchTarget,
    authContext,
    setHandlers: (handlers) => {
      activeHandlers = handlers;
    },
    request,
    notify,
    readWorkspacePresentation: (workspace, timeoutMs) =>
      request("workspace/readPresentation", { workspace }, timeoutMs).pipe(
        Effect.map((raw) => parseZcodeWorkspacePresentation(raw, workspace)),
      ),
    updateAccountConfig: (params, timeoutMs) =>
      request("provider/updateAccountConfig", params, timeoutMs),
    refreshProviderRegistry: (reason, timeoutMs) =>
      request("provider/refreshRegistry", { reason }, timeoutMs),
    createSession: (params, timeoutMs) =>
      request("session/create", params, timeoutMs).pipe(
        Effect.flatMap((raw) => requireSnapshot("session/create", raw)),
      ),
    resumeSession: (params, timeoutMs) =>
      request("session/resume", params, timeoutMs).pipe(
        Effect.flatMap((raw) => requireSnapshot("session/resume", raw)),
      ),
    listSessions: (params, timeoutMs) =>
      request("session/list", params ?? {}, timeoutMs).pipe(
        Effect.map((raw) => {
          const obj = Predicate.isObject(raw) && !Array.isArray(raw) ? raw : undefined;
          const items = zcodeRecordArray(obj, "sessions") ?? [];
          const sessions: ZcodeSessionSummary[] = [];
          for (const item of items) {
            const snap = parseZcodeSessionSnapshot({ session: item });
            if (snap !== undefined) sessions.push(snap.session);
          }
          return sessions;
        }),
      ),
    readSession: (params, timeoutMs) =>
      request("session/read", params, timeoutMs).pipe(
        Effect.flatMap((raw) => requireSnapshot("session/read", raw)),
      ),
    subscribeSession: (params, timeoutMs) =>
      request("session/subscribe", params, timeoutMs).pipe(
        Effect.map((raw): ZcodeSessionSubscribeResult => {
          const obj = Predicate.isObject(raw) && !Array.isArray(raw) ? raw : {};
          const rawEvents = zcodeRecordArray(obj, "events") ?? [];
          const events = rawEvents
            .map(parseZcodeSessionEvent)
            .filter(Predicate.isNotUndefined);
          const snapshot =
            obj["snapshot"] !== undefined ? parseZcodeSessionSnapshot(obj["snapshot"]) : undefined;
          return {
            sessionId: zcodeRecordNonEmptyString(obj, "sessionId") ?? params.sessionId,
            eventSeq: zcodeRecordNumber(obj, "eventSeq") ?? 0,
            events,
            ...(snapshot !== undefined ? { snapshot } : {}),
          };
        }),
      ),
    sendSessionMessage: (params, timeoutMs) =>
      request("session/send", params, timeoutMs).pipe(
        Effect.map((raw): ZcodeSessionSendResult => {
          const obj = Predicate.isObject(raw) && !Array.isArray(raw) ? raw : {};
          return {
            accepted: zcodeRecordBoolean(obj, "accepted") ?? true,
            sessionId: zcodeRecordNonEmptyString(obj, "sessionId") ?? params.sessionId,
            stateRevision: zcodeRecordNumber(obj, "stateRevision") ?? 0,
          };
        }),
      ),
    stopSession: (sessionId, timeoutMs) =>
      request("session/stop", { sessionId }, timeoutMs).pipe(Effect.asVoid),
    forkSession: (params, timeoutMs) =>
      request("session/fork", params, timeoutMs).pipe(
        Effect.flatMap((raw) => {
          const obj = Predicate.isObject(raw) && !Array.isArray(raw) ? raw : undefined;
          return requireSnapshot("session/fork", obj?.["snapshot"]).pipe(
            Effect.map(
              (snapshot): ZcodeSessionForkResult => ({
                forkedSessionId:
                  zcodeRecordNonEmptyString(obj, "forkedSessionId") ?? snapshot.session.sessionId,
                response: zcodeRecordString(obj, "response") ?? "",
                snapshot,
              }),
            ),
          );
        }),
      ),
    compactSession: (params, timeoutMs) =>
      request("session/compact", params, timeoutMs).pipe(
        Effect.flatMap((raw) => {
          const obj = Predicate.isObject(raw) && !Array.isArray(raw) ? raw : undefined;
          return requireSnapshot("session/compact", obj?.["snapshot"]).pipe(
            Effect.map((snapshot): ZcodeSessionCompactResult => {
              const compactObj = zcodeRecordObject(obj, "compact");
              const rawState = zcodeRecordNonEmptyString(compactObj, "state");
              const state =
                rawState === "accepted" || rawState === "already_running" ? rawState : undefined;
              return {
                response: zcodeRecordString(obj, "response") ?? "",
                snapshot,
                ...(state !== undefined
                  ? {
                      compact: {
                        state,
                        inputId: zcodeRecordNonEmptyString(compactObj, "inputId"),
                        operationId: zcodeRecordNonEmptyString(compactObj, "operationId"),
                      },
                    }
                  : {}),
              };
            }),
          );
        }),
      ),
    closeSession: (sessionId, expectedPersistence, timeoutMs) =>
      request(
        "session/close",
        {
          sessionId,
          ...(expectedPersistence !== undefined ? { expectedPersistence } : {}),
        },
        timeoutMs,
      ).pipe(Effect.asVoid),
    setSessionModel: (params, timeoutMs) =>
      request("session/setModel", params, timeoutMs).pipe(
        Effect.flatMap((raw) => requireSnapshot("session/setModel", raw)),
      ),
    setSessionThoughtLevel: (params, timeoutMs) =>
      request("session/setThoughtLevel", params, timeoutMs).pipe(
        Effect.flatMap((raw) => requireSnapshot("session/setThoughtLevel", raw)),
      ),
    setSessionMode: (params, timeoutMs) =>
      request("session/setMode", params, timeoutMs).pipe(
        Effect.flatMap((raw) => requireSnapshot("session/setMode", raw)),
      ),
    ensureSessionReady: (sessionId, workspace, timeoutMs) =>
      request(
        "session/lifecycle/ensureReady",
        {
          sessionId,
          ...(workspace !== undefined ? { workspace } : {}),
        },
        timeoutMs,
      ).pipe(Effect.asVoid),
    getSessionUsage: (sessionId, timeoutMs) =>
      request("session/usage", { sessionId }, timeoutMs).pipe(
        Effect.map((raw) => (Predicate.isObject(raw) && !Array.isArray(raw) ? raw : {})),
      ),
    getUsageStats: (params, timeoutMs) =>
      request("usage/stats", params, timeoutMs).pipe(
        Effect.map((raw) => (Predicate.isObject(raw) && !Array.isArray(raw) ? raw : {})),
      ),
    generateText: (params, timeoutMs) =>
      request("workspace/generateText", params, timeoutMs).pipe(
        Effect.flatMap((raw) => {
          const obj = Predicate.isObject(raw) && !Array.isArray(raw) ? raw : undefined;
          const text = zcodeRecordString(obj, "text");
          if (text === undefined) {
            return Effect.fail(
              new ZcodeAppServerError({
                operation: "workspace/generateText",
                detail: "ZCode app-server response did not include generated text",
              }),
            );
          }
          return Effect.succeed({
            text,
            finishReason: zcodeRecordNonEmptyString(obj, "finishReason"),
            usage: zcodeRecordObject(obj, "usage"),
          } satisfies ZcodeGenerateTextResult);
        }),
      ),
    cancelGenerateText: (operationId, timeoutMs) =>
      request("workspace/cancelGenerateText", { operationId }, timeoutMs).pipe(Effect.asVoid),
    notifications,
    registerSessionQueue,
    unregisterSessionQueue,
    exited: Deferred.await(exitDeferred),
    shutdown: (timeoutMs) => shutdownGracefully(timeoutMs).pipe(Effect.uninterruptible),
    terminate,
  } satisfies ZcodeAppServerClient;
});
