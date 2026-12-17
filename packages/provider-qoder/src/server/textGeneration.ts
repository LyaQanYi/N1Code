import { TextGenerationError } from "@n1code/contracts";
import { isCommandMissingCause, spawnAndCollect } from "@n1code/provider-core/server/snapshotProbe";
import type { ProviderTextGeneration } from "@n1code/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@n1code/provider-core/server/textGenerationOperations";
import { toJsonSchemaObject } from "@n1code/provider-core/server/textGenerationUtils";
import { getModelSelectionStringOptionValue } from "@n1code/shared/model";
import { resolveSpawnCommand } from "@n1code/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  QODER_DEFAULT_TEXT_GENERATION_MODEL,
  resolveQoderBinaryPath,
  resolveQoderBrand,
  resolveQoderConfigDir,
  type QoderSettings,
} from "../settings.ts";
import { parseQoderPrintJsonResult, resolveQoderLaunchArgs } from "./protocol.ts";

const QODER_TEXT_GENERATION_TIMEOUT_MS = 180_000;

const isTextGenerationError = Schema.is(TextGenerationError);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const makeQoderTextGeneration = Effect.fn("makeQoderTextGeneration")(function* (
  settings: QoderSettings,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<ProviderTextGeneration, never, ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const brand = resolveQoderBrand(settings.edition);

  const runQoderJson: TextGenerationOperations.Runner = Effect.fn("QoderTextGeneration.runJson")(
    function* (request) {
      const { operation, cwd, prompt, outputSchema, modelSelection } = request;
      if (!settings.enabled) {
        return yield* new TextGenerationError({
          operation,
          detail: `${brand.displayName} is disabled in N1 Code settings.`,
        });
      }

      const resolvedLaunchArgs = resolveQoderLaunchArgs(settings.launchArgs);
      if (!resolvedLaunchArgs.ok) {
        return yield* new TextGenerationError({
          operation,
          detail: resolvedLaunchArgs.message,
        });
      }

      const jsonSchema = yield* encodeJson(toJsonSchemaObject(outputSchema)).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Invalid output schema.",
              cause,
            }),
        ),
      );
      const fullPrompt = `${prompt}\n\nReturn only a JSON object matching this schema, with no markdown fences. Do not use tools or ask questions.\n${jsonSchema}`;

      const binaryPath = resolveQoderBinaryPath(settings);
      const configDir = resolveQoderConfigDir(settings, environment);
      const requestedModel = modelSelection.model.trim();
      const model =
        requestedModel.length > 0 ? requestedModel : QODER_DEFAULT_TEXT_GENERATION_MODEL;
      const reasoningEffort = getModelSelectionStringOptionValue(
        modelSelection,
        "reasoningEffort",
      )?.trim();

      const args = [
        "--print",
        "--output-format",
        "json",
        "--no-session-persistence",
        "--tools",
        "",
        "-m",
        model,
        ...(configDir !== undefined ? ["--config-dir", configDir] : []),
        ...(reasoningEffort ? ["--reasoning-effort", reasoningEffort] : []),
        ...resolvedLaunchArgs.args,
        "--",
        fullPrompt,
      ];

      const spawnCommand = yield* resolveSpawnCommand(binaryPath, args, {
        env: environment,
        bypassNpmShim: true,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: isCommandMissingCause(cause)
                ? `${brand.displayName} CLI (\`${brand.defaultBinary}\`) is required but not available on PATH.`
                : `Failed to launch ${brand.displayName} CLI for text generation.`,
              cause,
            }),
        ),
      );

      const output = yield* spawnAndCollect(
        binaryPath,
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          cwd,
          env: environment,
          shell: spawnCommand.shell,
        }),
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.timeoutOption(Duration.millis(QODER_TEXT_GENERATION_TIMEOUT_MS)),
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation,
                detail: isCommandMissingCause(cause)
                  ? `${brand.displayName} CLI (\`${brand.defaultBinary}\`) is required but not available on PATH.`
                  : `${brand.displayName} text generation failed.`,
                cause,
              }),
        ),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new TextGenerationError({
                  operation,
                  detail: `${brand.displayName} request timed out.`,
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );

      const parsed = parseQoderPrintJsonResult(output.stdout);
      if (output.code !== 0 || parsed?.isError === true) {
        const errorDetail =
          parsed?.errors?.join("; ") ||
          (parsed?.isError && parsed.result?.trim() ? parsed.result.trim() : undefined);
        return yield* new TextGenerationError({
          operation,
          detail: errorDetail
            ? `${brand.displayName} text generation failed: ${errorDetail}`
            : `${brand.displayName} CLI exited with code ${output.code}. Check ${brand.displayName} login and availability.`,
        });
      }

      const replyText = (parsed?.result ?? output.stdout).trim();
      if (replyText.length === 0) {
        return yield* new TextGenerationError({
          operation,
          detail: `${brand.displayName} returned empty output.`,
        });
      }

      return yield* TextGenerationOperations.decodeJsonReply(request, brand.displayName, replyText);
    },
  );

  return TextGenerationOperations.fromRunner(
    "QoderTextGeneration",
    TextGenerationOperations.withoutInvestigation(brand.displayName, runQoderJson),
  );
});
