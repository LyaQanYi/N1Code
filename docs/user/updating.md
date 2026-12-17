# Updating N1 Code

Remote desktop auto-updates are **hard-disabled** in N1 Code across three layers:

1. **Update policy lock (`apps/desktop/src/updates/DesktopUpdatePolicy.ts`)**: Hardcoded to `mode: "off"` (`allowNightly: false`, `feedUrl: undefined`), so startup checks, hourly polling, and manual update checks return early without network activity.
2. **Stubbed updater transport (`apps/desktop/src/electron/ElectronUpdater.ts`)**: `electron-updater` is removed from runtime code and replaced with a local stub that never performs network requests.
3. **Compile-time & test guardrails (`apps/web/vite.config.ts`, `ZeroTelemetry.test.ts`)**: `T3CODE_DESKTOP_UPDATE_REPOSITORY` is frozen to `""` and CI fails if any runtime file imports `electron-updater`.

## Update the desktop app

Download the newer installer or archive for your platform from this repository's **GitHub Releases**, or pull and rebuild from source:

```bash
git pull
pnpm install
pnpm build:desktop
```

## Update the `n1` CLI / server

| Installation method         | How to update                                                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Standalone installer (`n1`) | Run `n1 update` (downloads the latest stable archive from GitHub Releases, verifies `SHA256SUMS`, updates launchers, and restarts any running service). |
| Global npm package          | Run `npm i -g @n1-code/cli@latest`, then run `n1 service status` and `n1 service restart` if a background service is running.                           |
| `npx` runner                | Stop the running server and relaunch with `npx @n1-code/cli@latest` (never `npx n1`).                                                                   |
| Source checkout             | `git pull && pnpm install && pnpm build:desktop` and restart `node apps/server/dist/bin.mjs`.                                                           |

To pin a specific release version with the standalone installer, re-run the installer with `T3CODE_VERSION=<version>`. If an existing cached runtime in `~/.n1/runtime/versions/<version>` is incomplete or damaged, re-running the installer repairs it automatically without touching other installed versions.

### Switching a background service to a new version

When you upgrade the `n1` CLI while a background service is running, check which version the service is currently executing and switch it over:

```bash
n1 service status
n1 service restart
```

`n1 service status` shows both the installed CLI version and the running service's active version (plus any pending restart). Run `n1 service restart` to switch the background service to the newer CLI version.

Keep your desktop app and any remote N1 Code servers on matching versions so they share a compatible orchestration protocol.

## Update mobile clients

N1 Code does not publish App Store, Google Play, or cloud OTA mobile updates. Pull the latest source and rebuild/reinstall `apps/mobile` or `apps/mobile-nitro` using the [mobile development runbook](../internals/13_mobile-development.md).

## Update providers

Provider CLIs can still be updated independently from the app:

Open **Settings → Providers** and click **Update now** on individual providers or **Update all** across connected environments. Running chats keep using their current CLI until they end; new sessions and model catalogs refresh automatically. (Note: **Settings → Maintenance → Provider update checks** controls whether N1 Code checks for newer provider CLIs and refreshes the public model catalog.)

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After upgrading, restarting, or recovering from a crash, supported active threads automatically resume—and threads waiting on subagents or monitors are woken and notified that background work stopped.

- Threads waiting for your approval, answer, or secret—or archived, snoozed, or settled—are not auto-resumed.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next message.
- Upgrading an older V1 database? Read [Threads from older versions](./thread-migration.md).

## Troubleshooting

- **Version mismatch**: Upgrade whichever side (desktop client or remote server) the connection notice names so both run the same release.
- **Failed restart**: Confirm only one server owns the `~/.n1` data directory and restart the background service with `n1 service restart`.
- **Desktop won't start**: Use the recovery window's **Copy details** action when filing an issue, or reinstall the previous release from GitHub Releases.
