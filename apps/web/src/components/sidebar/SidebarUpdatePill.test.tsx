import type { DesktopUpdateState } from "@n1code/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  isElectron: false,
  hasCloudConfig: false,
  updateState: null as DesktopUpdateState | null,
  desktopUpdateStateCalls: 0,
  updateEverythingCalls: 0,
  updateEverythingRunCalls: 0,
}));

vi.mock("../../env", () => ({
  get isElectron() {
    return mocks.isElectron;
  },
}));

vi.mock("../../cloud/publicConfig", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cloud/publicConfig")>()),
  hasCloudPublicConfig: () => mocks.hasCloudConfig,
}));

vi.mock("../../state/desktopUpdate", () => ({
  useDesktopUpdateState: () => {
    mocks.desktopUpdateStateCalls += 1;
    return mocks.updateState;
  },
}));

vi.mock("./useUpdateEverything", () => ({
  useUpdateEverything: () => {
    mocks.updateEverythingCalls += 1;
    return {
      hasUpdates: false,
      summary: "Update everything",
      version: null,
      providerCount: 0,
      rows: [],
      machines: [],
      restarts: [],
      run: async () => {},
    };
  },
}));

vi.mock("./updateEverythingRun", () => ({
  clearSavedUpdateEverythingResult: () => {},
  saveUpdateEverythingResult: () => {},
  useUpdateEverythingRun: () => {
    mocks.updateEverythingRunCalls += 1;
    return null;
  },
}));

vi.mock("../ProviderUpdatesAction", () => ({
  useCheckProviderUpdates: () => async () => {},
}));

vi.mock("../../state/managedPolicy", () => ({
  usePrimaryManagedPolicy: () => undefined,
}));

vi.mock("../../hooks/useMediaQuery", () => ({
  useMediaQuery: () => false,
}));

import { SidebarUpdatePill } from "./SidebarUpdatePill";

const baseState: DesktopUpdateState = {
  enabled: true,
  status: "idle",
  channel: "latest",
  currentVersion: "0.1.0",
  hostArch: "arm64",
  appArch: "arm64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

function resetMocks(options: {
  isElectron?: boolean;
  hasCloudConfig?: boolean;
  updateState?: DesktopUpdateState | null;
}) {
  mocks.isElectron = options.isElectron ?? false;
  mocks.hasCloudConfig = options.hasCloudConfig ?? false;
  mocks.updateState = options.updateState ?? null;
  mocks.desktopUpdateStateCalls = 0;
  mocks.updateEverythingCalls = 0;
  mocks.updateEverythingRunCalls = 0;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SidebarUpdatePill pure-local gating", () => {
  it("returns null without subscribing to desktop or fleet updates in pure-local web mode", () => {
    resetMocks({ isElectron: false, hasCloudConfig: false, updateState: null });

    const html = renderToStaticMarkup(<SidebarUpdatePill />);
    expect(html).toBe("");
    expect(mocks.desktopUpdateStateCalls).toBe(0);
    expect(mocks.updateEverythingCalls).toBe(0);
    expect(mocks.updateEverythingRunCalls).toBe(0);
  });

  it("returns null without mounting update subscriptions when Electron desktop updates are disabled", () => {
    vi.stubGlobal("window", { desktopBridge: {} });
    resetMocks({
      isElectron: true,
      hasCloudConfig: false,
      updateState: {
        ...baseState,
        enabled: false,
        status: "disabled",
        message: "Remote auto-updates are disabled in N1 Code local-only mode.",
      },
    });

    const html = renderToStaticMarkup(<SidebarUpdatePill />);
    expect(html).toBe("");
    expect(mocks.desktopUpdateStateCalls).toBe(1);
    expect(mocks.updateEverythingCalls).toBe(0);
    expect(mocks.updateEverythingRunCalls).toBe(0);
  });

  it("returns null before mounting subscriptions while Electron desktopBridge initial state is still pending", () => {
    vi.stubGlobal("window", { desktopBridge: {} });
    resetMocks({ isElectron: true, hasCloudConfig: false, updateState: null });

    const html = renderToStaticMarkup(<SidebarUpdatePill />);
    expect(html).toBe("");
    expect(mocks.desktopUpdateStateCalls).toBe(1);
    expect(mocks.updateEverythingCalls).toBe(0);
    expect(mocks.updateEverythingRunCalls).toBe(0);
  });

  it("returns null without subscribing when window.desktopBridge is absent in pure-local mode", () => {
    vi.stubGlobal("window", {});
    resetMocks({ isElectron: true, hasCloudConfig: false, updateState: null });

    const html = renderToStaticMarkup(<SidebarUpdatePill />);
    expect(html).toBe("");
    expect(mocks.desktopUpdateStateCalls).toBe(0);
    expect(mocks.updateEverythingCalls).toBe(0);
    expect(mocks.updateEverythingRunCalls).toBe(0);
  });
});
