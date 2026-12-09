# Upstream Fork Sync Runbook

This runbook documents how N1 Code merges upstream [T3 Code](https://github.com/pingdotgg/t3code) releases while preserving N1 Code's branding, pure-local/zero-telemetry guarantees, orchestration features, and native CLI providers.

## Sync cadence & GHSA fast-track

- **Release-driven merges:** Sync against upstream **release tags** on demand—do not continuously chase upstream `main` commits.
- **Skipping releases is fine:** If an upstream release contains neither security fixes nor features N1 Code wants, skip it and merge a later tag.
- **GHSA fast-track (exception):** Whenever upstream publishes a **GitHub Security Advisory (GHSA)** or security-fix release affecting dependencies, server/auth boundaries, or runtime code shipped in N1 Code, start a fast-track sync immediately rather than waiting for the next feature milestone.

## Current baseline

- **Upstream remote:** `upstream` → `https://github.com/pingdotgg/t3code.git`
- **Anchor tag (`fork-base`):** Currently pinned to `8c8a8fc6` (`8c8a8fc65dee79fea62afe6ce8ffa110d7e8fe38`, between `v0.1.14` and `v0.1.15-nightly.20261205.5786`).
- **Semantic delta archive:** `.plans/fork-delta.txt` (gitignored, generated with `git diff fork-base HEAD --stat -- . ':!.repos'`).

## Step-by-step merge procedure

### 1. Fetch upstream releases and pick a target tag

```bash
git fetch upstream --tags
git tag -l 'v*' | sort -V | tail -20
```

Inspect what changed upstream since `fork-base` before starting:

```bash
git log --oneline fork-base..<tag> | head -40
git diff --stat fork-base <tag> -- apps packages pnpm-workspace.yaml | tail -20
```

### 2. Create a sync branch and merge the tag

```bash
git checkout -b sync/upstream-<version> main
git merge <tag>
```

### 3. Resolve conflicts: mechanical renames vs. semantic fork zones

Apply two strict rules during conflict resolution:

#### Rule A — Mechanical rename conflicts: take upstream, then replay `rebrand-n1.ts`

Because renaming the upstream `@t3tools` scope → `@n1code` scope and `t3` → `@n1-code/cli` (`bin: n1`) touches ~4,777 files, **never hand-merge mechanical rename conflicts**. On any file whose only fork difference is package-scope or CLI-name rebranding, accept upstream's content:

```bash
git checkout --theirs <path>
git add <path>
```

You will digest all restored `@t3tools` scope / `t3` references (plus any brand-new upstream files) uniformly in Step 5 with `node scripts/rebrand-n1.ts`.

#### Rule B — High-risk semantic conflict zones: merge carefully by hand

**Never blindly take `--theirs`** in the areas below (derived from `.plans/fork-delta.txt`). When upstream refactors these paths, port N1 Code's semantics onto upstream's structure:

| Semantic Zone | Key Paths to Protect | Fork Invariant |
| --- | --- | --- |
| **Zero telemetry & pure-local locks** | `apps/server/src/telemetry/{AnalyticsService,AnalyticsService.test,ZeroTelemetry.test}.ts`, `packages/shared/src/{otelEnvironment,relayTracing}.ts`, `apps/server/src/observability/Observability.ts`, `apps/server/src/serverLogger.ts`, `apps/desktop/src/app/{DesktopObservability,DesktopClerk}.ts`, `apps/desktop/src/preload.ts`, `apps/desktop/src/electron/{ElectronProtocol,ElectronUpdater}.ts`, `apps/desktop/src/updates/DesktopUpdatePolicy.ts`, `apps/web/vite.config.ts`, `apps/web/src/cloud/publicConfig.ts`, `apps/server/src/cloud/publicConfig.ts`, `apps/web/src/components/{CommandPalette,settings/SettingsSidebarNav}.tsx`, `.env.example` | PostHog no-op, OTLP & RelayTracing hard-locked off, Clerk compile+runtime disabled (`hasCloudPublicConfig() === false`), desktop auto-updater locked `mode: "off"` across 3 layers, zero upstream secrets in `.env.example`. |
| **Orchestration v2 & `Solo` / `Orchestrate`** | `apps/server/src/orchestration-v2/` (`ProviderTurnStartService.ts`, `Orchestrator.ts`, `ProjectionStore.ts`, `Adapters/*`), `packages/contracts/src/{orchestrationV2,orchestratorMcp}.ts`, `packages/provider-core/src/server/orchestrationInstructions.ts` *(model-facing — check `evals/README.md`)*, `apps/web/src/components/chat/OrchestrationModeToggle.tsx`, `apps/web/src/components/settings/OrchestrationSettingsPanel.tsx`, `apps/web/src/components/WorkspaceSplitView.tsx`, `apps/web/src/workspaceSplit{Layout,Store}.ts` | Preserve `Solo` / `Orchestrate` mode switching, Lead CLI instructions, and split-pane orchestration UI. |
| **MCP `Solo` / `Orchestrate` gating** | `apps/server/src/mcp/{OrchestratorMcpService,SoloOrchestrateGating.test,McpHttpServer,McpInvocationContext,McpToolAccess,McpToolExposure}.ts`, `apps/server/src/mcp/toolkits/orchestrator/{handlers,tools}.ts` | Delegation tools stay hidden in `Solo` mode and exposed in `Orchestrate` mode. |
| **Safe worktree collection & merge (`collect_and_merge`)** | `apps/server/src/git/WorktreeCollectMergeService.ts`, `apps/server/src/git/WorktreeCollectMergeService.test.ts`, `apps/web/src/components/chat/WorktreeMergeToParentControl.tsx`, `packages/contracts/src/git.ts` | Per-repo serialized merge mutex, dirty working tree check, `diff_only` / `squash` / `merge` (`--no-ff`), automatic `git merge --abort` / `git reset --merge` recovery. |
| **6 fork-native CLI providers** | `packages/provider-{zcode,step,qoder,kimi,minimax,codebuddy}/`, plus wiring in `apps/server/src/provider/builtInDrivers.ts`, `apps/server/package.json`, `packages/client-runtime/src/providerClients.ts`, `packages/contracts/src/{model,providerPolicy,settings}.ts`, `apps/web/src/providerModels.ts`, `apps/server/src/policy/managedProviders.ts` | Keep all 6 native provider packages registered in contracts, server driver list, managed policy, and web/client model catalogs. |
| **Branding, identity, data dir & config** | `README.md`, `AGENTS.md`, `LICENSE`, `docs/`, `assets/`, `scripts/export-brand-icons.ts`, `scripts/build-desktop-artifact.ts`, `apps/desktop/src/snapShot/`, `apps/{web,mobile,desktop}/src/i18n/translations/*.json`, `apps/server/src/os-jank.ts`, `apps/server/src/cli/browser.ts`, `apps/server/src/workspace/{WorkspaceFolders,TaskFolders}.ts` | Preserve `Copyright (c) 2026 T3 Tools Inc.` in `LICENSE` + `third-party-licenses/`; keep `com.n1code.*`, N1 icons/translations, `~/.n1` data dir, and `n1.json` (with `t3.json` fallback). |

Also inspect any newly added upstream files for new Clerk/relay entry points, telemetry hooks, or background fetches (update `docs/user/telemetry.md` if a new non-telemetry read-only public fetch is adopted).

### 4. Snapshot the pre-rebrand semantic delta (BEFORE replaying `rebrand-n1.ts`)

Finish resolving merge conflicts and commit the merge **before** replaying `scripts/rebrand-n1.ts` onto the newly merged upstream files:

```bash
git commit -m "merge: sync upstream T3 Code <tag>"
git diff <tag> HEAD --stat -- . ':!.repos' > .plans/fork-delta.txt
```

Generating `.plans/fork-delta.txt` **before** replaying `rebrand-n1.ts` keeps newly introduced upstream files out of the diff before mechanical `@t3tools` → `@n1code` scope renames land, so the semantic fork surface stays inspectable.

### 5. Replay `scripts/rebrand-n1.ts` and verify idempotency

Preview, apply, and verify zero remaining hits:

```bash
node scripts/rebrand-n1.ts --check
node scripts/rebrand-n1.ts
node scripts/rebrand-n1.ts --check   # Must report: Files to change: 0 / Total replacements: 0
```

`scripts/rebrand-n1.ts` applies six targeted, idempotent rules (`scope`, `server-manifest`, `server-service-keys`, `workspace-filters`, `task-graph`, `workspace-package-refs`) and intentionally excludes `LICENSE`, `third-party-licenses/`, `patches/`, `pnpm-lock.yaml`, i18n JSON files, and preserved replay fixture literals. **Never** run a bare global `t3` → `n1` replacement.

If upstream added new user-facing copy in `apps/{web,mobile,desktop}/src/i18n/translations/*.json`, update only the brand strings ("T3 Code" → "N1 Code", `t3` command examples → `n1`) separately.

### 6. Run `pnpm install` and review `patches/`

```bash
pnpm install
```

All 40+ patches under `patches/` are inherited from upstream and pinned in `pnpm-workspace.yaml` (`patchedDependencies` and `overrides`). If upstream bumped a patched dependency version, `pnpm install` will fail loudly on patch application:

1. Open `pnpm-workspace.yaml` and read the rationale comment above the failing entry in `patchedDependencies` / `overrides`.
2. Decide whether to follow upstream's updated version and patch file directly (usual case) or re-port the patch if N1 Code carries a fork-specific adjustment.
3. Re-run `pnpm install` until all patches apply cleanly and `pnpm-lock.yaml` is up to date.

Commit the rebrand replay and lockfile/patch updates cleanly:

```bash
git add -A
git commit -m "chore: replay N1 rebrand and update lockfile after <tag> sync"
```

### 7. Run the minimum verification gate

Every upstream sync must pass all checks below before merging back to `main`:

```bash
node scripts/rebrand-n1.ts --check
vp run check:changed
vp run typecheck
vp test run apps/server/src/telemetry/ZeroTelemetry.test.ts
vp test run apps/server/src/git/WorktreeCollectMergeService.test.ts apps/server/src/mcp/SoloOrchestrateGating.test.ts
```

*(Full `vp run typecheck` is warranted here because an upstream sync + rebrand replay is a global cross-package change.)*

When translations or icons changed during the sync, also run:

```bash
vp run i18n:check
pnpm icons:check
```

#### Local dev smoke check

Start an isolated dev instance (never against `~/.n1/userdata` or `~/.t3/userdata`) and walk the core fork paths using the free **`Replay (dev)`** provider:

1. **Solo mode:** Start a chat and verify delegation tools stay hidden.
2. **Orchestrate mode:** Launch two parallel worktree tasks and confirm orchestration runs cleanly.
3. **`collect_and_merge`:** Run one `squash` merge and one `--no-ff` merge cleanly; induce a deliberate conflict and confirm automatic `git merge --abort` leaves the working tree clean.
4. **Identity isolation:** Verify `node apps/server/dist/bin.mjs --help` shows the `n1` CLI, dev data writes only to the isolated / `~/.n1` home with zero writes to `~/.t3`, and `n1.json` (plus `t3.json` fallback) loads as expected.

### 8. Merge back to `main` and advance `fork-base`

Once the verification gate and smoke check are green:

```bash
git checkout main
git merge --no-ff sync/upstream-<version>
git tag -f fork-base <tag>
```

Keep `.plans/fork-delta.txt` local and untracked (ignored by `.gitignore`).

## Operational guardrails

- **Never `pkill -f`** or kill processes by name/path pattern—kill only PIDs you spawned.
- **Never touch live databases** (`~/.n1/userdata` or `~/.t3/userdata`)—copy `statev2.sqlite` to an isolated scratch path for testing.
- **Never set `VITE_HTTP_URL` or `VITE_WS_URL`** in dev mode.
- **Never remove upstream MIT copyright notices** in `LICENSE` or `third-party-licenses/`.
