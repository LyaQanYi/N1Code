# Release Runbook

N1 Code distributes desktop builds through **GitHub Releases** (`https://github.com/LyaQanYi/N1Code/releases`) and publishes the CLI/server package to npm as **`@n1-code/cli`** (registering the **`n1`** binary command).

Unlike upstream T3 Code, N1 Code does **not** deploy a hosted web app, cloud relay, desktop auto-update feed, or mobile App Store / Google Play listings.

## Automated on-demand release workflow (`n1-release.yml`)

N1 Code ships its own manual-only GitHub Actions workflow at [`.github/workflows/n1-release.yml`](../../.github/workflows/n1-release.yml) running on standard GitHub-hosted runners (`macos-26`, `ubuntu-24.04`, `ubuntu-24.04-arm`, `windows-latest`, `windows-11-arm`). Upstream's Blacksmith-based `release.yml` is intentionally left untouched (and auto-skipped on `LyaQanYi/N1Code`) to keep upstream merges conflict-free.

### Triggering a release (maintainer or agent)

1. Confirm the target semver version with the maintainer (without leading `v`, e.g. `0.1.2-beta.1` for a prerelease or `0.1.2` for a stable release) and align workspace manifests:
   ```bash
   node scripts/update-release-package-versions.ts <version>
   ```
2. Run pre-release verification gates locally:
   ```bash
   pnpm install
   node scripts/rebrand-n1.ts --check
   vp run knip:check
   vp run i18n:check
   pnpm icons:check
   vp test run \
     apps/server/src/telemetry/ZeroTelemetry.test.ts \
     apps/server/src/git/WorktreeCollectMergeService.test.ts \
     apps/server/src/mcp/SoloOrchestrateGating.test.ts
   ```
3. Commit and push `main` to `origin` (`LyaQanYi/N1Code`).
4. Dispatch the workflow (**default to Pre-release unless the maintainer explicitly asks for `latest`**):
   ```bash
   gh workflow run n1-release.yml --repo LyaQanYi/N1Code \
     -f version=<version> \
     -f publish_github_release=true \
     -f publish_npm=false \
     -f draft=false \
     -f prerelease=true
   ```
   - `prerelease=true` (default): marks the GitHub Release as a **Pre-release** (not `Latest`) and publishes npm under dist-tag `next`. Must be paired with a prerelease version suffix (e.g. `0.1.2-beta.1`, `0.1.2-preview.1`, `0.1.2-nightly.20261217`). Pass `-f prerelease=false` **only** when the maintainer explicitly requests a `latest` / stable release, paired with a plain semver without a suffix (e.g. `0.1.2`). The workflow fails validation if `prerelease` and the version suffix disagree.
   - `publish_github_release=true`: validates fork invariants, builds unsigned desktop installers for **macOS ARM64** (`.dmg`, `.zip`), **Linux x64** (`.AppImage`, `.deb`), and **Windows x64** (NSIS `.exe`) plus standalone CLI archives (`darwin-arm64`, `linux-x64`, `linux-arm64`, `win32-x64`, `win32-arm64`), smoke-tests the CLI archives, generates `SHA256SUMS` / `SHA256SUMS.txt`, and creates/updates GitHub Release `v<version>`. Requires no extra secrets (uses `GITHUB_TOKEN`).
   - `publish_npm=true`: builds `@n1-code/cli`, stages a clean public package via `scripts/stage-n1-cli-npm.ts`, and runs `npm publish --access public --tag <next|latest>`. Configure **npm Trusted Publishing** for `LyaQanYi/N1Code` + `.github/workflows/n1-release.yml` on npmjs.org (recommended, uses OIDC `--provenance` with no static token), or add an `NPM_TOKEN` repository secret.
5. Watch the run until completion:
   ```bash
   gh run list --workflow n1-release.yml --repo LyaQanYi/N1Code --limit 1
   gh run watch <run-id> --repo LyaQanYi/N1Code
   ```

## Local builds & manual npm publishing

### Desktop installers

Package platform installers locally (`release/`):

```bash
pnpm build:desktop
pnpm dist:desktop:dmg:arm64   # macOS ARM64
pnpm dist:desktop:linux       # Linux x64 AppImage
pnpm dist:desktop:win:x64     # Windows x64 NSIS
pnpm release:smoke
```

Confirm app name is **N1 Code**, app/bundle ID is `com.n1code.*`, icons are N1 brand assets (`pnpm icons:check`), and first launch writes only to `~/.n1` (never `~/.t3`).

### CLI / server npm package (`@n1-code/cli`)

Because `apps/server/package.json` contains internal `workspace:*` and `catalog:` specifiers used during monorepo development, **never** run `npm publish` directly inside `apps/server`. Always stage a clean package first with [`scripts/stage-n1-cli-npm.ts`](../../scripts/stage-n1-cli-npm.ts), which copies `apps/server/dist`, `README.md`, `LICENSE`, and keeps only the resolved public external runtime dependencies from `scripts/lib/cli-external-packages.ts`:

```bash
vp run --filter @n1-code/cli build
node scripts/stage-n1-cli-npm.ts --output-dir .npm-stage --version <version>
cd .npm-stage && npm publish --dry-run
npm publish --access public
cd .. && rm -rf .npm-stage
```

Users install via `npm i -g @n1-code/cli` or run once with `npx @n1-code/cli`. **Never** document `npx n1` (`n1` is an unrelated package on npm).

### Mobile apps

Self-built from source (`apps/mobile`, `apps/mobile-nitro`). Not published to Apple App Store or Google Play.

## Critical release invariants

- **Zero telemetry & pure-local lock:** `vp test run apps/server/src/telemetry/ZeroTelemetry.test.ts` must pass before every release. Remote desktop auto-updates stay hard-disabled (`DesktopUpdatePolicy` locked to `mode: "off"`, zero runtime `electron-updater` imports).
- **Smoke fixture:** `scripts/fixtures/desktop-launch` is intentionally an old SQLite snapshot to verify forward migrations on packaged builds—never regenerate it on schema changes.
- **Trademark & license compliance:** Keep `Copyright (c) 2026 T3 Tools Inc.` verbatim in `LICENSE` alongside N1 Code maintainers, preserve `third-party-licenses/`, and ensure zero user-facing T3 branding remains (`node scripts/rebrand-n1.ts --check` reports 0 pending replacements).
- **Release channel invariant:** `n1-release.yml` enforces that `prerelease=true` always carries a SemVer prerelease suffix (`-beta.*`, `-preview.*`, `-nightly.*`, etc.) and `prerelease=false` never does, so an installed version string uniquely identifies its update channel. This invariant relies on `n1-release.yml` being the sole release entry point—creating a GitHub Release manually or toggling its `prerelease` flag afterward breaks channel consistency.
- **State isolation & upgrade migration (`~/.t3` → `~/.n1`):** N1 Code writes exclusively to `~/.n1` (desktop state under `~/.n1/userdata`, dev state under `~/.n1/dev` or `<worktree>/.n1/userdata`) and intentionally never mutates `~/.t3` automatically so co-installed upstream T3 Code remains untouched. Users upgrading from an earlier N1 Code preview that stored data in `~/.t3/userdata` can migrate manually while N1 Code is stopped by copying `~/.t3/userdata` to `~/.n1/userdata` (or launching with `T3CODE_HOME=~/.t3/userdata`). Re-running CLI command install or boot service install/uninstall automatically cleans up legacy N1-owned `t3` symlinks and `t3code` service units without touching upstream T3 Code installations.
