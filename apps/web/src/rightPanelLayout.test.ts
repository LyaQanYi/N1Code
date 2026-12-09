import { describe, expect, it } from "vite-plus/test";

import {
  canUseSideBySideDiffInPane,
  DIFF_SIDE_BY_SIDE_MIN_PANE_WIDTH_PX,
  RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY,
  RIGHT_PANEL_OVERLAY_PANE_WIDTH_THRESHOLD_PX,
  shouldUseOverlayRightPanel,
} from "./rightPanelLayout";

describe("rightPanelLayout", () => {
  it("preserves legacy media query export", () => {
    expect(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY).toBe("(max-width: 980px)");
  });

  it("switches narrow split panes to overlay mode regardless of viewport width", () => {
    expect(shouldUseOverlayRightPanel(480, false)).toBe(true);
    expect(shouldUseOverlayRightPanel(RIGHT_PANEL_OVERLAY_PANE_WIDTH_THRESHOLD_PX - 1, false)).toBe(
      true,
    );
    expect(shouldUseOverlayRightPanel(RIGHT_PANEL_OVERLAY_PANE_WIDTH_THRESHOLD_PX, false)).toBe(
      false,
    );
    expect(shouldUseOverlayRightPanel(1100, false)).toBe(false);
  });

  it("always uses overlay mode when viewportCompact is true and falls back cleanly when paneWidth is unmeasured", () => {
    expect(shouldUseOverlayRightPanel(1200, true)).toBe(true);
    expect(shouldUseOverlayRightPanel(null, true)).toBe(true);
    expect(shouldUseOverlayRightPanel(null, false)).toBe(false);
    expect(shouldUseOverlayRightPanel(undefined, false)).toBe(false);
    expect(shouldUseOverlayRightPanel(0, false)).toBe(false);
    expect(shouldUseOverlayRightPanel(Number.NaN, false)).toBe(false);
    expect(shouldUseOverlayRightPanel(700, false, 650)).toBe(false);
  });

  it("checks pane width for side-by-side diff fallback", () => {
    expect(canUseSideBySideDiffInPane(DIFF_SIDE_BY_SIDE_MIN_PANE_WIDTH_PX - 1)).toBe(false);
    expect(canUseSideBySideDiffInPane(DIFF_SIDE_BY_SIDE_MIN_PANE_WIDTH_PX)).toBe(true);
    expect(canUseSideBySideDiffInPane(null)).toBe(true);
    expect(canUseSideBySideDiffInPane(0)).toBe(true);
  });
});
