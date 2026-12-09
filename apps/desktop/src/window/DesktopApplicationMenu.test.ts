import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@n1code/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type {
  DesktopUpdateCheckResult,
  DesktopUpdateState,
  SplitViewMenuState,
} from "@n1code/contracts";
import * as Electron from "electron";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({
  webContents: { getAllWebContents: vi.fn(() => []), getFocusedWebContents: vi.fn() },
}));

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as DesktopApplicationMenu from "./DesktopApplicationMenu.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import { createInitialDesktopUpdateState } from "../updates/updateMachine.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

const environmentInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "linux",
  processArch: "arm64",
  appVersion: "1.2.3",
  appPath: "/repo",
  isPackaged: false,
  resourcesPath: "/repo/resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerElectronApp = Layer.succeed(ElectronApp.ElectronApp, {
  metadata: Effect.die("unexpected metadata read"),
  name: Effect.succeed("N1 Code"),
  systemLocale: Effect.succeed("en-US"),
  preferredSystemLanguages: Effect.succeed(["en-US"]),
  whenReady: Effect.void,
  requestSingleInstanceLock: Effect.succeed(true),
  quit: Effect.void,
  exit: () => Effect.void,
  relaunch: () => Effect.void,
  setPath: () => Effect.void,
  setName: () => Effect.void,
  setAboutPanelOptions: () => Effect.void,
  setAppUserModelId: () => Effect.void,
  getAppMetrics: Effect.succeed([]),
  setAsDefaultProtocolClient: () => Effect.succeed(true),
  setDesktopName: () => Effect.void,
  setDockIcon: () => Effect.void,
  appendCommandLineSwitch: () => Effect.void,
  onBeforeQuitForUpdate: () => Effect.void,
  removeCommandLineSwitch: () => Effect.void,
  on: () => Effect.void,
} satisfies ElectronApp.ElectronApp["Service"]);

interface MenuServices {
  readonly checkResult?: DesktopUpdateCheckResult;
  readonly shownMessageBox?: Deferred.Deferred<Electron.MessageBoxOptions>;
  readonly initialSplitViewState?: SplitViewMenuState;
  readonly onSplitViewMenuStateListener?: (listener: (state: SplitViewMenuState) => void) => void;
  readonly onMenuTemplate?: (template: readonly Electron.MenuItemConstructorOptions[]) => void;
}

const layerElectronDialog = ({ shownMessageBox }: MenuServices) =>
  Layer.succeed(ElectronDialog.ElectronDialog, {
    pickFolder: () => Effect.succeedNone,
    pickFiles: () => Effect.succeed([]),
    showMessageBox: (options) =>
      (shownMessageBox ? Deferred.succeed(shownMessageBox, options) : Effect.void).pipe(
        Effect.as({ response: options.cancelId ?? 0, checkboxChecked: false }),
      ),
    showErrorBox: () => Effect.void,
  } satisfies ElectronDialog.ElectronDialog["Service"]);

const layerDesktopUpdates = ({ checkResult }: MenuServices) =>
  Layer.succeed(DesktopUpdates.DesktopUpdates, {
    getState: Effect.die("unexpected getState"),
    isActionActive: Effect.succeed(false),
    isInstallActive: Effect.succeed(false),
    subscribe: Effect.die("unexpected subscribe"),
    emitState: Effect.void,
    disabledReason: Effect.succeedNone,
    configure: Effect.void,
    setChannel: () => Effect.die("unexpected setChannel"),
    check: () => (checkResult ? Effect.succeed(checkResult) : Effect.die("unexpected check")),
    download: Effect.die("unexpected download"),
    install: Effect.die("unexpected install"),
    installPrepared: () => Effect.die("unexpected installPrepared"),
  } satisfies DesktopUpdates.DesktopUpdates["Service"]);

const layerDesktopWindow = (
  selectedAction: Deferred.Deferred<string>,
  services: MenuServices = {},
) =>
  Layer.succeed(DesktopWindow.DesktopWindow, {
    createMain: Effect.die("unexpected createMain"),
    ensureMain: Effect.die("unexpected ensureMain"),
    revealOrCreateMain: Effect.die("unexpected revealOrCreateMain"),
    openNewWindow: () =>
      Deferred.succeed(selectedAction, "new-window").pipe(
        Effect.andThen(Effect.die("unexpected openNewWindow")),
      ),
    activate: Effect.void,
    createMainIfBackendReady: Effect.void,
    showConnectingSplash: Effect.void,
    handleBackendReady: () => Effect.void,
    handleBackendNotReady: Effect.void,
    flushMainWindowBounds: Effect.void,
    prepareCaptureReveal: Effect.void,
    dispatchMenuAction: (action) => Deferred.succeed(selectedAction, action).pipe(Effect.asVoid),
    dispatchSplitViewCommand: (command) =>
      Deferred.succeed(selectedAction, `split-${command}`).pipe(Effect.asVoid),
    dispatchSnapShotEvent: () => Effect.void,
    zoomMain: (direction) =>
      Deferred.succeed(selectedAction, `zoom-${direction}`).pipe(Effect.asVoid),
    runMainContentsCommand: (command) =>
      Deferred.succeed(selectedAction, `main-${command}`).pipe(Effect.asVoid),
    syncAppearance: Effect.void,
    reportOpenThreads: () => Effect.void,
    reportSplitViewMenuState: () => Effect.void,
    getEffectiveSplitViewMenuState: Effect.succeed(
      services.initialSplitViewState ?? DesktopWindow.DEFAULT_SPLIT_VIEW_MENU_STATE,
    ),
    onSplitViewMenuStateChange: (listener) =>
      Effect.sync(() => {
        services.onSplitViewMenuStateListener?.(listener);
        return () => undefined;
      }),
    dockToMainWindow: () => Effect.void,
    getWindowIdentity: () =>
      Effect.succeed({ windowId: "win-1", isPrimary: true, isPopout: false }),
    transferPane: (_win, req) =>
      Effect.succeed({ transferId: req.transferId, ok: false, reason: "aborted" }),
    acknowledgePaneTransfer: () => Effect.succeed(false),
    claimPendingPaneTransfers: () => Effect.succeed([]),
    resetWindowPosition: () =>
      Deferred.succeed(selectedAction, "reset-window-position").pipe(Effect.asVoid),
    closeWindowSafely: () =>
      Deferred.succeed(selectedAction, "close-window-safely").pipe(Effect.asVoid),
    beginTearOffHalo: () => Effect.void,
    setTearOffHalo: () => Effect.void,
    endTearOffHalo: Effect.void,
  } satisfies DesktopWindow.DesktopWindow["Service"]);

const layerElectronMenu = (
  applicationMenuTemplate: Deferred.Deferred<readonly Electron.MenuItemConstructorOptions[]>,
  platform: NodeJS.Platform,
  onMenuTemplate?: (template: readonly Electron.MenuItemConstructorOptions[]) => void,
) =>
  Layer.effect(
    ElectronMenu.ElectronMenu,
    ElectronMenu.make.pipe(
      Effect.map((menu) => ({
        ...menu,
        setApplicationMenu: (template: readonly Electron.MenuItemConstructorOptions[]) =>
          Effect.sync(() => {
            onMenuTemplate?.(template);
          }).pipe(
            Effect.andThen(Deferred.succeed(applicationMenuTemplate, template)),
            Effect.asVoid,
          ),
      })),
    ),
  ).pipe(Layer.provide(Layer.succeed(HostProcess.Platform, platform)));

const makeMenuLayer = (
  selectedAction: Deferred.Deferred<string>,
  applicationMenuTemplate: Deferred.Deferred<readonly Electron.MenuItemConstructorOptions[]>,
  environment: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  services: MenuServices = {},
) =>
  DesktopApplicationMenu.layer.pipe(
    Layer.provideMerge(
      layerElectronMenu(
        applicationMenuTemplate,
        environment.platform ?? environmentInput.platform,
        services.onMenuTemplate,
      ),
    ),
    Layer.provideMerge(layerDesktopWindow(selectedAction, services)),
    Layer.provideMerge(layerDesktopUpdates(services)),
    Layer.provideMerge(layerElectronDialog(services)),
    Layer.provideMerge(layerElectronApp),
    Layer.provideMerge(
      DesktopEnvironment.layer({ ...environmentInput, ...environment }).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({}))),
      ),
    ),
  );

const configureMenu = (
  selectedAction: Deferred.Deferred<string>,
  applicationMenuTemplate: Deferred.Deferred<readonly Electron.MenuItemConstructorOptions[]>,
  environment: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  services: MenuServices = {},
) =>
  Effect.gen(function* () {
    const menu = yield* DesktopApplicationMenu.DesktopApplicationMenu;
    yield* menu.configure;
  }).pipe(
    Effect.provide(makeMenuLayer(selectedAction, applicationMenuTemplate, environment, services)),
  );

const checkForUpdatesFromMacMenu = (state: Partial<DesktopUpdateState>) =>
  Effect.gen(function* () {
    const applicationMenuTemplate =
      yield* Deferred.make<readonly Electron.MenuItemConstructorOptions[]>();
    const shownMessageBox = yield* Deferred.make<Electron.MessageBoxOptions>();
    yield* configureMenu(
      yield* Deferred.make<string>(),
      applicationMenuTemplate,
      { platform: "darwin" },
      {
        checkResult: {
          checked: true,
          state: {
            ...createInitialDesktopUpdateState(
              "0.1.5",
              { hostArch: "arm64", appArch: "arm64", runningUnderArm64Translation: false },
              "latest",
            ),
            enabled: true,
            ...state,
          },
        },
        shownMessageBox,
      },
    );

    const appMenu = (yield* Deferred.await(applicationMenuTemplate))[0];
    if (!Array.isArray(appMenu?.submenu)) {
      throw new Error("Expected the macOS app menu submenu to be an array.");
    }
    const checkForUpdates = appMenu.submenu.find((item) => item.label === "Check for Updates...");
    if (typeof checkForUpdates?.click !== "function") {
      throw new Error("Expected Check for Updates... menu item to have a click handler.");
    }

    // Every stub completes synchronously, so the menu action has finished when click returns.
    checkForUpdates.click(
      {} as Electron.MenuItem,
      {} as Electron.BrowserWindow,
      {} as KeyboardEvent,
    );
    const dialog = yield* Deferred.poll(shownMessageBox);
    if (Option.isNone(dialog)) {
      throw new Error("Check for Updates... finished without showing any dialog.");
    }
    return yield* dialog.value;
  });

const pressPasteAsText = (
  template: readonly Electron.MenuItemConstructorOptions[],
): ((focused: object) => void) => {
  const editMenu = template.find((item) => item.label === "Edit");
  if (!Array.isArray(editMenu?.submenu)) {
    throw new Error("Expected Edit menu submenu to be an array.");
  }
  const pasteAsTextItem = editMenu.submenu.find((item) => item.label === "Paste as Text");
  assert.equal(pasteAsTextItem?.accelerator, "CmdOrCtrl+Shift+V");
  const click = pasteAsTextItem?.click;
  if (typeof click !== "function") {
    throw new Error("Expected Paste as Text menu item to have a click handler.");
  }
  return (focused) => {
    using _focused = vi
      .spyOn(Electron.webContents, "getFocusedWebContents")
      .mockReturnValue(focused as Electron.WebContents);
    click({} as Electron.MenuItem, undefined, {
      triggeredByAccelerator: true,
    } as unknown as KeyboardEvent);
  };
};

describe("DesktopApplicationMenu", () => {
  it.effect.each(["linux"] as const)(
    "leaves the %s accelerator to Chromium instead of injecting a paste",
    (platform) =>
      Effect.gen(function* () {
        const selectedAction = yield* Deferred.make<string>();
        const applicationMenuTemplate =
          yield* Deferred.make<readonly Electron.MenuItemConstructorOptions[]>();

        yield* configureMenu(selectedAction, applicationMenuTemplate, { platform });

        const focused = { isDestroyed: () => false, pasteAndMatchStyle: vi.fn() };
        pressPasteAsText(yield* Deferred.await(applicationMenuTemplate))(focused);
        assert.equal(focused.pasteAndMatchStyle.mock.calls.length, 0);
        assert.isFalse(yield* Deferred.isDone(selectedAction));
      }),
  );

  it.effect("pastes natively and synchronously for the macOS accelerator", () =>
    Effect.gen(function* () {
      const selectedAction = yield* Deferred.make<string>();
      const applicationMenuTemplate =
        yield* Deferred.make<readonly Electron.MenuItemConstructorOptions[]>();

      yield* configureMenu(selectedAction, applicationMenuTemplate, { platform: "darwin" });
      const press = pressPasteAsText(yield* Deferred.await(applicationMenuTemplate));

      const host = { isDestroyed: () => false, pasteAndMatchStyle: vi.fn() };
      press(host);
      assert.equal(host.pasteAndMatchStyle.mock.calls.length, 1);

      // Electron reports a mounted preview guest as focused while the host's composer has focus.
      const guest = {
        isDestroyed: () => false,
        pasteAndMatchStyle: vi.fn(),
        hostWebContents: host,
      };
      press(guest);
      assert.equal(host.pasteAndMatchStyle.mock.calls.length, 2);
      assert.equal(guest.pasteAndMatchStyle.mock.calls.length, 0);
      assert.isFalse(yield* Deferred.isDone(selectedAction));
    }),
  );

  it.effect("registers macOS command-plus once and routes it through main-window zoom", () =>
    Effect.gen(function* () {
      const selectedAction = yield* Deferred.make<string>();
      const applicationMenuTemplate =
        yield* Deferred.make<readonly Electron.MenuItemConstructorOptions[]>();

      yield* configureMenu(selectedAction, applicationMenuTemplate, { platform: "darwin" });

      const template = yield* Deferred.await(applicationMenuTemplate);
      const viewMenu = template.find((item) => item.label === "View");
      assert.isDefined(viewMenu);
      if (!Array.isArray(viewMenu.submenu)) {
        throw new Error("Expected View menu submenu to be an array.");
      }

      assert.isUndefined(
        viewMenu.submenu.find((item) =>
          ["zoom", "reload", "devtools"].some((role) => item.role?.toLowerCase().includes(role)),
        ),
      );

      const shiftedEqual = viewMenu.submenu.filter(
        (item) => item.accelerator === "CmdOrCtrl+Shift+=",
      );
      assert.lengthOf(shiftedEqual, 1);
      assert.lengthOf(
        viewMenu.submenu.filter((item) => item.accelerator === "CmdOrCtrl+numadd"),
        1,
      );
      const zoomIn = shiftedEqual[0];
      assert.isDefined(zoomIn);
      assert.isFalse(zoomIn.visible);
      if (typeof zoomIn.click !== "function") {
        throw new Error("Expected Zoom In menu item to have a click handler.");
      }

      zoomIn.click({} as Electron.MenuItem, {} as Electron.BrowserWindow, {} as KeyboardEvent);
      assert.equal(yield* Deferred.await(selectedAction), "zoom-in");
    }),
  );

  it.effect("never uses native close role and closes focused DevTools before window or pane", () =>
    Effect.gen(function* () {
      for (const platform of ["darwin", "linux", "win32"] as const) {
        const applicationMenuTemplate =
          yield* Deferred.make<readonly Electron.MenuItemConstructorOptions[]>();
        yield* configureMenu(yield* Deferred.make<string>(), applicationMenuTemplate, {
          platform,
        });

        const items: Electron.MenuItemConstructorOptions[] = [];
        const collect = (template: readonly Electron.MenuItemConstructorOptions[]) => {
          for (const item of template) {
            items.push(item);
            if (Array.isArray(item.submenu)) collect(item.submenu);
          }
        };
        collect(yield* Deferred.await(applicationMenuTemplate));

        assert.isUndefined(
          items.find((item) => item.role === "close"),
          platform,
        );
        // Electron's default windowMenu submenu includes a close role.
        assert.isUndefined(
          items.find((item) => item.role === "windowMenu" && item.submenu === undefined),
          platform,
        );
        const closeItem = items.find((item) => item.accelerator === "CmdOrCtrl+W");
        assert.equal(closeItem?.label, "Close Window", platform);
        assert.isFunction(closeItem?.click);
        const appContents = {
          isDestroyed: () => false,
          isDevToolsFocused: () => false,
          closeDevTools: vi.fn(),
        };
        const inspectedContents = {
          ...appContents,
          isDevToolsFocused: () => true,
          closeDevTools: vi.fn(),
        };
        using allContents = vi
          .spyOn(Electron.webContents, "getAllWebContents")
          .mockReturnValue([
            appContents as unknown as Electron.WebContents,
            inspectedContents as unknown as Electron.WebContents,
          ]);
        const targetWindow = { close: vi.fn() };
        closeItem?.click?.(
          {} as Electron.MenuItem,
          targetWindow as unknown as Electron.BrowserWindow,
          {} as KeyboardEvent,
        );
        assert.equal(inspectedContents.closeDevTools.mock.calls.length, 1);
        assert.equal(appContents.closeDevTools.mock.calls.length, 0);
        assert.equal(targetWindow.close.mock.calls.length, 0);

        allContents.mockReturnValue([appContents as unknown as Electron.WebContents]);
        closeItem?.click?.(
          {} as Electron.MenuItem,
          targetWindow as unknown as Electron.BrowserWindow,
          {} as KeyboardEvent,
        );
        assert.equal(appContents.closeDevTools.mock.calls.length, 0);
        assert.equal(targetWindow.close.mock.calls.length, 1);
      }
    }),
  );

  it.effect(
    "builds dynamic Split View submenu, File Close Pane/Window, and Window Reset Position",
    () =>
      Effect.gen(function* () {
        const templates: Array<readonly Electron.MenuItemConstructorOptions[]> = [];
        let stateListener: ((state: SplitViewMenuState) => void) | undefined;
        const selectedAction = yield* Deferred.make<string>();
        const firstTemplate =
          yield* Deferred.make<readonly Electron.MenuItemConstructorOptions[]>();

        yield* Effect.gen(function* () {
          const menu = yield* DesktopApplicationMenu.DesktopApplicationMenu;
          yield* menu.configure;

          const initial = templates.at(-1);
          assert.isDefined(initial);
          const initialFileMenu = initial.find((item) => item.label === "File");
          if (!Array.isArray(initialFileMenu?.submenu)) {
            throw new Error("Expected File menu submenu to be an array.");
          }
          const initialFileItems = initialFileMenu.submenu;
          assert.isUndefined(initialFileItems.find((item) => item.label === "Close Pane"));
          assert.equal(
            initialFileItems.find((item) => item.label === "Close Window")?.accelerator,
            "CmdOrCtrl+W",
          );

          const splitActiveState: SplitViewMenuState = {
            split: true,
            canSplitRight: true,
            canSplitBelow: false,
            moveLeft: true,
            moveRight: false,
            moveUp: true,
            moveDown: false,
            isSecondaryWindow: false,
          };
          yield* menu.updateSplitViewMenuState(splitActiveState);
          assert.equal(templates.length, 2);

          // Redundant identical update must not rebuild the application menu.
          yield* menu.updateSplitViewMenuState({ ...splitActiveState });
          assert.equal(templates.length, 2);

          const activeTemplate = templates.at(-1)!;
          const fileItems = activeTemplate.find((item) => item.label === "File")!
            .submenu as Electron.MenuItemConstructorOptions[];
          const closePane = fileItems.find((item) => item.label === "Close Pane");
          const closeWindow = fileItems.find((item) => item.label === "Close Window");
          assert.equal(closePane?.accelerator, "CmdOrCtrl+W");
          assert.equal(closeWindow?.accelerator, "CmdOrCtrl+Shift+W");

          const viewItems = activeTemplate.find((item) => item.label === "View")!
            .submenu as Electron.MenuItemConstructorOptions[];
          const splitSubmenu = viewItems.find((item) => item.label === "Split View")!
            .submenu as Electron.MenuItemConstructorOptions[];
          const byLabel = (label: string) => splitSubmenu.find((item) => item.label === label);
          assert.equal(byLabel("New Session on the Right")?.accelerator, "Control+Command+\\");
          assert.isTrue(byLabel("New Session on the Right")?.enabled);
          assert.equal(byLabel("New Session Below")?.accelerator, "Control+Command+-");
          assert.isFalse(byLabel("New Session Below")?.enabled);
          assert.equal(byLabel("Focus Next Split View")?.accelerator, "Control+]");
          assert.isTrue(byLabel("Focus Next Split View")?.enabled);
          assert.equal(byLabel("Focus Previous Split View")?.accelerator, "Control+[");
          assert.isTrue(byLabel("Focus Previous Split View")?.enabled);
          assert.isTrue(byLabel("Move Split View Left")?.enabled);
          assert.isFalse(byLabel("Move Split View Right")?.enabled);
          assert.isTrue(byLabel("Move Split View Up")?.enabled);
          assert.isFalse(byLabel("Move Split View Down")?.enabled);
          assert.equal(byLabel("Close Split View")?.accelerator, "Control+Command+W");
          assert.isTrue(byLabel("Close Split View")?.enabled);

          const windowItems = activeTemplate.find((item) => item.label === "Window")!
            .submenu as Electron.MenuItemConstructorOptions[];
          const resetPosition = windowItems.find((item) => item.label === "Reset Window Position");
          assert.isFunction(resetPosition?.click);
          resetPosition?.click?.({} as Electron.MenuItem, undefined, {} as KeyboardEvent);
          assert.equal(yield* Deferred.await(selectedAction), "reset-window-position");

          // Switching focus to a secondary window switches Close Window back to CmdOrCtrl+W.
          stateListener?.({ ...splitActiveState, isSecondaryWindow: true });
          yield* Effect.promise(() => Promise.resolve());
          assert.equal(templates.length, 3);
          const secondaryFileItems = templates.at(-1)!.find((item) => item.label === "File")!
            .submenu as Electron.MenuItemConstructorOptions[];
          assert.isUndefined(secondaryFileItems.find((item) => item.label === "Close Pane"));
          assert.equal(
            secondaryFileItems.find((item) => item.label === "Close Window")?.accelerator,
            "CmdOrCtrl+W",
          );
        }).pipe(
          Effect.provide(
            makeMenuLayer(
              selectedAction,
              firstTemplate,
              { platform: "darwin" },
              {
                onMenuTemplate: (template) => {
                  templates.push(template);
                },
                onSplitViewMenuStateListener: (listener) => {
                  stateListener = listener;
                },
              },
            ),
          ),
        );
      }),
  );

  it.effect("uses Ctrl+Alt Split View accelerators on non-macOS platforms", () =>
    Effect.gen(function* () {
      const selectedAction = yield* Deferred.make<string>();
      const templateDeferred =
        yield* Deferred.make<readonly Electron.MenuItemConstructorOptions[]>();
      yield* configureMenu(
        selectedAction,
        templateDeferred,
        { platform: "linux" },
        {
          initialSplitViewState: {
            ...DesktopWindow.DEFAULT_SPLIT_VIEW_MENU_STATE,
            split: true,
          },
        },
      );
      const template = yield* Deferred.await(templateDeferred);
      const viewItems = template.find((item) => item.label === "View")!
        .submenu as Electron.MenuItemConstructorOptions[];
      const splitSubmenu = viewItems.find((item) => item.label === "Split View")!
        .submenu as Electron.MenuItemConstructorOptions[];
      const byLabel = (label: string) => splitSubmenu.find((item) => item.label === label);
      assert.equal(byLabel("New Session on the Right")?.accelerator, "Ctrl+Alt+\\");
      assert.equal(byLabel("New Session Below")?.accelerator, "Ctrl+Alt+-");
      assert.equal(byLabel("Focus Next Split View")?.accelerator, "Ctrl+]");
      assert.equal(byLabel("Focus Previous Split View")?.accelerator, "Ctrl+[");
      assert.equal(byLabel("Close Split View")?.accelerator, "Ctrl+Alt+W");

      byLabel("New Session on the Right")?.click?.(
        {} as Electron.MenuItem,
        undefined,
        {} as KeyboardEvent,
      );
      assert.equal(yield* Deferred.await(selectedAction), "split-new_right");
    }),
  );

  it.effect("tells the user which update the menu check found", () =>
    Effect.gen(function* () {
      const dialog = yield* checkForUpdatesFromMacMenu({
        status: "available",
        availableVersion: "0.1.7",
      });
      assert.include(`${dialog.title ?? ""} ${dialog.message} ${dialog.detail ?? ""}`, "0.1.7");
    }),
  );
});
