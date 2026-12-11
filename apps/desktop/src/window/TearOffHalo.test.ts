import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import type * as Electron from "electron";
import { vi } from "vite-plus/test";

const { getCursorScreenPointMock } = vi.hoisted(() => ({
  getCursorScreenPointMock: vi.fn(() => ({ x: 500, y: 400 })),
}));

vi.mock("electron", () => ({
  screen: {
    getCursorScreenPoint: getCursorScreenPointMock,
  },
}));

import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as TearOffHalo from "./TearOffHalo.ts";

function makeFakeHaloWindow() {
  const windowOnceListeners = new Map<string, () => void>();
  const webContentsOnceListeners = new Map<string, () => void>();
  let destroyed = false;
  const executeJavaScript = vi.fn(async (_code: string) => undefined);
  const loadURL = vi.fn(async () => undefined);
  const setBounds = vi.fn();
  const setIgnoreMouseEvents = vi.fn();
  const setAlwaysOnTop = vi.fn();
  const setVisibleOnAllWorkspaces = vi.fn();
  const showInactive = vi.fn();
  const hide = vi.fn();
  const destroy = vi.fn(() => {
    destroyed = true;
    windowOnceListeners.get("closed")?.();
  });

  const window = {
    isDestroyed: () => destroyed,
    loadURL,
    setBounds,
    setIgnoreMouseEvents,
    setAlwaysOnTop,
    setVisibleOnAllWorkspaces,
    showInactive,
    hide,
    destroy,
    once: vi.fn((event: string, listener: () => void) => {
      windowOnceListeners.set(event, listener);
    }),
    webContents: {
      executeJavaScript,
      once: vi.fn((event: string, listener: () => void) => {
        webContentsOnceListeners.set(event, listener);
      }),
    },
  };

  return {
    window: window as unknown as Electron.BrowserWindow,
    executeJavaScript,
    loadURL,
    setBounds,
    setIgnoreMouseEvents,
    setAlwaysOnTop,
    setVisibleOnAllWorkspaces,
    showInactive,
    hide,
    destroy,
    fireFinishLoad: () => webContentsOnceListeners.get("did-finish-load")?.(),
  };
}

describe("TearOffHalo", () => {
  it("computes cursor-centered halo bounds at 224x148", () => {
    assert.deepEqual(TearOffHalo.computeTearOffHaloBounds({ x: 500, y: 300 }), {
      x: 388,
      y: 272,
      width: 224,
      height: 148,
    });
  });

  it("escapes HTML in title/subtitle and renders armed styling cleanly", () => {
    const dataUrl = TearOffHalo.buildTearOffHaloDataUrl({
      title: '<script>alert("x")</script>',
      subtitle: "feature/split & popout",
      dark: true,
      armed: true,
    });
    const html = decodeURIComponent(dataUrl.slice("data:text/html;charset=utf-8,".length));
    assert.include(html, 'data-armed="true"');
    assert.include(html, "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    assert.include(html, "feature/split &amp; popout");
    assert.notInclude(html, "<script>");
    assert.notInclude(html, "T3");
  });

  it.effect(
    "creates an auxiliary non-focusable transparent halo, tracks cursor/coords, toggles armed, and destroys on end",
    () =>
      Effect.gen(function* () {
        getCursorScreenPointMock.mockReturnValue({ x: 600, y: 400 });
        const createdOptions: Array<{
          readonly options: Electron.BrowserWindowConstructorOptions;
          readonly behavior?: { readonly auxiliary?: boolean };
        }> = [];
        const fake = makeFakeHaloWindow();

        const layer = Layer.mergeAll(
          DesktopState.layer,
          Layer.succeed(ElectronTheme.ElectronTheme, {
            shouldUseDarkColors: Effect.succeed(true),
            setSource: () => Effect.void,
            onUpdated: () => Effect.void,
          }),
          Layer.mock(ElectronWindow.ElectronWindow)({
            create: (options, behavior) =>
              Effect.sync(() => {
                createdOptions.push({ options, ...(behavior !== undefined ? { behavior } : {}) });
                return fake.window;
              }),
          }),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const halo = yield* TearOffHalo.makeTearOffHaloController({ platform: "darwin" });
            yield* halo.begin({ title: "Refactor IPC", subtitle: "main" });

            assert.equal(createdOptions.length, 1);
            assert.equal(createdOptions[0]?.behavior?.auxiliary, true);
            assert.equal(createdOptions[0]?.options.frame, false);
            assert.equal(createdOptions[0]?.options.transparent, true);
            assert.equal(createdOptions[0]?.options.focusable, false);
            assert.equal(createdOptions[0]?.options.skipTaskbar, true);
            assert.equal(createdOptions[0]?.options.hasShadow, false);
            assert.equal(createdOptions[0]?.options.alwaysOnTop, true);
            assert.equal(createdOptions[0]?.options.width, 224);
            assert.equal(createdOptions[0]?.options.height, 148);
            assert.equal(fake.setIgnoreMouseEvents.mock.calls[0]?.[0], true);
            assert.equal(fake.showInactive.mock.calls.length, 1);

            // Polling cursor moves the halo automatically.
            getCursorScreenPointMock.mockReturnValue({ x: 700, y: 450 });
            yield* TestClock.adjust("16 millis");
            assert.deepEqual(fake.setBounds.mock.lastCall?.[0], {
              x: 588,
              y: 422,
              width: 224,
              height: 148,
            });

            // Explicit screenX/screenY moves the halo directly and arms it once loaded.
            yield* halo.update({ armed: true, screenX: 900, screenY: 500 });
            assert.deepEqual(fake.setBounds.mock.lastCall?.[0], {
              x: 788,
              y: 472,
              width: 224,
              height: 148,
            });
            fake.fireFinishLoad();
            assert.include(String(fake.executeJavaScript.mock.lastCall?.[0]), '"true"');

            yield* halo.update({ armed: false, screenX: 850, screenY: 480 });
            assert.include(String(fake.executeJavaScript.mock.lastCall?.[0]), '"false"');

            yield* halo.end;
            assert.equal(fake.hide.mock.calls.length, 1);
            assert.equal(fake.destroy.mock.calls.length, 1);
          }),
        ).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "destroys the halo cleanly on quit inside cursorFollowFiber without self-interruption",
    () =>
      Effect.gen(function* () {
        getCursorScreenPointMock.mockReturnValue({ x: 500, y: 400 });
        const fake = makeFakeHaloWindow();
        const layer = Layer.mergeAll(
          DesktopState.layer,
          Layer.succeed(ElectronTheme.ElectronTheme, {
            shouldUseDarkColors: Effect.succeed(true),
            setSource: () => Effect.void,
            onUpdated: () => Effect.void,
          }),
          Layer.mock(ElectronWindow.ElectronWindow)({
            create: () => Effect.succeed(fake.window),
          }),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const state = yield* DesktopState.DesktopState;
            const halo = yield* TearOffHalo.makeTearOffHaloController({ platform: "darwin" });
            yield* halo.begin({ title: "Active Drag" });

            yield* Ref.set(state.quitting, true);
            yield* TestClock.adjust("16 millis");

            assert.equal(fake.hide.mock.calls.length, 1);
            assert.equal(fake.destroy.mock.calls.length, 1);

            // Subsequent ticks do not move or touch the destroyed window.
            const boundsCallsBefore = fake.setBounds.mock.calls.length;
            yield* TestClock.adjust("64 millis");
            assert.equal(fake.setBounds.mock.calls.length, boundsCallsBefore);
          }),
        ).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "destroys a stale halo window when overlapping begin() calls race across create()",
    () =>
      Effect.gen(function* () {
        const firstGate = yield* Deferred.make<void>();
        const firstHalo = makeFakeHaloWindow();
        const secondHalo = makeFakeHaloWindow();
        let createCount = 0;

        const layer = Layer.mergeAll(
          DesktopState.layer,
          Layer.succeed(ElectronTheme.ElectronTheme, {
            shouldUseDarkColors: Effect.succeed(false),
            setSource: () => Effect.void,
            onUpdated: () => Effect.void,
          }),
          Layer.mock(ElectronWindow.ElectronWindow)({
            create: () => {
              createCount += 1;
              if (createCount === 1) {
                return Deferred.await(firstGate).pipe(Effect.as(firstHalo.window));
              }
              return Effect.succeed(secondHalo.window);
            },
          }),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const halo = yield* TearOffHalo.makeTearOffHaloController({ platform: "darwin" });
            const firstFiber = yield* halo
              .begin({ title: "First" })
              .pipe(Effect.forkChild({ startImmediately: true }));

            // Second begin completes while first create() is still pending.
            yield* halo.begin({ title: "Second" });
            assert.equal(secondHalo.showInactive.mock.calls.length, 1);
            assert.equal(secondHalo.destroy.mock.calls.length, 0);

            // Now unblock the stale first create(): it must immediately destroy firstHalo without showing it.
            yield* Deferred.succeed(firstGate, undefined);
            yield* Fiber.join(firstFiber);

            assert.equal(firstHalo.showInactive.mock.calls.length, 0);
            assert.equal(firstHalo.destroy.mock.calls.length, 1);
            assert.equal(secondHalo.destroy.mock.calls.length, 0);

            yield* halo.end;
            assert.equal(secondHalo.destroy.mock.calls.length, 1);
          }),
        ).pipe(Effect.provide(layer));
      }),
  );
});
