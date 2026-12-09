import { TextGenerationError } from "@t3tools/contracts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { toJsonSchemaObject } from "@t3tools/provider-core/server/textGenerationUtils";
import {
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
} from "@t3tools/shared/model";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  KIMI_DEFAULT_MODEL,
  KIMI_DEFAULT_TEXT_GENERATION_MODEL,
  buildKimiEnvironment,
  resolveKimiBinaryPath,
  resolveKimiServerToken,
  resolveKimiServerUrl,
  type KimiSettings,
} from "../settings.ts";
import { resolveKimiThinkingOption } from "./modelCatalog.ts";
import {
  resolveKimiLaunchArgs,
  type KimiAgentConfig,
  type KimiInteraction,
  type KimiTurn,
} from "./protocol.ts";
import {
  KimiServerError,
  makeKimiServerClient,
  type KimiServerClient,
} from "./serverClient.ts";

const KIMI_TEXT_GENERATION_TIMEOUT_MS = 180_000;
const KIMI_WAIT_SLICE_MS = 15_000;

const isTextGenerationError = Schema.is(TextGenerationError);
const isKimiServerError = Schema.is(KimiServerError);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

function extractLatestAssistantReply(turns: ReadonlyArray<KimiTurn>): {
  readonly text?: string;
  readonly errorDetail?: string;
} {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (turn === undefined || turn.kind !== "agent") continue;
    if (turn.outcome === "failed") {
      return {
        errorDetail: turn.error?.message || "Kimi Code turn failed.",
      };
    }
    if (turn.outcome === "interrupted") {
      return { errorDetail: "Kimi Code turn was interrupted." };
    }
    const assistantParts: string[] = [];
    for (const item of turn.items) {
      if (item.type === "assistant_message" && item.text.length > 0) {
        assistantParts.push(item.text);
      }
    }
    if (assistantParts.length > 0) {
      return { text: assistantParts.join("\n").trim() };
    }
    return { text: "" };
  }
  return {};
}

const rejectPendingInteractions = (
  client: KimiServerClient,
  sessionId: string,
  interactions: ReadonlyArray<KimiInteraction>,
): Effect.Effect<void> =>
  Effect.forEach(
    interactions,
    (interaction) =>
      interaction.kind === "approval"
        ? client
            .answerInteraction(
              sessionId,
              interaction.interaction_id,
              {
                kind: "approval",
                decision: "rejected",
                feedback: "N1 Code text generation cannot run tools or approve actions.",
              },
              3_000,
            )
            .pipe(Effect.ignore)
        : client
            .answerInteraction(
              sessionId,
              interaction.interaction_id,
              {
                kind: "question",
                dismissed: true,
              },
              3_000,
            )
            .pipe(Effect.ignore),
    { discard: true },
  );

function resolveRequestedModel(rawModel: string): string | undefined {
  const trimmed = rawModel.trim();
  if (
    trimmed.length === 0 ||
    trimmed === KIMI_DEFAULT_MODEL ||
    trimmed === KIMI_DEFAULT_TEXT_GENERATION_MODEL
  ) {
    return undefined;
  }
  return trimmed;
}

export const makeKimiTextGeneration = Effect.fn("makeKimiTextGeneration")(function* (
  settings: KimiSettings,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<
  ProviderTextGeneration,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  let nextPromptSeq = 0;

  const runKimiJson: TextGenerationOperations.Runner = Effect.fn("KimiTextGeneration.runJson")(
    function* (request) {
      const { operation, prompt, outputSchema, modelSelection } = request;
      if (!settings.enabled) {
        return yield* new TextGenerationError({
          operation,
          detail: "Kimi Code is disabled in N1 Code settings.",
        });
      }

      const externalServerUrl = resolveKimiServerUrl(settings);
      const resolvedLaunchArgs =
        externalServerUrl === undefined
          ? resolveKimiLaunchArgs(settings.launchArgs)
          : ({ ok: true, args: [] } as const);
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

      const model = resolveRequestedModel(modelSelection.model);
      const thinking = resolveKimiThinkingOption(undefined, {
        reasoningEffort: getModelSelectionStringOptionValue(modelSelection, "reasoningEffort"),
        thinking: getModelSelectionBooleanOptionValue(modelSelection, "thinking"),
      });

      const kimiEnv = buildKimiEnvironment(settings, environment);
      const serverToken = resolveKimiServerToken(settings);

      const replyText = yield* Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const isolatedCwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "n1code-kimi-text-",
        });

        const client = yield* makeKimiServerClient({
          ...(externalServerUrl !== undefined
            ? { serverUrl: externalServerUrl, serverToken }
            : {}),
          binaryPath: resolveKimiBinaryPath(settings),
          env: kimiEnv,
          cwd: isolatedCwd,
          launchArgs: resolvedLaunchArgs.args,
          requestTimeoutMs: 30_000,
        });

        const agentConfig: KimiAgentConfig = {
          permission_mode: "manual",
          plan_mode: false,
          ...(model !== undefined ? { model } : {}),
          ...(thinking !== undefined ? { thinking } : {}),
        };

        const session = yield* client.createSession({
          workspaceRoot: isolatedCwd,
          title: "N1 Code text generation",
          agentConfig,
        });

        // Always delete the ephemeral session so metadata calls never clutter Kimi history.
        yield* Scope.addFinalizer(
          scope,
          client.deleteSession(session.id, undefined, 2_000).pipe(Effect.ignore, Effect.uninterruptible),
        );

        const promptId = `n1-text-${++nextPromptSeq}`;
        yield* client.submitPrompt(session.id, {
          promptId,
          content: [{ type: "text", text: fullPrompt }],
        });

        while (true) {
          const waited = yield* client.waitSession(session.id, {
            timeoutMs: KIMI_WAIT_SLICE_MS,
          });
          if (waited.pending_interactions.length > 0) {
            yield* rejectPendingInteractions(client, session.id, waited.pending_interactions);
            yield* client.cancelSession(session.id, { includeBackground: true }, 2_000).pipe(
              Effect.ignore,
            );
            return yield* new TextGenerationError({
              operation,
              detail: "Kimi Code requested an interactive action during text generation.",
            });
          }
          if (waited.session.activity !== "turn") {
            break;
          }
        }

        const page = yield* client.listTurns(session.id, { pageSize: 5 });
        const extracted = extractLatestAssistantReply(page.turns);
        if (extracted.errorDetail !== undefined) {
          return yield* new TextGenerationError({
            operation,
            detail: `Kimi Code text generation failed: ${extracted.errorDetail}`,
          });
        }
        const text = (extracted.text ?? "").trim();
        if (text.length === 0) {
          return yield* new TextGenerationError({
            operation,
            detail: "Kimi Code returned empty output.",
          });
        }
        return text;
      }).pipe(
        Effect.scoped,
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.timeoutOption(Duration.millis(KIMI_TEXT_GENERATION_TIMEOUT_MS)),
        Effect.mapError((cause) => {
          if (isTextGenerationError(cause)) return cause;
          if (isKimiServerError(cause)) {
            return new TextGenerationError({
              operation,
              detail: cause.message,
              cause,
            });
          }
          return new TextGenerationError({
            operation,
            detail: "Kimi Code text generation failed. Check Kimi Code login and availability.",
            cause,
          });
        }),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new TextGenerationError({
                  operation,
                  detail: "Kimi Code request timed out.",
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );

      return yield* TextGenerationOperations.decodeJsonReply(request, "Kimi Code", replyText);
    },
  );

  return TextGenerationOperations.fromRunner(
    "KimiTextGeneration",
    TextGenerationOperations.withoutInvestigation("Kimi Code", runKimiJson),
  );
});
