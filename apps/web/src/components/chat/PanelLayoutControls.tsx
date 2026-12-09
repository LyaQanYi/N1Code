import {
  AppWindowIcon,
  Columns2Icon,
  Maximize2Icon,
  Minimize2Icon,
  PanelBottomIcon,
  PanelLeftOpenIcon,
  PanelRightIcon,
  PinIcon,
  Rows2Icon,
  SquareMenuIcon,
  XIcon,
} from "lucide-react";
import { useGT } from "gt-react";
import { memo, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";

import { isElectron } from "~/env";
import { readLocalApi } from "~/localApi";
import { cn, isMacPlatform } from "~/lib/utils";
import { requestWorkspaceContentFocus } from "~/lib/workspaceFocus";

import type { ThreadPanelPresentation } from "../../rightPanelLayout";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuShortcut,
  MenuTrigger,
} from "../ui/menu";
import { PopoverCreateHandle, PopoverTrigger } from "../ui/popover";
import { useMobileSidebarSheetMounted } from "../ui/sidebar";
import { Toggle } from "../ui/toggle";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** Matches the right inset of `ThreadPanelHeaderControl`. */
const THREAD_PANEL_HEADER_INSET_PX = 12;

export interface SplitLayoutControlsProps {
  readonly inSplitPane: boolean;
  readonly isPopoutWindow?: boolean | undefined;
  readonly isTransferring?: boolean | undefined;
  readonly hasOriginWindow?: boolean | undefined;
  readonly canSplitRight?: boolean | undefined;
  readonly canSplitBelow?: boolean | undefined;
  readonly onSplitRight: () => void;
  readonly onSplitDown: () => void;
  readonly onOpenInNewWindow: () => void;
  readonly onClosePane?: (() => void) | undefined;
  readonly onDockToMainWindow?: (() => void) | undefined;
}

const PopoutWindowControls = memo(function PopoutWindowControls({
  onDockToMainWindow,
  hasOriginWindow = false,
  disabled = false,
}: {
  readonly onDockToMainWindow?: (() => void) | undefined;
  readonly hasOriginWindow?: boolean | undefined;
  readonly disabled?: boolean | undefined;
}) {
  const gt = useGT();
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const returnLabel = hasOriginWindow ? gt`Return to origin window` : gt`Return to main window`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads initial Electron always-on-top window flag once for pop-out pin button
  useEffect(() => {
    if (!isElectron) return;
    let active = true;
    const api = readLocalApi();
    if (!api) return;
    void api.window.getAlwaysOnTop().then((value) => {
      if (active) setAlwaysOnTop(value);
    });
    return () => {
      active = false;
    };
  }, []);

  const handleToggleAlwaysOnTop = (pressed: boolean) => {
    setAlwaysOnTop(pressed);
    const api = readLocalApi();
    if (!api) return;
    void api.window.setAlwaysOnTop(pressed).then((confirmed) => {
      setAlwaysOnTop(confirmed);
    });
  };

  return (
    <>
      {onDockToMainWindow ? (
        <SharedTooltipTrigger
          render={
            <Button
              variant="ghost-muted"
              size="icon-sm"
              className="size-7 shrink-0 [-webkit-app-region:no-drag]"
              aria-label={returnLabel}
              data-popout-dock-main=""
              disabled={disabled}
              onClick={onDockToMainWindow}
            >
              <PanelLeftOpenIcon className="size-4" />
            </Button>
          }
          label={returnLabel}
          side="bottom"
        />
      ) : null}
      {isElectron ? (
        <SharedTooltipTrigger
          render={
            <span className="flex shrink-0">
              <Toggle
                className="shrink-0 [-webkit-app-region:no-drag]"
                pressed={alwaysOnTop}
                onPressedChange={handleToggleAlwaysOnTop}
                aria-label={gt`Keep window on top`}
                data-popout-always-on-top=""
                variant="ghost"
                size="sm"
              >
                <PinIcon className={cn("size-4", alwaysOnTop && "fill-current")} />
              </Toggle>
            </span>
          }
          label={gt`Keep window on top`}
          side="bottom"
        />
      ) : null}
    </>
  );
});

export interface PanelLayoutControlsProps {
  showThreadPanelControl?: boolean;
  showTerminalControl?: boolean;
  showRightPanelControl?: boolean;
  terminalAvailable: boolean;
  terminalOpen: boolean;
  terminalShortcutLabel: string | null;
  threadPanelOpen: boolean;
  threadPanelPresentation: ThreadPanelPresentation;
  threadPanelPopoverHandle?: ReturnType<typeof PopoverCreateHandle>;
  threadPanelShortcutLabel: string | null;
  rightPanelAvailable: boolean;
  rightPanelOpen: boolean;
  rightPanelShortcutLabel: string | null;
  rightPanelUnavailableLabel?: string;
  splitControls?: SplitLayoutControlsProps | undefined;
  onToggleTerminal: () => void;
  onToggleThreadPanel: () => void;
  onToggleRightPanel: () => void;
}

export const PanelLayoutControls = memo(function PanelLayoutControls({
  showThreadPanelControl = true,
  showTerminalControl = true,
  showRightPanelControl = true,
  terminalAvailable,
  terminalOpen,
  terminalShortcutLabel,
  threadPanelOpen,
  threadPanelPresentation,
  threadPanelPopoverHandle,
  threadPanelShortcutLabel,
  rightPanelAvailable,
  rightPanelOpen,
  rightPanelShortcutLabel,
  rightPanelUnavailableLabel,
  splitControls,
  onToggleTerminal,
  onToggleThreadPanel,
  onToggleRightPanel,
}: PanelLayoutControlsProps) {
  const gt = useGT();
  const closeFromPanelByPointer = useRef(false);
  const isMac = typeof navigator !== "undefined" && isMacPlatform(navigator.platform);
  const splitRightShortcut = isMac ? "⌃⌘\\" : "Ctrl+Alt+\\";
  const splitDownShortcut = isMac ? "⌃⌘-" : "Ctrl+Alt+-";
  const threadPanelToggle = (
    <Toggle
      className="relative shrink-0 [-webkit-app-region:no-drag]"
      pressed={threadPanelOpen}
      onPressedChange={threadPanelPresentation === "popover" ? undefined : onToggleThreadPanel}
      aria-label={gt`Toggle thread details panel`}
      variant="ghost"
      size="sm"
    >
      <SquareMenuIcon className="size-4" />
    </Toggle>
  );
  const threadPanelControl = (
    <SharedTooltipTrigger
      render={<span className="flex shrink-0" data-thread-panel-toggle />}
      label={
        threadPanelShortcutLabel
          ? gt`Toggle thread details (${{ shortcut: threadPanelShortcutLabel }})`
          : gt`Toggle thread details`
      }
      side="bottom"
    >
      {threadPanelPresentation === "popover" ? (
        <PopoverTrigger handle={threadPanelPopoverHandle} render={threadPanelToggle} />
      ) : (
        threadPanelToggle
      )}
    </SharedTooltipTrigger>
  );

  return (
    <div
      className="flex h-full shrink-0 items-center gap-1 [-webkit-app-region:no-drag]"
      data-panel-layout-controls
    >
      {showThreadPanelControl ? threadPanelControl : null}
      {showTerminalControl ? (
        <SharedTooltipTrigger
          render={<span className="flex shrink-0" />}
          label={
            terminalAvailable
              ? terminalShortcutLabel
                ? gt`Toggle terminal drawer (${{ shortcut: terminalShortcutLabel }})`
                : gt`Toggle terminal drawer`
              : gt`Terminal drawer is unavailable`
          }
          side="bottom"
        >
          <Toggle
            className="shrink-0 [-webkit-app-region:no-drag]"
            pressed={terminalOpen}
            onPressedChange={onToggleTerminal}
            aria-label={gt`Toggle terminal drawer`}
            variant="ghost"
            size="sm"
            disabled={!terminalAvailable}
          >
            <PanelBottomIcon className="size-4" />
          </Toggle>
        </SharedTooltipTrigger>
      ) : null}
      {showRightPanelControl ? (
        <SharedTooltipTrigger
          render={<span className="flex shrink-0" />}
          label={
            rightPanelAvailable
              ? rightPanelShortcutLabel
                ? gt`Toggle right panel (${{ shortcut: rightPanelShortcutLabel }})`
                : gt`Toggle right panel`
              : (rightPanelUnavailableLabel ?? gt`Right panel is unavailable`)
          }
          side="bottom"
        >
          <Toggle
            className="shrink-0 [-webkit-app-region:no-drag]"
            pressed={rightPanelOpen}
            onPointerDown={() => {
              // The press moves focus onto this button, so read where it was first.
              closeFromPanelByPointer.current =
                rightPanelOpen &&
                document.activeElement?.closest('[data-workspace-area="panel"]') != null;
            }}
            onPressedChange={(_pressed, { event }) => {
              const isPointerClick = event instanceof MouseEvent && event.detail > 0;
              const shouldFocusChat = isPointerClick && closeFromPanelByPointer.current;
              closeFromPanelByPointer.current = false;
              onToggleRightPanel();
              if (shouldFocusChat) requestWorkspaceContentFocus();
            }}
            aria-label={gt`Toggle right panel`}
            data-right-panel-toggle
            variant="ghost"
            size="sm"
            disabled={!rightPanelAvailable}
          >
            <PanelRightIcon className="size-4" />
          </Toggle>
        </SharedTooltipTrigger>
      ) : null}
      {splitControls ? (
        <>
          {splitControls.inSplitPane || splitControls.isPopoutWindow ? (
            <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-border/80" />
          ) : null}
          {splitControls.isPopoutWindow ? (
            <PopoutWindowControls
              onDockToMainWindow={splitControls.onDockToMainWindow}
              hasOriginWindow={splitControls.hasOriginWindow}
              disabled={splitControls.isTransferring}
            />
          ) : null}
          <Menu>
            <SharedTooltipTrigger
              render={
                <MenuTrigger
                  render={
                    <Button
                      variant="ghost-muted"
                      size="icon-sm"
                      className="size-7 shrink-0 [-webkit-app-region:no-drag]"
                      aria-label={gt`Split or open in new window`}
                      data-split-layout-menu-trigger=""
                      disabled={splitControls.isTransferring}
                    />
                  }
                >
                  <Columns2Icon className="size-4" />
                </MenuTrigger>
              }
              label={gt`Split view or new window`}
              side="bottom"
            />
            <MenuPopup align="end">
              <MenuItem
                disabled={splitControls.isTransferring || splitControls.canSplitRight === false}
                onClick={splitControls.onSplitRight}
              >
                <Columns2Icon className="size-3.5 text-muted-foreground" />
                <MenuItemLabel>{gt`Split right`}</MenuItemLabel>
                <MenuShortcut>{splitRightShortcut}</MenuShortcut>
              </MenuItem>
              <MenuItem
                disabled={splitControls.isTransferring || splitControls.canSplitBelow === false}
                onClick={splitControls.onSplitDown}
              >
                <Rows2Icon className="size-3.5 text-muted-foreground" />
                <MenuItemLabel>{gt`Split down`}</MenuItemLabel>
                <MenuShortcut>{splitDownShortcut}</MenuShortcut>
              </MenuItem>
              <MenuSeparator />
              <MenuItem
                disabled={splitControls.isTransferring}
                onClick={splitControls.onOpenInNewWindow}
              >
                <AppWindowIcon className="size-3.5 text-muted-foreground" />
                <MenuItemLabel>{gt`Move to new window`}</MenuItemLabel>
              </MenuItem>
              {(splitControls.isPopoutWindow || splitControls.hasOriginWindow) &&
              splitControls.onDockToMainWindow ? (
                <MenuItem
                  disabled={splitControls.isTransferring}
                  onClick={splitControls.onDockToMainWindow}
                >
                  <PanelLeftOpenIcon className="size-3.5 text-muted-foreground" />
                  <MenuItemLabel>
                    {splitControls.hasOriginWindow
                      ? gt`Return to origin window`
                      : gt`Return to main window`}
                  </MenuItemLabel>
                </MenuItem>
              ) : null}
            </MenuPopup>
          </Menu>
          {splitControls.inSplitPane && splitControls.onClosePane ? (
            <SharedTooltipTrigger
              render={
                <Button
                  variant="ghost-muted"
                  size="icon-sm"
                  className="size-7 shrink-0 [-webkit-app-region:no-drag]"
                  aria-label={gt`Close pane`}
                  data-split-pane-close=""
                  onClick={splitControls.onClosePane}
                >
                  <XIcon className="size-4" />
                </Button>
              }
              label={gt`Close pane`}
              side="bottom"
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
});

export const RightPanelMaximizeControl = memo(function RightPanelMaximizeControl({
  maximized,
  onToggle,
  shortcutLabel,
}: {
  maximized: boolean;
  onToggle: () => void;
  shortcutLabel: string | null;
}) {
  const gt = useGT();
  const label = maximized ? gt`Restore panel size` : gt`Maximize panel`;
  const tooltipLabel = shortcutLabel
    ? maximized
      ? gt`Restore panel size (${{ shortcut: shortcutLabel }})`
      : gt`Maximize panel (${{ shortcut: shortcutLabel }})`
    : label;
  return (
    <SharedTooltipTrigger
      render={
        <Toggle
          className="shrink-0 [-webkit-app-region:no-drag]"
          pressed={maximized}
          onPressedChange={onToggle}
          aria-label={label}
          variant="ghost"
          size="sm"
        >
          {maximized ? <Minimize2Icon className="size-4" /> : <Maximize2Icon className="size-4" />}
        </Toggle>
      }
      label={tooltipLabel}
      side="bottom"
    />
  );
});

/** The thread panel toggle on a header whose right side the inline right panel covers. */
export function ThreadPanelHeaderControl(props: PanelLayoutControlsProps) {
  const mobileSidebarSheetMounted = useMobileSidebarSheetMounted();
  return (
    <div
      className={cn(
        "absolute top-[var(--workspace-controls-top)] right-[calc(env(safe-area-inset-right)+0.75rem)] z-50 flex h-[var(--workspace-topbar-height)] items-center [-webkit-app-region:no-drag]",
        mobileSidebarSheetMounted && "hidden",
      )}
      data-workspace-titlebar-controls
    >
      <PanelLayoutControls
        {...props}
        splitControls={undefined}
        showTerminalControl={false}
        showRightPanelControl={false}
      />
    </div>
  );
}

/** The window's top-right panel controls, with the maximize toggle while the panel is open. */
export function WorkspaceTitlebarControls(props: {
  readonly showMaximizeControl: boolean;
  readonly rightPanelOpen: boolean;
  readonly animationsActive: boolean;
  readonly maximized: boolean;
  readonly onToggleMaximized: () => void;
  readonly maximizeShortcutLabel: string | null;
  readonly positioned?: "fixed" | "absolute";
  readonly reserveWcoRightInset?: boolean;
  readonly children: ReactNode;
}) {
  const { rightPanelOpen, maximized, positioned = "fixed", reserveWcoRightInset = false } = props;
  const controlsRef = useRef<HTMLDivElement | null>(null);
  const previous = useRef({ rightPanelOpen, maximized });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the toggle's slide before the commit that swapped it in paints; the animation is cancelled on change or unmount.
  useLayoutEffect(() => {
    const { rightPanelOpen: wasOpen, maximized: wasMaximized } = previous.current;
    previous.current = { rightPanelOpen, maximized };
    if (!wasOpen || rightPanelOpen || wasMaximized) return;
    const toggle = controlsRef.current?.querySelector("[data-thread-panel-toggle]");
    const panel = toggle?.ownerDocument.querySelector("[data-preview-panel-mode='inline']");
    const timing = panel?.getAnimations()[0]?.effect?.getTiming();
    if (!toggle || !panel || !timing) return;
    // The header's toggle was just removed, so slide this one in from where it sat.
    const headerRight = panel.getBoundingClientRect().left - THREAD_PANEL_HEADER_INSET_PX;
    const offset = headerRight - toggle.getBoundingClientRect().right;
    const animation = toggle.animate(
      [{ transform: `translateX(${offset}px)` }, { transform: "none" }],
      { ...timing, easing: getComputedStyle(panel).transitionTimingFunction },
    );
    return () => animation.cancel();
  }, [rightPanelOpen, maximized]);

  const mobileSidebarSheetMounted = useMobileSidebarSheetMounted();
  return (
    <div
      ref={controlsRef}
      className={cn(
        positioned === "absolute"
          ? cn(
              "pointer-events-none absolute top-0 right-2.5 z-40 flex h-[var(--workspace-topbar-height)] items-center gap-1 [-webkit-app-region:no-drag]",
              reserveWcoRightInset &&
                "wco:top-[var(--workspace-controls-top)] wco:right-[var(--workspace-controls-right)]",
            )
          : "pointer-events-none fixed top-[var(--workspace-controls-top)] right-[var(--workspace-controls-right)] z-50 mr-px flex h-[var(--workspace-topbar-height)] items-center gap-1 [-webkit-app-region:no-drag]",
        mobileSidebarSheetMounted && "hidden",
      )}
      data-workspace-titlebar-controls
    >
      {props.showMaximizeControl ? (
        <span
          aria-hidden={!props.rightPanelOpen}
          // Fading out on close would show it beside the thread details toggle that replaces it.
          className={cn(
            "flex shrink-0",
            props.rightPanelOpen &&
              props.animationsActive &&
              "motion-safe:transition-opacity motion-safe:duration-(--panel-animation-duration) motion-safe:ease-out",
            props.rightPanelOpen
              ? "pointer-events-auto opacity-100"
              : "pointer-events-none absolute right-full mr-1 opacity-0",
          )}
          inert={!props.rightPanelOpen}
        >
          <RightPanelMaximizeControl
            maximized={props.maximized}
            onToggle={props.onToggleMaximized}
            shortcutLabel={props.maximizeShortcutLabel}
          />
        </span>
      ) : null}
      <div className="pointer-events-auto flex h-full items-center">{props.children}</div>
    </div>
  );
}
