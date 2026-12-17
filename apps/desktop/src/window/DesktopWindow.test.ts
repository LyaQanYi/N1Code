import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DesktopSnapShotId } from "@n1code/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as Electron from "electron";
import { vi } from "vite-plus/test";

vi.mock("electron", async (importOriginal) => ({
  ...(await importOriginal<typeof import("electron")>()),
  session: {
    fromPartition: vi.fn(() => ({
      getUserAgent: vi.fn(() => "Mozilla/5.0 Electron/41.5.0 t3code/1.2.3"),
      setPermissionCheckHandler: vi.fn(),
      setPermissionRequestHandler: vi.fn(),
      setUserAgent: vi.fn(),
    })),
  },
  screen: {
    getAllDisplays: vi.fn(() => [
      {
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 25, width: 1920, height: 1055 },
      },
    ]),
    getCursorScreenPoint: vi.fn(() => ({ x: 500, y: 400 })),
    getDisplayNearestPoint: vi.fn(() => ({
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 25, width: 1920, height: 1055 },
    })),
    getPrimaryDisplay: vi.fn(() => ({
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 25, width: 1920, height: 1055 },
    })),
  },
}));

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopPrimaryPaste from "../app/DesktopPrimaryPaste.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { DOCK_THREAD_FROM_POPOUT_CHANNEL, SNAP_SHOT_EVENT_CHANNEL } from "../ipc/channels.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopWindow from "./DesktopWindow.ts";
import {
  PASSKEY_BRIDGE_ARGUMENT,
  PRIMARY_PASTE_DISABLED_ARGUMENT,
} from "../preview/GuestProtocol.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";

const environmentInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "1.2.3",
  appPath: "/repo",
  isPackaged: false,
  resourcesPath: "/repo/resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

function makeFakeBrowserWindow(webContentsId = 1) {
  const windowListenerSets = new Map<
    string,
    Set<{ readonly fn: (...args: readonly unknown[]) => void; readonly once: boolean }>
  >();
  const addWindowListener = (
    eventName: string,
    fn: (...args: readonly unknown[]) => void,
    once: boolean,
  ) => {
    const existing = windowListenerSets.get(eventName) ?? new Set();
    existing.add({ fn, once });
    windowListenerSets.set(eventName, existing);
  };
  const removeWindowListener = (eventName: string, fn: (...args: readonly unknown[]) => void) => {
    const existing = windowListenerSets.get(eventName);
    if (!existing) return;
    for (const entry of existing) {
      if (entry.fn === fn) existing.delete(entry);
    }
    if (existing.size === 0) windowListenerSets.delete(eventName);
  };
  const windowListeners = {
    get: (eventName: string) => {
      const existing = windowListenerSets.get(eventName);
      if (!existing || existing.size === 0) return undefined;
      return (...args: readonly unknown[]) => {
        for (const entry of Array.from(existing)) {
          if (entry.once) existing.delete(entry);
          entry.fn(...args);
        }
        if (existing.size === 0) windowListenerSets.delete(eventName);
      };
    },
  };
  const webContentsListeners = new Map<string, (...args: readonly unknown[]) => void>();
  let zoomLevel = 0;
  const webContents = {
    id: webContentsId,
    session: {
      setPermissionCheckHandler: vi.fn(),
      setPermissionRequestHandler: vi.fn(),
      availableSpellCheckerLanguages: ["en-GB", "en-US"],
      getSpellCheckerLanguages: vi.fn(() => ["en-US"]),
      setSpellCheckerLanguages: vi.fn(),
      webRequest: {
        onBeforeSendHeaders: vi.fn(),
      },
    },
    copyImageAt: vi.fn(),
    focus: vi.fn(),
    isDestroyed: vi.fn(() => false),
    getURL: vi.fn(() => "n1code-dev://app/"),
    getZoomLevel: vi.fn(() => zoomLevel),
    getZoomFactor: vi.fn(() => 1.2 ** zoomLevel),
    setZoomLevel: vi.fn((level: number) => {
      zoomLevel = level;
    }),
    isLoadingMainFrame: vi.fn(() => false),
    navigationHistory: {
      canGoBack: vi.fn(() => true),
      canGoForward: vi.fn(() => true),
      goBack: vi.fn(),
      goForward: vi.fn(),
    },
    on: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      webContentsListeners.set(eventName, listener);
    }),
    once: vi.fn<(eventName: string, listener: (...args: readonly unknown[]) => void) => void>(),
    openDevTools: vi.fn(),
    reload: vi.fn(),
    reloadIgnoringCache: vi.fn(),
    replaceMisspelling: vi.fn(),
    send: vi.fn(),
    setBackgroundThrottling: vi.fn(),
    setIgnoreMenuShortcuts: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    toggleDevTools: vi.fn(),
  };

  const window = {
    close: vi.fn(),
    destroy: vi.fn(),
    focus: vi.fn(),
    getBounds: vi.fn(() => ({ x: 0, y: 0, width: 1100, height: 780 })),
    getNormalBounds: vi.fn(() => ({ x: 0, y: 0, width: 1100, height: 780 })),
    hide: vi.fn(),
    isDestroyed: vi.fn(() => false),
    isFullScreen: vi.fn(() => false),
    isMaximized: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    loadURL: vi.fn<(url: string) => Promise<void>>(() => Promise.resolve()),
    maximize: vi.fn(),
    on: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      addWindowListener(eventName, listener, false);
    }),
    once: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      addWindowListener(eventName, listener, true);
    }),
    removeListener: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      removeWindowListener(eventName, listener);
    }),
    restore: vi.fn(),
    setBackgroundColor: vi.fn(),
    setBounds: vi.fn(),
    setAutoHideCursor: vi.fn(),
    setFullScreen: vi.fn(),
    setOpacity: vi.fn(),
    setTitle: vi.fn(),
    setTitleBarOverlay: vi.fn(),
    setWindowButtonPosition: vi.fn(),
    show: vi.fn(),
    unmaximize: vi.fn(),
    webContents,
  };

  return {
    window: window as unknown as Electron.BrowserWindow,
    close: window.close,
    getBounds: window.getBounds,
    getNormalBounds: window.getNormalBounds,
    isDestroyed: window.isDestroyed,
    isFullScreen: window.isFullScreen,
    isMaximized: window.isMaximized,
    isMinimized: window.isMinimized,
    loadURL: window.loadURL,
    maximize: window.maximize,
    unmaximize: window.unmaximize,
    setBounds: window.setBounds,
    openDevTools: webContents.openDevTools,
    reload: webContents.reload,
    reloadIgnoringCache: webContents.reloadIgnoringCache,
    toggleDevTools: webContents.toggleDevTools,
    navigationHistory: webContents.navigationHistory,
    setIgnoreMenuShortcuts: webContents.setIgnoreMenuShortcuts,
    send: webContents.send,
    setZoomLevel: webContents.setZoomLevel,
    setWindowButtonPosition: window.setWindowButtonPosition,
    setBackgroundThrottling: webContents.setBackgroundThrottling,
    setAutoHideCursor: window.setAutoHideCursor,
    setFullScreen: window.setFullScreen,
    setOpacity: window.setOpacity,
    webContentsListeners,
    webContentsOnce: webContents.once,
    windowListeners,
  };
}

const layerDesktopClientSettings = Layer.mock(DesktopClientSettings.DesktopClientSettings)({
  get: Effect.succeedNone,
});

const layerElectronApp = Layer.mock(ElectronApp.ElectronApp)({
  quit: Effect.void,
});

const layerDesktopAssets = Layer.succeed(DesktopAssets.DesktopAssets, {
  iconPaths: Effect.succeed({
    ico: Option.none<string>(),
    icns: Option.none<string>(),
    png: Option.none<string>(),
  }),
  resolveResourcePath: () => Effect.succeed(Option.none<string>()),
} satisfies DesktopAssets.DesktopAssets["Service"]);

const layerDesktopServerExposure = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
  getState: Effect.die("unexpected getState"),
  backendConfig: Effect.succeed({
    port: 3773,
    bindHost: "127.0.0.1",
    httpBaseUrl: new URL("http://127.0.0.1:3773"),
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  }),
  configureFromSettings: () => Effect.die("unexpected configureFromSettings"),
  setMode: () => Effect.die("unexpected setMode"),
  setTailscaleServeEnabled: () => Effect.die("unexpected setTailscaleServeEnabled"),
  getAdvertisedEndpoints: Effect.die("unexpected getAdvertisedEndpoints"),
} satisfies DesktopServerExposure.DesktopServerExposure["Service"]);

const layerElectronTheme = Layer.succeed(ElectronTheme.ElectronTheme, {
  shouldUseDarkColors: Effect.succeed(false),
  setSource: () => Effect.void,
  onUpdated: () => Effect.void,
} satisfies ElectronTheme.ElectronTheme["Service"]);

const layerDesktopEnvironmentFor = (platform: NodeJS.Platform) =>
  DesktopEnvironment.layer({ ...environmentInput, platform }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          T3CODE_PORT: "3773",
          VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
        }),
      ),
    ),
  );

const layerDesktopEnvironment = layerDesktopEnvironmentFor(environmentInput.platform);

const desktopWindowBoundsEquivalence = Schema.toEquivalence(
  DesktopAppSettings.DesktopWindowBoundsSchema,
);

function layerTest(input: {
  readonly window: Electron.BrowserWindow;
  readonly createCount: Ref.Ref<number>;
  readonly mainWindow: Ref.Ref<Option.Option<Electron.BrowserWindow>>;
  readonly createdWindowOptions?: Electron.BrowserWindowConstructorOptions[];
  readonly desktopSettings?: DesktopAppSettings.DesktopSettings;
  readonly mainWindowBoundsUpdates?: DesktopAppSettings.DesktopWindowBounds[];
  readonly mainWindowMaximizedUpdates?: boolean[];
  readonly beforeMainWindowBoundsUpdate?: (
    bounds: DesktopAppSettings.DesktopWindowBounds,
  ) => Effect.Effect<void>;
  readonly setPreviewMainWindow?: (window: Electron.BrowserWindow) => Effect.Effect<void>;
  readonly destroyAll?: Effect.Effect<void>;
  readonly onWindowCreate?: Effect.Effect<void>;
  readonly openedExternalUrls?: unknown[];
  readonly onCopyText?: (text: string) => Effect.Effect<void>;
  readonly onPopupTemplate?: (input: ElectronMenu.ElectronMenuTemplateInput) => Effect.Effect<void>;
  readonly previewZoomReapplies?: number[];
  readonly onReveal?: (window: Electron.BrowserWindow) => void;
  readonly focusedWindow?: Electron.BrowserWindow;
  readonly fallbackWindow?: Electron.BrowserWindow;
  readonly platform?: NodeJS.Platform;
  readonly appearanceWindows?: ReadonlyArray<{
    readonly window: Electron.BrowserWindow;
    readonly titleBarOverlay: boolean;
  }>;
  readonly primaryPasteEnabled?: boolean;
  readonly previewPasskeyBridgeEnabled?: boolean;
}) {
  let desktopSettings = input.desktopSettings ?? DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS;
  const layerDesktopAppSettings = Layer.succeed(DesktopAppSettings.DesktopAppSettings, {
    get: Effect.sync(() => desktopSettings),
    load: Effect.sync(() => desktopSettings),
    setMainWindowBounds: (bounds, isMaximized) =>
      Effect.gen(function* () {
        if (input.beforeMainWindowBoundsUpdate) {
          yield* input.beforeMainWindowBoundsUpdate(bounds);
        }
        const changed =
          desktopSettings.mainWindowBounds === null ||
          !desktopWindowBoundsEquivalence(desktopSettings.mainWindowBounds, bounds) ||
          desktopSettings.mainWindowMaximized !== isMaximized;
        if (changed) {
          desktopSettings = {
            ...desktopSettings,
            mainWindowBounds: bounds,
            mainWindowMaximized: isMaximized,
          };
          input.mainWindowBoundsUpdates?.push(bounds);
          input.mainWindowMaximizedUpdates?.push(isMaximized);
        }
        return { settings: desktopSettings, changed };
      }),
    setServerExposureMode: () => Effect.die("unexpected server exposure update"),
    setTailscaleServe: () => Effect.die("unexpected Tailscale Serve update"),
    setUpdateChannel: () => Effect.die("unexpected update channel change"),
    setWslBackendEnabled: () => Effect.die("unexpected WSL backend toggle"),
    setWslDistro: () => Effect.die("unexpected WSL distro change"),
    setWslOnly: () => Effect.die("unexpected WSL-only toggle"),
    setLocalEnvironmentEnabled: () => Effect.die("unexpected local environment toggle"),
    applyWslWindowsFallback: Effect.die("unexpected WSL Windows fallback"),
    applyWslWindowsFallbackInMemory: Effect.die("unexpected WSL Windows fallback"),
  } satisfies DesktopAppSettings.DesktopAppSettings["Service"]);

  const layerElectronWindow = Layer.succeed(ElectronWindow.ElectronWindow, {
    create: (options) =>
      Effect.sync(() => {
        input.createdWindowOptions?.push(options);
      }).pipe(
        Effect.andThen(Ref.update(input.createCount, (count) => count + 1)),
        Effect.andThen(input.onWindowCreate ?? Effect.void),
        Effect.as(input.window),
      ),
    main: Ref.get(input.mainWindow),
    currentMainOrFirst: Ref.get(input.mainWindow).pipe(
      Effect.map(Option.orElse(() => Option.fromNullishOr(input.fallbackWindow ?? null))),
    ),
    focusedMainOrFirst:
      input.focusedWindow === undefined
        ? Ref.get(input.mainWindow)
        : Effect.succeedSome(input.focusedWindow),
    setMain: (window) => Ref.set(input.mainWindow, Option.some(window)),
    clearMain: () => Ref.set(input.mainWindow, Option.none()),
    prepareReveal: () => Effect.succeed(false),
    reveal: (window) => Effect.sync(() => input.onReveal?.(window)),
    sendAll: () => Effect.void,
    destroyAll: input.destroyAll ?? Effect.void,
    syncAllAppearance: (sync) =>
      input.appearanceWindows === undefined
        ? sync(input.window, { titleBarOverlay: true })
        : Effect.forEach(
            input.appearanceWindows,
            ({ window, titleBarOverlay }) => sync(window, { titleBarOverlay }),
            { discard: true },
          ),
  } satisfies ElectronWindow.ElectronWindow["Service"]);

  return DesktopWindow.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDesktopAssets,
        Layer.succeed(DesktopRendererHistory.DesktopRendererHistory, {
          register: () => Effect.void,
          recordMetrics: () => Effect.void,
          shutdown: Effect.void,
        }),
        input.platform === undefined
          ? layerDesktopEnvironment
          : layerDesktopEnvironmentFor(input.platform),
        layerDesktopAppSettings,
        layerDesktopClientSettings,
        layerDesktopServerExposure,
        DesktopState.layer,
        layerElectronApp,
        Layer.succeed(ElectronMenu.ElectronMenu, {
          pasteAndMatchStyle: Effect.void,
          setApplicationMenu: () => Effect.void,
          showContextMenu: () => Effect.succeedNone,
          popupTemplate: input.onPopupTemplate ?? (() => Effect.void),
        }),
        Layer.succeed(ElectronShell.ElectronShell, {
          openExternal: (url) =>
            Effect.sync(() => {
              input.openedExternalUrls?.push(url);
              return true;
            }),
          openSystemSettings: () => Effect.succeed(true),
          copyText: input.onCopyText ?? (() => Effect.void),
        } satisfies ElectronShell.ElectronShell["Service"]),
        layerElectronTheme,
        layerElectronWindow,
        Layer.succeed(DesktopPrimaryPaste.DesktopPrimaryPaste, {
          enabled: input.primaryPasteEnabled ?? true,
        }),
        Layer.mock(PreviewPasskeys.PreviewPasskeys)({
          bridgeEnabled: input.previewPasskeyBridgeEnabled ?? false,
          installSessionHandlers: () => {},
          attachGuest: () => () => {},
        }),
        Layer.mock(PreviewManager.PreviewManager)({
          getBrowserSession: () => Effect.succeed({} as Electron.Session),
          setMainWindow: input.setPreviewMainWindow ?? (() => Effect.void),
          prepareWebview: () => Effect.void,
          isBrowserPartition: (partition) => partition.startsWith("persist:t3code-preview-"),
          isDisplayCaptureArmedForFrame: () => false,
          getBrowserPartition: () => Effect.succeed("persist:t3code-preview-test"),
          reapplyZoom: () =>
            Effect.sync(() => {
              input.previewZoomReapplies?.push(input.window.webContents.getZoomLevel());
            }),
        }),
      ),
    ),
    Layer.merge(DesktopState.layer),
  );
}

const captureOne = DesktopSnapShotId.make("11111111-1111-4111-8111-111111111111");
const captureTwo = DesktopSnapShotId.make("22222222-2222-4222-8222-222222222222");

describe("DesktopWindow", () => {
  it("restores bounds only when the window fits within a connected display", () => {
    const persistedBounds = { x: 2040, y: 80, width: 1320, height: 880 };
    const displays = [
      { x: 0, y: 0, width: 1920, height: 1080 },
      { x: 1920, y: 0, width: 2560, height: 1440 },
    ];

    assert.deepEqual(
      DesktopWindow.resolveInitialMainWindowBounds(persistedBounds, displays),
      persistedBounds,
    );
    assert.deepEqual(
      DesktopWindow.resolveInitialMainWindowBounds(persistedBounds, [displays[0]!]),
      DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE,
    );
  });

  it("rejects renderer navigations whose origin only serializes as null", () => {
    for (const applicationUrl of ["n1code://app/", "n1code-dev://app/"]) {
      assert.isTrue(
        DesktopWindow.isSameOriginRendererNavigation({
          applicationUrl,
          navigationUrl: `${applicationUrl}threads?id=1#latest`,
        }),
        applicationUrl,
      );
    }
    for (const navigationUrl of [
      "t3code://other/",
      "t3code://app.example/",
      "t3code://app:8080/",
      "t3code://user@other/",
      "t3code:app",
      "n1code-dev://app/",
      "file:///etc/passwd",
      "data:text/html,<p>hi</p>",
      "javascript:alert(1)",
      "about:blank",
      "blob:t3code://app/0b5e2c4a",
    ]) {
      assert.isFalse(
        DesktopWindow.isSameOriginRendererNavigation({
          applicationUrl: "t3code://app/",
          navigationUrl,
        }),
        navigationUrl,
      );
    }
    assert.isFalse(
      DesktopWindow.isSameOriginRendererNavigation({
        applicationUrl: "data:text/html,app",
        navigationUrl: "data:text/html,other",
      }),
    );
  });

  it.effect(
    "opens and reopens the window without backend readiness when local execution is disabled",
    () =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const layer = layerTest({
          window: fakeWindow.window,
          createCount,
          mainWindow,
          createdWindowOptions: [],
          desktopSettings: {
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            localEnvironmentEnabled: false,
          },
        });
        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.createMainIfBackendReady;
          assert.equal(yield* Ref.get(createCount), 1);
          yield* Ref.set(mainWindow, Option.none());
          yield* desktopWindow.activate;
          assert.equal(yield* Ref.get(createCount), 2);
          yield* Ref.set(mainWindow, Option.none());
          yield* desktopWindow.dispatchMenuAction("new-thread");
          assert.equal(yield* Ref.get(createCount), 3);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each(["renderer", "backend"] as const)(
    "reveals the painted boot shell when %s becomes ready first",
    (first) =>
      Effect.gen(function* () {
        const fake = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const reveal = vi.fn();
        const painted = Promise.withResolvers<void>();
        yield* Effect.gen(function* () {
          const windows = yield* DesktopWindow.DesktopWindow;
          yield* windows.ensureMain;
          assert.equal(fake.loadURL.mock.calls.length, 1);
          yield* windows.activate;
          yield* windows.revealOrCreateMain;
          yield* windows.dispatchMenuAction("open-settings");
          assert.equal(reveal.mock.calls.length, 0);
          if (first === "backend") {
            yield* windows.handleBackendReady(new URL("http://127.0.0.1:3773"));
            assert.equal(reveal.mock.calls.length, 0);
          }
          fake.windowListeners.get("ready-to-show")?.();
          yield* Effect.promise(() => painted.promise);
          assert.equal(reveal.mock.calls.length, 1);
          yield* windows.handleBackendReady(new URL("http://127.0.0.1:3773"));
          assert.equal(yield* Ref.get(createCount), 1);
          assert.equal(reveal.mock.calls.length, 1);
          yield* windows.handleBackendNotReady;
          yield* windows.activate;
          assert.equal(reveal.mock.calls.length, 2);
        }).pipe(
          Effect.provide(
            layerTest({
              window: fake.window,
              createCount,
              mainWindow,
              onReveal: () => {
                reveal();
                painted.resolve();
              },
            }),
          ),
        );
      }),
  );

  it.effect("leaves Cmd+W to the renderer and blocks repeated presses", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const beforeInput = fakeWindow.webContentsListeners.get("before-input-event");
        if (!beforeInput) {
          return yield* Effect.die("before-input-event listener was not registered");
        }

        let prevented = false;
        const event = { preventDefault: () => (prevented = true) };
        const input = {
          type: "keyDown",
          isAutoRepeat: true,
          key: "W",
          meta: true,
          control: false,
          alt: false,
          shift: false,
        };
        beforeInput(event, input);
        assert.isTrue(prevented);

        prevented = false;
        beforeInput(event, { ...input, isAutoRepeat: false });
        assert.isFalse(prevented);

        prevented = false;
        beforeInput(event, { ...input, meta: false });
        assert.isFalse(prevented);

        assert.deepEqual(
          fakeWindow.setIgnoreMenuShortcuts.mock.calls.map(([ignore]) => ignore),
          [true, true, false],
        );
        beforeInput(event, { ...input, key: "r", isAutoRepeat: false });
        assert.isFalse(fakeWindow.setIgnoreMenuShortcuts.mock.lastCall?.[0]);
      }).pipe(Effect.provide(layer));
    }),
  );

  // Chromium hands the main window's zoom level down to embedded preview
  // guests, so every app zoom has to put the preview browser back at its own
  // zoom or zooming the UI drags the previewed page with it.
  it.effect("zooms main with a focused popup and reapplies preview zoom", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const popup = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const previewZoomReapplies: number[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        previewZoomReapplies,
        focusedWindow: popup.window,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        yield* desktopWindow.zoomMain("out");
        yield* desktopWindow.zoomMain("out");
        yield* desktopWindow.zoomMain("in");
        yield* desktopWindow.zoomMain("reset");

        assert.deepEqual(
          fakeWindow.setZoomLevel.mock.calls.map(([level]) => level),
          [-0.5, -1, -0.5, 0],
        );
        assert.deepEqual(previewZoomReapplies, [-0.5, -1, -0.5, 0]);
        assert.equal(popup.setZoomLevel.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("routes menu commands to the main window even when a popup has focus", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const popup = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        focusedWindow: popup.window,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        yield* desktopWindow.runMainContentsCommand("reload");
        yield* desktopWindow.runMainContentsCommand("forceReload");
        yield* desktopWindow.runMainContentsCommand("toggleDevTools");
        yield* desktopWindow.dispatchMenuAction("open-settings");

        assert.deepEqual(fakeWindow.send.mock.calls, [["desktop:menu-action", "open-settings"]]);
        assert.equal(popup.send.mock.calls.length, 0);
        assert.equal(fakeWindow.reload.mock.calls.length, 1);
        assert.equal(fakeWindow.reloadIgnoringCache.mock.calls.length, 1);
        assert.equal(fakeWindow.toggleDevTools.mock.calls.length, 1);
        assert.equal(popup.reload.mock.calls.length, 0);
        assert.equal(popup.reloadIgnoringCache.mock.calls.length, 0);
        assert.equal(popup.toggleDevTools.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("does not open main or splash windows once quitting has started", () =>
    Effect.gen(function* () {
      const fake = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      yield* Effect.gen(function* () {
        const windows = yield* DesktopWindow.DesktopWindow;
        const state = yield* DesktopState.DesktopState;
        yield* Ref.set(state.quitting, true);

        yield* windows.showConnectingSplash;
        yield* windows.handleBackendReady(new URL("http://127.0.0.1:3773"));
        yield* windows.activate;
        yield* windows.dispatchMenuAction("open-settings");
        for (const creation of [
          windows.createMain,
          windows.ensureMain,
          windows.revealOrCreateMain,
        ]) {
          assert.isTrue(Exit.isFailure(yield* Effect.exit(creation)));
        }

        assert.equal(yield* Ref.get(createCount), 0);
        assert.isTrue(Option.isNone(yield* Ref.get(mainWindow)));
        assert.equal(fake.send.mock.calls.length, 0);
      }).pipe(Effect.provide(layerTest({ window: fake.window, createCount, mainWindow })));
    }),
  );

  it.effect("persists normal bounds and state for a maximized window", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.isMaximized.mockReturnValue(true);
      fakeWindow.getBounds.mockReturnValue({ x: 0, y: 0, width: 1920, height: 1080 });
      fakeWindow.getNormalBounds.mockReturnValue({ x: 220, y: 140, width: 1380, height: 920 });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const mainWindowMaximizedUpdates: boolean[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
        mainWindowMaximizedUpdates,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const close = fakeWindow.windowListeners.get("close");
        if (!close) {
          return yield* Effect.die("window close listener was not registered");
        }
        close();
        yield* Effect.promise(() => Promise.resolve());

        assert.deepEqual(mainWindowBoundsUpdates, [{ x: 220, y: 140, width: 1380, height: 920 }]);
        assert.deepEqual(mainWindowMaximizedUpdates, [true]);
        assert.equal(fakeWindow.getNormalBounds.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each([{ normal: "on display 1", width: 1920, height: 1080, x: 220 }])(
    "persists bounds on the display a maximized window was moved to ($width x $height, normal $normal)",
    ({ width, height, x }) =>
      Effect.gen(function* () {
        const displayOne = { x: 0, y: 0, width: 1920, height: 1080 };
        const displayTwo = { x: 1920, y: 0, width, height };
        const getAllDisplays = vi.mocked(Electron.screen.getAllDisplays);
        getAllDisplays.mockReturnValue([
          { bounds: displayOne, workArea: displayOne },
          { bounds: displayTwo, workArea: displayTwo },
        ] as unknown as Electron.Display[]);
        const fakeWindow = makeFakeBrowserWindow();
        fakeWindow.isMaximized.mockReturnValue(true);
        fakeWindow.getBounds.mockReturnValue(displayTwo);
        fakeWindow.getNormalBounds.mockReturnValue({ x, y: 140, width: 1380, height: 920 });
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
        const mainWindowMaximizedUpdates: boolean[] = [];
        const layer = layerTest({
          window: fakeWindow.window,
          createCount,
          mainWindow,
          mainWindowBoundsUpdates,
          mainWindowMaximizedUpdates,
        });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

          const move = fakeWindow.windowListeners.get("move");
          if (!move) {
            return yield* Effect.die("window move listener was not registered");
          }
          move();
          yield* TestClock.adjust(500);
          yield* Effect.promise(() => Promise.resolve());

          const persisted = mainWindowBoundsUpdates.at(-1);
          assert.isDefined(persisted, "maximized window bounds were not persisted");
          const persistedDisplay = [displayOne, displayTwo].findIndex(
            (display) =>
              persisted.x >= display.x &&
              persisted.y >= display.y &&
              persisted.x + persisted.width <= display.x + display.width &&
              persisted.y + persisted.height <= display.y + display.height,
          );
          assert.equal(
            persistedDisplay,
            1,
            `window maximized on display 2 persisted bounds ${JSON.stringify(persisted)}, which restore on display ${persistedDisplay + 1}`,
          );
          assert.deepEqual(mainWindowMaximizedUpdates, [true]);
        }).pipe(
          Effect.provide(layer),
          Effect.ensuring(Effect.sync(() => getAllDisplays.mockReset())),
        );
      }),
  );

  it.effect(
    "brings the window back after the renderer dies more often than the reload budget",
    () =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const layer = layerTest({ window: fakeWindow.window, createCount, mainWindow });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

          const renderProcessGone = fakeWindow.webContentsListeners.get("render-process-gone");
          if (!renderProcessGone) {
            return yield* Effect.die("render-process-gone listener was not registered");
          }
          for (let crash = 1; crash <= 4; crash++) {
            const loadsBefore = fakeWindow.loadURL.mock.calls.length;
            renderProcessGone({}, { reason: "oom", exitCode: -536870904 });
            yield* TestClock.adjust(crash < 4 ? 1_000 : 60_000);
            yield* Effect.promise(() => Promise.resolve());
            assert.isAbove(
              fakeWindow.loadURL.mock.calls.length,
              loadsBefore,
              `window shows nothing after renderer crash ${crash}`,
            );
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each([
    {
      primaryPasteEnabled: false,
      expected: [PASSKEY_BRIDGE_ARGUMENT, PRIMARY_PASTE_DISABLED_ARGUMENT],
    },
  ])(
    "isolates preview guests and passes them the primary-paste setting (enabled: $primaryPasteEnabled)",
    ({ primaryPasteEnabled, expected }) =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const layer = layerTest({
          window: fakeWindow.window,
          createCount: yield* Ref.make(0),
          mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
          primaryPasteEnabled,
          previewPasskeyBridgeEnabled: true,
        });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

          const willAttachWebview = fakeWindow.webContentsListeners.get("will-attach-webview");
          if (!willAttachWebview) {
            return yield* Effect.die("will-attach-webview listener was not registered");
          }
          const webPreferences: Electron.WebPreferences = { preload: "/repo/elsewhere/other.cjs" };
          willAttachWebview({ preventDefault: () => {} }, webPreferences, {
            partition: "persist:t3code-preview-test",
          });

          assert.deepEqual(webPreferences.additionalArguments, expected);
          assert.isTrue(webPreferences.contextIsolation);
          assert.equal(webPreferences.zoomMode, "isolated");
          assert.equal(
            webPreferences.preload,
            "/repo/apps/desktop/dist-electron/preview-pick-preload.cjs",
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("opens safe off-origin renderer navigations in the system browser", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const openedExternalUrls: unknown[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        openedExternalUrls,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const willNavigate = fakeWindow.webContentsListeners.get("will-navigate");
        if (!willNavigate) {
          return yield* Effect.die("will-navigate listener was not registered");
        }
        for (const [url, expectedPrevented] of [
          ["n1code-dev://app/threads?id=1#latest", false],
          ["n1code-dev://other/", true],
          ["n1code://app/", true],
        ] as const) {
          const preventDefault = vi.fn();
          willNavigate({ preventDefault }, url);
          assert.equal(preventDefault.mock.calls.length, expectedPrevented ? 1 : 0, url);
        }
        assert.deepEqual(openedExternalUrls, []);

        let prevented = false;
        willNavigate(
          {
            preventDefault: () => {
              prevented = true;
            },
          },
          "https://accounts.microsoft.com/oauth",
        );
        yield* Effect.promise(() => Promise.resolve());

        assert.isTrue(prevented);
        assert.deepEqual(openedExternalUrls, ["https://accounts.microsoft.com/oauth"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("opens only web links from popups and declines external-protocol navigations", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const openedExternalUrls: unknown[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount: yield* Ref.make(0),
        mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
        openedExternalUrls,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const openHandler = vi.mocked(fakeWindow.window.webContents.setWindowOpenHandler).mock
          .lastCall?.[0];
        if (!openHandler) {
          return yield* Effect.die("window open handler was not registered");
        }
        for (const url of [
          "vscode://file/home/user/project/readme.md",
          "vscode://vscode-remote/ssh-remote+remote.example/home/user/project",
          "zed://ssh/remote.example/home/user/project",
          "jetbrains://gateway/ssh/environment?h=remote.example",
          "grokbot://app/v1/prompt?text=hi",
          "https://example.com/docs",
        ]) {
          assert.deepEqual(
            openHandler({ url } as Electron.HandlerDetails),
            { action: "deny" },
            url,
          );
        }
        yield* Effect.promise(() => Promise.resolve());

        assert.deepEqual(openedExternalUrls, ["https://example.com/docs"]);

        const checkPermission = vi.mocked(
          fakeWindow.window.webContents.session.setPermissionCheckHandler,
        ).mock.lastCall?.[0];
        if (!checkPermission) {
          return yield* Effect.die("permission check handler was not registered");
        }
        const answerPermission = vi.mocked(
          fakeWindow.window.webContents.session.setPermissionRequestHandler,
        ).mock.lastCall?.[0];
        if (!answerPermission) {
          return yield* Effect.die("permission request handler was not registered");
        }

        const requestFrom = (
          permission: Parameters<typeof answerPermission>[1],
          details: Parameters<typeof answerPermission>[3],
        ) => {
          const callback = vi.fn();
          answerPermission(fakeWindow.window.webContents, permission, callback, details);
          return callback.mock.lastCall?.[0];
        };

        for (const permission of [
          "openExternal",
          "media",
          "clipboard-sanitized-write",
          "notifications",
        ] as const) {
          assert.isFalse(
            requestFrom(permission, {
              isMainFrame: false,
              requestingUrl: "http://127.0.0.1:3773/api/assets/token/page.html",
              ...(permission === "media"
                ? {
                    mediaTypes: ["audio"],
                    securityOrigin: "http://127.0.0.1:3773",
                  }
                : {}),
            }),
            `request handler must deny non-appOrigin subframe ${permission}`,
          );
          assert.isFalse(
            checkPermission(fakeWindow.window.webContents, permission, "http://127.0.0.1:3773", {
              isMainFrame: false,
              requestingUrl: "http://127.0.0.1:3773/api/assets/token/page.html",
              ...(permission === "media" ? { mediaType: "audio" } : {}),
            }),
            `check handler must deny non-appOrigin subframe ${permission}`,
          );
        }

        assert.isTrue(
          requestFrom("clipboard-sanitized-write", {
            isMainFrame: true,
            requestingUrl: "n1code-dev://app/threads/1",
          }),
        );
        assert.isTrue(
          checkPermission(
            fakeWindow.window.webContents,
            "clipboard-sanitized-write",
            "n1code-dev://app",
            { isMainFrame: true, requestingUrl: "n1code-dev://app/threads/1" },
          ),
        );
        assert.isTrue(
          requestFrom("notifications", {
            isMainFrame: true,
            requestingUrl: "n1code-dev://app/threads/1",
          }),
        );
        assert.isTrue(
          checkPermission(fakeWindow.window.webContents, "notifications", "n1code-dev://app", {
            isMainFrame: true,
            requestingUrl: "n1code-dev://app/threads/1",
          }),
        );
        assert.isTrue(
          requestFrom("media", {
            isMainFrame: true,
            requestingUrl: "n1code-dev://app/threads/1",
            securityOrigin: "n1code-dev://app/",
            mediaTypes: ["audio"],
          }),
        );
        assert.isTrue(
          checkPermission(fakeWindow.window.webContents, "media", "n1code-dev://app", {
            isMainFrame: true,
            requestingUrl: "n1code-dev://app/threads/1",
            securityOrigin: "n1code-dev://app/",
            mediaType: "audio",
          }),
        );
        assert.isFalse(
          requestFrom("media", {
            isMainFrame: true,
            requestingUrl: "n1code-dev://app/threads/1",
            securityOrigin: "n1code-dev://app/",
            mediaTypes: ["video"],
          }),
        );
        assert.isFalse(
          checkPermission(fakeWindow.window.webContents, "media", "n1code-dev://app", {
            isMainFrame: true,
            requestingUrl: "n1code-dev://app/threads/1",
            securityOrigin: "n1code-dev://app/",
            mediaType: "video",
          }),
        );
      }).pipe(Effect.provide(layer));
    }),
  );

  it.each([
    { appOrigin: "n1code://app", otherModeOrigin: "n1code-dev://app" },
    { appOrigin: "n1code-dev://app", otherModeOrigin: "n1code://app" },
  ])(
    "enforces strict origin and minimal allowlist in main-window permission handlers ($appOrigin)",
    ({ appOrigin, otherModeOrigin }) => {
      type CheckHandler = NonNullable<Parameters<Electron.Session["setPermissionCheckHandler"]>[0]>;
      type RequestHandler = NonNullable<
        Parameters<Electron.Session["setPermissionRequestHandler"]>[0]
      >;
      type PermissionName = Parameters<CheckHandler>[1];

      let armedFrameTreeNodeId: number | null = null;
      let checkHandler: CheckHandler | undefined;
      let requestHandler: RequestHandler | undefined;
      DesktopWindow.configureMainWindowSessionPermissions(
        {
          setPermissionCheckHandler: (handler) => {
            checkHandler = handler ?? undefined;
          },
          setPermissionRequestHandler: (handler) => {
            requestHandler = handler ?? undefined;
          },
        },
        appOrigin,
        {
          isDisplayCaptureArmedForFrame: (frameTreeNodeId) =>
            frameTreeNodeId !== undefined && armedFrameTreeNodeId === frameTreeNodeId,
        },
      );
      if (!checkHandler || !requestHandler) {
        throw new Error("expected both permission handlers to be registered");
      }

      const appUrl = `${appOrigin}/threads/1?sidebar=collapsed#latest`;
      const check = (
        permission: PermissionName,
        origin: string,
        details: Parameters<CheckHandler>[3],
      ) => checkHandler!(null, permission, origin, details);
      const request = (
        permission: PermissionName,
        details: Parameters<RequestHandler>[3],
        frameTreeNodeId = 1,
      ): boolean => {
        let granted: boolean | undefined;
        requestHandler!(
          { mainFrame: { frameTreeNodeId } } as unknown as Electron.WebContents,
          permission,
          (value) => {
            granted = value;
          },
          details,
        );
        assert.isDefined(granted);
        return granted;
      };

      for (const permission of [
        "clipboard-sanitized-write",
        "clipboard-read",
        "fullscreen",
        "notifications",
      ] as const) {
        assert.isTrue(
          check(permission, appOrigin, { isMainFrame: true, requestingUrl: appUrl }),
          `check should allow ${permission} for ${appOrigin}`,
        );
        assert.isTrue(
          request(permission, { isMainFrame: true, requestingUrl: appUrl }),
          `request should allow ${permission} for ${appOrigin}`,
        );
      }

      // Electron 44.10.1 getDisplayMedia requests `media` with empty mediaTypes on the requesting main frame.
      assert.isFalse(
        request(
          "media",
          {
            isMainFrame: true,
            requestingUrl: appUrl,
            securityOrigin: `${appOrigin}/`,
            mediaTypes: [],
          },
          1,
        ),
        "unarmed display capture must be denied",
      );
      armedFrameTreeNodeId = 1;
      assert.isTrue(
        request(
          "media",
          {
            isMainFrame: true,
            requestingUrl: appUrl,
            securityOrigin: `${appOrigin}/`,
            mediaTypes: [],
          },
          1,
        ),
        "armed display capture on the matching main frame should be allowed",
      );
      assert.isFalse(
        request(
          "media",
          {
            isMainFrame: true,
            requestingUrl: appUrl,
            securityOrigin: `${appOrigin}/`,
            mediaTypes: [],
          },
          2,
        ),
        "armed display capture on a different frame must be denied",
      );
      assert.isFalse(
        request(
          "media",
          {
            isMainFrame: false,
            requestingUrl: appUrl,
            securityOrigin: `${appOrigin}/`,
            mediaTypes: [],
          },
          1,
        ),
        "armed display capture from a subframe must be denied",
      );
      assert.isFalse(
        request(
          "media",
          {
            isMainFrame: true,
            requestingUrl: appUrl,
            securityOrigin: `${appOrigin}/`,
            mediaTypes: ["video"],
          },
          1,
        ),
        "camera capture must stay denied even while display capture is armed",
      );
      armedFrameTreeNodeId = null;

      assert.isTrue(
        check("media", `${appOrigin}/`, {
          isMainFrame: true,
          requestingUrl: appUrl,
          securityOrigin: appOrigin,
          mediaType: "audio",
        }),
      );
      assert.isTrue(
        request("media", {
          isMainFrame: true,
          requestingUrl: appUrl,
          securityOrigin: `${appOrigin}/`,
          mediaTypes: ["audio"],
        }),
      );

      for (const deniedMediaType of ["video", "unknown", undefined] as const) {
        assert.isFalse(
          check("media", appOrigin, {
            isMainFrame: true,
            requestingUrl: appUrl,
            securityOrigin: appOrigin,
            ...(deniedMediaType === undefined ? {} : { mediaType: deniedMediaType }),
          }),
          `check must deny mediaType=${String(deniedMediaType)}`,
        );
      }
      for (const deniedMediaTypes of [["video"], ["audio", "video"], [], undefined] as const) {
        assert.isFalse(
          request("media", {
            isMainFrame: true,
            requestingUrl: appUrl,
            securityOrigin: appOrigin,
            ...(deniedMediaTypes === undefined ? {} : { mediaTypes: [...deniedMediaTypes] }),
          }),
          `request must deny mediaTypes=${JSON.stringify(deniedMediaTypes)}`,
        );
      }

      const highRiskPermissions: ReadonlyArray<PermissionName> = [
        "usb",
        "hid",
        "serial",
        "geolocation",
        "display-capture",
        "openExternal",
        "local-fonts",
        "pointerLock",
        "midi",
        "midiSysex",
        "unknown",
      ];
      for (const permission of highRiskPermissions) {
        assert.isFalse(
          check(permission, appOrigin, { isMainFrame: true, requestingUrl: appUrl }),
          `check must deny high-risk permission ${permission}`,
        );
        assert.isFalse(
          request(permission, { isMainFrame: true, requestingUrl: appUrl }),
          `request must deny high-risk permission ${permission}`,
        );
      }

      const rejectedOrigins = [
        otherModeOrigin,
        "http://127.0.0.1:3773",
        "https://evil.example",
        "n1code://other",
        "n1code://app.evil.example",
        `${appOrigin}:80`,
        "n1code://user@app",
        "file:///etc/passwd",
        "file://app/index.html",
        "about:blank",
        "about:srcdoc",
        "data:text/html,hi",
        `blob:${appOrigin}/1234`,
        "null",
        "",
      ];
      for (const badOrigin of rejectedOrigins) {
        assert.isFalse(
          check("clipboard-sanitized-write", badOrigin, { isMainFrame: true }),
          `check must reject origin ${JSON.stringify(badOrigin)}`,
        );
        assert.isFalse(
          request("clipboard-sanitized-write", { isMainFrame: true, requestingUrl: badOrigin }),
          `request must reject origin ${JSON.stringify(badOrigin)}`,
        );
        assert.isFalse(
          check("media", badOrigin, { isMainFrame: true, mediaType: "audio" }),
          `check must reject audio media for origin ${JSON.stringify(badOrigin)}`,
        );
        assert.isFalse(
          request("media", {
            isMainFrame: true,
            requestingUrl: badOrigin,
            securityOrigin: badOrigin,
            mediaTypes: ["audio"],
          }),
          `request must reject audio media for origin ${JSON.stringify(badOrigin)}`,
        );
      }

      assert.isFalse(
        check("clipboard-sanitized-write", appOrigin, {
          isMainFrame: false,
          requestingUrl: appUrl,
        }),
        "check must reject same-origin subframe",
      );
      assert.isFalse(
        request("clipboard-sanitized-write", { isMainFrame: false, requestingUrl: appUrl }),
        "request must reject same-origin subframe",
      );
      assert.isFalse(
        request("media", {
          isMainFrame: true,
          requestingUrl: appUrl,
          securityOrigin: "null",
          mediaTypes: ["audio"],
        }),
        "request must reject opaque securityOrigin even when requestingUrl matches",
      );
      assert.isFalse(
        DesktopWindow.isAllowedMainWindowPermission({
          appOrigin,
          permission: "clipboard-sanitized-write",
        }),
        "must reject when no requesting origin or URL is provided",
      );
      assert.isFalse(
        DesktopWindow.isAllowedMainWindowPermission({
          appOrigin: "null",
          permission: "clipboard-sanitized-write",
          requestingOrigin: "null",
        }),
        "must reject opaque appOrigin",
      );
    },
  );

  it.effect("delivers capture completion and late errors without taking focus back", () =>
    Effect.gen(function* () {
      const operations: Array<string> = [];
      let foreground = "Discord";
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.send.mockImplementation(() => {
        operations.push("send");
      });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        onReveal: () => {
          foreground = "N1 Code";
          operations.push("reveal");
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        fakeWindow.windowListeners.get("ready-to-show")?.();
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        operations.length = 0;
        foreground = "Discord";
        yield* desktopWindow.dispatchSnapShotEvent({ type: "started", id: captureOne });
        assert.equal(foreground, "N1 Code");
        foreground = "Explorer";
        yield* desktopWindow.dispatchSnapShotEvent({ type: "ready", id: captureOne });
        yield* desktopWindow.dispatchSnapShotEvent({ type: "failed", id: captureTwo });

        assert.equal(foreground, "Explorer");
        assert.deepEqual(operations, ["send", "reveal", "send", "send"]);
        assert.deepEqual(fakeWindow.send.mock.calls, [
          [SNAP_SHOT_EVENT_CHANNEL, { type: "started", id: captureOne }],
          [SNAP_SHOT_EVENT_CHANNEL, { type: "ready", id: captureOne }],
          [SNAP_SHOT_EVENT_CHANNEL, { type: "failed", id: captureTwo }],
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it("builds window URLs with popout/collapsed sidebar queries and routePath or path", () => {
    assert.equal(DesktopWindow.buildWindowApplicationUrl("n1code://app/"), "n1code://app/");
    assert.equal(
      DesktopWindow.buildWindowApplicationUrl("n1code://app/", {
        path: "/env-1/thread-2",
        collapseSidebar: true,
      }),
      "n1code://app/?sidebar=collapsed#/env-1/thread-2",
    );
    assert.equal(
      DesktopWindow.buildWindowApplicationUrl("n1code-dev://app/", {
        path: "#/env-1/thread-2",
      }),
      "n1code-dev://app/#/env-1/thread-2",
    );
    assert.equal(
      DesktopWindow.buildWindowApplicationUrl("n1code://app/", {
        routePath: "/env-1/thread-9",
        popout: true,
      }),
      "n1code://app/?popout=1&sidebar=collapsed#/env-1/thread-9",
    );
  });

  it("cascades and salvages secondary/popout bounds across displays with >= 64px overlap", () => {
    const primary = { x: 0, y: 0, width: 1920, height: 1080 };
    const secondary = { x: 1920, y: 0, width: 1440, height: 900 };
    assert.deepEqual(
      DesktopWindow.resolveSecondaryWindowBounds({ x: 100, y: 80, width: 1200, height: 800 }, [
        primary,
      ]),
      { x: 132, y: 112, width: 1200, height: 800 },
    );
    assert.deepEqual(
      DesktopWindow.resolveSecondaryWindowBounds({ x: 710, y: 270, width: 1200, height: 800 }, [
        primary,
      ]),
      { x: 32, y: 32, width: 1200, height: 800 },
    );
    // Explicit position on a connected secondary monitor with >= 64px overlap is preserved.
    assert.deepEqual(
      DesktopWindow.resolveSecondaryWindowBounds(
        { x: 100, y: 80, width: 1200, height: 800 },
        [primary, secondary],
        { popout: true, x: 2100, y: 120 },
      ),
      { x: 2100, y: 120, width: 900, height: 700 },
    );
    // Off-screen / disconnected monitor (< 64px overlap) salvages onto active display with +32px cascade.
    assert.deepEqual(
      DesktopWindow.resolveSecondaryWindowBounds(
        { x: 100, y: 80, width: 1200, height: 800 },
        [primary],
        { popout: true, x: 3200, y: 100 },
      ),
      { x: 132, y: 112, width: 900, height: 700 },
    );
    // Barely overlapping (< 64px) on the right edge also salvages cleanly.
    assert.deepEqual(
      DesktopWindow.resolveSecondaryWindowBounds(
        { x: 100, y: 80, width: 1200, height: 800 },
        [primary],
        { popout: true, x: 1880, y: 100 },
      ),
      { x: 132, y: 112, width: 900, height: 700 },
    );
  });

  it("keeps macOS traffic lights vertically centered across zoom levels", () => {
    assert.equal(DesktopWindow.computeZoomCenteredTrafficLightCoord(20, 1), 20);
    assert.equal(DesktopWindow.computeZoomCenteredTrafficLightCoord(20, 1.5), 33);
    assert.equal(DesktopWindow.computeZoomCenteredTrafficLightCoord(20, 0.5), 7);
    assert.equal(DesktopWindow.computeZoomCenteredTrafficLightCoord(2, 0.25), 0);
  });

  it.effect(
    "opens a secondary window with collapsed sidebar and route without persisting main bounds",
    () =>
      Effect.gen(function* () {
        const primary = makeFakeBrowserWindow(1);
        const secondary = makeFakeBrowserWindow(2);
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
        let createdIndex = 0;
        const windows = [primary.window, secondary.window];
        const baseLayer = layerTest({
          window: primary.window,
          createCount,
          mainWindow,
          mainWindowBoundsUpdates,
        });
        const customElectronWindow = Layer.succeed(ElectronWindow.ElectronWindow, {
          create: () =>
            Ref.update(createCount, (count) => count + 1).pipe(
              Effect.as(windows[Math.min(createdIndex++, windows.length - 1)]!),
            ),
          main: Ref.get(mainWindow),
          currentMainOrFirst: Ref.get(mainWindow),
          focusedMainOrFirst: Ref.get(mainWindow),
          focusedAppWindow: Ref.get(mainWindow),
          registerAppWindow: () => Effect.void,
          unregisterAppWindow: () => Effect.void,
          setMain: (w) => Ref.set(mainWindow, Option.some(w)),
          clearMain: () => Ref.set(mainWindow, Option.none()),
          prepareReveal: () => Effect.succeed(false),
          reveal: () => Effect.void,
          sendAll: () => Effect.void,
          destroyAll: Effect.void,
          syncAllAppearance: () => Effect.void,
        } satisfies ElectronWindow.ElectronWindow["Service"]);
        const layer = DesktopWindow.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerDesktopAssets,
              Layer.succeed(DesktopRendererHistory.DesktopRendererHistory, {
                register: () => Effect.void,
                recordMetrics: () => Effect.void,
                shutdown: Effect.void,
              }),
              layerDesktopEnvironment,
              Layer.succeed(DesktopAppSettings.DesktopAppSettings, {
                get: Effect.succeed(DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS),
                load: Effect.succeed(DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS),
                setMainWindowBounds: (bounds) =>
                  Effect.sync(() => {
                    mainWindowBoundsUpdates.push(bounds);
                    return { settings: DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS, changed: true };
                  }),
                setServerExposureMode: () => Effect.die("unexpected"),
                setTailscaleServe: () => Effect.die("unexpected"),
                setUpdateChannel: () => Effect.die("unexpected"),
                setWslBackendEnabled: () => Effect.die("unexpected"),
                setWslDistro: () => Effect.die("unexpected"),
                setWslOnly: () => Effect.die("unexpected"),
                setLocalEnvironmentEnabled: () => Effect.die("unexpected"),
                applyWslWindowsFallback: Effect.die("unexpected"),
                applyWslWindowsFallbackInMemory: Effect.die("unexpected"),
              }),
              layerDesktopClientSettings,
              layerDesktopServerExposure,
              DesktopState.layer,
              layerElectronApp,
              Layer.succeed(ElectronMenu.ElectronMenu, {
                pasteAndMatchStyle: Effect.void,
                setApplicationMenu: () => Effect.void,
                showContextMenu: () => Effect.succeedNone,
                popupTemplate: () => Effect.void,
              }),
              Layer.succeed(ElectronShell.ElectronShell, {
                openExternal: () => Effect.succeed(true),
                openSystemSettings: () => Effect.succeed(true),
                copyText: () => Effect.void,
              }),
              layerElectronTheme,
              customElectronWindow,
              Layer.succeed(DesktopPrimaryPaste.DesktopPrimaryPaste, { enabled: true }),
              Layer.mock(PreviewPasskeys.PreviewPasskeys)({
                bridgeEnabled: false,
                installSessionHandlers: () => {},
                attachGuest: () => () => {},
              }),
              Layer.mock(PreviewManager.PreviewManager)({
                getBrowserSession: () => Effect.succeed({} as Electron.Session),
                setMainWindow: () => Effect.void,
                prepareWebview: () => Effect.void,
                isBrowserPartition: () => false,
                isDisplayCaptureArmedForFrame: () => false,
                getBrowserPartition: () => Effect.succeed("persist:test"),
                reapplyZoom: () => Effect.void,
              }),
            ),
          ),
        );
        void baseLayer;

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.ensureMain;
          yield* desktopWindow.openNewWindow({
            path: "/local/thread-42",
            collapseSidebar: true,
          });

          assert.equal(yield* Ref.get(createCount), 2);
          assert.equal(
            secondary.loadURL.mock.calls[0]?.[0],
            "n1code-dev://app/?sidebar=collapsed#/local/thread-42",
          );
          assert.isUndefined(secondary.windowListeners.get("resize"));
          assert.equal(secondary.openDevTools.mock.calls.length, 0);
          assert.equal(mainWindowBoundsUpdates.length, 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "deduplicates openNewWindow by threadKey, syncs zoom across app windows, docks with macOS fullscreen guard, and resets position",
    () =>
      Effect.gen(function* () {
        const primary = makeFakeBrowserWindow(1);
        const secondary = makeFakeBrowserWindow(2);
        const third = makeFakeBrowserWindow(3);
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const registeredAppWindows = new Set<Electron.BrowserWindow>();
        const createdWindowOptions: Electron.BrowserWindowConstructorOptions[] = [];
        const revealed: Electron.BrowserWindow[] = [];
        const windows = [primary.window, secondary.window, third.window];
        let createdIndex = 0;

        const customElectronWindow = Layer.succeed(ElectronWindow.ElectronWindow, {
          create: (opts) =>
            Effect.sync(() => {
              createdWindowOptions.push(opts);
            }).pipe(
              Effect.andThen(Ref.update(createCount, (count) => count + 1)),
              Effect.as(windows[Math.min(createdIndex++, windows.length - 1)]!),
            ),
          main: Ref.get(mainWindow),
          currentMainOrFirst: Ref.get(mainWindow),
          focusedMainOrFirst: Ref.get(mainWindow),
          focusedAppWindow: Ref.get(mainWindow),
          listAppWindows: Effect.sync(() => [...registeredAppWindows]),
          registerAppWindow: (w) =>
            Effect.sync(() => {
              registeredAppWindows.add(w);
            }),
          unregisterAppWindow: (w) =>
            Effect.sync(() => {
              registeredAppWindows.delete(w);
            }),
          setMain: (w) =>
            Effect.sync(() => {
              registeredAppWindows.add(w);
            }).pipe(Effect.andThen(Ref.set(mainWindow, Option.some(w)))),
          clearMain: () => Ref.set(mainWindow, Option.none()),
          prepareReveal: () => Effect.succeed(false),
          reveal: (w) =>
            Effect.sync(() => {
              revealed.push(w);
            }),
          sendAll: () => Effect.void,
          destroyAll: Effect.void,
          syncAllAppearance: () => Effect.void,
        } satisfies ElectronWindow.ElectronWindow["Service"]);

        const layer = DesktopWindow.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerDesktopAssets,
              Layer.succeed(DesktopRendererHistory.DesktopRendererHistory, {
                register: () => Effect.void,
                recordMetrics: () => Effect.void,
                shutdown: Effect.void,
              }),
              layerDesktopEnvironmentFor("darwin"),
              DesktopAppSettings.layerTest(),
              layerDesktopClientSettings,
              layerDesktopServerExposure,
              DesktopState.layer,
              layerElectronApp,
              Layer.succeed(ElectronMenu.ElectronMenu, {
                pasteAndMatchStyle: Effect.void,
                setApplicationMenu: () => Effect.void,
                showContextMenu: () => Effect.succeedNone,
                popupTemplate: () => Effect.void,
              }),
              Layer.succeed(ElectronShell.ElectronShell, {
                openExternal: () => Effect.succeed(true),
                openSystemSettings: () => Effect.succeed(true),
                copyText: () => Effect.void,
              }),
              layerElectronTheme,
              customElectronWindow,
              Layer.succeed(DesktopPrimaryPaste.DesktopPrimaryPaste, { enabled: true }),
              Layer.mock(PreviewPasskeys.PreviewPasskeys)({
                bridgeEnabled: false,
                installSessionHandlers: () => {},
                attachGuest: () => () => {},
              }),
              Layer.mock(PreviewManager.PreviewManager)({
                getBrowserSession: () => Effect.succeed({} as Electron.Session),
                setMainWindow: () => Effect.void,
                prepareWebview: () => Effect.void,
                isBrowserPartition: () => false,
                isDisplayCaptureArmedForFrame: () => false,
                getBrowserPartition: () => Effect.succeed("persist:test"),
                reapplyZoom: () => Effect.void,
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.ensureMain;
          primary.windowListeners.get("ready-to-show")?.();
          yield* desktopWindow.reportOpenThreads(primary.window, ["env:thread-main"]);

          // Popout creates secondary window with 900x700 default and 400x320 min size.
          // Passing callerWindow = primary must NOT dedup against primary itself when popping out!
          const popped = yield* desktopWindow.openNewWindow(
            {
              routePath: "/env/thread-main",
              threadKey: "env:thread-main",
              popout: true,
            },
            primary.window,
          );
          assert.isFalse(popped.focusedExisting);
          assert.strictEqual(popped.window, secondary.window);
          assert.equal(createdWindowOptions[1]?.width, 900);
          assert.equal(createdWindowOptions[1]?.height, 700);
          assert.equal(createdWindowOptions[1]?.minWidth, 400);
          assert.equal(createdWindowOptions[1]?.minHeight, 320);
          assert.equal(
            secondary.loadURL.mock.calls[0]?.[0],
            "n1code-dev://app/?popout=1&sidebar=collapsed#/env/thread-main",
          );
          secondary.windowListeners.get("ready-to-show")?.();

          // Opening the same threadKey from primary now focuses the existing secondary window!
          revealed.length = 0;
          const deduped = yield* desktopWindow.openNewWindow(
            { routePath: "/env/thread-main", threadKey: "env:thread-main", popout: true },
            primary.window,
          );
          assert.isTrue(deduped.focusedExisting);
          assert.strictEqual(deduped.window, secondary.window);
          assert.equal(yield* Ref.get(createCount), 2);
          assert.deepEqual(revealed, [secondary.window]);

          // Cross-window zoom sync updates both primary and secondary and re-centers traffic lights.
          yield* desktopWindow.zoomMain("in");
          assert.equal(primary.setZoomLevel.mock.lastCall?.[0], 0.5);
          assert.equal(secondary.setZoomLevel.mock.lastCall?.[0], 0.5);
          assert.equal(
            primary.setWindowButtonPosition.mock.lastCall?.[0]?.y,
            DesktopWindow.computeZoomCenteredTrafficLightCoord(20, 1.2 ** 0.5),
          );
          assert.equal(
            secondary.setWindowButtonPosition.mock.lastCall?.[0]?.y,
            DesktopWindow.computeZoomCenteredTrafficLightCoord(20, 1.2 ** 0.5),
          );

          // Ctrl+Cmd+W on macOS must NOT suppress menu shortcuts so Close Split View fires.
          const beforeInput = primary.webContentsListeners.get("before-input-event");
          assert.isDefined(beforeInput);
          beforeInput?.(
            { preventDefault: vi.fn() },
            {
              type: "keyDown",
              isAutoRepeat: false,
              key: "w",
              meta: true,
              control: true,
              alt: false,
              shift: false,
            },
          );
          assert.isFalse(primary.setIgnoreMenuShortcuts.mock.lastCall?.[0]);

          // resetWindowPosition exits fullscreen, unmaximizes, and centers bounds on cursor display.
          primary.isMaximized.mockReturnValue(true);
          yield* desktopWindow.resetWindowPosition(primary.window);
          assert.equal(primary.unmaximize.mock.calls.length, 1);
          assert.deepEqual(primary.setBounds.mock.lastCall?.[0], {
            x: 410,
            y: 163,
            width: 1100,
            height: 780,
          });

          // dockToMainWindow sends DOCK_THREAD_FROM_POPOUT, reveals main, and guards macOS fullscreen exit before closing.
          let secondaryFullscreen = true;
          secondary.isFullScreen.mockImplementation(() => secondaryFullscreen);
          secondary.setFullScreen.mockImplementation((next: boolean) => {
            secondaryFullscreen = next;
          });
          const dockFiber = yield* desktopWindow
            .dockToMainWindow(secondary.window, {
              routePath: "/env/thread-main",
              threadKey: "env:thread-main",
            })
            .pipe(Effect.forkChild({ startImmediately: true }));

          assert.deepEqual(primary.send.mock.lastCall, [
            DOCK_THREAD_FROM_POPOUT_CHANNEL,
            { routePath: "/env/thread-main", threadKey: "env:thread-main" },
          ]);
          assert.equal(secondary.setOpacity.mock.lastCall?.[0], 0);
          assert.equal(secondary.setFullScreen.mock.lastCall?.[0], false);
          assert.equal(secondary.close.mock.calls.length, 0);

          // Once macOS emits leave-full-screen, the secondary window closes cleanly.
          secondary.windowListeners.get("leave-full-screen")?.();
          yield* Effect.promise(() => Promise.resolve());
          yield* Fiber.join(dockFiber);
          assert.equal(secondary.close.mock.calls.length, 1);

          // Closing secondary cleans up thread tracking so reopening creates a fresh window.
          secondary.windowListeners.get("closed")?.();
          yield* Effect.promise(() => Promise.resolve());
          const reopened = yield* desktopWindow.openNewWindow(
            { routePath: "/env/thread-main", threadKey: "env:thread-main", popout: true },
            primary.window,
          );
          assert.isFalse(reopened.focusedExisting);
          assert.strictEqual(reopened.window, third.window);
          assert.equal(yield* Ref.get(createCount), 3);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "creates a fresh primary window when docking a pop-out after the original main window closed, and guards missing setWindowButtonPosition",
    () =>
      Effect.gen(function* () {
        const popout = makeFakeBrowserWindow(10);
        const freshMain = makeFakeBrowserWindow(11);
        // Simulate a partial window mock lacking setWindowButtonPosition on macOS.
        Reflect.deleteProperty(
          freshMain.window as unknown as Record<string, unknown>,
          "setWindowButtonPosition",
        );

        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(
          Option.some(popout.window),
        );
        const registeredAppWindows = new Set<Electron.BrowserWindow>([popout.window]);
        const createdWindowOptions: Electron.BrowserWindowConstructorOptions[] = [];

        const customElectronWindow = Layer.succeed(ElectronWindow.ElectronWindow, {
          create: (opts) =>
            Effect.sync(() => {
              createdWindowOptions.push(opts);
              return freshMain.window;
            }),
          main: Ref.get(mainWindow),
          currentMainOrFirst: Ref.get(mainWindow),
          focusedMainOrFirst: Ref.get(mainWindow),
          focusedAppWindow: Ref.get(mainWindow),
          listAppWindows: Effect.sync(() => [...registeredAppWindows]),
          registerAppWindow: (w) =>
            Effect.sync(() => {
              registeredAppWindows.add(w);
            }),
          unregisterAppWindow: (w) =>
            Effect.sync(() => {
              registeredAppWindows.delete(w);
            }),
          setMain: (w) =>
            Effect.sync(() => {
              registeredAppWindows.add(w);
            }).pipe(Effect.andThen(Ref.set(mainWindow, Option.some(w)))),
          clearMain: () => Ref.set(mainWindow, Option.none()),
          prepareReveal: () => Effect.succeed(false),
          reveal: () => Effect.void,
          sendAll: () => Effect.void,
          destroyAll: Effect.void,
          syncAllAppearance: () => Effect.void,
        } satisfies ElectronWindow.ElectronWindow["Service"]);

        const layer = DesktopWindow.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerDesktopAssets,
              Layer.succeed(DesktopRendererHistory.DesktopRendererHistory, {
                register: () => Effect.void,
                recordMetrics: () => Effect.void,
                shutdown: Effect.void,
              }),
              layerDesktopEnvironmentFor("darwin"),
              DesktopAppSettings.layerTest(),
              layerDesktopClientSettings,
              layerDesktopServerExposure,
              DesktopState.layer,
              layerElectronApp,
              Layer.succeed(ElectronMenu.ElectronMenu, {
                pasteAndMatchStyle: Effect.void,
                setApplicationMenu: () => Effect.void,
                showContextMenu: () => Effect.succeedNone,
                popupTemplate: () => Effect.void,
              }),
              Layer.succeed(ElectronShell.ElectronShell, {
                openExternal: () => Effect.succeed(true),
                openSystemSettings: () => Effect.succeed(true),
                copyText: () => Effect.void,
              }),
              layerElectronTheme,
              customElectronWindow,
              Layer.succeed(DesktopPrimaryPaste.DesktopPrimaryPaste, { enabled: true }),
              Layer.mock(PreviewPasskeys.PreviewPasskeys)({
                bridgeEnabled: false,
                installSessionHandlers: () => {},
                attachGuest: () => () => {},
              }),
              Layer.mock(PreviewManager.PreviewManager)({
                getBrowserSession: () => Effect.succeed({} as Electron.Session),
                setMainWindow: () => Effect.void,
                prepareWebview: () => Effect.void,
                isBrowserPartition: () => false,
                isDisplayCaptureArmedForFrame: () => false,
                getBrowserPartition: () => Effect.succeed("persist:test"),
                reapplyZoom: () => Effect.void,
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.dockToMainWindow(popout.window, {
            routePath: "/env/thread-99",
            threadKey: "env:thread-99",
          });

          assert.equal(createdWindowOptions.length, 1);
          assert.equal(freshMain.loadURL.mock.calls[0]?.[0], "n1code-dev://app/#/env/thread-99");
          assert.equal(popout.close.mock.calls.length, 1);
          const currentMain = yield* Ref.get(mainWindow);
          assert.isTrue(Option.isSome(currentMain) && currentMain.value === freshMain.window);

          // Zooming freshMain without setWindowButtonPosition on macOS must not throw.
          yield* desktopWindow.zoomMain("in");
          assert.equal(freshMain.setZoomLevel.mock.lastCall?.[0], 0.5);
        }).pipe(Effect.provide(layer));
      }),
  );
});
