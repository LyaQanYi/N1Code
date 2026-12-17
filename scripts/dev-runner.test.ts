// @effect-diagnostics nodeBuiltinImport:off - builds real worktree layouts on disk.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NetService from "@n1code/shared/Net";
import * as HostProcess from "@n1code/shared/HostProcess";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import {
  DEFAULT_T3_HOME,
  createDevRunnerEnv,
  resolveModePortOffsets,
  runDevRunnerWithInput,
} from "./dev-runner.ts";

const emptyConfigLayer = ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }));
const netServiceLayer = Layer.succeed(NetService.NetService, {
  canListenOnHost: () => Effect.succeed(true),
  probeListenOnHost: () => Effect.succeed(true),
  isPortAvailableOnLoopback: () => Effect.succeed(true),
  hasListenerOnHost: () => Effect.succeed(false),
  reserveLoopbackPort: () => Effect.succeed(49_152),
  findAvailablePort: (port) => Effect.succeed(port),
});

function mockProcess(exit: number | PlatformError.PlatformError) {
  const exitCode =
    typeof exit === "number"
      ? Effect.succeed(ChildProcessSpawner.ExitCode(exit))
      : Effect.fail(exit);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

// The runner locks its home on disk, so tests never point it at a shared path.
const devServerHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-dev-runner-"));
afterAll(() => NodeFS.rmSync(devServerHome, { recursive: true, force: true }));

const devServerInput = {
  mode: "dev:server",
  t3Home: devServerHome,
  browser: undefined,
  autoBootstrapProjectFromCwd: undefined,
  logWebSocketEvents: undefined,
  host: undefined,
  port: 13_773,
  devUrl: undefined,
  dryRun: false,
  share: false,
  built: false,
  runArgs: ["--inspect", "secret-token-value"],
} as const;

it.layer(NodeServices.layer)("dev-runner", (it) => {
  describe("createDevRunnerEnv", () => {
    it.effect.each(["dev", "dev:web", "dev:desktop"] as const)(
      "pins Vite to the host of the URL it announces in %s mode",
      (mode) =>
        Effect.gen(function* () {
          // An inherited value, like one from .env, must not move Vite's bind.
          const env = yield* createDevRunnerEnv({
            mode,
            baseEnv: { T3CODE_DEV_WEB_HOST: "::1" },
            serverOffset: 0,
            webOffset: 0,
            t3Home: undefined,
            browser: undefined,
            autoBootstrapProjectFromCwd: undefined,
            logWebSocketEvents: undefined,
            host: undefined,
            port: undefined,
            devUrl: undefined,
          });
          assert.equal(env.T3CODE_DEV_WEB_HOST, "127.0.0.1");
          assert.equal(env.VITE_DEV_SERVER_URL, "http://127.0.0.1:5733");
        }),
    );

    it.effect("turns product analytics off unless the developer opts in", () =>
      Effect.gen(function* () {
        const input = {
          mode: "dev",
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        } as const;
        const byDefault = yield* createDevRunnerEnv({ ...input, baseEnv: {} });
        const optedIn = yield* createDevRunnerEnv({
          ...input,
          baseEnv: { T3CODE_TELEMETRY_ENABLED: "true" },
        });

        assert.equal(byDefault.T3CODE_TELEMETRY_ENABLED, "false");
        assert.equal(optedIn.T3CODE_TELEMETRY_ENABLED, "true");
      }),
    );

    it.effect.each(["dev"] as const)("leaves the client backend URLs unset in %s mode", (mode) =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode,
          baseEnv: {
            VITE_HTTP_URL: "http://localhost:1234",
            VITE_WS_URL: "ws://localhost:1234",
          },
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.VITE_HTTP_URL, undefined);
        assert.equal(env.VITE_WS_URL, undefined);
        assert.equal(env.T3CODE_PORT, "13773");
        // Vite binds 127.0.0.1; a `localhost` pairing link could open another account's ::1.
        assert.equal(env.VITE_DEV_SERVER_URL, "http://127.0.0.1:5733");
        // Vite binds this even when a HOST from .env would point it elsewhere.
        assert.equal(env.T3CODE_DEV_WEB_HOST, "127.0.0.1");
        assert.equal(env.T3CODE_SINGLE_ORIGIN_DEV, "1");
      }),
    );

    it.effect("drops an inherited T3CODE_HOST and T3CODE_LAN from a parent T3 server", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev",
          baseEnv: { T3CODE_PORT: "3773", T3CODE_HOST: "0.0.0.0", T3CODE_LAN: "true" },
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.T3CODE_PORT, "13773");
        assert.equal(env.T3CODE_HOST, undefined);
        assert.equal(env.T3CODE_LAN, undefined);
      }),
    );
  });

  describe("resolveModePortOffsets", () => {
    it.effect("uses a shared fallback offset for dev mode", () =>
      Effect.gen(function* () {
        const taken = new Set([13773, 5733]);
        const offsets = yield* resolveModePortOffsets({
          mode: "dev",
          startOffset: 0,
          hasExplicitServerPort: false,
          hasExplicitDevUrl: false,
          checkPortAvailability: (port) => Effect.succeed(!taken.has(port)),
        });

        assert.deepStrictEqual(offsets, { serverOffset: 1, webOffset: 1 });
      }),
    );
  });

  describe("runDevRunnerWithInput", () => {
    it.effect("expands a home-relative N1 home and blocks live ~/.n1 and ~/.t3 paths", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homeFor = (t3Home: string, platform: NodeJS.Platform = "linux") =>
          createDevRunnerEnv({
            mode: "dev",
            baseEnv: {},
            serverOffset: 0,
            webOffset: 0,
            t3Home,
            browser: undefined,
            autoBootstrapProjectFromCwd: undefined,
            logWebSocketEvents: undefined,
            host: undefined,
            port: undefined,
            devUrl: undefined,
          }).pipe(
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(HostProcess.HomeDirectory, "/home/dev"),
            Effect.map((env) => env.T3CODE_HOME),
          );

        assert.equal(
          yield* DEFAULT_T3_HOME.pipe(
            Effect.provideService(HostProcess.HomeDirectory, "/home/dev"),
          ),
          path.join("/home/dev", ".n1"),
        );
        assert.equal(yield* homeFor("~/t3-dev"), path.join("/home/dev", "t3-dev"));
        assert.equal(yield* homeFor("~"), "/home/dev");
        assert.equal(yield* homeFor("~\\t3-dev"), path.join("/home/dev", "t3-dev"));
        assert.equal(yield* homeFor("  ~/t3-dev  "), path.join("/home/dev", "t3-dev"));
        assert.equal(yield* homeFor("~someone/t3-dev"), path.resolve("~someone/t3-dev"));
        assert.equal(yield* homeFor("relative/t3-dev"), path.resolve("relative/t3-dev"));
        assert.equal(yield* homeFor("/tmp/t3-dev"), path.resolve("/tmp/t3-dev"));
        // Worktrees and non-userdata siblings inside ~/.n1 or ~/.t3 remain isolated.
        assert.equal(
          yield* homeFor("~/.n1/worktrees/repo/wt/.n1"),
          path.join("/home/dev", ".n1", "worktrees", "repo", "wt", ".n1"),
        );
        assert.equal(
          yield* homeFor("~/.t3/worktrees/repo/wt/.n1"),
          path.join("/home/dev", ".t3", "worktrees", "repo", "wt", ".n1"),
        );
        assert.equal(
          yield* homeFor("~/.n1/userdata-backup"),
          path.join("/home/dev", ".n1", "userdata-backup"),
        );
        // Explicit ~/.n1 or ~/.t3 roots and userdata subpaths must not reach live state.
        for (const livePath of [
          "~/.n1",
          "~/.n1/",
          "~/.n1/.",
          "~/.n1/sub/..",
          "/home/dev/.n1",
          "/home/dev/.n1/",
          "~/.n1/userdata",
          "~/.n1/userdata/",
          "~/.n1/userdata/nested",
          "/home/dev/.n1/userdata",
          "~/.t3",
          "~/.t3/",
          "/home/dev/.t3",
          "/home/dev/.t3/",
          "~/.t3/userdata",
          "~/.t3/userdata/",
          "~/.t3/userdata/nested",
          "/home/dev/.t3/userdata",
        ]) {
          assert.equal(yield* homeFor(livePath), undefined, `expected ${livePath} to be blocked`);
        }
        for (const caseVariant of ["~/.N1", "~/.n1/UserData", "~/.T3", "~/.t3/USERDATA"]) {
          assert.equal(
            yield* homeFor(caseVariant, "darwin"),
            undefined,
            `expected ${caseVariant} to be blocked on darwin`,
          );
        }
      }),
    );

    it.effect("blocks symlinks resolving to live ~/.n1, ~/.t3, or userdata paths", () =>
      Effect.gen(function* () {
        const root = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n1-devrunner-sym-")),
          ),
          (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        const home = NodePath.join(root, "home");
        const liveN1 = NodePath.join(home, ".n1");
        const liveN1Userdata = NodePath.join(liveN1, "userdata");
        const liveT3 = NodePath.join(home, ".t3");
        NodeFS.mkdirSync(liveN1Userdata, { recursive: true });
        NodeFS.mkdirSync(liveT3, { recursive: true });

        const linkToN1 = NodePath.join(root, "link-n1");
        const linkToT3 = NodePath.join(root, "link-t3");
        const linkToN1Userdata = NodePath.join(root, "link-n1-userdata");
        const sneakyHome = NodePath.join(root, "sneaky-home");
        NodeFS.mkdirSync(sneakyHome, { recursive: true });
        NodeFS.symlinkSync(liveN1, linkToN1);
        NodeFS.symlinkSync(liveT3, linkToT3);
        NodeFS.symlinkSync(liveN1Userdata, linkToN1Userdata);
        NodeFS.symlinkSync(liveN1Userdata, NodePath.join(sneakyHome, "userdata"));

        const missingHome = NodePath.join(root, "missing-home");
        const danglingN1 = NodePath.join(root, "dangling-n1");
        NodeFS.symlinkSync(NodePath.join(missingHome, ".n1"), danglingN1);

        const homeFor = (t3Home: string, fakeHome: string) =>
          createDevRunnerEnv({
            mode: "dev",
            baseEnv: {},
            serverOffset: 0,
            webOffset: 0,
            t3Home,
            browser: undefined,
            autoBootstrapProjectFromCwd: undefined,
            logWebSocketEvents: undefined,
            host: undefined,
            port: undefined,
            devUrl: undefined,
          }).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, fakeHome),
            Effect.map((env) => env.T3CODE_HOME),
          );

        for (const candidate of [
          linkToN1,
          linkToT3,
          NodePath.join(linkToT3, "userdata"),
          linkToN1Userdata,
          NodePath.join(linkToN1Userdata, "nested"),
          sneakyHome,
        ]) {
          assert.equal(
            yield* homeFor(candidate, home),
            undefined,
            `expected symlink target ${candidate} to be blocked`,
          );
        }
        assert.equal(yield* homeFor(danglingN1, missingHome), undefined);
        assert.equal(yield* homeFor(NodePath.join(danglingN1, "userdata"), missingHome), undefined);
      }).pipe(Effect.scoped),
    );

    // A shared origin means a remote browser, where unbundled dev's
    // per-module waterfall pays a tailnet round trip per import level. The
    // runner defaults bundled dev on for the spawned stack, but only
    // defaults: an explicit T3CODE_BUNDLED_DEV (even "0") must pass through.
    describe("--share spawn wiring", () => {
      const shareSpawned = (input: {
        readonly ambientBundledDev?: string | undefined;
        readonly built?: boolean;
        readonly host?: string;
      }) =>
        Effect.gen(function* () {
          let captured: Record<string, string | undefined> | undefined;
          let vpArgs: ReadonlyArray<string> = [];
          const tailscaleCalls: Array<ReadonlyArray<string>> = [];
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              const spawned = command as unknown as {
                readonly command: string;
                readonly args: ReadonlyArray<string>;
                readonly options?: { readonly env?: Record<string, string | undefined> };
              };
              if (spawned.command === "vp") {
                captured = spawned.options?.env;
                vpArgs = spawned.args;
                return Effect.succeed(mockProcess(0));
              }
              tailscaleCalls.push(spawned.args);
              return Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(2),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                  exitStatus: Effect.succeed({
                    _tag: "Exited",
                    code: ChildProcessSpawner.ExitCode(0),
                  }),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: spawned.args.includes("status")
                    ? Stream.make(
                        new TextEncoder().encode(
                          JSON.stringify({ Self: { DNSName: "host.example.ts.net." } }),
                        ),
                      )
                    : Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                }),
              );
            }),
          );

          yield* runDevRunnerWithInput({
            ...devServerInput,
            mode: "dev",
            port: undefined,
            share: true,
            built: input.built ?? false,
            host: input.host,
          }).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(
              HostProcess.Environment,
              input.ambientBundledDev === undefined
                ? {}
                : { T3CODE_BUNDLED_DEV: input.ambientBundledDev },
            ),
          );

          return { env: captured, vpArgs, tailscaleCalls };
        });

      it.effect("--built --host :: targets the IPv6 loopback a v6-only wildcard answers on", () =>
        Effect.gen(function* () {
          const { env, tailscaleCalls } = yield* shareSpawned({ built: true, host: "::" });
          const serve = tailscaleCalls.find((args) => args.includes("--bg"));
          assert.equal(serve?.at(-1), `http://[::1]:${env?.T3CODE_PORT}`);
        }),
      );

      // The server binds 127.0.0.1 for `localhost`; the name could reach another account's ::1.
      it.effect("--built --host localhost targets the backend's numeric loopback", () =>
        Effect.gen(function* () {
          const { env, tailscaleCalls } = yield* shareSpawned({ built: true, host: "localhost" });
          const serve = tailscaleCalls.find((args) => args.includes("--bg"));
          assert.equal(serve?.at(-1), `http://127.0.0.1:${env?.T3CODE_PORT}`);
        }),
      );
    });

    describe("t3 home precedence", () => {
      const makeWorktree = Effect.acquireRelease(
        Effect.sync(() => {
          const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-devrunner-"));
          NodeFS.writeFileSync(
            NodePath.join(root, ".git"),
            "gitdir: /elsewhere/.git/worktrees/x\n",
          );
          return root;
        }),
        (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
      );

      const makeMainCheckout = Effect.acquireRelease(
        Effect.sync(() => {
          const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n1-devrunner-main-"));
          NodeFS.mkdirSync(NodePath.join(root, ".git"));
          return root;
        }),
        (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
      );

      const spawnedHome = (input: {
        readonly t3Home: string | undefined;
        readonly cwd: string;
        readonly ambientHome: string | undefined;
      }) =>
        Effect.gen(function* () {
          let captured: Record<string, string | undefined> | undefined;
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              captured = (
                command as {
                  readonly options?: { readonly env?: Record<string, string | undefined> };
                }
              ).options?.env;
              return Effect.succeed(mockProcess(0));
            }),
          );

          yield* runDevRunnerWithInput({ ...devServerInput, t3Home: input.t3Home }).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.WorkingDirectory, input.cwd),
            // No ~/.n1 here, so these runs never seed from this machine's install.
            Effect.provideService(HostProcess.HomeDirectory, NodePath.join(input.cwd, "home")),
            Effect.provideService(
              HostProcess.Environment,
              input.ambientHome === undefined ? {} : { T3CODE_HOME: input.ambientHome },
            ),
            Effect.scoped,
          );

          return captured?.T3CODE_HOME;
        });

      it.effect("prefers the worktree .n1 over an ambient T3CODE_HOME", () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const root = yield* makeWorktree;
          const home = yield* spawnedHome({
            t3Home: undefined,
            cwd: root,
            ambientHome: path.join(root, "ambient-home"),
          });
          assert.equal(home, path.join(path.resolve(root), ".n1"));
        }).pipe(Effect.scoped),
      );

      it.effect(
        "locks ~/.n1/dev by default and rejects live ~/.n1 and ~/.t3 inputs in a main checkout",
        () =>
          Effect.gen(function* () {
            const path = yield* Path.Path;
            const root = yield* makeMainCheckout;
            const fakeHome = path.join(root, "home");
            const expectedLockFile = path.join(fakeHome, ".n1", "dev", "dev-runner.sqlite");

            assert.equal(
              yield* spawnedHome({ t3Home: undefined, cwd: root, ambientHome: undefined }),
              undefined,
            );
            assert.isTrue(NodeFS.existsSync(expectedLockFile));
            assert.isFalse(NodeFS.existsSync(path.join(fakeHome, ".n1", "userdata")));
            assert.isFalse(NodeFS.existsSync(path.join(fakeHome, ".t3")));

            const liveInputs = [
              "~/.n1",
              "~/.t3",
              "~/.n1/userdata",
              "~/.t3/userdata",
              path.join(fakeHome, ".n1"),
              path.join(fakeHome, ".t3"),
              path.join(fakeHome, ".n1", "userdata"),
              path.join(fakeHome, ".t3", "userdata"),
            ];
            for (const liveInput of liveInputs) {
              assert.equal(
                yield* spawnedHome({ t3Home: liveInput, cwd: root, ambientHome: undefined }),
                undefined,
                `expected --home-dir ${liveInput} to be rejected`,
              );
              assert.equal(
                yield* spawnedHome({ t3Home: undefined, cwd: root, ambientHome: liveInput }),
                undefined,
                `expected T3CODE_HOME=${liveInput} to be rejected`,
              );
              assert.isTrue(NodeFS.existsSync(expectedLockFile));
              assert.isFalse(NodeFS.existsSync(path.join(fakeHome, ".n1", "userdata")));
              assert.isFalse(NodeFS.existsSync(path.join(fakeHome, ".t3")));
            }
          }).pipe(Effect.scoped),
      );

      it.effect(
        "seeds a worktree database from ~/.n1 only when it has none and ignores ~/.t3",
        () =>
          Effect.gen(function* () {
            const path = yield* Path.Path;
            const root = yield* makeWorktree;
            const home = path.join(root, "home");
            NodeFS.mkdirSync(path.join(home, ".t3", "userdata"), { recursive: true });
            NodeFS.writeFileSync(path.join(home, ".t3", "userdata", "statev2.sqlite"), "");

            const spawnedArgs = (seed: boolean | undefined) =>
              Effect.gen(function* () {
                const spawned: Array<ReadonlyArray<string>> = [];
                const spawnerLayer = Layer.succeed(
                  ChildProcessSpawner.ChildProcessSpawner,
                  ChildProcessSpawner.make((command) => {
                    spawned.push(
                      (command as unknown as { readonly args: ReadonlyArray<string> }).args,
                    );
                    return Effect.succeed(mockProcess(0));
                  }),
                );
                yield* runDevRunnerWithInput({ ...devServerInput, t3Home: undefined, seed }).pipe(
                  Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
                  Effect.provideService(HostProcess.Platform, "linux"),
                  Effect.provideService(HostProcess.WorkingDirectory, root),
                  Effect.provideService(HostProcess.HomeDirectory, home),
                  Effect.provideService(HostProcess.Environment, {}),
                  // Each run is its own runner process, which releases the state directory lock.
                  Effect.scoped,
                );
                return spawned.filter((args) =>
                  args.some((arg) => arg.endsWith("migrate-dev-db.ts")),
                );
              });

            // An upstream ~/.t3 database alone must never be used to seed an N1 worktree.
            assert.deepStrictEqual(yield* spawnedArgs(undefined), []);

            const n1Source = path.join(home, ".n1", "userdata", "statev2.sqlite");
            NodeFS.mkdirSync(path.dirname(n1Source), { recursive: true });
            NodeFS.writeFileSync(n1Source, "");

            assert.deepStrictEqual(yield* spawnedArgs(false), []);
            const [seedArgs] = yield* spawnedArgs(undefined);
            assert.includeMembers(
              [...(seedArgs ?? [])],
              ["--base-dir", path.join(root, ".n1"), "--source", n1Source],
            );

            // Either database means the worktree already has data.
            for (const name of ["state.sqlite", "statev2.sqlite"]) {
              const file = path.join(root, ".n1", "userdata", name);
              NodeFS.mkdirSync(path.dirname(file), { recursive: true });
              NodeFS.writeFileSync(file, "");
              assert.deepStrictEqual(yield* spawnedArgs(undefined), []);
              NodeFS.rmSync(file);
            }
          }).pipe(Effect.scoped),
      );
    });
  });
});
