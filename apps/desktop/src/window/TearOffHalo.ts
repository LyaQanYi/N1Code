import type { TearOffHaloBeginOptions, TearOffHaloUpdateOptions } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Electron from "electron";
import { msg } from "gt-i18n";

import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m } from "../i18n/messages.ts";

export const TEAR_OFF_HALO_SIZE = {
  width: 224,
  height: 148,
} as const;

const TEAR_OFF_HALO_CURSOR_TOP_OFFSET_PX = 28;
const TEAR_OFF_HALO_POLL_INTERVAL = "16 millis" as const;

export interface TearOffHaloPoint {
  readonly x: number;
  readonly y: number;
}

export interface TearOffHaloController {
  readonly begin: (options: TearOffHaloBeginOptions) => Effect.Effect<void>;
  readonly update: (options: TearOffHaloUpdateOptions) => Effect.Effect<void>;
  readonly end: Effect.Effect<void>;
  readonly dispose: Effect.Effect<void>;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function computeTearOffHaloBounds(point: TearOffHaloPoint): Electron.Rectangle {
  return {
    x: Math.round(point.x - TEAR_OFF_HALO_SIZE.width / 2),
    y: Math.round(point.y - TEAR_OFF_HALO_CURSOR_TOP_OFFSET_PX),
    width: TEAR_OFF_HALO_SIZE.width,
    height: TEAR_OFF_HALO_SIZE.height,
  };
}

export function readCursorScreenPoint(): TearOffHaloPoint {
  try {
    const point = Electron.screen.getCursorScreenPoint();
    if (
      typeof point?.x === "number" &&
      Number.isFinite(point.x) &&
      typeof point?.y === "number" &&
      Number.isFinite(point.y)
    ) {
      return { x: point.x, y: point.y };
    }
  } catch {
    // Headless test runtimes may not expose a cursor point.
  }
  return { x: 0, y: 0 };
}

export function buildTearOffHaloDataUrl(input: {
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly dark: boolean;
  readonly armed: boolean;
  readonly armedBadgeLabel?: string | undefined;
}): string {
  const safeTitle = escapeHtml(input.title.trim() || m(msg("New Window")));
  const trimmedSubtitle = input.subtitle?.trim();
  const safeSubtitle =
    trimmedSubtitle && trimmedSubtitle.length > 0 ? escapeHtml(trimmedSubtitle) : "";
  const badgeLabel = escapeHtml(input.armedBadgeLabel ?? m(msg("New Window")));

  const surface = input.dark ? "rgba(24, 24, 28, 0.88)" : "rgba(252, 252, 254, 0.92)";
  const headerSurface = input.dark ? "rgba(255, 255, 255, 0.04)" : "rgba(15, 23, 42, 0.035)";
  const border = input.dark ? "rgba(255, 255, 255, 0.14)" : "rgba(15, 23, 42, 0.12)";
  const textPrimary = input.dark ? "#f8fafc" : "#0f172a";
  const textSecondary = input.dark ? "rgba(226, 232, 240, 0.68)" : "rgba(51, 65, 85, 0.72)";
  const skeleton = input.dark ? "rgba(255, 255, 255, 0.08)" : "rgba(15, 23, 42, 0.07)";
  const accent = input.dark ? "#60a5fa" : "#2563eb";
  const accentRing = input.dark ? "rgba(96, 165, 250, 0.34)" : "rgba(37, 99, 235, 0.24)";
  const accentBg = input.dark ? "rgba(59, 130, 246, 0.2)" : "rgba(37, 99, 235, 0.12)";

  const html = `<!doctype html>
<html data-armed="${input.armed ? "true" : "false"}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    -webkit-user-select: none;
    user-select: none;
  }
  body {
    padding: 8px;
    display: flex;
  }
  .card {
    flex: 1;
    display: flex;
    flex-direction: column;
    border-radius: 12px;
    background: ${surface};
    backdrop-filter: blur(18px);
    -webkit-backdrop-filter: blur(18px);
    border: 1px solid ${border};
    box-shadow: 0 10px 24px rgba(0, 0, 0, 0.22);
    overflow: hidden;
    opacity: 0.88;
    transform: scale(0.96);
    transition: transform 120ms ease-out, opacity 120ms ease-out, border-color 120ms ease-out, box-shadow 120ms ease-out;
  }
  html[data-armed="true"] .card {
    opacity: 1;
    transform: scale(1);
    border-color: ${accent};
    box-shadow: 0 0 0 2px ${accentRing}, 0 14px 28px rgba(0, 0, 0, 0.28);
  }
  .chrome {
    height: 28px;
    padding: 0 10px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    background: ${headerSurface};
    border-bottom: 1px solid ${border};
  }
  .dots {
    display: flex;
    gap: 5px;
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: ${skeleton};
  }
  html[data-armed="true"] .dot:nth-child(1) { background: #ff5f57; }
  html[data-armed="true"] .dot:nth-child(2) { background: #febc2e; }
  html[data-armed="true"] .dot:nth-child(3) { background: #28c840; }
  .badge {
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.01em;
    padding: 2px 6px;
    border-radius: 999px;
    color: ${accent};
    background: ${accentBg};
    opacity: 0;
    transform: translateY(1px);
    transition: opacity 120ms ease-out, transform 120ms ease-out;
  }
  html[data-armed="true"] .badge {
    opacity: 1;
    transform: translateY(0);
  }
  .content {
    flex: 1;
    padding: 10px 12px 12px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    min-width: 0;
  }
  .title {
    font-size: 12px;
    font-weight: 600;
    line-height: 1.3;
    color: ${textPrimary};
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .subtitle {
    margin-top: 3px;
    font-size: 10.5px;
    line-height: 1.3;
    color: ${textSecondary};
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .lines {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 8px;
  }
  .line {
    height: 6px;
    border-radius: 999px;
    background: ${skeleton};
  }
  .line.short { width: 62%; }
  .line.mid { width: 84%; }
</style>
</head>
<body>
  <div class="card">
    <div class="chrome">
      <div class="dots"><span class="dot"></span><span class="dot"></span><span class="dot"></span></div>
      <div class="badge">${badgeLabel}</div>
    </div>
    <div class="content">
      <div>
        <div class="title">${safeTitle}</div>
        ${safeSubtitle ? `<div class="subtitle">${safeSubtitle}</div>` : ""}
      </div>
      <div class="lines">
        <div class="line mid"></div>
        <div class="line short"></div>
      </div>
    </div>
  </div>
</body>
</html>`;

  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function applyHaloBounds(window: Electron.BrowserWindow, point: TearOffHaloPoint): void {
  if (window.isDestroyed()) return;
  const bounds = computeTearOffHaloBounds(point);
  if (typeof window.setBounds === "function") {
    window.setBounds(bounds);
  } else if (typeof window.setPosition === "function") {
    window.setPosition(bounds.x, bounds.y);
  }
}

function applyArmedAttribute(window: Electron.BrowserWindow, armed: boolean): void {
  if (window.isDestroyed()) return;
  const webContents = window.webContents;
  if (typeof webContents?.executeJavaScript !== "function") return;
  const literal = armed ? "true" : "false";
  void webContents
    .executeJavaScript(`document.documentElement.dataset.armed = "${literal}";`)
    .catch(() => undefined);
}

export const makeTearOffHaloController = Effect.fn("desktop.window.makeTearOffHaloController")(
  function* (input: { readonly platform: NodeJS.Platform }) {
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const electronTheme = yield* ElectronTheme.ElectronTheme;
    const desktopState = yield* DesktopState.DesktopState;
    const context = yield* Effect.context<never>();
    const runFork = Effect.runForkWith(context);

    let haloWindow: Electron.BrowserWindow | undefined;
    let cursorFollowFiber: Fiber.Fiber<void, never> | undefined;
    let currentArmed = false;
    let pageLoaded = false;
    let beginGeneration = 0;

    const destroyWindowSync = (window: Electron.BrowserWindow | undefined) => {
      if (window === undefined || window.isDestroyed()) return;
      if (typeof window.hide === "function") {
        window.hide();
      }
      if (typeof window.destroy === "function") {
        window.destroy();
      } else if (typeof window.close === "function") {
        window.close();
      }
    };

    const destroyCurrentHaloWindowSync = () => {
      currentArmed = false;
      pageLoaded = false;
      const window = haloWindow;
      haloWindow = undefined;
      destroyWindowSync(window);
    };

    const stopCursorFollow = Effect.gen(function* () {
      const fiber = cursorFollowFiber;
      cursorFollowFiber = undefined;
      if (fiber !== undefined) {
        yield* Fiber.interrupt(fiber);
      }
    });

    const startCursorFollow = Effect.sync(() => {
      if (cursorFollowFiber !== undefined || haloWindow === undefined || haloWindow.isDestroyed()) {
        return;
      }
      const activeFiberRef: { fiber?: Fiber.Fiber<void, never> } = {};
      const fiber = runFork(
        Effect.gen(function* () {
          if (yield* Ref.get(desktopState.quitting)) {
            beginGeneration += 1;
            destroyCurrentHaloWindowSync();
            return false;
          }
          if (haloWindow === undefined || haloWindow.isDestroyed()) {
            return false;
          }
          applyHaloBounds(haloWindow, readCursorScreenPoint());
          return true;
        }).pipe(
          Effect.repeat({
            schedule: Schedule.spaced(TEAR_OFF_HALO_POLL_INTERVAL),
            while: (keepGoing) => keepGoing,
          }),
          Effect.ensuring(
            Effect.sync(() => {
              if (cursorFollowFiber === activeFiberRef.fiber) {
                cursorFollowFiber = undefined;
              }
            }),
          ),
          Effect.asVoid,
        ),
      );
      activeFiberRef.fiber = fiber;
      cursorFollowFiber = fiber;
    });

    const teardownWindow = Effect.uninterruptible(
      Effect.gen(function* () {
        beginGeneration += 1;
        destroyCurrentHaloWindowSync();
        yield* stopCursorFollow;
      }),
    );

    yield* Effect.addFinalizer(() => teardownWindow);

    const begin = Effect.fn("desktop.window.tearOffHalo.begin")(function* (
      options: TearOffHaloBeginOptions,
    ) {
      if (yield* Ref.get(desktopState.quitting)) {
        return;
      }
      yield* teardownWindow;
      const generation = ++beginGeneration;

      const dark = yield* electronTheme.shouldUseDarkColors;
      const initialPoint = readCursorScreenPoint();
      const initialBounds = computeTearOffHaloBounds(initialPoint);

      const created = yield* electronWindow
        .create(
          {
            ...initialBounds,
            frame: false,
            transparent: true,
            resizable: false,
            movable: false,
            minimizable: false,
            maximizable: false,
            fullscreenable: false,
            focusable: false,
            show: false,
            skipTaskbar: true,
            hasShadow: false,
            alwaysOnTop: true,
            backgroundColor: "#00000000",
            ...(input.platform === "darwin" ? { type: "panel" } : {}),
            webPreferences: {
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
            },
          },
          { auxiliary: true },
        )
        .pipe(Effect.option);

      if (created._tag === "None") {
        return;
      }
      const window = created.value;
      if (generation !== beginGeneration || (yield* Ref.get(desktopState.quitting))) {
        destroyWindowSync(window);
        return;
      }

      haloWindow = window;
      currentArmed = false;
      pageLoaded = false;

      if (typeof window.setIgnoreMouseEvents === "function") {
        window.setIgnoreMouseEvents(true);
      }
      if (typeof window.setAlwaysOnTop === "function") {
        window.setAlwaysOnTop(true, "pop-up-menu");
      }
      if (input.platform === "darwin" && typeof window.setVisibleOnAllWorkspaces === "function") {
        window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      }

      window.once("closed", () => {
        if (haloWindow === window) {
          haloWindow = undefined;
          pageLoaded = false;
          const fiber = cursorFollowFiber;
          cursorFollowFiber = undefined;
          if (fiber !== undefined) {
            runFork(Fiber.interrupt(fiber));
          }
        }
      });

      window.webContents.once("did-finish-load", () => {
        if (haloWindow !== window || window.isDestroyed()) return;
        pageLoaded = true;
        applyArmedAttribute(window, currentArmed);
      });

      const dataUrl = buildTearOffHaloDataUrl({
        title: options.title,
        subtitle: options.subtitle,
        dark,
        armed: false,
      });
      void window.loadURL(dataUrl).catch(() => undefined);

      if (typeof window.showInactive === "function") {
        window.showInactive();
      } else if (typeof window.show === "function") {
        window.show();
      }
      yield* startCursorFollow;
    });

    const update = Effect.fn("desktop.window.tearOffHalo.update")(function* (
      options: TearOffHaloUpdateOptions,
    ) {
      const window = haloWindow;
      if (window === undefined || window.isDestroyed()) {
        return;
      }
      const hasExplicitCoords =
        typeof options.screenX === "number" &&
        Number.isFinite(options.screenX) &&
        typeof options.screenY === "number" &&
        Number.isFinite(options.screenY);

      if (hasExplicitCoords) {
        yield* stopCursorFollow;
        applyHaloBounds(window, { x: options.screenX!, y: options.screenY! });
      } else {
        applyHaloBounds(window, readCursorScreenPoint());
        yield* startCursorFollow;
      }

      if (currentArmed !== options.armed) {
        currentArmed = options.armed;
        if (pageLoaded) {
          applyArmedAttribute(window, options.armed);
        }
      }
    });

    const end = teardownWindow.pipe(Effect.withSpan("desktop.window.tearOffHalo.end"));
    const dispose = teardownWindow.pipe(Effect.withSpan("desktop.window.tearOffHalo.dispose"));

    return {
      begin,
      update,
      end,
      dispose,
    } satisfies TearOffHaloController;
  },
);
