# FAQ

## Is N1 Code a harness?

No. A harness turns an LLM into an agent (tools, execution loop, and results)—like Claude Code's Agent SDK or Codex App Server. N1 Code drives those harnesses through one fast local interface; it does not work without at least one installed agent.

Bring your own: Claude Code, Codex, Grok Build, OpenCode, Google Antigravity, Kiro, Pi, Muse Code, fx, ZCode, Step Code, Qoder, Kimi Code, MiniMax Code, CodeBuddy, or any [ACP agent](./providers-acp.md). See [Provider setup](./install.md#providers).

## Why use N1 Code?

- **Zero telemetry & pure local**: PostHog analytics, external OTLP exporters, cloud relay tracing, Clerk cloud auth, and remote desktop auto-updates are removed or hard-disabled at compile time and runtime ([Zero telemetry](./telemetry.md)).
- **Lead CLI orchestration (`Solo` / `Orchestrate`) + `collect_and_merge`**: Run single-agent threads or parallel multi-CLI worktree orchestration with serialized, conflict-safe merging back to your branch.
- **Bring your own subscription**: Use Claude, Codex, ZCode, Step Code, Qoder, Kimi Code, MiniMax Code, CodeBuddy, and every other agent you already have installed in one place.
- **Open source (MIT)**: Independent, unofficial fork of the MIT-licensed T3 Code source code with its own branding and isolated `~/.n1` data directory.

## Can I use N1 Code with my Claude Code subscription?

Yes.

## How much does N1 Code cost?

Nothing. You pay your own model/agent providers directly. There are no cloud accounts, relay tiers, or hosted subscriptions in N1 Code.

## What is the relationship between N1 Code and T3 Code?

N1 Code is an independent, unofficial fork based on the MIT-licensed [T3 Code](https://github.com/pingdotgg/t3code) source code (Copyright (c) 2026 T3 Tools Inc.). It is not affiliated with or endorsed by T3 Tools Inc., follows upstream's [TRADEMARK.md](../../TRADEMARK.md) by replacing all user-facing branding, and stores its data in `~/.n1` so it never interferes with an upstream `~/.t3` installation.

## How do I use N1 Code remotely?

Your agents run wherever the N1 Code server runs (desktop, workstation, or VPS). Run `n1 up --lan` or `n1 serve --tailscale-serve` on that machine and connect directly over LAN, Tailscale HTTPS, or Desktop-managed SSH. Upstream's T3 Connect cloud relay is hard-disabled in N1 Code. See [Remote access](./remote-access.md).

## How do I use N1 Code on my phone?

N1 Code does not publish builds to the Apple App Store or Google Play. You can self-build the iOS or Android app (`apps/mobile` or `apps/mobile-nitro`) from source and pair it with your host over LAN or Tailscale. See [Install N1 Code](./install.md#mobile-app-self-built-from-source) and [Remote access](./remote-access.md).

## Will I get banned for using my subscription?

No. N1 Code invokes the official CLIs and SDKs installed on your machine (Claude Code, Codex, Google Antigravity, Grok Build, ZCode, Step Code, Qoder, Kimi Code, MiniMax Code, CodeBuddy, and ACP bindings).

## Can I add multiple accounts for one provider?

N1 Code intentionally does not include an automatic multi-account switcher to avoid risking provider TOS bans. Adding a separate work/personal account is supported ([Codex](./providers-codex.md#use-multiple-accounts), [Claude](./providers-claude.md#multiple-accounts-and-presets)). For larger pools managed externally (e.g. via [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)), N1 Code can display pooled limits under Usage ([Connect a hub](./usage.md#connect-a-cliproxyapi-hub)).

## Can I use an API key or OpenRouter instead of a subscription?

Yes. Add another provider instance in **Settings → Providers** with its own environment variables and endpoint (your subscription setup stays untouched). See [OpenRouter for Claude](./providers-claude.md#openrouter-and-local-routers) and [Providers](./install.md#providers).

## Does my code or usage data go to telemetry servers?

No. Code and prompts go directly from your machine to your chosen AI provider, and N1 Code removes/disables PostHog, OTLP external exporters, Clerk, cloud relay tracing, and remote desktop auto-updates. For full details—including transparent disclosure of the two read-only public GitHub metadata fetches (model catalog refresh and LiteLLM public pricing table)—see [Zero telemetry and diagnostics](./telemetry.md).

## Does N1 Code migrate my existing `~/.t3` data?

No. N1 Code uses `~/.n1` as a fresh start with no automatic migration from `~/.t3`, keeping both installations strictly isolated.

## Worktrees are eating my disk. How do I clean them up?

Enable automatic cleanup or run **Delete now** in **Settings → Worktrees → Cleanup**. See [Storage cleanup](./project-settings.md#storage-cleanup).

## Is there voice input?

Yes—on-device speech on iOS, Android, and macOS 26+ desktop, or via a paired environment on web/desktop/mobile. See [Voice input](./voice-input.md).

## Does it work on Windows, Mac, and Linux?

Yes, all three (desktop app and `n1` CLI via `npm i -g @n1-code/cli` / `npx @n1-code/cli`, plus source builds). Windows users can also run agents inside WSL. See [Install](./install.md).

## Why is my provider not showing up?

Usually the provider CLI is not installed, not signed in, or not on the `PATH` of the **server machine** (especially with version managers). Authenticate on the server machine first (e.g. `codex login` or `claude auth login`) and set **Binary path** in **Settings → Providers** if needed.
