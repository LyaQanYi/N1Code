import { describe, expect, it } from "vite-plus/test";

import {
  ORCHESTRATION_TOGGLE_COLLAPSE_WIDTH_PX,
  ORCHESTRATION_TOGGLE_EXPAND_WIDTH_PX,
  resolveOrchestrationToggleCompact,
} from "./OrchestrationModeToggle";

describe("resolveOrchestrationToggleCompact", () => {
  it("collapses to icon-only below the collapse width threshold", () => {
    expect(resolveOrchestrationToggleCompact(ORCHESTRATION_TOGGLE_COLLAPSE_WIDTH_PX - 1, false)).toBe(
      true,
    );
    expect(resolveOrchestrationToggleCompact(320, false)).toBe(true);
  });

  it("stays expanded at or above the collapse threshold when currently expanded", () => {
    expect(resolveOrchestrationToggleCompact(ORCHESTRATION_TOGGLE_COLLAPSE_WIDTH_PX, false)).toBe(
      false,
    );
    expect(resolveOrchestrationToggleCompact(640, false)).toBe(false);
  });

  it("applies hysteresis between collapse and expand thresholds to prevent boundary jitter", () => {
    const midWidth = Math.floor(
      (ORCHESTRATION_TOGGLE_COLLAPSE_WIDTH_PX + ORCHESTRATION_TOGGLE_EXPAND_WIDTH_PX) / 2,
    );
    expect(resolveOrchestrationToggleCompact(midWidth, true)).toBe(true);
    expect(resolveOrchestrationToggleCompact(midWidth, false)).toBe(false);
    expect(resolveOrchestrationToggleCompact(ORCHESTRATION_TOGGLE_EXPAND_WIDTH_PX - 1, true)).toBe(
      true,
    );
    expect(resolveOrchestrationToggleCompact(ORCHESTRATION_TOGGLE_EXPAND_WIDTH_PX, true)).toBe(
      false,
    );
  });

  it("preserves current state for zero, negative, null, or non-finite widths", () => {
    expect(resolveOrchestrationToggleCompact(null, false)).toBe(false);
    expect(resolveOrchestrationToggleCompact(null, true)).toBe(true);
    expect(resolveOrchestrationToggleCompact(0, false)).toBe(false);
    expect(resolveOrchestrationToggleCompact(0, true)).toBe(true);
    expect(resolveOrchestrationToggleCompact(Number.NaN, true)).toBe(true);
  });
});
