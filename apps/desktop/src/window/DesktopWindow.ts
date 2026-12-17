import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";

import * as Electron from "electron";
import { msg } from "gt-i18n";

import {
  type DatabaseMigrationProgress,
  type DesktopSnapShotEvent,
  type DesktopWindowIdentity,
  type DockToMainWindowOptions,
  type OpenNewWindowOptions,
  type PaneTransferIncomingPayload,
  type PaneTransferRequest,
  type PaneTransferResult,
  type PaneTransferTargetAck,
  type SplitViewMenuCommand,
  type SplitViewMenuState,
  type TearOffHaloBeginOptions,
  type TearOffHaloUpdateOptions,
  DEFAULT_CLIENT_SETTINGS,
} from "@n1code/contracts";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopClerk from "../app/DesktopClerk.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopPrimaryPaste from "../app/DesktopPrimaryPaste.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import { getDesktopOrigin, getDesktopUrl } from "../electron/ElectronProtocol.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import {
  DOCK_THREAD_FROM_POPOUT_CHANNEL,
  MENU_ACTION_CHANNEL,
  PANE_TRANSFER_RECEIVE_CHANNEL,
  PANE_TRANSFER_ROLLBACK_CHANNEL,
  QUIT_SHORTCUT_CHANNEL,
  SNAP_SHOT_EVENT_CHANNEL,
  SPLIT_VIEW_COMMAND_CHANNEL,
  TRACKPAD_SCROLL_BEGIN_CHANNEL,
  TRACKPAD_SCROLL_END_CHANNEL,
  WINDOW_FULLSCREEN_STATE_CHANNEL,
} from "../ipc/channels.ts";
import {
  PASSKEY_BRIDGE_ARGUMENT,
  PRIMARY_PASTE_DISABLED_ARGUMENT,
} from "../preview/GuestProtocol.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import { makeQuitShortcutHandler } from "./QuitHold.ts";
import { copyContextMenuImage } from "./ContextMenuImage.ts";
import { createPaneTransferCoordinator } from "./PaneTransferCoordinator.ts";
import { installMainWindowRemoteRequestHeaderPolicy } from "./RemoteRequestHeaders.ts";
import { resolveSpellCheckerLanguages } from "./SpellCheckerLanguages.ts";
import { makeTearOffHaloController } from "./TearOffHalo.ts";

const TITLEBAR_HEIGHT = 40;

class ContextMenuImageCopyError extends Schema.TaggedError<ContextMenuImageCopyError>()(
  "ContextMenuImageCopyError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not copy the context-menu image.";
  }
}
// Match --workspace-topbar-height in apps/web/src/index.css; native macOS traffic-light dots are 12pt tall (radius 6pt).
const MACOS_WORKSPACE_TOPBAR_HEIGHT = 52;
const MACOS_TRAFFIC_LIGHT_BASE_X = 16;
const MACOS_TRAFFIC_LIGHT_BASE_Y = MACOS_WORKSPACE_TOPBAR_HEIGHT / 2 - 6;

export const DEFAULT_POPOUT_WINDOW_SIZE = {
  width: 900,
  height: 700,
} as const;

export const MIN_POPOUT_WINDOW_SIZE = {
  width: 400,
  height: 320,
} as const;

export const DEFAULT_SPLIT_VIEW_MENU_STATE: SplitViewMenuState = {
  split: false,
  canSplitRight: true,
  canSplitBelow: true,
  moveLeft: false,
  moveRight: false,
  moveUp: false,
  moveDown: false,
  isSecondaryWindow: false,
};

export function computeZoomCenteredTrafficLightCoord(coord: number, zoom: number): number {
  return Math.max(0, Math.round((coord + 6) * zoom - 6));
}

function parseMailtoAddress(rawUrl: string): Option.Option<string> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return Option.none();
  }
  if (url.protocol !== "mailto:" || url.pathname === "") return Option.none();
  try {
    return Option.some(decodeURIComponent(url.pathname));
  } catch {
    return Option.some(url.pathname);
  }
}

function syncMacosWindowButtons(window: Electron.BrowserWindow): void {
  if (
    window.isDestroyed() ||
    window.isFullScreen() ||
    typeof window.setWindowButtonPosition !== "function"
  ) {
    return;
  }
  const zoom = window.webContents.getZoomFactor();
  window.setWindowButtonPosition({
    x: MACOS_TRAFFIC_LIGHT_BASE_X,
    y: computeZoomCenteredTrafficLightCoord(MACOS_TRAFFIC_LIGHT_BASE_Y, zoom),
  });
}

const TITLEBAR_COLOR = "#01000000"; // #00000000 does not work correctly on Linux
const TITLEBAR_LIGHT_SYMBOL_COLOR = "#1f2937";
const TITLEBAR_DARK_SYMBOL_COLOR = "#f8fafc";
const MAIN_WINDOW_BOUNDS_PERSIST_DEBOUNCE_MS = 500;
const DEVELOPMENT_LOAD_RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000] as const;
const RENDERER_RECOVERY_RELOAD_DELAY_MS = 500;
const RENDERER_RECOVERY_MAX_ATTEMPTS = 3;
const RENDERER_RECOVERY_WINDOW_MS = 60_000;
const DEVELOPMENT_RETRYABLE_LOAD_ERROR_CODES = new Set([-2, -7, -9, -102, -105, -106, -118]);

type WindowTitleBarOptions = Pick<
  Electron.BrowserWindowConstructorOptions,
  "titleBarOverlay" | "titleBarStyle" | "trafficLightPosition"
>;

type DesktopWindowRuntimeServices =
  | DesktopEnvironment.DesktopEnvironment
  | DesktopState.DesktopState
  | DesktopAssets.DesktopAssets
  | DesktopAppSettings.DesktopAppSettings
  | DesktopClientSettings.DesktopClientSettings
  | ElectronApp.ElectronApp
  | ElectronMenu.ElectronMenu
  | ElectronShell.ElectronShell
  | ElectronTheme.ElectronTheme
  | ElectronWindow.ElectronWindow
  | DesktopRendererHistory.DesktopRendererHistory
  | PreviewManager.PreviewManager;

export type DesktopWindowError =
  | ElectronWindow.ElectronWindowCreateError
  | PreviewManager.PreviewManagerError;

export type MainWindowZoomDirection = "in" | "out" | "reset";
export type MainWindowContentsCommand = "reload" | "forceReload" | "toggleDevTools";

export interface OpenNewWindowOutcome {
  readonly window: Electron.BrowserWindow;
  readonly focusedExisting: boolean;
}

export class DesktopWindow extends Context.Service<
  DesktopWindow,
  {
    readonly createMain: Effect.Effect<Electron.BrowserWindow, DesktopWindowError>;
    readonly ensureMain: Effect.Effect<Electron.BrowserWindow, DesktopWindowError>;
    readonly revealOrCreateMain: Effect.Effect<Electron.BrowserWindow, DesktopWindowError>;
    readonly openNewWindow: (
      options?: OpenNewWindowOptions,
      callerWindow?: Electron.BrowserWindow,
    ) => Effect.Effect<OpenNewWindowOutcome, DesktopWindowError>;
    readonly activate: Effect.Effect<void, DesktopWindowError>;
    readonly createMainIfBackendReady: Effect.Effect<void, DesktopWindowError>;
    readonly showConnectingSplash: Effect.Effect<void>;
    readonly handleBackendReady: (httpBaseUrl: URL) => Effect.Effect<void, DesktopWindowError>;
    readonly handleBackendNotReady: Effect.Effect<void>;
    readonly flushMainWindowBounds: Effect.Effect<void>;
    readonly prepareCaptureReveal: Effect.Effect<void>;
    readonly dispatchMenuAction: (
      action: string,
      options?: { readonly reveal?: boolean },
    ) => Effect.Effect<void, DesktopWindowError>;
    readonly dispatchSplitViewCommand: (
      command: SplitViewMenuCommand,
    ) => Effect.Effect<void, DesktopWindowError>;
    readonly dispatchSnapShotEvent: (
      event: DesktopSnapShotEvent,
    ) => Effect.Effect<void, DesktopWindowError>;
    // Electron zoom roles target focused guests; zoomMain must always target the app.
    readonly zoomMain: (direction: MainWindowZoomDirection) => Effect.Effect<void>;
    readonly runMainContentsCommand: (command: MainWindowContentsCommand) => Effect.Effect<void>;
    readonly syncAppearance: Effect.Effect<void>;
    readonly reportOpenThreads: (
      window: Electron.BrowserWindow,
      threadKeys: ReadonlyArray<string>,
    ) => Effect.Effect<void>;
    readonly reportSplitViewMenuState: (
      window: Electron.BrowserWindow,
      state: SplitViewMenuState,
    ) => Effect.Effect<void>;
    readonly getEffectiveSplitViewMenuState: Effect.Effect<SplitViewMenuState>;
    readonly onSplitViewMenuStateChange: (
      listener: (state: SplitViewMenuState) => void,
    ) => Effect.Effect<() => void>;
    readonly dockToMainWindow: (
      callerWindow: Electron.BrowserWindow,
      options: DockToMainWindowOptions,
    ) => Effect.Effect<void>;
    readonly getWindowIdentity: (
      window: Electron.BrowserWindow,
    ) => Effect.Effect<DesktopWindowIdentity>;
    readonly transferPane: (
      callerWindow: Electron.BrowserWindow,
      request: PaneTransferRequest,
    ) => Effect.Effect<PaneTransferResult>;
    readonly acknowledgePaneTransfer: (
      senderWindow: Electron.BrowserWindow,
      ack: PaneTransferTargetAck,
    ) => Effect.Effect<boolean>;
    readonly claimPendingPaneTransfers: (
      window: Electron.BrowserWindow,
    ) => Effect.Effect<ReadonlyArray<PaneTransferIncomingPayload>>;
    readonly resetWindowPosition: (targetWindow?: Electron.BrowserWindow) => Effect.Effect<void>;
    readonly closeWindowSafely: (window: Electron.BrowserWindow) => Effect.Effect<void>;
    readonly beginTearOffHalo: (options: TearOffHaloBeginOptions) => Effect.Effect<void>;
    readonly setTearOffHalo: (options: TearOffHaloUpdateOptions) => Effect.Effect<void>;
    readonly endTearOffHalo: Effect.Effect<void>;
  }
>()("@n1code/desktop/window/DesktopWindow") {}

const { logInfo: logWindowInfo, logWarning: logWindowWarning } =
  makeComponentLogger("desktop-window");

function getIconOption(
  iconPaths: DesktopAssets.DesktopIconPaths,
  platform: NodeJS.Platform,
): { icon: string } | Record<string, never> {
  if (platform === "darwin") return {};
  const ext = platform === "win32" ? "ico" : "png";
  return Option.match(iconPaths[ext], {
    onNone: () => ({}),
    onSome: (icon) => ({ icon }),
  });
}

function getInitialWindowBackgroundColor(shouldUseDarkColors: boolean): string {
  return shouldUseDarkColors ? "#000000" : "#ffffff";
}

type DisplayBounds = Pick<Electron.Rectangle, "x" | "y" | "width" | "height">;

// A window snapped to a display edge can be reported 1px past that edge.
const SAVED_BOUNDS_EDGE_TOLERANCE_PX = 1;

function windowFitsWithinDisplay(
  windowBounds: DesktopAppSettings.DesktopWindowBounds,
  displayBounds: DisplayBounds,
): boolean {
  const tolerance = SAVED_BOUNDS_EDGE_TOLERANCE_PX;
  return (
    windowBounds.x >= displayBounds.x - tolerance &&
    windowBounds.y >= displayBounds.y - tolerance &&
    windowBounds.x + windowBounds.width <= displayBounds.x + displayBounds.width + tolerance &&
    windowBounds.y + windowBounds.height <= displayBounds.y + displayBounds.height + tolerance
  );
}

function overlapDimensions(left: DisplayBounds, right: DisplayBounds) {
  const width = Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x);
  const height = Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y);
  return { width: Math.max(0, width), height: Math.max(0, height) };
}

function overlapArea(left: DisplayBounds, right: DisplayBounds): number {
  const overlap = overlapDimensions(left, right);
  return overlap.width > 0 && overlap.height > 0 ? overlap.width * overlap.height : 0;
}

const SECONDARY_WINDOW_MIN_DISPLAY_OVERLAP_PX = 64;
const SECONDARY_WINDOW_CASCADE_OFFSET_PX = 32;

function hasMinimumDisplayOverlap(
  bounds: DisplayBounds,
  displayWorkArea: DisplayBounds,
  minOverlapPx = SECONDARY_WINDOW_MIN_DISPLAY_OVERLAP_PX,
): boolean {
  const overlap = overlapDimensions(bounds, displayWorkArea);
  const requiredX = Math.min(minOverlapPx, bounds.width, displayWorkArea.width);
  const requiredY = Math.min(minOverlapPx, bounds.height, displayWorkArea.height);
  return overlap.width >= requiredX && overlap.height >= requiredY;
}

export function resolveCenteredWindowBounds(
  size: { readonly width: number; readonly height: number },
  workArea: DisplayBounds,
): DesktopAppSettings.DesktopWindowBounds {
  const width = Math.max(
    MIN_POPOUT_WINDOW_SIZE.width,
    Math.min(Math.round(size.width), Math.round(workArea.width)),
  );
  const height = Math.max(
    MIN_POPOUT_WINDOW_SIZE.height,
    Math.min(Math.round(size.height), Math.round(workArea.height)),
  );
  return {
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: Math.round(workArea.y + (workArea.height - height) / 2),
    width,
    height,
  };
}

function displayMatching(
  bounds: DisplayBounds,
  displays: readonly DisplayBounds[],
): DisplayBounds | undefined {
  let match: DisplayBounds | undefined;
  let matchArea = 0;
  for (const display of displays) {
    const area = overlapArea(bounds, display);
    if (area > matchArea) {
      match = display;
      matchArea = area;
    }
  }
  return match;
}

// Normal bounds of a maximized window can sit on, or straddle into, another display than the window.
function normalBoundsOnWindowDisplay(
  normalBounds: DisplayBounds,
  windowBounds: DisplayBounds,
  displays: readonly DisplayBounds[],
): DisplayBounds {
  const target = displayMatching(windowBounds, displays);
  if (target === undefined || windowFitsWithinDisplay(normalBounds, target)) {
    return normalBounds;
  }
  const source = displayMatching(normalBounds, displays) ?? target;
  const width = Math.min(normalBounds.width, target.width);
  const height = Math.min(normalBounds.height, target.height);
  const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);
  return {
    x: clamp(target.x + normalBounds.x - source.x, target.x, target.x + target.width - width),
    y: clamp(target.y + normalBounds.y - source.y, target.y, target.y + target.height - height),
    width,
    height,
  };
}

function readDisplayBoundsOrEmpty(): readonly DisplayBounds[] {
  try {
    return Electron.screen.getAllDisplays().map((display) => display.bounds);
  } catch {
    return [];
  }
}

function readDisplayWorkAreasOrEmpty(): readonly DisplayBounds[] {
  try {
    return Electron.screen.getAllDisplays().map((display) => display.workArea ?? display.bounds);
  } catch {
    return [];
  }
}

function readCursorDisplayWorkArea(): DisplayBounds | undefined {
  try {
    if (
      typeof Electron.screen.getCursorScreenPoint === "function" &&
      typeof Electron.screen.getDisplayNearestPoint === "function"
    ) {
      const point = Electron.screen.getCursorScreenPoint();
      const display = Electron.screen.getDisplayNearestPoint(point);
      if (display !== undefined) {
        return display.workArea ?? display.bounds;
      }
    }
  } catch {
    // Fall back to primary/first display below.
  }
  try {
    if (typeof Electron.screen.getPrimaryDisplay === "function") {
      const primary = Electron.screen.getPrimaryDisplay();
      if (primary !== undefined) {
        return primary.workArea ?? primary.bounds;
      }
    }
  } catch {
    // Fall back to getAllDisplays below.
  }
  return readDisplayWorkAreasOrEmpty()[0];
}

function windowBoundsEqual(
  left: DesktopAppSettings.DesktopWindowBounds,
  right: DesktopAppSettings.DesktopWindowBounds,
): boolean {
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

export function resolveInitialMainWindowBounds(
  persistedBounds: DesktopAppSettings.DesktopWindowBounds | null,
  displays: readonly DisplayBounds[],
): DesktopAppSettings.DesktopWindowBounds | typeof DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE {
  if (
    persistedBounds !== null &&
    displays.some((display) => windowFitsWithinDisplay(persistedBounds, display))
  ) {
    return persistedBounds;
  }
  return DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE;
}

export function resolveSecondaryWindowBounds(
  referenceBounds: DisplayBounds | null,
  displayWorkAreas: readonly DisplayBounds[],
  options?: {
    readonly popout?: boolean | undefined;
    readonly width?: number | undefined;
    readonly height?: number | undefined;
    readonly x?: number | undefined;
    readonly y?: number | undefined;
  },
): DesktopAppSettings.DesktopWindowBounds | { readonly width: number; readonly height: number } {
  const isPopout = options?.popout === true;
  const minSize = isPopout ? MIN_POPOUT_WINDOW_SIZE : DesktopAppSettings.MIN_MAIN_WINDOW_SIZE;
  const defaultSize = isPopout
    ? DEFAULT_POPOUT_WINDOW_SIZE
    : DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE;

  const rawWidth =
    typeof options?.width === "number" && Number.isFinite(options.width)
      ? options.width
      : isPopout
        ? defaultSize.width
        : (referenceBounds?.width ?? defaultSize.width);
  const rawHeight =
    typeof options?.height === "number" && Number.isFinite(options.height)
      ? options.height
      : isPopout
        ? defaultSize.height
        : (referenceBounds?.height ?? defaultSize.height);

  const cascadeWithinDisplay = (
    width: number,
    height: number,
    base: DisplayBounds | null,
    targetDisplay: DisplayBounds | undefined,
  ): DesktopAppSettings.DesktopWindowBounds => {
    const useBase =
      base !== null &&
      (targetDisplay === undefined || hasMinimumDisplayOverlap(base, targetDisplay));
    const originX = useBase ? base.x : (targetDisplay?.x ?? 0);
    const originY = useBase ? base.y : (targetDisplay?.y ?? 0);
    let x = Math.round(originX + SECONDARY_WINDOW_CASCADE_OFFSET_PX);
    let y = Math.round(originY + SECONDARY_WINDOW_CASCADE_OFFSET_PX);
    if (targetDisplay !== undefined) {
      const maxX = Math.max(targetDisplay.x, targetDisplay.x + targetDisplay.width - width);
      const maxY = Math.max(targetDisplay.y, targetDisplay.y + targetDisplay.height - height);
      if (x > maxX || x < targetDisplay.x) {
        x = Math.min(targetDisplay.x + SECONDARY_WINDOW_CASCADE_OFFSET_PX, maxX);
      }
      if (y > maxY || y < targetDisplay.y) {
        y = Math.min(targetDisplay.y + SECONDARY_WINDOW_CASCADE_OFFSET_PX, maxY);
      }
    }
    return { x, y, width, height };
  };

  const hasExplicitPosition =
    typeof options?.x === "number" &&
    Number.isFinite(options.x) &&
    typeof options?.y === "number" &&
    Number.isFinite(options.y);

  if (hasExplicitPosition) {
    const requested: DisplayBounds = {
      x: Math.round(options.x!),
      y: Math.round(options.y!),
      width: Math.max(minSize.width, Math.round(rawWidth)),
      height: Math.max(minSize.height, Math.round(rawHeight)),
    };
    if (displayWorkAreas.length === 0) {
      return requested;
    }
    let matchedDisplay: DisplayBounds | undefined;
    let matchedArea = 0;
    for (const area of displayWorkAreas) {
      if (!hasMinimumDisplayOverlap(requested, area)) continue;
      const areaSize = overlapArea(requested, area);
      if (areaSize > matchedArea) {
        matchedDisplay = area;
        matchedArea = areaSize;
      }
    }
    if (matchedDisplay !== undefined) {
      const width = Math.max(
        minSize.width,
        Math.min(requested.width, Math.round(matchedDisplay.width)),
      );
      const height = Math.max(
        minSize.height,
        Math.min(requested.height, Math.round(matchedDisplay.height)),
      );
      const y = Math.max(Math.round(matchedDisplay.y), requested.y);
      return { x: requested.x, y, width, height };
    }
    const salvageDisplay =
      (referenceBounds !== null ? displayMatching(referenceBounds, displayWorkAreas) : undefined) ??
      displayWorkAreas[0]!;
    const width = Math.max(
      minSize.width,
      Math.min(requested.width, Math.round(salvageDisplay.width)),
    );
    const height = Math.max(
      minSize.height,
      Math.min(requested.height, Math.round(salvageDisplay.height)),
    );
    return cascadeWithinDisplay(width, height, referenceBounds, salvageDisplay);
  }

  if (referenceBounds === null) {
    if (displayWorkAreas.length > 0) {
      return resolveCenteredWindowBounds(
        { width: rawWidth, height: rawHeight },
        displayWorkAreas[0]!,
      );
    }
    return {
      width: Math.max(minSize.width, Math.round(rawWidth)),
      height: Math.max(minSize.height, Math.round(rawHeight)),
    };
  }

  const matchedReferenceDisplay = displayMatching(referenceBounds, displayWorkAreas);
  const referenceOnScreen =
    matchedReferenceDisplay !== undefined &&
    hasMinimumDisplayOverlap(referenceBounds, matchedReferenceDisplay);
  const targetDisplay = referenceOnScreen ? matchedReferenceDisplay : displayWorkAreas[0];
  const width = Math.max(
    minSize.width,
    Math.round(targetDisplay !== undefined ? Math.min(rawWidth, targetDisplay.width) : rawWidth),
  );
  const height = Math.max(
    minSize.height,
    Math.round(targetDisplay !== undefined ? Math.min(rawHeight, targetDisplay.height) : rawHeight),
  );
  return cascadeWithinDisplay(
    width,
    height,
    referenceOnScreen ? referenceBounds : null,
    targetDisplay,
  );
}

export function buildWindowApplicationUrl(baseUrl: string, options?: OpenNewWindowOptions): string {
  const url = new URL(baseUrl);
  const popout = options?.popout === true;
  const collapseSidebar = options?.sidebarCollapsed ?? options?.collapseSidebar ?? popout;
  if (popout) {
    url.searchParams.set("popout", "1");
  }
  if (collapseSidebar) {
    url.searchParams.set("sidebar", "collapsed");
  }
  const rawPath = (options?.routePath ?? options?.path)?.trim();
  if (rawPath && rawPath.length > 0) {
    const normalizedPath = rawPath.startsWith("#")
      ? rawPath.slice(1)
      : rawPath.startsWith("/")
        ? rawPath
        : `/${rawPath}`;
    url.hash = `#${normalizedPath}`;
  }
  return url.toString();
}

function buildConnectingSplashDataUrl(
  shouldUseDarkColors: boolean,
  progress: DatabaseMigrationProgress | null,
): string {
  const background = getInitialWindowBackgroundColor(shouldUseDarkColors);
  const label = shouldUseDarkColors ? "#9ca3af" : "#6b7280";
  const accent = shouldUseDarkColors ? "#f8fafc" : "#1f2937";
  const track = shouldUseDarkColors ? "rgba(248,250,252,0.18)" : "rgba(31,41,55,0.18)";
  const message = progress
    ? `Upgrading database (${progress.current} of ${progress.total})`
    : "Connecting to WSL…";
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>html,body{margin:0;height:100%}body{background:${background};color:${label};font-family:system-ui,-apple-system,'Segoe UI',sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;-webkit-user-select:none;user-select:none;-webkit-app-region:drag}.spinner{width:26px;height:26px;border:3px solid ${track};border-top-color:${accent};border-radius:50%;animation:spin .8s linear infinite}.label{font-size:13px}@keyframes spin{to{transform:rotate(360deg)}}</style></head><body><div class="spinner"></div><div class="label">${message}</div></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export function isSameOriginRendererNavigation(input: {
  readonly applicationUrl: string;
  readonly navigationUrl: string;
}): boolean {
  try {
    const applicationUrl = new URL(input.applicationUrl);
    const navigationUrl = new URL(input.navigationUrl);
    // Node serializes custom-scheme origins as "null", even for different hosts and schemes.
    return (
      applicationUrl.host !== "" &&
      navigationUrl.protocol === applicationUrl.protocol &&
      navigationUrl.host === applicationUrl.host
    );
  } catch {
    return false;
  }
}

// Keep main-window permissions minimal and default-deny; display capture only opens for PreviewManager's armed frame.
const ALLOWED_MAIN_WINDOW_PERMISSIONS: ReadonlySet<string> = new Set([
  "clipboard-sanitized-write",
  "clipboard-read",
  "fullscreen",
  "notifications",
]);

function normalizeMainWindowPermissionOrigin(rawUrlOrOrigin: string | undefined): string | null {
  if (!rawUrlOrOrigin) return null;
  const parsed = URL.parse(rawUrlOrOrigin);
  if (parsed === null || parsed.protocol === "file:" || parsed.host === "") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  // Node serializes privileged custom schemes (n1code://app) as "null"; preserve scheme + host.
  return parsed.origin !== "null"
    ? parsed.origin
    : `${parsed.protocol}//${parsed.host.toLowerCase()}`;
}

export interface MainWindowPermissionCheckInput {
  readonly appOrigin: string;
  readonly permission: string;
  readonly requestingOrigin?: string | undefined;
  readonly requestingUrl?: string | undefined;
  readonly securityOrigin?: string | undefined;
  readonly isMainFrame?: boolean | undefined;
  readonly mediaType?: string | undefined;
  readonly mediaTypes?: ReadonlyArray<string> | undefined;
  readonly allowArmedDisplayCapture?: boolean | undefined;
}

export function isAllowedMainWindowPermission(input: MainWindowPermissionCheckInput): boolean {
  const expectedOrigin = normalizeMainWindowPermissionOrigin(input.appOrigin);
  if (expectedOrigin === null || input.isMainFrame === false) return false;

  let sawOrigin = false;
  for (const candidate of [input.requestingOrigin, input.securityOrigin, input.requestingUrl]) {
    if (candidate === undefined) continue;
    sawOrigin = true;
    if (normalizeMainWindowPermissionOrigin(candidate) !== expectedOrigin) return false;
  }
  if (!sawOrigin) return false;

  if (input.permission === "media") {
    if (input.mediaTypes !== undefined) {
      if (input.mediaTypes.length === 0) {
        return input.isMainFrame === true && input.allowArmedDisplayCapture === true;
      }
      return (
        input.mediaTypes.every((type) => type === "audio") &&
        (input.mediaType === undefined || input.mediaType === "audio")
      );
    }
    return input.mediaType === "audio";
  }

  return ALLOWED_MAIN_WINDOW_PERMISSIONS.has(input.permission);
}

export function configureMainWindowSessionPermissions(
  session: Pick<Electron.Session, "setPermissionCheckHandler" | "setPermissionRequestHandler">,
  appOrigin: string,
  options?: {
    readonly isDisplayCaptureArmedForFrame?: (frameTreeNodeId: number | undefined) => boolean;
  },
): void {
  session.setPermissionCheckHandler((_webContents, permission, requestingOrigin, details) =>
    isAllowedMainWindowPermission({
      appOrigin,
      permission,
      requestingOrigin,
      securityOrigin: details?.securityOrigin,
      requestingUrl: details?.requestingUrl,
      isMainFrame: details?.isMainFrame,
      mediaType: details?.mediaType,
    }),
  );
  session.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const allowArmedDisplayCapture =
      details?.isMainFrame === true &&
      options?.isDisplayCaptureArmedForFrame?.(webContents?.mainFrame?.frameTreeNodeId) === true;
    callback(
      isAllowedMainWindowPermission({
        appOrigin,
        permission,
        requestingUrl: details?.requestingUrl,
        securityOrigin:
          details != null && "securityOrigin" in details ? details.securityOrigin : undefined,
        isMainFrame: details?.isMainFrame,
        mediaTypes: details != null && "mediaTypes" in details ? details.mediaTypes : undefined,
        allowArmedDisplayCapture,
      }),
    );
  });
}

function isRetryableDevelopmentRendererLoadFailure(input: {
  readonly applicationUrl: string;
  readonly errorCode: number;
  readonly isMainFrame: boolean;
  readonly validatedUrl: string;
}): boolean {
  return (
    input.isMainFrame &&
    DEVELOPMENT_RETRYABLE_LOAD_ERROR_CODES.has(input.errorCode) &&
    isSameOriginRendererNavigation({
      applicationUrl: input.applicationUrl,
      navigationUrl: input.validatedUrl,
    })
  );
}

function concealPendingQuitWindow(
  window: Pick<
    Electron.BrowserWindow,
    "isDestroyed" | "isFullScreen" | "setFullScreen" | "setOpacity"
  >,
): void {
  if (window.isDestroyed()) return;
  if (window.isFullScreen()) {
    window.setFullScreen(false);
  }
  // Linux lacks Electron window opacity; release-gated quits remain visible there.
  window.setOpacity(0);
}

function getWindowTitleBarOptions(
  shouldUseDarkColors: boolean,
  platform: NodeJS.Platform,
): WindowTitleBarOptions {
  if (platform === "darwin") {
    return {
      titleBarStyle: "hiddenInset",
      trafficLightPosition: {
        x: MACOS_TRAFFIC_LIGHT_BASE_X,
        y: MACOS_TRAFFIC_LIGHT_BASE_Y,
      },
    };
  }

  return {
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: TITLEBAR_COLOR,
      height: TITLEBAR_HEIGHT,
      symbolColor: shouldUseDarkColors ? TITLEBAR_DARK_SYMBOL_COLOR : TITLEBAR_LIGHT_SYMBOL_COLOR,
    },
  };
}

function syncWindowAppearance(
  window: Electron.BrowserWindow,
  hasTitleBarOverlay: boolean,
  shouldUseDarkColors: boolean,
  platform: NodeJS.Platform,
): Effect.Effect<void> {
  return Effect.sync(() => {
    if (window.isDestroyed()) {
      return;
    }

    window.setBackgroundColor(getInitialWindowBackgroundColor(shouldUseDarkColors));
    const { titleBarOverlay } = getWindowTitleBarOptions(shouldUseDarkColors, platform);
    if (hasTitleBarOverlay && typeof titleBarOverlay === "object") {
      window.setTitleBarOverlay(titleBarOverlay);
    }
  });
}

type RevealSubscription = (listener: () => void) => void;

function bindFirstRevealTrigger(
  subscribers: readonly RevealSubscription[],
  reveal: () => void,
): void {
  let revealed = false;
  const fire = () => {
    if (revealed) return;
    revealed = true;
    reveal();
  };
  for (const subscribe of subscribers) {
    subscribe(fire);
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopState = yield* DesktopState.DesktopState;
  const assets = yield* DesktopAssets.DesktopAssets;
  const electronMenu = yield* ElectronMenu.ElectronMenu;
  const electronShell = yield* ElectronShell.ElectronShell;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const previewManager = yield* PreviewManager.PreviewManager;
  const previewPasskeys = yield* PreviewPasskeys.PreviewPasskeys;
  const primaryPaste = yield* DesktopPrimaryPaste.DesktopPrimaryPaste;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const electronApp = yield* ElectronApp.ElectronApp;
  const rendererHistory = yield* DesktopRendererHistory.DesktopRendererHistory;
  const backendReadyRef = yield* Ref.make(false);
  let backendHasStarted = false;
  let mainClosedDuringStartup = false;
  const splashWindowRef = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
  const context = yield* Effect.context<DesktopWindowRuntimeServices>();
  const runFork = Effect.runForkWith(context);
  const runPromise = Effect.runPromiseWith(context);
  const runSync = Effect.runSyncWith(context);
  const mainWindowMutex = yield* Semaphore.make(1);
  const pendingMainReveals = new WeakMap<Electron.BrowserWindow, Effect.Effect<void>>();
  const revealMain = Effect.fn("desktop.window.revealMain")((window: Electron.BrowserWindow) =>
    Effect.suspend(() => pendingMainReveals.get(window) ?? electronWindow.reveal(window)),
  );
  let flushMainWindowBounds: Effect.Effect<void> = Effect.void;
  const appWebContentsIds = new Set<number>();
  let detachRemoteRequestHeaders: (() => void) | null = null;
  let appZoomLevel = 0;
  const popoutWindows = new WeakSet<Electron.BrowserWindow>();
  let nextRuntimeWindowNumber = 1;
  const windowIdByWindow = new WeakMap<Electron.BrowserWindow, string>();
  const windowById = new Map<string, Electron.BrowserWindow>();
  const ensureRuntimeWindowId = (window: Electron.BrowserWindow): string => {
    const existing = windowIdByWindow.get(window);
    if (existing !== undefined) {
      if (!window.isDestroyed() && !windowById.has(existing)) {
        windowById.set(existing, window);
      }
      return existing;
    }
    const id = `win-${nextRuntimeWindowNumber}`;
    nextRuntimeWindowNumber += 1;
    windowIdByWindow.set(window, id);
    if (!window.isDestroyed()) {
      windowById.set(id, window);
    }
    return id;
  };
  const openThreadsByWindow = new Map<Electron.BrowserWindow, ReadonlySet<string>>();
  const splitViewMenuStateByWindow = new Map<Electron.BrowserWindow, SplitViewMenuState>();
  const splitViewMenuStateListeners = new Set<(state: SplitViewMenuState) => void>();
  let focusedWorkbenchWindow: Electron.BrowserWindow | undefined;
  const tearOffHalo = yield* makeTearOffHaloController({ platform: environment.platform });

  const targetAppWindow = Effect.suspend(() =>
    ElectronWindow.resolveFocusedAppWindow(electronWindow),
  );

  const computeEffectiveSplitViewMenuState = Effect.gen(function* () {
    const main = yield* electronWindow.main;
    const focused =
      focusedWorkbenchWindow !== undefined && !focusedWorkbenchWindow.isDestroyed()
        ? Option.some(focusedWorkbenchWindow)
        : yield* targetAppWindow;
    const activeWindow =
      Option.isSome(focused) && !focused.value.isDestroyed() ? focused.value : undefined;
    const reported = activeWindow ? splitViewMenuStateByWindow.get(activeWindow) : undefined;
    const isSecondaryWindow =
      reported?.isSecondaryWindow ??
      (activeWindow !== undefined && Option.isSome(main) && activeWindow !== main.value);
    return {
      split: reported?.split ?? DEFAULT_SPLIT_VIEW_MENU_STATE.split,
      canSplitRight: reported?.canSplitRight ?? DEFAULT_SPLIT_VIEW_MENU_STATE.canSplitRight,
      canSplitBelow: reported?.canSplitBelow ?? DEFAULT_SPLIT_VIEW_MENU_STATE.canSplitBelow,
      moveLeft: reported?.moveLeft ?? DEFAULT_SPLIT_VIEW_MENU_STATE.moveLeft,
      moveRight: reported?.moveRight ?? DEFAULT_SPLIT_VIEW_MENU_STATE.moveRight,
      moveUp: reported?.moveUp ?? DEFAULT_SPLIT_VIEW_MENU_STATE.moveUp,
      moveDown: reported?.moveDown ?? DEFAULT_SPLIT_VIEW_MENU_STATE.moveDown,
      isSecondaryWindow,
    } satisfies SplitViewMenuState;
  });

  const notifySplitViewMenuStateListeners = Effect.gen(function* () {
    if (splitViewMenuStateListeners.size === 0) return;
    const state = yield* computeEffectiveSplitViewMenuState;
    for (const listener of splitViewMenuStateListeners) {
      listener(state);
    }
  });

  const exitMacosFullscreenSafely = Effect.fn("desktop.window.exitMacosFullscreenSafely")(
    function* (window: Electron.BrowserWindow, options?: { readonly conceal?: boolean }) {
      if (window.isDestroyed() || !window.isFullScreen()) return;
      if (environment.platform !== "darwin") {
        window.setFullScreen(false);
        return;
      }
      const leftFullscreen = yield* Deferred.make<void>();
      const onLeave = () => {
        Deferred.doneUnsafe(leftFullscreen, Exit.void);
      };
      window.once("leave-full-screen", onLeave);
      window.once("closed", onLeave);
      if (options?.conceal === true && typeof window.setOpacity === "function") {
        window.setOpacity(0);
      }
      window.setFullScreen(false);
      yield* Deferred.await(leftFullscreen).pipe(
        Effect.timeoutOption("2 seconds"),
        Effect.ensuring(
          Effect.sync(() => {
            if (typeof window.removeListener === "function") {
              window.removeListener("leave-full-screen", onLeave);
              window.removeListener("closed", onLeave);
            }
          }),
        ),
      );
    },
  );

  const closeWindowSafely = Effect.fn("desktop.window.closeWindowSafely")(function* (
    window: Electron.BrowserWindow,
  ) {
    if (window.isDestroyed()) return;
    if (environment.platform === "darwin" && window.isFullScreen()) {
      yield* exitMacosFullscreenSafely(window, { conceal: true });
    }
    if (!window.isDestroyed()) {
      window.close();
    }
  });

  const dismissConnectingSplash = Effect.gen(function* () {
    const splash = yield* Ref.getAndSet(splashWindowRef, Option.none());
    if (Option.isSome(splash) && !splash.value.isDestroyed()) {
      splash.value.close();
    }
  });

  // Electron's first-window fallback can select the unregistered connecting splash; exclude it so main creation retries.
  const withoutSplash = (window: Option.Option<Electron.BrowserWindow>) =>
    Ref.get(splashWindowRef).pipe(
      Effect.map((splash) =>
        Option.isSome(splash) && Option.isSome(window) && window.value === splash.value
          ? Option.none<Electron.BrowserWindow>()
          : window,
      ),
    );

  const currentMainWindow = electronWindow.currentMainOrFirst.pipe(Effect.flatMap(withoutSplash));

  const zoomWindow = Effect.fn("desktop.window.zoomWindow")(function* (
    anchorWindow: Electron.BrowserWindow,
    direction: MainWindowZoomDirection,
  ) {
    const nextZoomLevel =
      direction === "reset"
        ? 0
        : anchorWindow.webContents.getZoomLevel() + (direction === "in" ? 0.5 : -0.5);
    appZoomLevel = nextZoomLevel;
    const targets = new Set<Electron.BrowserWindow>(
      yield* ElectronWindow.listAppWindows(electronWindow),
    );
    if (!anchorWindow.isDestroyed()) {
      targets.add(anchorWindow);
    }
    for (const target of targets) {
      if (target.isDestroyed()) continue;
      target.webContents.setZoomLevel(nextZoomLevel);
      if (environment.platform === "darwin") syncMacosWindowButtons(target);
    }
    // App zoom propagates to guests; restore each preview's own zoom.
    yield* previewManager.reapplyZoom();
  });

  const createWindow = Effect.fn("desktop.window.createWindow")(function* (options?: {
    readonly isPrimary?: boolean;
    readonly openOptions?: OpenNewWindowOptions;
  }): Effect.fn.Return<Option.Option<Electron.BrowserWindow>, DesktopWindowError> {
    const isPrimary = options?.isPrimary !== false;
    const openOptions = options?.openOptions;
    const isPopout = !isPrimary && openOptions?.popout === true;
    if (yield* Ref.get(desktopState.quitting)) return Option.none();
    yield* previewManager.getBrowserSession();
    const baseApplicationUrl = getDesktopUrl(environment.isDevelopment);
    const applicationUrl = buildWindowApplicationUrl(baseApplicationUrl, openOptions);
    const iconPaths = yield* assets.iconPaths;
    const iconOption = getIconOption(iconPaths, environment.platform);
    const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
    const persistedSettings = yield* desktopSettings.get;
    const persistedBounds = persistedSettings.mainWindowBounds;
    const displayInfoResult = yield* Effect.sync(() => {
      try {
        const displays = Electron.screen.getAllDisplays();
        return {
          _tag: "Success" as const,
          bounds: displays.map((display) => display.bounds),
          workAreas: displays.map((display) => display.workArea ?? display.bounds),
        };
      } catch (cause) {
        return { _tag: "Failure" as const, cause };
      }
    });
    const displayInfo =
      displayInfoResult._tag === "Success"
        ? displayInfoResult
        : yield* logWindowWarning("failed to read connected displays; using defaults", {
            cause: displayInfoResult.cause,
          }).pipe(
            Effect.as({
              bounds: [] as readonly DisplayBounds[],
              workAreas: [] as readonly DisplayBounds[],
            }),
          );
    let initialBounds:
      | DesktopAppSettings.DesktopWindowBounds
      | { readonly width: number; readonly height: number };
    let restoredPersistedBounds = false;
    if (isPrimary) {
      initialBounds = resolveInitialMainWindowBounds(persistedBounds, displayInfo.bounds);
      restoredPersistedBounds = persistedBounds !== null && initialBounds === persistedBounds;
      if (
        persistedBounds !== null &&
        initialBounds === DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE
      ) {
        yield* logWindowWarning("saved main window bounds could not be restored; using defaults");
      }
    } else {
      const referenceWindow = yield* targetAppWindow;
      const referenceBounds =
        Option.isSome(referenceWindow) && !referenceWindow.value.isDestroyed()
          ? referenceWindow.value.getNormalBounds()
          : persistedBounds;
      initialBounds = resolveSecondaryWindowBounds(referenceBounds, displayInfo.workAreas, {
        popout: isPopout,
        width: openOptions?.width,
        height: openOptions?.height,
        x: openOptions?.x,
        y: openOptions?.y,
      });
    }
    const minSize = isPopout ? MIN_POPOUT_WINDOW_SIZE : DesktopAppSettings.MIN_MAIN_WINDOW_SIZE;
    if (yield* Ref.get(desktopState.quitting)) return Option.none();
    const window = yield* electronWindow.create({
      ...initialBounds,
      minWidth: minSize.width,
      minHeight: minSize.height,
      show: false,
      autoHideMenuBar: true,
      ...(environment.platform === "darwin" ? { disableAutoHideCursor: true } : {}),
      backgroundColor: getInitialWindowBackgroundColor(shouldUseDarkColors),
      ...iconOption,
      title: environment.displayName,
      ...getWindowTitleBarOptions(shouldUseDarkColors, environment.platform),
      webPreferences: {
        preload: environment.preloadPath,
        // Hidden-renderer throttling stalls first paint; re-enable it after the first reveal.
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: true,
        // Guest fullscreen propagates to the embedder; both must opt out to keep it inside the webview.
        // The app's own fullscreen elements reach OS fullscreen through syncHtmlFullscreen.
        disableHtmlFullscreenWindowResize: true,
      },
    });
    if (isPopout) {
      popoutWindows.add(window);
    }
    const runtimeWindowId = ensureRuntimeWindowId(window);
    if (yield* Ref.get(desktopState.quitting)) {
      yield* electronWindow.destroyAll;
      return Option.none();
    }

    pendingMainReveals.set(window, Effect.void);
    yield* rendererHistory.register(window.webContents, { surface: "main" });
    if (environment.platform === "darwin") {
      window.setAutoHideCursor(false);
    }
    let boundsPersistFiber: Fiber.Fiber<void, never> | undefined;
    let pendingBoundsPersistFiber: Fiber.Fiber<void, never> | undefined;
    let boundsPersistenceEnabled =
      isPrimary && (persistedBounds === null || restoredPersistedBounds);
    let lastPersistableState: {
      readonly bounds: DesktopAppSettings.DesktopWindowBounds;
      readonly isMaximized: boolean;
    } | null = null;
    const readPersistableState = () => {
      if (window.isDestroyed()) {
        return null;
      }
      // Minimized windows report stale state on some platforms (macOS: not maximized, the
      // pre-move normal frame; Windows: -32000), so they keep the state seen before minimizing.
      if (window.isMinimized()) {
        return lastPersistableState;
      }
      const isMaximized = window.isMaximized();
      const bounds =
        window.isFullScreen() || isMaximized
          ? normalBoundsOnWindowDisplay(
              window.getNormalBounds(),
              window.getBounds(),
              readDisplayBoundsOrEmpty(),
            )
          : window.getBounds();
      const persistableBounds = DesktopAppSettings.normalizeMainWindowBounds({
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.round(bounds.width),
        height: Math.round(bounds.height),
      });
      lastPersistableState =
        persistableBounds === null ? null : { bounds: persistableBounds, isMaximized };
      return lastPersistableState;
    };
    const fallbackWindowBounds = boundsPersistenceEnabled
      ? null
      : (readPersistableState()?.bounds ?? null);
    const fallbackWindowMaximized = persistedSettings.mainWindowMaximized;
    const persistCurrentBounds = (): Fiber.Fiber<void, never> | undefined => {
      if (!isPrimary || !boundsPersistenceEnabled) {
        return pendingBoundsPersistFiber;
      }
      const state = readPersistableState();
      if (state === null) {
        return pendingBoundsPersistFiber;
      }
      pendingBoundsPersistFiber = runFork(
        desktopSettings.setMainWindowBounds(state.bounds, state.isMaximized).pipe(
          Effect.asVoid,
          Effect.catch((error) =>
            logWindowWarning("failed to persist main window bounds", {
              message: error.message,
            }),
          ),
        ),
      );
      return pendingBoundsPersistFiber;
    };
    const scheduleBoundsPersist = () => {
      if (!isPrimary) return;
      const state = readPersistableState();
      if (
        !boundsPersistenceEnabled &&
        (state === null ||
          (fallbackWindowBounds !== null &&
            windowBoundsEqual(state.bounds, fallbackWindowBounds) &&
            state.isMaximized === fallbackWindowMaximized))
      ) {
        return;
      }
      boundsPersistenceEnabled = true;
      if (boundsPersistFiber !== undefined) {
        const fiber = boundsPersistFiber;
        boundsPersistFiber = undefined;
        runFork(Fiber.interrupt(fiber));
      }
      boundsPersistFiber = runFork(
        Effect.sleep(MAIN_WINDOW_BOUNDS_PERSIST_DEBOUNCE_MS).pipe(
          Effect.andThen(
            Effect.sync(() => {
              boundsPersistFiber = undefined;
              void persistCurrentBounds();
            }),
          ),
        ),
      );
    };
    const clearBoundsPersist = () => {
      if (boundsPersistFiber === undefined) {
        return;
      }
      const fiber = boundsPersistFiber;
      boundsPersistFiber = undefined;
      runFork(Fiber.interrupt(fiber));
    };
    const flushBoundsPersist = Effect.sync(() => {
      clearBoundsPersist();
      return persistCurrentBounds();
    }).pipe(
      Effect.flatMap((fiber) =>
        fiber === undefined ? Effect.void : Fiber.join(fiber).pipe(Effect.asVoid),
      ),
    );
    if (isPrimary) {
      flushMainWindowBounds = flushBoundsPersist;
      yield* previewManager.setMainWindow(window);
    }
    if (yield* Ref.get(desktopState.quitting)) {
      yield* electronWindow.destroyAll;
      return Option.none();
    }
    window.webContents.on("will-attach-webview", (event, webPreferences, params) => {
      if (
        typeof params.partition !== "string" ||
        !previewManager.isBrowserPartition(params.partition)
      ) {
        event.preventDefault();
        return;
      }
      // The guest always runs the app's own preload, whatever the element asked for.
      webPreferences.preload = environment.previewPickPreloadPath;
      webPreferences.sandbox = true;
      webPreferences.nodeIntegration = false;
      webPreferences.nodeIntegrationInSubFrames = false;
      webPreferences.contextIsolation = true;
      webPreferences.disableHtmlFullscreenWindowResize = true;
      // Default mode keys zoom by host across the partition and resets it to app zoom on every
      // cross-document commit; isolated keeps each tab's zoom on its own frame across navigations.
      webPreferences.zoomMode = "isolated";
      if (previewPasskeys.bridgeEnabled) {
        webPreferences.additionalArguments = [
          ...(webPreferences.additionalArguments ?? []),
          PASSKEY_BRIDGE_ARGUMENT,
        ];
      }
      if (!primaryPaste.enabled) {
        webPreferences.additionalArguments = [
          ...(webPreferences.additionalArguments ?? []),
          PRIMARY_PASTE_DISABLED_ARGUMENT,
        ];
      }
    });

    const contextMenuContents = new WeakSet<Electron.WebContents>();
    const installContextMenu = (
      ownerWindow: Electron.BrowserWindow,
      contents: Electron.WebContents,
      isBrowserContents = false,
    ): void => {
      if (contextMenuContents.has(contents)) return;
      contextMenuContents.add(contents);
      contents.on("context-menu", (event, params) => {
        event.preventDefault();
        if (contents.isDestroyed() || ownerWindow.isDestroyed()) return;
        // Right-clicking a guest may leave native editing roles targeting the host renderer.
        contents.focus();

        const menuTemplate: Electron.MenuItemConstructorOptions[] = [];

        if (isBrowserContents) {
          menuTemplate.push(
            {
              label: m(msg("Reload")),
              click: () => {
                if (!contents.isDestroyed()) contents.reload();
              },
            },
            { type: "separator" },
          );
        }

        if (params.misspelledWord) {
          for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
            menuTemplate.push({
              label: suggestion,
              click: () => {
                if (!contents.isDestroyed()) contents.replaceMisspelling(suggestion);
              },
            });
          }
          if (params.dictionarySuggestions.length === 0) {
            menuTemplate.push({ label: m(msg("No suggestions")), enabled: false });
          }
          menuTemplate.push({ type: "separator" });
        }

        if (Option.isSome(ElectronShell.parseSafeExternalUrl(params.linkURL))) {
          menuTemplate.push(
            {
              label: m(msg("Copy Link")),
              click: () => {
                void runPromise(electronShell.copyText(params.linkURL));
              },
            },
            { type: "separator" },
          );
        }

        const mailtoAddress = parseMailtoAddress(params.linkURL);
        if (Option.isSome(mailtoAddress)) {
          menuTemplate.push(
            {
              label: m(msg("Copy Email Address")),
              click: () => {
                void runPromise(electronShell.copyText(mailtoAddress.value));
              },
            },
            { type: "separator" },
          );
        }

        if (params.mediaType === "image") {
          menuTemplate.push({
            label: m(msg("Copy Image")),
            click: () => {
              void runPromise(
                Effect.tryPromise({
                  try: () => copyContextMenuImage(contents, params),
                  catch: (cause) => new ContextMenuImageCopyError({ cause }),
                }).pipe(Effect.catch(() => logWindowWarning("failed to copy context-menu image"))),
              );
            },
          });
          menuTemplate.push({ type: "separator" });
        }

        menuTemplate.push(
          {
            role: "cut",
            label: m(msg({ context: "Edit menu item" })`Cut`),
            enabled: params.editFlags.canCut,
          },
          {
            role: "copy",
            label: m(msg({ context: "Edit menu item" })`Copy`),
            enabled: params.editFlags.canCopy,
          },
          {
            role: "paste",
            label: m(msg({ context: "Edit menu item" })`Paste`),
            enabled: params.editFlags.canPaste,
          },
          {
            role: "selectAll",
            label: m(msg({ context: "Edit menu item" })`Select All`),
            enabled: params.editFlags.canSelectAll,
          },
        );

        void runPromise(
          electronMenu.popupTemplate({
            window: ownerWindow,
            template: menuTemplate,
            ...(params.frame ? { frame: params.frame } : {}),
            source: Option.some(params.menuSourceType),
          }),
        );
      });
      contents.on("did-create-window", (popup) => {
        installContextMenu(popup, popup.webContents, isBrowserContents);
      });
    };
    installContextMenu(window, window.webContents);
    window.webContents.on("did-attach-webview", (_event, contents) => {
      installContextMenu(window, contents, true);
      void runPromise(previewManager.prepareWebview(contents));
    });

    // Popups from every frame in this window arrive here without a caller, so only web links
    // pass. The app opens editors and other applications over IPC.
    window.webContents.setWindowOpenHandler(({ url }) => {
      if (Option.isSome(ElectronShell.parseWebExternalUrl(url))) {
        void runPromise(electronShell.openExternal(url));
      }
      return { action: "deny" };
    });
    configureMainWindowSessionPermissions(
      window.webContents.session,
      getDesktopOrigin(environment.isDevelopment),
      {
        isDisplayCaptureArmedForFrame: previewManager.isDisplayCaptureArmedForFrame,
      },
    );
    // macOS's native checker follows the system languages; elsewhere Chromium keeps en-US.
    if (environment.platform !== "darwin") {
      const session = window.webContents.session;
      const spellCheckerLanguages = resolveSpellCheckerLanguages(
        session.getSpellCheckerLanguages(),
        yield* electronApp.preferredSystemLanguages,
        session.availableSpellCheckerLanguages,
      );
      if (spellCheckerLanguages) session.setSpellCheckerLanguages(spellCheckerLanguages);
    }
    window.webContents.on("will-navigate", (event, url) => {
      if (
        isSameOriginRendererNavigation({
          applicationUrl,
          navigationUrl: url,
        })
      ) {
        return;
      }

      event.preventDefault();
      if (Option.isSome(ElectronShell.parseSafeExternalUrl(url))) {
        void runPromise(electronShell.openExternal(url));
      }
    });

    const quitShortcutHandler = makeQuitShortcutHandler({
      platform: environment.platform,
      getMode: () =>
        runPromise(
          Effect.map(
            clientSettings.get,
            Option.match({
              onNone: () => DEFAULT_CLIENT_SETTINGS.confirmQuit,
              onSome: (settings) => settings.confirmQuit,
            }),
          ),
        ),
      notify: (hint) => {
        if (!window.isDestroyed()) {
          window.webContents.send(QUIT_SHORTCUT_CHANNEL, hint);
        }
      },
      // Hold focus until shortcut release so remaining repeats cannot reach the next app.
      concealWindow: () => concealPendingQuitWindow(window),
      quit: () => {
        void runPromise(electronApp.quit);
      },
    });
    window.webContents.on("before-input-event", (event, input) => {
      quitShortcutHandler(event, input);
      if (window.isDestroyed()) return;
      // Bare Cmd/Ctrl+W reaches the renderer for terminal/panel close; chords like Ctrl+Cmd+W or Cmd+Shift+W reach the menu.
      const isBareCloseChord =
        (environment.platform === "darwin"
          ? input.meta && !input.control
          : input.control && !input.meta) &&
        !input.alt &&
        !input.shift &&
        input.key.toLowerCase() === "w";
      window.webContents.setIgnoreMenuShortcuts(isBareCloseChord);
      // A held Cmd/Ctrl+W closes one tab or terminal, not each one behind it.
      if (input.type !== "keyDown" || !input.isAutoRepeat) return;
      if (isBareCloseChord) {
        event.preventDefault();
      }
    });
    window.webContents.on("input-event", (_event, input) => {
      if (window.isDestroyed()) return;
      if (input.type === "gestureScrollBegin") {
        window.webContents.send(TRACKPAD_SCROLL_BEGIN_CHANNEL);
      } else if (input.type === "gestureScrollEnd") {
        window.webContents.send(TRACKPAD_SCROLL_END_CHANNEL);
      }
    });
    // Ctrl+wheel bypasses menus; guest contents emit their own zoom-changed event.
    window.webContents.on("zoom-changed", (_event, direction) => {
      if (window.isDestroyed()) return;
      runFork(zoomWindow(window, direction));
    });

    // The renderer titles the window after the open thread; only a blank title
    // falls back to the app name.
    window.on("page-title-updated", (event, title) => {
      if (title.trim() !== "") return;
      event.preventDefault();
      window.setTitle(environment.displayName);
    });
    window.on("focus", () => {
      focusedWorkbenchWindow = window;
      runFork(notifySplitViewMenuStateListeners);
    });
    if (isPrimary) {
      window.on("resize", scheduleBoundsPersist);
      window.on("move", scheduleBoundsPersist);
      window.on("maximize", scheduleBoundsPersist);
      window.on("unmaximize", scheduleBoundsPersist);
      window.on("close", () => {
        runFork(flushBoundsPersist);
      });
    }

    if (environment.platform === "darwin") {
      // Mouse drivers can deliver Back/Forward as macOS swipe gestures instead of buttons.
      window.on("swipe", (_event, direction) => {
        const history = window.webContents.navigationHistory;
        if (direction === "left" && history.canGoBack()) history.goBack();
        else if (direction === "right" && history.canGoForward()) history.goForward();
      });
      window.on("enter-full-screen", () => {
        window.webContents.send(WINDOW_FULLSCREEN_STATE_CHANNEL, true);
      });
      window.on("leave-full-screen", () => {
        syncMacosWindowButtons(window);
        window.webContents.send(WINDOW_FULLSCREEN_STATE_CHANNEL, false);
      });
    }

    let developmentLoadRetryIndex = 0;
    let developmentLoadRetryFiber: Fiber.Fiber<void, never> | undefined;
    let rendererRecoveryTimestamps: number[] = [];
    const clearDevelopmentLoadRetry = () => {
      if (developmentLoadRetryFiber === undefined) {
        return;
      }
      const retryFiber = developmentLoadRetryFiber;
      developmentLoadRetryFiber = undefined;
      runFork(Fiber.interrupt(retryFiber));
    };
    const loadApplication = () => {
      if (window.isDestroyed()) {
        return;
      }
      void window.loadURL(applicationUrl).catch(() => undefined);
    };
    const scheduleDevelopmentLoadRetry = () => {
      if (developmentLoadRetryFiber !== undefined || window.isDestroyed()) {
        return undefined;
      }

      const retryIndex = Math.min(
        developmentLoadRetryIndex,
        DEVELOPMENT_LOAD_RETRY_DELAYS_MS.length - 1,
      );
      const retryInMs = DEVELOPMENT_LOAD_RETRY_DELAYS_MS[retryIndex] ?? 2_000;
      developmentLoadRetryIndex += 1;
      developmentLoadRetryFiber = runFork(
        Effect.sleep(retryInMs).pipe(
          Effect.andThen(
            Effect.sync(() => {
              developmentLoadRetryFiber = undefined;
              if (!window.isDestroyed()) {
                loadApplication();
              }
            }),
          ),
        ),
      );
      return retryInMs;
    };

    window.webContents.on("did-finish-load", () => {
      if (
        environment.isDevelopment &&
        !isSameOriginRendererNavigation({
          applicationUrl,
          navigationUrl: window.webContents.getURL(),
        })
      ) {
        return;
      }
      clearDevelopmentLoadRetry();
      developmentLoadRetryIndex = 0;
      if (appZoomLevel !== 0 && window.webContents.getZoomLevel() !== appZoomLevel) {
        window.webContents.setZoomLevel(appZoomLevel);
      }
      if (environment.platform === "darwin") syncMacosWindowButtons(window);
    });
    window.webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) {
          return;
        }
        const retryInMs =
          environment.isDevelopment &&
          isRetryableDevelopmentRendererLoadFailure({
            applicationUrl,
            errorCode,
            isMainFrame,
            validatedUrl: validatedURL,
          })
            ? scheduleDevelopmentLoadRetry()
            : undefined;
        void runPromise(
          logWindowWarning("main window failed to load", {
            errorCode,
            errorDescription,
            url: validatedURL,
            ...(retryInMs === undefined ? {} : { retryInMs }),
          }),
        );
      },
    );
    window.webContents.on("render-process-gone", (_event, details) => {
      const recoverable =
        details.reason === "crashed" ||
        details.reason === "oom" ||
        details.reason === "killed" ||
        details.reason === "abnormal-exit";

      runFork(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          rendererRecoveryTimestamps = rendererRecoveryTimestamps.filter(
            (timestamp) => now - timestamp < RENDERER_RECOVERY_WINDOW_MS,
          );
          const shouldRecover = recoverable && !window.isDestroyed();
          // Past the budget, wait for the oldest attempt to leave the window instead of
          // giving up, so a crash loop backs off but never leaves the window blank.
          const oldestAttempt =
            rendererRecoveryTimestamps.length >= RENDERER_RECOVERY_MAX_ATTEMPTS
              ? rendererRecoveryTimestamps[
                  rendererRecoveryTimestamps.length - RENDERER_RECOVERY_MAX_ATTEMPTS
                ]
              : undefined;
          const reloadInMs =
            oldestAttempt === undefined
              ? RENDERER_RECOVERY_RELOAD_DELAY_MS
              : Math.max(
                  RENDERER_RECOVERY_RELOAD_DELAY_MS,
                  oldestAttempt + RENDERER_RECOVERY_WINDOW_MS - now,
                );
          yield* logWindowWarning("main window render process gone", {
            reason: details.reason,
            exitCode: details.exitCode,
            recovering: shouldRecover,
            ...(shouldRecover ? { reloadInMs } : {}),
          });
          if (!shouldRecover) {
            return;
          }
          rendererRecoveryTimestamps.push(now + reloadInMs);
          yield* Effect.sleep(reloadInMs);
          if (!window.isDestroyed()) {
            loadApplication();
          }
        }),
      );
    });

    const revealSubscribers: RevealSubscription[] = [(fire) => window.once("ready-to-show", fire)];
    if (environment.platform === "linux") {
      revealSubscribers.push((fire) => window.webContents.once("did-finish-load", fire));
    }
    let rendererReady = false;
    let firstRevealComplete = false;
    const revealWhenReady = Effect.gen(function* () {
      if (
        !rendererReady ||
        firstRevealComplete ||
        window.isDestroyed() ||
        (yield* Ref.get(desktopState.quitting))
      )
        return;
      firstRevealComplete = true;
      pendingMainReveals.delete(window);
      window.webContents.setBackgroundThrottling(true);
      if (isPrimary && persistedSettings.mainWindowMaximized) window.maximize();
      yield* electronWindow.reveal(window);
      if (isPrimary) {
        yield* dismissConnectingSplash;
      }
    });
    pendingMainReveals.set(window, revealWhenReady);
    bindFirstRevealTrigger(revealSubscribers, () => {
      rendererReady = true;
      void runPromise(revealWhenReady);
    });

    // Desktop IPC answers registered workbench windows, so register before the renderer can call in.
    const existingMain = yield* electronWindow.main;
    if (isPrimary || Option.isNone(existingMain)) {
      yield* electronWindow.setMain(window);
      if (!isPrimary) {
        yield* previewManager.setMainWindow(window);
      }
    } else {
      yield* ElectronWindow.registerAppWindowIfSupported(electronWindow, window);
    }
    const webContentsId = window.webContents.id;
    appWebContentsIds.add(webContentsId);
    if (detachRemoteRequestHeaders === null) {
      detachRemoteRequestHeaders = installMainWindowRemoteRequestHeaderPolicy(
        window.webContents.session,
        {
          desktopOrigin: getDesktopOrigin(environment.isDevelopment),
          matchesWebContentsId: (id) => appWebContentsIds.has(id),
          clerkFrontendApiHostname: DesktopClerk.desktopClerkFrontendApiHostname,
          devServerOrigin: Option.getOrUndefined(
            Option.map(environment.devServerUrl, (url) => url.origin),
          ),
          isDevelopment: environment.isDevelopment,
        },
      );
    }
    loadApplication();
    if (isPrimary && environment.isDevelopment) {
      window.webContents.openDevTools({ mode: "detach" });
    }

    window.on("closed", () => {
      if (isPrimary && !backendHasStarted) mainClosedDuringStartup = true;
      clearDevelopmentLoadRetry();
      clearBoundsPersist();
      windowById.delete(runtimeWindowId);
      paneTransferCoordinator.handleWindowClosed(runtimeWindowId);
      openThreadsByWindow.delete(window);
      splitViewMenuStateByWindow.delete(window);
      if (focusedWorkbenchWindow === window) {
        focusedWorkbenchWindow = undefined;
      }
      appWebContentsIds.delete(webContentsId);
      if (appWebContentsIds.size === 0 && detachRemoteRequestHeaders !== null) {
        const detach = detachRemoteRequestHeaders;
        detachRemoteRequestHeaders = null;
        detach();
      }
      void runPromise(
        Effect.gen(function* () {
          const previousMain = yield* electronWindow.main;
          if (isPrimary || (Option.isSome(previousMain) && previousMain.value === window)) {
            yield* electronWindow.clearMain(Option.some(window));
          } else {
            yield* ElectronWindow.unregisterAppWindowIfSupported(electronWindow, window);
          }
          const promotedMain = yield* electronWindow.main;
          if (
            Option.isSome(promotedMain) &&
            promotedMain.value !== window &&
            !promotedMain.value.isDestroyed()
          ) {
            yield* previewManager.setMainWindow(promotedMain.value).pipe(Effect.ignore);
          }
          yield* notifySplitViewMenuStateListeners;
        }),
      );
    });

    return Option.some(window);
  });

  const createMain = Effect.gen(function* () {
    const window = yield* createWindow({ isPrimary: true });
    if (Option.isSome(window)) {
      mainClosedDuringStartup = false;
      yield* logWindowInfo("main window created");
    }
    return window;
  }).pipe(Effect.withSpan("desktop.window.createMain"));

  const findOtherLiveWindowWithThread = (
    threadKey: string,
    callerWindow: Electron.BrowserWindow | undefined,
  ): Option.Option<Electron.BrowserWindow> => {
    for (const [candidate, threadKeys] of openThreadsByWindow) {
      if (candidate.isDestroyed()) {
        openThreadsByWindow.delete(candidate);
        continue;
      }
      if (candidate === callerWindow) {
        continue;
      }
      if (threadKeys.has(threadKey)) {
        return Option.some(candidate);
      }
    }
    return Option.none();
  };

  const openNewWindow = Effect.fn("desktop.window.openNewWindow")(function* (
    options?: OpenNewWindowOptions,
    callerWindow?: Electron.BrowserWindow,
  ) {
    const requestedThreadKey = options?.threadKey?.trim();
    if (requestedThreadKey && requestedThreadKey.length > 0) {
      const existing = findOtherLiveWindowWithThread(requestedThreadKey, callerWindow);
      if (Option.isSome(existing)) {
        yield* revealMain(existing.value);
        yield* logWindowInfo("focused existing workbench window for thread", {
          threadKey: requestedThreadKey,
        });
        return {
          window: existing.value,
          focusedExisting: true,
        } satisfies OpenNewWindowOutcome;
      }
    }
    const hasMain = Option.isSome(yield* electronWindow.main);
    const created = yield* createWindow({
      isPrimary: !hasMain,
      ...(options !== undefined ? { openOptions: options } : {}),
    });
    const window = yield* requireWindow(created);
    if (requestedThreadKey && requestedThreadKey.length > 0) {
      openThreadsByWindow.set(window, new Set([requestedThreadKey]));
    }
    yield* logWindowInfo("secondary workbench window created", {
      hasPath: (options?.routePath ?? options?.path) !== undefined,
      collapseSidebar:
        (options?.sidebarCollapsed ?? options?.collapseSidebar ?? options?.popout) === true,
      popout: options?.popout === true,
    });
    return {
      window,
      focusedExisting: false,
    } satisfies OpenNewWindowOutcome;
  });

  const paneTransferCoordinator = createPaneTransferCoordinator<Electron.BrowserWindow>({
    getWindowId: ensureRuntimeWindowId,
    getWindowById: (id) => {
      const candidate = windowById.get(id);
      if (!candidate || candidate.isDestroyed()) {
        windowById.delete(id);
        return undefined;
      }
      return candidate;
    },
    listLiveWindows: () => [...windowById.values()].filter((candidate) => !candidate.isDestroyed()),
    getMainWindow: () => {
      const main = runSync(electronWindow.main.pipe(Effect.orElseSucceed(() => Option.none())));
      return Option.isSome(main) && !main.value.isDestroyed() ? main.value : undefined;
    },
    isPopoutWindow: (window) => popoutWindows.has(window),
    findOtherWindowWithThread: (threadKey, excludeWindow) =>
      Option.getOrUndefined(findOtherLiveWindowWithThread(threadKey, excludeWindow)),
    createTargetWindow: async ({ isPrimary, openOptions }) => {
      const created = await runPromise(
        createWindow({ isPrimary, openOptions }).pipe(
          Effect.catch((error) =>
            logWindowWarning("failed to create target window for pane transfer", {
              message: error.message,
            }).pipe(Effect.as(Option.none<Electron.BrowserWindow>())),
          ),
        ),
      );
      return Option.getOrUndefined(created);
    },
    revealWindow: async (window) => {
      if (!window.isDestroyed()) {
        await runPromise(revealMain(window).pipe(Effect.ignoreCause));
      }
    },
    closeWindowSafely: async (window) => {
      if (!window.isDestroyed()) {
        await runPromise(closeWindowSafely(window).pipe(Effect.ignoreCause));
      }
    },
    sendReceive: (window, payload) => {
      if (window.isDestroyed()) return;
      const send = () => {
        if (!window.isDestroyed()) {
          window.webContents.send(PANE_TRANSFER_RECEIVE_CHANNEL, payload);
        }
      };
      if (window.webContents.isLoadingMainFrame()) {
        window.webContents.once("did-finish-load", send);
      } else {
        send();
      }
    },
    sendRollback: (window, payload) => {
      if (!window.isDestroyed()) {
        window.webContents.send(PANE_TRANSFER_ROLLBACK_CHANNEL, payload);
      }
    },
    markThreadOpenInWindow: (window, threadKey) => {
      if (window.isDestroyed()) return;
      const trimmed = threadKey.trim();
      if (trimmed.length === 0) return;
      const next = new Set(openThreadsByWindow.get(window) ?? []);
      next.add(trimmed);
      openThreadsByWindow.set(window, next);
    },
    now: () => runSync(Clock.currentTimeMillis),
    scheduleTimeout: (ms, onTimeout) => {
      const fiber = runFork(Effect.sleep(ms).pipe(Effect.andThen(Effect.sync(onTimeout))));
      return () => {
        void runFork(Fiber.interrupt(fiber));
      };
    },
    onTargetWindowUnavailable: (window, onUnavailable) => {
      const onClosed = () => onUnavailable();
      const onGone = () => onUnavailable();
      window.once("closed", onClosed);
      window.webContents.once("render-process-gone", onGone);
      return () => {
        window.removeListener("closed", onClosed);
        if (!window.isDestroyed()) {
          window.webContents.removeListener("render-process-gone", onGone);
        }
      };
    },
  });

  yield* Effect.addFinalizer(() => Effect.sync(() => paneTransferCoordinator.dispose()));

  const ensureMain = Effect.gen(function* () {
    if (yield* Ref.get(desktopState.quitting)) return Option.none<Electron.BrowserWindow>();
    const existingWindow = yield* electronWindow.main;
    if (Option.isSome(existingWindow)) {
      return existingWindow;
    }
    return yield* createMain;
  }).pipe(mainWindowMutex.withPermits(1), Effect.withSpan("desktop.window.ensureMain"));

  const requireWindow = (window: Option.Option<Electron.BrowserWindow>) =>
    Option.match(window, {
      onNone: () => Effect.interrupt,
      onSome: Effect.succeed,
    });

  const revealOrCreateMain = Effect.gen(function* () {
    const window = yield* ensureMain.pipe(Effect.flatMap(requireWindow));
    yield* revealMain(window);
    return window;
  }).pipe(Effect.withSpan("desktop.window.revealOrCreateMain"));

  const waitingForBackend = Effect.gen(function* () {
    if (yield* Ref.get(backendReadyRef)) return false;
    return (yield* desktopSettings.get).localEnvironmentEnabled;
  });

  const createMainIfBackendReady = Effect.gen(function* () {
    if (yield* Ref.get(desktopState.quitting)) return;
    if (yield* waitingForBackend) return;
    yield* ensureMain;
  }).pipe(Effect.withSpan("desktop.window.createMainIfBackendReady"));

  const showConnectingSplash = Effect.gen(function* () {
    if (yield* Ref.get(desktopState.quitting)) return;
    const existingSplash = yield* Ref.get(splashWindowRef);
    if (Option.isSome(existingSplash)) return;
    const existingWindow = yield* electronWindow.currentMainOrFirst;
    if (Option.isSome(existingWindow)) return;

    const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
    if (yield* Ref.get(desktopState.quitting)) return;
    const splash = yield* electronWindow.create({
      width: 360,
      height: 220,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      frame: false,
      center: true,
      show: false,
      skipTaskbar: false,
      backgroundColor: getInitialWindowBackgroundColor(shouldUseDarkColors),
      title: environment.displayName,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    if (yield* Ref.get(desktopState.quitting)) {
      yield* electronWindow.destroyAll;
      return;
    }
    yield* rendererHistory.register(splash.webContents, { surface: "splash" });
    yield* Ref.set(splashWindowRef, Option.some(splash));
    let renderedUrl: string | undefined;
    const progressFiber = runFork(
      Effect.gen(function* () {
        if (splash.isDestroyed() || (yield* Ref.get(desktopState.quitting))) return;
        const progress = yield* Ref.get(desktopState.databaseMigrationProgress);
        const url = buildConnectingSplashDataUrl(shouldUseDarkColors, progress);
        if (url === renderedUrl) return;
        const loaded = yield* Effect.promise(() =>
          splash.loadURL(url).then(
            () => true,
            () => false,
          ),
        );
        if (loaded) renderedUrl = url;
      }).pipe(Effect.repeat(Schedule.spaced("1 second"))),
    );
    splash.once("closed", () => {
      runFork(
        Fiber.interrupt(progressFiber).pipe(
          Effect.andThen(Ref.set(splashWindowRef, Option.none())),
        ),
      );
    });
    splash.once("ready-to-show", () => {
      if (!splash.isDestroyed()) {
        splash.show();
      }
    });
    yield* logWindowInfo("connecting splash shown");
  }).pipe(
    Effect.catch((error) =>
      logWindowWarning("failed to show connecting splash", { message: error.message }),
    ),
    Effect.withSpan("desktop.window.showConnectingSplash"),
  );

  const dispatchRendererEvent = Effect.fn("desktop.window.dispatchRendererEvent")(function* (
    channel: string,
    payload: unknown,
    { reveal = true }: { readonly reveal?: boolean } = {},
  ) {
    if (yield* Ref.get(desktopState.quitting)) return;
    // Only registered app renderers load the preload that listens on these channels.
    const existingWindow = yield* targetAppWindow;
    if (Option.isNone(existingWindow) && (!reveal || (yield* waitingForBackend))) return;
    const window = Option.isSome(existingWindow) ? existingWindow : yield* ensureMain;
    if (Option.isNone(window) || window.value.isDestroyed()) return;
    const targetWindow = window.value;
    const send = Effect.sync(() => {
      if (!targetWindow.isDestroyed()) targetWindow.webContents.send(channel, payload);
    });
    // Send before best-effort reveal; another process may refuse to yield foreground focus.
    const dispatch = reveal
      ? send.pipe(Effect.andThen(revealMain(targetWindow).pipe(Effect.ignoreCause)))
      : send;
    if (targetWindow.webContents.isLoadingMainFrame()) {
      targetWindow.webContents.once("did-finish-load", () => void runPromise(dispatch));
      return;
    }
    yield* dispatch;
  });

  return DesktopWindow.of({
    createMain: createMain.pipe(Effect.flatMap(requireWindow)),
    ensureMain: ensureMain.pipe(Effect.flatMap(requireWindow)),
    revealOrCreateMain,
    openNewWindow,
    prepareCaptureReveal: Effect.gen(function* () {
      const existingWindow = yield* currentMainWindow;
      if (Option.isSome(existingWindow) && !pendingMainReveals.has(existingWindow.value)) {
        yield* electronWindow.prepareReveal(existingWindow.value);
      }
    }),
    activate: Effect.gen(function* () {
      if (yield* Ref.get(desktopState.quitting)) return;
      const existingWindow = yield* currentMainWindow;
      if (Option.isSome(existingWindow)) {
        yield* revealMain(existingWindow.value);
        return;
      }
      if (mainClosedDuringStartup) {
        yield* ensureMain;
        return;
      }
      const backendReady = yield* Ref.get(backendReadyRef);
      if (!backendReady) {
        const splash = yield* Ref.get(splashWindowRef);
        if (Option.isSome(splash)) {
          yield* electronWindow.reveal(splash.value);
          return;
        }
      }
      yield* createMainIfBackendReady;
    }).pipe(Effect.withSpan("desktop.window.activate")),
    createMainIfBackendReady,
    showConnectingSplash,
    handleBackendReady: Effect.fn("desktop.window.handleBackendReady")(function* (httpBaseUrl) {
      backendHasStarted = true;
      yield* Ref.set(backendReadyRef, true);
      yield* logWindowInfo("backend ready", { source: "http", url: httpBaseUrl.href });
      if (!mainClosedDuringStartup) yield* createMainIfBackendReady;
    }),
    handleBackendNotReady: Ref.set(backendReadyRef, false).pipe(
      Effect.withSpan("desktop.window.handleBackendNotReady"),
    ),
    flushMainWindowBounds: Effect.suspend(() => flushMainWindowBounds).pipe(
      Effect.withSpan("desktop.window.flushMainWindowBounds"),
    ),
    dispatchMenuAction: Effect.fn("desktop.window.dispatchMenuAction")(function* (action, options) {
      yield* Effect.annotateCurrentSpan({ action });
      yield* dispatchRendererEvent(MENU_ACTION_CHANNEL, action, options);
    }),
    dispatchSplitViewCommand: Effect.fn("desktop.window.dispatchSplitViewCommand")(
      function* (command) {
        yield* Effect.annotateCurrentSpan({ command });
        yield* dispatchRendererEvent(SPLIT_VIEW_COMMAND_CHANNEL, command, { reveal: true });
      },
    ),
    dispatchSnapShotEvent: Effect.fn("desktop.window.dispatchSnapShotEvent")(function* (event) {
      yield* Effect.annotateCurrentSpan({
        event: event.type,
        captureId: "id" in event ? (event.id ?? null) : null,
      });
      yield* dispatchRendererEvent(SNAP_SHOT_EVENT_CHANNEL, event, {
        reveal: event.type === "started",
      });
    }),
    zoomMain: Effect.fn("desktop.window.zoomMain")(function* (direction) {
      yield* Effect.annotateCurrentSpan({ direction });
      const window = yield* targetAppWindow;
      if (Option.isNone(window) || window.value.isDestroyed()) {
        return;
      }
      yield* zoomWindow(window.value, direction);
    }),
    runMainContentsCommand: Effect.fn("desktop.window.runMainContentsCommand")(function* (command) {
      yield* Effect.annotateCurrentSpan({ command });
      // A focused OAuth popup must not receive the app's Reload command.
      const window = yield* targetAppWindow;
      if (Option.isNone(window) || window.value.isDestroyed()) return;
      const webContents = window.value.webContents;
      if (command === "reload") webContents.reload();
      else if (command === "forceReload") webContents.reloadIgnoringCache();
      else webContents.toggleDevTools();
    }),
    syncAppearance: Effect.gen(function* () {
      const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
      yield* electronWindow.syncAllAppearance((window, { titleBarOverlay }) =>
        syncWindowAppearance(window, titleBarOverlay, shouldUseDarkColors, environment.platform),
      );
    }).pipe(Effect.withSpan("desktop.window.syncAppearance")),
    reportOpenThreads: Effect.fn("desktop.window.reportOpenThreads")(function (window, threadKeys) {
      return Effect.sync(() => {
        if (window.isDestroyed()) {
          openThreadsByWindow.delete(window);
          return;
        }
        const normalized = new Set<string>();
        for (const key of threadKeys) {
          const trimmed = key.trim();
          if (trimmed.length > 0) {
            normalized.add(trimmed);
          }
        }
        openThreadsByWindow.set(window, normalized);
      });
    }),
    reportSplitViewMenuState: Effect.fn("desktop.window.reportSplitViewMenuState")(
      function* (window, state) {
        if (window.isDestroyed()) {
          splitViewMenuStateByWindow.delete(window);
        } else {
          splitViewMenuStateByWindow.set(window, state);
        }
        yield* notifySplitViewMenuStateListeners;
      },
    ),
    getEffectiveSplitViewMenuState: computeEffectiveSplitViewMenuState,
    onSplitViewMenuStateChange: Effect.fn("desktop.window.onSplitViewMenuStateChange")(
      function (listener) {
        return Effect.sync(() => {
          splitViewMenuStateListeners.add(listener);
          return () => {
            splitViewMenuStateListeners.delete(listener);
          };
        });
      },
    ),
    dockToMainWindow: Effect.fn("desktop.window.dockToMainWindow")(
      function* (callerWindow, options) {
        if (yield* Ref.get(desktopState.quitting)) return;
        const main = yield* electronWindow.main;
        let targetMain: Electron.BrowserWindow | undefined;
        if (Option.isSome(main) && !main.value.isDestroyed() && main.value !== callerWindow) {
          targetMain = main.value;
        } else {
          const allAppWindows = yield* ElectronWindow.listAppWindows(electronWindow);
          targetMain = allAppWindows.find(
            (candidate) => candidate !== callerWindow && !candidate.isDestroyed(),
          );
        }
        if (targetMain === undefined) {
          const createdMain = yield* createWindow({
            isPrimary: true,
            openOptions: {
              routePath: options.routePath,
              ...(options.threadKey !== undefined ? { threadKey: options.threadKey } : {}),
            },
          }).pipe(
            Effect.catch((error) =>
              logWindowWarning("failed to create primary window when docking popout", {
                message: error.message,
              }).pipe(Effect.as(Option.none<Electron.BrowserWindow>())),
            ),
          );
          if (Option.isNone(createdMain) || createdMain.value.isDestroyed()) {
            return;
          }
          const trimmedThreadKey = options.threadKey?.trim();
          if (trimmedThreadKey && trimmedThreadKey.length > 0) {
            openThreadsByWindow.set(createdMain.value, new Set([trimmedThreadKey]));
          }
          yield* revealMain(createdMain.value);
          yield* closeWindowSafely(callerWindow);
          return;
        }
        const payload: DockToMainWindowOptions = {
          routePath: options.routePath,
          ...(options.threadKey !== undefined ? { threadKey: options.threadKey } : {}),
        };
        const sendDockPayload = () => {
          if (!targetMain.isDestroyed()) {
            targetMain.webContents.send(DOCK_THREAD_FROM_POPOUT_CHANNEL, payload);
          }
        };
        if (targetMain.webContents.isLoadingMainFrame()) {
          targetMain.webContents.once("did-finish-load", sendDockPayload);
        } else {
          sendDockPayload();
        }
        yield* revealMain(targetMain);
        yield* closeWindowSafely(callerWindow);
      },
    ),
    getWindowIdentity: Effect.fn("desktop.window.getWindowIdentity")(function* (window) {
      const main = yield* electronWindow.main;
      const windowId = ensureRuntimeWindowId(window);
      const isPopout = popoutWindows.has(window);
      const isPrimary = !isPopout && Option.isSome(main) && main.value === window;
      return {
        windowId,
        isPrimary,
        isPopout,
      } satisfies DesktopWindowIdentity;
    }),
    transferPane: Effect.fn("desktop.window.transferPane")(function* (callerWindow, request) {
      if (yield* Ref.get(desktopState.quitting)) {
        return {
          transferId: request.transferId,
          ok: false,
          reason: "aborted",
        } satisfies PaneTransferResult;
      }
      return yield* Effect.promise(() =>
        paneTransferCoordinator.startTransfer(callerWindow, request),
      );
    }),
    acknowledgePaneTransfer: Effect.fn("desktop.window.acknowledgePaneTransfer")(
      function* (senderWindow, ack) {
        return yield* Effect.promise(() =>
          paneTransferCoordinator.acknowledgeTransfer(senderWindow, ack),
        );
      },
    ),
    claimPendingPaneTransfers: Effect.fn("desktop.window.claimPendingPaneTransfers")(
      function (window) {
        return Effect.sync(() => paneTransferCoordinator.claimPendingDeliveries(window));
      },
    ),
    resetWindowPosition: Effect.fn("desktop.window.resetWindowPosition")(
      function* (explicitWindow) {
        const candidate =
          explicitWindow !== undefined && !explicitWindow.isDestroyed()
            ? Option.some(explicitWindow)
            : yield* targetAppWindow;
        if (Option.isNone(candidate) || candidate.value.isDestroyed()) return;
        const window = candidate.value;
        if (window.isFullScreen()) {
          yield* exitMacosFullscreenSafely(window, { conceal: false });
        }
        if (window.isDestroyed()) return;
        if (window.isMinimized()) {
          window.restore();
        }
        if (window.isMaximized() && typeof window.unmaximize === "function") {
          window.unmaximize();
        }
        const defaultSize = popoutWindows.has(window)
          ? DEFAULT_POPOUT_WINDOW_SIZE
          : DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE;
        const workArea = readCursorDisplayWorkArea();
        if (workArea !== undefined && typeof window.setBounds === "function") {
          window.setBounds(resolveCenteredWindowBounds(defaultSize, workArea));
        }
        if (environment.platform === "darwin") {
          syncMacosWindowButtons(window);
        }
        yield* revealMain(window);
      },
    ),
    closeWindowSafely,
    beginTearOffHalo: tearOffHalo.begin,
    setTearOffHalo: tearOffHalo.update,
    endTearOffHalo: tearOffHalo.end,
  });
});

export const layer = Layer.effect(DesktopWindow, make);
