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

import { STEP_CODING_AGENT_DIR_ENV_VAR, STEP_DEFAULT_BINARY, StepSettings } from "../settings.ts";
import { STEP_PROVIDER, makeStepAdapterV2, type StepAdapterV2DriverEnv } from "./adapter.ts";
import { makeStepAuth } from "./auth.ts";
import { resolveStepLaunchTarget } from "./rpc.ts";
import {
  checkStepProviderStatus,
  discoverStepCommandsForCwd,
  enrichStepSnapshot,
  makePendingStepProvider,
  withStepAuthSetup,
} from "./status.ts";
import { makeStepTextGeneration } from "./textGeneration.ts";
import { probeStepUsageLimits } from "./usageLimits.ts";

const decodeStepSettings = Schema.decodeSync(StepSettings);

/**
 * Isolates continuation grouping by custom `STEP_CODING_AGENT_DIR` so isolated
 * Step Code profiles never cross-resume sessions.
 */
export function stepContinuationIdentity(input: {
  readonly driverKind?: ProviderDriverKind;
  readonly agentDir?: string | undefined;
}): ProviderContinuationIdentity {
  const driverKind = input.driverKind ?? STEP_PROVIDER;
  const normalizedAgentDir = input.agentDir?.trim();
  return {
    driverKind,
    continuationKey:
      normalizedAgentDir && normalizedAgentDir.length > 0
        ? `${driverKind}:agentDir:${normalizedAgentDir}`
        : driverKind,
  };
}

export type StepDriverEnv =
  | StepAdapterV2DriverEnv
  | SecureRandom.SecureRandom
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ProviderEventLoggers.ProviderEventLoggers;

export const StepDriver: ProviderDriver<StepSettings, StepDriverEnv> = {
  driverKind: STEP_PROVIDER,
  metadata: {
    displayName: "Step Code",
    supportsMultipleInstances: true,
  },
  configSchema: StepSettings,
  defaultConfig: (): StepSettings => decodeStepSettings({}),
  create: Effect.fn("StepDriver.create")(function* ({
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

    const processEnvironment = yield* mergeProviderInstanceEnvironment(
      environment,
      hostEnvironment,
    );
    const trimmedBinaryPath = config.binaryPath.trim();
    const expandedBinaryPath =
      trimmedBinaryPath.length > 0 && trimmedBinaryPath !== STEP_DEFAULT_BINARY
        ? expandHomePath(trimmedBinaryPath, homeDirectory)
        : trimmedBinaryPath;
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandedBinaryPath,
    } satisfies StepSettings;

    const rawAgentDir = processEnvironment[STEP_CODING_AGENT_DIR_ENV_VAR]?.trim();
    const normalizedAgentDir =
      rawAgentDir && rawAgentDir.length > 0
        ? expandHomePath(rawAgentDir, homeDirectory)
        : undefined;
    const continuationIdentity = stepContinuationIdentity({
      agentDir: normalizedAgentDir,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: STEP_PROVIDER,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });

    const launchTarget = yield* resolveStepLaunchTarget(effectiveConfig, processEnvironment).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );

    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      Effect.succeed(
        makeManualOnlyProviderMaintenanceCapabilities({
          provider: STEP_PROVIDER,
          packageName: null,
          ...(launchTarget.binaryPath !== STEP_DEFAULT_BINARY
            ? { installPath: launchTarget.binaryPath }
            : {}),
        }),
      ),
    );

    const probeCwd = pathService.join(host.paths.providerStatusCacheDir, "step-status-probe");
    yield* fileSystem.makeDirectory(probeCwd, { recursive: true }).pipe(Effect.ignore);

    const auth = yield* makeStepAuth({
      instanceId,
      settings: effectiveConfig,
      environment: processEnvironment,
      cwd: probeCwd,
      credentialBindingKey: continuationIdentity.continuationKey,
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
                      provider.message ?? "Could not verify the Step Code sign-in. Try again.",
                  }),
                ),
          ),
        ),
    });

    const stampSnapshot: typeof stampIdentity = (draft) =>
      stampIdentity(withStepAuthSetup(draft, auth.usesApiKey));

    const checkProvider = fileSystem
      .makeDirectory(probeCwd, { recursive: true })
      .pipe(
        Effect.ignore,
        Effect.andThen(
          checkStepProviderStatus(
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

    const checkUsageLimits = probeStepUsageLimits(processEnvironment).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<StepSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        makePendingStepProvider(settings.provider).pipe(Effect.map(stampSnapshot)),
      checkProvider,
      checkUsageLimits,
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichStepSnapshot({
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
            driver: STEP_PROVIDER,
            instanceId,
            detail: "Failed to build Step Code snapshot.",
            cause,
          }),
      ),
    );

    const modelCatalog = snapshot.getSnapshot.pipe(Effect.map((current) => current.models));
    const orchestrationAdapter = yield* makeStepAdapterV2({
      instanceId,
      settings: effectiveConfig,
      environment: processEnvironment,
      modelCatalog,
      ...(eventLoggers.native !== undefined ? { nativeEventLogger: eventLoggers.native } : {}),
    });

    const textGeneration = yield* makeStepTextGeneration(effectiveConfig, processEnvironment);

    return {
      instanceId,
      driverKind: STEP_PROVIDER,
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
              discoverStepCommandsForCwd(effectiveConfig, processEnvironment, workspaceCwd).pipe(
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
