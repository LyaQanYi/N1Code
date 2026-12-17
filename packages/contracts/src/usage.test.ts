import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { USAGE_CONTRACT_VERSION, UsageSummary } from "./usage.ts";

const decodeUsageSummary = Schema.decodeUnknownSync(UsageSummary);

const baseSummary = {
  contractVersion: USAGE_CONTRACT_VERSION,
  readAt: "2026-08-02T12:00:00.000Z",
  timeZone: "UTC",
  sinceDay: "2026-07-31",
  untilDay: "2026-08-02",
  buckets: [],
  sources: [],
  pricing: {
    status: "cached" as const,
    source: "https://example.com/rates.json",
    fetchedAt: "2026-08-02T12:00:00.000Z",
    knownModels: 1,
  },
  scanDurationMs: 12,
};

describe("UsageSummary", () => {
  it("decodes supportedProviders and unsupportedProviders while remaining compatible with older servers", () => {
    const legacy = decodeUsageSummary(baseSummary);
    expect(legacy.supportedProviders).toBeUndefined();
    expect(legacy.unsupportedProviders).toBeUndefined();

    const current = decodeUsageSummary({
      ...baseSummary,
      supportedProviders: [
        { driver: "codex", displayName: "Codex", enabled: true, usageProvider: "codex" },
        {
          driver: "claudeAgent",
          displayName: "Claude",
          enabled: true,
          usageProvider: "claude",
        },
        { driver: "future", displayName: "Future", enabled: true, usageProvider: "future_unknown" },
      ],
      unsupportedProviders: [
        { driver: "zcode", displayName: "ZCode", enabled: true },
        { driver: "step", displayName: "Step Code", enabled: false },
        { driver: "123-invalid-slug", displayName: "Bad", enabled: true },
      ],
    });

    expect(current.supportedProviders).toEqual([
      { driver: "codex", displayName: "Codex", enabled: true, usageProvider: "codex" },
      { driver: "claudeAgent", displayName: "Claude", enabled: true, usageProvider: "claude" },
    ]);
    expect(current.unsupportedProviders).toEqual([
      { driver: "zcode", displayName: "ZCode", enabled: true },
      { driver: "step", displayName: "Step Code", enabled: false },
    ]);
  });
});
