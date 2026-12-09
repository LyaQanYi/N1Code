import { ProviderSetupError, type ProviderDriverKind } from "@t3tools/contracts";
import type {
  ProviderContinuationIdentity,
  ProviderDriver,
  ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import {
  makeCachedProviderMaintenanceResolution,
  makeManualOnlyProviderMaintenanceCapabilities,
  makePackageManagedProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  CODEBUDDY_DEFAULT_BINARY,
  CODEBUDDY_NPM_PACKAGE_NAME,
  CodebuddySettings,
  resolveCodebuddyConfigDir,
} from "../settings.ts";
import { resolveCodebuddyLaunchTarget } from "./acpSupport.ts";
import {
  CODEBUDDY_PROVIDER,
  makeCodebuddyAdapterV2Driver,
  type CodebuddyAdapterV2DriverEnv,
} from "./adapter.ts";
import { hasCodebuddyEnvCredentials, makeCodebuddyAuth } from "./auth.ts";
import {
  checkCodebuddyProviderStatus,
  enrichCodebuddySnapshot,
  makePendingCodebuddyProvider,
} from "./status.ts";
import { makeCodebuddyTextGeneration } from "./textGeneration.ts";
import { probeCodebuddyUsageLimits } from "./usageLimits.ts";

const decodeCodebuddySettings = Schema.decodeSync(CodebuddySettings);

const CODEBUDDY_MAINTENANCE_RESOLVER = makePackageManagedProviderMaintenanceResolver({
  provider: CODEBUDDY_PROVIDER,
  npmPackageName: CODEBUDDY_NPM_PACKAGE_NAME,
  nativeUpdate: { args: ["update"] },
});

export function codebuddyContinuationIdentity(input: {
  readonly driverKind?: ProviderDriverKind;
  readonly configDir?: string | undefined;
}): ProviderContinuationIdentity {
  const driverKind = input.driverKind ?? CODEBUDDY_PROVIDER;
  const normalizedConfigDir = input.configDir?.trim();
  return {
    driverKind,
    continuationKey:
      normalizedConfigDir && normalizedConfigDir.length > 0
        ? `${driverKind}:config:${normalizedConfigDir}`
        : driverKind,
  };
}

export type CodebuddyDriverEnv =
  | CodebuddyAdapterV2DriverEnv
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ProviderEventLoggers.ProviderEventLoggers;

export const CodebuddyDriver: ProviderDriver<CodebuddySettings, CodebuddyDriverEnv> = {
  driverKind: CODEBUDDY_PROVIDER,
  metadata: {
    displayName: "CodeBuddy",
    supportsMultipleInstances: true,
  },
  configSchema: CodebuddySettings,
  defaultConfig: (): CodebuddySettings => decodeCodebuddySettings({}),
  create: Effect.fn("CodebuddyDriver.create")(function* ({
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
    const trimmedBinaryPath = config.binaryPath.trim();
    const expandedBinaryPath =
      trimmedBinaryPath.length > 0 && trimmedBinaryPath !== CODEBUDDY_DEFAULT_BINARY
        ? expandHomePath(trimmedBinaryPath, homeDirectory)
        : trimmedBinaryPath;
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandedBinaryPath,
    } satisfies CodebuddySettings;

    const rawConfigDir = resolveCodebuddyConfigDir(processEnvironment);
    const normalizedConfigDir =
      rawConfigDir !== undefined ? expandHomePath(rawConfigDir, homeDirectory) : undefined;
    const continuationIdentity = codebuddyContinuationIdentity({ configDir: normalizedConfigDir });

    const hasApiKeyEnv = hasCodebuddyEnvCredentials(processEnvironment);
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: CODEBUDDY_PROVIDER,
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

    const launchTarget = yield* resolveCodebuddyLaunchTarget(
      effectiveConfig,
      processEnvironment,
      homeDirectory,
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );

    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      launchTarget.isWorkbuddyLiteBundle
        ? Effect.succeed(
            makeManualOnlyProviderMaintenanceCapabilities({
              provider: CODEBUDDY_PROVIDER,
              packageName: null,
              installPath: launchTarget.binaryPath,
            }),
          )
        : resolveProviderMaintenanceCapabilitiesEffect(CODEBUDDY_MAINTENANCE_RESOLVER, {
            binaryPath: launchTarget.binaryPath,
            env: processEnvironment,
            npmCacheDir: pathService.join(host.paths.providerStatusCacheDir, "npm"),
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, pathService),
          ),
    );

    const probeCwd = pathService.join(host.paths.providerStatusCacheDir, "codebuddy-status-probe");
    // In-memory only: caches the token returned by CodeBuddy's official `_codebuddy.ai/getUserInfo`
    // ACP method during status probes so periodic Usage refreshes do not re-spawn ACP.
    const acpAccessTokenRef = yield* Ref.make<string | undefined>(undefined);

    const checkProvider = fileSystem
      .makeDirectory(probeCwd, { recursive: true })
      .pipe(
        Effect.ignore,
        Effect.andThen(
          checkCodebuddyProviderStatus(
            effectiveConfig,
            processEnvironment,
            probeCwd,
            host.compatibility,
            (token) => Ref.set(acpAccessTokenRef, token),
          ),
        ),
        Effect.map(stampSnapshot),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
        Effect.provideService(SecureRandom.SecureRandom, crypto),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );

    const checkUsageLimits = Ref.get(acpAccessTokenRef).pipe(
      Effect.flatMap((accessToken) =>
        probeCodebuddyUsageLimits(processEnvironment, {
          accessToken,
          isWorkbuddyLiteBundle: launchTarget.isWorkbuddyLiteBundle,
        }),
      ),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<CodebuddySettings>>(
      {
        resolveMaintenance,
        getSettings: snapshotSettings.getSettings,
        streamSettings: snapshotSettings.streamSettings,
        haveSettingsChanged: haveProviderSnapshotSettingsChanged,
        initialSnapshot: (settings) =>
          makePendingCodebuddyProvider(settings.provider).pipe(Effect.map(stampSnapshot)),
        checkProvider,
        checkUsageLimits,
        awaitEnrichmentOnRefresh: true,
        enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
          resolveMaintenance().pipe(
            Effect.flatMap((maintenanceCapabilities) =>
              enrichCodebuddySnapshot({
                snapshot: currentSnapshot,
                maintenanceCapabilities,
                enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
                publishSnapshot,
              }),
            ),
            Effect.provideService(HttpClient.HttpClient, httpClient),
            Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          ),
      },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: CODEBUDDY_PROVIDER,
            instanceId,
            detail: "Failed to build CodeBuddy snapshot.",
            cause,
          }),
      ),
    );

    const auth = yield* makeCodebuddyAuth({
      instanceId,
      settings: effectiveConfig,
      environment: processEnvironment,
      homeDirectory,
      cwd: probeCwd,
      isWorkbuddyLiteBundle: launchTarget.isWorkbuddyLiteBundle,
      onChanged: Effect.fn("CodebuddyDriver.onAuthChanged")(function* (signedIn: boolean) {
        if (!signedIn) {
          yield* Ref.set(acpAccessTokenRef, undefined);
        }
        const provider = yield* snapshot.refresh;
        if (signedIn && provider.auth.status !== "authenticated") {
          return yield* new ProviderSetupError({
            instanceId,
            operation: "start",
            detail:
              provider.message ?? "Could not verify the CodeBuddy sign-in. Try signing in again.",
          });
        }
      }),
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
      Effect.provideService(SecureRandom.SecureRandom, crypto),
    );

    const orchestrationAdapter = yield* makeCodebuddyAdapterV2Driver()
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
              driver: CODEBUDDY_PROVIDER,
              instanceId,
              detail: "Failed to build CodeBuddy orchestration adapter.",
              cause,
            }),
        ),
      );

    const textGeneration = yield* makeCodebuddyTextGeneration(
      effectiveConfig,
      processEnvironment,
      homeDirectory,
    );

    return {
      instanceId,
      driverKind: CODEBUDDY_PROVIDER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      auth,
      snapshot,
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
