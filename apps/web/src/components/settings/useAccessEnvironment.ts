import type { EnvironmentId } from "@t3tools/contracts";

import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";

function resolveLocalEnvironmentId(input: {
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly connected: boolean;
  }>;
  readonly selected: EnvironmentId | null;
}): EnvironmentId | null {
  if (
    input.selected !== null &&
    input.environments.some((environment) => environment.environmentId === input.selected)
  ) {
    return input.selected;
  }
  if (
    input.primaryEnvironmentId !== null &&
    input.environments.some(
      (environment) => environment.environmentId === input.primaryEnvironmentId,
    )
  ) {
    return input.primaryEnvironmentId;
  }
  return (
    input.environments.find((environment) => environment.connected)?.environmentId ??
    input.environments[0]?.environmentId ??
    null
  );
}

/**
 * Resolves the active local environment candidate and its display label.
 */
export function useAccessEnvironment(requested: EnvironmentId | null) {
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const candidates = environments.filter(
    (environment) =>
      environment.environmentId === primaryEnvironmentId ||
      environment.environmentId === requested ||
      environment.entry.enabled,
  );
  const environmentId = resolveLocalEnvironmentId({
    primaryEnvironmentId,
    environments: candidates.map((environment) => ({
      environmentId: environment.environmentId,
      connected: environment.connection.phase === "connected",
    })),
    selected: requested,
  });
  const environment =
    candidates.find((candidate) => candidate.environmentId === environmentId) ?? null;
  return {
    candidates,
    environment,
    label: environment ? settingsScopeEnvironmentLabel(environment, candidates) : null,
  };
}
