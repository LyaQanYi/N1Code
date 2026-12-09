# Relay observability (disabled in N1 Code)

N1 Code does **not** operate a hosted cloud relay, Axiom ingestion pipeline, or mobile crash/telemetry collection service. All relay tracing, OTLP external exporters, and cloud auth endpoints are hard-disabled at compile time and runtime (verified by [`ZeroTelemetry.test.ts`](../../apps/server/src/telemetry/ZeroTelemetry.test.ts)).

For local observability and troubleshooting in N1 Code:

- Inspect local server logs and rotated trace files under `~/.n1/userdata/logs/` or via `n1 trace summary` ([Maintenance and diagnostics](../user/diagnostics.md)).
- See [04 · Observability](./04_observability.md) for local tracing conventions.
- See [06 · Cloud relay (disabled in N1 Code)](../internals/06_t3-connect.md) for why gated upstream relay files remain in the source tree to minimize upstream sync conflicts.
