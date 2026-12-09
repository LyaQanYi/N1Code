import {
  ProviderDriverKind,
  type ModelSelection,
  type OrchestrationV2ProviderCapabilities,
} from "@t3tools/contracts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { CODEBUDDY_DEFAULT_MODEL, CodebuddySettings } from "../settings.ts";
import {
  CODEBUDDY_MODE_CONFIG_ID,
  CODEBUDDY_MODEL_CONFIG_ID,
  CODEBUDDY_THOUGHT_LEVEL_CONFIG_ID,
  codebuddyApprovalOptions,
  codebuddyModeValue,
  codebuddyPermissionDisposition,
  makeCodebuddyAcpRuntime,
} from "./acpSupport.ts";

export const CODEBUDDY_PROVIDER = ProviderDriverKind.make("codebuddy");
const DEFAULT_CODEBUDDY_SETTINGS = Schema.decodeSync(CodebuddySettings)({});
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

const CodebuddyProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
  },
  threads: {
    ...AcpProviderCapabilitiesV2.threads,
    canForkThread: true,
  },
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    supportsMcpTools: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

function selectValues(
  option: Extract<EffectAcpSchema.SessionConfigOption, { readonly type: "select" }>,
): ReadonlyArray<string> {
  return option.options.flatMap((entry) =>
    "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
  );
}

const applyCodebuddyModelSelection: NonNullable<AcpAdapterV2Flavor["applyModelSelection"]> =
  Effect.fn("CodebuddyAdapterV2.applyModelSelection")(function* ({ runtime, modelSelection }) {
    const configOptions = yield* runtime.getConfigOptions;
    const modelOption = configOptions.find(
      (option) => option.id === CODEBUDDY_MODEL_CONFIG_ID || option.category === "model",
    );
    const requestedModel = modelSelection.model.trim();
    let appliedModel = modelOption?.type === "select" ? modelOption.currentValue : undefined;
    if (
      requestedModel.length > 0 &&
      requestedModel !== CODEBUDDY_DEFAULT_MODEL &&
      appliedModel !== requestedModel
    ) {
      yield* runtime.setConfigOption(
        modelOption?.id ?? CODEBUDDY_MODEL_CONFIG_ID,
        requestedModel,
        { allowUnlistedValue: true },
      );
      appliedModel = requestedModel;
    }

    const requestedEffort = getModelSelectionStringOptionValue(
      modelSelection,
      "reasoningEffort",
    )?.trim();
    if (!requestedEffort) return appliedModel;

    const latestConfigOptions = yield* runtime.getConfigOptions;
    const effortOption = latestConfigOptions.find(
      (option) =>
        option.id === CODEBUDDY_THOUGHT_LEVEL_CONFIG_ID || option.category === "thought_level",
    );
    if (
      effortOption?.type !== "select" ||
      effortOption.currentValue === requestedEffort ||
      !selectValues(effortOption).includes(requestedEffort)
    ) {
      return appliedModel;
    }

    yield* runtime.setConfigOption(effortOption.id, requestedEffort).pipe(
      Effect.catchTags({
        AcpRequestError: (error) =>
          Effect.logWarning("CodeBuddy rejected reasoning effort change", {
            value: requestedEffort,
            code: error.code,
          }),
      }),
    );
    return appliedModel;
  });

function codebuddyPromptFailure(cause: unknown) {
  return makeProviderFailure({
    cause,
    ...(isAcpRequestError(cause) ? { message: cause.errorMessage, code: String(cause.code) } : {}),
    class: "provider_error",
  });
}

export interface CodebuddyAdapterV2Options {
  readonly instanceId: Parameters<typeof makeAcpAdapterV2>[0]["instanceId"];
  readonly settings: CodebuddySettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory?: string;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly makeRuntime?: (
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly testHooks?: Parameters<typeof makeAcpAdapterV2>[0]["testHooks"];
}

function makeCodebuddyAcpAdapterFlavor(
  options: CodebuddyAdapterV2Options,
  fileSystem: FileSystem.FileSystem,
  pathService: Path.Path,
): AcpAdapterV2Flavor {
  const makeRuntime =
    options.makeRuntime ??
    ((input: AcpAdapterV2RuntimeInput) => {
      const { runtimePolicy: _runtimePolicy, processEnvironment, ...runtimeInput } = input;
      return makeCodebuddyAcpRuntime({
        ...runtimeInput,
        settings: options.settings,
        environment: { ...options.environment, ...processEnvironment },
        ...(options.homeDirectory !== undefined ? { homeDirectory: options.homeDirectory } : {}),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      );
    });

  return {
    driver: CODEBUDDY_PROVIDER,
    runtimeHarness: "CodeBuddy",
    capabilities: CodebuddyProviderCapabilitiesV2,
    makeRuntime,
    promptFailure: codebuddyPromptFailure,
    applyModelSelection: applyCodebuddyModelSelection,
    ownedModelOptionIds: ["reasoningEffort"],
    sessionConfigForPolicy: (policy) => [
      { id: CODEBUDDY_MODE_CONFIG_ID, value: codebuddyModeValue(policy) },
    ],
    permissionDisposition: codebuddyPermissionDisposition,
    approvalOptions: codebuddyApprovalOptions,
    ...(options.assertComplete === undefined ? {} : { assertComplete: options.assertComplete }),
  };
}

export const makeCodebuddyAdapterV2 = Effect.fn("makeCodebuddyAdapterV2")(function* (
  options: CodebuddyAdapterV2Options,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeCodebuddyAcpAdapterFlavor(options, fileSystem, pathService),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
  });
});

export type CodebuddyAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const makeCodebuddyAdapterV2Driver = (): ProviderAdapterDriver<
  CodebuddySettings,
  CodebuddyAdapterV2DriverEnv
> => ({
  driverKind: CODEBUDDY_PROVIDER,
  configSchema: CodebuddySettings,
  defaultConfig: (): CodebuddySettings => DEFAULT_CODEBUDDY_SETTINGS,
  create: Effect.fn("CodebuddyAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<CodebuddySettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const homeDirectory = yield* HostProcess.HomeDirectory;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeCodebuddyAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        homeDirectory,
        selfInvocation,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: CODEBUDDY_PROVIDER,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: CODEBUDDY_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create CodeBuddy ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
});

export type { ModelSelection };
