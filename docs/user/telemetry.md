# Zero telemetry and diagnostics

N1 Code operates in **pure-local, zero-telemetry mode**. Product analytics, external OpenTelemetry exporters, cloud relay tracing, Clerk cloud authentication, and remote desktop auto-updates are removed or hard-disabled at both compile time and runtime.

## What is hard-disabled

All telemetry and cloud-service disablements are enforced in code and verified by the automated guardrail suite in [`apps/server/src/telemetry/ZeroTelemetry.test.ts`](../../apps/server/src/telemetry/ZeroTelemetry.test.ts):

- **Product usage analytics (PostHog):** `AnalyticsService` is a pure local no-op (`record()` returns `false`, `flush` is a no-op). Zero PostHog ingest URLs or project keys exist in runtime source.
- **External OpenTelemetry (OTLP) export:** `OtelEnvironment` is hard-locked to `disabled: true` and `resolveSignalEndpoint()` always returns `undefined`, regardless of `OTEL_EXPORTER_OTLP_*` or `T3CODE_OTLP_*` environment variables. No `OtlpTracer`, `OtlpMetrics`, or `OtlpLogger` outbound constructors exist in runtime source.
- **Cloud relay tracing (Axiom):** `isRelayTracingEnabled()` always returns `false` and `RelayTracing.layer` provides `Option.none()`.
- **Cloud relay & Clerk authentication:** Compile-time web build flags (`apps/web/vite.config.ts`) freeze all Clerk and relay variables to `""`, `hasCloudPublicConfig()` unconditionally returns `false` on web and server, and Electron's Clerk preload bridge and CSP allowances are removed.
- **Remote desktop auto-updates:** Hard-disabled across three layers (update policy locked to `mode: "off"`, `ElectronUpdater` stubbed with zero runtime `electron-updater` imports, and desktop update repository hardcoded to `""`). See [Updating N1 Code](./updating.md).

## Non-telemetry public data fetches (disclosure)

N1 Code sends **no telemetry, no usage events, and no user/install identifiers**. For full transparency, two read-only public `GET` requests to public GitHub metadata files remain in the server:

1. **Model catalog manifest (`apps/server/src/provider/ModelManifest.ts`)**
   - **Endpoint:** `https://raw.githubusercontent.com/pingdotgg/t3code/main/apps/server/src/provider/model-manifest.json`
   - **When it runs:** Refreshes model metadata (1-hour TTL, cached to disk; falls back to the bundled `model-manifest.json` offline) when **Provider update checks** (`enableProviderUpdateChecks`) is enabled (defaults to `true`).
   - **How to disable:** Turn off **Settings → Maintenance → Provider update checks** (or set `"enableProviderUpdateChecks": false` in `settings.json`).
2. **Token pricing table (`apps/server/src/usage/UsageService.ts`)**
   - **Endpoint:** `https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json` (with fallback to the public GitHub API metadata for the same file)
   - **When it runs:** Read-only fetch (24-hour disk cache) when computing token cost estimates on the `/usage` page. No prompt, account, or usage counts are uploaded.

### User-initiated network connections

Outbound connections also occur only when you explicitly configure or invoke a feature:

- **AI providers:** API calls, OAuth sign-in, quota queries, and provider CLI downloads/updates for the coding agents you enable in **Settings → Providers**.
- **Optional downloads & integrations:** Local speech/Whisper model downloads from Hugging Face (when using on-device voice), headless Chrome-for-Testing download (when opening the built-in server preview browser), Open VSX theme search (in **Settings → Appearance**), Expo/EAS device preview, and Git remotes / issue trackers you configure.

## Local diagnostics

Diagnostic logs and rotated server trace files are written **strictly to local disk** under `~/.n1/userdata/logs` (or your custom `--base-dir`).

- View live logs, local trace spans, and child processes in **Settings → Maintenance → Diagnostics**.
- Summarize local server traces from the host terminal with `n1 trace summary` ([Maintenance and diagnostics](./diagnostics.md)).
- External OTLP collector export is disabled in N1 Code; diagnostics never leave your machine automatically.
