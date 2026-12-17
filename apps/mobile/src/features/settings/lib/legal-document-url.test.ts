import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { isLegalDocumentUrl, LEGAL_URL } from "./legal-document-url";

describe("legal-document-url", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("defaults LEGAL_URL and allowlist to N1 Code repository documents instead of t3.codes", () => {
    expect(LEGAL_URL).toBe("https://github.com/LyaQanYi/N1Code/blob/main/LICENSE");
    expect(LEGAL_URL).not.toContain("t3.codes");
    expect(isLegalDocumentUrl(LEGAL_URL)).toBe(true);
    expect(isLegalDocumentUrl("https://github.com/LyaQanYi/N1Code")).toBe(true);
    expect(isLegalDocumentUrl("https://github.com/LyaQanYi/N1Code/blob/main/TRADEMARK.md")).toBe(
      true,
    );
    expect(isLegalDocumentUrl("https://github.com/LyaQanYi/N1Code/blob/main/SECURITY.md")).toBe(
      true,
    );
    expect(
      isLegalDocumentUrl("https://github.com/LyaQanYi/N1Code/blob/main/docs/user/telemetry.md"),
    ).toBe(true);
  });

  it.each([
    "https://example.com/legal",
    "https://t3.codes/legal",
    "https://t3.codes/privacy-policy",
    "https://github.com/pingdotgg/t3code/blob/main/LICENSE",
  ])("rejects a URL outside the legal-document allowlist: %s", (url) => {
    expect(isLegalDocumentUrl(url)).toBe(false);
  });

  it("resolves legal documents against EXPO_PUBLIC_MARKETING_SITE_URL when configured", async () => {
    vi.stubEnv("EXPO_PUBLIC_MARKETING_SITE_URL", "https://docs.n1code.example/site");
    vi.resetModules();
    const mod = await import("./legal-document-url");

    expect(mod.LEGAL_URL).toBe("https://docs.n1code.example/site/legal");
    expect(mod.isLegalDocumentUrl("https://docs.n1code.example/site/legal")).toBe(true);
    expect(mod.isLegalDocumentUrl("https://docs.n1code.example/site/privacy-policy")).toBe(true);
    expect(mod.isLegalDocumentUrl("https://t3.codes/legal")).toBe(false);
  });
});
