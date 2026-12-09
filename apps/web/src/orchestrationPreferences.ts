import {
  DEFAULT_ORCHESTRATION_MODE,
  GitCollectAndMergeStrategy,
  OrchestrationMode,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "./hooks/useLocalStorage";

export const ORCHESTRATION_PREFERENCES_STORAGE_KEY = "n1code:orchestration-preferences";

export const OrchestrationPreferencesSchema = Schema.Struct({
  defaultMode: OrchestrationMode,
  defaultMergeStrategy: GitCollectAndMergeStrategy,
  cleanupWorktreeAfterMerge: Schema.Boolean,
});
export type OrchestrationPreferences = typeof OrchestrationPreferencesSchema.Type;

export const DEFAULT_ORCHESTRATION_PREFERENCES: OrchestrationPreferences = {
  defaultMode: DEFAULT_ORCHESTRATION_MODE,
  defaultMergeStrategy: "squash",
  cleanupWorktreeAfterMerge: true,
};

function readInitialOrchestrationPreferences(): OrchestrationPreferences {
  if (typeof window === "undefined") {
    return DEFAULT_ORCHESTRATION_PREFERENCES;
  }
  try {
    const legacyMode = window.localStorage.getItem("n1code:default-orchestration-mode");
    if (legacyMode === "solo" || legacyMode === "orchestrate") {
      return {
        ...DEFAULT_ORCHESTRATION_PREFERENCES,
        defaultMode: legacyMode,
      };
    }
  } catch {
    // Ignore storage access failures.
  }
  return DEFAULT_ORCHESTRATION_PREFERENCES;
}

const INITIAL_ORCHESTRATION_PREFERENCES = readInitialOrchestrationPreferences();

export function useOrchestrationPreferences(): readonly [
  OrchestrationPreferences,
  (patch: Partial<OrchestrationPreferences>) => void,
  () => void,
] {
  const [preferences, setPreferences] = useLocalStorage(
    ORCHESTRATION_PREFERENCES_STORAGE_KEY,
    INITIAL_ORCHESTRATION_PREFERENCES,
    OrchestrationPreferencesSchema,
  );

  const updatePreferences = (patch: Partial<OrchestrationPreferences>) => {
    setPreferences((current) => ({ ...current, ...patch }));
  };

  const resetPreferences = () => {
    setPreferences(DEFAULT_ORCHESTRATION_PREFERENCES);
  };

  return [preferences, updatePreferences, resetPreferences] as const;
}
