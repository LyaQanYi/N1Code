# Product analytics and zero-telemetry invariant

N1 Code does not collect product analytics, usage telemetry, or external OTLP/relay traces. This document records the hard-lock invariants that prevent telemetry regressions—especially during upstream merges ([fork sync runbook](../operations/fork-sync.md)).

## Hard-locked components

- **`AnalyticsService` ([`apps/server/src/telemetry/AnalyticsService.ts`](../../apps/server/src/telemetry/AnalyticsService.ts)):** Pure local no-op implementation. `record()` returns `false`, `flush` is `Effect.void`, and no HTTP client, PostHog ingest endpoint, or install-ID hashing pipeline is wired.
- **`OtelEnvironment` ([`packages/shared/src/otelEnvironment.ts`](../../packages/shared/src/otelEnvironment.ts)):** Hard-locked to `disabled: true`. `isRelayTracingEnabled()` always returns `false` and `resolveSignalEndpoint()` always returns `undefined`, ignoring `OTEL_EXPORTER_OTLP_*` and `T3CODE_OTLP_*` environment variables.
- **`RelayTracing` ([`packages/shared/src/relayTracing.ts`](../../packages/shared/src/relayTracing.ts), [`apps/server/src/cloud/relayTracing.ts`](../../apps/server/src/cloud/relayTracing.ts)):** Always yields `Option.none()`; no spans leave the host.
- **Local-only observability ([`apps/server/src/observability/Observability.ts`](../../apps/server/src/observability/Observability.ts), [`apps/server/src/serverLogger.ts`](../../apps/server/src/serverLogger.ts), [`apps/desktop/src/app/DesktopObservability.ts`](../../apps/desktop/src/app/DesktopObservability.ts)):** Write structured logs and rotated traces strictly to local disk.

## Automated guardrails

[`apps/server/src/telemetry/ZeroTelemetry.test.ts`](../../apps/server/src/telemetry/ZeroTelemetry.test.ts) must pass on every change and every upstream merge. It enforces both runtime behavior and static source scans across `apps/server/src`, `apps/desktop/src`, `apps/web/src`, and `packages/shared/src` (non-test files):

1. `AnalyticsService.record()` returns `false` and `flush` completes as a no-op.
2. `OtelEnvironment` and `RelayTracing` stay disabled even when OTLP/relay environment variables or config are supplied (verified with a failing `HttpClient`).
3. Zero runtime source matches for PostHog ingest URLs or `phc_*` keys, relay/Clerk T3 hostnames, `electron-updater` imports, Clerk Electron main/preload bridges (`createClerkBridge`, `exposeClerkBridge`), or `OtlpTracer`/`OtlpMetrics`/`OtlpLogger` constructors.

## Read-only public metadata fetches

Two non-telemetry public `GET` fetches remain and must stay strictly read-only, cache-backed, and free of user/install identifiers (disclosed publicly in [`docs/user/telemetry.md`](../user/telemetry.md)):

- [`apps/server/src/provider/ModelManifest.ts`](../../apps/server/src/provider/ModelManifest.ts): fetches public `model-manifest.json` when `settings.enableProviderUpdateChecks` is `true` (falls back to the bundled manifest offline).
- [`apps/server/src/usage/UsageService.ts`](../../apps/server/src/usage/UsageService.ts): fetches LiteLLM's public `model_prices_and_context_window.json` for `/usage` cost calculations (24h disk cache).

If either changes behavior or another background network fetch is introduced, update [`docs/user/telemetry.md`](../user/telemetry.md) in the same change.
