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
  makePackageManagedProviderMaintenanceResolver,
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
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  QODER_EDITION_BRANDS,
  QoderSettings,
  resolveQoderBinaryPath,
  resolveQoderBrand,
  resolveQoderConfigDir,
  type QoderEdition,
  type QoderPatSource,
} from "../settings.ts";
import { makeQoderAdapterV2, QODER_PROVIDER, type QoderAdapterV2DriverEnv } from "./adapter.ts";
import { makeQoderAuth } from "./auth.ts";
import {
  checkQoderProviderStatus,
  discoverQoderCommandsForCwd,
  enrichQoderSnapshot,
  makePendingQoderProvider,
  withQoderAuthSetup,
} from "./status.ts";
import { makeQoderTextGeneration } from "./textGeneration.ts";

const decodeQoderSettings = Schema.decodeSync(QoderSettings);

const QODER_MAINTENANCE_BY_EDITION: Readonly<
  Record<QoderEdition, ProviderMaintenanceCapabilitiesResolver>
> = {
  global: makePackageManagedProviderMaintenanceResolver({
    provider: QODER_PROVIDER,
    npmPackageName: QODER_EDITION_BRANDS.global.npmPackageName,
    nativeUpdate: { args: ["update"] },
  }),
  cn: makePackageManagedProviderMaintenanceResolver({
    provider: QODER_PROVIDER,
    npmPackageName: QODER_EDITION_BRANDS.cn.npmPackageName,
    nativeUpdate: { args: ["update"] },
  }),
};

/**
 * Isolates continuation grouping by edition (Global vs CN) and custom configDir so Global
 * (`qodercli`) and CN (`qoderclicn`) sessions never cross-resume.
 */
export function qoderContinuationIdentity(input: {
  readonly driverKind?: ProviderDriverKind;
  readonly edition: QoderEdition;
  readonly configDir?: string | undefined;
}): ProviderContinuationIdentity {
  const driverKind = input.driverKind ?? QODER_PROVIDER;
  const normalizedConfigDir = input.configDir?.trim();
  return {
    driverKind,
    continuationKey:
      normalizedConfigDir && normalizedConfigDir.length > 0
        ? `${driverKind}:edition:${input.edition}:config:${normalizedConfigDir}`
        : `${driverKind}:edition:${input.edition}`,
  };
}

export type QoderDriverEnv =
  | QoderAdapterV2DriverEnv
  | SecureRandom.SecureRandom
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ProviderEventLoggers.ProviderEventLoggers;

export const QoderDriver: ProviderDriver<QoderSettings, QoderDriverEnv> = {
  driverKind: QODER_PROVIDER,
  metadata: {
    displayName: "Qoder",
    supportsMultipleInstances: true,
  },
  configSchema: QoderSettings,
  defaultConfig: (): QoderSettings => decodeQoderSettings({}),
  create: Effect.fn("QoderDriver.create")(function* ({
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

    const processEnvironment = yield* mergeProviderInstanceEnvironment(
      environment,
      hostEnvironment,
    );
    const expandedBinaryPath = config.binaryPath.trim()
      ? expandHomePath(config.binaryPath, homeDirectory)
      : "";
    const expandedConfigDir = config.configDir.trim()
      ? expandHomePath(config.configDir, homeDirectory)
      : "";
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandedBinaryPath,
      configDir: expandedConfigDir,
    } satisfies QoderSettings;

    const brand = resolveQoderBrand(effectiveConfig.edition);
    const hasInstancePat = environment.some(
      (variable) =>
        (platform === "win32"
          ? variable.name.toUpperCase() === brand.accessTokenEnv
          : variable.name === brand.accessTokenEnv) && variable.value.trim().length > 0,
    );
    const hasEffectivePat = Boolean(processEnvironment[brand.accessTokenEnv]?.trim());
    const patSource: QoderPatSource | undefined = hasInstancePat
      ? "instance-env"
      : hasEffectivePat
        ? "host-env"
        : undefined;

    const resolvedConfigDir = resolveQoderConfigDir(effectiveConfig, processEnvironment);
    const normalizedConfigDir =
      resolvedConfigDir !== undefined
        ? expandHomePath(resolvedConfigDir, homeDirectory)
        : undefined;
    const continuationIdentity = qoderContinuationIdentity({
      edition: effectiveConfig.edition,
      configDir: normalizedConfigDir,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: QODER_PROVIDER,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });

    const probeCwd = pathService.join(host.paths.providerStatusCacheDir, "qoder-status-probe");
    yield* fileSystem.makeDirectory(probeCwd, { recursive: true }).pipe(Effect.ignore);

    const auth = yield* makeQoderAuth({
      instanceId,
      settings: effectiveConfig,
      environment: processEnvironment,
      cwd: probeCwd,
      credentialBindingKey: continuationIdentity.continuationKey,
      patSource,
      onChanged: (signedIn) =>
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
                      `Could not verify the ${QODER_EDITION_BRANDS[effectiveConfig.edition].displayName} sign-in. Try again.`,
                  }),
                ),
          ),
        ),
    });

    const stampSnapshot: typeof stampIdentity = (draft) =>
      stampIdentity({
        ...withQoderAuthSetup(draft, auth.usesApiKey, auth.hasEditionMismatch),
        runtimePaths: {
          homePath: auth.effectiveConfigDir,
          shadowHomePath: null,
        },
      });

    const maintenanceResolver = QODER_MAINTENANCE_BY_EDITION[effectiveConfig.edition];
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(maintenanceResolver, {
        binaryPath: resolveQoderBinaryPath(effectiveConfig),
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
          checkQoderProviderStatus(
            effectiveConfig,
            processEnvironment,
            probeCwd,
            host.compatibility,
            { patSource },
          ),
        ),
        Effect.map(stampSnapshot),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<QoderSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        makePendingQoderProvider(settings.provider).pipe(Effect.map(stampSnapshot)),
      checkProvider,
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichQoderSnapshot({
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
            driver: QODER_PROVIDER,
            instanceId,
            detail: "Failed to build Qoder snapshot.",
            cause,
          }),
      ),
    );

    const modelCatalog = snapshot.getSnapshot.pipe(Effect.map((current) => current.models));
    const orchestrationAdapter = yield* makeQoderAdapterV2({
      instanceId,
      settings: effectiveConfig,
      environment: processEnvironment,
      modelCatalog,
      ...(eventLoggers.native !== undefined ? { nativeEventLogger: eventLoggers.native } : {}),
    });

    const textGeneration = yield* makeQoderTextGeneration(effectiveConfig, processEnvironment);

    return {
      instanceId,
      driverKind: QODER_PROVIDER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      auth: auth.controller,
      snapshot,
      snapshotForCwd: (workspaceCwd) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : Effect.all([
              snapshot.getSnapshot,
              discoverQoderCommandsForCwd(effectiveConfig, processEnvironment, workspaceCwd).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.mapError(
                  (cause) =>
                    new ProviderDriverError({
                      driver: QODER_PROVIDER,
                      instanceId,
                      detail: "Failed to discover Qoder workspace commands.",
                      cause,
                    }),
                ),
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
