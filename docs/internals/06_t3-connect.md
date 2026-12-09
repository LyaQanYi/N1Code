# Cloud relay & T3 Connect (disabled in N1 Code)

Upstream's **T3 Connect** cloud relay and **Clerk** cloud authentication are **hard-disabled at compile time and runtime** in N1 Code's pure-local builds.

## Why gated stubs remain in source

To keep merge conflicts small during upstream release syncs ([`docs/operations/fork-sync.md`](../operations/fork-sync.md)), N1 Code does not strip every upstream cloud component file from the tree. Instead, it enforces compile-time and runtime hard-locks verified by [`ZeroTelemetry.test.ts`](../../apps/server/src/telemetry/ZeroTelemetry.test.ts):

- **Web compile-time lock (`apps/web/vite.config.ts`):** `VITE_CLERK_*`, `VITE_T3CODE_RELAY_URL`, `VITE_RELAY_OTLP_TRACES_*`, `VITE_HOSTED_APP_*`, and `T3CODE_DESKTOP_UPDATE_REPOSITORY` are statically replaced with `""`, allowing Vite to dead-code-eliminate `ElectronManagedAuthShell` and `BrowserManagedAuthShell` (so `ClerkProvider` never mounts).
- **Web & server runtime lock (`apps/web/src/cloud/publicConfig.ts`, `apps/server/src/cloud/publicConfig.ts`):** `hasCloudPublicConfig()` unconditionally returns `false`. All remaining UI entry points (`CommandPalette.tsx`, `SettingsSidebarNav.tsx`, `/connect`, `/approve-agent`, onboarding dialogs) are gated behind `hasCloudPublicConfig()`.
- **Desktop main & preload (`apps/desktop/src/app/DesktopClerk.ts`, `apps/desktop/src/preload.ts`, `apps/desktop/src/electron/ElectronProtocol.ts`):** Clerk preload bridge and CSP origins are removed; `DesktopClerk.ts` handles only local deep links / Codex OAuth callback handoff.

## Maintainer rules

- Never re-enable `hasCloudPublicConfig()`, add Clerk bridges to Electron, or expose cloud-relay UI entry points without gating them behind `hasCloudPublicConfig()`.
- Never ship upstream production Clerk keys or relay URLs in `.env.example` or build scripts.
- Keep direct remote access paths (LAN pairing, Tailscale HTTPS, and desktop-managed SSH) working cleanly without any cloud dependency; see [`docs/internals/05_remote.md`](./05_remote.md).
