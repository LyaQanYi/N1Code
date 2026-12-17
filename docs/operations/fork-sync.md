# Upstream Fork Sync Runbook

This runbook documents how N1 Code merges upstream [T3 Code](https://github.com/pingdotgg/t3code) releases while preserving N1 Code's branding, pure-local/zero-telemetry guarantees, orchestration features, and native CLI providers.

## Sync cadence & GHSA fast-track

- **Release-driven merges:** Sync against upstream **release tags** on demand—do not continuously chase upstream `main` commits.
- **Skipping releases is fine:** If an upstream release contains neither security fixes nor features N1 Code wants, skip it and merge a later tag.
- **GHSA fast-track (exception):** Whenever upstream publishes a **GitHub Security Advisory (GHSA)** or security-fix release affecting dependencies, server/auth boundaries, or runtime code shipped in N1 Code, start a fast-track sync immediately rather than waiting for the next feature milestone.

## Current baseline

- **Upstream remote:** `upstream` → `https://github.com/pingdotgg/t3code.git` (not configured in a fresh clone; add once locally in Step 1).
- **N1 snapshot root (`LAST_SYNC_COMMIT` for the first sync):** `4ce1f8f8f86a5cd65f8de6d11ddc51b48540622d` (`chore: import N1 Code snapshot based on T3 Code v0.1.13`). This commit has **zero parents** (an orphan snapshot import that already includes N1 Code's initial fork additions such as the 6 native CLI providers).
- **Upstream baseline (`PREV_UPSTREAM` / local `fork-base` tag):** `8c8a8fc65dee79fea62afe6ce8ffa110d7e8fe38` (upstream commit carrying package version `0.1.13`, between `v0.1.14` and `v0.1.15-nightly.20261205.5786`). `fork-base` is a **local-only** tag (not pushed to `origin`, so `LyaQanYi/N1Code` stays decoupled from upstream's commit DAG); update this section on every sync PR so fresh clones always know the exact baseline.
- **Semantic delta archive:** `.plans/fork-delta.txt` (gitignored, generated in Step 5 before replaying `scripts/rebrand-n1.ts`).

> **Why direct `git merge <tag>` fails:** Because N1 Code's root commit `4ce1f8f8` has no parent, `main` and `pingdotgg/t3code` have unrelated histories. Running `git merge <tag>` fails with `fatal: refusing to merge unrelated histories`, and `git merge --allow-unrelated-histories` without a merge-base produces repo-wide `add/add` conflicts and pulls upstream's entire commit DAG into `main`. The procedure below uses a **temporary local synthetic merge-base (`git replace --graft`) + `git merge --squash`** inside an isolated worktree so Git's ORT 3-way merge handles renames, binary updates, and conflicts cleanly **without rewriting published `main` history** or importing upstream's DAG.

## Step-by-step sync procedure

### 1. Add/fetch `upstream`, verify the baseline tree, and pick a target tag

On a fresh clone, configure `upstream` once and fetch upstream branches and release tags:

```bash
git remote get-url upstream >/dev/null 2>&1 || git remote add upstream https://github.com/pingdotgg/t3code.git
git fetch upstream --tags
git tag -l 'v*' | sort -V | tail -20
```

Set the anchor variables for this sync and verify the baseline before modifying anything:

```bash
# On the first sync, LAST_SYNC_COMMIT is the orphan snapshot root (4ce1f8f8...).
# On subsequent syncs, point it to the previous "merge: sync upstream T3 Code ..." commit on main.
LAST_SYNC_COMMIT=$(git log --grep='^merge: sync upstream T3 Code ' -n 1 --format=%H main)
: "${LAST_SYNC_COMMIT:=$(git rev-list --max-parents=0 main)}"

# Must match the Upstream baseline recorded above (or the exact upstream tag/SHA verified below).
PREV_UPSTREAM=8c8a8fc65dee79fea62afe6ce8ffa110d7e8fe38
TARGET_TAG=v0.1.15   # replace with the chosen upstream release tag

# Verify baseline alignment against the snapshot root (on the first sync, diff should only reflect
# intentional N1 snapshot additions such as the 6 fork providers—not unexpected upstream drift).
git diff --stat "$PREV_UPSTREAM" "$LAST_SYNC_COMMIT" -- . ':!packages/provider-*' | tail -30

# Pin/refresh the local-only fork-base tag and inspect the upstream delta.
git tag -f fork-base "$PREV_UPSTREAM"
git log --oneline fork-base.."$TARGET_TAG" | head -40
git diff --stat fork-base "$TARGET_TAG" -- apps packages pnpm-workspace.yaml | tail -20
```

### 2. Create an isolated sync worktree next to this checkout

Keep your main worktree clean and put the temporary sync worktree next to it (never in `/tmp`, per `AGENTS.md`):

```bash
SYNC_DIR="../N1Code-sync-${TARGET_TAG}"
git worktree add -b "sync/upstream-${TARGET_TAG}" "$SYNC_DIR" main
```

Run Steps 3–8 inside `"$SYNC_DIR"`.

### 3. Apply upstream changes via temporary local graft + 3-way ORT squash merge

Temporarily graft `PREV_UPSTREAM` as an ancestor of `LAST_SYNC_COMMIT` in local `.git/refs/replace/` (zero commits on `main` are rewritten), run Git's full ORT 3-way merge with `--squash`, and immediately delete the temporary graft:

```bash
# Works identically in bash, zsh, and sh for 0-parent (4ce1f8f8) and 1-2-parent sync commits.
# shellcheck disable=SC2046
git replace --graft "$LAST_SYNC_COMMIT" $(git show -s --format=%P "$LAST_SYNC_COMMIT") "$PREV_UPSTREAM"

# Run 3-way ORT merge without pulling upstream's commit DAG into main.
# Expect exit code 1 when conflicts need resolution in Step 4.
git merge --squash "$TARGET_TAG" || true

# Remove the temporary local graft immediately; staged index entries and conflict stages remain intact.
git replace -d "$LAST_SYNC_COMMIT"
git replace -l   # Must print nothing
```

> **Alternative for narrow single-commit GHSA security hotfixes:** If you are cherry-picking a tiny security fix rather than syncing a full release tag, you can skip the graft and apply the exact upstream commit range directly (works because `git fetch upstream` populated the ancestor blobs locally):
>
> ```bash
> git diff --binary --full-index <fix-sha>^..<fix-sha> -- <affected-paths> | git apply --3way
> ```
>
> Note that `git apply --3way` aborts atomically if any touched file has a `modify/delete` conflict; use the temporary graft + `git merge --squash` workflow above for full release syncs.

### 4. Resolve conflicts: mechanical renames vs. semantic fork zones

List all unresolved conflicts with `git diff --name-only --diff-filter=U`, then apply two strict rules:

#### Rule A — Mechanical rename conflicts: take upstream, then replay `rebrand-n1.ts`

Because renaming the upstream `@t3tools` scope → `@n1code` scope and `t3` → `@n1-code/cli` (`bin: n1`) touches ~4,777 files, **never hand-merge mechanical rename conflicts**. On any file whose only fork difference is package-scope or CLI-name rebranding, accept upstream's content:

```bash
git checkout --theirs <path>
git add <path>
```

You will digest all restored `@t3tools` scope / `t3` references (plus any brand-new upstream files) uniformly in Step 6 with `node scripts/rebrand-n1.ts`.

#### Rule B — High-risk semantic conflict zones: merge carefully by hand

**Never blindly take `--theirs`** in the areas below (derived from `.plans/fork-delta.txt`). When upstream refactors these paths, port N1 Code's semantics onto upstream's structure:

| Semantic Zone                                              | Key Paths to Protect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Fork Invariant                                                                                                                                                                                                               |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Zero telemetry & pure-local locks**                      | `apps/server/src/telemetry/{AnalyticsService,AnalyticsService.test,ZeroTelemetry.test}.ts`, `packages/shared/src/{otelEnvironment,relayTracing}.ts`, `apps/server/src/observability/Observability.ts`, `apps/server/src/serverLogger.ts`, `apps/desktop/src/app/{DesktopObservability,DesktopClerk}.ts`, `apps/desktop/src/preload.ts`, `apps/desktop/src/electron/{ElectronProtocol,ElectronUpdater}.ts`, `apps/desktop/src/updates/DesktopUpdatePolicy.ts`, `apps/web/vite.config.ts`, `apps/web/src/cloud/publicConfig.ts`, `apps/server/src/cloud/publicConfig.ts`, `apps/web/src/components/{CommandPalette,settings/SettingsSidebarNav}.tsx`, `.env.example` | PostHog no-op, OTLP & RelayTracing hard-locked off, Clerk compile+runtime disabled (`hasCloudPublicConfig() === false`), desktop auto-updater locked `mode: "off"` across 3 layers, zero upstream secrets in `.env.example`. |
| **Orchestration v2 & `Solo` / `Orchestrate`**              | `apps/server/src/orchestration-v2/` (`ProviderTurnStartService.ts`, `Orchestrator.ts`, `ProjectionStore.ts`, `Adapters/*`), `packages/contracts/src/{orchestrationV2,orchestratorMcp}.ts`, `packages/provider-core/src/server/orchestrationInstructions.ts` _(model-facing — check `evals/README.md`)_, `apps/web/src/components/chat/OrchestrationModeToggle.tsx`, `apps/web/src/components/settings/OrchestrationSettingsPanel.tsx`, `apps/web/src/components/WorkspaceSplitView.tsx`, `apps/web/src/workspaceSplit{Layout,Store}.ts`                                                                                                                            | Preserve `Solo` / `Orchestrate` mode switching, Lead CLI instructions, and split-pane orchestration UI.                                                                                                                      |
| **MCP `Solo` / `Orchestrate` gating**                      | `apps/server/src/mcp/{OrchestratorMcpService,SoloOrchestrateGating.test,McpHttpServer,McpInvocationContext,McpToolAccess,McpToolExposure}.ts`, `apps/server/src/mcp/toolkits/orchestrator/{handlers,tools}.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Delegation tools stay hidden in `Solo` mode and exposed in `Orchestrate` mode.                                                                                                                                               |
| **Safe worktree collection & merge (`collect_and_merge`)** | `apps/server/src/git/WorktreeCollectMergeService.ts`, `apps/server/src/git/WorktreeCollectMergeService.test.ts`, `apps/web/src/components/chat/WorktreeMergeToParentControl.tsx`, `packages/contracts/src/git.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Per-repo serialized merge mutex, dirty working tree check, `diff_only` / `squash` / `merge` (`--no-ff`), automatic `git merge --abort` / `git reset --merge` recovery.                                                       |
| **6 fork-native CLI providers**                            | `packages/provider-{zcode,step,qoder,kimi,minimax,codebuddy}/`, plus wiring in `apps/server/src/provider/builtInDrivers.ts`, `apps/server/package.json`, `packages/client-runtime/src/providerClients.ts`, `packages/contracts/src/{model,providerPolicy,settings}.ts`, `apps/web/src/providerModels.ts`, `apps/server/src/policy/managedProviders.ts`                                                                                                                                                                                                                                                                                                             | Keep all 6 native provider packages registered in contracts, server driver list, managed policy, and web/client model catalogs.                                                                                              |
| **Branding, identity, data dir & config**                  | `README.md`, `AGENTS.md`, `LICENSE`, `docs/`, `assets/`, `scripts/export-brand-icons.ts`, `scripts/build-desktop-artifact.ts`, `apps/desktop/src/snapShot/`, `apps/{web,mobile,desktop}/src/i18n/translations/*.json`, `apps/server/src/os-jank.ts`, `apps/server/src/cli/browser.ts`, `apps/server/src/workspace/{WorkspaceFolders,TaskFolders}.ts`                                                                                                                                                                                                                                                                                                               | Preserve `Copyright (c) 2026 T3 Tools Inc.` in `LICENSE` + `third-party-licenses/`; keep `com.n1code.*`, N1 icons/translations, `~/.n1` data dir, and `n1.json` (with `t3.json` fallback).                                   |

Also inspect any newly added upstream files for new Clerk/relay entry points, telemetry hooks, background fetches (update `docs/user/telemetry.md` if a new non-telemetry read-only public fetch is adopted), or dormant `infra/*` changes (preserve local `infra/*` isolation in root `package.json`, `vite.config.ts`, and `infra/relay/src/clientConfig.ts`).

### 5. Snapshot the pre-rebrand semantic delta (BEFORE replaying `rebrand-n1.ts`)

Finish resolving conflicts and commit the pre-rebrand sync **before** replaying `scripts/rebrand-n1.ts` onto the newly synced upstream files:

```bash
git add -A
git commit -m "chore(sync): apply upstream T3 Code ${TARGET_TAG} (pre-rebrand)"
mkdir -p .plans
git diff "$TARGET_TAG" HEAD --stat -- . ':!.repos' > .plans/fork-delta.txt
```

Generating `.plans/fork-delta.txt` **before** replaying `rebrand-n1.ts` keeps newly introduced upstream files out of the diff before mechanical `@t3tools` → `@n1code` scope renames land, so the semantic fork surface stays inspectable.

### 6. Replay `scripts/rebrand-n1.ts` and verify idempotency

Preview, apply, and verify zero remaining hits:

```bash
node scripts/rebrand-n1.ts --check
node scripts/rebrand-n1.ts
node scripts/rebrand-n1.ts --check   # Must report: Files to change: 0 / Total replacements: 0
```

`scripts/rebrand-n1.ts` applies six targeted, idempotent rules (`scope`, `server-manifest`, `server-service-keys`, `workspace-filters`, `task-graph`, `workspace-package-refs`) across source, config, Markdown, shell, Astro (`.astro`), and PowerShell (`.ps1`) files while intentionally excluding `LICENSE`, `third-party-licenses/`, `patches/`, `pnpm-lock.yaml`, `.astro/` build caches, i18n JSON files, and preserved replay fixture literals. **Never** run a bare global `t3` → `n1` replacement.

If upstream added new user-facing copy in `apps/{web,mobile,desktop}/src/i18n/translations/*.json`, update only the brand strings ("T3 Code" → "N1 Code", `t3` command examples → `n1`) separately.

### 7. Run `pnpm install` and review `patches/`

```bash
pnpm install
```

All patches under `patches/` are inherited from upstream and documented with purpose, tracking context, and removal conditions in `pnpm-workspace.yaml` (`patchedDependencies` and `overrides`). If upstream bumped a patched dependency version, `pnpm install` will fail loudly on patch application:

1. Open `pnpm-workspace.yaml` and read the rationale and removal-condition comment above the failing entry in `patchedDependencies` / `overrides`.
2. Decide whether to follow upstream's updated version and patch file directly (usual case), drop a patch whose exit condition is now met, or re-port the patch if N1 Code carries a fork-specific adjustment.
3. Re-run `pnpm install` until all patches apply cleanly and `pnpm-lock.yaml` is up to date.

Update the **Current baseline** section at the top of this runbook with the new `PREV_UPSTREAM` tag/SHA, then commit the rebrand replay, baseline metadata, and lockfile/patch updates cleanly:

```bash
git add -A
git commit -m "chore: replay N1 rebrand and update lockfile after ${TARGET_TAG} sync"
```

### 8. N1 post-sync audit checklist & minimum verification gate

Every upstream sync must pass every command and audit item below before merging back to `main`:

```bash
# 1. Rebrand replay & static workspace hygiene
node scripts/rebrand-n1.ts --check
vp run knip:check
vp run check:changed
vp run typecheck

# 2. Pure-local & zero-telemetry invariants (PostHog, OTLP, RelayTracing, Clerk, desktop auto-updater)
vp test run apps/server/src/telemetry/ZeroTelemetry.test.ts

# 3. Worktree merge safety & Solo/Orchestrate MCP gating
vp test run apps/server/src/git/WorktreeCollectMergeService.test.ts apps/server/src/mcp/SoloOrchestrateGating.test.ts

# 4. n1.json project config (with t3.json fallback) & 6 fork-native CLI providers
vp test run apps/server/src/workspace/WorkspaceFolders.test.ts
vp test run packages/provider-zcode packages/provider-step packages/provider-qoder packages/provider-kimi packages/provider-minimax packages/provider-codebuddy
```

_(Full `vp run typecheck` is warranted here because an upstream sync + rebrand replay is a global cross-package change. Default `vp run typecheck` excludes dormant `infra/*`; run `vp run typecheck:infra` as well if `infra/` changed.)_

When translations or icons changed during the sync, also run:

```bash
vp run i18n:check
pnpm icons:check
```

Audit checklist (confirm before merging):

- [ ] **Rebrand replay clean:** `node scripts/rebrand-n1.ts --check` reports `Files to change: 0 / Total replacements: 0`.
- [ ] **Zero telemetry & pure-local gates intact:** `ZeroTelemetry.test.ts` passes; no newly introduced Clerk, PostHog, OTLP, Relay, or auto-updater runtime entry points; `.env.example` contains no upstream secrets; `infra/relay/src/clientConfig.ts` still blocks accidental root `.env` overwrites.
- [ ] **Worktree merge safety intact:** `WorktreeCollectMergeService.test.ts` passes; per-repo merge mutex, dirty-tree check, and automatic conflict abort recovery remain intact.
- [ ] **`n1.json` & `~/.n1` isolation intact:** `n1.json` takes precedence over `t3.json` fallback, and dev/CLI runtime paths write only under `~/.n1` (zero writes to `~/.t3`).
- [ ] **All 6 fork-native CLI providers intact:** `provider-zcode`, `provider-step`, `provider-qoder`, `provider-kimi`, `provider-minimax`, and `provider-codebuddy` remain wired across `packages/contracts`, `apps/server/src/provider/builtInDrivers.ts`, `apps/server/src/policy/managedProviders.ts`, `packages/client-runtime`, and `apps/web/src/providerModels.ts`, and their tests pass.
- [ ] **GitHub Actions workflows audited:** Any newly added upstream-only `.github/workflows/*.yml` files are kept intact in git and disabled on `LyaQanYi/N1Code` per [Disabling redundant upstream GitHub Actions workflows](#disabling-redundant-upstream-github-actions-workflows).

#### Local dev smoke check

Start an isolated dev instance (never against `~/.n1/userdata` or `~/.t3/userdata`) and walk the core fork paths using the free **`Replay (dev)`** provider:

1. **Solo mode:** Start a chat and verify delegation tools stay hidden.
2. **Orchestrate mode:** Launch two parallel worktree tasks and confirm orchestration runs cleanly.
3. **`collect_and_merge`:** Run one `squash` merge and one `--no-ff` merge cleanly; induce a deliberate conflict and confirm automatic `git merge --abort` leaves the working tree clean.
4. **Identity isolation:** Verify `node apps/server/dist/bin.mjs --help` shows the `n1` CLI, dev data writes only to the isolated / `~/.n1` home with zero writes to `~/.t3`, and `n1.json` (plus `t3.json` fallback) loads as expected.

### 9. Merge back to `main`, remove the sync worktree, and advance local `fork-base`

Return to your primary checkout once the verification gate, audit checklist, and smoke check are green:

```bash
git checkout main
git merge --no-ff -m "merge: sync upstream T3 Code ${TARGET_TAG}" "sync/upstream-${TARGET_TAG}"
git worktree remove "../N1Code-sync-${TARGET_TAG}"
git branch -d "sync/upstream-${TARGET_TAG}"
git tag -f fork-base "$TARGET_TAG"
git replace -l   # Must print nothing
```

Keep `.plans/fork-delta.txt` local and untracked (ignored by `.gitignore`). Published `main` history is preserved untouched—never force-push `main`, and never push the local `fork-base` tag to `origin`.

## Retained gated upstream modules & `knip.jsonc` policy

N1 Code hard-disables upstream **Clerk cloud auth**, **T3 Connect cloud relay (`infra/relay/`)**, **external OTLP exporters**, and **remote desktop auto-updates** at compile time and runtime (enforced by `apps/server/src/telemetry/ZeroTelemetry.test.ts`), **without deleting the underlying upstream source trees**.

### Why they are retained

- **Minimize upstream merge conflicts:** Upstream T3 Code updates settings, auth, relay, and observability frequently. Mass-deleting dormant upstream files creates recurring `modify/delete` conflicts on every release merge.
- **Avoid breaking shared local paths:** `apps/server/src/cloud/` mixes cloud-relay code with local background-service/preflight/pairing helpers, and `Observability` shares the local `server.trace.ndjson` span infrastructure.
- **Reversible decision:** Keeping dormant modules behind compile/runtime gates is a two-way door; they can be stripped later if N1 Code ever stops merging upstream releases.

### Rules for future agents

- **Do not delete retained upstream cloud/relay/OTLP modules** as unsolicited "dead-code cleanup" unless the maintainer explicitly chooses to stop syncing upstream releases.
- **Do not re-enable or wire them into runtime paths** (`ZeroTelemetry.test.ts` must remain green).
- **Keep `knip:check` green via scoped `knip.jsonc` exemptions:** Dormant upstream files and exports gated off by pure-local mode are explicitly listed with file-scoped `ignore` / `ignoreIssues` entries in [`knip.jsonc`](../../knip.jsonc) so `vp run knip:check` and Git pre-commit hooks pass natively without weakening dead-code detection on new code.
- **Clean genuine clutter immediately:** Stray compiled `.d.ts` files, truly unused `package.json` dependencies (e.g., unused desktop Clerk packages), and duplicate/dead exports in fork-owned code should be removed rather than added to `knip.jsonc`. If a future upstream merge introduces newly gated dormant files, add narrowly scoped, commented entries to `knip.jsonc` instead of bypassing hooks with `--no-verify`.

## Disabling redundant upstream GitHub Actions workflows

Like dormant cloud/relay source modules, upstream workflow files under `.github/workflows/` are **kept intact in git** (do not delete or edit upstream `release.yml`, `windows-tests.yml`, or upstream PR/mobile/relay workflows) so future upstream release merges avoid recurring `modify/delete` conflicts.

Because scheduled and PR-triggered upstream workflows (`release.yml` every 30 minutes, `pr-limits.yml`, `pr-size.yml`, `stale-needs-more-info.yml`, `relay-preview-cleanup.yml`, `pr-vouch.yml`, etc.) still enqueue noisy skipped/failed runs on `LyaQanYi/N1Code`, maintainers should disable them once in GitHub Actions settings (or via `gh workflow disable`) while keeping N1 Code's active workflows enabled (`ci.yml`, `n1-windows-tests.yml`, `n1-release.yml`, plus optional `agent-context-budget.yml` and `thread-transfer-report.yml`):

```bash
# Disable scheduled / high-noise upstream workflows
for wf in \
  release.yml \
  stale-needs-more-info.yml \
  relay-preview-cleanup.yml \
  mobile-android-apk.yml \
  pr-limits.yml; do
  gh workflow disable "$wf" --repo LyaQanYi/N1Code
done

# Disable PR / push / issue-triggered upstream workflows (relay, Vercel, EAS, vouching, Blacksmith previews)
for wf in \
  deploy-relay.yml \
  desktop-macos-preview.yml \
  desktop-macos-preview-publish.yml \
  issue-labels.yml \
  issue-vouch.yml \
  mobile-dev-client.yml \
  mobile-eas-preview.yml \
  mobile-eas-preview-fork.yml \
  mobile-eas-production.yml \
  mobile-fingerprint-check.yml \
  mobile-fingerprint-label.yml \
  mobile-nitro-cd.yml \
  pr-size.yml \
  pr-vouch.yml \
  relay-preview.yml \
  web-preview.yml; do
  gh workflow disable "$wf" --repo LyaQanYi/N1Code
done

# Optional: hide manual/reusable upstream workflows superseded by n1-windows-tests.yml and n1-release.yml
for wf in \
  windows-tests.yml \
  mobile-showcase-screenshots.yml \
  publish-aur.yml \
  mobile-eas-preview-build.yml \
  mobile-eas-production-build.yml \
  release-desktop.yml; do
  gh workflow disable "$wf" --repo LyaQanYi/N1Code
done
```

Verify the remaining active workflows with `gh workflow list --repo LyaQanYi/N1Code`. After any upstream sync that adds a new upstream-only workflow file, disable the newly added workflow using the same command.

## Operational guardrails

- **Never `pkill -f`** or kill processes by name/path pattern—kill only PIDs you spawned.
- **Never touch live databases** (`~/.n1/userdata` or `~/.t3/userdata`)—copy `statev2.sqlite` to an isolated scratch path for testing.
- **Never set `VITE_HTTP_URL` or `VITE_WS_URL`** in dev mode.
- **Never remove upstream MIT copyright notices** in `LICENSE` or `third-party-licenses/`.
