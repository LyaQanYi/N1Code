import { TextGenerationError } from "@t3tools/contracts";
import {
  isCommandMissingCause,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { toJsonSchemaObject } from "@t3tools/provider-core/server/textGenerationUtils";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  MINIMAX_DEFAULT_BINARY,
  MINIMAX_DEFAULT_MODEL,
  MINIMAX_DEFAULT_TEXT_GENERATION_MODEL,
  type MinimaxSettings,
} from "../settings.ts";
import { resolveMinimaxBinaryPath } from "./acpSupport.ts";

const MINIMAX_TEXT_GENERATION_TIMEOUT_MS = 180_000;
const isTextGenerationError = Schema.is(TextGenerationError);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const makeMinimaxTextGeneration = Effect.fn("makeMinimaxTextGeneration")(function* (
  settings: MinimaxSettings,
  environment: NodeJS.ProcessEnv = process.env,
  homeDirectory?: string,
): Effect.fn.Return<
  ProviderTextGeneration,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;

  const runMinimaxJson: TextGenerationOperations.Runner = Effect.fn("MinimaxTextGeneration.runJson")(
    function* (request) {
      const { operation, cwd, prompt, outputSchema, modelSelection } = request;
      if (!settings.enabled) {
        return yield* new TextGenerationError({
          operation,
          detail: "MiniMax Code is disabled in N1 Code settings.",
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
      const binaryPath = yield* resolveMinimaxBinaryPath(settings, environment, homeDirectory).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      );
      const requestedModel = modelSelection.model.trim();
      const model =
        requestedModel.length > 0 && requestedModel !== MINIMAX_DEFAULT_MODEL
          ? requestedModel
          : MINIMAX_DEFAULT_TEXT_GENERATION_MODEL;
      const effort = getModelSelectionStringOptionValue(modelSelection, "reasoningEffort")?.trim();

      const args = [
        "exec",
        "--mode",
        "lightweight",
        "--permission",
        "off",
        "--output-format",
        "text",
        "--output-schema",
        jsonSchema,
        "--cwd",
        cwd,
        "--model",
        model,
        ...(effort ? ["--effort", effort] : []),
        "--",
        fullPrompt,
      ];

      const spawnCommand = yield* resolveSpawnCommand(binaryPath, args, { env: environment }).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: isCommandMissingCause(cause)
                ? `MiniMax Code CLI (\`${MINIMAX_DEFAULT_BINARY}\`) is required but not available on PATH.`
                : "Failed to launch MiniMax Code CLI for text generation.",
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
        Effect.timeoutOption(Duration.millis(MINIMAX_TEXT_GENERATION_TIMEOUT_MS)),
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation,
                detail: isCommandMissingCause(cause)
                  ? `MiniMax Code CLI (\`${MINIMAX_DEFAULT_BINARY}\`) is required but not available on PATH.`
                  : "MiniMax Code text generation failed.",
                cause,
              }),
        ),
      );

      if (Option.isNone(output)) {
        return yield* new TextGenerationError({
          operation,
          detail: "MiniMax Code CLI timed out during text generation.",
        });
      }

      if (output.value.code !== 0) {
        const stderr = output.value.stderr.trim();
        return yield* new TextGenerationError({
          operation,
          detail: stderr
            ? `MiniMax Code CLI text generation failed: ${stderr}`
            : `MiniMax Code CLI exited with status ${output.value.code}.`,
        });
      }

      const replyText = output.value.stdout.trim();
      if (replyText.length === 0) {
        return yield* new TextGenerationError({
          operation,
          detail: "MiniMax Code returned empty output.",
        });
      }

      return yield* TextGenerationOperations.decodeJsonReply(request, "MiniMax Code", replyText);
    },
  );

  return TextGenerationOperations.fromRunner(
    "MinimaxTextGeneration",
    TextGenerationOperations.withoutInvestigation("MiniMax Code", runMinimaxJson),
  );
});
