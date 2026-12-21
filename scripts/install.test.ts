// @effect-diagnostics nodeBuiltinImport:off - Drives the real shell installer against a local GitHub fixture.
import * as HostProcess from "@n1code/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

/** The launcher script format install.sh and `n1 update` write; exec by absolute path. */
const launcherScript = (executable: string) =>
  `#!/bin/sh\nexec '${executable.replaceAll("'", "'\\''")}' "$@"\n`;

const nightlies = Array.from({ length: 100 }, (_, index) => ({
  tag_name: `v1.2.4-nightly.20261020.${200 - index}`,
}));

describe("bootstrap installer identity", () => {
  it("points install.sh, install.ps1, and npm-launcher at LyaQanYi/N1Code and ~/.n1", async () => {
    const [sh, ps1, launcher] = await Promise.all([
      NodeFSP.readFile(NodePath.resolve(import.meta.dirname, "install.sh"), "utf8"),
      NodeFSP.readFile(NodePath.resolve(import.meta.dirname, "install.ps1"), "utf8"),
      NodeFSP.readFile(NodePath.resolve(import.meta.dirname, "npm-launcher/t3.mjs"), "utf8"),
    ]);
    for (const [name, content] of [
      ["install.sh", sh],
      ["install.ps1", ps1],
      ["npm-launcher/t3.mjs", launcher],
    ] as const) {
      expect(content, `${name} must not reference upstream repo`).not.toContain("pingdotgg/t3code");
      expect(content, `${name} must not reference t3.codes`).not.toContain("https://t3.codes");
      expect(content, `${name} must target LyaQanYi/N1Code`).toContain("LyaQanYi/N1Code");
    }
    expect(sh).toContain('n1_home="${T3CODE_HOME:-$HOME/.n1}"');
    expect(ps1).toContain('Join-Path $HOME ".n1"');
    expect(launcher).toContain('path.join(os.homedir(), ".n1")');
    expect(sh).toContain('stem="n1-${version}-${platform}-${arch}"');
    expect(ps1).toContain('$stem = "n1-$version-win32-$arch"');
    expect(launcher).toContain("`n1-${version}-${key}.");
    expect(sh).toContain("docs/user/install.md#build-from-source");
    // P2-02: install.ps1 must check marker, leaf executable, and identity before cache hit,
    // verify SHA256SUMS before downloading archive, and preserve targetDir via backup/restore.
    expect(ps1).toContain("function Test-CachedRuntime");
    expect(ps1).toContain("Test-Path -LiteralPath $existingBin -PathType Leaf");
    expect(ps1).toContain('$observed -eq "n1 v$version"');
    expect(ps1).toContain('$backup = "$staging.backup"');
    expect(ps1.indexOf("SHA256SUMS")).toBeLessThan(
      ps1.indexOf('Fetch "$baseUrl/v$version/$archive"'),
    );
  });
});

// regression: #22490
describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("installer channel lookup", () => {
  it.each([
    // regression: #32897
    ["stable", "1.2.3", 1],
    ["preview", "1.2.4-preview.20261019.50", 0],
  ])("finds %s %s behind nightlies and %i HTTP 504s", async (channel, version, failures) => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n1-install-index-"));
    const target = NodePath.join(root, "home/runtime/versions", version);
    const server = NodeHttp.createServer((request, response) => {
      if (failures-- > 0) return response.writeHead(504).end();
      const url = new URL(request.url ?? "/", "http://fixture");
      const body =
        url.pathname === "/LyaQanYi/N1Code/releases/latest" &&
        request.headers.accept === "application/json"
          ? { tag_name: "v1.2.3" }
          : url.pathname === "/repos/LyaQanYi/N1Code/releases"
            ? { "1": nightlies, "2": [{ tag_name: `v${version}` }, { tag_name: "v1.2.3" }] }[
                url.searchParams.get("page") ?? ""
              ]
            : undefined;
      if (body === undefined) response.statusCode = 404;
      // The API pretty-prints and the installer reads it line by line.
      response.end(JSON.stringify(body ?? [], null, 2));
    });
    try {
      // A complete, executable, identity-verified cached install isolates release resolution from archive downloads.
      await NodeFSP.mkdir(target, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(target, "n1"), `#!/bin/sh\necho 'n1 v${version}'\n`, {
        mode: 0o755,
      });
      await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), `${version}\n`);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      const origin = `http://127.0.0.1:${address.port}`;
      const source = await NodeFSP.readFile(
        NodePath.resolve(import.meta.dirname, "install.sh"),
        "utf8",
      );
      const installer = NodePath.join(root, "install.sh");
      await NodeFSP.writeFile(installer, source.replace(/https:\/\/(api\.)?github\.com/g, origin));
      const { code, output } = await new Promise<{ code: number | null; output: string }>(
        (resolve, reject) => {
          const child = NodeChildProcess.spawn("sh", [installer], {
            env: {
              ...process.env,
              T3CODE_VERSION: "",
              T3CODE_CHANNEL: channel,
              T3CODE_HOME: NodePath.join(root, "home"),
              T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
              // A wrong version must fail here instead of downloading a real release.
              T3CODE_RELEASE_BASE_URL: origin,
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let output = "";
          child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, output }));
        },
      );
      expect(code, output).toBe(0);
      expect(output).toContain(`Installed N1 Code ${version}`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

let cachedWindowsStubExe: Buffer | undefined;

async function writeValidCachedBinary(
  target: string,
  script: "install.sh" | "install.ps1",
  version: string,
) {
  if (script === "install.sh") {
    await NodeFSP.writeFile(NodePath.join(target, "n1"), `#!/bin/sh\necho 'n1 v${version}'\n`, {
      mode: 0o755,
    });
    return;
  }
  const dest = NodePath.join(target, "n1.exe");
  if (cachedWindowsStubExe === undefined) {
    const buildDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n1-win-stub-"));
    try {
      const exePath = NodePath.join(buildDir, "n1.exe");
      const compiled = NodeChildProcess.spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `Add-Type -TypeDefinition 'public class P { public static void Main() { System.Console.WriteLine("n1 v${version}"); } }' -OutputAssembly '${exePath.replaceAll("'", "''")}' -OutputType ConsoleApplication`,
        ],
        { encoding: "utf8" },
      );
      if (compiled.status !== 0) {
        throw new Error(`Could not build Windows stub n1.exe: ${compiled.stderr}`);
      }
      cachedWindowsStubExe = await NodeFSP.readFile(exePath);
    } finally {
      await NodeFSP.rm(buildDir, { recursive: true, force: true });
    }
  }
  await NodeFSP.writeFile(dest, cachedWindowsStubExe);
}

/** Runs an installer for a version that is already unpacked, so only the n1 command step runs. */
async function installOver(input: {
  readonly script: "install.sh" | "install.ps1";
  readonly home: string;
  readonly binDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}) {
  const target = NodePath.join(input.home, "runtime", "versions", "1.2.3");
  await NodeFSP.mkdir(target, { recursive: true });
  await writeValidCachedBinary(target, input.script, "1.2.3");
  await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), "1.2.3\n");
  const installer = NodePath.resolve(import.meta.dirname, input.script);
  const [command, args] =
    input.script === "install.sh"
      ? ["sh", [installer]]
      : ["powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installer]];
  const result = NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    env: {
      ...process.env,
      T3CODE_CHANNEL: "",
      T3CODE_VERSION: "1.2.3",
      T3CODE_HOME: input.home,
      T3CODE_INSTALL_BIN_DIR: input.binDir,
      T3CODE_RELEASE_BASE_URL: "http://127.0.0.1:9",
      ...input.env,
    },
  });
  return { code: result.status, output: `${result.stdout}${result.stderr}`, target };
}

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("install.sh n1 command", () => {
  it("replaces only this home's own launchers and prints a PATH command", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n1-install-link-"));
    try {
      const home = NodePath.join(root, "home");
      const binDir = NodePath.join(root, "bin");
      const link = NodePath.join(binDir, "n1");
      await NodeFSP.mkdir(binDir, { recursive: true });

      await NodeFSP.writeFile(link, "#!/bin/sh\necho mine\n");
      const foreign = await installOver({ script: "install.sh", home, binDir });
      expect(foreign.code).not.toBe(0);
      expect(foreign.output).toContain(`another n1 is already at ${link}`);
      expect(await NodeFSP.readFile(link, "utf8")).toBe("#!/bin/sh\necho mine\n");
      // Not even from inside the versions folder, where `.` would resolve into it.
      const fromVersions = await installOver({
        script: "install.sh",
        home,
        binDir,
        cwd: foreign.target,
      });
      expect(fromVersions.code).not.toBe(0);
      expect(await NodeFSP.readFile(link, "utf8")).toBe("#!/bin/sh\necho mine\n");

      // A link that only looks like it points into versions (join() would normalize the ..).
      await NodeFSP.rm(link);
      await NodeFSP.mkdir(NodePath.join(home, "other"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(home, "other/n1"), "#!/bin/sh\n");
      await NodeFSP.symlink(`${home}/runtime/versions/../../other/n1`, link);
      const climbing = await installOver({ script: "install.sh", home, binDir });
      expect(climbing.code).not.toBe(0);
      expect(await NodeFSP.readlink(link)).toBe(`${home}/runtime/versions/../../other/n1`);

      // Only `<version>/n1` (or legacy internal `t3`) counts, not another program inside a version.
      await NodeFSP.rm(link);
      await NodeFSP.symlink(NodePath.join(home, "runtime/versions/1.0.0/helper"), link);
      const sibling = await installOver({ script: "install.sh", home, binDir });
      expect(sibling.code).not.toBe(0);
      expect(await NodeFSP.readlink(link)).toBe(
        NodePath.join(home, "runtime/versions/1.0.0/helper"),
      );

      // An upgrade over an older version's link, written through a symlinked N1 home.
      await NodeFSP.rm(link);
      await NodeFSP.symlink(NodePath.join(home, "runtime/versions/1.0.0/n1"), link);
      await NodeFSP.symlink(home, NodePath.join(root, "alias"));
      const upgrade = await installOver({
        script: "install.sh",
        home: NodePath.join(root, "alias"),
        binDir,
        env: { HOME: root, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
      });
      expect(upgrade.code, upgrade.output).toBe(0);
      expect(await NodeFSP.readFile(link, "utf8")).toBe(
        launcherScript(NodePath.join(root, "alias/runtime/versions/1.2.3/n1")),
      );
      expect(upgrade.output).toContain(
        `printf '\\n%s\\n' 'export PATH="$PATH:$HOME/bin"' >> ~/.zshrc`,
      );

      // Containers and CI often have no SHELL; `set -u` must not stop the installer there.
      const noShell = await installOver({
        script: "install.sh",
        home,
        binDir,
        env: { HOME: root, SHELL: undefined, PATH: "/usr/bin:/bin" },
      });
      expect(noShell.code, noShell.output).toBe(0);
      expect(noShell.output).toContain(`Add ${binDir} to your PATH`);

      // Its folder on PATH with a trailing slash is still this n1, not another one.
      const slashed = await installOver({
        script: "install.sh",
        home,
        binDir,
        env: { HOME: root, PATH: `${binDir}/:/usr/bin:/bin` },
      });
      expect(slashed.code, slashed.output).toBe(0);
      expect(slashed.output).toContain("Run n1 to use N1 Code here");

      // A relative folder is made absolute, so the PATH command never follows the working directory.
      const relative = await installOver({
        script: "install.sh",
        home,
        binDir: "bin",
        cwd: root,
        env: { HOME: root, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
      });
      expect(relative.code, relative.output).toBe(0);
      expect(relative.output).toContain(`'export PATH="$PATH:$HOME/bin"'`);

      // A launcher script someone edited is theirs now.
      const edited = `${launcherScript(NodePath.join(home, "runtime/versions/1.2.3/n1"))}# mine\n`;
      await NodeFSP.writeFile(link, edited);
      const overEdited = await installOver({ script: "install.sh", home, binDir });
      expect(overEdited.code).not.toBe(0);
      expect(await NodeFSP.readFile(link, "utf8")).toBe(edited);

      await NodeFSP.rm(link);
      await NodeFSP.symlink(NodePath.join(home, "bin/n1"), link);
      const overDesktop = await installOver({
        script: "install.sh",
        home: `${home}//`,
        binDir: `${binDir}/`,
      });
      expect(overDesktop.code, overDesktop.output).toBe(0);
      expect(await NodeFSP.readFile(link, "utf8")).toBe(
        launcherScript(NodePath.join(home, "runtime/versions/1.2.3/n1")),
      );
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "install.sh default home and runtime verification",
  () => {
    it("defaults to ~/.n1, downloads n1-* archive, installs bin/n1, and rejects upstream t3 binaries", async () => {
      const platform = HostProcess.Platform.defaultValue();
      const arch = HostProcess.Architecture.defaultValue();
      if (`${platform}-${arch}` === "darwin-x64") return;

      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n1-install-verify-"));
      const version = "1.2.3";
      const stem = `n1-${version}-${platform}-${arch}`;
      const archiveName = `${stem}.tar.gz`;
      const server = NodeHttp.createServer();
      let currentArchive = Buffer.alloc(0);
      let currentDigest = "";
      const requestedPaths: Array<string> = [];

      const buildArchive = async (binName: "n1" | "t3", scriptBody: string) => {
        const buildRoot = await NodeFSP.mkdtemp(NodePath.join(root, "pkg-"));
        await NodeFSP.mkdir(NodePath.join(buildRoot, stem));
        await NodeFSP.writeFile(NodePath.join(buildRoot, stem, binName), scriptBody, {
          mode: 0o755,
        });
        const archivePath = NodePath.join(buildRoot, archiveName);
        NodeChildProcess.execFileSync("tar", ["-czf", archivePath, "-C", buildRoot, stem]);
        currentArchive = await NodeFSP.readFile(archivePath);
        currentDigest = NodeCrypto.createHash("sha256").update(currentArchive).digest("hex");
      };

      server.on("request", (request, response) => {
        requestedPaths.push(request.url ?? "");
        if (request.url === `/v${version}/SHA256SUMS`) {
          response.end(`${currentDigest}  ${archiveName}\n`);
        } else if (request.url === `/v${version}/${archiveName}`) {
          response.end(currentArchive);
        } else {
          response.writeHead(404).end();
        }
      });

      try {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
        const baseUrl = `http://127.0.0.1:${address.port}`;
        const runInstaller = (userHome: string, binDir: string, t3Home = "") =>
          new Promise<{ code: number | null; output: string }>((resolve, reject) => {
            const child = NodeChildProcess.spawn(
              "sh",
              [NodePath.resolve(import.meta.dirname, "install.sh")],
              {
                env: {
                  ...process.env,
                  HOME: userHome,
                  T3CODE_HOME: t3Home,
                  T3CODE_VERSION: version,
                  T3CODE_INSTALL_BIN_DIR: binDir,
                  T3CODE_RELEASE_BASE_URL: baseUrl,
                },
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
            let output = "";
            child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
            child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
            child.on("error", reject);
            child.on("close", (code) => resolve({ code, output }));
          });

        // A binary that fails to execute must report "does not run" and preserve stderr.
        await buildArchive("t3", "#!/bin/sh\necho 'missing shared library' >&2\nexit 127\n");
        const brokenHome = NodePath.join(root, "broken-user");
        await NodeFSP.mkdir(brokenHome, { recursive: true });
        const broken = await runInstaller(brokenHome, NodePath.join(brokenHome, "bin"));
        expect(broken.code).not.toBe(0);
        expect(broken.output).toContain("missing shared library");
        expect(broken.output).toContain("the downloaded executable does not run (exit 127)");

        // Upstream t3 binary in archive must be rejected.
        await buildArchive("t3", `#!/bin/sh\necho 't3 v${version}'\n`);
        const badHome = NodePath.join(root, "bad-user");
        await NodeFSP.mkdir(badHome, { recursive: true });
        const rejected = await runInstaller(badHome, NodePath.join(badHome, "bin"));
        expect(rejected.code).not.toBe(0);
        expect(rejected.output).toContain("failed N1 Code identity verification");

        // Pre-existing upstream t3 runtime in a shared T3CODE_HOME must not be reused.
        const sharedT3Home = NodePath.join(root, "shared-t3-home");
        const sharedTarget = NodePath.join(sharedT3Home, "runtime/versions", version);
        await NodeFSP.mkdir(sharedTarget, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(sharedTarget, "t3"),
          `#!/bin/sh\necho 't3 v${version}'\n`,
          { mode: 0o755 },
        );
        await NodeFSP.writeFile(NodePath.join(sharedTarget, ".install-complete"), `${version}\n`);
        const reusedBad = await runInstaller(
          badHome,
          NodePath.join(badHome, "shared-bin"),
          sharedT3Home,
        );
        expect(reusedBad.code).not.toBe(0);
        expect(reusedBad.output).toContain("failed N1 Code identity verification");

        // Valid N1 archive (canonical `n1` binary printing `n1 v<ver>`).
        await buildArchive("n1", `#!/bin/sh\necho 'n1 v${version}'\n`);
        const goodHome = NodePath.join(root, "good-user");
        const goodBin = NodePath.join(goodHome, "bin");
        await NodeFSP.mkdir(goodHome, { recursive: true });
        const ok = await runInstaller(goodHome, goodBin);
        expect(ok.code, ok.output).toBe(0);
        expect(ok.output).toContain(`Installed N1 Code ${version}`);
        expect(requestedPaths).toContain(`/v${version}/${archiveName}`);
        expect(
          await NodeFSP.readFile(
            NodePath.join(goodHome, ".n1/runtime/versions", version, ".install-complete"),
            "utf8",
          ),
        ).toBe(`${version}\n`);
        expect(
          NodeChildProcess.execFileSync(NodePath.join(goodBin, "n1"), ["--version"], {
            encoding: "utf8",
          }).trim(),
        ).toBe(`n1 v${version}`);

        // Legacy archive with internal `t3` binary printing `n1 v<ver>` still works.
        await buildArchive("t3", `#!/bin/sh\necho 'n1 v${version}'\n`);
        const legacyHome = NodePath.join(root, "legacy-user");
        const legacyBin = NodePath.join(legacyHome, "bin");
        await NodeFSP.mkdir(legacyHome, { recursive: true });
        const legacyOk = await runInstaller(legacyHome, legacyBin);
        expect(legacyOk.code, legacyOk.output).toBe(0);
        expect(
          NodeChildProcess.execFileSync(NodePath.join(legacyBin, "n1"), ["--version"], {
            encoding: "utf8",
          }).trim(),
        ).toBe(`n1 v${version}`);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });

    it("repairs orphan .install-complete, non-executable, and broken caches, and preserves working installs on failed repair", async () => {
      const platform = HostProcess.Platform.defaultValue();
      const arch = HostProcess.Architecture.defaultValue();
      if (`${platform}-${arch}` === "darwin-x64") return;

      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n1-install-repair-"));
      const version = "1.2.3";
      const stem = `n1-${version}-${platform}-${arch}`;
      const archiveName = `${stem}.tar.gz`;
      const requestedPaths: Array<string> = [];
      let serveChecksum = "";
      let serveArchive = Buffer.alloc(0);

      const buildRoot = NodePath.join(root, "pkg");
      await NodeFSP.mkdir(NodePath.join(buildRoot, stem), { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(buildRoot, stem, "n1"),
        `#!/bin/sh\necho 'n1 v${version}'\n`,
        { mode: 0o755 },
      );
      const archivePath = NodePath.join(buildRoot, archiveName);
      NodeChildProcess.execFileSync("tar", ["-czf", archivePath, "-C", buildRoot, stem]);
      const validArchive = await NodeFSP.readFile(archivePath);
      const validDigest = NodeCrypto.createHash("sha256").update(validArchive).digest("hex");
      serveArchive = validArchive;
      serveChecksum = validDigest;

      const server = NodeHttp.createServer((request, response) => {
        requestedPaths.push(request.url ?? "");
        if (request.url === `/v${version}/SHA256SUMS`) {
          response.end(`${serveChecksum}  ${archiveName}\n`);
        } else if (request.url === `/v${version}/${archiveName}`) {
          response.end(serveArchive);
        } else {
          response.writeHead(404).end();
        }
      });

      try {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
        const baseUrl = `http://127.0.0.1:${address.port}`;

        const runInstaller = (t3Home: string, binDir: string, extraEnv?: Record<string, string>) =>
          new Promise<{ code: number | null; output: string }>((resolve, reject) => {
            const child = NodeChildProcess.spawn(
              "sh",
              [NodePath.resolve(import.meta.dirname, "install.sh")],
              {
                env: {
                  ...process.env,
                  T3CODE_HOME: t3Home,
                  T3CODE_VERSION: version,
                  T3CODE_INSTALL_BIN_DIR: binDir,
                  T3CODE_RELEASE_BASE_URL: baseUrl,
                  ...extraEnv,
                },
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
            let output = "";
            child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
            child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
            child.on("error", reject);
            child.on("close", (code) => resolve({ code, output }));
          });

        // 1. Orphan .install-complete (no binary), non-executable binary, and failing binary all repair cleanly.
        for (const fixture of ["orphan", "non-executable", "broken-binary"] as const) {
          const home = NodePath.join(root, `home-${fixture}`);
          const binDir = NodePath.join(root, `bin-${fixture}`);
          const targetDir = NodePath.join(home, "runtime/versions", version);
          await NodeFSP.mkdir(targetDir, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(targetDir, ".install-complete"), `${version}\n`);
          if (fixture === "non-executable") {
            await NodeFSP.writeFile(
              NodePath.join(targetDir, "n1"),
              `#!/bin/sh\necho 'n1 v${version}'\n`,
              { mode: 0o644 },
            );
          } else if (fixture === "broken-binary") {
            await NodeFSP.writeFile(NodePath.join(targetDir, "n1"), "#!/bin/sh\nexit 1\n", {
              mode: 0o755,
            });
          }

          const beforeReqs = requestedPaths.length;
          const repaired = await runInstaller(home, binDir);
          expect(repaired.code, `${fixture}: ${repaired.output}`).toBe(0);
          expect(repaired.output).toContain(`Installed N1 Code ${version}`);
          expect(requestedPaths.slice(beforeReqs)).toContain(`/v${version}/${archiveName}`);
          expect(
            NodeChildProcess.execFileSync(NodePath.join(binDir, "n1"), ["--version"], {
              encoding: "utf8",
            }).trim(),
          ).toBe(`n1 v${version}`);
          expect(await NodeFSP.readdir(NodePath.join(home, "runtime/versions"))).toEqual([version]);
        }

        // 2. Failed/interrupted repair preserves an existing working install and leaves no staging artifacts.
        const preserveHome = NodePath.join(root, "home-preserve");
        const preserveBin = NodePath.join(root, "bin-preserve");
        const workingDir = NodePath.join(preserveHome, "runtime/versions/1.2.2");
        const brokenTargetDir = NodePath.join(preserveHome, "runtime/versions", version);
        await NodeFSP.mkdir(workingDir, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(workingDir, "n1"), "#!/bin/sh\necho 'n1 v1.2.2'\n", {
          mode: 0o755,
        });
        await NodeFSP.writeFile(NodePath.join(workingDir, ".install-complete"), "1.2.2\n");
        await NodeFSP.mkdir(preserveBin, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(preserveBin, "n1"),
          launcherScript(NodePath.join(workingDir, "n1")),
          { mode: 0o755 },
        );
        // Existing broken 1.2.3 cache with a sentinel file to confirm target_dir itself is not wiped before verification.
        await NodeFSP.mkdir(brokenTargetDir, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(brokenTargetDir, ".install-complete"),
          `${version}\n`,
        );
        await NodeFSP.writeFile(NodePath.join(brokenTargetDir, "keep-marker"), "preserved\n");

        serveChecksum = "0".repeat(64);
        const failed = await runInstaller(preserveHome, preserveBin);
        expect(failed.code).not.toBe(0);
        expect(failed.output).toContain("checksum mismatch");
        // Working 1.2.2 launcher and runtime stay intact; no leftover .staging-* dirs.
        expect(
          NodeChildProcess.execFileSync(NodePath.join(preserveBin, "n1"), ["--version"], {
            encoding: "utf8",
          }).trim(),
        ).toBe("n1 v1.2.2");
        expect(await NodeFSP.readFile(NodePath.join(brokenTargetDir, "keep-marker"), "utf8")).toBe(
          "preserved\n",
        );
        expect(
          (await NodeFSP.readdir(NodePath.join(preserveHome, "runtime/versions"))).sort(),
        ).toEqual(["1.2.2", version]);

        // 3. Unsupported platform fails clearly BEFORE making any network download request.
        const fakeBin = NodePath.join(root, "fake-uname-bin");
        await NodeFSP.mkdir(fakeBin, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(fakeBin, "uname"),
          `#!/bin/sh\ncase "$1" in -s) echo Darwin ;; -m) echo x86_64 ;; esac\n`,
          { mode: 0o755 },
        );
        const reqsBeforeUnsupported = requestedPaths.length;
        const unsupported = await runInstaller(
          NodePath.join(root, "home-unsupported"),
          NodePath.join(root, "bin-unsupported"),
          { PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}` },
        );
        expect(unsupported.code).not.toBe(0);
        expect(unsupported.output).toContain("darwin-x64");
        expect(unsupported.output).toContain("@n1-code/cli");
        expect(requestedPaths.length).toBe(reqsBeforeUnsupported);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });
  },
);

describe.skipIf(HostProcess.Platform.defaultValue() !== "win32")("install.ps1 n1 command", () => {
  it("replaces only its own n1.cmd, also in non-ASCII and bracketed paths", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n1-install-ps1-"));
    try {
      // Windows PowerShell 5.1 reads files as ANSI by default and expands wildcards in paths.
      const home = NodePath.join(root, "José", ".n1");
      const binDir = NodePath.join(root, "bin[n1]");
      const shim = NodePath.join(binDir, "n1.cmd");
      await NodeFSP.mkdir(binDir, { recursive: true });

      const desktopShim = '@echo off\r\n"C:\\Program Files\\N1 Code\\N1 Code.exe" "x" %*\r\n';
      await NodeFSP.writeFile(shim, desktopShim);
      const foreign = await installOver({ script: "install.ps1", home, binDir });
      expect(foreign.code).not.toBe(0);
      expect(foreign.output).toContain("another n1 is already at");
      expect(await NodeFSP.readFile(shim, "utf8")).toBe(desktopShim);

      // A hand-edited wrapper may set its own environment; replacing it would drop that.
      const edited = `@echo off\r\nset "T3CODE_HOME=D:\\other"\r\n"${NodePath.join(home, "runtime", "versions", "1.0.0", "n1.exe")}" %*`;
      await NodeFSP.writeFile(shim, edited, "utf8");
      const wrapper = await installOver({ script: "install.ps1", home, binDir });
      expect(wrapper.code).not.toBe(0);
      expect(await NodeFSP.readFile(shim, "utf8")).toBe(edited);

      const climbing = `@echo off\r\n"${NodePath.join(home, "runtime", "versions")}\\..\\other\\n1.exe" %*`;
      await NodeFSP.writeFile(shim, climbing, "utf8");
      const outside = await installOver({ script: "install.ps1", home, binDir });
      expect(outside.code).not.toBe(0);
      expect(await NodeFSP.readFile(shim, "utf8")).toBe(climbing);

      const older = NodePath.join(home, "runtime", "versions", "1.0.0", "n1.exe");
      await NodeFSP.writeFile(shim, `@echo off\r\n"${older}" %*`, "utf8");
      const upgrade = await installOver({ script: "install.ps1", home, binDir });
      expect(upgrade.code, upgrade.output).toBe(0);
      expect(await NodeFSP.readFile(shim, "utf8")).toContain(
        NodePath.join(upgrade.target, "n1.exe"),
      );

      const again = await installOver({ script: "install.ps1", home, binDir });
      expect(again.code, again.output).toBe(0);

      // Another n1 first on PATH still runs, so the installer names this one in full.
      const otherBin = NodePath.join(root, "other");
      await NodeFSP.mkdir(otherBin);
      await NodeFSP.writeFile(NodePath.join(otherBin, "n1.cmd"), "@echo off\r\n");
      // Windows spells it Path; a second PATH key would be ambiguous.
      const pathKey =
        Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
      const shadowed = await installOver({
        script: "install.ps1",
        home,
        binDir,
        env: { [pathKey]: `${otherBin};${process.env[pathKey] ?? ""}` },
      });
      expect(shadowed.code, shadowed.output).toBe(0);
      expect(shadowed.output).toContain(
        `Another n1 at ${NodePath.join(otherBin, "n1.cmd")} runs first`,
      );

      // Its own folder on PATH with a trailing separator is already on PATH.
      const slashed = await installOver({
        script: "install.ps1",
        home,
        binDir,
        env: { [pathKey]: `${binDir}\\;${process.env[pathKey] ?? ""}` },
      });
      expect(slashed.code, slashed.output).toBe(0);
      expect(slashed.output).toContain("to use N1 Code here");
      // The same when the install folder itself is given with a trailing separator.
      const bothSlashed = await installOver({
        script: "install.ps1",
        home,
        binDir: `${binDir}\\`,
        env: { [pathKey]: `${binDir}\\;${process.env[pathKey] ?? ""}` },
      });
      expect(bothSlashed.code, bothSlashed.output).toBe(0);
      expect(bothSlashed.output).toContain("to use N1 Code here");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("installer checksum", () => {
  it.each(
    ["home\\data", "home\ndata"].flatMap((homeName) =>
      [true, false].map((validChecksum) => ({ homeName, validChecksum })),
    ),
  )(
    "verifies home $homeName with valid checksum $validChecksum",
    async ({ homeName, validChecksum }) => {
      const availableTools = ["sha256sum", "shasum"].filter(
        (tool) =>
          NodeChildProcess.spawnSync("sh", ["-c", 'command -v "$1"', "sh", tool]).status === 0,
      );
      expect(availableTools.length).toBeGreaterThan(0);
      for (const checksumTool of availableTools) {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n1-install-checksum-"));
        const home = NodePath.join(root, homeName);
        const version = "1.2.3";
        const stem = `n1-${version}-linux-${HostProcess.Architecture.defaultValue()}`;
        const archiveName = `${stem}.tar.gz`;
        const server = NodeHttp.createServer();
        try {
          const tools = NodePath.join(root, "tools");
          await NodeFSP.mkdir(tools);
          for (const command of [
            "sh",
            "uname",
            "tar",
            "gzip",
            "cut",
            "curl",
            "grep",
            "mkdir",
            "mktemp",
            "rm",
            "mv",
            "ln",
            "chmod",
            "sed",
            checksumTool,
          ]) {
            const executable = NodeChildProcess.execFileSync(
              "sh",
              ["-c", 'command -v "$1"', "sh", command],
              { encoding: "utf8" },
            ).trim();
            await NodeFSP.symlink(executable, NodePath.join(tools, command));
          }
          await NodeFSP.mkdir(NodePath.join(root, stem));
          await NodeFSP.writeFile(
            NodePath.join(root, stem, "n1"),
            "#!/bin/sh\necho 'n1 v1.2.3'\n",
            { mode: 0o755 },
          );
          const archivePath = NodePath.join(root, archiveName);
          NodeChildProcess.execFileSync("tar", ["-czf", archivePath, "-C", root, stem]);
          const archive = await NodeFSP.readFile(archivePath);
          const digest = NodeCrypto.createHash("sha256").update(archive).digest("hex");
          server.on("request", (request, response) => {
            response.end(
              request.url?.endsWith("/SHA256SUMS")
                ? `${validChecksum ? digest : "0".repeat(64)}  ${archiveName}\n`
                : archive,
            );
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          const address = server.address();
          if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
          const { code, output } = await new Promise<{ code: number | null; output: string }>(
            (resolve, reject) => {
              const child = NodeChildProcess.spawn(
                "sh",
                [NodePath.resolve(import.meta.dirname, "install.sh")],
                {
                  env: {
                    ...process.env,
                    PATH: tools,
                    T3CODE_VERSION: version,
                    T3CODE_HOME: home,
                    T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
                    T3CODE_RELEASE_BASE_URL: `http://127.0.0.1:${address.port}`,
                  },
                  stdio: ["ignore", "pipe", "pipe"],
                },
              );
              let output = "";
              child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.on("error", reject);
              child.on("close", (code) => resolve({ code, output }));
            },
          );
          const versions = NodePath.join(home, "runtime/versions");
          if (validChecksum) {
            expect(code, `${checksumTool}: ${output}`).toBe(0);
            expect(
              await NodeFSP.readFile(NodePath.join(versions, version, ".install-complete"), "utf8"),
            ).toBe("1.2.3\n");
            expect(
              NodeChildProcess.execFileSync(NodePath.join(root, "bin/n1"), ["--version"], {
                encoding: "utf8",
              }).trim(),
            ).toBe("n1 v1.2.3");
          } else {
            expect(code).not.toBe(0);
            expect(output).toContain("checksum mismatch");
            expect(output).not.toContain("Installed N1 Code");
            expect(await NodeFSP.readdir(versions)).toEqual([]);
          }
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
          await NodeFSP.rm(root, { recursive: true, force: true });
        }
      }
    },
  );
});
