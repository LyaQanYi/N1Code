import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@n1code/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { ZcodeSettings } from "../settings.ts";
import {
  checkZcodeProviderStatus,
  discoverZcodeCommandsForCwd,
  makePendingZcodeProvider,
} from "./status.ts";
import { makeZcodeTextGeneration } from "./textGeneration.ts";

const encoder = new TextEncoder();
const decodeJson = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const BASE_SETTINGS: ZcodeSettings = {
  enabled: true,
  binaryPath: "/usr/local/bin/zcode",
  launchArgs: "",
  customModels: [],
};

const BROKEN_ADVISORY = {
  status: "broken",
  message: null,
  recommendedVersion: null,
  recommendedRange: ">=0.19.0",
} as const;

const EMPTY_HTTP_CLIENT = HttpClient.make((request) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response("not found", { status: 404 }))),
);

function processHandle(input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly answered?: Effect.Effect<void>;
}) {
  const answered = input.answered ?? Effect.void;
  const bytes = (value: string | undefined) =>
    value === undefined || value.length === 0
      ? Stream.empty
      : Stream.succeed(encoder.encode(value));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_009),
    exitCode: Effect.as(answered, ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
    exitStatus: Effect.as(answered, {
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(input.exitCode ?? 0),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.unwrap(Effect.as(answered, bytes(input.stdout))),
    stderr: bytes(input.stderr),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeFakeAppServerHandle(options?: {
  readonly availableModels?: ReadonlyArray<unknown>;
  readonly generatedText?: string;
  readonly onGenerateText?: (params: unknown) => void;
}) {
  return Effect.gen(function* () {
    const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
    let buffer = "";
    const push = (record: unknown) =>
      Queue.offer(stdout, encoder.encode(`${encodeJson(record)}\n`));

    const stdin = Sink.forEach((chunk: Uint8Array) =>
      Effect.gen(function* () {
        buffer += new TextDecoder().decode(chunk);
        while (true) {
          const nl = buffer.indexOf("\n");
          if (nl === -1) return;
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          const msg = decodeJson(line);
          const id = msg["id"];
          const method = msg["method"];
          const params = msg["params"] as Record<string, unknown> | undefined;
          if (id === undefined || typeof method !== "string") continue;

          if (method === "runtime/capabilities") {
            yield* push({ id, result: { independentPlanState: true } });
          } else if (method === "provider/updateAccountConfig") {
            yield* push({
              id,
              result: { receivedRevision: "r1", providerCount: 1, status: "received" },
            });
          } else if (method === "workspace/readPresentation") {
            yield* push({
              id,
              result: {
                workspace: params?.["workspace"],
                mode: "build",
                slashCommands: [{ name: "review", description: "Review changes" }],
              },
            });
          } else if (method === "session/create") {
            yield* push({
              id,
              result: {
                session: {
                  sessionId: "probe-sess-1",
                  workspace: params?.["workspace"],
                  title: "Probe",
                  mode: "build",
                  status: "idle",
                },
                settings: {
                  model: {
                    current: {
                      providerId: "account:bigmodel-individual-coding-plan",
                      modelId: "GLM-5.4",
                    },
                    available: options?.availableModels ?? [
                      {
                        ref: {
                          providerId: "account:bigmodel-individual-coding-plan",
                          modelId: "GLM-5.4",
                        },
                        label: "GLM-5.4",
                        reasoning: {
                          levels: [
                            { value: "low", label: "Low" },
                            { value: "high", label: "High" },
                            { value: "max", label: "Max" },
                          ],
                          defaultLevel: "max",
                        },
                      },
                      {
                        ref: {
                          providerId: "account:bigmodel-individual-coding-plan",
                          modelId: "GLM-5.3-Flash",
                        },
                        label: "GLM-5.3-Flash",
                        reasoning: {
                          levels: [
                            { value: "low", label: "Low" },
                            { value: "high", label: "High" },
                            { value: "max", label: "Max" },
                          ],
                          defaultLevel: "max",
                        },
                      },
                    ],
                  },
                  thoughtLevel: {
                    enabled: true,
                    current: "max",
                    defaultLevel: "max",
                    available: [],
                  },
                  mode: { current: "build" },
                },
                projection: {
                  sessionId: "probe-sess-1",
                  status: "idle",
                  mode: "build",
                  turnCount: 0,
                  totalTokenCount: 0,
                  contextUsed: 0,
                  contextWindow: 1_000_000,
                },
                runtime: { eventSeq: 1, pendingRequestIds: [], stateRevision: 1 },
                messages: [],
                slashCommands: [],
              },
            });
          } else if (method === "session/close") {
            yield* push({ id, result: { closed: true } });
          } else if (method === "workspace/generateText") {
            options?.onGenerateText?.(params);
            yield* push({
              id,
              result: {
                text:
                  options?.generatedText ?? JSON.stringify({ title: "Generated via app-server" }),
                finishReason: "stop",
              },
            });
          }
        }
      }),
    ).pipe(
      Sink.mapEffect(() =>
        Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(
          Effect.andThen(Queue.end(stdout)),
          Effect.asVoid,
        ),
      ),
    );

    return ChildProcessSpawner.makeHandle({
      ...processHandle({}),
      exitCode: Deferred.await(exited),
      exitStatus: Deferred.await(exited).pipe(
        Effect.map((code) => ({ _tag: "Exited" as const, code })),
      ),
      isRunning: Effect.succeed(true),
      stdin,
      stdout: Stream.fromQueue(stdout),
    });
  });
}

describe("ZCode provider status probe", () => {
  it.effect("builds pending snapshots with N1 Code branding and zero T3 strings", () =>
    Effect.gen(function* () {
      const disabled = yield* makePendingZcodeProvider({ ...BASE_SETTINGS, enabled: false });
      assert.equal(disabled.status, "disabled");
      assert.equal(disabled.displayName, "ZCode");
      assert.include(disabled.message ?? "", "N1 Code");
      assert.notInclude(disabled.message ?? "", "T3");

      const enabled = yield* makePendingZcodeProvider(BASE_SETTINGS);
      assert.equal(enabled.status, "warning");
      assert.equal(enabled.displayName, "ZCode");
      assert.include(enabled.message ?? "", "ZCode");
      assert.notInclude(enabled.message ?? "", "T3");
    }),
  );

  it.effect("reports missing binary, version timeout, and broken compatibility advisory", () =>
    Effect.gen(function* () {
      const missingSpawner = ChildProcessSpawner.make(() =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
          }),
        ),
      );
      const missing = yield* checkZcodeProviderStatus(BASE_SETTINGS, {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, missingSpawner),
        Effect.provideService(HttpClient.HttpClient, EMPTY_HTTP_CLIENT),
      );
      assert.equal(missing.installed, false);
      assert.equal(missing.status, "error");
      assert.notInclude(missing.message ?? "", "T3");

      const spawned = yield* Deferred.make<void>();
      const hangingSpawner = ChildProcessSpawner.make(() =>
        Deferred.succeed(spawned, undefined).pipe(
          Effect.as(processHandle({ stdout: "0.18.3\n", answered: Effect.never })),
        ),
      );
      const fiber = yield* checkZcodeProviderStatus(BASE_SETTINGS, {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, hangingSpawner),
        Effect.provideService(HttpClient.HttpClient, EMPTY_HTTP_CLIENT),
        Effect.forkChild,
      );
      yield* Deferred.await(spawned);
      yield* TestClock.adjust("10 seconds");
      const timedOut = yield* Fiber.join(fiber);
      assert.equal(timedOut.status, "error");
      assert.equal(timedOut.version, null);
      assert.include(timedOut.message ?? "", "timed out");

      const versionSpawner = ChildProcessSpawner.make(() =>
        Effect.succeed(processHandle({ stdout: "0.18.3\n" })),
      );
      const broken = yield* checkZcodeProviderStatus(BASE_SETTINGS, {}, undefined, () =>
        Effect.succeed(BROKEN_ADVISORY),
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, versionSpawner),
        Effect.provideService(HttpClient.HttpClient, EMPTY_HTTP_CLIENT),
      );
      assert.equal(broken.status, "error");
      assert.equal(broken.version, "0.18.3");
      assert.include(broken.message ?? "", "0.18.3");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("discovers live models, reasoning descriptors, commands, skills, and usageLimits", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "n1-zcode-status-" });

      const spawner = ChildProcessSpawner.make((command) => {
        const args = ChildProcess.isStandardCommand(command) ? command.args : [];
        if (args.includes("--version")) {
          return Effect.succeed(processHandle({ stdout: "0.18.3\n" }));
        }
        if (args.includes("app-server")) {
          return makeFakeAppServerHandle();
        }
        if (args.includes("commands")) {
          return Effect.succeed(
            processHandle({
              stdout: JSON.stringify({
                commands: [
                  { name: "site-deploy", description: "Deploy site", argumentHint: "[id]" },
                ],
              }),
            }),
          );
        }
        if (args.includes("skills")) {
          return Effect.succeed(
            processHandle({
              stdout: JSON.stringify({
                skills: [
                  {
                    name: "site-deploy",
                    description: "Deploy skill",
                    scope: "user",
                    path: "/tmp/s.md",
                  },
                ],
              }),
            }),
          );
        }
        return Effect.die(`Unexpected command: ${args.join(" ")}`);
      });

      const quotaHttpClient = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                code: 200,
                success: true,
                data: {
                  limits: [
                    {
                      type: "TOKENS_LIMIT",
                      unit: 3,
                      number: 5,
                      percentage: 15,
                      nextResetTime: 1796731200000,
                    },
                    {
                      type: "TOKENS_LIMIT",
                      unit: 6,
                      number: 1,
                      percentage: 35,
                      nextResetTime: 1797152648121,
                    },
                  ],
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          ),
        ),
      );

      const snapshot = yield* checkZcodeProviderStatus(
        BASE_SETTINGS,
        { HOME: home, BIGMODEL_API_KEY: "test-key" },
        home,
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(HttpClient.HttpClient, quotaHttpClient),
      );

      assert.equal(snapshot.status, "ready");
      assert.equal(snapshot.version, "0.18.3");
      assert.equal(snapshot.auth.status, "authenticated");
      assert.equal(snapshot.auth.type, "apiKey");
      assert.deepEqual(
        snapshot.models.map((m) => m.slug),
        ["GLM-5.4", "GLM-5.3-Flash"],
      );
      assert.equal(snapshot.models[0]?.isDefault, true);
      assert.equal(snapshot.models[0]?.capabilities?.optionDescriptors?.[0]?.id, "reasoningEffort");
      assert.include(
        snapshot.slashCommands.map((c) => c.name),
        "compact",
      );
      assert.include(
        snapshot.slashCommands.map((c) => c.name),
        "review",
      );
      assert.include(
        snapshot.slashCommands.map((c) => c.name),
        "site-deploy",
      );
      assert.equal(snapshot.skills[0]?.name, "site-deploy");
      assert.equal(snapshot.usageLimits?.windows[0]?.id, "zcode_5h");
      assert.equal(snapshot.usageLimits?.windows[0]?.usedPercent, 15);
      assert.equal(snapshot.usageLimits?.windows[1]?.id, "zcode_weekly");
      assert.equal(snapshot.usageLimits?.windows[1]?.usedPercent, 35);

      const cwdCatalog = yield* discoverZcodeCommandsForCwd(
        BASE_SETTINGS,
        { HOME: home },
        home,
        home,
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      assert.equal(cwdCatalog.skills[0]?.name, "site-deploy");
      assert.include(
        cwdCatalog.slashCommands.map((c) => c.name),
        "site-deploy",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports unauthenticated warning when no credentials and no live models exist", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "n1-zcode-unauth-" });

      const spawner = ChildProcessSpawner.make((command) => {
        const args = ChildProcess.isStandardCommand(command) ? command.args : [];
        if (args.includes("--version")) {
          return Effect.succeed(processHandle({ stdout: "0.18.3\n" }));
        }
        if (args.includes("app-server")) {
          return makeFakeAppServerHandle({ availableModels: [] });
        }
        return Effect.succeed(processHandle({ stdout: "{}" }));
      });

      const snapshot = yield* checkZcodeProviderStatus(BASE_SETTINGS, { HOME: home }, home).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(HttpClient.HttpClient, EMPTY_HTTP_CLIENT),
      );
      assert.equal(snapshot.status, "warning");
      assert.equal(snapshot.auth.status, "unauthenticated");
      assert.include(snapshot.message ?? "", "BIGMODEL_API_KEY");
      assert.include(snapshot.message ?? "", "N1 Code");
      assert.notInclude(snapshot.message ?? "", "T3");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("makeZcodeTextGeneration", () => {
  it.effect(
    "uses workspace/generateText with API key auth and falls back to --prompt --json for OAuth",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "n1-zcode-textgen-" });

        let seenGenerateParams: unknown;
        let nextAppServerText = JSON.stringify({ title: "Fix ZCode protocol framing" });
        const apiKeySpawner = ChildProcessSpawner.make((command) => {
          const args = ChildProcess.isStandardCommand(command) ? command.args : [];
          if (args.includes("app-server")) {
            return makeFakeAppServerHandle({
              generatedText: nextAppServerText,
              onGenerateText: (params) => {
                seenGenerateParams = params;
              },
            });
          }
          return Effect.die(`Unexpected command: ${args.join(" ")}`);
        });

        const modelSelection = {
          instanceId: ProviderInstanceId.make("zcode"),
          model: "GLM-5.3-Flash",
          options: [{ id: "reasoningEffort", value: "low" }],
        };

        const apiTextGen = yield* makeZcodeTextGeneration(
          BASE_SETTINGS,
          { HOME: home, BIGMODEL_API_KEY: "test-bm-key" },
          home,
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, apiKeySpawner));

        const title = yield* apiTextGen.generateThreadTitle({
          cwd: home,
          message: "Fix ZCode protocol framing",
          modelSelection,
        });
        assert.equal(title.title, "Fix ZCode protocol framing");
        const genParams = seenGenerateParams as {
          readonly selection?: {
            readonly modelId?: string;
            readonly options?: { readonly reasoningLevel?: string };
          };
        };
        assert.equal(genParams.selection?.modelId, "GLM-5.3-Flash");
        assert.equal(genParams.selection?.options?.reasoningLevel, "low");

        nextAppServerText = JSON.stringify({ subject: "Add ZCode provider.", body: "Details." });
        const commit = yield* apiTextGen.generateCommitMessage({
          cwd: home,
          branch: "feat/zcode",
          stagedSummary: "1 file",
          stagedPatch: "+code",
          modelSelection,
        });
        assert.equal(commit.subject, "Add ZCode provider");

        nextAppServerText = JSON.stringify({ title: "Add ZCode support", body: "PR body" });
        const pr = yield* apiTextGen.generatePrContent({
          cwd: home,
          baseBranch: "main",
          headBranch: "feat/zcode",
          commitSummary: "Add ZCode",
          diffSummary: "1 file",
          diffPatch: "+code",
          modelSelection,
        });
        assert.equal(pr.title, "Add ZCode support");

        nextAppServerText = JSON.stringify({ branch: "feat/zcode-provider" });
        const branch = yield* apiTextGen.generateBranchName({
          cwd: home,
          message: "Add ZCode provider",
          modelSelection,
        });
        assert.equal(branch.branch, "feat/zcode-provider");

        nextAppServerText = JSON.stringify({ transcription: "Cleaned transcript." });
        const transcript = yield* apiTextGen.generateTranscriptionPostProcessing({
          cwd: home,
          prompt: "raw transcript",
          modelSelection,
        });
        assert.equal(transcript.transcription, "Cleaned transcript.");

        const reviewExit = yield* apiTextGen
          .generateReviewGuide({
            cwd: home,
            projectCwd: home,
            number: 1,
            title: "PR",
            description: "Desc",
            baseBranch: "main",
            baseCommit: "abc",
            settledReview: "",
            modelSelection,
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(reviewExit));

        // OAuth-only mode falls back to `zcode --prompt ... --json --mode plan`.
        const v2Dir = path.join(home, ".zcode", "v2");
        yield* fs.makeDirectory(v2Dir, { recursive: true });
        yield* fs.writeFileString(
          path.join(v2Dir, "credentials.json"),
          JSON.stringify({ "oauth:active_provider": "enc:v2:os:mock" }),
        );

        let seenCliArgs: ReadonlyArray<string> = [];
        const cliSpawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command))
            return Effect.die("Expected standard command");
          seenCliArgs = command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)));
          return Effect.succeed(
            processHandle({
              stdout: JSON.stringify({
                sessionId: "sess-cli-1",
                turnId: "turn-1",
                response: JSON.stringify({ title: "CLI fallback title" }),
              }),
            }),
          );
        });

        const oauthTextGen = yield* makeZcodeTextGeneration(
          BASE_SETTINGS,
          { HOME: home },
          home,
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, cliSpawner));

        const fallbackTitle = yield* oauthTextGen.generateThreadTitle({
          cwd: home,
          message: "CLI fallback",
          modelSelection,
        });
        assert.equal(fallbackTitle.title, "CLI fallback title");
        assert.include(seenCliArgs, "--prompt");
        assert.include(seenCliArgs, "--json");
        assert.include(seenCliArgs, "--mode");
        assert.include(seenCliArgs, "plan");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
