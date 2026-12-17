// @effect-diagnostics nodeBuiltinImport:off -- Scans owned Web modules to guard against static @clerk/react regressions.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@clerk/react", () => {
  throw new Error("@clerk/react must not be statically loaded in pure-local mode");
});

vi.mock("../clerk/clerkLoadFailure", () => {
  throw new Error("clerkLoadFailure must not be statically loaded in pure-local mode");
});

import { ApproveAgentSurface } from "./ApproveAgentSurface";

const webSrcRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../..",
);

const PURE_LOCAL_CLERK_GUARDED_FILES = [
  "components/onboarding/WelcomePage.tsx",
  "components/auth/ApproveAgentSurface.tsx",
  "routes/welcome.tsx",
  "routes/approve-agent.tsx",
] as const;

const STATIC_CLERK_IMPORT_PATTERNS = [
  /^\s*import\s+(?!type\b)[\s\S]*?from\s+["']@clerk\/react["']/m,
  /^\s*import\s+(?!type\b)[\s\S]*?from\s+["'][^"']*clerkLoadFailure["']/m,
  /^\s*import\s+(?!type\b)[\s\S]*?from\s+["'][^"']*useT3ConnectAuthPrompt["']/m,
  /^\s*import\s+(?!type\b)[\s\S]*?from\s+["'][^"']*ApproveAgentSurface["']/m,
  /^\s*import\s+(?!type\b)[\s\S]*?from\s+["'][^"']*WelcomePage["']/m,
] as const;

describe("Pure-local Clerk bundle and runtime boundary", () => {
  it("contains zero static imports of @clerk/react or Clerk hook wrappers in WelcomePage, ApproveAgentSurface, and their routes", () => {
    for (const relPath of PURE_LOCAL_CLERK_GUARDED_FILES) {
      const source = NodeFS.readFileSync(NodePath.join(webSrcRoot, relPath), "utf8");
      for (const pattern of STATIC_CLERK_IMPORT_PATTERNS) {
        expect(source, `${relPath} must not match ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it("returns null from ApproveAgentSurface in pure-local mode without loading @clerk/react or requiring ClerkProvider", () => {
    expect(ApproveAgentSurface()).toBeNull();
  });
});
