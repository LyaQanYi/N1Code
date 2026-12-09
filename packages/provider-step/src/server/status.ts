import {
  ProviderDriverKind,
  type CustomModelSetting,
  type ServerProvider,
  type ServerProviderAuth,
  type ServerProviderModel,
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
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
  type ServerProviderDraft,
} from "@n1code/provider-core/server/snapshotProbe";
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
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  STEP_API_KEY_ENV_VAR,
  STEP_DEFAULT_BINARY,
  STEP_DEFAULT_MODEL,
  resolveStepLaunchArgs,
  type StepSettings,
} from "../settings.ts";
import {
  parseStepDiscoveredCommands,
  withStepBuiltinSlashCommands,
  type StepDiscoveredCommands,
} from "./commands.ts";
import { EMPTY_STEP_MODEL_CAPABILITIES, stepModelCapabilities } from "./modelCapabilities.ts";
import {
  makeStepRpcConnection,
  mergeStepLaunchEnvironment,
  resolveStepLaunchTarget,
  StepRpcError,
  stepRecordField,
  stepRecordString,
  type StepLaunchTarget,
} from "./rpc.ts";
import { probeStepUsageLimits } from "./usageLimits.ts";

const STEP_DRIVER_KIND = ProviderDriverKind.make("step");

export const STEP_PRESENTATION = {
  displayName: "Step Code",
  showInteractionModeToggle: true,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
  reportsContextWindow: true,
} as const;

const VERSION_PROBE_TIMEOUT_MS = 10_000;
const AUTH_PROBE_TIMEOUT_MS = 10_000;
const STEP_RPC_DISCOVERY_TIMEOUT_MS = 25_000;

const STEP_FALLBACK_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: STEP_DEFAULT_MODEL,
    name: "step-5",
    subProvider: "step",
    isCustom: false,
    capabilities: EMPTY_STEP_MODEL_CAPABILITIES,
  },
];

const decodeStepAuthCheck = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.optional(Schema.String),
      provider: Schema.optional(Schema.String),
      authType: Schema.optional(Schema.String),
      reason: Schema.optional(Schema.String),
    }),
  ),
);

export function stepModelsFromSettings(
  customModels: ReadonlyArray<CustomModelSetting> | undefined,
  discovered: ReadonlyArray<ServerProviderModel> = [],
): ReadonlyArray<ServerProviderModel> {
  const base = discovered.length > 0 ? discovered : STEP_FALLBACK_MODELS;
  return providerModelsFromSettings(base, customModels ?? [], EMPTY_STEP_MODEL_CAPABILITIES);
}

export function parseStepDiscoveredModels(
  data: unknown,
  state: unknown,
): Result.Result<ReadonlyArray<ServerProviderModel>, StepRpcError> {
  const models = stepRecordField(data, "models");
  if (!Array.isArray(models)) {
    return Result.fail(
      new StepRpcError({ operation: "get_available_models", detail: "Invalid model inventory" }),
    );
  }
  const activeModel = stepRecordField(state, "model");
  const activeProvider = stepRecordString(activeModel, "provider");
  const activeModelId = stepRecordString(activeModel, "id");
  const defaultThinkingLevel = stepRecordString(state, "thinkingLevel");

  const seen = new Set<string>();
  const parsed: Array<ServerProviderModel> = [];
  for (const model of models) {
    const provider = stepRecordString(model, "provider");
    const id = stepRecordString(model, "id");
    if (provider === undefined || id === undefined || provider.trim() === "" || id.trim() === "") {
      continue;
    }
    const slug = `${provider}/${id}`;
    if (seen.has(slug)) continue;
    seen.add(slug);
    parsed.push({
      slug,
      name: stepRecordString(model, "name") ?? id,
      subProvider: provider,
      isCustom: false,
      capabilities: stepModelCapabilities(
        model,
        provider === activeProvider && id === activeModelId ? defaultThinkingLevel : "high",
      ),
    });
  }

  // Place default / flagship step-5 model first when present.
  parsed.sort((a, b) => {
    const score = (slug: string) => {
      if (slug === STEP_DEFAULT_MODEL) return 0;
      if (slug === "step/step-5-preview") return 1;
      if (slug === "step/step-3.7-flash") return 2;
      if (slug.startsWith("step/")) return 3;
      return 4;
    };
    const diff = score(a.slug) - score(b.slug);
    return diff !== 0 ? diff : a.slug.localeCompare(b.slug);
  });

  return Result.succeed(parsed);
}

export const runStepCliCommand = Effect.fn("StepProviderStatus.runCliCommand")(function* (
  target: StepLaunchTarget,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const env = mergeStepLaunchEnvironment(environment, target.envOverrides);
  const spawnCommand = yield* resolveSpawnCommand(target.command, [...target.prefixArgs, ...args], {
    env,
  });
  return yield* spawnAndCollect(
    target.command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      ...(cwd === undefined ? {} : { cwd }),
      env,
      extendEnv: false,
      shell: spawnCommand.shell,
    }),
  );
});

export function parseStepAuthCheckOutput(
  stdout: string,
  hasApiKeyEnv: boolean,
): ServerProviderAuth {
  if (hasApiKeyEnv) {
    return { status: "authenticated", type: "apiKey", label: "Step API key" };
  }
  const decoded = decodeStepAuthCheck(stdout.trim());
  if (Option.isNone(decoded)) {
    return { status: "unknown" };
  }
  const payload = decoded.value;
  if (payload.status === "ready") {
    if (payload.authType === "api_key") {
      return { status: "authenticated", type: "apiKey", label: "Step API key" };
    }
    return { status: "authenticated", type: "oauth", label: "Step account" };
  }
  if (payload.status === "missing" || payload.status === "unauthenticated") {
    return { status: "unauthenticated", type: "oauth" };
  }
  return { status: "unknown" };
}

export interface StepRpcDiscovery extends StepDiscoveredCommands {
  readonly models: ReadonlyArray<ServerProviderModel>;
}

const discoverStepViaRpc = Effect.fn("StepProviderStatus.discoverViaRpc")(function* (
  target: StepLaunchTarget,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  timeoutMs: number,
  cwd?: string,
) {
  const env = mergeStepLaunchEnvironment(environment, {
    ...target.envOverrides,
    STEPCODE_DISABLE_PI_SERVICES: "1",
  });
  const connection = yield* makeStepRpcConnection({
    command: target.command,
    args: [
      ...target.prefixArgs,
      "--mode",
      "rpc",
      "--no-session",
      "--no-update-check",
      ...launchArgs,
    ],
    cwd,
    env,
  });
  yield* Stream.fromQueue(connection.events).pipe(
    Stream.runDrain,
    Effect.ignore,
    Effect.forkScoped,
  );
  const stateData = yield* connection.request({ type: "get_state" }, timeoutMs);
  const modelsData = yield* connection.request({ type: "get_available_models" }, timeoutMs);
  const commandsData = yield* connection
    .request({ type: "get_commands" }, timeoutMs)
    .pipe(Effect.orElseSucceed(() => undefined));
  const models = yield* Effect.fromResult(parseStepDiscoveredModels(modelsData, stateData));
  const discoveredCommands = parseStepDiscoveredCommands(commandsData);
  return {
    models,
    slashCommands: withStepBuiltinSlashCommands(discoveredCommands.slashCommands),
    skills: discoveredCommands.skills,
  } satisfies StepRpcDiscovery;
}, Effect.scoped);

export const makePendingStepProvider = Effect.fn("StepProviderStatus.makePending")(function* (
  settings: StepSettings,
): Effect.fn.Return<ServerProviderDraft> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const models = stepModelsFromSettings(settings.customModels);

  if (!settings.enabled) {
    return buildServerProvider({
      driver: STEP_DRIVER_KIND,
      presentation: STEP_PRESENTATION,
      enabled: false,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Step Code is disabled in N1 Code settings.",
      },
    });
  }

  return buildServerProvider({
    driver: STEP_DRIVER_KIND,
    presentation: STEP_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    slashCommands: withStepBuiltinSlashCommands([]),
    probe: {
      installed: true,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Checking Step Code CLI availability...",
    },
  });
});

export function withStepAuthSetup(
  draft: ServerProviderDraft,
  hasApiKeyEnv: boolean,
): ServerProviderDraft {
  const canAuthenticate = !hasApiKeyEnv && draft.installed;
  return {
    ...draft,
    setup: { canAuthenticate, canInstall: false },
    auth: {
      ...draft.auth,
      canLogout: canAuthenticate,
    },
  };
}

export const checkStepProviderStatus = Effect.fn("StepProviderStatus.check")(function* (
  settings: StepSettings,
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
  const fallbackModels = stepModelsFromSettings(settings.customModels);
  const probeEnv = providerProbeEnvironment(environment);
  const hasApiKeyEnv = Boolean(probeEnv[STEP_API_KEY_ENV_VAR]?.trim());
  const finalize = (draft: ServerProviderDraft) => withStepAuthSetup(draft, hasApiKeyEnv);

  if (!settings.enabled) {
    return finalize(
      buildServerProvider({
        driver: STEP_DRIVER_KIND,
        presentation: STEP_PRESENTATION,
        enabled: false,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: "Step Code is disabled in N1 Code settings.",
        },
      }),
    );
  }

  const target = yield* resolveStepLaunchTarget(settings, probeEnv);

  const versionTimeoutMs = resolveProviderProbeTimeoutMs(
    "step",
    VERSION_PROBE_TIMEOUT_MS,
    environment,
  );
  const versionResult = yield* runStepCliCommand(target, ["--version"], probeEnv, cwd).pipe(
    Effect.timeoutOption(versionTimeoutMs),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const error = versionResult.failure;
    yield* Effect.logWarning("Step Code CLI health check failed.", { errorTag: error._tag });
    const missing = isCommandMissingCause(error);
    return finalize(
      buildServerProvider({
        driver: STEP_DRIVER_KIND,
        presentation: STEP_PRESENTATION,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: !missing,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: missing
            ? `Step Code CLI (\`${STEP_DEFAULT_BINARY}\`) is not installed or not on PATH. Install StepCode Desktop or add \`${STEP_DEFAULT_BINARY}\` to PATH.`
            : "Failed to execute Step Code CLI health check.",
        },
      }),
    );
  }

  if (Option.isNone(versionResult.success)) {
    return finalize(
      buildServerProvider({
        driver: STEP_DRIVER_KIND,
        presentation: STEP_PRESENTATION,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: true,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: `Step Code CLI is installed but timed out while running \`${STEP_DEFAULT_BINARY} --version\`.`,
        },
      }),
    );
  }

  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return finalize(
      buildServerProvider({
        driver: STEP_DRIVER_KIND,
        presentation: STEP_PRESENTATION,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: true,
          version,
          status: "error",
          auth: { status: "unknown" },
          message: "Step Code CLI is installed but failed to run.",
        },
      }),
    );
  }

  if (version !== null) {
    const broken = brokenVersionDetail({
      name: "Step Code",
      version,
      advisory: yield* compatibility(STEP_DRIVER_KIND, version),
    });
    if (broken !== undefined) {
      return finalize(
        buildServerProvider({
          driver: STEP_DRIVER_KIND,
          presentation: STEP_PRESENTATION,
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
  }

  const resolvedLaunchArgs = resolveStepLaunchArgs(settings.launchArgs);
  if (!resolvedLaunchArgs.ok) {
    return finalize(
      buildServerProvider({
        driver: STEP_DRIVER_KIND,
        presentation: STEP_PRESENTATION,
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

  const discoveryTimeoutMs = resolveProviderProbeTimeoutMs(
    "step",
    STEP_RPC_DISCOVERY_TIMEOUT_MS,
    environment,
  );
  const authTimeoutMs = resolveProviderProbeTimeoutMs("step", AUTH_PROBE_TIMEOUT_MS, environment);

  const [authResult, discoveryExit, usageLimits] = yield* Effect.all(
    [
      runStepCliCommand(
        target,
        ["auth", "check", "--provider", "step", "--json"],
        probeEnv,
        cwd,
      ).pipe(Effect.timeoutOption(authTimeoutMs), Effect.result),
      discoverStepViaRpc(target, probeEnv, resolvedLaunchArgs.args, discoveryTimeoutMs, cwd).pipe(
        Effect.timeoutOption(discoveryTimeoutMs),
        Effect.exit,
      ),
      probeStepUsageLimits(probeEnv),
    ],
    { concurrency: "unbounded" },
  );

  const auth: ServerProviderAuth =
    Result.isSuccess(authResult) && Option.isSome(authResult.success)
      ? parseStepAuthCheckOutput(authResult.success.value.stdout, hasApiKeyEnv)
      : hasApiKeyEnv
        ? { status: "authenticated", type: "apiKey", label: "Step API key" }
        : { status: "unknown" };

  if (Exit.isSuccess(discoveryExit) && Option.isSome(discoveryExit.value)) {
    const discovery = discoveryExit.value.value;
    const models = stepModelsFromSettings(settings.customModels, discovery.models);
    const effectiveAuth: ServerProviderAuth =
      auth.status === "unknown" && discovery.models.length > 0
        ? { status: "authenticated", type: "oauth", label: "Step account" }
        : auth;

    if (effectiveAuth.status === "unauthenticated") {
      return finalize(
        buildServerProvider({
          driver: STEP_DRIVER_KIND,
          presentation: STEP_PRESENTATION,
          enabled: true,
          checkedAt,
          models,
          slashCommands: discovery.slashCommands,
          skills: discovery.skills,
          probe: {
            installed: true,
            version,
            status: "warning",
            auth: effectiveAuth,
            message: `Step Code is not signed in. Run \`${STEP_DEFAULT_BINARY} login\` or configure ${STEP_API_KEY_ENV_VAR} in N1 Code settings.`,
            ...(usageLimits !== undefined ? { usageLimits } : {}),
          },
        }),
      );
    }

    return finalize(
      buildServerProvider({
        driver: STEP_DRIVER_KIND,
        presentation: STEP_PRESENTATION,
        enabled: true,
        checkedAt,
        models,
        slashCommands: discovery.slashCommands,
        skills: discovery.skills,
        probe: {
          installed: true,
          version,
          status: "ready",
          auth: effectiveAuth,
          ...(usageLimits !== undefined ? { usageLimits } : {}),
        },
      }),
    );
  }

  if (Exit.isFailure(discoveryExit)) {
    const failure = Cause.findErrorOption(discoveryExit.cause);
    yield* Effect.logWarning("Step Code RPC discovery probe failed.", {
      errorTag: causeErrorTag(discoveryExit.cause),
      ...(Option.isSome(failure) && "operation" in failure.value
        ? { operation: failure.value.operation }
        : {}),
    });
  }

  if (auth.status === "authenticated") {
    return finalize(
      buildServerProvider({
        driver: STEP_DRIVER_KIND,
        presentation: STEP_PRESENTATION,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        slashCommands: withStepBuiltinSlashCommands([]),
        probe: {
          installed: true,
          version,
          status: "ready",
          auth,
          message:
            "Step Code is available, but N1 Code could not refresh its live model catalog. The live session will retry startup.",
          ...(usageLimits !== undefined ? { usageLimits } : {}),
        },
      }),
    );
  }

  return finalize(
    buildServerProvider({
      driver: STEP_DRIVER_KIND,
      presentation: STEP_PRESENTATION,
      enabled: true,
      checkedAt,
      models: fallbackModels,
      slashCommands: withStepBuiltinSlashCommands([]),
      probe: {
        installed: true,
        version,
        status: "warning",
        auth,
        message: `Step Code is not signed in. Run \`${STEP_DEFAULT_BINARY} login\` or configure ${STEP_API_KEY_ENV_VAR} in N1 Code settings.`,
        ...(usageLimits !== undefined ? { usageLimits } : {}),
      },
    }),
  );
});

export const discoverStepCommandsForCwd = Effect.fn("StepProviderStatus.discoverCommandsForCwd")(
  function* (
    settings: StepSettings,
    environment: NodeJS.ProcessEnv,
    workspaceCwd: string,
  ): Effect.fn.Return<
    StepDiscoveredCommands,
    never,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  > {
    const resolvedLaunchArgs = resolveStepLaunchArgs(settings.launchArgs);
    if (!resolvedLaunchArgs.ok) {
      return { slashCommands: withStepBuiltinSlashCommands([]), skills: [] };
    }
    const probeEnv = providerProbeEnvironment(environment);
    const target = yield* resolveStepLaunchTarget(settings, probeEnv);
    const timeoutMs = resolveProviderProbeTimeoutMs("step", DEFAULT_TIMEOUT_MS, environment);
    return yield* discoverStepViaRpc(
      target,
      probeEnv,
      resolvedLaunchArgs.args,
      timeoutMs,
      workspaceCwd,
    ).pipe(
      Effect.map((discovery) => ({
        slashCommands: discovery.slashCommands,
        skills: discovery.skills,
      })),
      Effect.orElseSucceed(() => ({
        slashCommands: withStepBuiltinSlashCommands([]),
        skills: [],
      })),
    );
  },
);

export const enrichStepSnapshot = (input: {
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
      Effect.logWarning("Step Code version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.asVoid,
  );
};
