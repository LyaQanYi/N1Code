# Remote & cloud relay troubleshooting

## Why T3 Connect / cloud relay is unavailable

N1 Code is a **pure-local, zero-telemetry** fork. Upstream's **T3 Connect** cloud relay and **Clerk** cloud authentication are intentionally disabled at both compile time and runtime:

- `apps/web/vite.config.ts` hardcodes Clerk, relay, and hosted-app environment variables to `""`.
- `hasCloudPublicConfig()` returns `false` on web and server; no cloud sign-in, Cloudflare relay tunnel, or Clerk session can start.
- Desktop's Clerk preload bridge and CSP origins are removed.

To reach a host remotely in N1 Code, use **LAN pairing**, **Tailscale HTTPS**, or **Desktop-managed SSH** ([Remote access](./remote-access.md)).

## Troubleshooting direct remote connections

### Host is unreachable over LAN

1. Confirm the host is awake and running N1 Code (`n1 service status` for a background service, or check that `n1 serve --lan` is running).
2. Confirm LAN binding is enabled (`n1 up --lan` sets `T3CODE_LAN=true` in `~/.n1/service.env`; a default install binds only to `127.0.0.1`).
3. Check the host firewall allows inbound connections to the server port (default `3773`) on your private network.
4. Generate a fresh one-time pairing link on the host with `n1 pair`.

### Tailscale HTTPS fails to connect

1. Verify both devices are signed in to the same tailnet (`tailscale status`).
2. Confirm MagicDNS and HTTPS certificates are enabled in your Tailscale admin console.
3. On Linux, confirm the host user has Tailscale operator permission (`sudo tailscale set --operator="$USER"`).
4. Check `tailscale serve status` and re-run `n1 serve --tailscale-serve` or `n1 pair --tailscale`.

### Desktop-managed SSH fails

1. Verify plain SSH succeeds from a terminal (`ssh user@example.com 'echo ok'`).
2. Verify provider CLIs are on the remote non-interactive login shell's `PATH` (`ssh user@example.com 'sh -lc "command -v claude codex"'`).
3. For 2FA/Duo hosts, configure SSH `ControlMaster` in `~/.ssh/config` and open a terminal SSH session first.

### Version mismatch between client and host

Client and server must share a compatible orchestration protocol. Upgrade whichever side the notice names from GitHub Releases, `npm i -g @n1-code/cli@latest`, or source ([Updating N1 Code](./updating.md)).

### Background service stops after SSH logout

On Linux, enable systemd user lingering (`sudo loginctl enable-linger "$(id -un)"`) and see [Background service troubleshooting](./background-service.md#troubleshooting).

## Reporting a problem

Open an issue in this repository's GitHub Issues and include:

- **Copy diagnostics** from the environment's **Details**
- Output of `n1 status` and `n1 service status` on the host
- Relevant sanitized excerpts from `~/.n1/userdata/logs/`
