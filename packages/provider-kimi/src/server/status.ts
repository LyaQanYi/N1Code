import {
  ProviderDriverKind,
  type ServerProvider,
  type ServerProviderAuth,
  type ServerProviderModel,
  type ServerProviderSkill,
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
import * as ProviderLatestVersions from "@n1code/provider-core/server/ProviderLatestVersions";
import {
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  parseCliVersionResult,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
  type ServerProviderDraft,
  type ServerProviderPresentation,
} from "@n1code/provider-core/server/snapshotProbe";
import * as HostProcess from "@n1code/shared/HostProcess";
import { causeErrorTag } from "@n1code/shared/observability";
import { resolveSpawnCommand } from "@n1code/shared/shell";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  KIMI_API_KEY_ENV_VAR,
  buildKimiEnvironment,
  resolveKimiBinaryPath,
  resolveKimiServerToken,
  resolveKimiServerUrl,
  type KimiApiKeySource,
  type KimiSettings,
} from "../settings.ts";
import { resolveKimiEffectiveHomeDir } from "./auth.ts";
import {
  kimiModelsFromSettings,
  parseKimiApiModels,
  parseKimiProviderListJson,
} from "./modelCatalog.ts";
import {
  KIMI_SUPPORTED_RUNTIME_MODES,
  findMatchingKimiWorkspace,
  kimiSkillsToServerProviderSkills,
  kimiUsageToUsageLimits,
  resolveKimiLaunchArgs,
  type KimiAuthInfo,
  type KimiConfig,
  type KimiMeta,
  type KimiModelItem,
  type KimiOauthUsage,
  type KimiOauthUserInfo,
} from "./protocol.ts";
import { KimiServerError, KimiServerTimeoutError, makeKimiServerClient } from "./serverClient.ts";

const VERSION_PROBE_TIMEOUT_MS = 10_000;
const KIMI_SERVER_DISCOVERY_TIMEOUT_MS = 15_000;
const PROVIDER_LIST_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;

const isKimiServerError = Schema.is(KimiServerError);

export const KIMI_PRESENTATION: ServerProviderPresentation = {
  displayName: "Kimi Code",
  showInteractionModeToggle: true,
  reportsContextWindow: true,
  supportsConversationRollback: true,
  supportedRuntimeModes: KIMI_SUPPORTED_RUNTIME_MODES,
};

export const runKimiVersionCommand = Effect.fn("KimiProviderStatus.runVersionCommand")(function* (
  settings: KimiSettings,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const binaryPath = resolveKimiBinaryPath(settings);
  const spawnCommand = yield* resolveSpawnCommand(binaryPath, ["--version"], {
    env: environment,
  });
  return yield* spawnAndCollect(
    binaryPath,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
      ...(cwd === undefined ? {} : { cwd }),
    }),
  );
});

export const runKimiProviderListCommand = Effect.fn("KimiProviderStatus.runProviderListCommand")(
  function* (settings: KimiSettings, environment: NodeJS.ProcessEnv, cwd?: string) {
    const binaryPath = resolveKimiBinaryPath(settings);
    const spawnCommand = yield* resolveSpawnCommand(binaryPath, ["provider", "list", "--json"], {
      env: environment,
    });
    return yield* spawnAndCollect(
      binaryPath,
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: environment,
        shell: spawnCommand.shell,
        ...(cwd === undefined ? {} : { cwd }),
      }),
    );
  },
);

export interface KimiServerDiscoveryResult {
  readonly meta?: KimiMeta;
  readonly auth: KimiAuthInfo;
  readonly config?: KimiConfig;
  readonly apiModels: ReadonlyArray<KimiModelItem>;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly userInfo?: KimiOauthUserInfo;
  readonly usage?: KimiOauthUsage;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
}

export const discoverKimiViaServer = Effect.fn("KimiProviderStatus.discoverViaServer")(function* (
  settings: KimiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  cwd?: string,
): Effect.fn.Return<
  KimiServerDiscoveryResult,
  KimiServerError | KimiServerTimeoutError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  const platform = yield* HostProcess.Platform;
  const serverUrl = resolveKimiServerUrl(settings);
  const serverToken = resolveKimiServerToken(settings);
  const timeoutMs = resolveProviderProbeTimeoutMs(
    "kimi",
    KIMI_SERVER_DISCOVERY_TIMEOUT_MS,
    environment,
  );

  const client = yield* makeKimiServerClient({
    ...(serverUrl !== undefined ? { serverUrl, serverToken } : {}),
    binaryPath: resolveKimiBinaryPath(settings),
    env: environment,
    cwd,
    launchArgs,
    startupTimeoutMs: timeoutMs,
    requestTimeoutMs: timeoutMs,
  });

  const auth = yield* client.getAuth(timeoutMs);
  const [meta, config, apiModels, userInfo, usage, workspaces] = yield* Effect.all(
    [
      client.getMeta(timeoutMs).pipe(Effect.option),
      client.getConfig(timeoutMs).pipe(Effect.option),
      client
        .listModels(timeoutMs)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<KimiModelItem>)),
      client.getUserInfo(undefined, timeoutMs).pipe(Effect.option),
      client.getUsage(undefined, timeoutMs).pipe(Effect.option),
      cwd !== undefined
        ? client.listWorkspaces(timeoutMs).pipe(Effect.orElseSucceed(() => []))
        : Effect.succeed([]),
    ],
    { concurrency: "unbounded" },
  );

  let skills: ReadonlyArray<ServerProviderSkill> = [];
  if (cwd !== undefined && workspaces.length > 0) {
    const matchedWorkspace = findMatchingKimiWorkspace(workspaces, cwd, platform === "win32");
    if (matchedWorkspace !== undefined) {
      const rawSkills = yield* client
        .listWorkspaceSkills(matchedWorkspace.id, timeoutMs)
        .pipe(Effect.orElseSucceed(() => []));
      skills = kimiSkillsToServerProviderSkills(rawSkills);
    }
  }

  if (client.managed) {
    yield* client.shutdown(1_000);
  }

  const parsedConfig = Option.getOrUndefined(config);
  const models = parseKimiApiModels(apiModels, parsedConfig?.default_model);

  return {
    ...(Option.isSome(meta) ? { meta: meta.value } : {}),
    auth,
    ...(parsedConfig !== undefined ? { config: parsedConfig } : {}),
    apiModels,
    models,
    ...(Option.isSome(userInfo) ? { userInfo: userInfo.value } : {}),
    ...(Option.isSome(usage) ? { usage: usage.value } : {}),
    skills,
  };
}, Effect.scoped);

export const discoverKimiSkillsForCwd = Effect.fn("KimiProviderStatus.discoverSkillsForCwd")(
  function* (
    settings: KimiSettings,
    environment: NodeJS.ProcessEnv,
    cwd: string,
  ): Effect.fn.Return<
    ReadonlyArray<ServerProviderSkill>,
    KimiServerError | KimiServerTimeoutError,
    ChildProcessSpawner.ChildProcessSpawner
  > {
    const resolvedLaunchArgs = resolveKimiLaunchArgs(settings.launchArgs);
    if (!resolvedLaunchArgs.ok) {
      return yield* new KimiServerError({
        operation: "launch",
        detail: resolvedLaunchArgs.message,
      });
    }
    const kimiEnv = buildKimiEnvironment(settings, providerProbeEnvironment(environment));
    const timeoutMs = resolveProviderProbeTimeoutMs(
      "kimi",
      KIMI_SERVER_DISCOVERY_TIMEOUT_MS,
      environment,
    );
    const discovery = yield* discoverKimiViaServer(
      settings,
      kimiEnv,
      resolvedLaunchArgs.args,
      cwd,
    ).pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () =>
          Effect.fail(new KimiServerTimeoutError({ operation: "discovery", timeoutMs })),
      }),
    );
    return discovery.skills;
  },
);

export const makePendingKimiProvider = Effect.fn("KimiProviderStatus.makePending")(function* (
  settings: KimiSettings,
): Effect.fn.Return<ServerProviderDraft> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const models = kimiModelsFromSettings(settings.customModels);
  const externalServerUrl = resolveKimiServerUrl(settings);

  if (!settings.enabled) {
    return buildServerProvider({
      presentation: KIMI_PRESENTATION,
      enabled: false,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Kimi Code is disabled in N1 Code settings.",
      },
    });
  }

  return buildServerProvider({
    presentation: KIMI_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    slashCommands: [COMPACT_SLASH_COMMAND],
    probe: {
      installed: true,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message:
        externalServerUrl !== undefined
          ? "Checking Kimi Code server availability..."
          : "Checking Kimi Code CLI availability...",
    },
  });
});

function hasConfiguredApiKey(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    return Object.entries(environment).some(
      ([key, value]) => key.toUpperCase() === KIMI_API_KEY_ENV_VAR && Boolean(value?.trim()),
    );
  }
  const value = environment[KIMI_API_KEY_ENV_VAR]?.trim();
  return value !== undefined && value.length > 0;
}

function kimiApiKeyLabel(apiKeySource: KimiApiKeySource | undefined): string {
  if (apiKeySource === "host-env") return `Host env (${KIMI_API_KEY_ENV_VAR})`;
  if (apiKeySource === "instance-env") return `Instance env (${KIMI_API_KEY_ENV_VAR})`;
  return "API Key";
}

function buildAuthFromDiscovery(input: {
  readonly auth: KimiAuthInfo;
  readonly userInfo?: KimiOauthUserInfo;
  readonly apiKeyPresent: boolean;
  readonly apiKeySource?: KimiApiKeySource | undefined;
  readonly externalServerUrl?: string;
}): { readonly auth: ServerProviderAuth; readonly unauthenticatedMessage?: string } {
  const { auth, userInfo, apiKeyPresent, apiKeySource, externalServerUrl } = input;
  const endpoint = externalServerUrl;
  const managed = auth.managed_provider;
  const profile = userInfo?.kind === "ok" ? userInfo.userInfo : undefined;
  const apiKeyLabel = kimiApiKeyLabel(apiKeySource);

  if (managed?.status === "authenticated" || auth.models_ready) {
    const label =
      profile?.nickname.trim() ||
      profile?.username?.trim() ||
      profile?.userLevelName.trim() ||
      (managed !== null ? "Kimi OAuth" : apiKeyPresent ? apiKeyLabel : undefined);
    const type =
      profile?.userLevelName.trim() ||
      (managed !== null ? "oauth" : apiKeyPresent ? "apiKey" : "configured");
    const email = profile?.email?.trim();
    return {
      auth: {
        status: "authenticated",
        ...(type ? { type } : {}),
        ...(label ? { label } : {}),
        ...(email ? { email } : {}),
        ...(endpoint !== undefined ? { endpoint } : {}),
      },
    };
  }

  if (managed !== null) {
    const reason =
      managed.status === "expired"
        ? "Kimi Code sign-in has expired."
        : managed.status === "revoked"
          ? "Kimi Code sign-in was revoked."
          : "Kimi Code is not signed in.";
    return {
      auth: {
        status: "unauthenticated",
        type: "oauth",
        ...(endpoint !== undefined ? { endpoint } : {}),
      },
      unauthenticatedMessage: `${reason} Run \`kimi login\` or configure ${KIMI_API_KEY_ENV_VAR} in N1 Code settings.`,
    };
  }

  if (apiKeyPresent) {
    return {
      auth: {
        status: "authenticated",
        type: "apiKey",
        label: apiKeyLabel,
        ...(endpoint !== undefined ? { endpoint } : {}),
      },
    };
  }

  return {
    auth: {
      status: "unauthenticated",
      ...(endpoint !== undefined ? { endpoint } : {}),
    },
    unauthenticatedMessage: `Kimi Code is not signed in. Run \`kimi login\` or configure ${KIMI_API_KEY_ENV_VAR} in N1 Code settings.`,
  };
}

function buildDraftFromDiscovery(input: {
  readonly settings: KimiSettings;
  readonly discovery: KimiServerDiscoveryResult;
  readonly version: string | null;
  readonly checkedAt: string;
  readonly apiKeyPresent: boolean;
  readonly apiKeySource?: KimiApiKeySource | undefined;
  readonly externalServerUrl?: string;
}): ServerProviderDraft {
  const {
    settings,
    discovery,
    version,
    checkedAt,
    apiKeyPresent,
    apiKeySource,
    externalServerUrl,
  } = input;
  const models = kimiModelsFromSettings(settings.customModels, discovery.models);
  const { auth, unauthenticatedMessage } = buildAuthFromDiscovery({
    auth: discovery.auth,
    ...(discovery.userInfo !== undefined ? { userInfo: discovery.userInfo } : {}),
    apiKeyPresent,
    ...(apiKeySource !== undefined ? { apiKeySource } : {}),
    ...(externalServerUrl !== undefined ? { externalServerUrl } : {}),
  });
  const usageLimits: ServerProviderUsageLimits | undefined = kimiUsageToUsageLimits(
    discovery.usage,
    checkedAt,
  );

  if (unauthenticatedMessage !== undefined) {
    return buildServerProvider({
      presentation: KIMI_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      slashCommands: [COMPACT_SLASH_COMMAND],
      skills: discovery.skills,
      probe: {
        installed: true,
        version,
        status: "warning",
        auth,
        message: unauthenticatedMessage,
        ...(usageLimits !== undefined ? { usageLimits } : {}),
      },
    });
  }

  return buildServerProvider({
    presentation: KIMI_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    slashCommands: [COMPACT_SLASH_COMMAND],
    skills: discovery.skills,
    probe: {
      installed: true,
      version,
      status: "ready",
      auth,
      ...(usageLimits !== undefined ? { usageLimits } : {}),
    },
  });
}

function formatExternalServerError(
  serverUrl: string,
  cause: Cause.Cause<KimiServerError | KimiServerTimeoutError>,
): { readonly auth: ServerProviderAuth; readonly message: string } {
  const failure = Cause.findErrorOption(cause);
  if (Option.isSome(failure) && isKimiServerError(failure.value)) {
    const err = failure.value;
    if (err.httpStatus === 401 || err.httpStatus === 403) {
      return {
        auth: { status: "unauthenticated", endpoint: serverUrl },
        message:
          "Kimi Code server rejected authentication. Check the server URL and token in N1 Code settings.",
      };
    }
  }
  return {
    auth: { status: "unknown", endpoint: serverUrl },
    message: `Couldn't reach the configured Kimi Code server at ${serverUrl}. Check that the server is running and the URL is correct.`,
  };
}

export const checkKimiProviderStatus = Effect.fn("KimiProviderStatus.check")(function* (
  settings: KimiSettings,
  environment: NodeJS.ProcessEnv = process.env,
  cwd?: string,
  compatibility: ProviderCompatibilityLookup = noCompatibilityPolicy,
  options?: { readonly apiKeySource?: KimiApiKeySource | undefined },
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const fallbackModels = kimiModelsFromSettings(settings.customModels);
  const probeEnv = buildKimiEnvironment(settings, providerProbeEnvironment(environment));
  const effectiveHomeDir = resolveKimiEffectiveHomeDir({
    settings,
    environment: probeEnv,
    homeDirectory,
  });
  const withRuntimePaths = (draft: ServerProviderDraft): ServerProviderDraft => ({
    ...draft,
    runtimePaths: {
      homePath: effectiveHomeDir,
      shadowHomePath: null,
    },
  });

  if (!settings.enabled) {
    return withRuntimePaths(
      buildServerProvider({
        presentation: KIMI_PRESENTATION,
        enabled: false,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: "Kimi Code is disabled in N1 Code settings.",
        },
      }),
    );
  }

  const apiKeyPresent = hasConfiguredApiKey(probeEnv, platform);
  const externalServerUrl = resolveKimiServerUrl(settings);

  // External `serverUrl` mode connects directly without requiring a local `kimi` binary.
  if (externalServerUrl !== undefined) {
    const discoveryTimeoutMs = resolveProviderProbeTimeoutMs(
      "kimi",
      KIMI_SERVER_DISCOVERY_TIMEOUT_MS,
      environment,
    );
    const discoveryExit = yield* discoverKimiViaServer(settings, probeEnv, [], cwd).pipe(
      Effect.timeoutOption(discoveryTimeoutMs),
      Effect.exit,
    );

    if (Exit.isFailure(discoveryExit)) {
      yield* Effect.logWarning("External Kimi server probe failed.", {
        errorTag: causeErrorTag(discoveryExit.cause),
      });
      const formatted = formatExternalServerError(externalServerUrl, discoveryExit.cause);
      return withRuntimePaths(
        buildServerProvider({
          presentation: KIMI_PRESENTATION,
          enabled: true,
          checkedAt,
          models: fallbackModels,
          slashCommands: [COMPACT_SLASH_COMMAND],
          probe: {
            installed: true,
            version: null,
            status: "error",
            auth: formatted.auth,
            message: formatted.message,
          },
        }),
      );
    }

    if (Option.isNone(discoveryExit.value)) {
      return withRuntimePaths(
        buildServerProvider({
          presentation: KIMI_PRESENTATION,
          enabled: true,
          checkedAt,
          models: fallbackModels,
          slashCommands: [COMPACT_SLASH_COMMAND],
          probe: {
            installed: true,
            version: null,
            status: "error",
            auth: { status: "unknown", endpoint: externalServerUrl },
            message: `Timed out while connecting to the configured Kimi Code server at ${externalServerUrl}.`,
          },
        }),
      );
    }

    const discovery = discoveryExit.value.value;
    const version = discovery.meta?.server_version ?? null;
    if (version !== null) {
      const broken = brokenVersionDetail({
        name: "Kimi Code",
        version,
        advisory: yield* compatibility(ProviderDriverKind.make("kimi"), version),
      });
      if (broken !== undefined) {
        return withRuntimePaths(
          buildServerProvider({
            presentation: KIMI_PRESENTATION,
            enabled: true,
            checkedAt,
            models: fallbackModels,
            probe: {
              installed: true,
              version,
              status: "error",
              auth: { status: "unknown", endpoint: externalServerUrl },
              message: broken,
            },
          }),
        );
      }
    }

    return withRuntimePaths(
      buildDraftFromDiscovery({
        settings,
        discovery,
        version,
        checkedAt,
        apiKeyPresent,
        apiKeySource: options?.apiKeySource,
        externalServerUrl,
      }),
    );
  }

  // Local managed mode: verify `kimi --version` first.
  const versionResult = yield* runKimiVersionCommand(settings, probeEnv, cwd).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("kimi", VERSION_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const error = versionResult.failure;
    yield* Effect.logWarning("Kimi Code CLI health check failed.", { errorTag: error._tag });
    const missing = isCommandMissingCause(error);
    return withRuntimePaths(
      buildServerProvider({
        presentation: KIMI_PRESENTATION,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: !missing,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: missing
            ? "Kimi Code CLI (`kimi`) is not installed or not on PATH."
            : "Failed to execute Kimi Code CLI health check.",
        },
      }),
    );
  }

  if (Option.isNone(versionResult.success)) {
    return withRuntimePaths(
      buildServerProvider({
        presentation: KIMI_PRESENTATION,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: true,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: "Kimi Code CLI is installed but timed out while running `kimi --version`.",
        },
      }),
    );
  }

  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return withRuntimePaths(
      buildServerProvider({
        presentation: KIMI_PRESENTATION,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: true,
          version,
          status: "error",
          auth: { status: "unknown" },
          message: "Kimi Code CLI is installed but failed to run.",
        },
      }),
    );
  }

  if (version === null) {
    return withRuntimePaths(
      buildServerProvider({
        presentation: KIMI_PRESENTATION,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: true,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message:
            "N1 Code could not determine the Kimi Code version. Update Kimi Code, then refresh its status.",
        },
      }),
    );
  }

  const broken = brokenVersionDetail({
    name: "Kimi Code",
    version,
    advisory: yield* compatibility(ProviderDriverKind.make("kimi"), version),
  });
  if (broken !== undefined) {
    return withRuntimePaths(
      buildServerProvider({
        presentation: KIMI_PRESENTATION,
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
      }),
    );
  }

  const resolvedLaunchArgs = resolveKimiLaunchArgs(settings.launchArgs);
  if (!resolvedLaunchArgs.ok) {
    return withRuntimePaths(
      buildServerProvider({
        presentation: KIMI_PRESENTATION,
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
      }),
    );
  }

  // Spawn short-lived `kimi web --port 0 --json` to probe auth, userinfo, usage, models, config.
  const discoveryTimeoutMs = resolveProviderProbeTimeoutMs(
    "kimi",
    KIMI_SERVER_DISCOVERY_TIMEOUT_MS,
    environment,
  );
  const discoveryExit = yield* discoverKimiViaServer(
    settings,
    probeEnv,
    resolvedLaunchArgs.args,
    cwd,
  ).pipe(Effect.timeoutOption(discoveryTimeoutMs), Effect.exit);

  if (Exit.isSuccess(discoveryExit) && Option.isSome(discoveryExit.value)) {
    return withRuntimePaths(
      buildDraftFromDiscovery({
        settings,
        discovery: discoveryExit.value.value,
        version,
        checkedAt,
        apiKeyPresent,
        apiKeySource: options?.apiKeySource,
      }),
    );
  }

  if (Exit.isFailure(discoveryExit)) {
    const failure = Cause.findErrorOption(discoveryExit.cause);
    yield* Effect.logWarning(
      "Kimi KAP server discovery probe failed; falling back to `kimi provider list --json`.",
      {
        errorTag: causeErrorTag(discoveryExit.cause),
        ...(Option.isSome(failure) ? { operation: failure.value.operation } : {}),
      },
    );
  }

  // Fallback to `kimi provider list --json` when KAP server probe fails or times out.
  const providerListResult = yield* runKimiProviderListCommand(settings, probeEnv, cwd).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("kimi", PROVIDER_LIST_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );

  const parsedProviderList =
    Result.isSuccess(providerListResult) &&
    Option.isSome(providerListResult.success) &&
    providerListResult.success.value.code === 0
      ? parseKimiProviderListJson(providerListResult.success.value.stdout)
      : undefined;

  const fallbackAuth: ServerProviderAuth = apiKeyPresent
    ? { status: "authenticated", type: "apiKey", label: kimiApiKeyLabel(options?.apiKeySource) }
    : { status: "unknown" };
  const models = kimiModelsFromSettings(settings.customModels, parsedProviderList?.models ?? []);

  if (
    apiKeyPresent ||
    (parsedProviderList !== undefined &&
      (parsedProviderList.models.length > 0 || parsedProviderList.hasProviders))
  ) {
    return withRuntimePaths(
      buildServerProvider({
        presentation: KIMI_PRESENTATION,
        enabled: true,
        checkedAt,
        models,
        slashCommands: [COMPACT_SLASH_COMMAND],
        probe: {
          installed: true,
          version,
          status: "ready",
          auth: fallbackAuth,
          ...(parsedProviderList === undefined || parsedProviderList.models.length === 0
            ? {
                message:
                  "Kimi Code is available, but N1 Code could not refresh its live server status. The live session will retry startup.",
              }
            : {}),
        },
      }),
    );
  }

  return withRuntimePaths(
    buildServerProvider({
      presentation: KIMI_PRESENTATION,
      enabled: true,
      checkedAt,
      models: fallbackModels,
      slashCommands: [COMPACT_SLASH_COMMAND],
      probe: {
        installed: true,
        version,
        status: "warning",
        auth: fallbackAuth,
        message: `N1 Code could not verify Kimi Code sign-in or model catalog. Run \`kimi login\` or configure ${KIMI_API_KEY_ENV_VAR} and refresh status.`,
      },
    }),
  );
});

export const enrichKimiSnapshot = (input: {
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
      Effect.logWarning("Kimi Code version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.asVoid,
  );
};
