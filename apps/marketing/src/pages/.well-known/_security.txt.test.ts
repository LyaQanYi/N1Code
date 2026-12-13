import { describe, expect, it } from "vite-plus/test";

import { absoluteUrl } from "../../lib/seo";
import { GET } from "./security.txt";

describe(".well-known/security.txt", () => {
  it("points vulnerability reports to N1 Code security advisories with zero upstream t3.codes references", async () => {
    const response = await GET({} as Parameters<typeof GET>[0]);
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");

    const body = await response.text();
    expect(body).toContain("Contact: https://github.com/LyaQanYi/N1Code/security/advisories/new");
    expect(body).toContain(`Policy: ${absoluteUrl("/security-policy")}`);
    expect(body).toContain(`Canonical: ${absoluteUrl("/.well-known/security.txt")}`);
    expect(body).toContain("Preferred-Languages: en");
    expect(body).toMatch(/^Expires: \d{4}-\d{2}-\d{2}T/m);
    expect(body.toLowerCase()).not.toContain("t3.codes");
  });
});
