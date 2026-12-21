# N1 Code

N1 Code is a local-first, zero-telemetry GUI and multi-CLI control plane for coding agents, forked from the MIT-licensed T3 Code source code. A Node WebSocket server (`@n1-code/cli` npm package, `n1` CLI command, `@n1code/*` internal workspace packages) wraps provider CLIs and agents (Codex, Claude Code, Cursor/Grok Build, OpenCode, Antigravity, Kiro, Pi, Muse Code, fx, ZCode, Step Code, Qoder, Kimi Code, MiniMax Code, CodeBuddy, and ACP Registry agents) and serves web, desktop, and self-built mobile clients.

You can think of N1 Code as an open-source, pure-local "bring-your-own-subscription" control plane with parallel Lead CLI orchestration (`Solo` / `Orchestrate`) and safe worktree collection/merging (`collect_and_merge`).

## What makes N1 Code special?

### 1. Open, pure-local, and zero-telemetry at the core

N1 Code shares all its source code under the MIT License (preserving upstream copyright attribution and following [TRADEMARK.md](TRADEMARK.md) by replacing all user-facing branding). PostHog analytics, external OTLP exporters, Relay cloud tracing, Clerk cloud auth, and remote desktop auto-updates are removed or hard-disabled at compile time and runtime—enforced by `apps/server/src/telemetry/ZeroTelemetry.test.ts`. Do not reintroduce telemetry, cloud auth bridges, or auto-updater imports.

Dormant upstream cloud/relay/OTLP source modules are intentionally retained behind those gates (and narrowly exempted in `knip.jsonc`) to keep upstream release merges low-conflict—do not mass-delete them as "dead-code cleanup" unless explicitly asked. See [Retained gated upstream modules & `knip.jsonc` policy](docs/operations/fork-sync.md#retained-gated-upstream-modules--knipjsonc-policy).

### 2. Performance without compromise

Keep N1 Code fast and lean. Audit changes for performance regressions—excessive WebSocket payloads, GPU-pegging CSS animations, heavy list renders, and unnecessary background work. Make sure all changes are considerate of performance impact.

### 3. Direct remote access (LAN, Tailscale, SSH)

The architecture of N1 Code's WebSocket server (`n1`) enables direct remote control over LAN, Tailscale HTTPS, and desktop-managed SSH. Upstream's cloud relay (`T3 Connect`) and Clerk auth are hard-disabled in pure-local builds; keep direct LAN/Tailscale/SSH remote flows working cleanly when adding features.

### 4. Multi-surface

N1 Code has 3 app surfaces: **web**, **desktop**, and **mobile**.

**Web** is locally hosted by the `n1` server (there is no hosted `app.t3.codes` surface in this fork). New features should work across both local web and Electron desktop.

**Desktop** is the primary Electron app that bundles the server runner and can also act as a host server for remote LAN/Tailscale connections.

**Mobile** is a React Native / Nitro UI client (`apps/mobile` and `apps/mobile-nitro`) for iOS and Android, self-built from source (no App Store or Google Play distribution in this fork).

## Engineering philosophy

Prefer ambitious ideas implemented with simple systems and software that feels obvious. Do not preserve complexity just because it already exists, and do not introduce machinery because it looks architecturally impressive. Understand the real constraint, then fight for the smallest model that makes the correct behavior unsurprising.

Channel both "measure twice, cut once" and "yagni". Fight scope creep, and honor the developer's intent in a minimal and realistic fashion.

The rest of this document helps you navigate the codebase and make changes effectively. Treat these instructions as strong defaults that the developer's explicit preferences can override.

Of note: Many N1 Code contributions are made from inside N1 Code (or another coding agent running on the same machine). Be careful about accessing data, killing dev servers, and anything else that could disrupt a live instance the contributor is using.

## Terminology

- **you** = the agent reading this file. **we / us / maintainers** = the N1 Code maintainers. **user** = person driving coding agents in N1 Code. **agent** = coding agent running inside N1 Code.
- Domain terms (environment, project, thread, turn, provider, checkpoint, etc.): [00_glossary.md](docs/internals/00_glossary.md).

## The three ways to hurt yourself

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or `kill` a PID you found by matching a name, path, or worktree string. Your own agent process has this worktree's path in its argv, and this machine runs several other dev servers at once. Kill only a PID you captured at spawn, or the owner of your port from `ss -H -ltnp` (or `lsof -i -n -P`) after confirming its working directory is your worktree.
2. **Writing to a live install.** `~/.n1/userdata` is the developer's live N1 Code database (Phase 3.5a), and `~/.t3/userdata` is any upstream T3 Code installation on the machine—**both are strictly off-limits**. Reading or copying from a database to an isolated scratch path is fine if asked, but never start a server against `~/.n1/userdata` or `~/.t3/userdata`, never open them read-write, and never clean them up.
3. **Baking in origins.** Never set `VITE_HTTP_URL` or `VITE_WS_URL` for dev. Dev is single-origin and Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known`. Setting them bakes localhost into the bundle and silently breaks every remote browser.

## Hit every surface

The most common defect in this repo is a change that works on the path you tested and is missing everywhere else. Before calling frontend work done, walk this list and say which entries applied:

- **Entry points.** Chat view, Settings, command palette, and keybindings. Fixing one is not fixing the feature.
- **Clients.** Web, desktop (Electron shell/IPC), and both mobile clients (`apps/mobile` React Native and `apps/mobile-nitro` Nitro UI). Shared logic lives in `packages/client-runtime`.
- **Providers.** Every provider adapter needs a decision, even if the decision is "not supported here" (including the 6 fork-native providers: `provider-zcode`, `provider-step`, `provider-qoder`, `provider-kimi`, `provider-minimax`, `provider-codebuddy`).
- **Agents.** Capabilities a user triggers should be service methods reachable by MCP tools and scheduled tasks, not inline handler code.
- **Contracts.** Wire changes go in `packages/contracts` so server, web, mobile, and desktop follow.
- **Reverse states.** Every way in needs a way out and a way to see it (snooze/unsnooze, close/reopen). A one-way door is a bug.
- **Connection modes.** Local, LAN/Tailscale remote, and SSH; multi-device and multi-environment (keep cloud relay/Clerk gates closed in pure-local builds).
- **Languages.** Translate user-facing copy in `apps/{web,mobile}/src/i18n/translations` (`vp run i18n:generate` / `vp run i18n:check`) and `apps/marketing/src/i18n`. See [14_i18n.md](docs/internals/14_i18n.md).
- **Docs.** Check whether the change makes existing guidance inaccurate. Follow [Documentation](#documentation).

## Dev servers and test data

See [00_development.md](docs/operations/00_development.md) for setup, ports, seeding (`vp run migrate-dev-db`), and [reusable dev auth](docs/operations/00_development.md#reusable-dev-credential). Agent-specific rules:

- **Worktree setup:** Wait while `.t3/setup-running` names a live PID; do not run `vp i` concurrently. If no `.t3/setup-*` marker exists, run `vp i` yourself.
- **Process lifecycle:** Start dev servers, Metro, and builds from your own shell so they exit with your session—never detach with `systemd-run`, `nohup`, `setsid`, or `tmux` unless asked. Stop background tasks with your harness's own stop (`vp` does not forward SIGTERM to child Vite/server processes).
- **Sharing (`vp run dev --share`):** Wait for `pairingUrl:` and hand the full URL to the user. Never wire `tailscale serve` by hand, open the URL yourself, or consume the user's one-time pairing link. Mint another with `node apps/server/src/bin.ts pair` if needed.
- **Test data:** Always copy in (never symlink) and refresh `statev2.sqlite`, not `state.sqlite`. Bring `secrets` / `settings.json` only if the flow under test needs them.
- **Extra checkouts:** Put `git worktree add` next to this worktree, not in `/tmp`, and remove it when done.

## Verifying

- Before you push, run `vp run check:changed`. **Do not run repo-wide checks** (`vp check`, `vp run -r test`, `vp run -r typecheck`) unless asked—CI owns the full suite (global mechanical renames and upstream sync merges are explicit exceptions where full `vp run typecheck` is warranted).
- Iterate with `vp test run <files>` (add `-t "<name>"` for large files) and `vp run typecheck` (`effect-tsgo tsrs --noEmit`). Run `node -e` snippets from the owning package (`effect` does not resolve from repo root).
- Proof of a fix is not automatically a permanent test: commit a new test only when it clears the keep bar in [15_testing.md](docs/internals/15_testing.md) (zero new tests is valid, and almost never add a new standalone test file for a single bug fix). Follow [15_testing.md](docs/internals/15_testing.md) for draining async work (no sleeps/polling), web browser tests (`await using screen = await render(...)`), and real-app [Scenarios](docs/internals/15_testing.md#scenarios) (`vp run scenarios:prove`).
- Give user-visible frontend changes one integrated pass in a real client: `test-t3-app` for web, `test-t3-mobile` for mobile (primary agent only; subagents do not launch dev servers). Inspect the rendered result and walk the flow as a user using the feature—checking layout, visual hierarchy, and ergonomics—and fix anything rough until you are satisfied before handing back. Use the free `Replay (dev)` provider unless the change depends on a real provider (then pick its cheapest model, e.g. Haiku or Luna). On mobile, run `vp run mobile:install <ios|android> [device-id]` before Metro rather than rebuilding from scratch.

## Evals

`evals/` checks how real models behave with N1 Code's model-facing text: agent instructions, MCP tool descriptions and schemas (including `t3_*` tool names kept intentionally stable until evaluated), and generated titles. Before changing that text, read [evals/README.md](evals/README.md) and run the evals it names. When fixing a model behavior bug, add a case that fails before the fix.

## Pull requests

- Never make a PR unless the developer explicitly asks you to do so.
- `origin` is not always GitHub. Check `git remote get-url origin` before your first forge command and use that forge's CLI and skill. See [Forge mirror](docs/operations/00_development.md#forge-mirror-optional).
- Conventional commit titles, plain language: `fix(web): new threads no longer spike CPU`.
- Body: the problem in a sentence or two, then how you fixed it. In Verification, list your proof (including ephemeral repro output or captures); `Tests kept: none` is normal when a fix does not clear the keep bar. End with the model and harness that did the work.
- UI changes need before/after images; motion or timing needs a short video. Upload PR evidence to GitHub—never commit PR-only screenshots or assets.
- One request is one PR. Split only when asked. Outside contributions follow [CONTRIBUTING.md](CONTRIBUTING.md#one-problem).
- When babysitting: call `watch_pull_request` and end your turn. Do not poll or sleep. Verify each bot finding against the source, fix real ones, dismiss false positives with a written reason. Stay quiet when nothing is new; stop when bots are green on the latest commit.

## Documentation

Most code changes do not need an internal documentation change. Agents can read the code.

- `docs/internals/` is for architectural decisions and their reasons, constraints that span components, and implementation traps that are hard to discover from the source. Before adding a paragraph, ask what a maintainer would get wrong without it. If reading the relevant code answers the question, leave it out.
- Do not document every feature, enumerate fields, methods, constants, timeouts, or migration numbers, narrate control flow, maintain file catalogs, or append PR summaries. Anything that can drift will drift; types, tests, and code already record the implementation. The glossary defines shared vocabulary; it is not a feature index.
- A local reason the code can't show goes in a short nearby code comment. Use an internal doc when the reasoning crosses boundaries or needs context the code cannot carry well. Link to the relevant source instead of copying it.
- When a documented decision or constraint changes, rewrite or remove the affected text. Do not append another account of the new behavior. A new internal page needs a distinct, durable reason to exist.
- `docs/user/` helps users accomplish tasks in the shipped product's voice, without implementation details or contributor tooling. Focus on what a feature does, how to start, and anything unintuitive—not descriptions of buttons, layouts, or UI tweaks.
- `docs/operations/` holds maintainer setup, release, and debugging runbooks. Keep end-user server instructions in `docs/user/`.

## Plans and work artifacts

- Do not commit implementation plans, research notes, or agent scratch files (keep temporary material outside the worktree or under gitignored `.plans/`).
- Track active maintainer work and external proposals in this repository's GitHub Issues and Pull Requests. A merged PR is the implementation record.

## Releasing N1 Code (on-demand)

Only trigger a release when the user explicitly requests one. **Default to Pre-release (`-f prerelease=true`) unless the user explicitly asks to publish `latest` / stable (`-f prerelease=false`).** N1 Code releases run through the manual-only workflow [`.github/workflows/n1-release.yml`](.github/workflows/n1-release.yml) on standard GitHub-hosted runners (never edit or trigger upstream's Blacksmith-based `release.yml`).

Standard agent release flow (full details in [03_release.md](docs/operations/03_release.md)):

1. Align versions with `node scripts/update-release-package-versions.ts <version>` (semver without leading `v`, e.g. `0.1.2-beta.1` for prerelease or `0.1.2` for stable) and run pre-release checks (`node scripts/rebrand-n1.ts --check`, `vp run knip:check`, `vp run i18n:check`, `pnpm icons:check`, `vp test run apps/server/src/telemetry/ZeroTelemetry.test.ts`).
2. Commit and push `main` to `origin` (`LyaQanYi/N1Code`) once the user confirms.
3. Trigger the GitHub Actions release workflow (defaulting to Pre-release unless `latest` is explicitly requested):
   ```bash
   gh workflow run n1-release.yml --repo LyaQanYi/N1Code \
     -f version=<version> \
     -f publish_github_release=true \
     -f publish_npm=false \
     -f draft=false \
     -f prerelease=true
   ```
   - `prerelease` and the version suffix must agree (`n1-release.yml` rejects mismatches): `prerelease=true` requires a prerelease suffix (such as `-beta.1`, `-preview.1`, or `-nightly.*`), and `prerelease=false` requires a plain stable version without a suffix.
   - Pass `-f prerelease=false` **only** when the user explicitly asks for a `latest` / stable release (otherwise GitHub Release is marked Pre-release and npm publishes under dist-tag `next` instead of `latest`).
   - Set `-f publish_npm=true` only when the user wants `@n1-code/cli` published from CI (requires npm Trusted Publisher for `n1-release.yml` or an `NPM_TOKEN` repo secret); otherwise stage locally with `node scripts/stage-n1-cli-npm.ts`.
4. Track the run (`gh run list --workflow n1-release.yml --repo LyaQanYi/N1Code --limit 1` / `gh run watch`) and report the GitHub Release URL and npm status once complete.

## Where code lives

Internal workspace packages use the `@n1code/*` scope. The CLI/server package is published as `@n1-code/cli` and exposes the `n1` command.

- `apps/server` (`@n1-code/cli` / `n1`) - WebSocket, event-sourced orchestration (`Orchestrator` → `EventSink` → `EffectWorker`), providers, checkpointing, `WorktreeCollectMergeService`, and Solo/Orchestrate MCP gating. Read [02_effect-services.md](docs/internals/02_effect-services.md) and `.repos/effect/LLMS.md` (once `.repos/` is synced).
- `apps/web` (`@n1code/web`) - React/Vite UI. `apps/desktop` wraps it; `apps/mobile` is React Native; `apps/mobile-nitro` is the Nitro UI mobile client; `apps/marketing` is the site.
- `packages/contracts` (`@n1code/contracts`) - Effect/Schema wire contracts plus small derived helpers. No heavy runtime logic.
- `packages/shared` (`@n1code/shared`) - shared runtime utils, subpath exports, no barrel.
- `packages/client-runtime` (`@n1code/client-runtime`) - client connection and domain state shared by web and mobile.
- `packages/provider-*` (`@n1code/provider-*`) - provider adapters, including fork-native `provider-zcode`, `provider-step`, `provider-qoder`, `provider-kimi`, `provider-minimax`, and `provider-codebuddy`.
- `.repos/` - vendored read-only references. **Not included in the default fork checkout**—run `vp run sync:repos` if you need them locally. Never edit or import from `.repos/`.

### Internal docs by area

Read the matching doc before changing code in that area; code review enforces them.

| Area                                       | Read first                                                                                                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Architecture & orchestration               | [00_glossary.md](docs/internals/00_glossary.md), [01_architecture.md](docs/internals/01_architecture.md)                                                                                          |
| Server Effect services & errors            | [02_effect-services.md](docs/internals/02_effect-services.md)                                                                                                                                     |
| Providers & ACP                            | [03_providers.md](docs/internals/03_providers.md)                                                                                                                                                 |
| Auth, MCP, guest links, assets, security   | [04_environment-auth.md](docs/internals/04_environment-auth.md), [SECURITY.md](SECURITY.md)                                                                                                       |
| Remote routes, peer links, previews        | [05_remote.md](docs/internals/05_remote.md)                                                                                                                                                       |
| Cloud relay (disabled in pure-local mode)  | [06_t3-connect.md](docs/internals/06_t3-connect.md)                                                                                                                                               |
| Server updates & crash recovery            | [07_server-updates.md](docs/internals/07_server-updates.md)                                                                                                                                       |
| Zero telemetry & analytics no-op           | [08_product-analytics.md](docs/internals/08_product-analytics.md)                                                                                                                                 |
| Client connection & sync runtime           | [09_connection-runtime.md](docs/internals/09_connection-runtime.md)                                                                                                                               |
| Web UI primitives, styles & React Compiler | [10_web-ui.md](docs/internals/10_web-ui.md)                                                                                                                                                       |
| Mobile layout, navigation & dev lifecycle  | [11_mobile-layout.md](docs/internals/11_mobile-layout.md), [12_mobile-navigation.md](docs/internals/12_mobile-navigation.md), [13_mobile-development.md](docs/internals/13_mobile-development.md) |
| Translations & UI copy                     | [14_i18n.md](docs/internals/14_i18n.md)                                                                                                                                                           |
| Writing & reviewing tests                  | [15_testing.md](docs/internals/15_testing.md)                                                                                                                                                     |
| Wire budgets, server metrics & perf        | [16_performance-regressions.md](docs/internals/16_performance-regressions.md)                                                                                                                     |
| Repo & package scripts                     | [17_scripts.md](docs/internals/17_scripts.md)                                                                                                                                                     |
| Release workflow & npm publishing          | [03_release.md](docs/operations/03_release.md)                                                                                                                                                    |
| Upstream fork sync & rebrand replay        | [fork-sync.md](docs/operations/fork-sync.md)                                                                                                                                                      |

## Taste

- Complexity belongs at the adapter boundary. Orchestration stays pure, UI stays dumb.
- Client mutations use `createEnvironmentRpcCommand`, declare protected methods in `CLIENT_GUARDED_RPC_SCOPES`, and gate UI with `permissionAtom` (server stays authoritative). Keep raw RPC clients inside `rpc/`.
- Server features are Effect services using `Effect.fn("Service.operation")` with thin transport handlers; see [02_effect-services.md](docs/internals/02_effect-services.md).
- `apps/web/src/components/ui` exports own their look (`shadcn/no-restyle` enforces this); see [10_web-ui.md](docs/internals/10_web-ui.md).
- Inferred types over annotations. `any` is the enemy.
- Default to no comment. Write one only for a constraint, external quirk, or invariant the code can't show (1–4 lines max; `t3code/no-low-value-comments` enforces this).
- React effects are only for synchronizing with external systems. Derive in render and act in handlers; any remaining effect states its reason via `// oxlint-disable-next-line t3code/no-unreasoned-state-sync -- <why>`.
- No continuously repainting animations; they peg the GPU on high-refresh displays.
- Security matters, but do not over-index on dev-mode or maintainer-only features. Read [SECURITY.md](SECURITY.md) before auditing or triaging reports.
- If a rule here fights the task in front of you, say so loudly and get a human sign-off before breaking it.
