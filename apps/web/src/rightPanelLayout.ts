export const RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY = "(max-width: 980px)";

/**
 * Minimum pane width required to display chat and an inline right panel side-by-side
 * without squeezing the chat column.
 */
export const RIGHT_PANEL_OVERLAY_PANE_WIDTH_THRESHOLD_PX = 820;

/**
 * Minimum pane width required to render a side-by-side diff view before falling back
 * to unified diff mode.
 */
export const DIFF_SIDE_BY_SIDE_MIN_PANE_WIDTH_PX = 760;

export type ThreadPanelPresentation = "inline" | "popover";

/**
 * Returns true when the right panel should render as a slide-over overlay drawer
 * rather than an inline column. Uses the measured pane width when available so narrow
 * split panes switch to overlay mode even on wide viewports.
 */
export function shouldUseOverlayRightPanel(
  paneWidth: number | null | undefined,
  viewportCompact: boolean,
  thresholdPx: number = RIGHT_PANEL_OVERLAY_PANE_WIDTH_THRESHOLD_PX,
): boolean {
  if (viewportCompact) {
    return true;
  }
  if (
    paneWidth === null ||
    paneWidth === undefined ||
    !Number.isFinite(paneWidth) ||
    paneWidth <= 0
  ) {
    return false;
  }
  return paneWidth < thresholdPx;
}

/**
 * Returns true when a pane is wide enough for side-by-side diff rendering.
 * Falls back to true when `paneWidth` has not been measured yet.
 */
export function canUseSideBySideDiffInPane(
  paneWidth: number | null | undefined,
  thresholdPx: number = DIFF_SIDE_BY_SIDE_MIN_PANE_WIDTH_PX,
): boolean {
  if (
    paneWidth === null ||
    paneWidth === undefined ||
    !Number.isFinite(paneWidth) ||
    paneWidth <= 0
  ) {
    return true;
  }
  return paneWidth >= thresholdPx;
}
