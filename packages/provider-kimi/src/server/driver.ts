import {
  ProviderSetupError,
  type ProviderDriverKind,
  type ServerProvider,
} from "@n1code/contracts";
import type {
  ProviderContinuationIdentity,
  ProviderDriver,
  ProviderInstance,
} from "@n1code/provider-core/server/driver";
import { ProviderDriverError } from "@n1code/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@n1code/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@n1code/provider-core/server/instanceIdentity";
import {
  homebrewOwnershipFromCommandPath,
  isNixStoreCommandPath,
  makeCachedProviderMaintenanceResolution,
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
  resolveHomebrewProviderMaintenance,
  resolveMiseProviderMaintenance,
  resolveProviderMaintenanceCapabilitiesEffect,
  type ProviderMaintenanceCapabilitiesResolver,
} from "@n1code/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@n1code/provider-core/server/managedProvider";
import { expandHomePath } from "@n1code/provider-core/server/pathExpansion";
import * as ProviderEventLoggers from "@n1code/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@n1code/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@n1code/provider-core/server/ProviderLatestVersions";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@n1code/provider-core/server/snapshotSettings";
import * as HostProcess from "@n1code/shared/HostProcess";
import { causeErrorTag } from "@n1code/shared/observability";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  KIMI_API_KEY_ENV_VAR,
  KIMI_HOME_ENV_VAR,
  KimiSettings,
  resolveKimiBinaryPath,
  resolveKimiHomeDir,
  resolveKimiInheritHostAuthEnv,
  resolveKimiServerUrl,
  type KimiApiKeySource,
} from "../settings.ts";
import { KIMI_PROVIDER, makeKimiAdapterV2, type KimiAdapterV2DriverEnv } from "./adapter.ts";
import { makeKimiAuth, resolveKimiEffectiveHomeDir } from "./auth.ts";
import {
  checkKimiProviderStatus,
  discoverKimiSkillsForCwd,
  enrichKimiSnapshot,
  makePendingKimiProvider,
} from "./status.ts";
import { makeKimiTextGeneration } from "./textGeneration.ts";

const decodeKimiSettings = Schema.decodeSync(KimiSettings);

/**
 * Resolves update capabilities for Kimi Code CLI installations:
 * mise / Homebrew / Nix store installs respect their package manager; standalone installs
 * update natively via `kimi upgrade --yes`.
 */
const KIMI_MAINTENANCE_RESOLVER: ProviderMaintenanceCapabilitiesResolver = {
  resolve: Effect.fn("KimiMaintenance.resolve")(function* (context) {
    const manual = makeManualOnlyProviderMaintenanceCapabilities({
      provider: KIMI_PROVIDER,
      packageName: null,
      ...(context ? { installPath: context.realCommandPath } : {}),
    });
    if (!context) return manual;

    const mise = yield* resolveMiseProviderMaintenance(
      { provider: KIMI_PROVIDER, packageName: null },
      { tool: "kimi" },
      context,
    );
    if (mise) return mise;

    const commandPaths = [context.resolvedCommandPath, context.realCommandPath];
    if (commandPaths.some(isNixStoreCommandPath)) {
      return manual;
    }

    const homebrew = homebrewOwnershipFromCommandPath(context.realCommandPath);
    if (homebrew) {
      return (
        (yield* resolveHomebrewProviderMaintenance(
          { provider: KIMI_PROVIDER, packageName: null },
          homebrew,
          context,
        )) ?? manual
      );
    }

    return makeProviderMaintenanceCapabilities({
      provider: KIMI_PROVIDER,
      packageName: null,
      updateExecutable: context.resolvedCommandPath,
      updateArgs: ["upgrade", "--yes"],
      updateLockKey: `${KIMI_PROVIDER}-native`,
      platform: context.platform,
      env: context.env,
    });
  }),
};

/**
 * Isolates continuation grouping by custom `serverUrl` or `homeDir` (`KIMI_CODE_HOME`)
 * so separate Kimi Code homes or remote servers never cross-resume sessions.
 */
export function kimiContinuationIdentity(input: {
  readonly driverKind?: ProviderDriverKind;
  readonly homeDir?: string | undefined;
  readonly serverUrl?: string | undefined;
}): ProviderContinuationIdentity {
  const driverKind = input.driverKind ?? KIMI_PROVIDER;
  const normalizedServerUrl = input.serverUrl?.trim().replace(/\/+$/, "");
  if (normalizedServerUrl && normalizedServerUrl.length > 0) {
    return {
      driverKind,
      continuationKey: `${driverKind}:server:${normalizedServerUrl}`,
    };
  }
  const normalizedHomeDir = input.homeDir?.trim();
  if (normalizedHomeDir && normalizedHomeDir.length > 0) {
    return {
      driverKind,
      continuationKey: `${driverKind}:home:${normalizedHomeDir}`,
    };
  }
  return {
    driverKind,
    continuationKey: `${driverKind}:default`,
  };
}

export type KimiDriverEnv =
  | KimiAdapterV2DriverEnv
  | Path.Path
  | SecureRandom.SecureRandom
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ProviderEventLoggers.ProviderEventLoggers;

export const KimiDriver: ProviderDriver<KimiSettings, KimiDriverEnv> = {
  driverKind: KIMI_PROVIDER,
  metadata: {
    displayName: "Kimi Code",
    supportsMultipleInstances: true,
  },
  configSchema: KimiSettings,
  defaultConfig: (): KimiSettings => decodeKimiSettings({}),
  create: Effect.fn("KimiDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const host = yield* ProviderHost.ProviderHost;
    const eventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const hostEnvironment = yield* HostProcess.Environment;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;

    const inheritHostAuthEnv = resolveKimiInheritHostAuthEnv({
      settings: config,
      instanceId,
      instanceEnvironment: environment,
    });
    const mergedEnvironment = yield* mergeProviderInstanceEnvironment(
      environment,
      hostEnvironment,
      inheritHostAuthEnv ? undefined : { stripHostVariables: [KIMI_API_KEY_ENV_VAR] },
    );
    const expandedBinaryPath = config.binaryPath.trim()
      ? expandHomePath(config.binaryPath, homeDirectory)
      : "";
    const expandedHomeDir = config.homeDir.trim()
      ? expandHomePath(config.homeDir, homeDirectory)
      : "";
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandedBinaryPath,
      homeDir: expandedHomeDir,
    } satisfies KimiSettings;

    const resolvedHomeDir = resolveKimiHomeDir(effectiveConfig, mergedEnvironment);
    const normalizedHomeDir =
      resolvedHomeDir !== undefined ? expandHomePath(resolvedHomeDir, homeDirectory) : undefined;
    const processEnvironment: NodeJS.ProcessEnv =
      normalizedHomeDir !== undefined
        ? { ...mergedEnvironment, [KIMI_HOME_ENV_VAR]: normalizedHomeDir }
        : mergedEnvironment;
    const effectiveHomeDir = resolveKimiEffectiveHomeDir({
      settings: effectiveConfig,
      environment: processEnvironment,
      homeDirectory,
    });
    const resolvedServerUrl = resolveKimiServerUrl(effectiveConfig);
    const continuationIdentity = kimiContinuationIdentity({
      homeDir: normalizedHomeDir,
      serverUrl: resolvedServerUrl,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: KIMI_PROVIDER,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const hasInstanceApiKey = environment.some(
      (variable) =>
        (platform === "win32"
          ? variable.name.toUpperCase() === KIMI_API_KEY_ENV_VAR
          : variable.name === KIMI_API_KEY_ENV_VAR) && variable.value.trim().length > 0,
    );
    const hasApiKeyEnv =
      platform === "win32"
        ? Object.entries(processEnvironment).some(
            ([key, value]) => key.toUpperCase() === KIMI_API_KEY_ENV_VAR && Boolean(value?.trim()),
          )
        : Boolean(processEnvironment[KIMI_API_KEY_ENV_VAR]?.trim());
    const apiKeySource: KimiApiKeySource = hasInstanceApiKey
      ? "instance-env"
      : hasApiKeyEnv
        ? "host-env"
        : "none";
    const stampSnapshot: typeof stampIdentity = (draft) => {
      const canAuthenticate = !hasApiKeyEnv && draft.installed;
      return stampIdentity({
        ...draft,
        runtimePaths: {
          homePath: effectiveHomeDir,
          shadowHomePath: null,
        },
        setup: { canAuthenticate, canInstall: false },
        auth: {
          ...draft.auth,
          canLogout: canAuthenticate,
        },
      });
    };

    const probeCwd = pathService.join(host.paths.providerStatusCacheDir, "kimi-status-probe");
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(KIMI_MAINTENANCE_RESOLVER, {
        binaryPath: resolvedServerUrl !== undefined ? null : resolveKimiBinaryPath(effectiveConfig),
        env: processEnvironment,
        npmCacheDir: pathService.join(host.paths.providerStatusCacheDir, "npm"),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      ),
    );

    const checkProvider = fileSystem
      .makeDirectory(probeCwd, { recursive: true })
      .pipe(
        Effect.ignore,
        Effect.andThen(
          checkKimiProviderStatus(
            effectiveConfig,
            processEnvironment,
            probeCwd,
            host.compatibility,
            { apiKeySource },
          ),
        ),
        Effect.map(stampSnapshot),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<KimiSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        makePendingKimiProvider(settings.provider).pipe(Effect.map(stampSnapshot)),
      checkProvider,
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichKimiSnapshot({
              snapshot: currentSnapshot,
              maintenanceCapabilities,
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
              publishSnapshot,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: KIMI_PROVIDER,
            instanceId,
            detail: "Failed to build Kimi Code snapshot.",
            cause,
          }),
      ),
    );

    const auth = yield* makeKimiAuth({
      instanceId,
      settings: effectiveConfig,
      environment: processEnvironment,
      homeDirectory,
      cwd: probeCwd,
      credentialBindingKey: continuationIdentity.continuationKey,
      apiKeySource,
      onChanged: (signedIn): Effect.Effect<void, ProviderSetupError> =>
        snapshot.refresh.pipe(
          Effect.flatMap((provider) =>
            !signedIn || provider.auth.status === "authenticated"
              ? Effect.void
              : Effect.fail(
                  new ProviderSetupError({
                    instanceId,
                    operation: "start",
                    detail:
                      provider.message ?? "Could not verify the Kimi Code sign-in. Try again.",
                  }),
                ),
          ),
        ),
    });

    const modelCatalog = snapshot.getSnapshot.pipe(Effect.map((current) => current.models));
    const orchestrationAdapter = yield* makeKimiAdapterV2({
      instanceId,
      settings: effectiveConfig,
      environment: processEnvironment,
      modelCatalog,
      ...(eventLoggers.native !== undefined ? { nativeEventLogger: eventLoggers.native } : {}),
    });

    const textGeneration = yield* makeKimiTextGeneration(effectiveConfig, processEnvironment);

    return {
      instanceId,
      driverKind: KIMI_PROVIDER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      auth: auth.controller,
      snapshot: { ...snapshot, refreshUsage: Effect.void },
      snapshotForCwd: Effect.fn("KimiDriver.snapshotForCwd")(function* (workspaceCwd) {
        const machineSnapshot = yield* snapshot.getSnapshot;
        if (
          !effectiveConfig.enabled ||
          !machineSnapshot.installed ||
          machineSnapshot.status === "error"
        ) {
          return { ...machineSnapshot, slashCommandsPending: false as const };
        }
        const skills = yield* discoverKimiSkillsForCwd(
          effectiveConfig,
          processEnvironment,
          workspaceCwd,
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.catchCause((cause) =>
            Effect.logDebug("Kimi workspace skill discovery failed; using machine snapshot.", {
              errorTag: causeErrorTag(cause),
            }).pipe(Effect.as(machineSnapshot.skills)),
          ),
        );
        return {
          ...machineSnapshot,
          skills,
          slashCommandsPending: false as const,
        } satisfies ServerProvider & { readonly slashCommandsPending: false };
      }),
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
