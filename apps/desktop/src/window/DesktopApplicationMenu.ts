import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  DEFAULT_CLIENT_SETTINGS,
  type DesktopUpdateChannel,
  type SplitViewMenuCommand,
  type SplitViewMenuState,
} from "@t3tools/contracts";
import * as Electron from "electron";
import { msg } from "gt-i18n";

import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { applyLanguage, m, onLocaleChange } from "../i18n/messages.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

export class DesktopApplicationMenuActionError extends Schema.TaggedError<DesktopApplicationMenuActionError>()(
  "DesktopApplicationMenuActionError",
  {
    action: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop menu action "${this.action}" failed.`;
  }
}

export class DesktopApplicationMenu extends Context.Service<
  DesktopApplicationMenu,
  {
    readonly configure: Effect.Effect<void>;
    readonly updateSplitViewMenuState: (state: SplitViewMenuState) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/window/DesktopApplicationMenu") {}

type DesktopApplicationMenuRuntimeServices =
  | DesktopUpdates.DesktopUpdates
  | DesktopWindow.DesktopWindow
  | ElectronDialog.ElectronDialog;

const { logInfo: logUpdaterInfo } = makeComponentLogger("desktop-updater");

const { logError: logMenuError } = makeComponentLogger("desktop-menu");

const dispatchMenuAction = Effect.fn("desktop.menu.dispatchMenuAction")(function* (
  action: string,
): Effect.fn.Return<void, DesktopWindow.DesktopWindowError, DesktopWindow.DesktopWindow> {
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* desktopWindow.dispatchMenuAction(action, {
    reveal: action !== "paste-as-text",
  });
});

const dispatchSplitViewCommand = Effect.fn("desktop.menu.dispatchSplitViewCommand")(function* (
  command: SplitViewMenuCommand,
): Effect.fn.Return<void, DesktopWindow.DesktopWindowError, DesktopWindow.DesktopWindow> {
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* desktopWindow.dispatchSplitViewCommand(command);
});

const resetWindowPositionFromMenu = Effect.fn("desktop.menu.resetWindowPosition")(function* (
  window?: Electron.BrowserWindow,
): Effect.fn.Return<void, never, DesktopWindow.DesktopWindow> {
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* desktopWindow.resetWindowPosition(window);
});

const zoomMainWindow = Effect.fn("desktop.menu.zoomMainWindow")(function* (
  direction: DesktopWindow.MainWindowZoomDirection,
): Effect.fn.Return<void, never, DesktopWindow.DesktopWindow> {
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* desktopWindow.zoomMain(direction);
});

function splitViewMenuStateSignature(state: SplitViewMenuState): string {
  return [
    state.split ? 1 : 0,
    state.canSplitRight ? 1 : 0,
    state.canSplitBelow ? 1 : 0,
    state.moveLeft ? 1 : 0,
    state.moveRight ? 1 : 0,
    state.moveUp ? 1 : 0,
    state.moveDown ? 1 : 0,
    state.isSecondaryWindow === true ? 1 : 0,
  ].join(":");
}

const runMainContentsCommand = Effect.fn("desktop.menu.runMainContentsCommand")(function* (
  command: DesktopWindow.MainWindowContentsCommand,
): Effect.fn.Return<void, never, DesktopWindow.DesktopWindow> {
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* desktopWindow.runMainContentsCommand(command);
});

const trackLabel = (channel: DesktopUpdateChannel) =>
  channel === "nightly"
    ? m(msg({ context: "release track" })`Nightly`)
    : m(msg({ context: "release track" })`Stable`);

const checkForUpdatesFromMenu = Effect.gen(function* () {
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const result = yield* updates.check("menu");
  const updateState = result.state;

  if (updateState.status === "up-to-date") {
    yield* electronDialog.showMessageBox({
      type: "info",
      title: m(msg("You're up to date!")),
      message: m(
        msg`N1 Code ${{ version: updateState.currentVersion }} is currently the newest version available.`,
      ),
      buttons: [m(msg("OK"))],
    });
  } else if (updateState.status === "available") {
    const { response } = yield* electronDialog.showMessageBox({
      type: "info",
      title: m(msg("Update available")),
      message:
        updateState.availableVersion === null
          ? m(msg("A new version of N1 Code is available."))
          : m(msg`N1 Code ${{ version: updateState.availableVersion }} is available.`),
      detail: m(msg`You're running N1 Code ${{ version: updateState.currentVersion }}.`),
      buttons: [m(msg({ context: "button, downloads an app update" })`Download`), m(msg("Later"))],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) yield* updates.download;
  } else if (updateState.status === "downloading") {
    yield* electronDialog.showMessageBox({
      type: "info",
      title: m(msg("Update downloading")),
      message:
        updateState.availableVersion === null
          ? m(msg("A new version of N1 Code is already downloading."))
          : m(msg`N1 Code ${{ version: updateState.availableVersion }} is already downloading.`),
      buttons: [m(msg("OK"))],
    });
  } else if (updateState.status === "downloaded") {
    const version = updateState.downloadedVersion ?? updateState.availableVersion;
    const { response } = yield* electronDialog.showMessageBox({
      type: "info",
      title: m(msg("Update ready")),
      message:
        version === null
          ? m(msg("A new version of N1 Code is ready to install."))
          : m(msg`N1 Code ${{ version }} is ready to install.`),
      detail: m(msg("N1 Code will restart to install it. Any running tasks will be interrupted.")),
      buttons: [m(msg({ context: "button, restarts the app" })`Restart`), m(msg("Later"))],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) yield* updates.install;
  } else if (updateState.status === "error") {
    yield* electronDialog.showMessageBox({
      type: "warning",
      title: m(msg("Update check failed")),
      message: m(msg("Could not check for updates.")),
      detail:
        updateState.trackMismatch !== undefined
          ? m(
              msg`This ${{ build: trackLabel(updateState.trackMismatch.buildChannel) }} build can't update from the ${{ saved: trackLabel(updateState.channel) }} track on its own. Switch the update track back to ${{ build: trackLabel(updateState.trackMismatch.buildChannel) }}, or use Review beside Update track to retry the switch to ${{ saved: trackLabel(updateState.channel) }}.`,
            )
          : (updateState.message ?? m(msg("An unknown error occurred. Please try again later."))),
      buttons: [m(msg("OK"))],
    });
  }
}).pipe(Effect.withSpan("desktop.menu.checkForUpdates"));

const handleCheckForUpdatesMenuClick = Effect.gen(function* () {
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const disabledReason = yield* updates.disabledReason;
  if (Option.isSome(disabledReason)) {
    yield* logUpdaterInfo("manual update check requested, but updates are disabled", {
      disabledReason: disabledReason.value,
    });
    yield* electronDialog.showMessageBox({
      type: "info",
      title: m(msg("Updates unavailable")),
      message: m(msg("Automatic updates are not available right now.")),
      detail: disabledReason.value,
      buttons: [m(msg("OK"))],
    });
    return;
  }

  // Opening a window before backend confirmation can strand it on failed auth bootstrap.
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* desktopWindow.activate;
  yield* checkForUpdatesFromMenu;
}).pipe(Effect.withSpan("desktop.menu.handleCheckForUpdatesClick"));

/** @public */
export const make = Effect.gen(function* () {
  const electronMenu = yield* ElectronMenu.ElectronMenu;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const clientSettings = yield* Effect.serviceOption(DesktopClientSettings.DesktopClientSettings);
  const context = yield* Effect.context<DesktopApplicationMenuRuntimeServices>();
  const runPromise = Effect.runPromiseWith(context);
  const runFork = Effect.runForkWith(context);
  const runSync = Effect.runSyncWith(context);

  let currentSplitViewState: SplitViewMenuState = DesktopWindow.DEFAULT_SPLIT_VIEW_MENU_STATE;
  let lastAppliedSignature: string | undefined;
  let configured = false;
  let detachSplitViewListener: (() => void) | undefined;

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      detachSplitViewListener?.();
      detachSplitViewListener = undefined;
    }),
  );

  const runMenuEffect = <E>(
    action: string,
    effect: Effect.Effect<void, E, DesktopApplicationMenuRuntimeServices>,
  ) => {
    void runPromise(
      effect.pipe(
        Effect.annotateLogs({ action }),
        Effect.withSpan("desktop.menu.action"),
        Effect.catchCause((cause) => {
          const error = new DesktopApplicationMenuActionError({ action, cause });
          return logMenuError(error.message, { error });
        }),
      ),
    );
  };

  const closeFocusedDevTools = (): boolean => {
    const devToolsOwner = Electron.webContents
      .getAllWebContents()
      .find((contents) => !contents.isDestroyed() && contents.isDevToolsFocused());
    if (!devToolsOwner) return false;
    devToolsOwner.closeDevTools();
    return true;
  };

  const closeMenuWindow = (window: Electron.BaseWindow | undefined) => {
    if (!window) return;
    if ("webContents" in window) {
      runMenuEffect(
        "close-window",
        Effect.flatMap(DesktopWindow.DesktopWindow, (target) =>
          target.closeWindowSafely(window as Electron.BrowserWindow),
        ),
      );
      return;
    }
    window.close();
  };

  const rebuildMenu = Effect.fn("desktop.menu.configure")(function* (
    splitViewState: SplitViewMenuState,
    options?: { readonly force?: boolean },
  ) {
    const signature = splitViewMenuStateSignature(splitViewState);
    if (options?.force !== true && lastAppliedSignature === signature) {
      return;
    }
    currentSplitViewState = splitViewState;
    lastAppliedSignature = signature;

    const isMac = environment.platform === "darwin";
    const splitActiveOnMain = splitViewState.split && splitViewState.isSecondaryWindow !== true;

    const checkForUpdatesClick = () => {
      runMenuEffect("check-for-updates", handleCheckForUpdatesMenuClick);
    };
    const settingsClick = () => {
      runMenuEffect("open-settings", dispatchMenuAction("open-settings"));
    };
    const newWindowClick = () => {
      runMenuEffect(
        "new-window",
        Effect.flatMap(DesktopWindow.DesktopWindow, (target) =>
          target.openNewWindow().pipe(Effect.asVoid),
        ),
      );
    };
    const splitViewCommandClick = (command: SplitViewMenuCommand) => () => {
      runMenuEffect(`split-${command}`, dispatchSplitViewCommand(command));
    };
    const closePaneOrDevToolsClick = () => {
      if (closeFocusedDevTools()) return;
      runMenuEffect("split-close_pane", dispatchSplitViewCommand("close_pane"));
    };
    const closeWindowOrDevToolsClick = (
      _item: Electron.MenuItem,
      window: Electron.BaseWindow | undefined,
    ) => {
      if (closeFocusedDevTools()) return;
      closeMenuWindow(window);
    };
    const closeWindowOnlyClick = (
      _item: Electron.MenuItem,
      window: Electron.BaseWindow | undefined,
    ) => {
      closeMenuWindow(window);
    };
    const resetWindowPositionClick = (
      _item: Electron.MenuItem,
      window: Electron.BaseWindow | undefined,
    ) => {
      runMenuEffect(
        "reset-window-position",
        resetWindowPositionFromMenu(
          window !== undefined && "webContents" in window
            ? (window as Electron.BrowserWindow)
            : undefined,
        ),
      );
    };
    const pasteAsTextClick = (
      _item: Electron.MenuItem,
      _window: Electron.BaseWindow | undefined,
      event: Electron.KeyboardEvent,
    ) => {
      if (event.triggeredByAccelerator === true) {
        // Chromium pastes this chord itself except on macOS. Paste synchronously there:
        // a renderer round trip can land after the terminal's own clipboard read.
        if (isMac) {
          runSync(electronMenu.pasteAndMatchStyle);
        }
        return;
      }
      runMenuEffect("paste-as-text", dispatchMenuAction("paste-as-text"));
    };
    const zoomClick = (direction: DesktopWindow.MainWindowZoomDirection) => () => {
      runMenuEffect(`zoom-${direction}`, zoomMainWindow(direction));
    };
    const mainContentsClick = (command: DesktopWindow.MainWindowContentsCommand) => () => {
      runMenuEffect(command, runMainContentsCommand(command));
    };
    const template: Electron.MenuItemConstructorOptions[] = [];

    if (isMac) {
      template.push({
        label: environment.displayName,
        submenu: [
          { role: "about", label: m(msg`About ${{ appName: environment.displayName }}`) },
          {
            label: m(msg("Check for Updates...")),
            click: checkForUpdatesClick,
          },
          { type: "separator" },
          {
            label: m(msg("Settings...")),
            accelerator: "CmdOrCtrl+,",
            click: settingsClick,
          },
          { type: "separator" },
          { role: "services", label: m(msg({ context: "macOS app menu item" })`Services`) },
          { type: "separator" },
          { role: "hide", label: m(msg`Hide ${{ appName: environment.displayName }}`) },
          { role: "hideOthers", label: m(msg("Hide Others")) },
          {
            role: "unhide",
            label: m(msg({ context: "macOS app menu item, shows hidden apps" })`Show All`),
          },
          { type: "separator" },
          { role: "quit", label: m(msg`Quit ${{ appName: environment.displayName }}`) },
        ],
      });
    }

    const fileCloseItems: Electron.MenuItemConstructorOptions[] = splitActiveOnMain
      ? [
          {
            label: m(msg("Close Pane")),
            accelerator: "CmdOrCtrl+W",
            click: closePaneOrDevToolsClick,
          },
          {
            label: m(msg("Close Window")),
            accelerator: "CmdOrCtrl+Shift+W",
            click: closeWindowOnlyClick,
          },
        ]
      : [
          {
            label: m(msg("Close Window")),
            accelerator: "CmdOrCtrl+W",
            click: closeWindowOrDevToolsClick,
          },
        ];

    const splitViewSubmenu: Electron.MenuItemConstructorOptions[] = [
      {
        label: m(msg("New Session on the Right")),
        accelerator: isMac ? "Control+Command+\\" : "Ctrl+Alt+\\",
        enabled: splitViewState.canSplitRight,
        click: splitViewCommandClick("new_right"),
      },
      {
        label: m(msg("New Session Below")),
        accelerator: isMac ? "Control+Command+-" : "Ctrl+Alt+-",
        enabled: splitViewState.canSplitBelow,
        click: splitViewCommandClick("new_below"),
      },
      { type: "separator" },
      {
        label: m(msg("Focus Next Split View")),
        accelerator: isMac ? "Control+]" : "Ctrl+]",
        enabled: splitViewState.split,
        click: splitViewCommandClick("focus_next"),
      },
      {
        label: m(msg("Focus Previous Split View")),
        accelerator: isMac ? "Control+[" : "Ctrl+[",
        enabled: splitViewState.split,
        click: splitViewCommandClick("focus_previous"),
      },
      { type: "separator" },
      {
        label: m(msg("Move Split View Left")),
        enabled: splitViewState.moveLeft,
        click: splitViewCommandClick("move_left"),
      },
      {
        label: m(msg("Move Split View Right")),
        enabled: splitViewState.moveRight,
        click: splitViewCommandClick("move_right"),
      },
      {
        label: m(msg("Move Split View Up")),
        enabled: splitViewState.moveUp,
        click: splitViewCommandClick("move_up"),
      },
      {
        label: m(msg("Move Split View Down")),
        enabled: splitViewState.moveDown,
        click: splitViewCommandClick("move_down"),
      },
      { type: "separator" },
      {
        label: m(msg("Close Split View")),
        accelerator: isMac ? "Control+Command+W" : "Ctrl+Alt+W",
        enabled: splitViewState.split,
        click: splitViewCommandClick("close_pane"),
      },
    ];

    template.push(
      {
        label: m(msg({ context: "menu bar title" })`File`),
        submenu: [
          {
            label: m(msg("New Window")),
            accelerator: "CmdOrCtrl+Shift+N",
            click: newWindowClick,
          },
          { type: "separator" as const },
          ...(isMac
            ? []
            : [
                {
                  label: m(msg("Settings...")),
                  accelerator: "CmdOrCtrl+,",
                  click: settingsClick,
                },
                { type: "separator" as const },
              ]),
          ...fileCloseItems,
          ...(isMac
            ? []
            : [
                { type: "separator" as const },
                {
                  role: "quit" as const,
                  label:
                    environment.platform === "win32"
                      ? m(msg({ context: "File menu item, quits the app" })`Exit`)
                      : m(msg("Quit")),
                },
              ]),
        ],
      },
      {
        label: m(msg({ context: "menu bar title" })`Edit`),
        submenu: [
          { role: "undo", label: m(msg({ context: "Edit menu item" })`Undo`) },
          { role: "redo", label: m(msg({ context: "Edit menu item" })`Redo`) },
          { type: "separator" },
          { role: "cut", label: m(msg({ context: "Edit menu item" })`Cut`) },
          { role: "copy", label: m(msg({ context: "Edit menu item" })`Copy`) },
          { role: "paste", label: m(msg({ context: "Edit menu item" })`Paste`) },
          {
            label: m(msg("Paste as Text")),
            accelerator: "CmdOrCtrl+Shift+V",
            click: pasteAsTextClick,
          },
          { role: "delete", label: m(msg({ context: "Edit menu item" })`Delete`) },
          { type: "separator" },
          { role: "selectAll", label: m(msg({ context: "Edit menu item" })`Select All`) },
          ...(isMac
            ? [
                { type: "separator" as const },
                {
                  label: m(msg({ context: "menu, text-to-speech" })`Speech`),
                  submenu: [
                    { role: "startSpeaking" as const, label: m(msg("Start Speaking")) },
                    { role: "stopSpeaking" as const, label: m(msg("Stop Speaking")) },
                  ],
                },
              ]
            : []),
        ],
      },
      {
        label: m(msg({ context: "menu bar title" })`View`),
        submenu: [
          {
            label: m(msg("Split View")),
            submenu: splitViewSubmenu,
          },
          { type: "separator" },
          /* Native reload/DevTools/zoom roles target focused guests; these commands must target the app. */
          {
            label: m(msg("Reload")),
            accelerator: "CmdOrCtrl+R",
            click: mainContentsClick("reload"),
          },
          {
            label: m(msg("Force Reload")),
            accelerator: "Shift+CmdOrCtrl+R",
            click: mainContentsClick("forceReload"),
          },
          {
            label: m(msg("Toggle Developer Tools")),
            accelerator: isMac ? "Alt+Command+I" : "Ctrl+Shift+I",
            click: mainContentsClick("toggleDevTools"),
          },
          { type: "separator" },
          { label: m(msg("Actual Size")), accelerator: "CmdOrCtrl+0", click: zoomClick("reset") },
          { label: m(msg("Zoom In")), accelerator: "CmdOrCtrl+=", click: zoomClick("in") },
          {
            label: m(msg("Zoom In")),
            accelerator: "CmdOrCtrl+Plus",
            visible: false,
            click: zoomClick("in"),
          },
          ...(isMac
            ? [
                {
                  label: m(msg("Zoom In")),
                  accelerator: "CmdOrCtrl+Shift+=",
                  visible: false,
                  click: zoomClick("in"),
                },
              ]
            : []),
          { label: m(msg("Zoom Out")), accelerator: "CmdOrCtrl+-", click: zoomClick("out") },
          // Keypad codes do not match number-row accelerators.
          {
            label: m(msg("Actual Size")),
            accelerator: "CmdOrCtrl+num0",
            visible: false,
            click: zoomClick("reset"),
          },
          {
            label: m(msg("Zoom In")),
            accelerator: "CmdOrCtrl+numadd",
            visible: false,
            click: zoomClick("in"),
          },
          {
            label: m(msg("Zoom Out")),
            accelerator: "CmdOrCtrl+numsub",
            visible: false,
            click: zoomClick("out"),
          },
          { type: "separator" },
          { role: "togglefullscreen", label: m(msg("Toggle Full Screen")) },
        ],
      },
      {
        // Electron's default Window submenu adds a Ctrl+W close role off macOS.
        role: "windowMenu",
        label: m(msg({ context: "menu bar title" })`Window`),
        submenu: [
          { role: "minimize", label: m(msg({ context: "Window menu item" })`Minimize`) },
          {
            role: "zoom",
            label: m(msg({ context: "Window menu item, resizes the window" })`Zoom`),
          },
          { type: "separator" as const },
          {
            label: m(msg("Reset Window Position")),
            click: resetWindowPositionClick,
          },
          ...(isMac
            ? [
                { type: "separator" as const },
                { role: "front" as const, label: m(msg("Bring All to Front")) },
              ]
            : []),
        ],
      },
      {
        role: "help",
        label: m(msg({ context: "menu bar title" })`Help`),
        submenu: [
          {
            label: m(msg("Check for Updates...")),
            click: checkForUpdatesClick,
          },
        ],
      },
    );

    yield* electronMenu.setApplicationMenu(template);
  });

  // Load the saved language before the first build so the menu follows the saved or default language.
  const applySavedLanguage = Effect.gen(function* () {
    if (Option.isNone(clientSettings)) return;
    const saved = yield* clientSettings.value.get.pipe(Effect.orElseSucceed(() => Option.none()));
    const language = Option.isSome(saved) ? saved.value.language : DEFAULT_CLIENT_SETTINGS.language;
    yield* applyLanguage(language).pipe(
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
    );
  });

  const updateSplitViewMenuState = Effect.fn("desktop.menu.updateSplitViewMenuState")(function* (
    state: SplitViewMenuState,
  ) {
    currentSplitViewState = state;
    if (!configured) {
      return;
    }
    yield* rebuildMenu(state);
  });

  let rebuildsOnLocaleChange = false;
  return DesktopApplicationMenu.of({
    configure: Effect.gen(function* () {
      yield* applySavedLanguage;
      const initialState = yield* desktopWindow.getEffectiveSplitViewMenuState;
      configured = true;
      yield* rebuildMenu(initialState, { force: true });
      if (detachSplitViewListener === undefined) {
        detachSplitViewListener = yield* desktopWindow.onSplitViewMenuStateChange((nextState) => {
          runFork(updateSplitViewMenuState(nextState));
        });
      }
      if (!rebuildsOnLocaleChange) {
        rebuildsOnLocaleChange = true;
        onLocaleChange(() => runFork(rebuildMenu(currentSplitViewState, { force: true })));
      }
    }),
    updateSplitViewMenuState,
  });
});

export const layer = Layer.effect(DesktopApplicationMenu, make);
