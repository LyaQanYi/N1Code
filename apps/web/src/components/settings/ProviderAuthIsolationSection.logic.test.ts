import {
  IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@n1code/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveKimiInstanceAuthSummary,
  deriveQoderInstanceAuthSummary,
  nextKimiConfigWithInheritHostAuthEnv,
  nextQoderConfigWithEdition,
} from "./ProviderAuthIsolationSection.logic";

function makeServerProvider(
  driver: "qoder" | "kimi",
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", canLogout: true },
    setup: { canAuthenticate: true, canInstall: false },
    checkedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("ProviderAuthIsolationSection.logic", () => {
  it("detects Qoder edition/binaryPath mismatch, resolves credentials dir, and hides PAT values", () => {
    const mismatched = deriveQoderInstanceAuthSummary({
      config: { edition: "global", binaryPath: "/usr/local/bin/qoderclicn" },
      environment: undefined,
      liveProvider: makeServerProvider("qoder", {
        status: "warning",
        auth: { status: "unknown", canLogout: false },
        setup: { canAuthenticate: false, canInstall: false },
        runtimePaths: { homePath: "/home/alice/.qoder", shadowHomePath: null },
      }),
    });
    expect(mismatched.mismatch).toEqual({
      configuredEdition: "global",
      inferredEdition: "cn",
      binaryPath: "/usr/local/bin/qoderclicn",
    });
    expect(mismatched.credentialsDirectory).toBe("/home/alice/.qoder/.auth");
    expect(mismatched.authSourceKind).toBe("mismatch");

    const fixedConfig = nextQoderConfigWithEdition(
      { binaryPath: "/usr/local/bin/qoderclicn" },
      "cn",
    );
    expect(fixedConfig).toEqual({
      binaryPath: "/usr/local/bin/qoderclicn",
      edition: "cn",
    });

    const cnPat = deriveQoderInstanceAuthSummary({
      config: fixedConfig,
      environment: [
        {
          name: "QODERCN_PERSONAL_ACCESS_TOKEN",
          value: "",
          sensitive: true,
          valueRedacted: true,
        },
      ],
      liveProvider: makeServerProvider("qoder", {
        auth: {
          status: "authenticated",
          type: "accessToken",
          label: "Instance env (QODERCN_PERSONAL_ACCESS_TOKEN)",
          canLogout: false,
        },
        setup: { canAuthenticate: false, canInstall: false },
        runtimePaths: { homePath: "/home/alice/.qoder-cn", shadowHomePath: null },
      }),
    });
    expect(cnPat.mismatch).toBeNull();
    expect(cnPat.credentialsDirectory).toBe("/home/alice/.qoder-cn/.auth");
    expect(cnPat.authSourceKind).toBe("instance-pat");
    expect(cnPat.accessTokenEnvName).toBe("QODERCN_PERSONAL_ACCESS_TOKEN");

    const hostPat = deriveQoderInstanceAuthSummary({
      config: { edition: "global" },
      environment: undefined,
      liveProvider: makeServerProvider("qoder", {
        auth: {
          status: "authenticated",
          type: "accessToken",
          label: "Host env (QODER_PERSONAL_ACCESS_TOKEN)",
          canLogout: false,
        },
        setup: { canAuthenticate: false, canInstall: false },
      }),
    });
    expect(hostPat.authSourceKind).toBe("host-pat");
    expect(hostPat.credentialsDirectory).toBe("~/.qoder/.auth");
  });

  it("derives Kimi host env inheritance defaults, credentials directory, and auth source accurately", () => {
    const defaultHostKey = deriveKimiInstanceAuthSummary({
      instanceId: ProviderInstanceId.make("kimi"),
      config: {},
      environment: undefined,
      liveProvider: makeServerProvider("kimi", {
        auth: {
          status: "authenticated",
          type: "apiKey",
          label: "Host env (KIMI_API_KEY)",
          canLogout: false,
        },
        setup: { canAuthenticate: false, canInstall: false },
        runtimePaths: { homePath: "/home/alice/.kimi-code", shadowHomePath: null },
      }),
    });
    expect(defaultHostKey.isDefaultInstance).toBe(true);
    expect(defaultHostKey.isIsolatedByDefault).toBe(false);
    expect(defaultHostKey.effectiveInheritHostAuthEnv).toBe(true);
    expect(defaultHostKey.homeDirectory).toBe("/home/alice/.kimi-code");
    expect(defaultHostKey.authSourceKind).toBe("host-api-key");

    const isolatedWork = deriveKimiInstanceAuthSummary({
      instanceId: ProviderInstanceId.make("kimi-work"),
      config: { homeDir: "~/kimi-work" },
      environment: undefined,
      liveProvider: makeServerProvider("kimi", {
        auth: { status: "authenticated", type: "oauth", label: "Work User", canLogout: true },
        setup: { canAuthenticate: true, canInstall: false },
        runtimePaths: { homePath: "/home/alice/kimi-work", shadowHomePath: null },
      }),
    });
    expect(isolatedWork.isDefaultInstance).toBe(false);
    expect(isolatedWork.hasCustomHomeDir).toBe(true);
    expect(isolatedWork.isIsolatedByDefault).toBe(true);
    expect(isolatedWork.effectiveInheritHostAuthEnv).toBe(false);
    expect(isolatedWork.homeDirectory).toBe("/home/alice/kimi-work");
    expect(isolatedWork.authSourceKind).toBe("isolated-oauth");

    const toggledOptIn = nextKimiConfigWithInheritHostAuthEnv({ homeDir: "~/kimi-work" }, true);
    expect(toggledOptIn).toEqual({ homeDir: "~/kimi-work", inheritHostAuthEnv: true });

    const optInSummary = deriveKimiInstanceAuthSummary({
      instanceId: ProviderInstanceId.make("kimi-work"),
      config: toggledOptIn,
      environment: undefined,
      liveProvider: makeServerProvider("kimi", {
        auth: {
          status: "authenticated",
          type: "apiKey",
          label: "Host env (KIMI_API_KEY)",
          canLogout: false,
        },
        setup: { canAuthenticate: false, canInstall: false },
      }),
    });
    expect(optInSummary.effectiveInheritHostAuthEnv).toBe(true);
    expect(optInSummary.authSourceKind).toBe("host-api-key");

    const instanceKeySummary = deriveKimiInstanceAuthSummary({
      instanceId: ProviderInstanceId.make("kimi-work"),
      config: { homeDir: "~/kimi-work" },
      environment: [{ name: "KIMI_API_KEY", value: "", sensitive: true, valueRedacted: true }],
      liveProvider: undefined,
    });
    expect(instanceKeySummary.hasInstanceApiKey).toBe(true);
    expect(instanceKeySummary.authSourceKind).toBe("instance-api-key");
  });
});
