import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ManagedPolicyLimits } from "@n1code/contracts";
import * as HostProcess from "@n1code/shared/HostProcess";
import { ManagedPolicyFileError } from "@n1code/shared/managedPolicyFile";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";
import type * as Electron from "electron";

const { focusedWebContents, ownerWindow } = vi.hoisted(() => ({
  focusedWebContents: vi.fn(),
  ownerWindow: vi.fn(),
}));
vi.mock("electron", () => ({
  webContents: { getFocusedWebContents: focusedWebContents },
  BrowserWindow: { fromWebContents: ownerWindow },
}));

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopBackendConfiguration from "../../backend/DesktopBackendConfiguration.ts";
import * as DesktopBackendManager from "../../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopShellEnvironment from "../../shell/DesktopShellEnvironment.ts";
import * as DesktopManagedPolicy from "../../app/DesktopManagedPolicy.ts";
import * as DesktopWslEnvironment from "../../wsl/DesktopWslEnvironment.ts";
import * as ElectronDialog from "../../electron/ElectronDialog.ts";
import * as ElectronMenu from "../../electron/ElectronMenu.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import {
  acknowledgePaneTransfer,
  beginTearOffHalo,
  claimPendingPaneTransfers,
  dockToMainWindow,
  endTearOffHalo,
  getAlwaysOnTop,
  getLocalEnvironmentBootstraps,
  getWindowFullscreenState,
  getWindowIdentity,
  installRelayTelemetryEnabled,
  openNewWindow,
  pickFolder,
  pickProjectFavicon,
  pickThemeFiles,
  probeRemoteEditors,
  readMedia,
  reportOpenThreads,
  reportSplitViewMenuState,
  resetWindowPosition,
  setAlwaysOnTop,
  setTearOffHalo,
  showContextMenu,
  syncHtmlFullscreen,
  toLocalBackendPath,
  transferPane,
} from "./window.ts";

const readyWslConfig: DesktopBackendManager.DesktopBackendStartConfig = {
  executablePath: "wsl.exe",
  args: ["-d", "Ubuntu", "--", "node", "/app/bin.mjs"],
  entryPath: "/app/bin.mjs",
  cwd: "/app",
  env: {},
  extendEnv: false,
  bootstrap: {
    mode: "desktop",
    noBrowser: true,
    port: 3774,
    host: "0.0.0.0",
    desktopBootstrapToken: "bootstrap-token",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  },
  bootstrapDelivery: "stdin",
  httpBaseUrl: new URL("http://127.0.0.1:3774"),
  captureOutput: true,
  preflightFailure: Option.none(),
  runningDistro: "Ubuntu",
};

const defaultWslInstance: DesktopBackendManager.DesktopBackendInstance = {
  id: DesktopBackendManager.BackendInstanceId("wsl:default"),
  label: Effect.succeed("WSL (default distro)"),
  start: Effect.void,
  stop: () => Effect.void,
  currentConfig: Effect.succeedSome(readyWslConfig),
  snapshot: Effect.succeed({
    desiredRunning: true,
    ready: true,
    activePid: Option.some(123),
    restartAttempt: 0,
    restartScheduled: false,
  }),
  waitForReady: () => Effect.succeed(true),
};

const backendConfigurationLayer = Layer.succeed(
  DesktopBackendConfiguration.DesktopBackendConfiguration,
  {
    resolvePrimary: Effect.die("unexpected resolvePrimary"),
    resolvePrimaryLabel: Effect.succeed("Windows"),
    resolveWsl: () => Effect.die("unexpected resolveWsl"),
    currentBootstrapToken: Effect.succeed("current-window-token"),
  } satisfies DesktopBackendConfiguration.DesktopBackendConfiguration["Service"],
);

const bootstrapsLayer = (instances: ReadonlyArray<DesktopBackendManager.DesktopBackendInstance>) =>
  Layer.merge(DesktopBackendPool.layerTest([...instances]), backendConfigurationLayer);

describe("getLocalEnvironmentBootstraps", () => {
  it.effect("hands out the current window's token to a backend launched with the secret", () =>
    Effect.gen(function* () {
      const result = yield* getLocalEnvironmentBootstraps.handler();

      assert.deepEqual(result, [
        {
          id: "wsl:default",
          label: "WSL (Ubuntu)",
          runningDistro: "Ubuntu",
          httpBaseUrl: "http://127.0.0.1:3774/",
          wsBaseUrl: "ws://127.0.0.1:3774/",
          bootstrapToken: "current-window-token",
        },
      ]);
    }).pipe(
      Effect.provide(
        bootstrapsLayer([
          {
            ...defaultWslInstance,
            currentConfig: Effect.succeedSome({
              ...readyWslConfig,
              bootstrap: {
                ...readyWslConfig.bootstrap,
                desktopBootstrapSecret: "desktop-secret",
              },
            }),
          },
        ]),
      ),
    ),
  );

  it.effect("includes the token only once the backend has reported ready", () =>
    Effect.gen(function* () {
      const result = yield* getLocalEnvironmentBootstraps.handler();

      assert.deepEqual(result, [
        {
          id: "wsl:default",
          label: "WSL (Ubuntu)",
          runningDistro: "Ubuntu",
          httpBaseUrl: "http://127.0.0.1:3774/",
          wsBaseUrl: "ws://127.0.0.1:3774/",
        },
      ]);
    }).pipe(
      Effect.provide(
        bootstrapsLayer([
          {
            ...defaultWslInstance,
            snapshot: Effect.succeed({
              desiredRunning: true,
              ready: false,
              activePid: Option.some(123),
              restartAttempt: 0,
              restartScheduled: false,
            }),
          },
        ]),
      ),
    ),
  );
});

describe("pickFolder", () => {
  const senderWindow = {
    webContents: { id: 1 },
    isDestroyed: () => false,
  } as unknown as Electron.BrowserWindow;
  const pick = (
    targetEnvironmentId: string,
    selectedFolder: string,
    { wslOnly = false, instances = [defaultWslInstance] } = {},
  ) =>
    pickFolder.handler({ targetEnvironmentId }, { sender: { id: 1 } }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            platform: "win32",
          } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
          Layer.mock(ElectronDialog.ElectronDialog)({
            pickFolder: () => Effect.succeedSome(selectedFolder),
          }),
          Layer.mock(ElectronWindow.ElectronWindow)({ main: Effect.succeedSome(senderWindow) }),
          DesktopBackendPool.layerTest(instances),
          DesktopAppSettings.layerTest({
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            localEnvironmentEnabled: true,
            wslBackendEnabled: true,
            wslOnly,
          }),
          // Debian became the Windows default after wsl:default started on Ubuntu.
          DesktopWslEnvironment.layerTest({
            isAvailable: true,
            distros: [
              { name: "Ubuntu", isDefault: false, version: 2 },
              { name: "Debian", isDefault: true, version: 2 },
            ],
          }),
        ),
      ),
    );

  it.effect("converts a WSL folder only for the distro the target backend runs", () =>
    Effect.gen(function* () {
      const debian = "\\\\wsl$\\Debian\\tmp\\demo";
      const spaced = "\\\\wsl$\\Debian Dev\\tmp\\demo";
      assert.strictEqual(yield* pick("wsl:default", debian), debian);
      assert.strictEqual(yield* pick("wsl:default", spaced), spaced);
      assert.strictEqual(
        yield* pick("wsl:default", "\\\\wsl.localhost\\ubuntu\\tmp\\demo"),
        "/tmp/demo",
      );
      // An unpooled target has no known distro, so the renderer routes the folder.
      assert.strictEqual(yield* pick("wsl:Arch", debian), debian);
      // WSL-only mode runs the WSL backend as the primary instance.
      const primaryOnly = {
        wslOnly: true,
        instances: [
          { ...defaultWslInstance, id: DesktopBackendManager.BackendInstanceId("primary") },
        ],
      };
      assert.strictEqual(yield* pick("wsl:Ubuntu", debian, primaryOnly), debian);
      assert.strictEqual(
        yield* pick("wsl:Ubuntu", "\\\\wsl$\\Ubuntu\\tmp\\demo", primaryOnly),
        "/tmp/demo",
      );
    }),
  );
});

describe("toLocalBackendPath", () => {
  const { runningDistro: _, ...windowsConfig } = readyWslConfig;
  it.effect("converts paths through wslpath only for backends running in WSL", () =>
    Effect.gen(function* () {
      const convert = (backendId: string, path = "C:\\Users\\me\\project") =>
        toLocalBackendPath.handler({ backendId, path });
      assert.strictEqual(yield* convert("primary"), "C:\\Users\\me\\project");
      assert.strictEqual(yield* convert("wsl:default"), "/drives/c/Users/me/project");
      assert.strictEqual(yield* convert("wsl:missing"), null);
      assert.strictEqual(
        yield* convert("wsl:default", "\\\\wsl.localhost\\ubuntu\\home\\me\\repo"),
        "/home/me/repo",
      );
      assert.strictEqual(yield* convert("wsl:default", "\\\\wsl$\\Debian\\home\\me\\repo"), null);
      assert.strictEqual(
        yield* convert("primary", "\\\\wsl$\\Debian\\home\\me\\repo"),
        "\\\\wsl$\\Debian\\home\\me\\repo",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          DesktopBackendPool.layerTest([
            {
              ...defaultWslInstance,
              id: DesktopBackendManager.BackendInstanceId("primary"),
              currentConfig: Effect.succeedSome(windowsConfig),
            },
            defaultWslInstance,
          ]),
          DesktopWslEnvironment.layerTest({
            windowsToWslPath: (distro, windowsPath) =>
              distro === "Ubuntu" && windowsPath === "C:\\Users\\me\\project"
                ? Option.some("/drives/c/Users/me/project")
                : Option.none(),
          }),
        ),
      ),
    ),
  );
});

describe("installRelayTelemetryEnabled", () => {
  // The renderer reads this over sync IPC, so the answer must not wait on the filesystem.
  const relayTelemetryEnabled = (
    env: NodeJS.ProcessEnv,
    policy?: Parameters<typeof DesktopManagedPolicy.layerTest>[0],
    loginShellEnv: NodeJS.ProcessEnv = {},
  ) =>
    Effect.gen(function* () {
      const listeners = new Map<string, DesktopIpc.DesktopIpcSyncListener>();
      const ipcMain: DesktopIpc.DesktopIpcMain = {
        removeHandler: () => undefined,
        handle: () => undefined,
        removeAllListeners: (channel) => void listeners.delete(channel),
        on: (channel, listener) => void listeners.set(channel, listener),
      };
      let discoveryFinished = false;
      const ask = () => {
        const event = { returnValue: undefined as unknown };
        listeners.get(IpcChannels.GET_RELAY_TELEMETRY_ENABLED_CHANNEL)?.(event as never);
        return event.returnValue;
      };
      yield* installRelayTelemetryEnabled().pipe(
        Effect.provideService(HostProcess.Environment, env),
        Effect.provideService(DesktopShellEnvironment.DesktopShellEnvironment, {
          installIntoProcess: Effect.succeed(true),
          awaitDiscovery: Effect.succeed(true),
          awaitUserShellDiscovery: Effect.succeed(true),
          discoveryFinished: Effect.sync(() => discoveryFinished),
          updates: Stream.empty,
        }),
        Effect.provide(
          Layer.mergeAll(DesktopIpc.layerTest(ipcMain), DesktopManagedPolicy.layerTest(policy)),
        ),
      );
      const beforeDiscovery = ask();
      // The login shell's values land in the process env after startup has installed handlers.
      Object.assign(env, loginShellEnv);
      discoveryFinished = true;
      return { beforeDiscovery, afterDiscovery: ask() };
    }).pipe(Effect.scoped);

  it.effect("reads the desktop host opt-out before returning the renderer policy", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* relayTelemetryEnabled({ T3CODE_TELEMETRY_ENABLED: "false" }), {
        beforeDiscovery: false,
        afterDiscovery: false,
      });
      // N1 Code hard-disables relay telemetry regardless of login shell environment.
      assert.deepEqual(yield* relayTelemetryEnabled({}), {
        beforeDiscovery: false,
        afterDiscovery: false,
      });
      assert.deepEqual(
        yield* relayTelemetryEnabled({}, undefined, { T3CODE_TELEMETRY_ENABLED: "false" }),
        { beforeDiscovery: false, afterDiscovery: false },
      );
    }),
  );

  it.effect("turns relay tracing off when the managed policy turns telemetry off", () =>
    Effect.gen(function* () {
      const policy = (limits: ManagedPolicyLimits) => ({
        schemaVersion: 1 as const,
        organization: "Example Corp",
        limits,
      });
      const after = function* (...args: Parameters<typeof relayTelemetryEnabled>) {
        return (yield* relayTelemetryEnabled(...args)).afterDiscovery;
      };
      assert.isFalse(yield* after({}, policy({ telemetry: false })));
      assert.isFalse(yield* after({}, policy({ webhookTasks: false })));
      // A policy that cannot be read fails closed.
      assert.isFalse(
        yield* after({}, new ManagedPolicyFileError({ path: "/test", reason: "bad JSON" })),
      );
    }),
  );
});

describe("readMedia", () => {
  it.effect("reads http(s) media only for the main window", () =>
    Effect.gen(function* () {
      const mib = new Uint8Array(1024 * 1024);
      const fetch = vi.fn(async (url: string) => {
        if (url.endsWith("/missing.png")) return new Response("Not Found", { status: 404 });
        if (url.endsWith("/small.png")) return new Response(new Uint8Array([1, 2]));
        let sent = 0;
        // 257 MiB from one reused chunk: over the cap without allocating it.
        const huge = new ReadableStream<Uint8Array>({
          pull: (controller) => (sent++ < 257 ? controller.enqueue(mib) : controller.close()),
        });
        return new Response(huge);
      });
      const main = {
        webContents: { id: 1, session: { fetch } },
      } as unknown as Electron.BrowserWindow;
      const read = (url: string, senderId: number) =>
        readMedia
          .handler(url, { sender: { id: senderId } })
          .pipe(
            Effect.provide(
              Layer.mock(ElectronWindow.ElectronWindow)({ main: Effect.succeedSome(main) }),
            ),
          );

      assert.strictEqual(yield* read("https://example.com/a.png", 2), null);
      assert.strictEqual(yield* read("file:///etc/passwd", 1), null);
      assert.strictEqual(fetch.mock.calls.length, 0);
      assert.deepEqual(yield* read("https://example.com/small.png", 1), {
        status: 200,
        mimeType: "",
        data: Buffer.from([1, 2]),
      });
      assert.deepEqual(yield* read("https://example.com/missing.png", 1), {
        status: 404,
        mimeType: "text/plain;charset=UTF-8",
        data: new Uint8Array(),
      });
      assert.deepEqual(yield* read("https://example.com/huge.mp4", 1), {
        status: 413,
        mimeType: "",
        data: new Uint8Array(),
      });
    }),
  );
});

describe("syncHtmlFullscreen", () => {
  const fullscreenWindow = (fullscreen: boolean, { animatedExit = false } = {}) => {
    let current = fullscreen;
    let exiting = false;
    const queued: boolean[] = [];
    const leaveListeners: Array<() => void> = [];
    const leave = () => {
      current = false;
      for (const listener of leaveListeners) listener();
    };
    // Like macOS, an animated exit keeps reporting fullscreen and queues requests until it ends.
    const setFullScreen = vi.fn((next: boolean) => {
      if (exiting) queued.push(next);
      else if (next) current = true;
      else if (!current) return;
      else if (animatedExit) exiting = true;
      else leave();
    });
    const finishExit = () => {
      exiting = false;
      leave();
      for (const next of queued.splice(0)) setFullScreen(next);
    };
    const window = {
      webContents: { id: 1 },
      isDestroyed: () => false,
      isFullScreen: () => current,
      setFullScreen,
      on: (event: string, listener: () => void) => {
        if (event === "leave-full-screen") leaveListeners.push(listener);
      },
    } as unknown as Electron.BrowserWindow;
    const layer = Layer.mock(ElectronWindow.ElectronWindow)({ main: Effect.succeedSome(window) });
    return { window, setFullScreen, finishExit, layer };
  };
  const fromMainRenderer = { sender: { id: 1 } };

  it.effect("takes the screen for the app's own fullscreen element and gives it back", () => {
    const { window, layer } = fullscreenWindow(false);
    return Effect.gen(function* () {
      yield* syncHtmlFullscreen.handler(true, fromMainRenderer);
      assert.isTrue(window.isFullScreen());

      yield* syncHtmlFullscreen.handler(false, fromMainRenderer);
      assert.isFalse(window.isFullScreen());
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps a window the user had already made fullscreen", () => {
    const { window, setFullScreen, layer } = fullscreenWindow(true);
    return Effect.gen(function* () {
      yield* syncHtmlFullscreen.handler(true, fromMainRenderer);
      yield* syncHtmlFullscreen.handler(false, fromMainRenderer);

      assert.isTrue(window.isFullScreen());
      assert.strictEqual(setFullScreen.mock.calls.length, 0);
    }).pipe(Effect.provide(layer));
  });
});

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "finds remote editors installed without PATH launchers",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-remote-editors-" });
      for (const app of ["Cursor", "Visual Studio Code", "WebStorm"]) {
        const executable = path.join(
          home,
          "Applications",
          `${app}.app`,
          app === "WebStorm" ? "Contents/MacOS/webstorm" : "Contents/Resources/app/bin/code",
        );
        yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
        yield* fs.writeFileString(executable, "#!/bin/sh\n");
        yield* fs.chmod(executable, 0o755);
      }
      const editors = yield* probeRemoteEditors.handler(undefined).pipe(
        Effect.provideService(HostProcess.Environment, {
          HOME: home,
          PATH: path.join(home, "empty"),
        }),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
      assert.include(editors, "cursor");
      assert.include(editors, "vscode");
      assert.include(editors, "webstorm");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

describe("multi-window per-sender IPC resolution", () => {
  const makeTwoWindowFixture = () => {
    let primaryAlwaysOnTop = false;
    let secondaryAlwaysOnTop = false;
    const primary = {
      webContents: { id: 1 },
      isDestroyed: () => false,
      isFullScreen: () => true,
      isAlwaysOnTop: () => primaryAlwaysOnTop,
      setAlwaysOnTop: vi.fn((next: boolean) => {
        primaryAlwaysOnTop = next;
      }),
    } as unknown as Electron.BrowserWindow;
    const secondary = {
      webContents: { id: 2 },
      isDestroyed: () => false,
      isFullScreen: () => false,
      isAlwaysOnTop: () => secondaryAlwaysOnTop,
      setAlwaysOnTop: vi.fn((next: boolean) => {
        secondaryAlwaysOnTop = next;
      }),
    } as unknown as Electron.BrowserWindow;

    const electronWindowLayer = Layer.mock(ElectronWindow.ElectronWindow)({
      main: Effect.succeedSome(primary),
      focusedAppWindow: Effect.succeedSome(primary),
      focusedMainOrFirst: Effect.succeedSome(primary),
      currentMainOrFirst: Effect.succeedSome(primary),
      appWindowForWebContents: (id) =>
        id === 1
          ? Effect.succeedSome(primary)
          : id === 2
            ? Effect.succeedSome(secondary)
            : Effect.succeedNone,
    });
    return { primary, secondary, electronWindowLayer };
  };

  it.effect(
    "resolves sender window for getWindowFullscreenState, dialogs, contextMenu, and alwaysOnTop",
    () =>
      Effect.gen(function* () {
        const { primary, secondary, electronWindowLayer } = makeTwoWindowFixture();
        const recordedOwners: Array<Option.Option<Electron.BrowserWindow>> = [];
        const contextMenuWindows: Array<Electron.BrowserWindow> = [];

        const sharedLayer = Layer.mergeAll(
          electronWindowLayer,
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            platform: "darwin",
            resolvePickFolderDefaultPath: () => Option.none(),
          } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
          Layer.succeed(HostProcess.HomeDirectory, "/Users/alice"),
          FileSystem.layerNoop({ exists: () => Effect.succeed(false) }),
          Path.layer,
          DesktopAppSettings.layerTest({
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            localEnvironmentEnabled: true,
          }),
          DesktopWslEnvironment.layerTest(),
          DesktopBackendPool.layerTest([defaultWslInstance]),
          Layer.mock(ElectronDialog.ElectronDialog)({
            pickFolder: (input) =>
              Effect.sync(() => {
                recordedOwners.push(input.owner);
                return Option.some("/tmp/project");
              }),
            pickFiles: (input) =>
              Effect.sync(() => {
                recordedOwners.push(input.owner);
                return [];
              }),
          }),
          Layer.mock(ElectronMenu.ElectronMenu)({
            showContextMenu: (input) =>
              Effect.sync(() => {
                contextMenuWindows.push(input.window);
                return Option.some("item-1");
              }),
          }),
        );

        yield* Effect.gen(function* () {
          // Primary is fullscreen=true and focused, secondary is fullscreen=false.
          assert.isTrue(
            yield* getWindowFullscreenState.handler({
              sender: { id: 1 },
              returnValue: undefined,
            }),
          );
          assert.isFalse(
            yield* getWindowFullscreenState.handler({
              sender: { id: 2 },
              returnValue: undefined,
            }),
          );

          const fromSecondary = { sender: { id: 2 } };
          assert.equal(yield* pickFolder.handler(undefined, fromSecondary), "/tmp/project");
          assert.equal(yield* pickProjectFavicon.handler(undefined, fromSecondary), null);
          assert.equal(yield* pickThemeFiles.handler(undefined, fromSecondary), null);
          assert.deepEqual(
            recordedOwners.map((owner) => Option.getOrUndefined(owner)),
            [secondary, secondary, secondary],
          );

          assert.equal(
            yield* showContextMenu.handler(
              { items: [{ id: "item-1", label: "Open" }] },
              fromSecondary,
            ),
            "item-1",
          );
          assert.deepEqual(contextMenuWindows, [secondary]);

          assert.isFalse(yield* getAlwaysOnTop.handler(undefined, fromSecondary));
          assert.isTrue(yield* setAlwaysOnTop.handler(true, fromSecondary));
          assert.isTrue(yield* getAlwaysOnTop.handler(undefined, fromSecondary));
          assert.isFalse(yield* getAlwaysOnTop.handler(undefined, { sender: { id: 1 } }));
          assert.notStrictEqual(primary.isAlwaysOnTop(), secondary.isAlwaysOnTop());
        }).pipe(Effect.provide(sharedLayer));
      }),
  );

  it.effect(
    "forwards sender window to openNewWindow, dock, thread/menu reporting, reset, and halo handlers",
    () =>
      Effect.gen(function* () {
        const { primary, secondary, electronWindowLayer } = makeTwoWindowFixture();
        const events: Array<readonly [string, unknown]> = [];

        const desktopWindowLayer = Layer.mock(DesktopWindow.DesktopWindow)({
          openNewWindow: (options, caller) =>
            Effect.sync(() => {
              events.push(["openNewWindow", { options, caller }]);
              return { window: primary, focusedExisting: true };
            }),
          dockToMainWindow: (caller, options) =>
            Effect.sync(() => {
              events.push(["dockToMainWindow", { caller, options }]);
            }),
          reportOpenThreads: (caller, threadKeys) =>
            Effect.sync(() => {
              events.push(["reportOpenThreads", { caller, threadKeys }]);
            }),
          reportSplitViewMenuState: (caller, state) =>
            Effect.sync(() => {
              events.push(["reportSplitViewMenuState", { caller, state }]);
            }),
          resetWindowPosition: (caller) =>
            Effect.sync(() => {
              events.push(["resetWindowPosition", caller]);
            }),
          beginTearOffHalo: (options) =>
            Effect.sync(() => {
              events.push(["beginTearOffHalo", options]);
            }),
          setTearOffHalo: (options) =>
            Effect.sync(() => {
              events.push(["setTearOffHalo", options]);
            }),
          endTearOffHalo: Effect.sync(() => {
            events.push(["endTearOffHalo", true]);
          }),
        });

        const fromSecondary = { sender: { id: 2 } };
        yield* Effect.gen(function* () {
          const opened = yield* openNewWindow.handler(
            { routePath: "/env/t-1", threadKey: "env:t-1", popout: true },
            fromSecondary,
          );
          assert.deepEqual(opened, { focusedExisting: true });

          yield* dockToMainWindow.handler(
            { routePath: "/env/t-1", threadKey: "env:t-1" },
            fromSecondary,
          );
          yield* reportOpenThreads.handler(["env:t-1", "env:t-2"], fromSecondary);
          yield* reportSplitViewMenuState.handler(
            {
              split: true,
              canSplitRight: true,
              canSplitBelow: true,
              moveLeft: false,
              moveRight: true,
              moveUp: false,
              moveDown: false,
              isSecondaryWindow: true,
            },
            fromSecondary,
          );
          yield* resetWindowPosition.handler(undefined, fromSecondary);
          yield* beginTearOffHalo.handler({ title: "Thread 1", subtitle: "main" }, fromSecondary);
          yield* setTearOffHalo.handler({ armed: true, screenX: 400, screenY: 300 }, fromSecondary);
          yield* endTearOffHalo.handler(undefined, fromSecondary);
        }).pipe(Effect.provide(Layer.mergeAll(electronWindowLayer, desktopWindowLayer)));

        assert.deepEqual(events[0], [
          "openNewWindow",
          {
            options: { routePath: "/env/t-1", threadKey: "env:t-1", popout: true },
            caller: secondary,
          },
        ]);
        assert.deepEqual(events[1], [
          "dockToMainWindow",
          { caller: secondary, options: { routePath: "/env/t-1", threadKey: "env:t-1" } },
        ]);
        assert.deepEqual(events[2], [
          "reportOpenThreads",
          { caller: secondary, threadKeys: ["env:t-1", "env:t-2"] },
        ]);
        assert.equal(events[3]?.[0], "reportSplitViewMenuState");
        assert.strictEqual((events[3]?.[1] as { caller: unknown } | undefined)?.caller, secondary);
        assert.deepEqual(events[4], ["resetWindowPosition", secondary]);
        assert.deepEqual(events[5], ["beginTearOffHalo", { title: "Thread 1", subtitle: "main" }]);
        assert.deepEqual(events[6], [
          "setTearOffHalo",
          { armed: true, screenX: 400, screenY: 300 },
        ]);
        assert.deepEqual(events[7], ["endTearOffHalo", true]);
      }),
  );

  it.effect(
    "never falls back to an unrelated window when sender lookup fails or the sender is destroyed",
    () =>
      Effect.gen(function* () {
        let primaryAlwaysOnTop = true;
        let secondaryDestroyed = false;
        const primarySetAlwaysOnTop = vi.fn((next: boolean) => {
          primaryAlwaysOnTop = next;
        });
        const primary = {
          webContents: { id: 1 },
          isDestroyed: () => false,
          isFullScreen: () => true,
          isAlwaysOnTop: () => primaryAlwaysOnTop,
          setAlwaysOnTop: primarySetAlwaysOnTop,
        } as unknown as Electron.BrowserWindow;
        const secondary = {
          webContents: { id: 2 },
          isDestroyed: () => secondaryDestroyed,
          isFullScreen: () => true,
          isAlwaysOnTop: () => true,
          setAlwaysOnTop: vi.fn(),
        } as unknown as Electron.BrowserWindow;

        const unexpectedCalls: string[] = [];
        const layer = Layer.mergeAll(
          Layer.mock(ElectronWindow.ElectronWindow)({
            main: Effect.succeedSome(primary),
            focusedAppWindow: Effect.succeedSome(primary),
            focusedMainOrFirst: Effect.succeedSome(primary),
            currentMainOrFirst: Effect.succeedSome(primary),
            appWindowForWebContents: (id) =>
              id === 1
                ? Effect.succeedSome(primary)
                : id === 2
                  ? Effect.succeedSome(secondary)
                  : Effect.succeedNone,
          }),
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            platform: "darwin",
            resolvePickFolderDefaultPath: () => Option.none(),
          } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
          Layer.succeed(HostProcess.HomeDirectory, "/Users/alice"),
          FileSystem.layerNoop({ exists: () => Effect.succeed(false) }),
          Path.layer,
          DesktopAppSettings.layerTest({
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            localEnvironmentEnabled: true,
          }),
          DesktopWslEnvironment.layerTest(),
          DesktopBackendPool.layerTest([defaultWslInstance]),
          Layer.mock(ElectronDialog.ElectronDialog)({
            pickFolder: () =>
              Effect.sync(() => {
                unexpectedCalls.push("pickFolder");
                return Option.some("/tmp/project");
              }),
            pickFiles: () =>
              Effect.sync(() => {
                unexpectedCalls.push("pickFiles");
                return ["/tmp/file.png"];
              }),
          }),
          Layer.mock(ElectronMenu.ElectronMenu)({
            showContextMenu: () =>
              Effect.sync(() => {
                unexpectedCalls.push("showContextMenu");
                return Option.some("item-1");
              }),
          }),
          Layer.mock(DesktopWindow.DesktopWindow)({
            dockToMainWindow: () =>
              Effect.sync(() => {
                unexpectedCalls.push("dockToMainWindow");
              }),
            getWindowIdentity: () =>
              Effect.sync(() => {
                unexpectedCalls.push("getWindowIdentity");
                return { windowId: "win-1", isPrimary: true, isPopout: false };
              }),
            transferPane: (_caller, request) =>
              Effect.sync(() => {
                unexpectedCalls.push("transferPane");
                return { transferId: request.transferId, ok: true };
              }),
            acknowledgePaneTransfer: () =>
              Effect.sync(() => {
                unexpectedCalls.push("acknowledgePaneTransfer");
                return true;
              }),
            claimPendingPaneTransfers: () =>
              Effect.sync(() => {
                unexpectedCalls.push("claimPendingPaneTransfers");
                return [];
              }),
            reportOpenThreads: () =>
              Effect.sync(() => {
                unexpectedCalls.push("reportOpenThreads");
              }),
            reportSplitViewMenuState: () =>
              Effect.sync(() => {
                unexpectedCalls.push("reportSplitViewMenuState");
              }),
            resetWindowPosition: () =>
              Effect.sync(() => {
                unexpectedCalls.push("resetWindowPosition");
              }),
          }),
        );

        secondaryDestroyed = true;
        const missingSenders: ReadonlyArray<DesktopIpc.DesktopIpcSyncEvent | undefined> = [
          { sender: { id: 999 }, returnValue: undefined },
          { sender: { id: 2 }, returnValue: undefined },
          undefined,
        ];

        yield* Effect.gen(function* () {
          for (const missingSender of missingSenders) {
            assert.isFalse(yield* getWindowFullscreenState.handler(missingSender));
            assert.isNull(yield* pickFolder.handler(undefined, missingSender));
            assert.isNull(yield* pickProjectFavicon.handler(undefined, missingSender));
            assert.isNull(yield* pickThemeFiles.handler(undefined, missingSender));
            assert.isNull(
              yield* showContextMenu.handler(
                { items: [{ id: "item-1", label: "Open" }] },
                missingSender,
              ),
            );
            assert.isFalse(yield* getAlwaysOnTop.handler(undefined, missingSender));
            assert.isFalse(yield* setAlwaysOnTop.handler(false, missingSender));
            yield* dockToMainWindow.handler(
              { routePath: "/env/t-1", threadKey: "env:t-1" },
              missingSender,
            );
            assert.isNull(yield* getWindowIdentity.handler(missingSender));
            assert.deepEqual(
              yield* transferPane.handler(
                {
                  transferId: "tx-1",
                  mode: "new_window",
                  routePath: "/env/t-1",
                  threadKey: "env:t-1",
                  sourceWindowId: "win-2",
                  sourcePaneIndex: 0,
                  sourceHasOtherPanes: false,
                },
                missingSender,
              ),
              { transferId: "tx-1", ok: false, reason: "aborted" },
            );
            assert.isFalse(
              yield* acknowledgePaneTransfer.handler(
                { transferId: "tx-1", ok: true },
                missingSender,
              ),
            );
            assert.deepEqual(
              yield* claimPendingPaneTransfers.handler(undefined, missingSender),
              [],
            );
            yield* reportOpenThreads.handler(["env:t-1"], missingSender);
            yield* reportSplitViewMenuState.handler(
              {
                split: true,
                canSplitRight: true,
                canSplitBelow: true,
                moveLeft: false,
                moveRight: true,
                moveUp: false,
                moveDown: false,
                isSecondaryWindow: true,
              },
              missingSender,
            );
            yield* resetWindowPosition.handler(undefined, missingSender);
          }
        }).pipe(Effect.provide(layer));

        assert.deepEqual(unexpectedCalls, []);
        assert.strictEqual(primarySetAlwaysOnTop.mock.calls.length, 0);
        assert.isTrue(primary.isAlwaysOnTop());
      }),
  );
});
