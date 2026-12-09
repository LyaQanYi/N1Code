import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { hasCloudPublicConfig } from "./publicConfig.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("hasCloudPublicConfig (N1 Code pure-local disabled)", () => {
  beforeEach(() => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", `pk_live_${btoa("clerk.example.com$")}`);
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
  });

  it.each([
    "https://example.com",
    "https://nightly.app.example.com:443",
    "http://localhost:3773",
    "https://machine.example.ts.net",
  ])("always returns false on browser origin %s", (origin) => {
    vi.stubGlobal("window", { location: new URL(origin) });

    expect(hasCloudPublicConfig()).toBe(false);
  });

  it("always returns false in the Electron shell", () => {
    vi.stubGlobal("window", { location: new URL("file:///app/index.html"), desktopBridge: {} });

    expect(hasCloudPublicConfig()).toBe(false);
  });
});
