import { afterEach, expect, it, vi } from "vite-plus/test";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ APP_VARIANT: process.env.APP_VARIANT }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.n1code.n1code", "N1 Code", "n1code"],
  ["production", "com.n1code.n1code", "N1 Code", "n1code"],
  ["preview", "com.n1code.n1code.preview", "N1 Code Preview", "n1code-preview"],
  ["development", "com.n1code.n1code.dev", "N1 Code Dev", "n1code-dev"],
])(
  "uses the N1 Code iOS and Android identifiers for APP_VARIANT=%j",
  async (value, identifier, appName, scheme) => {
    const config = await loadConfig(value);
    expect(config.name).toBe(appName);
    expect(config.slug).toBe("n1-code");
    expect(config.scheme).toBe(scheme);
    expect(config.ios?.bundleIdentifier).toBe(identifier);
    expect(config.android?.package).toBe(identifier);
    expect(config.updates?.enabled).toBe(false);
    expect(config.updates?.url).toBeUndefined();
    expect(config.ios?.associatedDomains).toBeUndefined();
  },
);
