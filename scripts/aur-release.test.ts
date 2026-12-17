import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@n1code/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const run = Effect.fn("test.aur.run")(function* (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: Record<string, string | undefined>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, { cwd, env, extendEnv: false }),
  );
  const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
    stream.pipe(
      Stream.decodeText(),
      Stream.runFold(
        () => "",
        (left, right) => left + right,
      ),
    );
  const [stdout, stderr, code] = yield* Effect.all(
    [collect(child.stdout), collect(child.stderr), child.exitCode],
    { concurrency: "unbounded" },
  );
  return { stdout, stderr, code };
}, Effect.scoped);

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("AUR release", () => {
  it.live.each([
    { nightly: false, naming: "versioned", failure: undefined },
    { nightly: false, naming: "versionless", failure: undefined },
    { nightly: true, naming: "versioned", failure: undefined },
    { nightly: true, naming: "versionless", failure: undefined },
    { nightly: false, naming: "versioned", failure: "missing" },
    { nightly: false, naming: "versioned", failure: "version" },
    { nightly: false, naming: "versioned", failure: "digest" },
  ])("updates x86_64 AppImage sources: %j", ({ nightly, naming, failure }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const inherited = yield* HostProcess.Environment;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-aur-release-" });
      const aur = path.join(root, "packaging/aur");
      yield* fs.copy(path.join(import.meta.dirname, "../packaging/aur"), aur);
      const tools = path.join(root, "tools");
      yield* fs.makeDirectory(tools);
      for (const [name, source] of Object.entries({
        gh: '#!/bin/bash\nif [[ "$*" == *releases/tags/* ]]; then cat "$AUR_FIXTURE_RELEASE"; else echo "fixture license"; fi\n',
        id: "#!/bin/sh\necho 1000\n",
        namcap: "#!/bin/sh\nexit 0\n",
        makepkg: '#!/bin/sh\nif [ "$1" = --packagelist ]; then echo fixture.pkg.tar.zst; fi\n',
      })) {
        const file = path.join(tools, name);
        yield* fs.writeFileString(file, source);
        yield* fs.chmod(file, 0o755);
      }
      const version = nightly ? "1.2.4-nightly.20261104.1" : "1.2.3";
      const pkgname = nightly ? "n1code-nightly-bin" : "n1code-bin";
      const prefix =
        naming === "versioned" ? `N1-Code-${version}` : nightly ? "N1-Code-Nightly" : "N1-Code";
      // Match n1-release.yml: desktop AppImage ships for x86_64 while linux-arm64 ships CLI only.
      const assets = [
        ...(failure === "missing"
          ? []
          : [
              {
                name:
                  failure === "version"
                    ? "N1-Code-1.2.2-x86_64.AppImage"
                    : `${prefix}-x86_64.AppImage`,
                digest: failure === "digest" ? "invalid" : `sha256:${"a".repeat(64)}`,
              },
            ]),
        { name: `n1-${version}-linux-arm64.tar.gz`, digest: `sha256:${"b".repeat(64)}` },
      ];
      const fixture = path.join(root, "release.json");
      yield* fs.writeFileString(fixture, JSON.stringify({ assets }));
      const packageDir = path.join(aur, pkgname);
      const recipe = path.join(packageDir, "PKGBUILD");
      const before = yield* fs.readFileString(recipe);
      const env = {
        PATH: `${tools}:${inherited.PATH}`,
        RELEASE_TAG: `v${version}`,
        AUR_FIXTURE_RELEASE: fixture,
        AUR_SSH_PRIVATE_KEY: "",
      };
      const result = yield* run("bash", [path.join(aur, "scripts/release.sh")], root, env);
      if (failure) {
        assert.notEqual(Number(result.code), 0, result.stdout + result.stderr);
        assert.equal(yield* fs.readFileString(recipe), before);
        return;
      }
      assert.equal(Number(result.code), 0, result.stdout + result.stderr);
      const updatedRecipe = yield* fs.readFileString(recipe);
      assert.notInclude(updatedRecipe, "pingdotgg/t3code");
      assert.notInclude(updatedRecipe, "t3code");
      assert.notInclude(updatedRecipe, "aarch64");
      assert.notInclude(updatedRecipe, "arm64");
      const selected = yield* run(
        "bash",
        [
          "-c",
          `source PKGBUILD
          declare -n sources="source_$CARCH" sums="sha256sums_$CARCH"
          printf '%s\\n' "$pkgver" "\${arch[*]}" "\${sources[@]}" "\${sums[@]}" "$_appimage"`,
        ],
        packageDir,
        { ...env, CARCH: "x86_64" },
      );
      assert.equal(Number(selected.code), 0, selected.stderr);
      const localName = `N1-Code-${version}-x86_64.AppImage`;
      assert.deepEqual(selected.stdout.trim().split("\n"), [
        version.replace("-nightly.", "_nightly."),
        "x86_64",
        `${localName}::https://github.com/LyaQanYi/N1Code/releases/download/v${version}/${prefix}-x86_64.AppImage`,
        "a".repeat(64),
        localName,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
