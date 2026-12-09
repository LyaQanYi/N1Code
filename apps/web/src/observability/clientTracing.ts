// N1 Code: Local-only, zero-telemetry build.
// Client OTLP tracing export is permanently disabled.
import * as ClientTracer from "./clientTracer";

export function configureClientTracing(): Promise<void> {
  ClientTracer.setDelegate(null);
  return Promise.resolve();
}
