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
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  ZCODE_DEFAULT_BINARY,
  ZCODE_DEFAULT_TEXT_GENERATION_MODEL,
  ZCODE_DEFAULT_THOUGHT_LEVEL,
  resolveZcodeLaunchArgs,
  type ZcodeSettings,
} from "../settings.ts";
import {
  makeZcodeAppServerClient,
  mergeZcodeLaunchEnvironment,
  readZcodeLocalAuthContext,
  resolveZcodeLaunchTarget,
} from "./appServerClient.ts";
import {
  makeZcodeWorkspaceRef,
  parseZcodePromptJsonOutput,
  type ZcodeModelSelection,
} from "./protocol.ts";

const ZCODE_TEXT_GENERATION_TIMEOUT_MS = 120_000;

const isTextGenerationError = Schema.is(TextGenerationError);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const makeZcodeTextGeneration = Effect.fn("makeZcodeTextGeneration")(function* (
  settings: ZcodeSettings,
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

  const provideRuntime = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
    >,
  ) =>
    effect.pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );

  const runViaAppServer = Effect.fn("ZcodeTextGeneration.runViaAppServer")(
    function* (input: {
      readonly operation: TextGenerationOperations.Operation;
      readonly cwd: string;
      readonly prompt: string;
      readonly modelId: string;
      readonly providerId: string;
      readonly reasoningLevel: string;
    }) {
      const client = yield* makeZcodeAppServerClient({
        settings,
        env: environment,
        cwd: input.cwd,
        homeDirectory,
        requestTimeoutMs: ZCODE_TEXT_GENERATION_TIMEOUT_MS,
        syncAccountConfig: true,
      });

      const selection: ZcodeModelSelection = {
        providerId: input.providerId,
        modelId: input.modelId,
        options: { reasoningLevel: input.reasoningLevel },
      };

      const generated = yield* client.generateText(
        {
          workspace: makeZcodeWorkspaceRef(input.cwd),
          selection,
          prompt: input.prompt,
          querySource: "n1-text-generation",
        },
        ZCODE_TEXT_GENERATION_TIMEOUT_MS,
      );

      yield* client.shutdown(1_500);
      return generated.text;
    },
    Effect.scoped,
  );

  const runViaCliPrompt = Effect.fn("ZcodeTextGeneration.runViaCliPrompt")(function* (input: {
    readonly operation: TextGenerationOperations.Operation;
    readonly cwd: string;
    readonly prompt: string;
    readonly extraLaunchArgs: ReadonlyArray<string>;
  }) {
    const launchTarget = yield* resolveZcodeLaunchTarget(settings, environment, homeDirectory);
    const childEnv = mergeZcodeLaunchEnvironment(environment, launchTarget);
    const cliArgs = [
      ...launchTarget.prefixArgs,
      "--prompt",
      input.prompt,
      "--json",
      "--cwd",
      input.cwd,
      "--mode",
      "plan",
      ...input.extraLaunchArgs,
    ];

    const spawnCommand = yield* resolveSpawnCommand(launchTarget.command, cliArgs, {
      env: childEnv,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation: input.operation,
            detail: isCommandMissingCause(cause)
              ? `ZCode CLI (\`${ZCODE_DEFAULT_BINARY}\`) is required but not available on PATH.`
              : "Failed to launch ZCode CLI for text generation.",
            cause,
          }),
      ),
    );

    const output = yield* spawnAndCollect(
      launchTarget.binaryPath,
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        cwd: input.cwd,
        env: childEnv,
        extendEnv: false,
        shell: spawnCommand.shell,
      }),
    ).pipe(
      Effect.timeoutOption(Duration.millis(ZCODE_TEXT_GENERATION_TIMEOUT_MS)),
      Effect.mapError((cause) =>
        isTextGenerationError(cause)
          ? cause
          : new TextGenerationError({
              operation: input.operation,
              detail: isCommandMissingCause(cause)
                ? `ZCode CLI (\`${ZCODE_DEFAULT_BINARY}\`) is required but not available on PATH.`
                : "ZCode text generation failed.",
              cause,
            }),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new TextGenerationError({
                operation: input.operation,
                detail: "ZCode request timed out.",
              }),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

    if (output.code !== 0) {
      return yield* new TextGenerationError({
        operation: input.operation,
        detail: `ZCode CLI exited with code ${output.code}. Check ZCode login and availability.`,
      });
    }

    const parsed = parseZcodePromptJsonOutput(output.stdout);
    return (parsed?.response ?? output.stdout).trim();
  });

  const runZcodeJson: TextGenerationOperations.Runner = Effect.fn("ZcodeTextGeneration.runJson")(
    function* (request) {
      const { operation, cwd, prompt, outputSchema, modelSelection } = request;
      if (!settings.enabled) {
        return yield* new TextGenerationError({
          operation,
          detail: "ZCode is disabled in N1 Code settings.",
        });
      }

      const resolvedLaunchArgs = resolveZcodeLaunchArgs(settings.launchArgs);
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

      const requestedModel = modelSelection.model.trim();
      const modelId =
        requestedModel.length > 0 && requestedModel.toLowerCase() !== "default"
          ? requestedModel
          : ZCODE_DEFAULT_TEXT_GENERATION_MODEL;
      const reasoningLevel =
        getModelSelectionStringOptionValue(modelSelection, "reasoningEffort")?.trim() ||
        ZCODE_DEFAULT_THOUGHT_LEVEL;

      const replyText = yield* provideRuntime(
        Effect.gen(function* () {
          const launchTarget = yield* resolveZcodeLaunchTarget(
            settings,
            environment,
            homeDirectory,
          );
          const effectiveEnv = mergeZcodeLaunchEnvironment(environment, launchTarget);
          const authContext = yield* readZcodeLocalAuthContext({
            dataBaseDir: launchTarget.dataBaseDir,
            environment: effectiveEnv,
            builtinConfigPath: launchTarget.builtinConfigPath,
            personalConfigPath: launchTarget.personalConfigPath,
          });

          const canUseAppServer =
            authContext.hasBigModelEnvKey ||
            authContext.hasZaiEnvKey ||
            authContext.manualProviders.length > 0;

          if (canUseAppServer) {
            const providerId =
              authContext.hasBigModelEnvKey || authContext.hasZaiEnvKey
                ? authContext.primaryAccountProviderId
                : (authContext.manualProviders[0]?.providerId ??
                  authContext.primaryAccountProviderId);
            const appServerResult = yield* runViaAppServer({
              operation,
              cwd,
              prompt: fullPrompt,
              modelId,
              providerId,
              reasoningLevel,
            }).pipe(Effect.result);

            if (Result.isSuccess(appServerResult)) {
              return appServerResult.success.trim();
            }
            if (!authContext.hasOAuthCredentials) {
              return yield* new TextGenerationError({
                operation,
                detail: appServerResult.failure.message,
                cause: appServerResult.failure,
              });
            }
          }

          return yield* runViaCliPrompt({
            operation,
            cwd,
            prompt: fullPrompt,
            extraLaunchArgs: resolvedLaunchArgs.args,
          });
        }),
      );

      if (replyText.length === 0) {
        return yield* new TextGenerationError({
          operation,
          detail: "ZCode returned empty output.",
        });
      }

      return yield* TextGenerationOperations.decodeJsonReply(request, "ZCode", replyText);
    },
  );

  return TextGenerationOperations.fromRunner(
    "ZcodeTextGeneration",
    TextGenerationOperations.withoutInvestigation("ZCode", runZcodeJson),
  );
});
