// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous SHA-256 credential digest for discovery cache key.
import * as NodeCrypto from "node:crypto";

import {
  ProviderDriverKind,
  type ModelCapabilities,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderAuth,
  type ServerProviderModel,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
} from "@n1code/contracts";
import {
  brokenVersionDetail,
  noCompatibilityPolicy,
  type ProviderCompatibilityLookup,
} from "@n1code/provider-core/server/compatibility";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  type ProviderMaintenanceCapabilities,
} from "@n1code/provider-core/server/maintenanceResolver";
import { DeferringFailedCheck } from "@n1code/provider-core/server/managedProvider";
import * as ProviderLatestVersions from "@n1code/provider-core/server/ProviderLatestVersions";
import {
  buildSelectOptionDescriptor,
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
  type ServerProviderDraft,
  type ServerProviderPresentation,
} from "@n1code/provider-core/server/snapshotProbe";
import * as HostProcess from "@n1code/shared/HostProcess";
import { createModelCapabilities } from "@n1code/shared/model";
import { causeErrorTag } from "@n1code/shared/observability";
import { resolveSpawnCommand } from "@n1code/shared/shell";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  CODEBUDDY_API_KEY_ENV_VAR,
  CODEBUDDY_AUTH_TOKEN_ENV_VAR,
  CODEBUDDY_DEFAULT_BINARY,
  CODEBUDDY_DEFAULT_MODEL,
  CODEBUDDY_NPM_PACKAGE_NAME,
  resolveCodebuddyConfigDir,
  resolveCodebuddyLaunchArgs,
  type CodebuddySettings,
} from "../settings.ts";
import {
  CODEBUDDY_MODEL_CONFIG_ID,
  CODEBUDDY_SUPPORTED_RUNTIME_MODES,
  CODEBUDDY_THOUGHT_LEVEL_CONFIG_ID,
  makeCodebuddyAcpRuntime,
  resolveCodebuddyLaunchTarget,
  type CodebuddyLaunchTarget,
} from "./acpSupport.ts";
import { CODEBUDDY_GET_USER_INFO_EXT_METHOD } from "./auth.ts";
import { probeCodebuddyUsageLimits } from "./usageLimits.ts";

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

const CODEBUDDY_DRIVER_KIND = ProviderDriverKind.make("codebuddy");
const VERSION_PROBE_TIMEOUT_MS = 10_000;
const ACP_DISCOVERY_TIMEOUT_MS = 20_000;
const COMMANDS_SETTLE_DELAY_MS = 350;
const MAX_CACHED_ACP_DISCOVERIES = 32;
const ACP_DISCOVERY_CACHE_TTL_MS = 30 * 60 * 1_000;

const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });

export const CODEBUDDY_PRESENTATION: ServerProviderPresentation = {
  displayName: "CodeBuddy",
  showInteractionModeToggle: true,
  reportsContextWindow: true,
  supportsConversationRollback: false,
  supportedRuntimeModes: CODEBUDDY_SUPPORTED_RUNTIME_MODES,
};

const CODEBUDDY_EFFORT_LABELS: Readonly<Record<string, string>> = {
  disabled: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  enabled: "On (default)",
};

const TUI_ONLY_CODEBUDDY_COMMANDS = new Set([
  "clear",
  "exit",
  "login",
  "logout",
  "theme",
  "vim",
  "keybindings",
  "terminal-setup",
  "statusline",
]);

const FALLBACK_CODEBUDDY_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: CODEBUDDY_DEFAULT_MODEL,
    name: "Auto",
    isCustom: false,
    isDefault: true,
    capabilities: EMPTY_CAPABILITIES,
  },
];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return Predicate.isObject(value) && !Array.isArray(value) ? value : undefined;
}

function modelCapabilitiesFromMeta(meta: unknown): ModelCapabilities {
  const root = asRecord(meta);
  const rawOptions = root?.["effortOptions"];
  if (!Array.isArray(rawOptions) || rawOptions.length === 0) {
    return EMPTY_CAPABILITIES;
  }
  const choices: Array<{ readonly value: string; readonly label: string }> = [];
  for (const entry of rawOptions) {
    if (typeof entry === "string" && entry.trim().length > 0) {
      const value = entry.trim();
      choices.push({ value, label: CODEBUDDY_EFFORT_LABELS[value] ?? value });
    } else {
      const obj = asRecord(entry);
      const value = typeof obj?.["value"] === "string" ? obj["value"].trim() : "";
      if (value.length === 0) continue;
      const name = typeof obj?.["name"] === "string" ? obj["name"].trim() : "";
      choices.push({ value, label: name || (CODEBUDDY_EFFORT_LABELS[value] ?? value) });
    }
  }
  if (choices.length === 0) return EMPTY_CAPABILITIES;
  return createModelCapabilities({
    optionDescriptors: [
      buildSelectOptionDescriptor({
        id: "reasoningEffort",
        label: "Thinking",
        options: choices.map((choice) => ({
          value: choice.value,
          label: choice.label,
          isDefault: choice.value === "high" || choice.value === "enabled",
        })),
      }),
    ],
  });
}

function fallbackThoughtCapabilities(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | undefined,
): ModelCapabilities {
  const effortOption = configOptions?.find(
    (option) =>
      option.type === "select" &&
      (option.id === CODEBUDDY_THOUGHT_LEVEL_CONFIG_ID || option.category === "thought_level"),
  );
  if (effortOption?.type !== "select") return EMPTY_CAPABILITIES;
  const choices = effortOption.options.flatMap((entry) =>
    "value" in entry ? [entry] : entry.options,
  );
  if (choices.length === 0) return EMPTY_CAPABILITIES;
  return createModelCapabilities({
    optionDescriptors: [
      buildSelectOptionDescriptor({
        id: "reasoningEffort",
        label: "Thinking",
        options: choices.map((choice) => ({
          value: choice.value,
          label: choice.name.trim() || (CODEBUDDY_EFFORT_LABELS[choice.value] ?? choice.value),
          isDefault: choice.value === effortOption.currentValue,
        })),
      }),
    ],
  });
}

export function parseCodebuddyAcpModels(sessionSetup: {
  readonly configOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined;
  readonly models?: EffectAcpSchema.SessionModelState | null | undefined;
}): ReadonlyArray<ServerProviderModel> {
  const configOptions = sessionSetup.configOptions ?? undefined;
  const modelOption = configOptions?.find(
    (option) =>
      option.type === "select" &&
      (option.id === CODEBUDDY_MODEL_CONFIG_ID || option.category === "model"),
  );

  const metaByModelId = new Map<string, unknown>();
  if (sessionSetup.models?.availableModels) {
    for (const model of sessionSetup.models.availableModels) {
      metaByModelId.set(model.modelId, (model as { readonly _meta?: unknown })._meta);
    }
  }

  const rawEntries: Array<{
    readonly value: string;
    readonly name: string;
    readonly meta?: unknown;
  }> = [];

  if (modelOption?.type === "select") {
    for (const entry of modelOption.options) {
      if ("value" in entry) {
        rawEntries.push({
          value: entry.value,
          name: entry.name,
          meta: (entry as { readonly _meta?: unknown })._meta ?? metaByModelId.get(entry.value),
        });
      } else {
        for (const choice of entry.options) {
          rawEntries.push({
            value: choice.value,
            name: choice.name,
            meta: (choice as { readonly _meta?: unknown })._meta ?? metaByModelId.get(choice.value),
          });
        }
      }
    }
  } else if (sessionSetup.models?.availableModels) {
    for (const model of sessionSetup.models.availableModels) {
      rawEntries.push({
        value: model.modelId,
        name: model.name,
        meta: (model as { readonly _meta?: unknown })._meta,
      });
    }
  }

  const currentModelId =
    (modelOption?.type === "select" ? modelOption.currentValue : undefined) ??
    sessionSetup.models?.currentModelId;
  const fallbackCaps = fallbackThoughtCapabilities(configOptions);
  const seen = new Set<string>();
  const parsed: ServerProviderModel[] = [];

  for (const entry of rawEntries) {
    const slug = entry.value.trim();
    if (slug.length === 0 || seen.has(slug)) continue;
    seen.add(slug);
    const name = entry.name.trim() || slug;
    const metaCaps = modelCapabilitiesFromMeta(entry.meta);
    const hasMetaOptions = (metaCaps.optionDescriptors?.length ?? 0) > 0;
    const isDefault = currentModelId !== undefined && slug === currentModelId;
    parsed.push({
      slug,
      name,
      isCustom: false,
      ...(isDefault ? { isDefault: true } : {}),
      capabilities: hasMetaOptions ? metaCaps : fallbackCaps,
    });
  }

  if (parsed.length > 0 && !parsed.some((model) => model.isDefault === true)) {
    const first = parsed[0]!;
    parsed[0] = { ...first, isDefault: true };
  }

  return parsed;
}

export function parseCodebuddyAcpCommandsAndSkills(
  commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
): {
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
} {
  const slashCommands: ServerProviderSlashCommand[] = [];
  const skills: ServerProviderSkill[] = [];
  const seenCommands = new Set<string>();
  const seenSkills = new Set<string>();

  for (const command of commands) {
    const name = command.name.trim().replace(/^\/+/, "");
    if (name.length === 0 || name.startsWith("_")) continue;
    const description = command.description?.trim() ?? "";
    const skillMatch = /^\[Skill\]\s*(.*)$/i.exec(description);
    if (skillMatch !== null) {
      if (seenSkills.has(name)) continue;
      seenSkills.add(name);
      const skillDescription = skillMatch[1]?.trim();
      skills.push({
        name,
        path: `codebuddy:skill:builtin:${name}`,
        enabled: true,
        scope: "builtin",
        ...(skillDescription ? { description: skillDescription } : {}),
      });
      continue;
    }
    if (TUI_ONLY_CODEBUDDY_COMMANDS.has(name) || seenCommands.has(name)) continue;
    seenCommands.add(name);
    const hint = command.input && "hint" in command.input ? command.input.hint.trim() : undefined;
    slashCommands.push({
      name,
      ...(description.length > 0 ? { description } : {}),
      ...(hint && hint.length > 0 ? { input: { hint } } : {}),
    });
  }

  if (!slashCommands.some((command) => command.name === COMPACT_SLASH_COMMAND.name)) {
    slashCommands.unshift(COMPACT_SLASH_COMMAND);
  }
  return { slashCommands, skills };
}

export interface CodebuddyAcpUserInfo {
  readonly userId?: string;
  readonly label?: string;
  readonly authType?: string;
  /** In-memory OAuth token returned by `_codebuddy.ai/getUserInfo`. Never logged or persisted. */
  readonly accessToken?: string;
}

export function parseCodebuddyUserInfo(raw: unknown): CodebuddyAcpUserInfo | undefined {
  const root = asRecord(raw);
  const info = asRecord(root?.["userInfo"]);
  if (info === undefined) return undefined;
  const readTrimmed = (key: string): string | undefined => {
    const value = info[key];
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
  };
  const userId = readTrimmed("userId");
  const nickname = readTrimmed("userNickname") ?? readTrimmed("userName");
  const enterpriseName = readTrimmed("enterpriseName");
  const authType = readTrimmed("authType");
  const accessToken = readTrimmed("accessToken") ?? readTrimmed("token");
  const label = nickname ?? enterpriseName;
  if (userId === undefined && label === undefined && accessToken === undefined) {
    return undefined;
  }
  return {
    ...(userId !== undefined ? { userId } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(authType !== undefined ? { authType } : {}),
    ...(accessToken !== undefined ? { accessToken } : {}),
  };
}

function isCodebuddyAuthRequiredCause(cause: Cause.Cause<unknown>): boolean {
  const squashed = Cause.squash(cause);
  if (isAcpRequestError(squashed)) {
    if (squashed.code === -32000) return true;
    if (
      /auth(?:entication)?\s*required|not\s+logged\s+in|unauthenticated/i.test(
        squashed.errorMessage,
      )
    ) {
      return true;
    }
    const data = asRecord(squashed.data);
    if (data?.["category"] === "auth") return true;
  }
  return false;
}

function hashCodebuddyDiscoveryCredentials(environment: NodeJS.ProcessEnv): string {
  const apiKey = environment[CODEBUDDY_API_KEY_ENV_VAR]?.trim() ?? "";
  const authToken = environment[CODEBUDDY_AUTH_TOKEN_ENV_VAR]?.trim() ?? "";
  return NodeCrypto.createHash("sha256")
    .update(`${apiKey.length}:${apiKey}\0${authToken.length}:${authToken}`)
    .digest("hex");
}

export function resolveCodebuddyAuth(
  environment: NodeJS.ProcessEnv,
  discoveredModelsCount: number,
  userInfo?: CodebuddyAcpUserInfo,
): ServerProviderAuth {
  if (environment[CODEBUDDY_API_KEY_ENV_VAR]?.trim()) {
    return { status: "authenticated", type: "apiKey", label: "CodeBuddy API key" };
  }
  if (environment[CODEBUDDY_AUTH_TOKEN_ENV_VAR]?.trim()) {
    return { status: "authenticated", type: "oauth", label: "CodeBuddy token" };
  }
  if (userInfo !== undefined || discoveredModelsCount > 0) {
    return {
      status: "authenticated",
      type: "oauth",
      label: userInfo?.label ?? "CodeBuddy account",
    };
  }
  return { status: "unknown" };
}

function codebuddyModelsFromSettings(
  customModels: CodebuddySettings["customModels"],
  discovered: ReadonlyArray<ServerProviderModel> = [],
): ReadonlyArray<ServerProviderModel> {
  const base = discovered.length > 0 ? discovered : FALLBACK_CODEBUDDY_MODELS;
  return providerModelsFromSettings(base, customModels, EMPTY_CAPABILITIES);
}

const runCodebuddyCli = Effect.fn("CodebuddyProviderStatus.runCli")(function* (
  target: CodebuddyLaunchTarget,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const env = { ...environment, ...target.envOverrides };
  const spawnCommand = yield* resolveSpawnCommand(target.binaryPath, args, { env });
  return yield* spawnAndCollect(
    target.binaryPath,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env,
      shell: spawnCommand.shell,
      ...(cwd === undefined ? {} : { cwd }),
    }),
  );
});

interface CachedCodebuddyAcpDiscovery {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
  readonly version: string | null;
  readonly userInfo?: Omit<CodebuddyAcpUserInfo, "accessToken">;
  readonly cachedAtMs: number;
}

const codebuddyAcpDiscoveryCache = new Map<string, CachedCodebuddyAcpDiscovery>();

function readCachedCodebuddyAcpDiscovery(
  key: string,
  nowMs: number,
): CachedCodebuddyAcpDiscovery | undefined {
  const entry = codebuddyAcpDiscoveryCache.get(key);
  if (entry === undefined) return undefined;
  if (nowMs - entry.cachedAtMs > ACP_DISCOVERY_CACHE_TTL_MS) {
    codebuddyAcpDiscoveryCache.delete(key);
    return undefined;
  }
  return entry;
}

function writeCachedCodebuddyAcpDiscovery(key: string, entry: CachedCodebuddyAcpDiscovery): void {
  if (codebuddyAcpDiscoveryCache.has(key)) {
    codebuddyAcpDiscoveryCache.delete(key);
  } else if (codebuddyAcpDiscoveryCache.size >= MAX_CACHED_ACP_DISCOVERIES) {
    const oldestKey = codebuddyAcpDiscoveryCache.keys().next().value;
    if (oldestKey !== undefined) {
      codebuddyAcpDiscoveryCache.delete(oldestKey);
    }
  }
  codebuddyAcpDiscoveryCache.set(key, entry);
}

const shouldRunCodebuddyDeepProbe = Effect.fnUntraced(function* (
  mode: "auto" | "lightweight" | "deep",
) {
  if (mode === "deep") return true;
  if (mode === "lightweight") return false;
  if (yield* DeferringFailedCheck) return false;
  // Startup and periodic background refreshes run outside `refreshSnapshot`; keep them passive.
  let span = yield* Effect.currentParentSpan.pipe(Effect.option);
  while (Option.isSome(span)) {
    if (span.value._tag !== "Span") break;
    if (span.value.name === "ManagedServerProvider.refreshOnInterval") return false;
    if (span.value.name === "refreshSnapshot") return true;
    span = span.value.parent;
  }
  return false;
});

const probeCodebuddyViaAcp = Effect.fn("CodebuddyProviderStatus.probeViaAcp")(function* (input: {
  readonly settings: CodebuddySettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly homeDirectory: string;
}) {
  let latestCommands: ReadonlyArray<EffectAcpSchema.AvailableCommand> = [];
  const commandsReady = yield* Deferred.make<void>();
  const runtime = yield* makeCodebuddyAcpRuntime({
    settings: input.settings,
    environment: input.environment,
    homeDirectory: input.homeDirectory,
    cwd: input.cwd,
    authenticateOnAuthRequired: false,
    clientInfo: { name: "n1-code-provider-probe", version: "0.0.0" },
  });
  yield* runtime.handleSessionUpdate((notification) => {
    if (notification.update.sessionUpdate === "available_commands_update") {
      latestCommands = notification.update.availableCommands;
      return Deferred.succeed(commandsReady, undefined).pipe(Effect.asVoid);
    }
    return Effect.void;
  });
  const started = yield* runtime.start();
  const userInfo = yield* runtime.request(CODEBUDDY_GET_USER_INFO_EXT_METHOD, {}).pipe(
    Effect.map(parseCodebuddyUserInfo),
    Effect.timeoutOption(Duration.seconds(3)),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );
  yield* Deferred.await(commandsReady).pipe(
    Effect.timeoutOption(Duration.millis(COMMANDS_SETTLE_DELAY_MS)),
  );
  const configOptions = yield* runtime.getConfigOptions;
  const models = parseCodebuddyAcpModels({
    configOptions,
    models: started.sessionSetupResult.models,
  });
  const { slashCommands, skills } = parseCodebuddyAcpCommandsAndSkills(latestCommands);
  return {
    models,
    slashCommands,
    skills,
    version: started.initializeResult.agentInfo?.version ?? null,
    ...(userInfo !== undefined ? { userInfo } : {}),
  };
}, Effect.scoped);

export const makePendingCodebuddyProvider = Effect.fn("CodebuddyProviderStatus.makePending")(
  function* (settings: CodebuddySettings): Effect.fn.Return<ServerProviderDraft> {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const models = codebuddyModelsFromSettings(settings.customModels);

    if (!settings.enabled) {
      return buildServerProvider({
        driver: CODEBUDDY_DRIVER_KIND,
        presentation: CODEBUDDY_PRESENTATION,
        enabled: false,
        checkedAt,
        models,
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: "CodeBuddy is disabled in N1 Code settings.",
        },
      });
    }

    return buildServerProvider({
      driver: CODEBUDDY_DRIVER_KIND,
      presentation: CODEBUDDY_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      slashCommands: [COMPACT_SLASH_COMMAND],
      probe: {
        installed: true,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Checking CodeBuddy / WorkBuddy CLI availability...",
      },
    });
  },
);

export const checkCodebuddyProviderStatus = Effect.fn("CodebuddyProviderStatus.check")(function* (
  settings: CodebuddySettings,
  environment: NodeJS.ProcessEnv = process.env,
  cwd?: string,
  compatibility: ProviderCompatibilityLookup = noCompatibilityPolicy,
  onAccessToken?: (token: string | undefined) => Effect.Effect<void>,
  options?: {
    readonly mode?: "auto" | "lightweight" | "deep";
    readonly instanceId?: ProviderInstanceId;
  },
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | SecureRandom.SecureRandom
  | HttpClient.HttpClient
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const nowMs = yield* Clock.currentTimeMillis;
  const fallbackModels = codebuddyModelsFromSettings(settings.customModels);

  if (!settings.enabled) {
    return buildServerProvider({
      driver: CODEBUDDY_DRIVER_KIND,
      presentation: CODEBUDDY_PRESENTATION,
      enabled: false,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "CodeBuddy is disabled in N1 Code settings.",
      },
    });
  }

  const probeEnv = providerProbeEnvironment(environment);
  const homeDirectory =
    environment.HOME?.trim() ||
    environment.USERPROFILE?.trim() ||
    (yield* HostProcess.HomeDirectory);
  const pathService = yield* Path.Path;
  const target = yield* resolveCodebuddyLaunchTarget(settings, probeEnv, homeDirectory);

  const versionResult = yield* runCodebuddyCli(target, ["--version"], probeEnv, cwd).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("codebuddy", VERSION_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const error = versionResult.failure;
    yield* Effect.logWarning("CodeBuddy CLI health check failed.", { errorTag: error._tag });
    const missing = isCommandMissingCause(error);
    return buildServerProvider({
      driver: CODEBUDDY_DRIVER_KIND,
      presentation: CODEBUDDY_PRESENTATION,
      enabled: true,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: !missing,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: missing
          ? `CodeBuddy CLI (\`${CODEBUDDY_DEFAULT_BINARY}\`) is not installed. Install \`npm i -g ${CODEBUDDY_NPM_PACKAGE_NAME}\` or install WorkBuddy Desktop.`
          : "Failed to execute CodeBuddy CLI health check.",
      },
    });
  }

  if (Option.isNone(versionResult.success)) {
    return buildServerProvider({
      driver: CODEBUDDY_DRIVER_KIND,
      presentation: CODEBUDDY_PRESENTATION,
      enabled: true,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: `CodeBuddy CLI is installed but timed out while running \`${CODEBUDDY_DEFAULT_BINARY} --version\`.`,
      },
    });
  }

  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return buildServerProvider({
      driver: CODEBUDDY_DRIVER_KIND,
      presentation: CODEBUDDY_PRESENTATION,
      enabled: true,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: "CodeBuddy CLI is installed but failed to run.",
      },
    });
  }

  if (version !== null) {
    const broken = brokenVersionDetail({
      name: "CodeBuddy",
      version,
      advisory: yield* compatibility(CODEBUDDY_DRIVER_KIND, version),
    });
    if (broken !== undefined) {
      return buildServerProvider({
        driver: CODEBUDDY_DRIVER_KIND,
        presentation: CODEBUDDY_PRESENTATION,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: true,
          version,
          status: "error",
          auth: { status: "unknown" },
          message: broken,
        },
      });
    }
  }

  const resolvedLaunchArgs = resolveCodebuddyLaunchArgs(settings.launchArgs);
  if (!resolvedLaunchArgs.ok) {
    return buildServerProvider({
      driver: CODEBUDDY_DRIVER_KIND,
      presentation: CODEBUDDY_PRESENTATION,
      enabled: true,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: resolvedLaunchArgs.message,
      },
    });
  }

  const effectiveCwd = cwd ?? (yield* HostProcess.WorkingDirectory);
  const configDir =
    resolveCodebuddyConfigDir(probeEnv) ??
    pathService.join(homeDirectory, target.isWorkbuddyLiteBundle ? ".workbuddy" : ".codebuddy");
  const credentialDigest = hashCodebuddyDiscoveryCredentials(probeEnv);
  const cacheKey = `${options?.instanceId ?? ""}\0${target.binaryPath}\0${version ?? ""}\0${configDir}\0${effectiveCwd}\0${settings.launchArgs}\0${credentialDigest}`;

  const deepProbe = yield* shouldRunCodebuddyDeepProbe(options?.mode ?? "auto");
  const cachedDiscovery = readCachedCodebuddyAcpDiscovery(cacheKey, nowMs);

  if (!deepProbe) {
    const envUsageLimits = yield* probeCodebuddyUsageLimits(probeEnv, {
      isWorkbuddyLiteBundle: target.isWorkbuddyLiteBundle,
    });
    const models = codebuddyModelsFromSettings(
      settings.customModels,
      cachedDiscovery?.models ?? [],
    );
    const auth = resolveCodebuddyAuth(
      probeEnv,
      cachedDiscovery?.models.length ?? 0,
      cachedDiscovery?.userInfo,
    );
    return buildServerProvider({
      driver: CODEBUDDY_DRIVER_KIND,
      presentation: CODEBUDDY_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      slashCommands: cachedDiscovery?.slashCommands ?? [COMPACT_SLASH_COMMAND],
      ...(cachedDiscovery?.skills && cachedDiscovery.skills.length > 0
        ? { skills: cachedDiscovery.skills }
        : {}),
      probe: {
        installed: true,
        version: version ?? cachedDiscovery?.version ?? null,
        status: "ready",
        auth,
        ...(envUsageLimits !== undefined ? { usageLimits: envUsageLimits } : {}),
      },
    });
  }

  const discoveryTimeoutMs = resolveProviderProbeTimeoutMs(
    "codebuddy",
    ACP_DISCOVERY_TIMEOUT_MS,
    environment,
  );

  const [discoveryExit, envUsageLimits] = yield* Effect.all(
    [
      probeCodebuddyViaAcp({
        settings,
        environment: probeEnv,
        cwd: effectiveCwd,
        homeDirectory,
      }).pipe(Effect.timeoutOption(discoveryTimeoutMs), Effect.exit),
      probeCodebuddyUsageLimits(probeEnv, {
        isWorkbuddyLiteBundle: target.isWorkbuddyLiteBundle,
      }),
    ],
    { concurrency: 2 },
  );

  if (Exit.isSuccess(discoveryExit) && Option.isSome(discoveryExit.value)) {
    const discovery = discoveryExit.value.value;
    const acpAccessToken = discovery.userInfo?.accessToken;
    if (onAccessToken !== undefined) {
      yield* onAccessToken(acpAccessToken);
    }
    const safeUserInfo =
      discovery.userInfo === undefined
        ? undefined
        : {
            ...(discovery.userInfo.userId !== undefined
              ? { userId: discovery.userInfo.userId }
              : {}),
            ...(discovery.userInfo.label !== undefined ? { label: discovery.userInfo.label } : {}),
            ...(discovery.userInfo.authType !== undefined
              ? { authType: discovery.userInfo.authType }
              : {}),
          };
    writeCachedCodebuddyAcpDiscovery(cacheKey, {
      models: discovery.models,
      slashCommands: discovery.slashCommands,
      skills: discovery.skills,
      version: discovery.version,
      ...(safeUserInfo !== undefined ? { userInfo: safeUserInfo } : {}),
      cachedAtMs: nowMs,
    });
    const usageLimits =
      envUsageLimits ??
      (acpAccessToken !== undefined
        ? yield* probeCodebuddyUsageLimits(probeEnv, {
            accessToken: acpAccessToken,
            isWorkbuddyLiteBundle: target.isWorkbuddyLiteBundle,
          })
        : undefined);
    const models = codebuddyModelsFromSettings(settings.customModels, discovery.models);
    const auth = resolveCodebuddyAuth(probeEnv, discovery.models.length, discovery.userInfo);

    return buildServerProvider({
      driver: CODEBUDDY_DRIVER_KIND,
      presentation: CODEBUDDY_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      slashCommands: discovery.slashCommands,
      skills: discovery.skills,
      probe: {
        installed: true,
        version: version ?? discovery.version,
        status: "ready",
        auth,
        ...(usageLimits !== undefined ? { usageLimits } : {}),
      },
    });
  }

  const authRequiredFailure =
    Exit.isFailure(discoveryExit) && isCodebuddyAuthRequiredCause(discoveryExit.cause);
  if (authRequiredFailure) {
    codebuddyAcpDiscoveryCache.delete(cacheKey);
  }
  if (onAccessToken !== undefined && authRequiredFailure) {
    yield* onAccessToken(undefined);
  }
  if (Exit.isFailure(discoveryExit)) {
    yield* Effect.logWarning("CodeBuddy ACP discovery probe failed.", {
      errorTag: causeErrorTag(discoveryExit.cause),
      authRequired: authRequiredFailure,
    });
  }

  const baseFallbackAuth = resolveCodebuddyAuth(probeEnv, 0);
  const fallbackAuth: ServerProviderAuth =
    baseFallbackAuth.status === "authenticated"
      ? baseFallbackAuth
      : authRequiredFailure
        ? { status: "unauthenticated", type: "oauth" }
        : baseFallbackAuth;
  return buildServerProvider({
    driver: CODEBUDDY_DRIVER_KIND,
    presentation: CODEBUDDY_PRESENTATION,
    enabled: true,
    checkedAt,
    models: authRequiredFailure
      ? fallbackModels
      : codebuddyModelsFromSettings(settings.customModels, cachedDiscovery?.models ?? []),
    slashCommands: authRequiredFailure
      ? [COMPACT_SLASH_COMMAND]
      : (cachedDiscovery?.slashCommands ?? [COMPACT_SLASH_COMMAND]),
    ...(!authRequiredFailure && cachedDiscovery?.skills && cachedDiscovery.skills.length > 0
      ? { skills: cachedDiscovery.skills }
      : {}),
    probe: {
      installed: true,
      version,
      status: fallbackAuth.status === "authenticated" ? "ready" : "warning",
      auth: fallbackAuth,
      message:
        fallbackAuth.status === "authenticated"
          ? "CodeBuddy is available, but N1 Code could not refresh its live model catalog. The live session will retry startup."
          : authRequiredFailure
            ? `CodeBuddy is not signed in. Sign in from N1 Code settings or configure \`${CODEBUDDY_API_KEY_ENV_VAR}\`.`
            : `CodeBuddy CLI was found, but could not verify active credentials. Sign in from N1 Code settings or configure \`${CODEBUDDY_API_KEY_ENV_VAR}\`.`,
      ...(envUsageLimits !== undefined ? { usageLimits: envUsageLimits } : {}),
    },
  });
});

export const enrichCodebuddySnapshot = (input: {
  readonly snapshot: ServerProvider;
  readonly maintenanceCapabilities: ProviderMaintenanceCapabilities;
  readonly enableProviderUpdateChecks?: boolean;
  readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
}): Effect.Effect<
  void,
  never,
  HttpClient.HttpClient | ProviderLatestVersions.ProviderLatestVersions
> => {
  const { snapshot, publishSnapshot } = input;
  return enrichProviderSnapshotWithVersionAdvisory(snapshot, input.maintenanceCapabilities, {
    enableProviderUpdateChecks: input.enableProviderUpdateChecks,
  }).pipe(
    Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
    Effect.catchCause((cause) =>
      Effect.logWarning("CodeBuddy version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.asVoid,
  );
};
