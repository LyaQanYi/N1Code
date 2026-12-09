# Mobile notifications

> **Note:** Background push notifications require a cloud relay, which is hard-disabled in N1 Code's pure-local builds (`hasCloudPublicConfig() === false`). Self-built mobile clients connecting over LAN or Tailscale receive live updates while connected.

Get push alerts, Live Activities, and home-screen widgets on iOS and Android when agents finish, fail, or need your approval or input.

## Prerequisites

- A cloud relay connection on both phone and host is required for background push notifications (unavailable in pure-local N1 Code builds; direct LAN/Tailscale connections do not deliver background push notifications).
- Enable **Publish agent activity** in **Settings → Sharing & access** on the host.
- Enable **Device Notifications** in **Settings → Notifications** on mobile (Android requires Android 7.0+ and Google Play services).

## Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (refreshes when you open N1 Code; marks unfinished work stale after 10 minutes).

## Notes

- Ordinary alerts are muted while the mobile app is in the foreground, though viewing a thread on another device does not silence your phone.
- Force-stopping N1 Code in Android system Settings pauses push delivery until you reopen the app.
