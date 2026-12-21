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
  type ServerProviderUsageLimits,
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
  AUTH_PROBE_TIMEOUT_MS,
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
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  MINIMAX_API_KEY_ENV_VAR,
  MINIMAX_DEFAULT_BINARY,
  MINIMAX_DEFAULT_MODEL,
  MINIMAX_NPM_PACKAGE_NAME,
  resolveMinimaxDataDir,
  resolveMinimaxLaunchArgs,
  type MinimaxSettings,
} from "../settings.ts";
import {
  MINIMAX_EFFORT_CONFIG_ID,
  MINIMAX_MODEL_CONFIG_ID,
  MINIMAX_SUPPORTED_RUNTIME_MODES,
  makeMinimaxAcpRuntime,
  resolveMinimaxBinaryPath,
} from "./acpSupport.ts";
import { probeMinimaxUsageLimits, readMinimaxStoredOAuthCredential } from "./usageLimits.ts";

const MINIMAX_DRIVER_KIND = ProviderDriverKind.make("minimax");
const VERSION_PROBE_TIMEOUT_MS = 10_000;
const ACP_DISCOVERY_TIMEOUT_MS = 15_000;
const COMMANDS_SETTLE_DELAY_MS = 200;
const MAX_CACHED_ACP_DISCOVERIES = 32;
const ACP_DISCOVERY_CACHE_TTL_MS = 30 * 60 * 1_000;

const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });

export const MINIMAX_PRESENTATION: ServerProviderPresentation = {
  displayName: "MiniMax Code",
  showInteractionModeToggle: true,
  reportsContextWindow: true,
  supportsConversationRollback: true,
  supportedRuntimeModes: MINIMAX_SUPPORTED_RUNTIME_MODES,
};

const MINIMAX_EFFORT_LABELS: Readonly<Record<string, string>> = {
  default: "Default",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

const FALLBACK_MINIMAX_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: MINIMAX_DEFAULT_MODEL,
    name: "MiniMax default",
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
  const modelMeta = asRecord(root?.["minimax-code/model"]);
  const thinking = asRecord(modelMeta?.["thinking"]);
  const rawOptions = thinking?.["effortOptions"];
  if (!Array.isArray(rawOptions) || rawOptions.length === 0) {
    return EMPTY_CAPABILITIES;
  }
  const levels = rawOptions
    .filter((entry): entry is string => Predicate.isString(entry) && entry.trim().length > 0)
    .map((entry) => entry.trim());
  if (levels.length === 0) return EMPTY_CAPABILITIES;
  const defaultEffort = Predicate.isString(thinking?.["defaultEffort"])
    ? thinking["defaultEffort"].trim()
    : undefined;
  return createModelCapabilities({
    optionDescriptors: [
      buildSelectOptionDescriptor({
        id: "reasoningEffort",
        label: "Reasoning",
        options: levels.map((level) => ({
          value: level,
          label: MINIMAX_EFFORT_LABELS[level] ?? level,
          isDefault: level === defaultEffort,
        })),
      }),
    ],
  });
}

function fallbackEffortCapabilities(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | undefined,
): ModelCapabilities {
  const effortOption = configOptions?.find(
    (option) =>
      option.type === "select" &&
      (option.id === MINIMAX_EFFORT_CONFIG_ID || option.category === "thought_level"),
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
        label: "Reasoning",
        options: choices.map((choice) => ({
          value: choice.value,
          label: choice.name.trim() || (MINIMAX_EFFORT_LABELS[choice.value] ?? choice.value),
          isDefault: choice.value === effortOption.currentValue,
        })),
      }),
    ],
  });
}

export function parseMinimaxAcpModels(sessionSetup: {
  readonly configOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined;
  readonly models?: EffectAcpSchema.SessionModelState | null | undefined;
}): ReadonlyArray<ServerProviderModel> {
  const configOptions = sessionSetup.configOptions ?? undefined;
  const modelOption = configOptions?.find(
    (option) =>
      option.type === "select" &&
      (option.id === MINIMAX_MODEL_CONFIG_ID || option.category === "model"),
  );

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
          meta: (entry as { readonly _meta?: unknown })._meta,
        });
      } else {
        for (const choice of entry.options) {
          rawEntries.push({
            value: choice.value,
            name: choice.name,
            meta: (choice as { readonly _meta?: unknown })._meta,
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
  const fallbackCaps = fallbackEffortCapabilities(configOptions);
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
      capabilities: hasMetaOptions
        ? metaCaps
        : entry.meta === undefined
          ? fallbackCaps
          : EMPTY_CAPABILITIES,
    });
  }

  if (parsed.length > 0 && !parsed.some((model) => model.isDefault === true)) {
    const first = parsed[0]!;
    parsed[0] = { ...first, isDefault: true };
  }

  return parsed;
}

export function parseMinimaxAcpCommandsAndSkills(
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
    if (name.length === 0) continue;
    const description = command.description?.trim() ?? "";
    const skillMatch = /^\[Skill\]\s*(.*)$/i.exec(description);
    if (skillMatch !== null) {
      if (seenSkills.has(name)) continue;
      seenSkills.add(name);
      const skillDescription = skillMatch[1]?.trim();
      skills.push({
        name,
        path: `minimax:skill:builtin:${name}`,
        enabled: true,
        scope: "builtin",
        ...(skillDescription ? { description: skillDescription } : {}),
      });
      continue;
    }
    if (seenCommands.has(name)) continue;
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

export interface MinimaxProviderListEntry {
  readonly id: string;
  readonly active: boolean;
  readonly state: string;
  readonly detail: string;
}

function hashMinimaxDiscoveryCredentials(
  environment: NodeJS.ProcessEnv,
  storedCredential: { readonly region: string; readonly accessToken: string } | undefined,
): string {
  const apiKey = environment[MINIMAX_API_KEY_ENV_VAR]?.trim() ?? "";
  const region = storedCredential?.region ?? "";
  const accessToken = storedCredential?.accessToken ?? "";
  return NodeCrypto.createHash("sha256")
    .update(
      `${apiKey.length}:${apiKey}\0${region.length}:${region}\0${accessToken.length}:${accessToken}`,
    )
    .digest("hex");
}

/** Parses `mcode provider list` output (`* minimax_oauth  active  managed login`). */
export function parseMinimaxProviderList(
  stdout: string,
  environment: NodeJS.ProcessEnv = {},
): ServerProviderAuth {
  const apiKey = environment[MINIMAX_API_KEY_ENV_VAR]?.trim();
  const entries: MinimaxProviderListEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    const active = trimmed.startsWith("*");
    const body = active ? trimmed.slice(1).trim() : trimmed;
    const columns = body.split(/\t+|\s{2,}/).map((col) => col.trim());
    const id = columns[0];
    if (!id) continue;
    entries.push({
      id,
      active,
      state: (columns[1] ?? "").toLowerCase(),
      detail: (columns[2] ?? "").toLowerCase(),
    });
  }

  const activeEntry = entries.find((entry) => entry.active || entry.state === "active");
  if (activeEntry !== undefined) {
    if (activeEntry.id === "minimax_oauth") {
      return {
        status: "authenticated",
        type: "oauth",
        label: "MiniMax account",
      };
    }
    if (activeEntry.id === "minimax_api") {
      return activeEntry.detail.includes("no key") && !apiKey
        ? { status: "unauthenticated", type: "apiKey" }
        : { status: "authenticated", type: "apiKey", label: "MiniMax API key" };
    }
    return {
      status: "authenticated",
      type: activeEntry.id,
      label: activeEntry.id,
    };
  }

  if (apiKey && apiKey.length > 0) {
    return { status: "authenticated", type: "apiKey", label: "MiniMax API key" };
  }

  if (entries.length > 0) {
    return { status: "unauthenticated", type: "oauth" };
  }

  return { status: "unknown" };
}

function minimaxModelsFromSettings(
  customModels: MinimaxSettings["customModels"],
  discovered: ReadonlyArray<ServerProviderModel> = [],
): ReadonlyArray<ServerProviderModel> {
  const base = discovered.length > 0 ? discovered : FALLBACK_MINIMAX_MODELS;
  return providerModelsFromSettings(base, customModels, EMPTY_CAPABILITIES);
}

const runMinimaxCli = Effect.fn("MinimaxProviderStatus.runCli")(function* (
  binaryPath: string,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const spawnCommand = yield* resolveSpawnCommand(binaryPath, args, { env: environment });
  return yield* spawnAndCollect(
    binaryPath,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
      ...(cwd === undefined ? {} : { cwd }),
    }),
  );
});

interface CachedMinimaxAcpDiscovery {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
  readonly version: string | null;
  readonly cachedAtMs: number;
}

const minimaxAcpDiscoveryCache = new Map<string, CachedMinimaxAcpDiscovery>();

function readCachedMinimaxAcpDiscovery(
  key: string,
  nowMs: number,
): CachedMinimaxAcpDiscovery | undefined {
  const entry = minimaxAcpDiscoveryCache.get(key);
  if (entry === undefined) return undefined;
  if (nowMs - entry.cachedAtMs > ACP_DISCOVERY_CACHE_TTL_MS) {
    minimaxAcpDiscoveryCache.delete(key);
    return undefined;
  }
  return entry;
}

function writeCachedMinimaxAcpDiscovery(key: string, entry: CachedMinimaxAcpDiscovery): void {
  if (minimaxAcpDiscoveryCache.has(key)) {
    minimaxAcpDiscoveryCache.delete(key);
  } else if (minimaxAcpDiscoveryCache.size >= MAX_CACHED_ACP_DISCOVERIES) {
    const oldestKey = minimaxAcpDiscoveryCache.keys().next().value;
    if (oldestKey !== undefined) {
      minimaxAcpDiscoveryCache.delete(oldestKey);
    }
  }
  minimaxAcpDiscoveryCache.set(key, entry);
}

const shouldRunMinimaxDeepProbe = Effect.fnUntraced(function* (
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

const probeMinimaxViaAcp = Effect.fn("MinimaxProviderStatus.probeViaAcp")(function* (input: {
  readonly settings: MinimaxSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly homeDirectory: string;
}) {
  let latestCommands: ReadonlyArray<EffectAcpSchema.AvailableCommand> = [];
  const commandsReady = yield* Deferred.make<void>();
  const runtime = yield* makeMinimaxAcpRuntime({
    settings: input.settings,
    environment: input.environment,
    homeDirectory: input.homeDirectory,
    cwd: input.cwd,
    clientInfo: { name: "n1-code-provider-probe", version: "0.0.0" },
  });
  yield* runtime.handleSessionUpdate((notification) => {
    if (notification.update.sessionUpdate === "available_commands_update") {
      latestCommands = notification.update.availableCommands;
      if (latestCommands.some((command) => /^\[Skill\]/i.test(command.description?.trim() ?? ""))) {
        return Deferred.succeed(commandsReady, undefined).pipe(Effect.asVoid);
      }
    }
    return Effect.void;
  });
  const started = yield* runtime.start();
  // `mcode acp` emits built-in commands then a full commands + `[Skill]` update right after `session/new`.
  yield* Deferred.await(commandsReady).pipe(
    Effect.timeoutOption(Duration.millis(COMMANDS_SETTLE_DELAY_MS)),
  );
  const models = parseMinimaxAcpModels(started.sessionSetupResult);
  const { slashCommands, skills } = parseMinimaxAcpCommandsAndSkills(latestCommands);
  return {
    models,
    slashCommands,
    skills,
    version: started.initializeResult.agentInfo?.version ?? null,
  };
}, Effect.scoped);

export const makePendingMinimaxProvider = Effect.fn("MinimaxProviderStatus.makePending")(function* (
  settings: MinimaxSettings,
): Effect.fn.Return<ServerProviderDraft> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const models = minimaxModelsFromSettings(settings.customModels);

  if (!settings.enabled) {
    return buildServerProvider({
      driver: MINIMAX_DRIVER_KIND,
      presentation: MINIMAX_PRESENTATION,
      enabled: false,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "MiniMax Code is disabled in N1 Code settings.",
      },
    });
  }

  return buildServerProvider({
    driver: MINIMAX_DRIVER_KIND,
    presentation: MINIMAX_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    slashCommands: [COMPACT_SLASH_COMMAND],
    probe: {
      installed: true,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Checking MiniMax Code CLI availability...",
    },
  });
});

export const checkMinimaxProviderStatus = Effect.fn("MinimaxProviderStatus.check")(function* (
  settings: MinimaxSettings,
  environment: NodeJS.ProcessEnv = process.env,
  cwd?: string,
  compatibility: ProviderCompatibilityLookup = noCompatibilityPolicy,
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
  const fallbackModels = minimaxModelsFromSettings(settings.customModels);

  if (!settings.enabled) {
    return buildServerProvider({
      driver: MINIMAX_DRIVER_KIND,
      presentation: MINIMAX_PRESENTATION,
      enabled: false,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "MiniMax Code is disabled in N1 Code settings.",
      },
    });
  }

  const probeEnv = providerProbeEnvironment(environment);
  const homeDirectory =
    environment.HOME?.trim() ||
    environment.USERPROFILE?.trim() ||
    (yield* HostProcess.HomeDirectory);
  const pathService = yield* Path.Path;
  const binaryPath = yield* resolveMinimaxBinaryPath(settings, probeEnv, homeDirectory);

  const versionResult = yield* runMinimaxCli(binaryPath, ["--version"], probeEnv, cwd).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("minimax", VERSION_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const error = versionResult.failure;
    yield* Effect.logWarning("MiniMax Code CLI health check failed.", { errorTag: error._tag });
    const missing = isCommandMissingCause(error);
    return buildServerProvider({
      driver: MINIMAX_DRIVER_KIND,
      presentation: MINIMAX_PRESENTATION,
      enabled: true,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: !missing,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: missing
          ? `MiniMax Code CLI (\`${MINIMAX_DEFAULT_BINARY}\`) is not installed or not on PATH. Install with \`npm install -g ${MINIMAX_NPM_PACKAGE_NAME}\` or the official installer.`
          : "Failed to execute MiniMax Code CLI health check.",
      },
    });
  }

  if (Option.isNone(versionResult.success)) {
    return buildServerProvider({
      driver: MINIMAX_DRIVER_KIND,
      presentation: MINIMAX_PRESENTATION,
      enabled: true,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "MiniMax Code CLI is installed but timed out while running `mcode --version`.",
      },
    });
  }

  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return buildServerProvider({
      driver: MINIMAX_DRIVER_KIND,
      presentation: MINIMAX_PRESENTATION,
      enabled: true,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: "MiniMax Code CLI is installed but failed to run.",
      },
    });
  }

  if (version !== null) {
    const broken = brokenVersionDetail({
      name: "MiniMax Code",
      version,
      advisory: yield* compatibility(MINIMAX_DRIVER_KIND, version),
    });
    if (broken !== undefined) {
      return buildServerProvider({
        driver: MINIMAX_DRIVER_KIND,
        presentation: MINIMAX_PRESENTATION,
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

  const resolvedLaunchArgs = resolveMinimaxLaunchArgs(settings.launchArgs);
  if (!resolvedLaunchArgs.ok) {
    return buildServerProvider({
      driver: MINIMAX_DRIVER_KIND,
      presentation: MINIMAX_PRESENTATION,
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

  const dataDir = resolveMinimaxDataDir(probeEnv) ?? pathService.join(homeDirectory, ".minimax");

  // Probe auth (`mcode provider list`) and Token Plan quota in parallel.
  const [providerListResult, usageLimits] = yield* Effect.all(
    [
      runMinimaxCli(binaryPath, ["provider", "list"], probeEnv, cwd).pipe(
        Effect.timeoutOption(
          resolveProviderProbeTimeoutMs("minimax", AUTH_PROBE_TIMEOUT_MS, environment),
        ),
        Effect.result,
      ),
      probeMinimaxUsageLimits({ environment: probeEnv, homeDirectory }),
    ],
    { concurrency: "unbounded" },
  );

  let auth: ServerProviderAuth =
    Result.isSuccess(providerListResult) &&
    Option.isSome(providerListResult.success) &&
    providerListResult.success.value.code === 0
      ? parseMinimaxProviderList(providerListResult.success.value.stdout, probeEnv)
      : probeEnv[MINIMAX_API_KEY_ENV_VAR]?.trim()
        ? { status: "authenticated", type: "apiKey", label: "MiniMax API key" }
        : { status: "unknown" };

  const storedCredential = yield* readMinimaxStoredOAuthCredential(dataDir);
  if (auth.status === "unknown" && storedCredential !== undefined) {
    auth = { status: "authenticated", type: "oauth", label: "MiniMax account" };
  }

  const effectiveCwd = cwd ?? (yield* HostProcess.WorkingDirectory);
  const credentialDigest = hashMinimaxDiscoveryCredentials(probeEnv, storedCredential);
  const cacheKey = `${options?.instanceId ?? ""}\0${binaryPath}\0${version ?? ""}\0${dataDir}\0${effectiveCwd}\0${settings.launchArgs}\0${credentialDigest}`;

  if (auth.status === "unauthenticated") {
    minimaxAcpDiscoveryCache.delete(cacheKey);
    return buildServerProvider({
      driver: MINIMAX_DRIVER_KIND,
      presentation: MINIMAX_PRESENTATION,
      enabled: true,
      checkedAt,
      models: fallbackModels,
      slashCommands: [COMPACT_SLASH_COMMAND],
      probe: {
        installed: true,
        version,
        status: "warning",
        auth,
        message: `MiniMax Code CLI is not signed in. Run \`${MINIMAX_DEFAULT_BINARY} login\` or configure ${MINIMAX_API_KEY_ENV_VAR} in N1 Code settings.`,
        ...(usageLimits !== undefined ? { usageLimits } : {}),
      },
    });
  }

  const deepProbe = yield* shouldRunMinimaxDeepProbe(options?.mode ?? "auto");
  const cachedDiscovery = readCachedMinimaxAcpDiscovery(cacheKey, nowMs);

  if (!deepProbe) {
    const models = minimaxModelsFromSettings(settings.customModels, cachedDiscovery?.models ?? []);
    const slashCommands = cachedDiscovery?.slashCommands ?? [COMPACT_SLASH_COMMAND];
    const skills = cachedDiscovery?.skills;
    if (auth.status === "authenticated") {
      return buildServerProvider({
        driver: MINIMAX_DRIVER_KIND,
        presentation: MINIMAX_PRESENTATION,
        enabled: true,
        checkedAt,
        models,
        slashCommands,
        ...(skills && skills.length > 0 ? { skills } : {}),
        probe: {
          installed: true,
          version: version ?? cachedDiscovery?.version ?? null,
          status: "ready",
          auth,
          ...(usageLimits !== undefined ? { usageLimits } : {}),
        },
      });
    }
    return buildServerProvider({
      driver: MINIMAX_DRIVER_KIND,
      presentation: MINIMAX_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      slashCommands,
      ...(skills && skills.length > 0 ? { skills } : {}),
      probe: {
        installed: true,
        version: version ?? cachedDiscovery?.version ?? null,
        status: "warning",
        auth,
        message: `N1 Code could not verify MiniMax Code sign-in. Run \`${MINIMAX_DEFAULT_BINARY} login\` and refresh status.`,
        ...(usageLimits !== undefined ? { usageLimits } : {}),
      },
    });
  }

  const acpTimeoutMs = resolveProviderProbeTimeoutMs(
    "minimax",
    ACP_DISCOVERY_TIMEOUT_MS,
    environment,
  );
  const acpExit = yield* probeMinimaxViaAcp({
    settings,
    environment: probeEnv,
    cwd: effectiveCwd,
    homeDirectory,
  }).pipe(Effect.timeoutOption(acpTimeoutMs), Effect.exit);

  if (Exit.isSuccess(acpExit) && Option.isSome(acpExit.value)) {
    const discovered = acpExit.value.value;
    writeCachedMinimaxAcpDiscovery(cacheKey, { ...discovered, cachedAtMs: nowMs });
    const models = minimaxModelsFromSettings(settings.customModels, discovered.models);
    const resolvedAuth: ServerProviderAuth =
      auth.status === "unknown" && discovered.models.length > 0
        ? { status: "authenticated", type: "oauth", label: "MiniMax account" }
        : auth;
    return buildServerProvider({
      driver: MINIMAX_DRIVER_KIND,
      presentation: MINIMAX_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      slashCommands: discovered.slashCommands,
      skills: discovered.skills,
      probe: {
        installed: true,
        version: version ?? discovered.version,
        status: "ready",
        auth: resolvedAuth,
        ...(usageLimits !== undefined ? { usageLimits } : {}),
      },
    });
  }

  if (Exit.isFailure(acpExit)) {
    yield* Effect.logWarning("MiniMax Code ACP discovery probe failed.", {
      errorTag: causeErrorTag(acpExit.cause),
    });
  }

  const effectiveUsageLimits: ServerProviderUsageLimits | undefined = usageLimits;
  if (auth.status === "authenticated") {
    return buildServerProvider({
      driver: MINIMAX_DRIVER_KIND,
      presentation: MINIMAX_PRESENTATION,
      enabled: true,
      checkedAt,
      models: minimaxModelsFromSettings(settings.customModels, cachedDiscovery?.models ?? []),
      slashCommands: cachedDiscovery?.slashCommands ?? [COMPACT_SLASH_COMMAND],
      ...(cachedDiscovery?.skills && cachedDiscovery.skills.length > 0
        ? { skills: cachedDiscovery.skills }
        : {}),
      probe: {
        installed: true,
        version,
        status: "ready",
        auth,
        message:
          "MiniMax Code is available, but N1 Code could not refresh its model catalog. The live session will retry startup.",
        ...(effectiveUsageLimits !== undefined ? { usageLimits: effectiveUsageLimits } : {}),
      },
    });
  }

  return buildServerProvider({
    driver: MINIMAX_DRIVER_KIND,
    presentation: MINIMAX_PRESENTATION,
    enabled: true,
    checkedAt,
    models: fallbackModels,
    slashCommands: [COMPACT_SLASH_COMMAND],
    probe: {
      installed: true,
      version,
      status: "warning",
      auth,
      message: `N1 Code could not verify MiniMax Code sign-in. Run \`${MINIMAX_DEFAULT_BINARY} login\` and refresh status.`,
      ...(effectiveUsageLimits !== undefined ? { usageLimits: effectiveUsageLimits } : {}),
    },
  });
});

export const enrichMinimaxSnapshot = (input: {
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
      Effect.logWarning("MiniMax Code version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.asVoid,
  );
};
