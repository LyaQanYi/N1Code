import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@n1code/contracts";
import * as HostProcess from "@n1code/shared/HostProcess";
import { CommandResolutionCache, SpawnExecutableResolution } from "@n1code/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { CodebuddySettings } from "../settings.ts";
import { makeCodebuddyTextGeneration } from "./textGeneration.ts";

const encoder = new TextEncoder();
const decodeSettings = Schema.decodeSync(CodebuddySettings);
const WINDOWS_NODE_EXE = "C:\\Program Files\\nodejs\\node.exe";
const MULTILINE_PROMPT = "line1\n\nline2\r\nline3";

const MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make("codebuddy"),
  model: "glm-5.1",
  options: [{ id: "reasoningEffort", value: "low" }],
};

function makeNpmNodeShim(relativeEntry: string): string {
  return [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    "  SET PATHEXT=%PATHEXT:;.JS;=;%",
    ")",
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${relativeEntry}" %*`,
    "",
  ].join("\r\n");
}

function processHandle(stdout: string) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_023),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.succeed(encoder.encode(stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

describe("makeCodebuddyTextGeneration", () => {
  it.effect(
    "bypasses Windows .cmd npm shims and places all CLI flags before -- so multiline prompts arrive verbatim",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-codebuddy-shim-" });
        const entryJs = path.join(dir, "node_modules", "@tencent-ai", "codebuddy-code", "cli.js");
        const shimPath = path.join(dir, "codebuddy.cmd");
        yield* fs.makeDirectory(path.dirname(entryJs), { recursive: true });
        yield* fs.writeFileString(entryJs, "console.log('ok');\n");
        yield* fs.writeFileString(
          shimPath,
          makeNpmNodeShim("node_modules\\@tencent-ai\\codebuddy-code\\cli.js"),
        );

        let spawned: ChildProcess.StandardCommand | undefined;
        const spawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) {
            return Effect.die("Expected standard command");
          }
          spawned = command;
          return Effect.succeed(processHandle(JSON.stringify({ transcription: "cleaned" })));
        });

        const settings = decodeSettings({
          enabled: true,
          binaryPath: shimPath,
        });
        const textGen = yield* makeCodebuddyTextGeneration(settings, { PATH: dir }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        const result = yield* textGen.generateTranscriptionPostProcessing({
          cwd: dir,
          prompt: MULTILINE_PROMPT,
          modelSelection: MODEL_SELECTION,
        });

        assert.equal(result.transcription, "cleaned");
        assert.ok(spawned);
        const spawnedArgs = spawned.args.map(String);
        assert.equal(spawned.options.shell, false);
        assert.equal(spawned.command, WINDOWS_NODE_EXE);
        assert.equal(spawnedArgs[0], entryJs);

        const cliArgs = spawnedArgs.slice(1);
        const separatorIndex = cliArgs.indexOf("--");
        assert.equal(separatorIndex, cliArgs.length - 2);
        const flagsBeforeSeparator = cliArgs.slice(0, separatorIndex);
        assert.equal(flagsBeforeSeparator[0], "-p");
        assert.include(flagsBeforeSeparator, "--output-format");
        assert.include(flagsBeforeSeparator, "--no-session-persistence");
        assert.include(flagsBeforeSeparator, "--json-schema");
        assert.include(flagsBeforeSeparator, "--model");
        assert.include(flagsBeforeSeparator, "glm-5.1");
        assert.include(flagsBeforeSeparator, "--effort");
        assert.include(flagsBeforeSeparator, "low");

        const receivedPrompt = cliArgs.at(-1)!;
        assert.isTrue(receivedPrompt.startsWith(`${MULTILINE_PROMPT}\n\n`));
        assert.include(receivedPrompt, "Return only a JSON object matching this schema");
      }).pipe(
        Effect.scoped,
        Effect.provide(NodeServices.layer),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
        Effect.provideService(SpawnExecutableResolution, (cmd) =>
          cmd === "node" ? WINDOWS_NODE_EXE : cmd,
        ),
      ),
  );

  it.effect.each(["--version", "-h", "-p foo"] as const)(
    "separates leading-dash prompt %j after -- so CodeBuddy does not parse it as CLI flags",
    (prompt) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-codebuddy-dash-" });
        const entryJs = path.join(dir, "node_modules", "@tencent-ai", "codebuddy-code", "cli.js");
        const shimPath = path.join(dir, "codebuddy.cmd");
        yield* fs.makeDirectory(path.dirname(entryJs), { recursive: true });
        yield* fs.writeFileString(entryJs, "console.log('ok');\n");
        yield* fs.writeFileString(
          shimPath,
          makeNpmNodeShim("node_modules\\@tencent-ai\\codebuddy-code\\cli.js"),
        );

        let spawned: ChildProcess.StandardCommand | undefined;
        const spawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) {
            return Effect.die("Expected standard command");
          }
          spawned = command;
          return Effect.succeed(processHandle(JSON.stringify({ transcription: "safe" })));
        });

        const settings = decodeSettings({
          enabled: true,
          binaryPath: shimPath,
        });
        const textGen = yield* makeCodebuddyTextGeneration(settings, { PATH: dir }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        const result = yield* textGen.generateTranscriptionPostProcessing({
          cwd: dir,
          prompt,
          modelSelection: MODEL_SELECTION,
        });

        assert.equal(result.transcription, "safe");
        assert.ok(spawned);
        assert.equal(spawned.options.shell, false);
        const cliArgs = spawned.args.map(String).slice(1);
        assert.equal(cliArgs[0], "-p");
        assert.notEqual(cliArgs[1], cliArgs.at(-1));
        assert.equal(cliArgs.at(-2), "--");
        assert.isTrue(cliArgs.at(-1)!.startsWith(`${prompt}\n\n`));
      }).pipe(
        Effect.scoped,
        Effect.provide(NodeServices.layer),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
        Effect.provideService(SpawnExecutableResolution, (cmd) =>
          cmd === "node" ? WINDOWS_NODE_EXE : cmd,
        ),
      ),
  );

  it.effect(
    "neutralizes CR/LF when falling back to cmd.exe for a custom non-npm Windows .cmd wrapper",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-codebuddy-custom-shim-" });
        const shimPath = path.join(dir, "codebuddy.cmd");
        yield* fs.writeFileString(shimPath, "@echo off\r\nSET CUSTOM=1\r\ncodebuddy.exe %*\r\n");

        let spawned: ChildProcess.StandardCommand | undefined;
        const spawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) {
            return Effect.die("Expected standard command");
          }
          spawned = command;
          return Effect.succeed(processHandle(JSON.stringify({ transcription: "fallback" })));
        });

        const settings = decodeSettings({
          enabled: true,
          binaryPath: shimPath,
        });
        const textGen = yield* makeCodebuddyTextGeneration(settings, { PATH: dir }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        yield* textGen.generateTranscriptionPostProcessing({
          cwd: dir,
          prompt: `${MULTILINE_PROMPT}\n& calc.exe`,
          modelSelection: MODEL_SELECTION,
        });

        assert.ok(spawned);
        assert.equal(spawned.options.shell, true);
        assert.deepEqual(spawned.args, []);
        assert.notMatch(spawned.command, /[\r\n]/);
        assert.include(spawned.command, "line1");
        assert.include(spawned.command, "line2");
        assert.include(spawned.command, "line3");
        assert.include(spawned.command, "^&");
      }).pipe(
        Effect.scoped,
        Effect.provide(NodeServices.layer),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
        Effect.provideService(SpawnExecutableResolution, (cmd) => cmd),
      ),
  );
});
