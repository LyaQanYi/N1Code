import { describe, expect, it, vi } from "vite-plus/test";

const observeMocks = vi.hoisted(() => ({
  configure: vi.fn(),
  dispatchEvents: vi.fn(() => Promise.resolve()),
  reportError: vi.fn(),
  enablePromiseRejectionTracker: vi.fn(),
}));

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {
        appVariant: "production",
        // Simulates a build host env injecting T3CODE_RELAY_URL into expoConfig.extra.
        relay: {
          url: "https://relay.example.test",
        },
      },
    },
  },
}));

vi.mock("expo-observe", () => ({
  Observe: {
    configure: observeMocks.configure,
    dispatchEvents: observeMocks.dispatchEvents,
    reportError: observeMocks.reportError,
  },
}));

describe("mobile observability pure-local gating", () => {
  it("keeps crashReportingAvailable false and never dispatches even when extra.relay.url is set", async () => {
    const globals = globalThis as { __DEV__?: boolean; HermesInternal?: unknown };
    const previousDev = globals.__DEV__;
    const previousHermes = globals.HermesInternal;
    globals.__DEV__ = false;
    globals.HermesInternal = {
      enablePromiseRejectionTracker: observeMocks.enablePromiseRejectionTracker,
    };

    try {
      vi.resetModules();
      observeMocks.configure.mockClear();
      observeMocks.dispatchEvents.mockClear();
      observeMocks.enablePromiseRejectionTracker.mockClear();

      const observe = await import("./observe");

      expect(observe.crashReportingAvailable).toBe(false);
      expect(observeMocks.enablePromiseRejectionTracker).not.toHaveBeenCalled();
      expect(observeMocks.configure).toHaveBeenCalledWith({
        dispatchingEnabled: false,
        environment: "production",
      });

      await observe.setCrashReportsEnabled(true);
      expect(observeMocks.dispatchEvents).not.toHaveBeenCalled();
      expect(observeMocks.configure).toHaveBeenLastCalledWith({
        dispatchingEnabled: false,
        environment: "production",
      });
    } finally {
      globals.__DEV__ = previousDev;
      globals.HermesInternal = previousHermes;
    }
  });
});
