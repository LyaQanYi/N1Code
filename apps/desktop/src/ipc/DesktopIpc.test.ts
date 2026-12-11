import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopIpc from "./DesktopIpc.ts";

it.effect("answers only the main window's top frame", () =>
  Effect.gen(function* () {
    const mainFrame = {};
    const invoke = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
    const sync = new Map<string, DesktopIpc.DesktopIpcSyncListener>();
    const ipc = yield* DesktopIpc.DesktopIpc.pipe(
      Effect.provide(
        DesktopIpc.layer({
          removeHandler: (channel) => void invoke.delete(channel),
          handle: (channel, listener) => void invoke.set(channel, listener),
          removeAllListeners: (channel) => void sync.delete(channel),
          on: (channel, listener) => void sync.set(channel, listener),
        }).pipe(
          Layer.provide(
            Layer.mock(ElectronWindow.ElectronWindow, {
              main: Effect.succeedSome({
                webContents: { id: 1, mainFrame },
              } as unknown as Electron.BrowserWindow),
            }),
          ),
        ),
      ),
    );
    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: "token",
        payload: Schema.Void,
        result: Schema.String,
        handler: () => Effect.succeed("secret"),
      }),
    );
    yield* ipc.handleSync({ channel: "token-sync", handler: () => Effect.succeed("secret") });

    const senders = {
      app: { sender: { id: 1 }, senderFrame: mainFrame },
      appSubframe: { sender: { id: 1 }, senderFrame: {} },
      previewGuest: { sender: { id: 2 }, senderFrame: {} },
    };
    const results: Record<string, unknown> = {};
    for (const [name, sender] of Object.entries(senders)) {
      const event = { ...sender, returnValue: "unset" as unknown };
      sync.get("token-sync")!(event);
      results[name] = [
        yield* Effect.promise(() =>
          Promise.resolve(invoke.get("token")!(sender, undefined)).catch(() => "rejected"),
        ),
        event.returnValue,
      ];
    }
    assert.deepEqual(results, {
      app: ["secret", "secret"],
      appSubframe: ["rejected", undefined],
      previewGuest: ["rejected", undefined],
    });
  }),
);

it.effect("answers both primary and secondary workbench window top frames", () =>
  Effect.gen(function* () {
    const primaryFrame = {};
    const secondaryFrame = {};
    const primary = {
      webContents: { id: 1, mainFrame: primaryFrame },
    } as unknown as Electron.BrowserWindow;
    const secondary = {
      webContents: { id: 2, mainFrame: secondaryFrame },
    } as unknown as Electron.BrowserWindow;
    const invoke = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
    const sync = new Map<string, DesktopIpc.DesktopIpcSyncListener>();
    const ipc = yield* DesktopIpc.DesktopIpc.pipe(
      Effect.provide(
        DesktopIpc.layer({
          removeHandler: (channel) => void invoke.delete(channel),
          handle: (channel, listener) => void invoke.set(channel, listener),
          removeAllListeners: (channel) => void sync.delete(channel),
          on: (channel, listener) => void sync.set(channel, listener),
        }).pipe(
          Layer.provide(
            Layer.mock(ElectronWindow.ElectronWindow, {
              main: Effect.succeedSome(primary),
              appWindowForWebContents: (id) =>
                id === 1
                  ? Effect.succeedSome(primary)
                  : id === 2
                    ? Effect.succeedSome(secondary)
                    : Effect.succeedNone,
            }),
          ),
        ),
      ),
    );
    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: "token",
        payload: Schema.Void,
        result: Schema.String,
        handler: () => Effect.succeed("secret"),
      }),
    );

    const secondaryRes = yield* Effect.promise(() =>
      Promise.resolve(
        invoke.get("token")!({ sender: { id: 2 }, senderFrame: secondaryFrame }, undefined),
      ),
    );
    const secondarySubframeRes = yield* Effect.promise(() =>
      Promise.resolve(
        invoke.get("token")!({ sender: { id: 2 }, senderFrame: {} }, undefined),
      ).catch(() => "rejected"),
    );
    const guestRes = yield* Effect.promise(() =>
      Promise.resolve(
        invoke.get("token")!({ sender: { id: 3 }, senderFrame: {} }, undefined),
      ).catch(() => "rejected"),
    );
    assert.equal(secondaryRes, "secret");
    assert.equal(secondarySubframeRes, "rejected");
    assert.equal(guestRes, "rejected");

    yield* ipc.handleSync(
      DesktopIpc.makeSyncIpcMethod({
        channel: "sender-id",
        result: Schema.Number,
        handler: (event) => Effect.succeed(event?.sender.id ?? -1),
      }),
    );
    const syncEvent = {
      sender: { id: 2 },
      senderFrame: secondaryFrame,
      returnValue: undefined as unknown,
    };
    sync.get("sender-id")!(syncEvent);
    assert.equal(syncEvent.returnValue, 2);
  }),
);
