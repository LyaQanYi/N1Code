import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ManagedUpdatesPolicy } from "@n1code/contracts";
import * as HostProcess from "@n1code/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Terminal from "effect/Terminal";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { afterEach, vi } from "vite-plus/test";
import * as BootService from "../cloud/bootService.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import { pinnedRuntimePaths, prunePinnedRuntimes } from "../cloud/pinnedRuntime.ts";
import {
  posixLauncherScript,
  readPosixLauncherTarget,
  resolveLauncherPath,
} from "../cloud/pinnedRuntimeLaunchers.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  repointLauncher,
  resolveMirrorVersion,
  resolveNewestRelease,
  runUpdate,
} from "./update.ts";

const asTerminal = Effect.acquireRelease(
  Effect.sync(() =>
    [process.stdin, process.stdout].map((stream) => {
      const descriptor = Object.getOwnPropertyDescriptor(stream, "isTTY");
      Object.defineProperty(stream, "isTTY", { configurable: true, value: true });
      return { stream, descriptor };
    }),
  ),
  (saved) =>
    Effect.sync(() => {
      for (const { stream, descriptor } of saved) {
        if (descriptor === undefined) Reflect.deleteProperty(stream, "isTTY");
        else Object.defineProperty(stream, "isTTY", descriptor);
      }
    }),
);

const answering = (text: string) =>
  Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Queue.unbounded<Terminal.Size, Cause.Done>(),
    readInput: Effect.gen(function* () {
      const input = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
      yield* Queue.offer(input, {
        input: Option.some(text),
        key: { name: text, ctrl: false, meta: false, shift: false },
      });
      return input;
    }),
    readLine: Effect.succeed(text),
    display: () => Effect.void,
  });

// lsof listing one process, so prune sees a process list in which no runtime is running.
const unrelatedLsof = ProcessRunner.ProcessRunner.of({
  run: () =>
    Effect.succeed({
      stdout: "p1\nftxt\nn/usr/bin/true\n",
      stderr: "",
      code: ChildProcessSpawner.ExitCode(0),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    }),
});

afterEach(() => vi.restoreAllMocks());

it.effect("authenticates each release page until the requested channel is found", () =>
  Effect.gen(function* () {
    const pages: string[] = [];
    const httpClient = HttpClient.make((request) => {
      const url = new URL(request.url);
      assert.equal(url.origin, "https://api.github.com");
      assert.equal(url.pathname, "/repos/LyaQanYi/N1Code/releases");
      assert.equal(request.headers.accept, "application/vnd.github+json");
      assert.equal(request.headers.authorization, "Bearer gh-token");
      const page = url.searchParams.get("page") ?? "";
      pages.push(page);
      const release =
        page === "1" ? { tag_name: "v1.2.4" } : { tag_name: "v1.2.3", prerelease: false };
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json([release])));
    });
    const release = yield* resolveNewestRelease("stable").pipe(
      Effect.provideService(HostProcess.Environment, { GH_TOKEN: "gh-token" }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    assert.deepStrictEqual(release, { version: "1.2.3", channel: "stable" });
    assert.deepStrictEqual(pages, ["1", "2"]);
  }),
);

it.effect("reads the newest version from the update feed file a mirror publishes", () =>
  Effect.gen(function* () {
    const requested: string[] = [];
    const mirror = {
      organization: "Example Corp",
      feedUrl: "https://updates.example.com/t3code/?token=abc",
    };
    const resolve = (
      channel: "stable" | "nightly" | "preview",
      platform: NodeJS.Platform,
      arch: string,
      feed: string,
    ) =>
      resolveMirrorVersion(mirror, channel).pipe(
        Effect.map((version): string => version),
        Effect.catchTags({ CliUpdateError: (error) => Effect.succeed(`error: ${error.reason}`) }),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Architecture, arch),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            requested.push(request.url);
            return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(feed)));
          }),
        ),
      );

    assert.equal(
      yield* resolve("stable", "darwin", "arm64", "version: 1.4.0\nfiles: []\n"),
      "1.4.0",
    );
    assert.equal(
      yield* resolve("nightly", "linux", "arm64", "version: '1.5.0-nightly.20261101.2'\n"),
      "1.5.0-nightly.20261101.2",
    );
    assert.deepStrictEqual(requested, [
      "https://updates.example.com/t3code/latest-mac.yml?token=abc",
      "https://updates.example.com/t3code/nightly-linux-arm64.yml?token=abc",
    ]);
    // A feed for the wrong track is not trusted to mean the requested one.
    assert.include(
      yield* resolve("stable", "win32", "x64", "version: 1.5.0-nightly.20261101.2\n"),
      "Could not read latest.yml from Example Corp's update mirror.",
    );
    assert.include(yield* resolve("preview", "win32", "x64", ""), "has no preview builds");
  }),
);

it.layer(NodeServices.layer)("t3 update under a managed policy", (it) => {
  const runWithPolicy = (
    updates: ManagedUpdatesPolicy,
    input: { readonly channel?: "stable" | "nightly"; readonly requestedVersion?: string } = {},
    httpClient = HttpClient.make(() => Effect.die("unexpected release lookup")),
  ) =>
    runUpdate({
      baseDir: "/unused",
      logsDir: "/unused",
      databasePath: "/unused",
      serverRuntimeStatePath: "/unused",
      channel: input.channel,
      requestedVersion: input.requestedVersion,
      allowDowngrade: false,
      assumeYes: true,
    }).pipe(
      Effect.flip,
      Effect.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest({
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { updates },
          }),
          // Refusals happen before the update touches the network, the service, or a process.
          Layer.mock(BootService.BootService, {}),
          Layer.mock(ProcessRunner.ProcessRunner, {}),
          Layer.succeed(HttpClient.HttpClient, httpClient),
        ),
      ),
    );

  it.effect("refuses to update when updates are off", () =>
    Effect.gen(function* () {
      const error = yield* runWithPolicy({ mode: "off" });
      assert.equal(error.message, "Example Corp manages N1 Code updates.");
    }),
  );

  it.effect("refuses nightly releases when the policy disallows them", () =>
    Effect.gen(function* () {
      const byChannel = yield* runWithPolicy(
        { mode: "auto", allowNightly: false },
        { channel: "nightly" },
      );
      const byVersion = yield* runWithPolicy(
        { mode: "auto", allowNightly: false },
        { channel: "stable", requestedVersion: "1.2.0-nightly.20261028.1" },
      );
      for (const error of [byChannel, byVersion]) {
        assert.equal(
          error.message,
          "Example Corp manages N1 Code updates. Only stable releases can be installed.",
        );
      }
    }),
  );

  it.effect("looks for updates on the policy's mirror, never the public releases", () =>
    Effect.gen(function* () {
      const requested: string[] = [];
      const error = yield* runWithPolicy(
        { mode: "auto", feedUrl: "https://updates.example.com/t3code" },
        { channel: "stable" },
        HttpClient.make((request) => {
          requested.push(new URL(request.url).origin);
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
          );
        }),
      );
      assert.include(error.message, "from Example Corp's update mirror");
      assert.deepStrictEqual(requested, ["https://updates.example.com"]);

      const mismatch = yield* runWithPolicy(
        { mode: "auto", allowNightly: false, feedUrl: "https://updates.example.com/t3code" },
        { requestedVersion: "1.2.4" },
        HttpClient.make((request) => {
          assert.equal(request.url, "https://updates.example.com/t3code/latest-linux.yml");
          assert.isUndefined(request.headers.authorization);
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("version: 1.2.3\n")),
          );
        }),
      ).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Architecture, "x64"),
        Effect.provideService(HostProcess.Environment, { GH_TOKEN: "gh-token" }),
      );
      assert.include(mismatch.message, "Only stable releases can be installed.");
    }),
  );
});

it.layer(NodeServices.layer)("t3 update launcher", (it) => {
  it.effect("replaces a legacy symlink with a script that execs the new version", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const oldExe = path.join(root, "runtime/versions/1.0.0/t3");
      const newExe = path.join(root, "runtime/versions/2.0.0/t3");
      const launcher = path.join(root, "bin/t3");
      for (const file of [oldExe, newExe]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.symlink(oldExe, launcher);

      const repointed = yield* repointLauncher({
        launchedAs: launcher,
        baseDir: root,
        targetEntryPath: newExe,
      });

      assert.deepStrictEqual(Option.getOrUndefined(repointed), launcher);
      assert.equal(yield* fs.readFileString(launcher), posixLauncherScript(newExe));
      // Replaced, not written through.
      assert.equal(yield* fs.readFileString(oldExe), "");
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("repoints a recorded Windows launcher outside PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const baseDir = path.join(root, "home");
      const runtimeDir = path.join(baseDir, "runtime");
      const launcher = path.join(root, "custom bin", "t3.cmd");
      const launchedAs = path.join(runtimeDir, "versions", "1.0.0", "t3.exe");
      const targetEntryPath = path.join(runtimeDir, "versions", "2.0.0", "t3.exe");
      yield* fs.makeDirectory(runtimeDir, { recursive: true });
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.writeFileString(launcher, `@echo off\r\n"${launchedAs}" %*`);
      yield* fs.writeFileString(path.join(runtimeDir, "launchers"), `${launcher}\r\n`);

      const repointed = yield* repointLauncher({ launchedAs, baseDir, targetEntryPath });

      assert.equal(Option.getOrUndefined(repointed), launcher);
      assert.equal(yield* fs.readFileString(launcher), `@echo off\r\n"${targetEntryPath}" %*`);
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
    ),
  );

  it.effect("repoints a Windows n1.cmd launcher both when recorded and when found on PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const baseDir = path.join(root, "home");
      const runtimeDir = path.join(baseDir, "runtime");
      const v1 = path.join(runtimeDir, "versions", "1.0.0", "t3.exe");
      const v2 = path.join(runtimeDir, "versions", "2.0.0", "t3.exe");
      const v3 = path.join(runtimeDir, "versions", "3.0.0", "t3.exe");

      // Case 1: recorded n1.cmd outside PATH (e.g. written by install.ps1).
      const recordedShim = path.join(root, "recorded bin", "n1.cmd");
      yield* fs.makeDirectory(runtimeDir, { recursive: true });
      yield* fs.makeDirectory(path.dirname(recordedShim), { recursive: true });
      yield* fs.writeFileString(recordedShim, `@echo off\r\n"${v1}" %*`);
      yield* fs.writeFileString(path.join(runtimeDir, "launchers"), `${recordedShim}\r\n`);

      const repointedRecorded = yield* repointLauncher({
        launchedAs: v1,
        baseDir,
        targetEntryPath: v2,
      }).pipe(Effect.provideService(HostProcess.Environment, { PATH: "" }));
      assert.equal(Option.getOrUndefined(repointedRecorded), recordedShim);
      assert.equal(yield* fs.readFileString(recordedShim), `@echo off\r\n"${v2}" %*`);

      // Case 2: unrecorded n1.cmd discovered via PATH.
      const pathBin = path.join(root, "path bin");
      const pathShim = path.join(pathBin, "n1.cmd");
      yield* fs.makeDirectory(pathBin, { recursive: true });
      yield* fs.writeFileString(pathShim, `@echo off\r\n"${v2}" %*`);
      yield* fs.writeFileString(path.join(runtimeDir, "launchers"), "");

      const repointedOnPath = yield* repointLauncher({
        launchedAs: v2,
        baseDir,
        targetEntryPath: v3,
      }).pipe(Effect.provideService(HostProcess.Environment, { PATH: pathBin }));
      assert.equal(Option.getOrUndefined(repointedOnPath), pathShim);
      assert.equal(yield* fs.readFileString(pathShim), `@echo off\r\n"${v3}" %*`);
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "finds the script that ran this executable and rewrites it, keeping aliases and arguments",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" }),
        );
        // A quote and a space in the home path exercise the script's quoting.
        const home = path.join(root, "it's home");
        const entry = (version: string) => path.join(home, "runtime/versions", version, "t3");
        for (const version of ["1.0.0", "2.0.0"]) {
          yield* fs.makeDirectory(path.dirname(entry(version)), { recursive: true });
          yield* fs.writeFileString(entry(version), '#!/bin/sh\nprintf \'[%s]\\n\' "$0" "$@"\n', {
            mode: 0o755,
          });
        }
        const launcher = path.join(root, "bin/t3");
        const alias = path.join(root, "alias/t3");
        yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
        yield* fs.makeDirectory(path.dirname(alias), { recursive: true });
        yield* fs.writeFileString(launcher, posixLauncherScript(entry("1.0.0")), { mode: 0o755 });
        yield* fs.symlink(launcher, alias);
        const repoint = (environment: Record<string, string>) =>
          repointLauncher({
            // The script execs by absolute path, so argv0 names the executable.
            launchedAs: entry("1.0.0"),
            baseDir: home,
            targetEntryPath: entry("2.0.0"),
          }).pipe(Effect.provideService(HostProcess.Environment, environment));

        assert.equal(
          Option.getOrUndefined(yield* repoint({ PATH: path.dirname(alias) })),
          launcher,
        );
        assert.equal(yield* fs.readLink(alias), launcher);
        const args = ["two words", "it's quoted", "", "*", "$HOME"];
        assert.equal(
          yield* spawner.string(ChildProcess.make(alias, args, { cwd: root })),
          [entry("2.0.0"), ...args].map((arg) => `[${arg}]\n`).join(""),
        );

        // Like the shell, a relative PATH entry resolves from the working directory, and a
        // script nobody can execute is passed over.
        const unrunnable = path.join(root, "unrunnable/t3");
        yield* fs.makeDirectory(path.dirname(unrunnable), { recursive: true });
        yield* fs.writeFileString(unrunnable, posixLauncherScript(entry("2.0.0")), { mode: 0o644 });
        yield* fs.writeFileString(launcher, posixLauncherScript(entry("2.0.0")), { mode: 0o755 });
        const relative = yield* repointLauncher({
          launchedAs: entry("2.0.0"),
          baseDir: home,
          targetEntryPath: entry("1.0.0"),
        }).pipe(
          Effect.provideService(HostProcess.Environment, {
            PATH: `${path.dirname(unrunnable)}:bin`,
          }),
          Effect.provideService(HostProcess.WorkingDirectory, root),
        );
        assert.equal(Option.getOrUndefined(relative), launcher);
        assert.equal(yield* fs.readFileString(unrunnable), posixLauncherScript(entry("2.0.0")));

        // An edited script is the user's own wrapper now.
        const edited = `${posixLauncherScript(entry("1.0.0"))}# mine\n`;
        yield* fs.writeFileString(launcher, edited);
        assert.isTrue(Option.isNone(yield* repoint({ PATH: path.dirname(launcher) })));
        assert.equal(yield* fs.readFileString(launcher), edited);
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect.each([
    { name: "no launcher records", recorded: undefined },
    { name: "an empty launcher record", recorded: "" },
    { name: "whole launcher records", recorded: "/opt/t3\n" },
    { name: "Windows launcher records", recorded: "C:\\t3.cmd\r\n" },
    // An interrupted append cut this record short.
    { name: "an unterminated launcher record", recorded: "/opt/t" },
    // Another process's append is cut short after t3 update reads the records.
    { name: "a record cut short after the read", recorded: "/opt/t3\n", cut: "/opt/t" },
  ])("keeps the runtime a repointed launcher off PATH points at with $name", ({ recorded, cut }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      yield* TestClock.setTime(Duration.toMillis(Duration.days(1)));
      for (const version of ["1.0.0", "2.0.0"]) {
        const directory = path.join(root, "runtime/versions", version);
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(path.join(directory, "t3"), "");
        yield* fs.writeFileString(path.join(directory, ".install-complete"), `${version}\n`);
        yield* fs.utimes(path.join(directory, ".install-complete"), 0, 0);
      }
      if (recorded !== undefined) {
        yield* fs.writeFileString(path.join(root, "runtime/launchers"), recorded);
      }
      // A launcher in the T3 home itself, which neither PATH nor the default bin dir reaches.
      const launcher = path.join(root, "t3");
      yield* fs.symlink(path.join(root, "runtime/versions/1.0.0/t3"), launcher);

      const launchersFile = path.join(root, "runtime/launchers");
      yield* repointLauncher({
        launchedAs: launcher,
        baseDir: root,
        targetEntryPath: path.join(root, "runtime/versions/2.0.0/t3"),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (file, encoding) =>
            fs
              .readFileString(file, encoding)
              .pipe(
                Effect.tap(() =>
                  cut === undefined || file !== launchersFile
                    ? Effect.void
                    : fs.writeFileString(file, cut, { flag: "a" }),
                ),
              ),
        }),
      );
      // A later server start prunes with no idea how this machine launches t3.
      const removed = yield* prunePinnedRuntimes({ baseDir: root, keep: [] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, unrelatedLsof),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(HostProcess.HomeDirectory, root),
      );

      assert.deepStrictEqual(removed, ["1.0.0"]);
      assert.equal(
        yield* readPosixLauncherTarget(launcher),
        path.join(root, "runtime/versions/2.0.0/t3"),
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("leaves a plain copy or a foreign symlink alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const newExe = path.join(root, "runtime/versions/2.0.0/t3");
      const copy = path.join(root, "copy/t3");
      const foreign = path.join(root, "foreign/t3");
      const elsewhere = path.join(root, "elsewhere/t3");
      const otherHome = path.join(root, "other/runtime/versions/1.0.0/t3");
      const otherLauncher = path.join(root, "other/bin/t3");
      for (const file of [newExe, copy, elsewhere, otherHome]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(foreign), { recursive: true });
      yield* fs.symlink(elsewhere, foreign);
      yield* fs.makeDirectory(path.dirname(otherLauncher), { recursive: true });
      yield* fs.symlink(otherHome, otherLauncher);

      for (const launchedAs of [copy, foreign, otherLauncher, undefined]) {
        const repointed = yield* repointLauncher({
          launchedAs,
          baseDir: root,
          targetEntryPath: newExe,
        });
        assert.equal(repointed._tag, "None", launchedAs ?? "undefined");
      }
      assert.equal(yield* fs.readLink(foreign), elsewhere);
      assert.equal(yield* fs.readLink(otherLauncher), otherHome);
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("finds the launcher a bare command name resolved to on PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const delimiter = (yield* HostProcess.Platform) === "win32" ? ";" : ":";
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const launcher = path.join(root, "bin/t3");
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.writeFileString(launcher, "", { mode: 0o755 });

      const bare = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "t3"),
        Effect.provideService(HostProcess.Environment, {
          PATH: [path.join(root, "missing"), path.join(root, "bin")].join(delimiter),
        }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );
      const relative = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "./bin/t3"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );
      const absent = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "t3"),
        Effect.provideService(HostProcess.Environment, { PATH: path.join(root, "missing") }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );

      assert.equal(bare, launcher);
      assert.equal(relative, launcher);
      assert.equal(absent, undefined);
    }),
  );
});

it.layer(NodeServices.layer)("t3 update checks the database before switching", (it) => {
  const preflightOutput = (stdout: string, code = 0) => ({
    stdout,
    stderr: code === 0 ? "" : "Unknown command: __service-preflight",
    code: ChildProcessSpawner.ExitCode(code),
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
  });
  const blockedReason = "This database has migrations that t3@0.0.8 does not know: 79_example.";

  it.effect.each([
    {
      name: "installs an older target that accepts this database",
      targetVersion: "0.0.8",
      launcherProtocol: 3,
      preflight: preflightOutput(
        JSON.stringify({ status: "ready", version: "0.0.8", launcherProtocol: 3 }),
      ),
      failure: undefined,
    },
    {
      name: "refuses an older target the database is too new for",
      targetVersion: "0.0.8",
      launcherProtocol: 3,
      preflight: preflightOutput(
        JSON.stringify({ status: "blocked", version: "0.0.8", reason: blockedReason }),
      ),
      failure: blockedReason,
    },
    {
      name: "refuses an older target too old to check the database",
      targetVersion: "0.0.8",
      launcherProtocol: 3,
      preflight: preflightOutput("", 1),
      failure:
        "n1@0.0.8 could not confirm it supports this database (its check exited with code 1), so n1 did not switch to it.",
    },
    {
      // Newer builds keep accepting the current launcher protocol, which may drop 3.
      name: "checks a newer target with the current launcher protocol",
      targetVersion: "99.0.0",
      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      preflight: preflightOutput(
        JSON.stringify({
          status: "ready",
          version: "99.0.0",
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        }),
      ),
      failure: undefined,
    },
  ])("$name", ({ targetVersion, launcherProtocol, preflight, failure }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const databasePath = path.join(baseDir, "userdata", "statev2.sqlite");
      const runtime = pinnedRuntimePaths(path, baseDir, targetVersion, "linux");
      yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
      yield* fs.writeFileString(runtime.entryPath, "");
      yield* fs.writeFileString(runtime.sentinelPath, `${targetVersion}\n`);
      yield* fs.writeFileString(
        path.join(runtime.versionDir, ".release-channel"),
        `${targetVersion} stable\n`,
      );
      const service = Layer.mock(BootService.BootService, {
        status: Effect.succeed<BootService.BootServiceStatus>({
          supported: true,
          installed: false,
          current: false,
          unitPath: path.join(baseDir, "t3code.service"),
          logPath: path.join(baseDir, "boot-service.log"),
        }),
      });
      const preflightArgs: Array<ReadonlyArray<string>> = [];
      const runner = ProcessRunner.ProcessRunner.of({
        run: (input) => {
          if (input.args?.includes("__service-preflight") === true) {
            preflightArgs.push(input.args);
            return Effect.succeed(preflight);
          }
          // A target's --version always answers, whatever its database support.
          return input.args?.includes("--version") === true
            ? Effect.succeed(preflightOutput(`n1 v${targetVersion}\n`))
            : unrelatedLsof.run(input);
        },
      });

      const exit = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath,
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: undefined,
        requestedVersion: targetVersion,
        allowDowngrade: true,
        assumeYes: true,
      }).pipe(
        Effect.exit,
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, runner),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("unexpected release lookup")),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

      const error = Option.getOrUndefined(Exit.findErrorOption(exit));
      assert.equal(error?.message, failure);
      assert.equal(Exit.isSuccess(exit), failure === undefined);
      assert.deepEqual(preflightArgs, [
        [
          "__service-preflight",
          "--database-path",
          databasePath,
          "--launcher-protocol",
          String(launcherProtocol),
        ],
      ]);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
    ),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "rejects a planted fake binary outputting t3 v<ver> and keeps the prior runtime and launcher intact",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const realRunner = yield* ProcessRunner.make();
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "n1-update-identity-" }),
        );
        const baseDir = path.join(root, "home");
        const databasePath = path.join(baseDir, "userdata", "statev2.sqlite");
        const priorRuntime = pinnedRuntimePaths(path, baseDir, "1.0.0", "linux");
        const targetRuntime = pinnedRuntimePaths(path, baseDir, "99.0.0", "linux");
        const launcher = path.join(root, "bin", "n1");
        const preflightMarker = path.join(root, "preflight-called");
        yield* fs.makeDirectory(priorRuntime.versionDir, { recursive: true });
        yield* fs.writeFileString(priorRuntime.entryPath, '#!/bin/sh\nprintf "n1 v1.0.0\\n"\n', {
          mode: 0o755,
        });
        yield* fs.writeFileString(priorRuntime.sentinelPath, "1.0.0\n");
        yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
        yield* fs.writeFileString(launcher, posixLauncherScript(priorRuntime.entryPath), {
          mode: 0o755,
        });
        yield* fs.makeDirectory(targetRuntime.versionDir, { recursive: true });
        yield* fs.writeFileString(
          targetRuntime.entryPath,
          [
            "#!/bin/sh",
            'if [ "$1" = "--version" ]; then',
            '  printf "t3 v99.0.0\\n"',
            "  exit 0",
            "fi",
            `touch '${preflightMarker}'`,
            `printf '{"status":"ready","version":"99.0.0","launcherProtocol":${SERVICE_LAUNCHER_PROTOCOL}}\\n'`,
            "",
          ].join("\n"),
          { mode: 0o755 },
        );
        yield* fs.writeFileString(targetRuntime.sentinelPath, "99.0.0\n");
        yield* fs.writeFileString(
          path.join(targetRuntime.versionDir, ".release-channel"),
          "99.0.0 stable\n",
        );
        const service = Layer.mock(BootService.BootService, {
          status: Effect.succeed<BootService.BootServiceStatus>({
            supported: true,
            installed: true,
            current: false,
            installedVersion: "1.0.0",
            installedBaseDir: baseDir,
            unitPath: path.join(baseDir, "n1code.service"),
            logPath: path.join(baseDir, "boot-service.log"),
          }),
          install: () => Effect.die("BootService.install must not run for an impostor binary"),
        });

        const error = yield* runUpdate({
          baseDir,
          logsDir: baseDir,
          databasePath,
          serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
          channel: undefined,
          requestedVersion: "99.0.0",
          allowDowngrade: false,
          assumeYes: true,
        }).pipe(
          Effect.flip,
          Effect.provide(
            Layer.mergeAll(
              service,
              Layer.succeed(ProcessRunner.ProcessRunner, realRunner),
              ManagedPolicy.layerTest(),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.die("unexpected release lookup")),
              ),
              Layer.fresh(TestConsole.layer),
            ),
          ),
          Effect.provideService(HostProcess.InvokedAs, launcher),
        );

        assert.equal(error._tag, "PinnedRuntimeInstallError");
        assert.include(error.message, "verifying the pinned n1 runtime");
        assert.isFalse(yield* fs.exists(preflightMarker));
        assert.equal(yield* readPosixLauncherTarget(launcher), priorRuntime.entryPath);
        assert.isTrue(yield* fs.exists(priorRuntime.entryPath));
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.IsExecutable, true),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
      ),
  );

  it.effect("does not blame GH_TOKEN when a custom release base URL answers 401", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-mirror-401-" });
      const service = Layer.mock(BootService.BootService, {
        status: Effect.succeed<BootService.BootServiceStatus>({
          supported: true,
          installed: false,
          current: false,
          unitPath: path.join(baseDir, "t3code.service"),
          logPath: path.join(baseDir, "boot-service.log"),
        }),
      });

      const error = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath: path.join(baseDir, "userdata", "statev2.sqlite"),
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: undefined,
        requestedVersion: "99.0.0",
        allowDowngrade: false,
        assumeYes: true,
      }).pipe(
        Effect.flip,
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, unrelatedLsof),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => {
                if (new URL(request.url).origin === "https://api.github.com") {
                  return Effect.succeed(
                    HttpClientResponse.fromWeb(
                      request,
                      Response.json({ tag_name: "v99.0.0", prerelease: false }),
                    ),
                  );
                }
                assert.equal(new URL(request.url).origin, "https://mirror.example.com");
                assert.isUndefined(request.headers.authorization);
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response("Unauthorized", { status: 401 }),
                  ),
                );
              }),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

      assert.notInclude(error.message, "GitHub rejected");
      assert.equal(error._tag, "PinnedRuntimeInstallError");
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provideService(HostProcess.Environment, {
        PATH: "",
        GH_TOKEN: "gh-secret",
        T3CODE_RELEASE_BASE_URL: "https://mirror.example.com/t3code",
      }),
    ),
  );

  it.effect(
    "filters prerelease flags and SemVer prerelease suffixes from stable across pages while supporting preview, nightly, and explicit pins",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const page1 = [
          { tag_name: "v0.1.2-preview.20261001.1", draft: true, prerelease: true },
          { tag_name: "v0.1.1", prerelease: true },
          { tag_name: "v0.1.1-rc.1", prerelease: false },
          { tag_name: "v0.1.1-beta.1" },
          { tag_name: "v0.1.1-nightly.20261001.1", prerelease: true },
        ];
        const page2 = [
          { tag_name: "v0.1.0-preview.20260930.1", prerelease: true },
          { tag_name: "v0.1.0", prerelease: false },
        ];
        const pagesSeen: number[] = [];
        const pagedClient = HttpClient.make((request) => {
          const url = new URL(request.url);
          const page = Number(url.searchParams.get("page") ?? "1");
          pagesSeen.push(page);
          const payload = page === 1 ? page1 : page === 2 ? page2 : [];
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(JSON.stringify(payload))),
          );
        });

        // Stable skips v0.1.1 (prerelease: true), -rc.1, -beta.1, nightly, and draft on page 1,
        // then paginates to page 2 and selects v0.1.0.
        const stable = yield* resolveNewestRelease("stable").pipe(
          Effect.provideService(HttpClient.HttpClient, pagedClient),
          Effect.provideService(HostProcess.Environment, {}),
        );
        assert.deepStrictEqual(stable, { version: "0.1.0", channel: "stable" });
        assert.deepEqual(pagesSeen, [1, 2]);

        // Nightly and preview channels propagate their resolved channels alongside the version.
        const nightly = yield* resolveNewestRelease("nightly").pipe(
          Effect.provideService(HttpClient.HttpClient, pagedClient),
          Effect.provideService(HostProcess.Environment, {}),
        );
        assert.deepStrictEqual(nightly, {
          version: "0.1.1-nightly.20261001.1",
          channel: "nightly",
        });
        const preview = yield* resolveNewestRelease("preview").pipe(
          Effect.provideService(HttpClient.HttpClient, pagedClient),
          Effect.provideService(HostProcess.Environment, {}),
        );
        assert.deepStrictEqual(preview, { version: "0.1.1", channel: "preview" });
        const previewWithDraft = yield* resolveNewestRelease("preview", "gh-token").pipe(
          Effect.provideService(HttpClient.HttpClient, pagedClient),
          Effect.provideService(HostProcess.Environment, {}),
        );
        assert.deepStrictEqual(previewWithDraft, {
          version: "0.1.2-preview.20261001.1",
          channel: "preview",
        });

        // Mirror stable feed rejects SemVer prerelease suffixes like -rc.1.
        const mirrorError = yield* resolveMirrorVersion(
          { organization: "Example Corp", feedUrl: "https://mirror.example.com/n1" },
          "stable",
        ).pipe(
          Effect.flip,
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response("version: 0.1.1-rc.1\n")),
              ),
            ),
          ),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Architecture, "x64"),
        );
        assert.include(mirrorError.message, "Could not read latest-linux.yml");

        // Explicit prerelease pin (e.g. `n1 update 99.0.0-rc.1`) requires preview confirmation
        // from stable and succeeds once confirmed in an interactive terminal.
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-update-pin-" });
        const targetVersion = "99.0.0-rc.1";
        const runtime = pinnedRuntimePaths(path, baseDir, targetVersion, "linux");
        yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
        yield* fs.writeFileString(runtime.entryPath, "#!/bin/sh\n", { mode: 0o755 });
        yield* fs.writeFileString(runtime.sentinelPath, `${targetVersion}\n`);
        const runner = ProcessRunner.ProcessRunner.of({
          run: (input) =>
            Effect.succeed({
              stdout:
                input.args[0] === "--version"
                  ? `n1 v${targetVersion}\n`
                  : JSON.stringify({
                      status: "ready",
                      version: targetVersion,
                      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
                    }),
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            }),
        });
        const service = Layer.succeed(
          BootService.BootService,
          BootService.BootService.of({
            status: Effect.succeed({
              supported: true,
              installed: false,
              current: false,
              unitPath: path.join(baseDir, "unit"),
              logPath: path.join(baseDir, "boot.log"),
            }),
            install: () => Effect.die("unexpected install"),
            restart: Effect.die("unexpected restart"),
            withStopped: (operation) => operation,
            uninstall: Effect.die("unexpected uninstall"),
          }),
        );
        const pinLayers = Layer.mergeAll(
          service,
          Layer.succeed(ProcessRunner.ProcessRunner, runner),
          ManagedPolicy.layerTest(),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("unexpected network request for cached explicit pin")),
          ),
          Layer.fresh(TestConsole.layer),
        );
        const pinInput = {
          baseDir,
          logsDir: path.join(baseDir, "logs"),
          databasePath: path.join(baseDir, "userdata", "statev2.sqlite"),
          serverRuntimeStatePath: path.join(baseDir, "userdata", "server-runtime.json"),
          channel: undefined,
          requestedVersion: targetVersion,
          allowDowngrade: false,
          assumeYes: true,
        };
        const nonInteractiveError = yield* runUpdate(pinInput).pipe(
          Effect.flip,
          Effect.provide(pinLayers),
        );
        assert.include(
          nonInteractiveError.message,
          "Refusing to install a preview build without confirmation",
        );

        const stderrOutput: string[] = [];
        const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
          stderrOutput.push(String(chunk));
          return true;
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* asTerminal;
            yield* runUpdate(pinInput).pipe(
              Effect.provideService(Terminal.Terminal, answering("y")),
              Effect.provide(pinLayers),
            );
          }),
        );
        stderrSpy.mockRestore();
        assert.include(stderrOutput.join(""), `${targetVersion} (preview)`);
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Architecture, "x64"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
      ),
  );

  it.effect.each([
    {
      label: "prerelease-flagged v0.1.1",
      release: { tag_name: "v0.1.1", prerelease: true },
      version: "0.1.1",
    },
    {
      label: "SemVer prerelease v1.2.4-rc.1",
      release: { tag_name: "v1.2.4-rc.1", prerelease: false },
      version: "1.2.4-rc.1",
    },
  ])(
    "propagates preview channel for $label into confirmation, non-TTY refusal, and progress output",
    ({ release, version }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-update-preview-" });
        const runtime = pinnedRuntimePaths(path, baseDir, version, "linux");
        yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
        yield* fs.writeFileString(runtime.entryPath, "#!/bin/sh\n", { mode: 0o755 });
        yield* fs.writeFileString(runtime.sentinelPath, `${version}\n`);
        let runnerCalls = 0;
        const runner = ProcessRunner.ProcessRunner.of({
          run: (input) => {
            runnerCalls += 1;
            if (input.args?.includes("__service-preflight") === true) {
              return Effect.succeed({
                stdout: JSON.stringify({
                  status: "ready",
                  version,
                  launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
                }),
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              });
            }
            if (input.args?.includes("--version") === true) {
              return Effect.succeed({
                stdout: `n1 v${version}\n`,
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              });
            }
            return unrelatedLsof.run(input);
          },
        });
        const service = Layer.mock(BootService.BootService, {
          status: Effect.succeed<BootService.BootServiceStatus>({
            supported: true,
            installed: false,
            current: false,
            unitPath: path.join(baseDir, "n1code.service"),
            logPath: path.join(baseDir, "boot-service.log"),
          }),
        });
        const httpClient = HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, Response.json([release]))),
        );
        const updateInput = {
          baseDir,
          logsDir: path.join(baseDir, "logs"),
          databasePath: path.join(baseDir, "userdata", "statev2.sqlite"),
          serverRuntimeStatePath: path.join(baseDir, "userdata", "server-runtime.json"),
          channel: "preview" as const,
          requestedVersion: undefined,
          allowDowngrade: false,
          assumeYes: true,
        };
        const makeLayer = () =>
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, runner),
            ManagedPolicy.layerTest(),
            Layer.succeed(HttpClient.HttpClient, httpClient),
            Layer.fresh(TestConsole.layer),
          );

        const nonInteractive = yield* runUpdate(updateInput).pipe(
          Effect.exit,
          Effect.flatMap((exit) =>
            Effect.map(TestConsole.logLines, (lines) => ({
              exit,
              output: lines.map(String).join("\n"),
            })),
          ),
          Effect.provide(makeLayer()),
        );
        const nonInteractiveError = Option.getOrUndefined(
          Exit.findErrorOption(nonInteractive.exit),
        );
        assert.include(nonInteractive.output, `n1@${version} is a preview build.`);
        assert.include(
          nonInteractiveError?.message ?? "",
          "Refusing to install a preview build without confirmation",
        );
        assert.equal(runnerCalls, 0);

        const declined = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* asTerminal;
            return yield* runUpdate(updateInput).pipe(
              Effect.provideService(Terminal.Terminal, answering("n")),
              Effect.exit,
              Effect.flatMap((exit) =>
                Effect.map(TestConsole.logLines, (lines) => ({
                  exit,
                  output: lines.map(String).join("\n"),
                })),
              ),
              Effect.provide(makeLayer()),
            );
          }),
        );
        assert.isTrue(Exit.isSuccess(declined.exit));
        assert.include(declined.output, `n1@${version} is a preview build.`);
        assert.include(declined.output, "Left as is.");
        assert.equal(runnerCalls, 0);

        const stderrOutput: string[] = [];
        const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
          stderrOutput.push(String(chunk));
          return true;
        });
        const confirmed = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* asTerminal;
            return yield* runUpdate(updateInput).pipe(
              Effect.provideService(Terminal.Terminal, answering("y")),
              Effect.exit,
              Effect.flatMap((exit) =>
                Effect.map(TestConsole.logLines, (lines) => ({
                  exit,
                  output: lines.map(String).join("\n"),
                })),
              ),
              Effect.provide(makeLayer()),
            );
          }),
        );
        stderrSpy.mockRestore();
        assert.isTrue(Exit.isSuccess(confirmed.exit));
        assert.include(confirmed.output, `n1@${version} is a preview build.`);
        assert.include(stderrOutput.join(""), `${version} (preview)`);
        assert.isAbove(runnerCalls, 0);

        const offline = yield* runUpdate({
          ...updateInput,
          channel: undefined,
          requestedVersion: version,
        }).pipe(
          Effect.flip,
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("unexpected lookup for a known preview")),
          ),
          Effect.provide(makeLayer()),
        );
        assert.include(offline.message, "Refusing to install a preview build without confirmation");
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Architecture, "x64"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
      ),
  );

  it.effect(
    "checks GitHub prerelease metadata for explicit pins, including legacy caches and custom archive hosts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-update-explicit-meta-" });
        const service = Layer.mock(BootService.BootService, {
          status: Effect.succeed<BootService.BootServiceStatus>({
            supported: true,
            installed: false,
            current: false,
            unitPath: path.join(baseDir, "n1code.service"),
            logPath: path.join(baseDir, "boot-service.log"),
          }),
        });
        const seenTagUrls: string[] = [];
        const httpClient = HttpClient.make((request) => {
          const url = new URL(request.url);
          if (url.pathname === "/repos/LyaQanYi/N1Code/releases/tags/v0.1.1") {
            seenTagUrls.push(request.url);
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ tag_name: "v0.1.1", prerelease: true }),
              ),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 })),
          );
        });
        const pinInput = {
          baseDir,
          logsDir: path.join(baseDir, "logs"),
          databasePath: path.join(baseDir, "userdata", "statev2.sqlite"),
          serverRuntimeStatePath: path.join(baseDir, "userdata", "server-runtime.json"),
          channel: undefined,
          requestedVersion: "0.1.1",
          allowDowngrade: false,
          assumeYes: true,
        };

        const pinLayers = (client: HttpClient.HttpClient, updates?: ManagedUpdatesPolicy) =>
          Layer.mergeAll(
            service,
            Layer.succeed(
              ProcessRunner.ProcessRunner,
              ProcessRunner.ProcessRunner.of({
                run: (input) => {
                  if (input.args?.includes("--version"))
                    return Effect.succeed(preflightOutput("n1 v0.1.1\n"));
                  if (input.args?.includes("__service-preflight"))
                    return Effect.succeed(
                      preflightOutput(
                        JSON.stringify({
                          status: "ready",
                          version: pinInput.requestedVersion,
                          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
                        }),
                      ),
                    );
                  return unrelatedLsof.run(input);
                },
              }),
            ),
            ManagedPolicy.layerTest(
              updates === undefined
                ? undefined
                : {
                    schemaVersion: 1,
                    organization: "Example Corp",
                    limits: { updates },
                  },
            ),
            Layer.succeed(HttpClient.HttpClient, client),
            Layer.fresh(TestConsole.layer),
          );
        const stableOnly = (client: HttpClient.HttpClient) =>
          runUpdate(pinInput).pipe(
            Effect.flip,
            Effect.provide(pinLayers(client, { mode: "auto", allowNightly: false })),
          );
        const policyError = yield* stableOnly(httpClient);
        assert.equal(
          policyError.message,
          "Example Corp manages N1 Code updates. Only stable releases can be installed.",
        );

        const unavailable = HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 403 }))),
        );
        const rateLimitedError = yield* stableOnly(unavailable);
        assert.include(rateLimitedError.message, "Could not confirm whether n1@0.1.1");
        const customHost = Effect.provideService(HostProcess.Environment, {
          T3CODE_RELEASE_BASE_URL: "https://mirror.example.com/n1",
        });
        assert.equal((yield* stableOnly(httpClient).pipe(customHost)).message, policyError.message);
        assert.equal(
          (yield* stableOnly(unavailable).pipe(customHost)).message,
          policyError.message,
        );

        const nonInteractive = yield* runUpdate(pinInput).pipe(
          Effect.exit,
          Effect.flatMap((exit) =>
            Effect.map(TestConsole.logLines, (lines) => ({
              exit,
              output: lines.map(String).join("\n"),
            })),
          ),
          Effect.provide(pinLayers(httpClient)),
        );
        const nonInteractiveError = Option.getOrUndefined(
          Exit.findErrorOption(nonInteractive.exit),
        );
        assert.include(nonInteractive.output, "n1@0.1.1 is a preview build.");
        assert.include(
          nonInteractiveError?.message ?? "",
          "Refusing to install a preview build without confirmation",
        );

        const stderrOutput: string[] = [];
        const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
          stderrOutput.push(String(chunk));
          return true;
        });
        const confirmedError = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* asTerminal;
            return yield* runUpdate(pinInput).pipe(
              Effect.provideService(Terminal.Terminal, answering("y")),
              Effect.flip,
              Effect.provide(pinLayers(httpClient)),
            );
          }),
        );
        stderrSpy.mockRestore();
        assert.include(stderrOutput.join(""), "0.1.1 (preview)");
        assert.include(confirmedError.message, "No release archive was found for n1@0.1.1");
        const runtime = pinnedRuntimePaths(path, baseDir, pinInput.requestedVersion, "linux");
        yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
        yield* fs.writeFileString(runtime.entryPath, "");
        yield* fs.writeFileString(runtime.sentinelPath, "0.1.1\n");
        assert.equal((yield* stableOnly(httpClient)).message, policyError.message);
        assert.equal((yield* stableOnly(unavailable)).message, policyError.message);
        const cachedPreview = yield* runUpdate(pinInput).pipe(
          Effect.flip,
          Effect.provide(pinLayers(httpClient)),
        );
        assert.include(
          cachedPreview.message,
          "Refusing to install a preview build without confirmation",
        );
        assert.equal(seenTagUrls.length, 6);

        // An offline confirmation is for one switch, not proof that the channel was stable.
        const offline = runUpdate(pinInput).pipe(Effect.provide(pinLayers(unavailable)));
        assert.include((yield* Effect.flip(offline)).message, "unverified release channel");
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* asTerminal;
            yield* offline.pipe(Effect.provideService(Terminal.Terminal, answering("y")));
          }),
        );
        assert.include((yield* Effect.flip(offline)).message, "unverified release channel");

        const stable = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ tag_name: "v0.1.1", prerelease: false }),
            ),
          ),
        );
        yield* runUpdate(pinInput).pipe(Effect.provide(pinLayers(stable)));
        yield* runUpdate(pinInput).pipe(
          Effect.provide(
            pinLayers(
              HttpClient.make(() => Effect.die("unexpected lookup for a known stable release")),
            ),
          ),
        );
        assert.equal((yield* stableOnly(httpClient)).message, policyError.message);
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Architecture, "x64"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
      ),
  );

  it.effect(
    "updates all managed N1 launchers belonging to ~/.n1 together while leaving upstream t3 untouched",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "n1-multi-launcher-" }),
        );
        const n1Home = path.join(root, ".n1");
        const t3Home = path.join(root, ".t3");
        const n1V1 = path.join(n1Home, "runtime/versions/1.0.0/n1");
        const n1V2 = path.join(n1Home, "runtime/versions/2.0.0/n1");
        const t3V1 = path.join(t3Home, "runtime/versions/1.0.0/t3");
        for (const exe of [n1V1, n1V2, t3V1]) {
          yield* fs.makeDirectory(path.dirname(exe), { recursive: true });
          yield* fs.writeFileString(exe, "", { mode: 0o755 });
        }

        const primaryBin = path.join(root, ".local/bin");
        const extraPathBin = path.join(root, "extra-bin");
        const recordedCustomBin = path.join(root, "custom-bin");
        for (const dir of [primaryBin, extraPathBin, recordedCustomBin]) {
          yield* fs.makeDirectory(dir, { recursive: true });
        }
        const primaryN1 = path.join(primaryBin, "n1");
        const extraN1 = path.join(extraPathBin, "n1");
        const recordedN1 = path.join(recordedCustomBin, "n1");
        const upstreamT3 = path.join(primaryBin, "t3");
        yield* fs.writeFileString(primaryN1, posixLauncherScript(n1V1), { mode: 0o755 });
        yield* fs.writeFileString(extraN1, posixLauncherScript(n1V1), { mode: 0o755 });
        yield* fs.symlink(n1V1, recordedN1);
        yield* fs.writeFileString(upstreamT3, posixLauncherScript(t3V1), { mode: 0o755 });
        yield* fs.writeFileString(path.join(n1Home, "runtime/launchers"), `${recordedN1}\n`);

        const repointed = yield* repointLauncher({
          launchedAs: n1V1,
          baseDir: n1Home,
          targetEntryPath: n1V2,
        }).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.HomeDirectory, root),
          Effect.provideService(HostProcess.WorkingDirectory, root),
          Effect.provideService(HostProcess.Environment, {
            HOME: root,
            PATH: `${primaryBin}:${extraPathBin}`,
          }),
        );

        assert.isTrue(Option.isSome(repointed));
        // Every managed N1 launcher for ~/.n1 moved to 2.0.0 together.
        for (const launcher of [primaryN1, extraN1, recordedN1]) {
          assert.equal(yield* fs.readFileString(launcher), posixLauncherScript(n1V2));
        }
        // Upstream t3 launcher pointing into ~/.t3 is completely untouched.
        assert.equal(yield* fs.readFileString(upstreamT3), posixLauncherScript(t3V1));
      }),
  );
});
