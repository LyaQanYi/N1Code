import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@n1code/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import packageJson from "../../package.json" with { type: "json" };
import { posixLauncherScript } from "../cloud/pinnedRuntimeLaunchers.ts";
import { resolveRootCliCommand, resolveServerInstallation } from "./invocation.ts";

it.layer(NodeServices.layer)("root CLI commands", (it) => {
  const rootCommand = (input: {
    readonly node: string;
    readonly entry: string;
    readonly path?: string;
    readonly env?: Record<string, string>;
    readonly executable?: boolean;
    readonly args?: ReadonlyArray<string>;
  }) =>
    resolveRootCliCommand("browser setup", input.args).pipe(
      Effect.provideService(HostProcess.ExecutablePath, input.node),
      Effect.provideService(HostProcess.Arguments, [input.node, input.entry]),
      Effect.provideService(HostProcess.IsExecutable, input.executable ?? false),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { PATH: input.path ?? "", ...input.env }),
    );

  const pathWithCommand = (name: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bin = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
      return bin;
    });

  it.effect("keeps a user-installed Node reachable when the command runs under sudo", () =>
    Effect.gen(function* () {
      const npx = "/home/theo/.npm/_npx/abc/node_modules/@n1-code/cli/dist/bin.mjs";
      expect(yield* rootCommand({ node: "/usr/bin/node", entry: npx })).toBe(
        "sudo npx @n1-code/cli browser setup",
      );
      expect(
        yield* rootCommand({ node: "/home/theo/.nvm/versions/node/v24/bin/node", entry: npx }),
      ).toBe('sudo env "PATH=$PATH" npx @n1-code/cli browser setup');
      expect(
        yield* rootCommand({
          node: "/home/theo/.local/node/bin/node",
          entry: "/home/theo/.local/lib/node_modules/@n1-code/cli/dist/bin.mjs",
          path: yield* pathWithCommand("n1"),
        }),
      ).toBe('sudo env "PATH=$PATH" n1 browser setup');
    }),
  );

  it.effect("names this install's launcher when n1 is not on PATH and ignores upstream t3", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const shim = path.join(home, ".local bin", "n1");
      yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
      yield* fs.writeFileString(shim, "#!/bin/sh\n", { mode: 0o755 });
      const desktop = {
        node: "/tmp/.mount_N1abc/n1code",
        entry: "/tmp/.mount_N1abc/resources/app.asar/apps/server/dist/bin.mjs",
        env: { T3CODE_CLI_PATH: shim },
      };

      expect(yield* rootCommand(desktop)).toBe(`sudo '${shim}' browser setup`);

      // An unrelated `n1` or upstream `t3` on PATH is another install's CLI.
      expect(yield* rootCommand({ ...desktop, path: yield* pathWithCommand("n1") })).toBe(
        `sudo '${shim}' browser setup`,
      );
      expect(yield* rootCommand({ ...desktop, path: yield* pathWithCommand("t3") })).toBe(
        `sudo '${shim}' browser setup`,
      );

      // The link the app installs onto PATH leads to its own launcher, so plain `n1` is right.
      const linked = yield* fs.makeTempDirectoryScoped();
      yield* fs.symlink(shim, path.join(linked, "n1"));
      expect(yield* rootCommand({ ...desktop, path: linked })).toBe(
        'sudo env "PATH=$PATH" n1 browser setup',
      );

      expect(
        yield* rootCommand({
          node: "/opt/n1/n1",
          entry: "/opt/n1/n1",
          executable: true,
        }),
      ).toBe("sudo /opt/n1/n1 browser setup");

      // A standalone executable started directly (systemd, no launcher) is still this install.
      expect(
        yield* rootCommand({
          node: "/opt/n1/n1",
          entry: "/opt/n1/n1",
          executable: true,
          path: yield* pathWithCommand("n1"),
        }),
      ).toBe("sudo /opt/n1/n1 browser setup");

      // A global npm launcher runs the downloaded executable; PATH's `n1` is that launcher.
      const prefix = path.join(home, "npm");
      const npmLauncher = path.join(prefix, "lib/node_modules/@n1-code/cli/bin/n1.mjs");
      yield* fs.makeDirectory(path.dirname(npmLauncher), { recursive: true });
      yield* fs.makeDirectory(path.join(prefix, "bin"));
      yield* fs.writeFileString(npmLauncher, "", { mode: 0o755 });
      yield* fs.writeFileString(
        path.join(prefix, "lib/node_modules/@n1-code/cli/package.json"),
        `{"name":"@n1-code/cli","version":"${packageJson.version}"}`,
      );
      yield* fs.symlink(npmLauncher, path.join(prefix, "bin/n1"));
      expect(
        yield* rootCommand({
          node: "/home/theo/.n1/runtime/versions/1.0.0/n1",
          entry: "/home/theo/.n1/runtime/versions/1.0.0/n1",
          executable: true,
          path: path.join(prefix, "bin"),
          env: { T3CODE_NPM_LAUNCHER_PATH: npmLauncher },
        }),
      ).toBe('sudo env "PATH=$PATH" n1 browser setup');

      expect(
        yield* rootCommand({ ...desktop, env: { T3CODE_CLI_PATH: path.join(home, "gone") } }),
      ).toBe('sudo env "PATH=$PATH" n1 browser setup');
    }),
  );
});

it.layer(NodeServices.layer)("manual server installation ownership", (it) => {
  it.effect("recognizes runner caches for script packages and the @n1-code/cli npm launcher", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const executable = path.join(root, ".n1/runtime/versions/1.0.0/n1");
      yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
      yield* fs.writeFileString(executable, "");
      for (const [relative, kind] of [
        ["npm/_npx/hash/node_modules/@n1-code/cli/dist/bin.mjs", "npx"],
        ["npm/_npx/hash/node_modules/@n1-code/cli/bin/n1.mjs", "npx"],
        ["pnpm/dlx/hash/node_modules/@n1-code/cli/dist/bin.mjs", "pnpm-dlx"],
        [".bun/install/cache/@n1-code/cli/dist/bin.mjs", "bunx"],
      ] as const) {
        const entry = path.join(root, relative);
        yield* fs.makeDirectory(path.dirname(entry), { recursive: true });
        yield* fs.writeFileString(entry, "");
        yield* fs.writeFileString(
          path.join(path.dirname(entry), "../package.json"),
          `{"name":"@n1-code/cli","version":"${packageJson.version}","bin":{"n1":"./bin/n1.mjs"}}`,
        );
        const launchedBy = entry.endsWith("n1.mjs");
        const installation = yield* resolveServerInstallation.pipe(
          Effect.provideService(HostProcess.Arguments, [launchedBy ? executable : "node", entry]),
          Effect.provideService(HostProcess.ExecutablePath, executable),
          Effect.provideService(HostProcess.IsExecutable, launchedBy),
          Effect.provideService(
            HostProcess.Environment,
            launchedBy ? { T3CODE_NPM_LAUNCHER_PATH: entry } : {},
          ),
        );
        expect(installation).toEqual({ kind });
      }
    }),
  );

  it.effect(
    "requires the npm prefix's n1 bin to point to @n1-code/cli and ignores upstream t3",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // Normalize temp dir symlinks (e.g. macOS /var -> /private/var) to match fs.realPath.
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const prefix = path.join(root, "bunx-tools");
        const packageRoot = path.join(prefix, "lib/node_modules/@n1-code/cli");
        const entry = path.join(packageRoot, "dist/bin.mjs");
        const globalBin = path.join(prefix, "bin/n1");
        yield* fs.makeDirectory(path.dirname(entry), { recursive: true });
        yield* fs.makeDirectory(path.dirname(globalBin), { recursive: true });
        yield* fs.writeFileString(entry, "");
        yield* fs.writeFileString(
          path.join(packageRoot, "package.json"),
          '{"name":"@n1-code/cli","version":"0.1.0","bin":{"n1":"./dist/bin.mjs"}}',
        );
        const resolve = resolveServerInstallation.pipe(
          Effect.provideService(HostProcess.Arguments, ["node", entry]),
          Effect.provideService(HostProcess.IsExecutable, false),
          Effect.provideService(HostProcess.Platform, "linux"),
        );
        expect(yield* resolve).toBeNull();
        yield* fs.symlink(entry, globalBin);
        expect(yield* resolve).toEqual({ kind: "npm-global", prefix });
        yield* fs.remove(globalBin);
        yield* fs.writeFileString(globalBin, "an unrelated n1 command");
        expect(yield* resolve).toBeNull();
        expect(
          yield* resolve.pipe(Effect.provideService(HostProcess.Platform, "win32")),
        ).toBeNull();

        // Upstream global `t3` package must not be misidentified as @n1-code/cli.
        const upstreamRoot = path.join(root, "upstream-npm");
        const upstreamEntry = path.join(upstreamRoot, "lib/node_modules/t3/dist/bin.mjs");
        const upstreamBin = path.join(upstreamRoot, "bin/t3");
        yield* fs.makeDirectory(path.dirname(upstreamEntry), { recursive: true });
        yield* fs.makeDirectory(path.dirname(upstreamBin), { recursive: true });
        yield* fs.writeFileString(upstreamEntry, "");
        yield* fs.writeFileString(
          path.join(upstreamRoot, "lib/node_modules/t3/package.json"),
          '{"name":"t3","version":"0.1.0","bin":{"t3":"./dist/bin.mjs"}}',
        );
        yield* fs.symlink(upstreamEntry, upstreamBin);
        expect(
          yield* resolveServerInstallation.pipe(
            Effect.provideService(HostProcess.Arguments, ["node", upstreamEntry]),
            Effect.provideService(HostProcess.IsExecutable, false),
            Effect.provideService(HostProcess.Platform, "linux"),
          ),
        ).toBeNull();
      }),
  );

  it.effect("names the launcher that started a downloaded n1 runtime", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      // The install script's launcher names ~/.n1, which here links to a home elsewhere.
      const executable = path.join(root, "data/n1/runtime/versions/1.0.0/n1");
      const launcher = path.join(root, "bin/n1");
      const copy = path.join(root, "bin/n1-copy");
      yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.writeFileString(executable, "", { mode: 0o755 });
      yield* fs.writeFileString(copy, "", { mode: 0o755 });
      yield* fs.symlink(path.join(root, "data/n1"), path.join(root, ".n1"));
      yield* fs.symlink(path.join(root, ".n1/runtime/versions/1.0.0/n1"), launcher);
      // Earlier PATH entries hold a directory and a non-executable file named n1.
      yield* fs.makeDirectory(path.join(root, "shadow-dir/n1"), { recursive: true });
      yield* fs.makeDirectory(path.join(root, "shadow-file"));
      yield* fs.writeFileString(path.join(root, "shadow-file/n1"), "");
      const resolve = (invokedAs: string, PATH = "shadow-dir:shadow-file:bin") =>
        resolveServerInstallation.pipe(
          Effect.provideService(HostProcess.ExecutablePath, executable),
          Effect.provideService(HostProcess.IsExecutable, true),
          Effect.provideService(HostProcess.InvokedAs, invokedAs),
          Effect.provideService(HostProcess.WorkingDirectory, root),
          Effect.provideService(HostProcess.Environment, { PATH }),
          Effect.provideService(HostProcess.HomeDirectory, root),
          Effect.provideService(HostProcess.Platform, "linux"),
        );
      const baseDir = path.join(root, ".n1");

      expect(yield* resolve("n1")).toEqual({ kind: "t3-launcher", launcher, baseDir });
      expect(yield* resolve(launcher)).toEqual({ kind: "t3-launcher", launcher, baseDir });
      expect(yield* resolve(executable)).toBeNull();
      expect(yield* resolve(copy)).toBeNull();

      // The script launcher execs the runtime by absolute path, so argv0 names the runtime.
      yield* fs.remove(launcher);
      yield* fs.writeFileString(
        launcher,
        posixLauncherScript(path.join(root, ".n1/runtime/versions/1.0.0/n1")),
        { mode: 0o755 },
      );
      expect(yield* resolve(executable, path.join(root, "bin"))).toEqual({
        kind: "t3-launcher",
        launcher,
        baseDir,
      });
    }),
  );
});
