import { TextGenerationError } from "@n1code/contracts";
import { isCommandMissingCause, spawnAndCollect } from "@n1code/provider-core/server/snapshotProbe";
import type { ProviderTextGeneration } from "@n1code/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@n1code/provider-core/server/textGenerationOperations";
import { toJsonSchemaObject } from "@n1code/provider-core/server/textGenerationUtils";
import { getModelSelectionStringOptionValue } from "@n1code/shared/model";
import { resolveSpawnCommand } from "@n1code/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  CODEBUDDY_DEFAULT_BINARY,
  CODEBUDDY_DEFAULT_MODEL,
  CODEBUDDY_DEFAULT_TEXT_GENERATION_MODEL,
  type CodebuddySettings,
} from "../settings.ts";
import { resolveCodebuddyLaunchTarget } from "./acpSupport.ts";

const CODEBUDDY_TEXT_GENERATION_TIMEOUT_MS = 180_000;
const isTextGenerationError = Schema.is(TextGenerationError);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const EFFORT_CLI_VALUES = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

export const makeCodebuddyTextGeneration = Effect.fn("makeCodebuddyTextGeneration")(function* (
  settings: CodebuddySettings,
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

  const runCodebuddyJson: TextGenerationOperations.Runner = Effect.fn(
    "CodebuddyTextGeneration.runJson",
  )(function* (request) {
    const { operation, cwd, prompt, outputSchema, modelSelection } = request;
    if (!settings.enabled) {
      return yield* new TextGenerationError({
        operation,
        detail: "CodeBuddy is disabled in N1 Code settings.",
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
    const target = yield* resolveCodebuddyLaunchTarget(settings, environment, homeDirectory).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );
    const spawnEnv = { ...environment, ...target.envOverrides };
    const requestedModel = modelSelection.model.trim();
    const model =
      requestedModel.length > 0 && requestedModel !== CODEBUDDY_DEFAULT_MODEL
        ? requestedModel
        : CODEBUDDY_DEFAULT_TEXT_GENERATION_MODEL;
    const rawEffort = getModelSelectionStringOptionValue(modelSelection, "reasoningEffort")?.trim();
    const effort = rawEffort && EFFORT_CLI_VALUES.has(rawEffort) ? rawEffort : undefined;

    const args = [
      "-p",
      "--output-format",
      "text",
      "--no-session-persistence",
      "--json-schema",
      jsonSchema,
      ...(model !== CODEBUDDY_DEFAULT_MODEL ? ["--model", model] : []),
      ...(effort ? ["--effort", effort] : []),
      "--",
      fullPrompt,
    ];

    const spawnCommand = yield* resolveSpawnCommand(target.binaryPath, args, {
      env: spawnEnv,
      bypassNpmShim: true,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail: isCommandMissingCause(cause)
              ? `CodeBuddy CLI (\`${CODEBUDDY_DEFAULT_BINARY}\`) is required but not available on PATH.`
              : "Failed to launch CodeBuddy CLI for text generation.",
            cause,
          }),
      ),
    );

    const output = yield* spawnAndCollect(
      target.binaryPath,
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        cwd,
        env: spawnEnv,
        shell: spawnCommand.shell,
      }),
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.timeoutOption(Duration.millis(CODEBUDDY_TEXT_GENERATION_TIMEOUT_MS)),
      Effect.mapError((cause) =>
        isTextGenerationError(cause)
          ? cause
          : new TextGenerationError({
              operation,
              detail: isCommandMissingCause(cause)
                ? `CodeBuddy CLI (\`${CODEBUDDY_DEFAULT_BINARY}\`) is required but not available on PATH.`
                : "CodeBuddy text generation failed.",
              cause,
            }),
      ),
    );

    if (Option.isNone(output)) {
      return yield* new TextGenerationError({
        operation,
        detail: "CodeBuddy CLI timed out during text generation.",
      });
    }

    if (output.value.code !== 0) {
      const stderr = output.value.stderr.trim();
      return yield* new TextGenerationError({
        operation,
        detail: stderr
          ? `CodeBuddy CLI text generation failed: ${stderr}`
          : `CodeBuddy CLI exited with status ${output.value.code}.`,
      });
    }

    const replyText = output.value.stdout.trim();
    if (replyText.length === 0) {
      return yield* new TextGenerationError({
        operation,
        detail: "CodeBuddy returned empty output.",
      });
    }

    return yield* TextGenerationOperations.decodeJsonReply(request, "CodeBuddy", replyText);
  });

  return TextGenerationOperations.fromRunner(
    "CodebuddyTextGeneration",
    TextGenerationOperations.withoutInvestigation("CodeBuddy", runCodebuddyJson),
  );
});
