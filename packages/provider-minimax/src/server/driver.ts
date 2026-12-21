import { ProviderSetupError, type ProviderDriverKind } from "@n1code/contracts";
import type {
  ProviderContinuationIdentity,
  ProviderDriver,
  ProviderInstance,
} from "@n1code/provider-core/server/driver";
import { ProviderDriverError } from "@n1code/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@n1code/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@n1code/provider-core/server/instanceIdentity";
import {
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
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
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  MINIMAX_API_KEY_ENV_VAR,
  MINIMAX_NPM_PACKAGE_NAME,
  MinimaxSettings,
  resolveMinimaxDataDir,
} from "../settings.ts";
import { resolveMinimaxBinaryPath } from "./acpSupport.ts";
import {
  MINIMAX_PROVIDER,
  makeMinimaxAdapterV2Driver,
  type MinimaxAdapterV2DriverEnv,
} from "./adapter.ts";
import { makeMinimaxAuth } from "./auth.ts";
import {
  checkMinimaxProviderStatus,
  enrichMinimaxSnapshot,
  makePendingMinimaxProvider,
} from "./status.ts";
import { makeMinimaxTextGeneration } from "./textGeneration.ts";
import { probeMinimaxUsageLimits } from "./usageLimits.ts";

const decodeMinimaxSettings = Schema.decodeSync(MinimaxSettings);

const MINIMAX_MAINTENANCE_RESOLVER = makePackageManagedProviderMaintenanceResolver({
  provider: MINIMAX_PROVIDER,
  npmPackageName: MINIMAX_NPM_PACKAGE_NAME,
  nativeUpdate: { args: ["update"] },
});

export function minimaxContinuationIdentity(input: {
  readonly driverKind?: ProviderDriverKind;
  readonly dataDir?: string | undefined;
}): ProviderContinuationIdentity {
  const driverKind = input.driverKind ?? MINIMAX_PROVIDER;
  const normalizedDataDir = input.dataDir?.trim();
  return {
    driverKind,
    continuationKey:
      normalizedDataDir && normalizedDataDir.length > 0
        ? `${driverKind}:data:${normalizedDataDir}`
        : driverKind,
  };
}

export type MinimaxDriverEnv =
  | MinimaxAdapterV2DriverEnv
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ProviderEventLoggers.ProviderEventLoggers;

export const MinimaxDriver: ProviderDriver<MinimaxSettings, MinimaxDriverEnv> = {
  driverKind: MINIMAX_PROVIDER,
  metadata: {
    displayName: "MiniMax Code",
    supportsMultipleInstances: true,
  },
  configSchema: MinimaxSettings,
  defaultConfig: (): MinimaxSettings => decodeMinimaxSettings({}),
  create: Effect.fn("MinimaxDriver.create")(function* ({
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
    const crypto = yield* SecureRandom.SecureRandom;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const host = yield* ProviderHost.ProviderHost;
    const hostEnvironment = yield* HostProcess.Environment;
    const homeDirectory = yield* HostProcess.HomeDirectory;

    const processEnvironment = yield* mergeProviderInstanceEnvironment(
      environment,
      hostEnvironment,
    );
    const expandedBinaryPath = config.binaryPath.trim()
      ? expandHomePath(config.binaryPath, homeDirectory)
      : "";
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandedBinaryPath,
    } satisfies MinimaxSettings;

    const rawDataDir = resolveMinimaxDataDir(processEnvironment);
    const normalizedDataDir =
      rawDataDir !== undefined ? expandHomePath(rawDataDir, homeDirectory) : undefined;
    const continuationIdentity = minimaxContinuationIdentity({ dataDir: normalizedDataDir });

    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: MINIMAX_PROVIDER,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const hasApiKeyEnv = Boolean(processEnvironment[MINIMAX_API_KEY_ENV_VAR]?.trim());
    const stampSnapshot: typeof stampIdentity = (draft) => {
      const canAuthenticate = !hasApiKeyEnv && draft.installed;
      return stampIdentity({
        ...draft,
        setup: { canAuthenticate, canInstall: false },
        auth: {
          ...draft.auth,
          canLogout: canAuthenticate,
        },
      });
    };

    const resolvedBinaryPath = yield* resolveMinimaxBinaryPath(
      effectiveConfig,
      processEnvironment,
      homeDirectory,
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );
    const probeCwd = pathService.join(host.paths.providerStatusCacheDir, "minimax-status-probe");
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(MINIMAX_MAINTENANCE_RESOLVER, {
        binaryPath: resolvedBinaryPath,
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
          checkMinimaxProviderStatus(
            effectiveConfig,
            processEnvironment,
            probeCwd,
            host.compatibility,
            { instanceId },
          ),
        ),
        Effect.map(stampSnapshot),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
        Effect.provideService(SecureRandom.SecureRandom, crypto),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );

    const checkUsageLimits = probeMinimaxUsageLimits({
      environment: processEnvironment,
      homeDirectory,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<MinimaxSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        makePendingMinimaxProvider(settings.provider).pipe(Effect.map(stampSnapshot)),
      checkProvider,
      checkUsageLimits,
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichMinimaxSnapshot({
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
            driver: MINIMAX_PROVIDER,
            instanceId,
            detail: "Failed to build MiniMax Code snapshot.",
            cause,
          }),
      ),
    );

    const auth = yield* makeMinimaxAuth({
      instanceId,
      settings: effectiveConfig,
      environment: processEnvironment,
      homeDirectory,
      cwd: probeCwd,
      credentialBindingKey: continuationIdentity.continuationKey,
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
                      provider.message ?? "Could not verify the MiniMax Code sign-in. Try again.",
                  }),
                ),
          ),
        ),
    });

    const orchestrationAdapter = yield* makeMinimaxAdapterV2Driver()
      .create({
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config: effectiveConfig,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: MINIMAX_PROVIDER,
              instanceId,
              detail: "Failed to build MiniMax Code orchestration adapter.",
              cause,
            }),
        ),
      );

    const textGeneration = yield* makeMinimaxTextGeneration(
      effectiveConfig,
      processEnvironment,
      homeDirectory,
    );

    return {
      instanceId,
      driverKind: MINIMAX_PROVIDER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      auth: auth.controller,
      snapshot,
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
