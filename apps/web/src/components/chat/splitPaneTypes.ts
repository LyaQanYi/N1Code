import type { GridRow, SplitOpenPlacement, WorkspaceSplitTarget } from "../../workspaceSplitLayout";

export interface SinglePaneSplitActions {
  readonly onSplitRight: () => void;
  readonly onSplitDown: () => void;
  readonly onOpenInNewWindow: () => void;
}

export interface SplitPaneDragStartEvent {
  readonly clientX: number;
  readonly clientY: number;
  readonly pointerId?: number | undefined;
}

export interface ChatSplitPaneContext {
  readonly paneId: string;
  readonly paneIndex: number;
  readonly col: number;
  readonly row: GridRow;
  readonly totalCols: number;
  readonly isPrimary: boolean;
  readonly isLastCol: boolean;
  readonly isTopRow: boolean;
  readonly isFocused: boolean;
  readonly isSplitMode: boolean;
  readonly isPopoutWindow: boolean;
  readonly isTransferring?: boolean | undefined;
  readonly hasOriginWindow?: boolean | undefined;
  readonly canSplitRight?: boolean | undefined;
  readonly canSplitBelow?: boolean | undefined;
  readonly paneWidth: number | null;
  readonly onFocusPane: () => void;
  readonly onClosePane: () => void;
  readonly onPopOutPane: () => void;
  readonly onDockToMainWindow?: (() => void) | undefined;
  readonly onStartPaneDrag?: ((event: SplitPaneDragStartEvent) => void) | undefined;
  readonly onSplitPane?:
    | ((placement: Extract<SplitOpenPlacement, "right" | "below">) => void)
    | undefined;
  readonly onNavigateTarget?: ((target: WorkspaceSplitTarget) => void) | undefined;
}
