# Contributing to N1 Code

N1 Code is an independent, local-first, zero-telemetry fork based on the MIT-licensed T3 Code source code. Small, focused bug fixes, provider adapter improvements, and documentation fixes are welcome via [GitHub Issues](https://github.com/LyaQanYi/N1Code/issues) and [Pull Requests](https://github.com/LyaQanYi/N1Code/pulls).

## Before opening an issue or PR

- Search existing [issues](https://github.com/LyaQanYi/N1Code/issues) and [pull requests](https://github.com/LyaQanYi/N1Code/pulls) first to avoid duplicates.
- Open an issue before starting large behavioral or architectural changes so we can align on scope.
- Keep fork invariants intact:
  - **Zero telemetry & pure-local mode**: Do not reintroduce PostHog, external OTLP exporters, Relay cloud tracing, Clerk cloud auth, or remote desktop auto-updates (`vp test run apps/server/src/telemetry/ZeroTelemetry.test.ts`).
  - **Isolated state**: Keep N1 Code's default data directory at `~/.n1` and project config resolution at `n1.json` (with `t3.json` fallback).

## Rules for a PR

<a id="one-problem"></a>

### One problem per PR

Fix one problem or add one focused improvement per PR. Include every change it needs across contracts, server, clients, tests, and docs. Unrelated cleanups and refactors belong in separate PRs.

<a id="verification"></a>

### Show that it works

Explain how you reproduced the problem (or what your change does), how you verified it, and what you observed. Run `vp run check:changed` before pushing.

UI changes should include before/after screenshots (or a short recording for motion/timing changes) attached to the PR description rather than committed to the repository.

### Follow repo conventions

Read [AGENTS.md](./AGENTS.md) for architecture boundaries, surface checklists, verification rules, and documentation discipline.

## Forks and branding

This repository is licensed under the [MIT License](./LICENSE), preserving upstream copyright attribution (`Copyright (c) 2026 T3 Tools Inc.`) alongside `Copyright (c) 2026 N1 Code Maintainers`.

N1 Code follows upstream's [TRADEMARK.md](./TRADEMARK.md) policy and replaces all user-facing branding. Any derivative project based on this repository should similarly keep its own branding and truthful plain-text attribution.

## Setup

See the [development runbook](docs/operations/00_development.md#first-checkout).
