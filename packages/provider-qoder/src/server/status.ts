import {
  ProviderDriverKind,
  type ServerProvider,
  type ServerProviderAuth,
  type ServerProviderModel,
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
  AUTH_PROBE_TIMEOUT_MS,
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
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  detectQoderEditionBinaryMismatch,
  formatQoderEditionMismatchMessage,
  resolveQoderAuthPayload,
  resolveQoderBinaryPath,
  resolveQoderBrand,
  resolveQoderConfigDir,
  type QoderEdition,
  type QoderPatSource,
  type QoderSettings,
} from "../settings.ts";
import { resolveQoderEffectiveConfigDir } from "./auth.ts";
import {
  openQoderSingleSession,
  QoderDaemonError,
  QoderDaemonTimeoutError,
} from "./daemonClient.ts";
import {
  parseQoderInitializeModels,
  parseQoderListModelsOutput,
  qoderModelsFromSettings,
} from "./modelCatalog.ts";
import {
  buildQoderSessionWorkerArgs,
  parseQoderDiscoveredCommands,
  parseQoderStatusJson,
  parseQoderUsageInfo,
  resolveQoderLaunchArgs,
  type QoderDiscoveredCommands,
  type QoderSessionInitializeResult,
} from "./protocol.ts";

const VERSION_PROBE_TIMEOUT_MS = 10_000;
const QODER_DAEMON_DISCOVERY_TIMEOUT_MS = 15_000;
const QODER_USAGE_PROBE_TIMEOUT_MS = 5_000;
const LIST_MODELS_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;

export function qoderPresentation(edition: QoderEdition | undefined): ServerProviderPresentation {
  const brand = resolveQoderBrand(edition);
  return {
    displayName: brand.displayName,
    showInteractionModeToggle: true,
    reportsContextWindow: true,
    supportsConversationRollback: true,
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
  };
}

export const runQoderVersionCommand = Effect.fn("QoderProviderStatus.runVersionCommand")(function* (
  settings: QoderSettings,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const binaryPath = resolveQoderBinaryPath(settings);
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

export const runQoderStatusCommand = Effect.fn("QoderProviderStatus.runStatusCommand")(function* (
  settings: QoderSettings,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const binaryPath = resolveQoderBinaryPath(settings);
  const configDir = resolveQoderConfigDir(settings, environment);
  const args = [
    ...(configDir !== undefined ? ["--config-dir", configDir] : []),
    "status",
    "-o",
    "json",
  ];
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

export const runQoderListModelsCommand = Effect.fn("QoderProviderStatus.runListModelsCommand")(
  function* (settings: QoderSettings, environment: NodeJS.ProcessEnv, cwd?: string) {
    const binaryPath = resolveQoderBinaryPath(settings);
    const configDir = resolveQoderConfigDir(settings, environment);
    const args = [...(configDir !== undefined ? ["--config-dir", configDir] : []), "--list-models"];
    const spawnCommand = yield* resolveSpawnCommand(binaryPath, args, { env: environment });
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

export interface QoderDaemonDiscoveryResult extends QoderDiscoveredCommands {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly initialized: QoderSessionInitializeResult;
  readonly usageLimits?: ServerProviderUsageLimits | undefined;
}

export const discoverQoderViaDaemon = Effect.fn("QoderProviderStatus.discoverViaDaemon")(function* (
  settings: QoderSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  cwd?: string,
  options?: { readonly includeUsage?: boolean | undefined },
) {
  const effectiveCwd = cwd ?? (yield* HostProcess.WorkingDirectory);
  const binaryPath = resolveQoderBinaryPath(settings);
  const configDir = resolveQoderConfigDir(settings, environment);
  const authPayload = resolveQoderAuthPayload(settings.edition, environment);
  const timeoutMs = resolveProviderProbeTimeoutMs(
    "qoder",
    QODER_DAEMON_DISCOVERY_TIMEOUT_MS,
    environment,
  );

  const { client, session, initialized } = yield* openQoderSingleSession({
    binaryPath,
    env: environment,
    cwd: effectiveCwd,
    authPayload,
    configDir,
    requestTimeoutMs: timeoutMs,
    timeoutMs,
    workerArgs: buildQoderSessionWorkerArgs({
      noSessionPersistence: true,
      disableTools: true,
      includePartialMessages: false,
      permissionPromptToolStdio: false,
      configDir,
      extraArgs: launchArgs,
    }),
    initializeOptions: {
      supportsAvailableModelsUpdate: true,
      supportsCommandsChanged: true,
      includeShellProgress: true,
    },
  });

  const models = parseQoderInitializeModels(initialized.models);
  const { slashCommands, skills } = parseQoderDiscoveredCommands(initialized);

  let usageLimits: ServerProviderUsageLimits | undefined;
  if (options?.includeUsage !== false) {
    const usageTimeoutMs = Math.min(timeoutMs, QODER_USAGE_PROBE_TIMEOUT_MS);
    const usageResult = yield* session.getUsageInfo(usageTimeoutMs).pipe(Effect.result);
    if (Result.isSuccess(usageResult)) {
      const usageCheckedAt = DateTime.formatIso(yield* DateTime.now);
      usageLimits = parseQoderUsageInfo(usageResult.success, usageCheckedAt);
    }
  }

  yield* session.close(1_000);
  yield* client.shutdown(1_000);

  return {
    models,
    slashCommands,
    skills,
    initialized,
    ...(usageLimits !== undefined ? { usageLimits } : {}),
  };
}, Effect.scoped);

export const discoverQoderCommandsForCwd = Effect.fn("QoderProviderStatus.discoverCommandsForCwd")(
  function* (
    settings: QoderSettings,
    environment: NodeJS.ProcessEnv,
    cwd: string,
  ): Effect.fn.Return<
    QoderDiscoveredCommands,
    QoderDaemonError | QoderDaemonTimeoutError,
    ChildProcessSpawner.ChildProcessSpawner
  > {
    const resolvedLaunchArgs = resolveQoderLaunchArgs(settings.launchArgs);
    if (!resolvedLaunchArgs.ok) {
      return yield* new QoderDaemonError({
        operation: "launch",
        detail: resolvedLaunchArgs.message,
      });
    }
    const probeEnv = providerProbeEnvironment(environment);
    const timeoutMs = resolveProviderProbeTimeoutMs(
      "qoder",
      QODER_DAEMON_DISCOVERY_TIMEOUT_MS,
      environment,
    );
    const discovery = yield* discoverQoderViaDaemon(
      settings,
      probeEnv,
      resolvedLaunchArgs.args,
      cwd,
      { includeUsage: false },
    ).pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () =>
          Effect.fail(new QoderDaemonTimeoutError({ operation: "discovery", timeoutMs })),
      }),
    );
    return {
      slashCommands: discovery.slashCommands,
      skills: discovery.skills,
    };
  },
);

export const makePendingQoderProvider = Effect.fn("QoderProviderStatus.makePending")(function* (
  settings: QoderSettings,
): Effect.fn.Return<ServerProviderDraft> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const brand = resolveQoderBrand(settings.edition);
  const presentation = qoderPresentation(settings.edition);
  const models = qoderModelsFromSettings(settings.customModels);

  if (!settings.enabled) {
    return buildServerProvider({
      presentation,
      enabled: false,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: `${brand.displayName} is disabled in N1 Code settings.`,
      },
    });
  }

  return buildServerProvider({
    presentation,
    enabled: true,
    checkedAt,
    models,
    slashCommands: [COMPACT_SLASH_COMMAND],
    probe: {
      installed: true,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: `Checking ${brand.displayName} CLI availability...`,
    },
  });
});

function mergeAuthWithAccount(
  baseAuth: ServerProviderAuth,
  account: QoderSessionInitializeResult["account"],
): ServerProviderAuth {
  if (account === undefined) return baseAuth;
  const hasIdentity =
    account.userId !== undefined || account.email !== undefined || account.name !== undefined;
  const status =
    baseAuth.status === "authenticated" || hasIdentity ? "authenticated" : baseAuth.status;
  const label = baseAuth.label ?? account.name ?? account.subscriptionType;
  const email = baseAuth.email ?? account.email;
  const type = baseAuth.type ?? account.subscriptionType ?? "qodercli";
  return {
    status,
    ...(type !== undefined ? { type } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(email !== undefined ? { email } : {}),
  };
}

export function withQoderAuthSetup(
  draft: ServerProviderDraft,
  hasApiKeyEnv: boolean,
  hasEditionMismatch = false,
): ServerProviderDraft {
  const canAuthenticate = !hasApiKeyEnv && !hasEditionMismatch && draft.installed;
  return {
    ...draft,
    setup: { canAuthenticate, canInstall: false },
    auth: {
      ...draft.auth,
      canLogout: canAuthenticate,
    },
  };
}

export const checkQoderProviderStatus = Effect.fn("QoderProviderStatus.check")(function* (
  settings: QoderSettings,
  environment: NodeJS.ProcessEnv = process.env,
  cwd?: string,
  compatibility: ProviderCompatibilityLookup = noCompatibilityPolicy,
  options?: { readonly patSource?: QoderPatSource | undefined },
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const brand = resolveQoderBrand(settings.edition);
  const presentation = qoderPresentation(settings.edition);
  const fallbackModels = qoderModelsFromSettings(settings.customModels);
  const probeEnv = providerProbeEnvironment(environment);
  const effectiveConfigDir = resolveQoderEffectiveConfigDir({
    settings,
    environment: probeEnv,
    homeDirectory,
  });
  const editionMismatch = detectQoderEditionBinaryMismatch(settings);
  const authPayload = resolveQoderAuthPayload(settings.edition, probeEnv);
  const hasApiKeyEnv = authPayload.type === "accessToken";
  const finalize = (draft: ServerProviderDraft): ServerProviderDraft => ({
    ...withQoderAuthSetup(draft, hasApiKeyEnv, editionMismatch !== undefined),
    runtimePaths: {
      homePath: effectiveConfigDir,
      shadowHomePath: null,
    },
  });

  if (!settings.enabled) {
    return finalize(
      buildServerProvider({
        presentation,
        enabled: false,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: `${brand.displayName} is disabled in N1 Code settings.`,
        },
      }),
    );
  }

  if (editionMismatch !== undefined) {
    return finalize(
      buildServerProvider({
        presentation,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        slashCommands: [COMPACT_SLASH_COMMAND],
        probe: {
          installed: true,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: formatQoderEditionMismatchMessage(editionMismatch, effectiveConfigDir),
        },
      }),
    );
  }

  const versionResult = yield* runQoderVersionCommand(settings, probeEnv, cwd).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("qoder", VERSION_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const error = versionResult.failure;
    yield* Effect.logWarning("Qoder CLI health check failed.", { errorTag: error._tag });
    const missing = isCommandMissingCause(error);
    return finalize(
      buildServerProvider({
        presentation,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: !missing,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: missing
            ? `${brand.displayName} CLI (\`${brand.defaultBinary}\`) is not installed or not on PATH. Install with \`npm install -g ${brand.npmPackageName}\`.`
            : `Failed to execute ${brand.displayName} CLI health check.`,
        },
      }),
    );
  }

  if (Option.isNone(versionResult.success)) {
    return finalize(
      buildServerProvider({
        presentation,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: true,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: `${brand.displayName} CLI is installed but timed out while running \`${brand.defaultBinary} --version\`.`,
        },
      }),
    );
  }

  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return finalize(
      buildServerProvider({
        presentation,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: true,
          version,
          status: "error",
          auth: { status: "unknown" },
          message: `${brand.displayName} CLI is installed but failed to run.`,
        },
      }),
    );
  }

  if (version === null) {
    return finalize(
      buildServerProvider({
        presentation,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: true,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: `N1 Code could not determine the ${brand.displayName} version. Update ${brand.displayName}, then refresh its status.`,
        },
      }),
    );
  }

  const broken = brokenVersionDetail({
    name: brand.displayName,
    version,
    advisory: yield* compatibility(ProviderDriverKind.make("qoder"), version),
  });
  if (broken !== undefined) {
    return finalize(
      buildServerProvider({
        presentation,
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

  const resolvedLaunchArgs = resolveQoderLaunchArgs(settings.launchArgs);
  if (!resolvedLaunchArgs.ok) {
    return finalize(
      buildServerProvider({
        presentation,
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

  // Check authentication: PAT env takes precedence; otherwise inspect `status -o json`.
  const statusProbe =
    authPayload.type === "accessToken"
      ? undefined
      : yield* runQoderStatusCommand(settings, probeEnv, cwd).pipe(
          Effect.timeoutOption(
            resolveProviderProbeTimeoutMs("qoder", AUTH_PROBE_TIMEOUT_MS, environment),
          ),
          Effect.result,
        );
  const parsedStatus =
    statusProbe !== undefined &&
    Result.isSuccess(statusProbe) &&
    Option.isSome(statusProbe.success) &&
    statusProbe.success.value.code === 0
      ? parseQoderStatusJson(statusProbe.success.value.stdout)
      : undefined;

  let auth: ServerProviderAuth;
  if (authPayload.type === "accessToken") {
    const patLabel =
      options?.patSource === "host-env"
        ? `Host env (${brand.accessTokenEnv})`
        : options?.patSource === "instance-env"
          ? `Instance env (${brand.accessTokenEnv})`
          : "Personal Access Token";
    auth = {
      status: "authenticated",
      type: "accessToken",
      label: patLabel,
    };
  } else if (parsedStatus !== undefined) {
    if (!parsedStatus.loggedIn) {
      return finalize(
        buildServerProvider({
          presentation,
          enabled: true,
          checkedAt,
          models: fallbackModels,
          slashCommands: [COMPACT_SLASH_COMMAND],
          probe: {
            installed: true,
            version,
            status: "warning",
            auth: { status: "unauthenticated", type: "qodercli" },
            message: `${brand.displayName} CLI is not signed in. Run \`${brand.defaultBinary} login\` or configure ${brand.accessTokenEnv} in N1 Code settings.`,
          },
        }),
      );
    }
    const authType = parsedStatus.userType ?? parsedStatus.loginMethod ?? "qodercli";
    const authLabel = parsedStatus.username ?? parsedStatus.userType;
    auth = {
      status: "authenticated",
      type: authType,
      ...(authLabel !== undefined ? { label: authLabel } : {}),
      ...(parsedStatus.email !== undefined ? { email: parsedStatus.email } : {}),
    };
  } else {
    auth = { status: "unknown" };
  }

  // Run lightweight daemon probe for rich model metadata, slash commands, and skills.
  const discoveryTimeoutMs = resolveProviderProbeTimeoutMs(
    "qoder",
    QODER_DAEMON_DISCOVERY_TIMEOUT_MS,
    environment,
  );
  const discoveryExit = yield* discoverQoderViaDaemon(
    settings,
    probeEnv,
    resolvedLaunchArgs.args,
    cwd,
  ).pipe(Effect.timeoutOption(discoveryTimeoutMs), Effect.exit);

  if (Exit.isSuccess(discoveryExit) && Option.isSome(discoveryExit.value)) {
    const discovery = discoveryExit.value.value;
    const enrichedAuth = mergeAuthWithAccount(auth, discovery.initialized.account);
    const models = qoderModelsFromSettings(settings.customModels, discovery.models);
    return finalize(
      buildServerProvider({
        presentation,
        enabled: true,
        checkedAt,
        models,
        slashCommands: discovery.slashCommands,
        skills: discovery.skills,
        probe: {
          installed: true,
          version,
          status: "ready",
          auth: enrichedAuth,
          ...(discovery.usageLimits !== undefined ? { usageLimits: discovery.usageLimits } : {}),
        },
      }),
    );
  }

  if (Exit.isFailure(discoveryExit)) {
    const failure = Cause.findErrorOption(discoveryExit.cause);
    yield* Effect.logWarning(
      "Qoder daemon discovery probe failed; falling back to --list-models.",
      {
        errorTag: causeErrorTag(discoveryExit.cause),
        ...(Option.isSome(failure) ? { operation: failure.value.operation } : {}),
      },
    );
  }

  // Fallback to `<bin> --list-models` when daemon probe fails or times out.
  const listModelsResult = yield* runQoderListModelsCommand(settings, probeEnv, cwd).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("qoder", LIST_MODELS_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );
  const listedModels =
    Result.isSuccess(listModelsResult) &&
    Option.isSome(listModelsResult.success) &&
    listModelsResult.success.value.code === 0
      ? parseQoderListModelsOutput(listModelsResult.success.value.stdout)
      : [];

  const models = qoderModelsFromSettings(settings.customModels, listedModels);
  if (auth.status === "authenticated" || listedModels.length > 0) {
    return finalize(
      buildServerProvider({
        presentation,
        enabled: true,
        checkedAt,
        models,
        slashCommands: [COMPACT_SLASH_COMMAND],
        probe: {
          installed: true,
          version,
          status: "ready",
          auth,
          ...(listedModels.length === 0
            ? {
                message: `${brand.displayName} is available, but N1 Code could not refresh its model catalog. The live session will retry startup.`,
              }
            : {}),
        },
      }),
    );
  }

  return finalize(
    buildServerProvider({
      presentation,
      enabled: true,
      checkedAt,
      models: fallbackModels,
      slashCommands: [COMPACT_SLASH_COMMAND],
      probe: {
        installed: true,
        version,
        status: "warning",
        auth,
        message: `N1 Code could not verify ${brand.displayName} sign-in or model catalog. Run \`${brand.defaultBinary} login\` and refresh status.`,
      },
    }),
  );
});

export const enrichQoderSnapshot = (input: {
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
      Effect.logWarning("Qoder version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.asVoid,
  );
};
