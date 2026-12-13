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

it("omits @clerk/expo and cloud/OTLP extras in pure-local mode even when host env sets them", async () => {
  const { buildMobileExpoConfig, CLOUD_FEATURES_ENABLED } = await import("./app.config.ts");
  expect(CLOUD_FEATURES_ENABLED).toBe(false);

  const config = buildMobileExpoConfig({
    APP_VARIANT: "production",
    T3CODE_RELAY_URL: "https://relay.example.test",
    EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_live_example",
    EXPO_PUBLIC_CLERK_JWT_TEMPLATE: "t3-relay",
    EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID: "web-client-id",
    EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID: "ios-client-id",
    EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID: "android-client-id",
    EXPO_PUBLIC_CLERK_GOOGLE_IOS_URL_SCHEME: "com.googleusercontent.apps.example",
    EXPO_PUBLIC_OTLP_TRACES_URL: "https://otlp.example.test/v1/traces",
    EXPO_PUBLIC_OTLP_TRACES_DATASET: "mobile",
    EXPO_PUBLIC_OTLP_TRACES_TOKEN: "secret-token",
  });
  const pluginNames = (config.plugins ?? []).map((entry) =>
    Array.isArray(entry) ? entry[0] : entry,
  );

  expect(pluginNames).not.toContain("@clerk/expo");
  const extra = config.extra as Record<string, unknown>;
  expect(extra).not.toHaveProperty("relay");
  expect(extra).not.toHaveProperty("clerk");
  expect(extra).not.toHaveProperty("observability");
  expect(extra).not.toHaveProperty("EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID");
  expect(extra).not.toHaveProperty("EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID");
  expect(extra).not.toHaveProperty("EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID");
  expect(extra).not.toHaveProperty("EXPO_PUBLIC_CLERK_GOOGLE_IOS_URL_SCHEME");
  expect(extra.eas).toEqual({
    observe: { endpointUrl: "https://observe.invalid" },
  });
});
