import {
  ProviderDriverKind,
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
import * as ProviderLatestVersions from "@n1code/provider-core/server/ProviderLatestVersions";
import {
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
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
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  ZCODE_BIGMODEL_API_KEY_ENV_VAR,
  ZCODE_DEFAULT_BINARY,
  ZCODE_ZAI_API_KEY_ENV_VAR,
  resolveZcodeLaunchArgs,
  type ZcodeSettings,
} from "../settings.ts";
import {
  makeZcodeAppServerClient,
  mergeZcodeLaunchEnvironment,
  readZcodeLocalAuthContext,
  resolveZcodeLaunchTarget,
  type ZcodeLaunchTarget,
  type ZcodeLocalAuthContext,
} from "./appServerClient.ts";
import {
  ZCODE_SUPPORTED_RUNTIME_MODES,
  makeZcodeWorkspaceRef,
  mergeZcodeSlashCommands,
  parseZcodeAvailableModels,
  parseZcodeCommandsListJson,
  parseZcodeSkillsListJson,
  zcodeModelsFromSettings,
  type ZcodeSessionSnapshot,
} from "./protocol.ts";
import { probeZcodeUsageLimits } from "./usageLimits.ts";

const ZCODE_DRIVER_KIND = ProviderDriverKind.make("zcode");
const VERSION_PROBE_TIMEOUT_MS = 10_000;
const APP_SERVER_DISCOVERY_TIMEOUT_MS = 15_000;
const CLI_CATALOG_PROBE_TIMEOUT_MS = 5_000;

export const ZCODE_PRESENTATION: ServerProviderPresentation = {
  displayName: "ZCode",
  showInteractionModeToggle: true,
  reportsContextWindow: true,
  supportsConversationRollback: false,
  supportedRuntimeModes: ZCODE_SUPPORTED_RUNTIME_MODES,
};

export const runZcodeCliCommand = Effect.fn("ZcodeProviderStatus.runCliCommand")(function* (
  launchTarget: ZcodeLaunchTarget,
  cliArgs: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const effectiveEnv = mergeZcodeLaunchEnvironment(environment, launchTarget);
  const spawnCommand = yield* resolveSpawnCommand(
    launchTarget.command,
    [...launchTarget.prefixArgs, ...cliArgs],
    { env: effectiveEnv },
  );
  return yield* spawnAndCollect(
    launchTarget.binaryPath,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: effectiveEnv,
      extendEnv: false,
      shell: spawnCommand.shell,
      ...(cwd === undefined ? {} : { cwd }),
    }),
  );
});

export interface ZcodeAppServerDiscoveryResult {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly snapshot: ZcodeSessionSnapshot;
}

export const discoverZcodeViaAppServer = Effect.fn("ZcodeProviderStatus.discoverViaAppServer")(
  function* (input: {
    readonly settings: ZcodeSettings;
    readonly environment: NodeJS.ProcessEnv;
    readonly cwd: string;
    readonly homeDirectory: string;
    readonly timeoutMs: number;
  }) {
    const client = yield* makeZcodeAppServerClient({
      settings: input.settings,
      env: input.environment,
      cwd: input.cwd,
      homeDirectory: input.homeDirectory,
      requestTimeoutMs: input.timeoutMs,
      syncAccountConfig: true,
    });

    const workspace = makeZcodeWorkspaceRef(input.cwd);
    const presentationResult = yield* client
      .readWorkspacePresentation(workspace, Math.min(input.timeoutMs, 5_000))
      .pipe(Effect.result);
    const presentationCommands = Result.isSuccess(presentationResult)
      ? presentationResult.success.slashCommands
      : [];

    // Use `persistence: "deferred"` so read-only discovery never writes a SQLite row.
    const snapshot = yield* client.createSession(
      {
        workspace,
        persistence: "deferred",
        titleGenerationEnabled: false,
      },
      input.timeoutMs,
    );

    const models = parseZcodeAvailableModels(
      snapshot.settings.model.available,
      snapshot.settings.model.current?.modelId,
    );
    const slashCommands = mergeZcodeSlashCommands(presentationCommands, snapshot.slashCommands);

    yield* client.closeSession(snapshot.session.sessionId, "deferred", 1_500).pipe(Effect.ignore);
    yield* client.shutdown(1_500);

    return {
      models,
      slashCommands,
      snapshot,
    } satisfies ZcodeAppServerDiscoveryResult;
  },
  Effect.scoped,
);

export interface ZcodeDiscoveredCommandsAndSkills {
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
}

/**
 * Discovers workspace-scoped ZCode slash commands and skills via read-only CLI subcommands
 * (`commands list --json` & `skills list --json`). Non-fatal on individual command failures.
 */
export const discoverZcodeCommandsForCwd = Effect.fn("ZcodeProviderStatus.discoverCommandsForCwd")(
  function* (
    settings: Pick<ZcodeSettings, "binaryPath">,
    environment: NodeJS.ProcessEnv,
    cwd: string,
    homeDirectory?: string,
  ): Effect.fn.Return<
    ZcodeDiscoveredCommandsAndSkills,
    never,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  > {
    const probeEnv = providerProbeEnvironment(environment);
    const launchTarget = yield* resolveZcodeLaunchTarget(settings, probeEnv, homeDirectory);
    const timeoutMs = resolveProviderProbeTimeoutMs(
      "zcode",
      CLI_CATALOG_PROBE_TIMEOUT_MS,
      environment,
    );

    const [commandsResult, skillsResult] = yield* Effect.all(
      [
        runZcodeCliCommand(
          launchTarget,
          ["commands", "list", "--json", "--cwd", cwd],
          probeEnv,
          cwd,
        ).pipe(Effect.timeoutOption(timeoutMs), Effect.result),
        runZcodeCliCommand(
          launchTarget,
          ["skills", "list", "--json", "--cwd", cwd],
          probeEnv,
          cwd,
        ).pipe(Effect.timeoutOption(timeoutMs), Effect.result),
      ],
      { concurrency: "unbounded" },
    );

    const slashCommands =
      Result.isSuccess(commandsResult) &&
      Option.isSome(commandsResult.success) &&
      commandsResult.success.value.code === 0
        ? parseZcodeCommandsListJson(commandsResult.success.value.stdout)
        : [];
    const skills =
      Result.isSuccess(skillsResult) &&
      Option.isSome(skillsResult.success) &&
      skillsResult.success.value.code === 0
        ? parseZcodeSkillsListJson(skillsResult.success.value.stdout)
        : [];

    return {
      slashCommands: mergeZcodeSlashCommands(slashCommands),
      skills,
    };
  },
);

export function resolveZcodeAuthFromContext(context: ZcodeLocalAuthContext): ServerProviderAuth {
  if (context.hasBigModelEnvKey) {
    return {
      status: "authenticated",
      type: "apiKey",
      label: "BigModel API key",
    };
  }
  if (context.hasZaiEnvKey) {
    return {
      status: "authenticated",
      type: "apiKey",
      label: "Z.ai API key",
    };
  }
  const firstManual = context.manualProviders[0];
  if (firstManual !== undefined) {
    return {
      status: "authenticated",
      type: "apiKey",
      label: firstManual.domain === "zai" ? "Z.ai API key" : "BigModel API key",
    };
  }
  if (context.hasOAuthCredentials) {
    return {
      status: "authenticated",
      type: "oauth",
      label: context.domain === "zai" ? "Z.ai account" : "BigModel account",
    };
  }
  return { status: "unauthenticated", type: "oauth" };
}

export const makePendingZcodeProvider = Effect.fn("ZcodeProviderStatus.makePending")(function* (
  settings: ZcodeSettings,
): Effect.fn.Return<ServerProviderDraft> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const models = zcodeModelsFromSettings(settings.customModels);

  if (!settings.enabled) {
    return buildServerProvider({
      driver: ZCODE_DRIVER_KIND,
      presentation: ZCODE_PRESENTATION,
      enabled: false,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "ZCode is disabled in N1 Code settings.",
      },
    });
  }

  return buildServerProvider({
    driver: ZCODE_DRIVER_KIND,
    presentation: ZCODE_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    slashCommands: [COMPACT_SLASH_COMMAND],
    probe: {
      installed: true,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Checking ZCode CLI availability...",
    },
  });
});

export const checkZcodeProviderStatus = Effect.fn("ZcodeProviderStatus.check")(function* (
  settings: ZcodeSettings,
  environment: NodeJS.ProcessEnv = process.env,
  cwd?: string,
  compatibility: ProviderCompatibilityLookup = noCompatibilityPolicy,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fallbackModels = zcodeModelsFromSettings(settings.customModels);

  if (!settings.enabled) {
    return buildServerProvider({
      driver: ZCODE_DRIVER_KIND,
      presentation: ZCODE_PRESENTATION,
      enabled: false,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "ZCode is disabled in N1 Code settings.",
      },
    });
  }

  const probeEnv = providerProbeEnvironment(environment);
  const homeDirectory =
    environment.HOME?.trim() ||
    environment.USERPROFILE?.trim() ||
    (yield* HostProcess.HomeDirectory);
  const launchTarget = yield* resolveZcodeLaunchTarget(settings, probeEnv, homeDirectory);

  const versionResult = yield* runZcodeCliCommand(launchTarget, ["--version"], probeEnv, cwd).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("zcode", VERSION_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const error = versionResult.failure;
    yield* Effect.logWarning("ZCode CLI health check failed.", { errorTag: error._tag });
    const missing = isCommandMissingCause(error);
    return buildServerProvider({
      driver: ZCODE_DRIVER_KIND,
      presentation: ZCODE_PRESENTATION,
      enabled: true,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: !missing,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: missing
          ? `ZCode CLI (\`${ZCODE_DEFAULT_BINARY}\`) is not installed or not on PATH. Install ZCode Desktop or add \`${ZCODE_DEFAULT_BINARY}\` to PATH.`
          : "Failed to execute ZCode CLI health check.",
      },
    });
  }

  if (Option.isNone(versionResult.success)) {
    return buildServerProvider({
      driver: ZCODE_DRIVER_KIND,
      presentation: ZCODE_PRESENTATION,
      enabled: true,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: `ZCode CLI is installed but timed out while running \`${ZCODE_DEFAULT_BINARY} --version\`.`,
      },
    });
  }

  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return buildServerProvider({
      driver: ZCODE_DRIVER_KIND,
      presentation: ZCODE_PRESENTATION,
      enabled: true,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: "ZCode CLI is installed but failed to run.",
      },
    });
  }

  if (version !== null) {
    const broken = brokenVersionDetail({
      name: "ZCode",
      version,
      advisory: yield* compatibility(ZCODE_DRIVER_KIND, version),
    });
    if (broken !== undefined) {
      return buildServerProvider({
        driver: ZCODE_DRIVER_KIND,
        presentation: ZCODE_PRESENTATION,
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

  const resolvedLaunchArgs = resolveZcodeLaunchArgs(settings.launchArgs);
  if (!resolvedLaunchArgs.ok) {
    return buildServerProvider({
      driver: ZCODE_DRIVER_KIND,
      presentation: ZCODE_PRESENTATION,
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

  const authContext = yield* readZcodeLocalAuthContext({
    dataBaseDir: launchTarget.dataBaseDir,
    environment: mergeZcodeLaunchEnvironment(probeEnv, launchTarget),
    builtinConfigPath: launchTarget.builtinConfigPath,
    personalConfigPath: launchTarget.personalConfigPath,
  });
  const baseAuth = resolveZcodeAuthFromContext(authContext);
  const effectiveCwd = cwd ?? (yield* HostProcess.WorkingDirectory);

  const discoveryTimeoutMs = resolveProviderProbeTimeoutMs(
    "zcode",
    APP_SERVER_DISCOVERY_TIMEOUT_MS,
    environment,
  );
  const catalogTimeoutMs = resolveProviderProbeTimeoutMs(
    "zcode",
    CLI_CATALOG_PROBE_TIMEOUT_MS,
    environment,
  );

  // Run app-server model discovery, CLI commands/skills discovery, and live quota probe in parallel.
  const [discoveryExit, cliCommandsResult, cliSkillsResult, usageLimits] = yield* Effect.all(
    [
      discoverZcodeViaAppServer({
        settings,
        environment: probeEnv,
        cwd: effectiveCwd,
        homeDirectory,
        timeoutMs: discoveryTimeoutMs,
      }).pipe(Effect.timeoutOption(discoveryTimeoutMs), Effect.exit),
      runZcodeCliCommand(
        launchTarget,
        ["commands", "list", "--json", "--cwd", effectiveCwd],
        probeEnv,
        effectiveCwd,
      ).pipe(Effect.timeoutOption(catalogTimeoutMs), Effect.result),
      runZcodeCliCommand(
        launchTarget,
        ["skills", "list", "--json", "--cwd", effectiveCwd],
        probeEnv,
        effectiveCwd,
      ).pipe(Effect.timeoutOption(catalogTimeoutMs), Effect.result),
      probeZcodeUsageLimits({
        environment: probeEnv,
        homeDirectory,
        version,
        personalConfigPath: launchTarget.personalConfigPath,
      }),
    ],
    { concurrency: "unbounded" },
  );

  const cliSlashCommands =
    Result.isSuccess(cliCommandsResult) &&
    Option.isSome(cliCommandsResult.success) &&
    cliCommandsResult.success.value.code === 0
      ? parseZcodeCommandsListJson(cliCommandsResult.success.value.stdout)
      : [];
  const skills =
    Result.isSuccess(cliSkillsResult) &&
    Option.isSome(cliSkillsResult.success) &&
    cliSkillsResult.success.value.code === 0
      ? parseZcodeSkillsListJson(cliSkillsResult.success.value.stdout)
      : [];

  if (Exit.isSuccess(discoveryExit) && Option.isSome(discoveryExit.value)) {
    const discovery = discoveryExit.value.value;
    const models = zcodeModelsFromSettings(settings.customModels, discovery.models);
    const slashCommands = mergeZcodeSlashCommands(discovery.slashCommands, cliSlashCommands);
    const effectiveAuth: ServerProviderAuth =
      baseAuth.status === "unauthenticated" && discovery.models.length > 0
        ? { status: "authenticated", type: "oauth", label: "ZCode account" }
        : baseAuth;

    if (effectiveAuth.status === "unauthenticated") {
      return buildServerProvider({
        driver: ZCODE_DRIVER_KIND,
        presentation: ZCODE_PRESENTATION,
        enabled: true,
        checkedAt,
        models,
        slashCommands,
        skills,
        probe: {
          installed: true,
          version,
          status: "warning",
          auth: effectiveAuth,
          message: `ZCode is not signed in. Run \`${ZCODE_DEFAULT_BINARY} login\` or configure ${ZCODE_BIGMODEL_API_KEY_ENV_VAR} / ${ZCODE_ZAI_API_KEY_ENV_VAR} in N1 Code settings.`,
          ...(usageLimits !== undefined ? { usageLimits } : {}),
        },
      });
    }

    return buildServerProvider({
      driver: ZCODE_DRIVER_KIND,
      presentation: ZCODE_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      slashCommands,
      skills,
      probe: {
        installed: true,
        version,
        status: "ready",
        auth: effectiveAuth,
        ...(usageLimits !== undefined ? { usageLimits } : {}),
      },
    });
  }

  if (Exit.isFailure(discoveryExit)) {
    const failure = Cause.findErrorOption(discoveryExit.cause);
    yield* Effect.logWarning("ZCode app-server discovery probe failed.", {
      errorTag: causeErrorTag(discoveryExit.cause),
      ...(Option.isSome(failure) ? { operation: failure.value.operation } : {}),
    });
  }

  const slashCommands = mergeZcodeSlashCommands(cliSlashCommands);
  if (baseAuth.status === "authenticated") {
    return buildServerProvider({
      driver: ZCODE_DRIVER_KIND,
      presentation: ZCODE_PRESENTATION,
      enabled: true,
      checkedAt,
      models: fallbackModels,
      slashCommands,
      skills,
      probe: {
        installed: true,
        version,
        status: "ready",
        auth: baseAuth,
        message:
          "ZCode is available, but N1 Code could not refresh its live model catalog. The live session will retry startup.",
        ...(usageLimits !== undefined ? { usageLimits } : {}),
      },
    });
  }

  return buildServerProvider({
    driver: ZCODE_DRIVER_KIND,
    presentation: ZCODE_PRESENTATION,
    enabled: true,
    checkedAt,
    models: fallbackModels,
    slashCommands,
    skills,
    probe: {
      installed: true,
      version,
      status: "warning",
      auth: baseAuth,
      message: `ZCode is not signed in. Run \`${ZCODE_DEFAULT_BINARY} login\` or configure ${ZCODE_BIGMODEL_API_KEY_ENV_VAR} / ${ZCODE_ZAI_API_KEY_ENV_VAR} in N1 Code settings.`,
      ...(usageLimits !== undefined ? { usageLimits } : {}),
    },
  });
});

export const enrichZcodeSnapshot = (input: {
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
      Effect.logWarning("ZCode version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.asVoid,
  );
};
