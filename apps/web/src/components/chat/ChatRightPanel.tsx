import { useEffect } from "react";

import { usePreviewPanelInlineSize } from "../../hooks/usePreviewPanelInlineSize";
import { RightPanelSheet } from "../RightPanelSheet";
import { RightPanelTabs, type RightPanelTabsProps } from "../RightPanelTabs";

type ChatRightPanelProps = Omit<RightPanelTabsProps, "mode" | "inlineSize" | "maximized"> & {
  readonly sheet: boolean;
  /** When true, renders as a pane-scoped slide-over drawer instead of squeezing chat or covering sibling panes. */
  readonly overlayInPane?: boolean | undefined;
  readonly maximized: boolean;
  readonly workspaceLayoutElement: HTMLElement | null;
  readonly widthStorageKey: string;
  readonly sheetAnimationDurationMs: number;
  readonly onCloseSheet: () => void;
};

/**
 * The right panel, inline beside the chat column, as a pane-scoped overlay drawer
 * inside narrow split panes, or as a viewport sheet on compact viewports.
 */
export function ChatRightPanel(props: ChatRightPanelProps) {
  const {
    sheet,
    overlayInPane = false,
    workspaceLayoutElement,
    widthStorageKey,
    sheetAnimationDurationMs,
    onCloseSheet,
    maximized,
    layoutControls,
    ...tabs
  } = props;
  const inlineSize = usePreviewPanelInlineSize({
    container: workspaceLayoutElement,
    widthStorageKey,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the pane-scoped overlay drawer on Escape when this pane holds focus
  useEffect(() => {
    if (!overlayInPane || tabs.open !== true) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.repeat) return;
      if (
        workspaceLayoutElement &&
        document.activeElement instanceof Node &&
        document.activeElement !== document.body &&
        !workspaceLayoutElement.contains(document.activeElement)
      ) {
        return;
      }
      event.preventDefault();
      onCloseSheet();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onCloseSheet, overlayInPane, tabs.open, workspaceLayoutElement]);

  if (overlayInPane && !maximized) {
    const state = tabs.open === true ? "open" : "closed";
    return (
      <div
        className="n1-right-panel-overlay-shell"
        data-right-panel-overlay-in-pane="true"
        data-state={state}
        inert={tabs.open !== true}
      >
        <div
          aria-hidden="true"
          data-state={state}
          className="n1-right-panel-overlay-backdrop"
          onClick={onCloseSheet}
        />
        <div data-state={state} className="n1-right-panel-overlay-drawer">
          <RightPanelTabs
            {...tabs}
            mode="sheet"
            overlayInPane
            inlineSize={inlineSize}
            layoutControls={layoutControls}
          />
        </div>
      </div>
    );
  }

  if (!sheet) {
    return <RightPanelTabs {...tabs} mode="inline" maximized={maximized} inlineSize={inlineSize} />;
  }
  return (
    <RightPanelSheet
      animationDurationMs={sheetAnimationDurationMs}
      open={tabs.open === true}
      onClose={onCloseSheet}
    >
      <RightPanelTabs
        {...tabs}
        mode="sheet"
        inlineSize={inlineSize}
        layoutControls={layoutControls}
      />
    </RightPanelSheet>
  );
}
