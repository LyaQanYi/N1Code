import { TextGenerationError } from "@n1code/contracts";
import * as TextGenerationOperations from "@n1code/provider-core/server/textGenerationOperations";
import { getModelSelectionStringOptionValue } from "@n1code/shared/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  STEP_DEFAULT_TEXT_GENERATION_MODEL,
  resolveStepLaunchArgs,
  type StepSettings,
} from "../settings.ts";
import { isStepThinkingLevel } from "./modelCapabilities.ts";
import {
  makeStepRpcConnection,
  mergeStepLaunchEnvironment,
  resolveStepLaunchTarget,
  stepRecordField,
  stepRecordString,
  resolveStepModelSlug,
} from "./rpc.ts";

const STEP_TEXT_GENERATION_TIMEOUT_MS = 180_000;
const isTextGenerationError = Schema.is(TextGenerationError);

const stepTurnErrorDetail = (errorMessage: string | undefined) => {
  const status = errorMessage?.match(/^([45]\d\d)\b/)?.[1];
  return status === undefined
    ? "Step Code could not generate text: the model provider reported an error."
    : `Step Code could not generate text: the model provider returned HTTP ${status}.`;
};

export const makeStepTextGeneration = Effect.fn("makeStepTextGeneration")(function* (
  settings: StepSettings,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;

  const runStepJson: TextGenerationOperations.Runner = Effect.fn("StepTextGeneration.runStepJson")(
    function* (request) {
      const { operation, cwd, prompt, modelSelection } = request;
      const resolvedLaunchArgs = resolveStepLaunchArgs(settings.launchArgs);
      if (!resolvedLaunchArgs.ok) {
        return yield* new TextGenerationError({
          operation,
          detail: resolvedLaunchArgs.message,
        });
      }

      const target = yield* resolveStepLaunchTarget(settings, environment).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      );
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
          "--no-tools",
          "--no-update-check",
          ...resolvedLaunchArgs.args,
        ],
        cwd,
        env,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const requestedModel =
        modelSelection.model && modelSelection.model !== "default"
          ? modelSelection.model
          : STEP_DEFAULT_TEXT_GENERATION_MODEL;
      const inventory = yield* connection
        .request({ type: "get_available_models" })
        .pipe(Effect.orElseSucceed(() => undefined));
      const parsedModel = resolveStepModelSlug(
        requestedModel,
        stepRecordField(inventory, "models"),
      );
      if (parsedModel !== null) {
        yield* connection
          .request({
            type: "set_model",
            provider: parsedModel.provider,
            modelId: parsedModel.modelId,
          })
          .pipe(Effect.catchTags({ StepRpcError: () => Effect.void }));
      }

      const thinking = getModelSelectionStringOptionValue(modelSelection, "thinking");
      if (thinking !== undefined && isStepThinkingLevel(thinking)) {
        yield* connection
          .request({ type: "set_thinking_level", level: thinking })
          .pipe(Effect.catchTags({ StepRpcError: () => Effect.void }));
      }

      yield* connection.request({ type: "prompt", message: prompt });

      let turnError: string | undefined;
      yield* Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(connection.events);
          if (event["type"] === "agent_settled") return;
          const message = event["message"];
          if (
            event["type"] === "message_end" &&
            stepRecordString(message, "role") === "assistant"
          ) {
            turnError =
              stepRecordString(message, "stopReason") === "error"
                ? stepTurnErrorDetail(stepRecordString(message, "errorMessage"))
                : undefined;
          }
        }
      });

      if (turnError !== undefined) {
        return yield* new TextGenerationError({ operation, detail: turnError });
      }

      const data = yield* connection.request({ type: "get_last_assistant_text" });
      const text =
        typeof data === "object" &&
        data !== null &&
        typeof (data as { text?: unknown }).text === "string"
          ? (data as { text: string }).text.trim()
          : "";
      if (!text) {
        return yield* new TextGenerationError({
          operation,
          detail: "Step Code returned empty output.",
        });
      }

      return yield* TextGenerationOperations.decodeJsonReply(request, "Step Code", text);
    },
    (effect, request) => {
      const { operation } = request;
      return effect.pipe(
        Effect.timeoutOption(STEP_TEXT_GENERATION_TIMEOUT_MS),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new TextGenerationError({ operation, detail: "Step Code request timed out." }),
              ),
            onSome: (value) => Effect.succeed(value),
          }),
        ),
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation,
                detail: "Step Code text generation failed.",
                cause,
              }),
        ),
        Effect.scoped,
      );
    },
  );

  return TextGenerationOperations.fromRunner(
    "StepTextGeneration",
    TextGenerationOperations.withoutInvestigation("Step Code", runStepJson),
  );
});
