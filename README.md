<h1 align="center">N1 Code</h1>

<p align="center">Local-first, zero-telemetry multi-CLI coding agent control plane.</p>

> **Notice:** N1 Code is an independent, unofficial fork based on the MIT-licensed [T3 Code](https://github.com/pingdotgg/t3code) source code (Copyright (c) 2026 T3 Tools Inc.). It is not affiliated with or endorsed by T3 Tools Inc.

## Key Differences from Upstream T3 Code

- **Zero Telemetry & Pure Local Mode:** PostHog analytics, OTLP external trace/metric/log exporters, Relay cloud tracing, Clerk cloud auth, and remote desktop auto-updates are removed or hard-disabled at both compile time and runtime (guarded by `ZeroTelemetry.test.ts`). See [Zero telemetry and diagnostics](./docs/user/telemetry.md) for the full audit and disclosure of read-only public metadata fetches.
- **Lead CLI Parallel Multi-CLI Orchestration (`Solo` / `Orchestrate`):** Switch between `Solo` (direct single-agent chat with delegation tools hidden) and `Orchestrate` (autonomous Lead CLI orchestration across local coding CLIs in parallel Git worktrees).
- **Safe Worktree Collection & Merge (`collect_and_merge`):** Per-repository serialized merge mutex, dirty working tree protection, `diff_only` / `squash` / `merge` (`--no-ff`) strategies, and automatic `git merge --abort` / `git reset --merge` conflict recovery.
- **Expanded Native CLI Providers:** Ships native adapters for **ZCode**, **Step Code**, **Qoder**, **Kimi Code**, **MiniMax Code**, and **CodeBuddy** alongside Claude Code, Codex, Antigravity, Grok Build, OpenCode, Kiro, Pi, Muse Code, fx, and ACP Registry agents.
- **Isolated Local State (`~/.n1`) & Project Config (`n1.json`):** Stores server data in `~/.n1` as a fresh start with no automatic migration from `~/.t3`, keeping side-by-side installs completely isolated. Reads `n1.json` first and falls back to `t3.json` for existing repositories.

## Install

### Command line (`n1`)

Install globally from npm or run directly with `npx`:

```bash
npm i -g @n1-code/cli
n1
```

Or run once without a global install:

```bash
npx @n1-code/cli
```

> **Note:** The npm package name is `@n1-code/cli` and the installed CLI command is `n1`. **Never run `npx n1`** — `n1` is an unrelated package on npm.

### Desktop app

Download desktop builds for macOS, Windows, and Linux from [GitHub Releases](https://github.com/LyaQanYi/N1Code/releases), or build from source (see [Local Development](#local-development) and [Install N1 Code](./docs/user/install.md)).

Remote desktop auto-updates are disabled in N1 Code. To upgrade, install a newer GitHub Release or rebuild from source.

### Mobile

N1 Code does not publish builds to the Apple App Store or Google Play. The React Native mobile clients (`apps/mobile` and `apps/mobile-nitro`) are self-built from source and connect to your host over LAN or Tailscale. See [Mobile development](./docs/internals/13_mobile-development.md) and [Remote access](./docs/user/remote-access.md).

### Data directory

N1 Code stores its database, settings, and logs in `~/.n1` (override with `--base-dir` or `T3CODE_HOME`). This is a fresh start with **no automatic migration from `~/.t3`**, so N1 Code never touches an existing upstream T3 Code installation.

### Sign in to an agent

N1 Code needs at least one installed and signed-in coding agent on the host machine. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`.

See [Provider setup](./docs/user/install.md#providers) for every supported provider, and [Install N1 Code](./docs/user/install.md) for WSL, Linux AppImage, and source builds.

## Local Development

```bash
pnpm install
pnpm dev:desktop
```

See the [development runbook](./docs/operations/00_development.md#first-checkout) for prerequisites, isolated dev databases, and build targets.

## Documentation

- [Install and first run](./docs/user/install.md)
- [Zero telemetry and diagnostics](./docs/user/telemetry.md)
- [Remote access (LAN, Tailscale, SSH)](./docs/user/remote-access.md)
- [Updating N1 Code](./docs/user/updating.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the complete index.

## Contributing

Small, focused bug fixes and provider improvements are welcome via [GitHub Issues](https://github.com/LyaQanYi/N1Code/issues) and [Pull Requests](https://github.com/LyaQanYi/N1Code/pulls).

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before reporting a bug or opening a pull request.
- Open feature proposals and bug reports in [GitHub Issues](https://github.com/LyaQanYi/N1Code/issues).
- Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout), review the [architecture overview](./docs/internals/01_architecture.md), and see the [upstream sync runbook](./docs/operations/fork-sync.md) for fork maintenance.

## License

The source code in this repository is licensed under the [MIT License](./LICENSE), preserving upstream copyright attribution (`Copyright (c) 2026 T3 Tools Inc.`) alongside `Copyright (c) 2026 N1 Code Maintainers`.

## Trademarks

N1 Code follows upstream's [TRADEMARK.md](./TRADEMARK.md) policy. The MIT License applies only to the source code and grants no rights to T3 Tools, Inc.'s trademarks, logos, wordmarks, domains, or trade dress.

This project replaces all user-facing branding—product name, wordmark, logos, application icons, bundle/app IDs (`com.n1code.*`), internal workspace package scope (`@n1code/*`), published npm package (`@n1-code/cli`), and CLI command (`n1`)—and is maintained as an independent, unofficial fork that is not affiliated with or endorsed by T3 Tools, Inc.
