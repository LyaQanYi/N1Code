import type { ModelSelection } from "@n1code/contracts";
import { makeProviderFailure } from "@n1code/provider-core/server/failure";
import { getModelSelectionStringOptionValue } from "@n1code/shared/model";
import * as EffectAcpErrors from "effect-acp/errors";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import { flattenSelectChoices } from "./sessionConfig.ts";

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

export function acpRequestPromptFailure(cause: unknown) {
  return makeProviderFailure({
    cause,
    ...(isAcpRequestError(cause) ? { message: cause.errorMessage, code: String(cause.code) } : {}),
    class: "provider_error",
  });
}

export interface AcpConfigModelSelectionOptions {
  /** Human-readable provider label used in warning logs. */
  readonly providerLabel: string;
  /** ACP config option id for model selection (fallback when category `"model"` is absent). */
  readonly modelConfigId: string;
  /** ACP config option id for reasoning effort / thought level. */
  readonly effortConfigId: string;
  /** Sentinel model slug meaning "keep the agent's session default model". */
  readonly defaultModel: string;
  /** Model-selection option id carrying the requested reasoning effort (defaults to `"reasoningEffort"`). */
  readonly effortOptionId?: string | undefined;
}

/**
 * Builds an `applyModelSelection` callback for ACP flavors that expose model and reasoning effort
 * through ACP `session/set_config_option` (`model` + `thought_level` / effort config ids).
 */
export function makeAcpConfigModelSelectionApplier(options: AcpConfigModelSelectionOptions) {
  const effortOptionId = options.effortOptionId ?? "reasoningEffort";
  return Effect.fn("AcpAdapterV2.applyConfigModelSelection")(function* ({
    runtime,
    modelSelection,
  }: {
    readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
    readonly startResult: AcpSessionRuntime.AcpSessionRuntimeStartResult;
    readonly modelSelection: ModelSelection;
  }): Effect.fn.Return<string | undefined, EffectAcpErrors.AcpError> {
    const configOptions = yield* runtime.getConfigOptions;
    const modelOption = configOptions.find(
      (option) => option.id === options.modelConfigId || option.category === "model",
    );
    const requestedModel = modelSelection.model.trim();
    let appliedModel = modelOption?.type === "select" ? modelOption.currentValue : undefined;
    if (
      requestedModel.length > 0 &&
      requestedModel !== options.defaultModel &&
      appliedModel !== requestedModel
    ) {
      yield* runtime.setConfigOption(modelOption?.id ?? options.modelConfigId, requestedModel, {
        allowUnlistedValue: true,
      });
      appliedModel = requestedModel;
    }

    const requestedEffort = getModelSelectionStringOptionValue(
      modelSelection,
      effortOptionId,
    )?.trim();
    if (!requestedEffort) return appliedModel;

    const latestConfigOptions = yield* runtime.getConfigOptions;
    const effortOption = latestConfigOptions.find(
      (option) => option.id === options.effortConfigId || option.category === "thought_level",
    );
    if (
      effortOption?.type !== "select" ||
      effortOption.currentValue === requestedEffort ||
      !flattenSelectChoices(effortOption.options).some((choice) => choice.value === requestedEffort)
    ) {
      return appliedModel;
    }

    yield* runtime.setConfigOption(effortOption.id, requestedEffort).pipe(
      Effect.catchTags({
        AcpRequestError: (error) =>
          Effect.logWarning(`${options.providerLabel} rejected reasoning effort change`, {
            value: requestedEffort,
            code: error.code,
          }),
      }),
    );
    return appliedModel;
  });
}
