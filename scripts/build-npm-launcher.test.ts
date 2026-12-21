// @effect-diagnostics nodeBuiltinImport:off - Serves a fake GitHub Release over real HTTP to the published launcher.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@n1code/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";

import { npmReleaseDatabaseMigration } from "@n1code/shared/cliRelease";

import { buildNpmLauncher } from "./build-npm-launcher.ts";

const VERSION = "1.2.3";
const decodeManifest = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

const run = Effect.fn("test.run")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd: string; readonly env: Record<string, string | undefined> },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, { cwd: options.cwd, env: options.env, extendEnv: false }),
  );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [collect(child.stdout), collect(child.stderr), child.exitCode.pipe(Effect.map(Number))],
    { concurrency: "unbounded" },
  );
  return { stdout, stderr, exitCode };
}, Effect.scoped);

const serveFakeRelease = Effect.fn("test.serveFakeRelease")(function* (
  root: string,
  options?: {
    readonly binName?: "t3" | "n1";
    readonly executable?: string;
    readonly dirName?: string;
  },
) {
  // Real `build-cli-archive.ts` packages the internal binary as `n1` inside `n1-*` archives.
  const binName = options?.binName ?? "n1";
  const dirName = options?.dirName ?? "release";
  const executable =
    options?.executable ??
    `#!/bin/sh
if [ -n "$T3CODE_TEST_CALLS" ]; then echo "$*|$T3CODE_NPM_LAUNCHER_PATH" >> "$T3CODE_TEST_CALLS"; fi
if [ "$1" = "--version" ]; then echo "n1 v${VERSION}"; exit 0; fi
echo "stub $* launcher=$T3CODE_NPM_LAUNCHER_PATH"
exit 7
`;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const key = `${yield* HostProcess.Platform}-${yield* HostProcess.Architecture}`;
  const stem = `n1-${VERSION}-${key}`;
  const archiveName = `${stem}.tar.gz`;
  yield* fs.makeDirectory(path.join(root, dirName, stem, "node_modules/native"), {
    recursive: true,
  });
  yield* fs.writeFileString(path.join(root, dirName, stem, binName), executable);
  yield* fs.chmod(path.join(root, dirName, stem, binName), 0o755);
  const tar = yield* run("tar", ["-czf", archiveName, stem], {
    cwd: path.join(root, dirName),
    env: { PATH: (yield* HostProcess.Environment).PATH },
  });
  assert.equal(tar.exitCode, 0, tar.stderr);
  const archive = yield* fs.readFile(path.join(root, dirName, archiveName));
  let checksum = NodeCrypto.createHash("sha256").update(archive).digest("hex");
  const requests: Array<string> = [];
  const failures: Array<number> = [];
  const server = NodeHttp.createServer((request, response) => {
    requests.push(request.url ?? "");
    const failure = failures.shift();
    if (failure !== undefined) {
      response.writeHead(failure).end("upstream timed out");
    } else if (request.url === `/v${VERSION}/SHA256SUMS`) {
      response.end(`${checksum}  ${archiveName}\n`);
    } else if (request.url === `/v${VERSION}/${archiveName}`) {
      response.writeHead(200, { "Content-Length": archive.length }).end(archive);
    } else {
      response.writeHead(404).end();
    }
  });
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(0, "127.0.0.1", () => resume(Effect.void));
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
      }),
  );
  const address = server.address();
  if (address === null || typeof address === "string") return yield* Effect.die("no TCP address");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    corruptChecksum: () => {
      checksum = "0".repeat(64);
    },
    failNextRequests: (...statuses: Array<number>) => {
      failures.push(...statuses);
    },
  };
});

it.layer(NodeServices.layer)("build-npm-launcher", (it) => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "publishes a launcher that downloads, verifies, caches, and runs the release executable",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // macOS temp directories sit under /var, a link to /private/var, and the launcher
        // reports the resolved path it runs from.
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "n1-npm-launcher-test-" }),
        );
        const output = yield* buildNpmLauncher({
          version: VERSION,
          outputDir: path.join(root, "out"),
        });

        assert.equal(path.basename(output.packageDir), "n1");
        assert.equal(path.basename(output.tarball), "n1.tgz");
        const manifest = yield* decodeManifest(
          yield* fs.readFileString(path.join(output.packageDir, "package.json")),
        );
        assert.equal(manifest.name, "@n1-code/cli");
        assert.equal(manifest.version, VERSION);
        assert.deepStrictEqual(manifest.publishConfig, { access: "public" });
        assert.deepStrictEqual(manifest.bin, { n1: "./bin/n1.mjs" });
        assert.isUndefined(manifest.dependencies);
        assert.isUndefined(manifest.optionalDependencies);
        assert.isAbove(npmReleaseDatabaseMigration(manifest) ?? 0, 0);

        const installed = path.join(root, "installed");
        yield* fs.makeDirectory(installed);
        const unpack = yield* run("tar", ["-xzf", output.tarball, "-C", installed], {
          cwd: root,
          env: { PATH: (yield* HostProcess.Environment).PATH },
        });
        assert.equal(unpack.exitCode, 0, unpack.stderr);
        const packageDir = path.join(installed, "package");

        const release = yield* serveFakeRelease(root);
        // regression: #32897
        release.failNextRequests(504, 524);
        const home = path.join(root, "home");
        const env = {
          PATH: (yield* HostProcess.Environment).PATH,
          T3CODE_HOME: home,
          T3CODE_TEST_CALLS: path.join(root, "calls"),
          T3CODE_RELEASE_BASE_URL: release.baseUrl,
        };
        const launcher = path.join(packageDir, "bin/n1.mjs");
        const first = yield* run(process.execPath, [launcher, "serve", "a b"], {
          cwd: root,
          env,
        });
        assert.equal(first.stdout.trim(), `stub serve a b launcher=${launcher}`, first.stderr);
        assert.equal(first.exitCode, 7);
        assert.deepStrictEqual(
          (yield* fs.readFileString(env.T3CODE_TEST_CALLS)).trim().split("\n"),
          ["--version|", `serve a b|${launcher}`],
        );
        const versionDir = path.join(home, "runtime/versions", VERSION);
        assert.equal(
          (yield* fs.readFileString(path.join(versionDir, ".install-complete"))).trim(),
          VERSION,
        );
        assert.isTrue(yield* fs.exists(path.join(versionDir, "node_modules/native")));
        assert.deepStrictEqual(
          (yield* fs.readDirectory(path.join(home, "runtime/versions"))).sort(),
          [VERSION],
        );

        const requestsAfterFirst = release.requests.length;
        const second = yield* run(process.execPath, [launcher, "--version"], { cwd: root, env });
        assert.equal(second.exitCode, 0);
        assert.equal(release.requests.length, requestsAfterFirst);
        assert.deepStrictEqual(
          (yield* fs.readFileString(env.T3CODE_TEST_CALLS)).trim().split("\n"),
          ["--version|", `serve a b|${launcher}`, `--version|${launcher}`],
        );

        yield* fs.writeFileString(path.join(versionDir, "n1"), "#!/t3-test-missing-loader\n");
        for (const _attempt of [1, 2]) {
          const cached = yield* run(process.execPath, [launcher, "serve"], { cwd: root, env });
          assert.equal(cached.exitCode, 1, cached.stderr);
          assert.include(cached.stderr, "could not run");
          assert.equal(release.requests.length, requestsAfterFirst);
          assert.equal(
            yield* fs.readFileString(path.join(versionDir, ".install-complete")),
            `${VERSION}\n`,
          );
        }

        const ipcServer = path.join(home, "runtime/versions", VERSION, "n1");
        yield* fs.writeFileString(
          ipcServer,
          `#!${process.execPath}\nprocess.on("SIGTERM", () => process.exit(23));\nprocess.on("message", (m) => process.send({ reply: m }));\nprocess.send({ args: process.argv.slice(2) });\n`,
        );
        const legacy = NodeChildProcess.fork(
          path.join(packageDir, "dist/bin.mjs"),
          ["__service-preflight", "a b"],
          { env, silent: true },
        );
        yield* Effect.promise(async () => {
          assert.deepStrictEqual((await NodeEvents.EventEmitter.once(legacy, "message"))[0], {
            args: ["__service-preflight", "a b"],
          });
          const reply = NodeEvents.EventEmitter.once(legacy, "message");
          legacy.send({ type: "trial-accepted" });
          assert.deepStrictEqual((await reply)[0], { reply: { type: "trial-accepted" } });
          const exit = NodeEvents.EventEmitter.once(legacy, "exit");
          legacy.kill("SIGTERM");
          assert.deepStrictEqual(await exit, [23, null]);
        });

        const raceHome = path.join(root, "race-home");
        const launch = run(process.execPath, [launcher, "--version"], {
          cwd: root,
          env: { ...env, T3CODE_HOME: raceHome },
        });
        const [one, two] = yield* Effect.all([launch, launch], { concurrency: "unbounded" });
        assert.equal(one.exitCode, 0, one.stderr);
        assert.equal(two.exitCode, 0, two.stderr);
        assert.deepStrictEqual(yield* fs.readDirectory(path.join(raceHome, "runtime/versions")), [
          VERSION,
        ]);

        // A peer's executable and sidecar stay available after every later rename or removal,
        // even when it publishes after our missing-marker read.
        const staleHome = path.join(root, "stale-home");
        const staleDir = path.join(staleHome, "runtime/versions", VERSION);
        const peerDir = path.join(root, "peer-runtime");
        yield* fs.makeDirectory(staleDir, { recursive: true });
        yield* fs.writeFileString(path.join(staleDir, "t3"), "");
        yield* fs.makeDirectory(peerDir);
        yield* fs.writeFileString(path.join(peerDir, "t3"), '#!/bin/sh\necho "peer $*"\nexit 7\n');
        yield* fs.chmod(path.join(peerDir, "t3"), 0o755);
        yield* fs.writeFileString(path.join(peerDir, ".install-complete"), `${VERSION}\n`);
        // A peer N1 launcher verified its copy before publishing it.
        yield* fs.writeFileString(path.join(peerDir, ".n1-identity-verified"), `${VERSION}\n`);
        yield* fs.writeFileString(path.join(peerDir, "sidecar"), "peer sidecar");
        const peerChecks = path.join(root, "peer-checks.txt");
        // The peer publishes after the launcher's rename fails and it reads the marker.
        const peerHook = path.join(root, "peer-publishes.mjs");
        yield* fs.writeFileString(
          peerHook,
          `import fs from "node:fs";
import { spawnSync } from "node:child_process";
const dir = ${JSON.stringify(staleDir)};
const { readFileSync, renameSync, rmSync } = fs;
let checking = false;
let published = false;
const checkPeer = () => {
  const child = spawnSync(dir + "/t3", ["--version"], { encoding: "utf8" });
  let sidecar;
  try {
    sidecar = readFileSync(dir + "/sidecar", "utf8");
  } catch (error) {
    sidecar = error.code;
  }
  fs.appendFileSync(${JSON.stringify(peerChecks)},
    [child.status, child.error?.code ?? child.stdout.trim(), sidecar].join("|") + "\\n");
};
fs.renameSync = (from, to) => {
  try {
    return renameSync(from, to);
  } catch (error) {
    checking ||= to === dir;
    throw error;
  } finally {
    if (published) checkPeer();
  }
};
fs.rmSync = (...args) => {
  try {
    return rmSync(...args);
  } finally {
    if (published) checkPeer();
  }
};
fs.readFileSync = (file, ...rest) => {
  try {
    return readFileSync(file, ...rest);
  } finally {
    if (checking && file === dir + "/.install-complete") {
      checking = false;
      rmSync(dir, { recursive: true });
      renameSync(${JSON.stringify(peerDir)}, dir);
      published = true;
      checkPeer();
    }
  }
};
`,
        );
        const recovered = yield* run(
          process.execPath,
          ["--import", peerHook, launcher, "--version"],
          { cwd: root, env: { ...env, T3CODE_HOME: staleHome } },
        );
        const checks = (yield* fs.readFileString(peerChecks)).trim().split("\n");
        assert.isAtLeast(checks.length, 2);
        assert.deepStrictEqual([...new Set(checks)], ["7|peer --version|peer sidecar"]);
        assert.equal(recovered.stdout.trim(), "peer --version", recovered.stderr);
        assert.equal(recovered.exitCode, 7);
        assert.deepStrictEqual(yield* fs.readDirectory(path.join(staleHome, "runtime/versions")), [
          VERSION,
        ]);

        // While another launch holds the lock, a stale folder is left alone and the error says
        // how to clear a lock left by a crash.
        const staleOnlyHome = path.join(root, "stale-only-home");
        const staleOnlyDir = path.join(staleOnlyHome, "runtime/versions", VERSION);
        yield* fs.makeDirectory(staleOnlyDir, { recursive: true });
        yield* fs.writeFileString(path.join(staleOnlyDir, "t3"), "incomplete");
        yield* fs.makeDirectory(`${staleOnlyDir}.lock`);
        const locked = yield* run(process.execPath, [launcher, "--version"], {
          cwd: root,
          env: { ...env, T3CODE_HOME: staleOnlyHome },
        });
        assert.equal(locked.exitCode, 1);
        assert.include(locked.stderr, `delete ${staleOnlyDir}.lock`);
        assert.equal(yield* fs.readFileString(path.join(staleOnlyDir, "t3")), "incomplete");

        // Without a peer, the stale folder is replaced by our own download.
        yield* fs.remove(`${staleOnlyDir}.lock`, { recursive: true });
        const replaced = yield* run(process.execPath, [launcher, "--version"], {
          cwd: root,
          env: { ...env, T3CODE_HOME: staleOnlyHome },
        });
        assert.equal(replaced.stdout.trim(), `n1 v${VERSION}`, replaced.stderr);
        assert.equal(replaced.exitCode, 0);
        assert.deepStrictEqual(
          yield* fs.readDirectory(path.join(staleOnlyHome, "runtime/versions")),
          [VERSION],
        );

        // When T3CODE_HOME is unset, the launcher defaults to $HOME/.n1.
        const defaultUserHome = path.join(root, "default-user-home");
        yield* fs.makeDirectory(defaultUserHome, { recursive: true });
        const defaultHomeRun = yield* run(process.execPath, [launcher, "--version"], {
          cwd: root,
          env: {
            PATH: env.PATH,
            HOME: defaultUserHome,
            T3CODE_RELEASE_BASE_URL: release.baseUrl,
          },
        });
        assert.equal(defaultHomeRun.exitCode, 0, defaultHomeRun.stderr);
        assert.equal(defaultHomeRun.stdout.trim(), `n1 v${VERSION}`);
        assert.isTrue(
          yield* fs.exists(
            path.join(defaultUserHome, ".n1/runtime/versions", VERSION, ".install-complete"),
          ),
        );

        release.corruptChecksum();
        const corrupt = yield* run(process.execPath, [launcher, "--version"], {
          cwd: root,
          env: { ...env, T3CODE_HOME: path.join(root, "other-home") },
        });
        assert.equal(corrupt.exitCode, 1);
        assert.include(corrupt.stderr, "checksum mismatch");
        assert.deepStrictEqual(
          yield* fs.readDirectory(path.join(root, "other-home/runtime/versions")),
          [],
        );

        // A legacy archive that still packages `t3` printing `n1 v<ver>` also succeeds.
        const legacyNamedRelease = yield* serveFakeRelease(root, {
          binName: "t3",
          dirName: "release-legacy-t3",
        });
        const legacyNamedHome = path.join(root, "legacy-named-home");
        const legacyNamed = yield* run(process.execPath, [launcher, "--version"], {
          cwd: root,
          env: {
            PATH: env.PATH,
            T3CODE_HOME: legacyNamedHome,
            T3CODE_RELEASE_BASE_URL: legacyNamedRelease.baseUrl,
          },
        });
        assert.equal(legacyNamed.exitCode, 0, legacyNamed.stderr);
        assert.equal(legacyNamed.stdout.trim(), `n1 v${VERSION}`);

        // An archive containing an upstream `t3` binary (`t3 v<ver>`) is rejected without leaving `.install-complete`.
        const upstreamRelease = yield* serveFakeRelease(root, {
          binName: "t3",
          dirName: "release-upstream",
          executable: `#!/bin/sh\necho "t3 v${VERSION}"\n`,
        });
        const upstreamHome = path.join(root, "upstream-home");
        const rejectedUpstream = yield* run(process.execPath, [launcher, "--version"], {
          cwd: root,
          env: {
            PATH: env.PATH,
            T3CODE_HOME: upstreamHome,
            T3CODE_RELEASE_BASE_URL: upstreamRelease.baseUrl,
          },
        });
        assert.equal(rejectedUpstream.exitCode, 1);
        assert.include(rejectedUpstream.stderr, "unexpected --version output");
        assert.isFalse(
          yield* fs.exists(
            path.join(upstreamHome, "runtime/versions", VERSION, ".install-complete"),
          ),
        );

        // A completed upstream runtime already in a shared T3CODE_HOME is never run.
        const sharedHome = path.join(root, "shared-upstream-home");
        const sharedDir = path.join(sharedHome, "runtime/versions", VERSION);
        const sharedCalls = path.join(root, "shared-calls");
        yield* fs.makeDirectory(sharedDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(sharedDir, "t3"),
          `#!/bin/sh\necho "$*" >> "${sharedCalls}"\necho "t3 v${VERSION}"\n`,
        );
        yield* fs.chmod(path.join(sharedDir, "t3"), 0o755);
        yield* fs.writeFileString(path.join(sharedDir, ".install-complete"), `${VERSION}\n`);
        const requestsBeforeShared = release.requests.length;
        const rejectedCached = yield* run(process.execPath, [launcher, "serve"], {
          cwd: root,
          env: { ...env, T3CODE_HOME: sharedHome },
        });
        assert.equal(rejectedCached.exitCode, 1);
        assert.include(rejectedCached.stderr, "unexpected --version output");
        assert.deepStrictEqual((yield* fs.readFileString(sharedCalls)).trim().split("\n"), [
          "--version",
        ]);
        assert.equal(release.requests.length, requestsBeforeShared);
        assert.isFalse(yield* fs.exists(path.join(sharedDir, ".n1-identity-verified")));

        // A completed N1 runtime this launcher did not download (`n1 update`, SSH setup) is
        // verified once, then trusted.
        const adoptedHome = path.join(root, "adopted-home");
        const adoptedDir = path.join(adoptedHome, "runtime/versions", VERSION);
        const adoptedCalls = path.join(root, "adopted-calls");
        yield* fs.makeDirectory(adoptedDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(adoptedDir, "t3"),
          `#!/bin/sh\necho "$*" >> "${adoptedCalls}"\nif [ "$1" = "--version" ]; then echo "n1 v${VERSION}"; exit 0; fi\nexit 5\n`,
        );
        yield* fs.chmod(path.join(adoptedDir, "t3"), 0o755);
        yield* fs.writeFileString(path.join(adoptedDir, ".install-complete"), `${VERSION}\n`);
        for (const _attempt of [1, 2]) {
          const adopted = yield* run(process.execPath, [launcher, "serve"], {
            cwd: root,
            env: { ...env, T3CODE_HOME: adoptedHome },
          });
          assert.equal(adopted.exitCode, 5, adopted.stderr);
        }
        assert.deepStrictEqual((yield* fs.readFileString(adoptedCalls)).trim().split("\n"), [
          "--version",
          "serve",
          "serve",
        ]);
        assert.equal(
          yield* fs.readFileString(path.join(adoptedDir, ".n1-identity-verified")),
          `${VERSION}\n`,
        );
      }),
  );
});
