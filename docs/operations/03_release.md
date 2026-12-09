# Release Runbook

N1 Code distributes desktop builds through **GitHub Releases** (`https://github.com/LyaQanYi/N1Code/releases`) and publishes the CLI/server package to npm as **`@n1-code/cli`** (registering the **`n1`** binary command).

Unlike upstream T3 Code, N1 Code does **not** deploy a hosted web app, cloud relay, desktop auto-update feed, or mobile App Store / Google Play listings.

## Distribution channels

- **Desktop builds (GitHub Releases):** Package platform installers using the workspace scripts (`pnpm build:desktop`, `pnpm dist:desktop:dmg:arm64`, `pnpm dist:desktop:linux`, `pnpm dist:desktop:win`) and smoke-test with `pnpm release:smoke`.
  - Confirm app name is **N1 Code**, app/bundle ID is `com.n1code.*`, icons are N1 brand assets (`pnpm icons:check`), and first launch writes only to `~/.n1` (never `~/.t3`).
- **CLI / server npm package (`@n1-code/cli`):** Published from `apps/server` (`"name": "@n1-code/cli"`, `"publishConfig": { "access": "public" }`, `"bin": { "n1": "./dist/bin.mjs" }`).
  - Users install via `npm i -g @n1-code/cli` or run once with `npx @n1-code/cli`. **Never** document `npx n1` (`n1` is an unrelated package on npm).
  - Do not publish placeholder/empty packages to npm—publish only real, verified release builds.
- **Mobile apps:** Self-built from source (`apps/mobile`, `apps/mobile-nitro`). Not published to Apple App Store or Google Play.

## Critical release invariants

- **Zero telemetry & pure-local lock:** `vp test run apps/server/src/telemetry/ZeroTelemetry.test.ts` must pass before every release. Remote desktop auto-updates stay hard-disabled (`DesktopUpdatePolicy` locked to `mode: "off"`, zero runtime `electron-updater` imports).
- **Standalone CLI archives & Node pin:** `engines.node` in root `package.json` must stay exact when building standalone Node SEA archives.
- **Smoke fixture:** `scripts/fixtures/desktop-launch` is intentionally an old SQLite snapshot to verify forward migrations on packaged builds—never regenerate it on schema changes.
- **Windows payload topology:** Windows packages the bundled server and its unpacked native modules in `resources/server.asar` (+ `server.asar.unpacked`) and embeds the matching-architecture Linux CLI archive as `resources/wsl-runtime.tar.gz` + SHA-256 sidecar (passed via `--wsl-runtime`). `scripts/build-desktop-artifact.ts` enforces structural, native-load, and WSL archive checks at build time.
- **Trademark & license compliance:** Keep `Copyright (c) 2026 T3 Tools Inc.` verbatim in `LICENSE` alongside N1 Code maintainers, preserve `third-party-licenses/`, and ensure zero user-facing T3 branding remains (`node scripts/rebrand-n1.ts --check` reports 0 pending replacements).

## Pre-release checklist

1. Run validation gates:
   ```bash
   pnpm install
   node scripts/rebrand-n1.ts --check
   vp run check:changed
   vp run i18n:check
   pnpm icons:check
   vp test run apps/server/src/telemetry/ZeroTelemetry.test.ts
   vp test run apps/server/src/git/WorktreeCollectMergeService.test.ts apps/server/src/mcp/SoloOrchestrateGating.test.ts
   ```
2. Build and smoke-test the desktop artifact (`pnpm build:desktop`, platform `dist:desktop:*`, `pnpm release:smoke`).
3. Verify CLI startup (`node apps/server/dist/bin.mjs --help`), `~/.n1` isolation, and `n1.json` / `t3.json` fallback resolution.
4. Upload verified installers to [GitHub Releases](https://github.com/LyaQanYi/N1Code/releases) and publish `@n1-code/cli` to npm (`npm publish --access public` from `apps/server` after `npm login` / trusted publishing setup).
