// @effect-diagnostics nodeBuiltinImport:off -- Native extension installation uses isolated filesystem fixtures.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeEvents from "node:events";
import type { Message, MessageBus } from "dbus-next";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { GnomeCaptureSetup, installGnomeCaptureBundle } from "./GnomeCaptureSetup.ts";
import { GNOME_CAPTURE_FILES, GNOME_CAPTURE_UUID } from "./gnomeCaptureBundle.ts";

let dataHome: string;
const bundle = NodePath.resolve(import.meta.dirname, "../../gnome-extension");
const installedPath = () => NodePath.join(dataHome, "gnome-shell/extensions", GNOME_CAPTURE_UUID);
beforeEach(async () => {
  dataHome = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-gnome-setup-test-"));
});
afterEach(async () => {
  await NodeFSP.rm(dataHome, { recursive: true, force: true });
});

function fixture(
  options: {
    state?: number;
    version?: number;
    shell?: string;
    enabled?: boolean;
    accepted?: boolean;
    error?: string;
  } = {},
) {
  const call = vi.fn(async (message: Message) => ({
    body: [
      message.member === "GetAll"
        ? {
            ShellVersion: { value: options.shell ?? "50.0" },
            UserExtensionsEnabled: { value: options.enabled ?? true },
          }
        : message.member === "GetExtensionInfo"
          ? {
              ...(options.state === undefined ? {} : { state: { value: options.state } }),
              ...(options.version === undefined ? {} : { version: { value: options.version } }),
              error: { value: options.error ?? "" },
            }
          : (options.accepted ?? true),
    ],
  }));
  const disconnect = vi.fn();
  const bus = Object.assign(new NodeEvents.EventEmitter(), { call, disconnect });
  return {
    setup: new GnomeCaptureSetup({ bundle, dataHome }, bus as unknown as MessageBus),
    call,
    disconnect,
    bus,
  };
}

it("installs exactly the bundled payload offline and leaves other extensions alone", async () => {
  const other = NodePath.join(dataHome, "gnome-shell/extensions/other@example");
  await NodeFSP.mkdir(other, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(other, "keep.txt"), "keep");
  await installGnomeCaptureBundle({ bundle, dataHome });
  expect((await NodeFSP.readdir(installedPath())).sort()).toEqual([...GNOME_CAPTURE_FILES].sort());
  for (const file of GNOME_CAPTURE_FILES) {
    expect(await NodeFSP.readFile(NodePath.join(installedPath(), file))).toEqual(
      await NodeFSP.readFile(NodePath.join(bundle, file)),
    );
  }
  expect(await NodeFSP.readFile(NodePath.join(other, "keep.txt"), "utf8")).toBe("keep");
  await installGnomeCaptureBundle({ bundle, dataHome });
  const backups = await NodeFSP.readdir(NodePath.join(dataHome, "n1code", "extension-backups"));
  expect(backups).toHaveLength(1);
});

it.each([
  [{ state: 1, version: 4 }, "enabled"],
  [{ state: 1, version: 3, shell: "51.0" }, "update-required"],
  [{ state: 2, version: 4, enabled: false }, "extensions-disabled"],
  [{ shell: "52.0" }, "unsupported"],
] as const)("reports GNOME setup state %j", async (options, status) => {
  const { setup, call } = fixture(options);
  expect((await setup.state()).status).toBe(status);
  expect(call.mock.calls.map(([message]) => message.member).sort()).toEqual([
    "GetAll",
    "GetExtensionInfo",
  ]);
  setup.close();
});

it("requires login for local installs and updates until the new version is loaded", async () => {
  await installGnomeCaptureBundle({ bundle, dataHome });
  for (const options of [{}, { state: 1, version: 1 }, { state: 1, version: 3 }]) {
    const { setup } = fixture(options);
    expect((await setup.state()).status).toBe("restart-required");
    setup.close();
  }
  const { setup } = fixture({ state: 2, version: 4 });
  expect((await setup.state()).status).toBe("disabled");
  setup.close();
});

it("upgrades an existing v3 T3SnapShot installation to v4 N1SnapShot", async () => {
  await NodeFSP.mkdir(installedPath(), { recursive: true });
  await NodeFSP.writeFile(
    NodePath.join(installedPath(), "metadata.json"),
    JSON.stringify({
      uuid: GNOME_CAPTURE_UUID,
      name: "N1 Code SnapShots",
      "shell-version": ["45", "46", "47", "48", "49", "50", "51"],
      version: 3,
    }),
  );
  await NodeFSP.writeFile(
    NodePath.join(installedPath(), "extension.js"),
    'const NAME = "org.gnome.Shell.Extensions.T3SnapShot";\n',
  );

  // Even an un-restarted v3 install should offer the v4 upgrade directly rather than requiring two logins.
  const unloaded = fixture({});
  expect((await unloaded.setup.state()).status).toBe("update-required");
  unloaded.setup.close();

  const loadedV3 = fixture({ state: 1, version: 3 });
  expect((await loadedV3.setup.state()).status).toBe("update-required");
  await loadedV3.setup.perform("install-extension");
  expect((await loadedV3.setup.state()).status).toBe("restart-required");
  loadedV3.setup.close();

  const installedMetadata = JSON.parse(
    await NodeFSP.readFile(NodePath.join(installedPath(), "metadata.json"), "utf8"),
  ) as { version: number };
  expect(installedMetadata.version).toBe(4);
  const installedExtension = await NodeFSP.readFile(
    NodePath.join(installedPath(), "extension.js"),
    "utf8",
  );
  expect(installedExtension).toContain("org.gnome.Shell.Extensions.N1SnapShot");
  expect(installedExtension).not.toContain("org.gnome.Shell.Extensions.T3SnapShot");
  const backups = await NodeFSP.readdir(NodePath.join(dataHome, "n1code", "extension-backups"));
  expect(backups).toHaveLength(1);

  const loadedV4 = fixture({ state: 1, version: 4 });
  expect((await loadedV4.setup.state()).status).toBe("enabled");
  loadedV4.setup.close();
});
