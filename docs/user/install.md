# Install N1 Code

N1 Code runs coding agents on your computer (or server) and lets you control them from the desktop app, local web app, or a self-built mobile client. Install N1 Code on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch N1 Code first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Data directory

N1 Code stores its database, settings, and logs in `~/.n1` (override with `--base-dir` or `T3CODE_HOME`). This is a fresh start with **no automatic migration from `~/.t3`**, keeping N1 Code completely isolated from any upstream T3 Code installation on the same machine.

## Command line (`n1`)

Install the `n1` CLI either as a standalone archive (no Node.js required) or via npm.

### Standalone installer (recommended — no Node.js required)

Downloads the release archive (`n1-<version>-<platform>-<arch>.tar.gz` or `.zip`) from [GitHub Releases](https://github.com/LyaQanYi/N1Code/releases), verifies it against `SHA256SUMS` and runtime identity, unpacks it into `~/.n1/runtime/versions/<version>`, and links `n1` into `~/.local/bin`:

**macOS (Apple Silicon) and Linux (`x64`, `arm64`):**

```bash
curl -fsSL https://raw.githubusercontent.com/LyaQanYi/N1Code/main/scripts/install.sh | sh
```

**Windows (`x64`, `arm64`, PowerShell):**

```powershell
irm https://raw.githubusercontent.com/LyaQanYi/N1Code/main/scripts/install.ps1 | iex
```

- Supported standalone archive platforms: `darwin-arm64`, `linux-x64`, `linux-arm64`, `win32-x64`, and `win32-arm64` (Linux archives require glibc; Intel Macs and musl systems such as Alpine should use npm, the desktop app, or [build from source](#build-from-source)).
- Optional environment variables: `T3CODE_VERSION` (pin an exact version), `T3CODE_CHANNEL` (`stable` or `nightly`), `T3CODE_HOME` (default `~/.n1`), `T3CODE_INSTALL_BIN_DIR` (default `~/.local/bin`), and `T3CODE_RELEASE_BASE_URL` (custom release mirror).

### npm package (`@n1-code/cli`, requires Node.js 24+)

Install `@n1-code/cli` globally to register the `n1` command:

```bash
npm i -g @n1-code/cli
n1
```

To run once without a global install:

```bash
npx @n1-code/cli
```

> **Important:** Always use `@n1-code/cli` with `npm` / `npx`. **Never run `npx n1`** — `n1` is an unrelated third-party package on npm. Installing `@n1-code/cli` registers the `n1` binary command.

| Task                          | Command                                                                 |
| ----------------------------- | ----------------------------------------------------------------------- |
| Start server and open web app | `n1` (or `n1 ./my-project`)                                             |
| Start server without browser  | `n1 serve`                                                              |
| Set up LAN remote access      | `n1 up --lan` ([Remote access](./remote-access.md))                     |
| Run in the background         | `n1 service install` ([Background service](./background-service.md))    |
| Update standalone CLI         | `n1 update` ([Updating N1 Code](./updating.md))                         |
| Reclaim database space        | `n1 doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall background service  | `n1 uninstall`                                                          |

If `n1` reports a server is already running, connect with `n1 pair` or pass a separate `--base-dir`. Run `n1 --help` for all commands.

## Desktop app

Download desktop builds (`macOS arm64`, `Linux x64`, `Windows x64`) and standalone CLI archives (`SHA256SUMS` included) from [GitHub Releases](https://github.com/LyaQanYi/N1Code/releases), or build from source.

- **Linux AppImage**: `chmod +x ./N1-Code-*.AppImage && ./N1-Code-*.AppImage`.
- **Debian / Ubuntu**: `sudo apt install ./N1-Code-*.deb`
- **Auto-updates**: Remote desktop auto-updates are hard-disabled in N1 Code. Install newer releases manually from GitHub Releases or rebuild from source ([Updating N1 Code](./updating.md)).

### Build from source

Build the desktop app and local server directly from a clone of this repository (also works on Intel Macs and any platform without a prebuilt archive):

```bash
pnpm install
pnpm build:desktop
node apps/server/dist/bin.mjs
```

See the [development runbook](../operations/00_development.md#first-checkout) for prerequisites and platform packaging scripts (`pnpm dist:desktop:dmg:arm64`, `pnpm dist:desktop:linux`, `pnpm dist:desktop:win`).

### The `n1` command from desktop

The desktop app bundles the `n1` CLI and can add it to your `PATH` under **Settings → About**.

- **Open a folder in the running desktop app**: Run `n1 app` (or `n1 app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). N1 Code manages its own server runtime inside WSL automatically.

## Mobile app (self-built from source)

N1 Code does **not** publish builds to the Apple App Store or Google Play. If you want the iOS or Android client (`apps/mobile` or `apps/mobile-nitro`), build and install it from source following [Mobile development lifecycle](../internals/13_mobile-development.md), then pair it to your host over LAN or Tailscale ([Remote access](./remote-access.md)).

- If a self-built mobile client crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Providers

Open **Settings → Providers** (web or desktop), select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**.

| Provider         | Install and authenticate                                                                                                 | Guide                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| **Codex**        | Connect with ChatGPT in Settings, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. | [Codex](./providers-codex.md)             |
| **Claude**       | Install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`.                               | [Claude](./providers-claude.md)           |
| **Grok Build**   | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                      | [Grok Build](./providers-grok.md)         |
| **Antigravity**  | Install managed runtime and sign in with Google in Settings.                                                             | [Antigravity](./providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                   | [OpenCode](./providers-opencode.md)       |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                 | [Kiro](./providers-kiro.md)               |
| **Pi**           | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                | [Pi](./providers-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                            | [Muse Code](./providers-muse.md)          |
| **fx**           | Install [fx](https://fx.sh) and run `fx login`.                                                                          | [fx](./providers-fx.md)                   |
| **ZCode**        | Install ZCode CLI and sign in via OAuth in Settings or set `BIGMODEL_API_KEY` / `ZAI_API_KEY`.                           | [ZCode](./providers-zcode.md)             |
| **Step Code**    | Install Step Code CLI and sign in via OAuth in Settings or set `STEP_API_KEY`.                                           | [Step Code](./providers-step.md)          |
| **Qoder**        | Install `qodercli` / `qoderclicn` and sign in via OAuth in Settings or set `QODER_PERSONAL_ACCESS_TOKEN`.                | [Qoder](./providers-qoder.md)             |
| **Kimi Code**    | Install Kimi Code CLI and sign in via OAuth in Settings or set `KIMI_API_KEY`.                                           | [Kimi Code](./providers-kimi.md)          |
| **MiniMax Code** | Install MiniMax Code CLI (`mcode`) and sign in via OAuth in Settings or set `MINIMAX_API_KEY`.                           | [MiniMax Code](./providers-minimax.md)    |
| **CodeBuddy**    | Install CodeBuddy / WorkBuddy CLI and sign in via OAuth in Settings or set `CODEBUDDY_API_KEY`.                          | [CodeBuddy](./providers-codebuddy.md)     |
| **ACP Registry** | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                              | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: Click **Update now** on outdated provider cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during N1 Code's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
T3CODE_CODEX_PROBE_TIMEOUT_MS=60000 T3CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 n1 serve
```

| Provider     | Environment variable                   |
| ------------ | -------------------------------------- |
| Codex        | `T3CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `T3CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build   | `T3CODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `T3CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `T3CODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `T3CODE_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `T3CODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `T3CODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `T3CODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `T3CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how N1 Code works.
- [Zero telemetry and diagnostics](./telemetry.md): what N1 Code disables and what read-only public fetches exist.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect over LAN, Tailscale, or SSH.
- [Updating N1 Code](./updating.md): upgrade releases and providers.
