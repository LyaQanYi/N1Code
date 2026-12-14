import { afterEach, expect, it, vi } from "vite-plus/test";

let mockedRepoEnv: Record<string, string | undefined> = {};

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ APP_VARIANT: process.env.APP_VARIANT, ...mockedRepoEnv }),
}));

afterEach(() => {
  mockedRepoEnv = {};
  vi.unstubAllEnvs();
});

async function loadConfig(
  variant: string | undefined,
  repoEnv: Record<string, string | undefined> = {},
) {
  vi.resetModules();
  mockedRepoEnv = repoEnv;
  vi.stubEnv("APP_VARIANT", variant);
  return await import("./app.config.ts");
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
    const { default: config } = await loadConfig(value);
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
  vi.stubEnv("T3CODE_RELAY_URL", undefined);
  vi.stubEnv("EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY", undefined);
  vi.stubEnv("EXPO_PUBLIC_OTLP_TRACES_TOKEN", undefined);

  const { default: config, CLOUD_FEATURES_ENABLED } = await loadConfig("production", {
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
  expect(CLOUD_FEATURES_ENABLED).toBe(false);
  expect(process.env.T3CODE_RELAY_URL).toBeUndefined();
  expect(process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY).toBeUndefined();
  expect(process.env.EXPO_PUBLIC_OTLP_TRACES_TOKEN).toBeUndefined();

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
