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
  makeCachedProviderMaintenanceResolution,
  makeManualOnlyProviderMaintenanceCapabilities,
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

import { ZCODE_DEFAULT_BINARY, ZcodeSettings, resolveZcodeDataBaseDir } from "../settings.ts";
import { ZCODE_PROVIDER, makeZcodeAdapterV2, type ZcodeAdapterV2DriverEnv } from "./adapter.ts";
import {
  mergeZcodeLaunchEnvironment,
  readZcodeLocalAuthContext,
  resolveZcodeLaunchTarget,
} from "./appServerClient.ts";
import { hasZcodeEnvCredentials, makeZcodeAuth } from "./auth.ts";
import {
  checkZcodeProviderStatus,
  discoverZcodeCommandsForCwd,
  enrichZcodeSnapshot,
  makePendingZcodeProvider,
} from "./status.ts";
import { makeZcodeTextGeneration } from "./textGeneration.ts";
import { probeZcodeUsageLimits } from "./usageLimits.ts";

const decodeZcodeSettings = Schema.decodeSync(ZcodeSettings);

/**
 * Isolates continuation grouping by custom ZCode data directory (`ZCODE_DATA_BASE_DIR` /
 * `ZCODE_HOME`) so isolated ZCode profiles never cross-resume sessions.
 */
export function zcodeContinuationIdentity(input: {
  readonly driverKind?: ProviderDriverKind;
  readonly dataBaseDir?: string | undefined;
}): ProviderContinuationIdentity {
  const driverKind = input.driverKind ?? ZCODE_PROVIDER;
  const normalizedDataBaseDir = input.dataBaseDir?.trim();
  return {
    driverKind,
    continuationKey:
      normalizedDataBaseDir && normalizedDataBaseDir.length > 0
        ? `${driverKind}:data:${normalizedDataBaseDir}`
        : driverKind,
  };
}

export type ZcodeDriverEnv =
  | ZcodeAdapterV2DriverEnv
  | SecureRandom.SecureRandom
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ProviderEventLoggers.ProviderEventLoggers;

export const ZcodeDriver: ProviderDriver<ZcodeSettings, ZcodeDriverEnv> = {
  driverKind: ZCODE_PROVIDER,
  metadata: {
    displayName: "ZCode",
    supportsMultipleInstances: true,
  },
  configSchema: ZcodeSettings,
  defaultConfig: (): ZcodeSettings => decodeZcodeSettings({}),
  create: Effect.fn("ZcodeDriver.create")(function* ({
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
    const eventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const hostEnvironment = yield* HostProcess.Environment;
    const homeDirectory = yield* HostProcess.HomeDirectory;

    const processEnvironment = yield* mergeProviderInstanceEnvironment(
      environment,
      hostEnvironment,
    );
    const trimmedBinaryPath = config.binaryPath.trim();
    const expandedBinaryPath =
      trimmedBinaryPath.length > 0 && trimmedBinaryPath !== ZCODE_DEFAULT_BINARY
        ? expandHomePath(trimmedBinaryPath, homeDirectory)
        : trimmedBinaryPath;
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandedBinaryPath,
    } satisfies ZcodeSettings;

    const rawDataBaseDir = resolveZcodeDataBaseDir(processEnvironment);
    const normalizedDataBaseDir =
      rawDataBaseDir !== undefined ? expandHomePath(rawDataBaseDir, homeDirectory) : undefined;
    const continuationIdentity = zcodeContinuationIdentity({
      dataBaseDir: normalizedDataBaseDir,
    });
    const hasApiKeyEnv = hasZcodeEnvCredentials(processEnvironment);
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: ZCODE_PROVIDER,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const stampSnapshot: typeof stampIdentity = (draft) =>
      stampIdentity({
        ...draft,
        setup: {
          canAuthenticate: !hasApiKeyEnv && draft.installed,
          canInstall: false,
        },
        auth: {
          ...draft.auth,
          canLogout: !hasApiKeyEnv && draft.installed,
        },
      });

    const launchTarget = yield* resolveZcodeLaunchTarget(
      effectiveConfig,
      processEnvironment,
      homeDirectory,
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );

    const localAuthContext = yield* readZcodeLocalAuthContext({
      dataBaseDir: launchTarget.dataBaseDir,
      environment: mergeZcodeLaunchEnvironment(processEnvironment, launchTarget),
      builtinConfigPath: launchTarget.builtinConfigPath,
      personalConfigPath: launchTarget.personalConfigPath,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );

    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      Effect.succeed(
        makeManualOnlyProviderMaintenanceCapabilities({
          provider: ZCODE_PROVIDER,
          packageName: null,
          ...(launchTarget.binaryPath !== ZCODE_DEFAULT_BINARY
            ? { installPath: launchTarget.binaryPath }
            : {}),
        }),
      ),
    );

    const probeCwd = pathService.join(host.paths.providerStatusCacheDir, "zcode-status-probe");
    const checkProvider = fileSystem
      .makeDirectory(probeCwd, { recursive: true })
      .pipe(
        Effect.ignore,
        Effect.andThen(
          checkZcodeProviderStatus(
            effectiveConfig,
            processEnvironment,
            probeCwd,
            host.compatibility,
          ),
        ),
        Effect.map(stampSnapshot),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );

    const checkUsageLimits = probeZcodeUsageLimits({
      environment: processEnvironment,
      homeDirectory,
      personalConfigPath: launchTarget.personalConfigPath,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<ZcodeSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        makePendingZcodeProvider(settings.provider).pipe(Effect.map(stampSnapshot)),
      checkProvider,
      checkUsageLimits,
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichZcodeSnapshot({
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
            driver: ZCODE_PROVIDER,
            instanceId,
            detail: "Failed to build ZCode snapshot.",
            cause,
          }),
      ),
    );

    const auth = yield* makeZcodeAuth({
      instanceId,
      settings: effectiveConfig,
      environment: processEnvironment,
      homeDirectory,
      cwd: probeCwd,
      dataBaseDir: normalizedDataBaseDir,
      defaultDomain: localAuthContext.domain,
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
                      provider.message ??
                      "Could not verify the ZCode sign-in. Try signing in again.",
                  }),
                ),
          ),
        ),
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
      Effect.provideService(SecureRandom.SecureRandom, crypto),
    );

    const modelCatalog = snapshot.getSnapshot.pipe(Effect.map((current) => current.models));
    const orchestrationAdapter = yield* makeZcodeAdapterV2({
      instanceId,
      settings: effectiveConfig,
      environment: processEnvironment,
      modelCatalog,
      ...(eventLoggers.native !== undefined ? { nativeEventLogger: eventLoggers.native } : {}),
    });

    const textGeneration = yield* makeZcodeTextGeneration(
      effectiveConfig,
      processEnvironment,
      homeDirectory,
    );

    return {
      instanceId,
      driverKind: ZCODE_PROVIDER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      auth,
      snapshot,
      snapshotForCwd: (workspaceCwd) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : Effect.all([
              snapshot.getSnapshot,
              discoverZcodeCommandsForCwd(
                effectiveConfig,
                processEnvironment,
                workspaceCwd,
                homeDirectory,
              ).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, pathService),
              ),
            ]).pipe(
              Effect.map(
                ([machineSnapshot, commands]): ServerProvider & {
                  readonly slashCommandsPending: false;
                } => ({
                  ...machineSnapshot,
                  ...commands,
                  slashCommandsPending: false,
                }),
              ),
            ),
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
