import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_ORCHESTRATION_PREFERENCES,
  OrchestrationPreferencesSchema,
} from "./orchestrationPreferences";
import * as Schema from "effect/Schema";

const decodeOrchestrationPreferences = Schema.decodeSync(OrchestrationPreferencesSchema);

describe("orchestrationPreferences", () => {
  it("defaults to non-destructive squash merge with cleanupWorktreeAfterMerge disabled", () => {
    expect(DEFAULT_ORCHESTRATION_PREFERENCES.defaultMergeStrategy).toBe("squash");
    expect(DEFAULT_ORCHESTRATION_PREFERENCES.cleanupWorktreeAfterMerge).toBe(false);
    expect(decodeOrchestrationPreferences(DEFAULT_ORCHESTRATION_PREFERENCES)).toEqual(
      DEFAULT_ORCHESTRATION_PREFERENCES,
    );
  });
});
