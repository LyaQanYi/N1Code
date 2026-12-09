import type {
  ConfirmDialogOptions,
  ContextMenuItem,
  ContextMenuSource,
  DesktopWindowIdentity,
  LocalApi,
  OpenNewWindowOptions,
  OpenNewWindowResult,
  PaneTransferResult,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { isWebUrl } from "./browser/webUrl";
import { requestConfirmDialog } from "./confirmDialog";
import { dismissContextMenu, showContextMenuFallback } from "./contextMenuFallback";
import { readBrowserClientSettings, writeBrowserClientSettings } from "./clientPersistenceStorage";
import { m } from "./i18n/messages";

let cachedApi: LocalApi | undefined;

function readFallbackBrowserWindowIdentity(): DesktopWindowIdentity {
  if (typeof window === "undefined") {
    return { windowId: "browser-main", isPrimary: true, isPopout: false };
  }
  const params = new URLSearchParams(window.location.search);
  const isPopout = params.get("popout") === "1";
  return {
    windowId: isPopout ? "browser-popout" : "browser-main",
    isPrimary: !isPopout,
    isPopout,
  };
}

export function createLocalApi(): LocalApi {
  const openNewWindow = async (
    options?: OpenNewWindowOptions,
  ): Promise<OpenNewWindowResult | void> => {
    if (window.desktopBridge?.openNewWindow) {
      return window.desktopBridge.openNewWindow(options);
    }
    const url = new URL(window.location.href);
    const popout = options?.popout === true;
    const collapseSidebar = options?.sidebarCollapsed ?? options?.collapseSidebar ?? popout;
    if (popout) {
      url.searchParams.set("popout", "1");
    } else {
      url.searchParams.delete("popout");
    }
    if (collapseSidebar) {
      url.searchParams.set("sidebar", "collapsed");
    } else {
      url.searchParams.delete("sidebar");
    }
    const rawPath = (options?.routePath ?? options?.path)?.trim();
    if (rawPath && rawPath.length > 0) {
      const normalizedPath = rawPath.startsWith("#")
        ? rawPath.slice(1)
        : rawPath.startsWith("/")
          ? rawPath
          : `/${rawPath}`;
      if (window.location.hash.startsWith("#/")) {
        url.hash = `#${normalizedPath}`;
      } else {
        url.pathname = normalizedPath;
        url.hash = "";
      }
    }
    window.open(url.toString(), "_blank", "noopener,noreferrer");
  };

  return {
    dialogs: {
      pickFolder: async (options) => {
        if (!window.desktopBridge) return null;
        return window.desktopBridge.pickFolder(options);
      },
      confirm: async (message, options?: ConfirmDialogOptions) => {
        return requestConfirmDialog(message, options) ?? false;
      },
    },
    shell: {
      openExternal: async (url) => {
        if (window.desktopBridge) {
          const opened = await window.desktopBridge.openExternal(url);
          if (!opened) {
            throw new Error(m(msg("Unable to open link.")));
          }
          return;
        }

        if (!isWebUrl(url)) throw new Error(m(msg("Unable to open link.")));
        window.open(url, "_blank", "noopener,noreferrer");
      },
      openSystemSettings: async (pane) => {
        if (!window.desktopBridge) {
          throw new Error(m(msg("Unable to open System Settings.")));
        }
        const opened = await window.desktopBridge.openSystemSettings(pane);
        if (!opened) {
          throw new Error(m(msg("Unable to open System Settings.")));
        }
      },
    },
    contextMenu: {
      show: async <T extends string>(
        items: readonly ContextMenuItem<T>[],
        position?: { x: number; y: number },
        source?: ContextMenuSource,
      ): Promise<T | null> => {
        if (window.desktopBridge) {
          return window.desktopBridge.showContextMenu(items, position, source) as Promise<T | null>;
        }
        return showContextMenuFallback(items, position, source);
      },
      // Unlike native menus, the DOM fallback needs dismissal when underlying state disappears.
      close: async () => {
        if (!window.desktopBridge) {
          dismissContextMenu();
        }
      },
    },
    persistence: {
      getClientSettings: async () => {
        if (window.desktopBridge) {
          return window.desktopBridge.getClientSettings();
        }
        return readBrowserClientSettings();
      },
      setClientSettings: async (settings) => {
        if (window.desktopBridge) {
          return window.desktopBridge.setClientSettings(settings);
        }
        writeBrowserClientSettings(settings);
      },
    },
    window: {
      openNew: openNewWindow,
      openNewWindow,
      getWindowIdentity: () => {
        return window.desktopBridge?.getWindowIdentity?.() ?? readFallbackBrowserWindowIdentity();
      },
      transferPane: async (request): Promise<PaneTransferResult> => {
        if (window.desktopBridge?.transferPane) {
          return window.desktopBridge.transferPane(request);
        }
        // Web browser fallback: only pop-out to new tab is possible; fail safely if popup blocked.
        if (request.mode === "new_window") {
          const url = new URL(window.location.href);
          url.searchParams.set("popout", "1");
          url.searchParams.set("sidebar", "collapsed");
          const rawPath = request.routePath.trim();
          const normalizedPath = rawPath.startsWith("#")
            ? rawPath.slice(1)
            : rawPath.startsWith("/")
              ? rawPath
              : `/${rawPath}`;
          if (window.location.hash.startsWith("#/")) {
            url.hash = `#${normalizedPath}`;
          } else {
            url.pathname = normalizedPath;
            url.hash = "";
          }
          const opened = window.open(url.toString(), "_blank", "noopener,noreferrer");
          if (!opened) {
            return {
              transferId: request.transferId,
              ok: false,
              reason: "target_unavailable",
              message: m(msg("Could not open a new browser window. Check your popup blocker.")),
            };
          }
          return {
            transferId: request.transferId,
            ok: true,
            shouldCloseSourceWindow: false,
          };
        }
        return {
          transferId: request.transferId,
          ok: false,
          reason: "target_unavailable",
          message: m(msg("Moving panels between windows is only supported in the desktop app.")),
        };
      },
      acknowledgePaneTransfer: async (ack) => {
        if (!window.desktopBridge?.acknowledgePaneTransfer) return false;
        return window.desktopBridge.acknowledgePaneTransfer(ack);
      },
      claimPendingPaneTransfers: async () => {
        if (!window.desktopBridge?.claimPendingPaneTransfers) return [];
        return window.desktopBridge.claimPendingPaneTransfers();
      },
      onPaneTransferReceive: (listener) => {
        if (!window.desktopBridge?.onPaneTransferReceive) {
          return () => undefined;
        }
        return window.desktopBridge.onPaneTransferReceive(listener);
      },
      onPaneTransferRollback: (listener) => {
        if (!window.desktopBridge?.onPaneTransferRollback) {
          return () => undefined;
        }
        return window.desktopBridge.onPaneTransferRollback(listener);
      },
      closeCurrentWindow: async () => {
        if (!window.desktopBridge?.closeCurrentWindow) return;
        await window.desktopBridge.closeCurrentWindow();
      },
      getAlwaysOnTop: async () => {
        if (!window.desktopBridge?.getAlwaysOnTop) return false;
        return window.desktopBridge.getAlwaysOnTop();
      },
      setAlwaysOnTop: async (alwaysOnTop) => {
        if (!window.desktopBridge?.setAlwaysOnTop) return false;
        return window.desktopBridge.setAlwaysOnTop(alwaysOnTop);
      },
      dockToMainWindow: async (options) => {
        if (!window.desktopBridge?.dockToMainWindow) return;
        await window.desktopBridge.dockToMainWindow(options);
      },
      reportOpenThreads: (threadKeys) => {
        window.desktopBridge?.reportOpenThreads?.(threadKeys);
      },
      reportSplitViewMenuState: (state) => {
        window.desktopBridge?.reportSplitViewMenuState?.(state);
      },
      onSplitViewCommand: (listener) => {
        if (!window.desktopBridge?.onSplitViewCommand) {
          return () => undefined;
        }
        return window.desktopBridge.onSplitViewCommand(listener);
      },
      onDockThreadFromPopout: (listener) => {
        if (!window.desktopBridge?.onDockThreadFromPopout) {
          return () => undefined;
        }
        return window.desktopBridge.onDockThreadFromPopout(listener);
      },
      beginTearOffHalo: async (options) => {
        if (!window.desktopBridge?.beginTearOffHalo) return;
        await window.desktopBridge.beginTearOffHalo(options);
      },
      setTearOffHalo: (options) => {
        window.desktopBridge?.setTearOffHalo?.(options);
      },
      endTearOffHalo: () => {
        window.desktopBridge?.endTearOffHalo?.();
      },
      resetWindowPosition: async () => {
        if (!window.desktopBridge?.resetWindowPosition) return;
        await window.desktopBridge.resetWindowPosition();
      },
    },
  };
}

export function readLocalApi(): LocalApi | undefined {
  if (typeof window === "undefined") return undefined;
  if (cachedApi) return cachedApi;

  cachedApi = createLocalApi();
  return cachedApi;
}

export function ensureLocalApi(): LocalApi {
  const api = readLocalApi();
  if (!api) {
    throw new Error("Local API not found");
  }
  return api;
}
