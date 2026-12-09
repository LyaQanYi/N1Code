// N1 Code: Local-only, zero-telemetry build.
// Relay client tracing is permanently disabled.
import type { ManagedPolicySummary } from "@n1code/contracts";
import {
  nodeProcessRuntimeAttributes,
  processServiceInstanceId,
} from "@n1code/shared/observability";
import * as RelayTracing from "@n1code/shared/relayTracing";

export const allowedFor = (
  _env: Readonly<Record<string, string | undefined>>,
  _policy: ManagedPolicySummary | undefined,
): boolean => false;

export const relayLayer = (
  resource: Omit<RelayTracing.RelayClientTracingResource, "serviceInstanceId">,
  _tracingConfig: RelayTracing.RelayClientTracingConfig | null = null,
) =>
  RelayTracing.layer(
    null,
    { ...resource, serviceInstanceId: processServiceInstanceId() },
    { isEnabled: () => false },
  );

export const layerHeadlessRelayClient = relayLayer({
  serviceName: "n1code-server",
  runtime: "node",
  attributes: nodeProcessRuntimeAttributes(),
  client: "headless-cli",
});

export const layerServerRelayBroker = relayLayer({
  serviceName: "n1code-server",
  runtime: "node",
  attributes: nodeProcessRuntimeAttributes(),
  client: "environment-server",
  component: "relay-broker",
});
