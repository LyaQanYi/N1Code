import type { ContextMenuItem, EditorId } from "@t3tools/contracts";
import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";
import type { SplitPaneMoveDirection } from "../workspaceSplitLayout";

export type OpenInMenuActionId =
  | "open-in"
  | "open-in:split-right"
  | "open-in:split-down"
  | "open-in:new-window"
  | `open-in:editor:${EditorId}`;

export type SplitPaneMoveMenuActionId = "split-move" | `split-move:${SplitPaneMoveDirection}`;

export type SplitViewContextMenuActionId = SplitPaneMoveMenuActionId | "split-close";

export interface SplitViewMenuOptions {
  readonly isOpenInSplit?: boolean | undefined;
  readonly availableMoveDirections?: ReadonlyArray<SplitPaneMoveDirection> | undefined;
  readonly canCloseSplit?: boolean | undefined;
}

export interface OpenInSubmenuOptions extends SplitViewMenuOptions {
  readonly editors?: ReadonlyArray<{ readonly id: EditorId; readonly label: string }> | undefined;
  readonly canOpenEditor?: boolean | undefined;
  /** Whether opening this item in a split pane is currently allowed (defaults to true). */
  readonly canOpenInSplit?: boolean | undefined;
}

const VALID_MOVE_DIRECTIONS = new Set<SplitPaneMoveDirection>([
  "top_left",
  "left",
  "right",
  "up",
  "down",
  "bottom_left",
  "new_column",
]);

export function parseSplitMoveMenuAction(action: string): SplitPaneMoveDirection | null {
  if (!action.startsWith("split-move:")) return null;
  const candidate = action.slice("split-move:".length) as SplitPaneMoveDirection;
  return VALID_MOVE_DIRECTIONS.has(candidate) ? candidate : null;
}

function moveDirectionLabel(direction: SplitPaneMoveDirection, resolve: MessageResolver): string {
  switch (direction) {
    case "top_left":
      return resolve(msg("Top left"));
    case "left":
      return resolve(msg("Left"));
    case "right":
      return resolve(msg("Right"));
    case "up":
      return resolve(msg("Up"));
    case "down":
      return resolve(msg("Down"));
    case "bottom_left":
      return resolve(msg("Bottom left"));
    case "new_column":
      return resolve(msg("New column"));
  }
}

function moveDirectionIcon(direction: SplitPaneMoveDirection): string {
  switch (direction) {
    case "top_left":
      return "arrow-up-left";
    case "left":
      return "arrow-left";
    case "right":
      return "arrow-right";
    case "up":
      return "arrow-up";
    case "down":
      return "arrow-down";
    case "bottom_left":
      return "arrow-down-left";
    case "new_column":
      return "columns-2";
  }
}

export function buildOpenInContextMenuItem(
  options: OpenInSubmenuOptions | undefined,
  resolve: MessageResolver = m,
): ContextMenuItem<OpenInMenuActionId> {
  const editors = options?.editors ?? [];
  const canOpenEditor = options?.canOpenEditor !== false;
  const isOpenInSplit = options?.isOpenInSplit === true;
  const canOpenInSplit = options?.canOpenInSplit !== false;
  const children: ContextMenuItem<OpenInMenuActionId>[] = [];

  if (!isOpenInSplit) {
    children.push({
      id: "open-in:split-right",
      label: resolve(msg("Split view")),
      icon: "columns-2",
      ...(canOpenInSplit ? {} : { disabled: true }),
    });
  }

  children.push({
    id: "open-in:new-window",
    label: resolve(msg("New window")),
    icon: "app-window",
  });

  for (let index = 0; index < editors.length; index += 1) {
    const editor = editors[index]!;
    children.push({
      id: `open-in:editor:${editor.id}` as const,
      label: editor.label,
      disabled: !canOpenEditor,
      ...(index === 0 ? { separatorBefore: true } : {}),
    });
  }

  return {
    id: "open-in",
    label: resolve(msg("Open in")),
    icon: "square-arrow-out-up-right",
    children,
  };
}

export function buildSplitPaneContextMenuItems(
  options: SplitViewMenuOptions | undefined,
  resolve: MessageResolver = m,
): ReadonlyArray<ContextMenuItem<SplitViewContextMenuActionId>> {
  if (options?.isOpenInSplit !== true) {
    return [];
  }
  const items: ContextMenuItem<SplitViewContextMenuActionId>[] = [];
  const directions = options.availableMoveDirections ?? [];
  if (directions.length > 0) {
    items.push({
      id: "split-move",
      label: resolve(msg("Move")),
      icon: "move",
      children: directions.map((direction) => ({
        id: `split-move:${direction}` as const,
        label: moveDirectionLabel(direction, resolve),
        icon: moveDirectionIcon(direction),
      })),
    });
  }
  if (options.canCloseSplit !== false) {
    items.push({
      id: "split-close",
      label: resolve(msg("Close split view")),
      icon: "x",
    });
  }
  return items;
}

export type ThreadActionMenuId =
  | OpenInMenuActionId
  | SplitViewContextMenuActionId
  | "find"
  | "new-thread-on-branch"
  | "filter-by-project"
  | "turn-into-project"
  | "project-settings"
  | "pin"
  | "unpin"
  | "settle"
  | "unsettle"
  | "auto-settle"
  | "auto-settle:enabled"
  | "auto-settle:disabled"
  | "snooze"
  | `snooze:${string}`
  | "unsnooze"
  | "rename"
  | "regenerate-title"
  | "mark-unread"
  | "share-guest"
  | "move-workspace"
  | "continue-elsewhere"
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "copy-thread"
  | "copy-thread-id"
  | "archive"
  | "delete";

export type DraftActionMenuId =
  | OpenInMenuActionId
  | SplitViewContextMenuActionId
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "project-settings"
  | "discard";

export function buildDraftActionMenuItems(
  options: {
    readonly hasPath: boolean;
    readonly hasBranch: boolean;
    readonly hasProject: boolean;
    readonly openIn?: OpenInSubmenuOptions;
    readonly isOpenInSplit?: boolean;
    readonly availableMoveDirections?: ReadonlyArray<SplitPaneMoveDirection>;
    readonly canCloseSplit?: boolean;
  },
  resolve: MessageResolver = m,
): ReadonlyArray<ContextMenuItem<DraftActionMenuId>> {
  const effectiveIsOpenInSplit = options.isOpenInSplit ?? options.openIn?.isOpenInSplit;
  const effectiveMoveDirections =
    options.availableMoveDirections ?? options.openIn?.availableMoveDirections;
  const effectiveCanCloseSplit = options.canCloseSplit ?? options.openIn?.canCloseSplit;
  const mergedOpenIn: OpenInSubmenuOptions | undefined =
    options.openIn !== undefined
      ? {
          ...options.openIn,
          ...(effectiveIsOpenInSplit !== undefined
            ? { isOpenInSplit: effectiveIsOpenInSplit }
            : {}),
        }
      : undefined;
  const openInItem =
    mergedOpenIn !== undefined ? buildOpenInContextMenuItem(mergedOpenIn, resolve) : null;
  const splitItems = buildSplitPaneContextMenuItems(
    {
      ...(effectiveIsOpenInSplit !== undefined ? { isOpenInSplit: effectiveIsOpenInSplit } : {}),
      ...(effectiveMoveDirections !== undefined
        ? { availableMoveDirections: effectiveMoveDirections }
        : {}),
      ...(effectiveCanCloseSplit !== undefined ? { canCloseSplit: effectiveCanCloseSplit } : {}),
    },
    resolve,
  );
  const hasTopSection = openInItem !== null || splitItems.length > 0;

  return [
    ...(openInItem ? [openInItem] : []),
    ...splitItems,
    {
      id: "copy",
      label: resolve(msg({ context: "submenu of things to copy" })`Copy`),
      icon: "copy",
      disabled: !options.hasPath && !options.hasBranch,
      ...(hasTopSection ? { separatorBefore: true } : {}),
      children: [
        ...(options.hasPath
          ? [
              {
                id: "copy-path" as const,
                label: resolve(msg({ context: "copy the file path" })`Path`),
                icon: "folder",
              },
            ]
          : []),
        ...(options.hasBranch
          ? [
              {
                id: "copy-branch" as const,
                label: resolve(msg({ context: "copy the git branch name" })`Branch`),
                icon: "git-branch",
              },
            ]
          : []),
      ],
    },
    ...(options.hasProject
      ? [
          {
            id: "project-settings" as const,
            label: resolve(msg("Project settings")),
            icon: "settings",
          },
        ]
      : []),
    {
      id: "discard",
      label: resolve(msg("Discard draft")),
      icon: "trash",
      destructive: true,
      separatorBefore: true,
    },
  ];
}

export interface ThreadActionMenuState {
  readonly canOperate: boolean;
  /** Settle, snooze and their undo stay available until the host denies the operate scope. */
  readonly canTriage?: boolean;
  readonly canFind?: boolean;
  /** False where no inline title editor is rendered, such as sidebar search results. */
  readonly canRename?: boolean;
  readonly branch: string | null;
  readonly projectFilter: {
    readonly label: string;
    readonly isActive: boolean;
  } | null;
  readonly isPinned: boolean;
  readonly isSettled: boolean;
  readonly autoSettleEnabled: boolean;
  readonly isSnoozed: boolean;
  readonly canSnoozeNow: boolean;
  readonly isRegeneratingTitle: boolean;
  /** Archive rejects attached providers, so disable it while running. */
  readonly isRunning: boolean;
  /** The server marks unread against the latest run's completion, so in-flight runs cannot be. */
  readonly hasCompletedRun: boolean;
  readonly supports: {
    readonly settlement: boolean;
    readonly autoSettleOptOut: boolean;
    readonly snooze: boolean;
    readonly pinning: boolean;
    readonly titleRegeneration: boolean;
  };
  readonly snoozePresets: ReadonlyArray<SnoozePreset>;
  /** Guest links need their own grant, so the caller checks it instead of `canOperate`. */
  readonly canShareWithGuest?: boolean;
  /** The thread's machine offers links, this client may move threads, and no move is under way. */
  readonly canContinueElsewhere?: boolean;
  readonly canMoveWorkspace?: boolean;
  /** A No project thread with its own folder, on a server that can promote it. */
  readonly canTurnIntoProject?: boolean;
  /** "Open in" submenu (Split view, New window, and external editors). */
  readonly openIn?: OpenInSubmenuOptions | undefined;
  /** True when this thread is already open in split view in the current window. */
  readonly isOpenInSplit?: boolean | undefined;
  /** Available split-view grid move directions when `isOpenInSplit` is true. */
  readonly availableMoveDirections?: ReadonlyArray<SplitPaneMoveDirection> | undefined;
  /** Whether "Close split view" should appear when `isOpenInSplit` is true (defaults to true). */
  readonly canCloseSplit?: boolean | undefined;
}

/** Local navigation, window/split layout controls, read markers, and copying stay available to read-only clients. */
export function threadActionRequiresOperate(action: ThreadActionMenuId): boolean {
  if (
    action === "open-in" ||
    action === "open-in:split-right" ||
    action === "open-in:split-down" ||
    action === "open-in:new-window" ||
    action.startsWith("open-in:editor:") ||
    action === "split-move" ||
    action.startsWith("split-move:") ||
    action === "split-close"
  ) {
    return false;
  }
  return ![
    "find",
    "new-thread-on-branch",
    "project-settings",
    "mark-unread",
    "share-guest",
    "copy",
    "copy-path",
    "copy-branch",
    "copy-thread",
    "copy-thread-id",
  ].includes(action);
}

/**
 * The server marks unread against the latest run's completion, and a stopped run never reads as
 * unread, so only a run that finished on its own can be marked unread.
 */
export function canMarkLatestRunUnread(
  run: { readonly status: string; readonly completedAt?: string | null } | null | undefined,
): boolean {
  return run?.completedAt != null && run.status !== "interrupted" && run.status !== "cancelled";
}

export function isThreadTriageAction(action: string): boolean {
  return (
    action === "settle" ||
    action === "unsettle" ||
    action === "snooze" ||
    action === "unsnooze" ||
    action.startsWith("snooze:")
  );
}

export function buildThreadActionMenuItems(
  state: ThreadActionMenuState,
  resolve: MessageResolver = m,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  const effectiveIsOpenInSplit = state.isOpenInSplit ?? state.openIn?.isOpenInSplit;
  const effectiveMoveDirections =
    state.availableMoveDirections ?? state.openIn?.availableMoveDirections;
  const effectiveCanCloseSplit = state.canCloseSplit ?? state.openIn?.canCloseSplit;
  const mergedOpenIn: OpenInSubmenuOptions | undefined =
    state.openIn !== undefined
      ? {
          ...state.openIn,
          ...(effectiveIsOpenInSplit !== undefined
            ? { isOpenInSplit: effectiveIsOpenInSplit }
            : {}),
        }
      : undefined;

  const openInItem =
    mergedOpenIn !== undefined ? buildOpenInContextMenuItem(mergedOpenIn, resolve) : null;
  const splitPaneItems = buildSplitPaneContextMenuItems(
    {
      ...(effectiveIsOpenInSplit !== undefined ? { isOpenInSplit: effectiveIsOpenInSplit } : {}),
      ...(effectiveMoveDirections !== undefined
        ? { availableMoveDirections: effectiveMoveDirections }
        : {}),
      ...(effectiveCanCloseSplit !== undefined ? { canCloseSplit: effectiveCanCloseSplit } : {}),
    },
    resolve,
  );
  const hasTopSplitSection = openInItem !== null || splitPaneItems.length > 0;

  const items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...(openInItem ? [openInItem] : []),
    ...splitPaneItems,
    ...(state.canFind
      ? [
          {
            id: "find" as const,
            label: resolve(msg("Find in thread")),
            icon: "text-search",
            ...(hasTopSplitSection ? { separatorBefore: true } : {}),
          },
        ]
      : []),
    ...(state.branch
      ? [
          {
            id: "new-thread-on-branch" as const,
            label: resolve(msg`New thread on ${{ branch: state.branch }}`),
            icon: "message-square-plus",
            ...(hasTopSplitSection && !state.canFind ? { separatorBefore: true } : {}),
          },
        ]
      : []),
    ...(state.supports.pinning
      ? [
          state.isPinned
            ? {
                id: "unpin" as const,
                label: resolve(msg("Unpin thread")),
                icon: "pin-off",
                ...(hasTopSplitSection && !state.canFind && !state.branch
                  ? { separatorBefore: true }
                  : {}),
              }
            : {
                id: "pin" as const,
                label: resolve(msg("Pin thread")),
                icon: "pin",
                ...(hasTopSplitSection && !state.canFind && !state.branch
                  ? { separatorBefore: true }
                  : {}),
              },
        ]
      : []),
    ...(state.supports.settlement
      ? [
          state.isSettled
            ? {
                id: "unsettle" as const,
                label: resolve(msg("Un-settle thread")),
                icon: "circle-check",
                ...(hasTopSplitSection && !state.canFind && !state.branch && !state.supports.pinning
                  ? { separatorBefore: true }
                  : {}),
              }
            : {
                id: "settle" as const,
                label: resolve(msg("Settle thread")),
                icon: "circle-check",
                ...(hasTopSplitSection && !state.canFind && !state.branch && !state.supports.pinning
                  ? { separatorBefore: true }
                  : {}),
              },
        ]
      : []),
    ...(state.supports.snooze
      ? [
          state.isSnoozed
            ? { id: "unsnooze" as const, label: resolve(msg("Wake thread")), icon: "clock" }
            : {
                id: "snooze" as const,
                label: resolve(msg({ context: "verb, snooze the thread" })`Snooze`),
                icon: "clock",
                disabled: !state.canSnoozeNow,
                children: [
                  ...state.snoozePresets.map((preset) => ({
                    id: `snooze:${preset.id}` as const,
                    label: preset.label,
                    detail: preset.whenLabel,
                  })),
                  {
                    id: "snooze:custom" as const,
                    label: resolve(msg("Custom…")),
                    separatorBefore: state.snoozePresets.length > 0,
                  },
                ],
              },
        ]
      : []),
    {
      id: "rename",
      label: resolve(msg("Rename thread")),
      icon: "pencil",
      disabled: state.canRename === false,
      separatorBefore: true,
    },
    ...(state.supports.titleRegeneration
      ? [
          {
            id: "regenerate-title" as const,
            label: state.isRegeneratingTitle
              ? resolve(msg("Regenerating…"))
              : resolve(msg("Regenerate title")),
            icon: "refresh-cw",
            disabled: state.isRegeneratingTitle,
          },
        ]
      : []),
    ...(state.hasCompletedRun && !state.isRunning
      ? [{ id: "mark-unread" as const, label: resolve(msg("Mark unread")), icon: "mail-open" }]
      : []),
    ...(state.canShareWithGuest
      ? [{ id: "share-guest" as const, label: resolve(msg("Share with guest")), icon: "user-plus" }]
      : []),
    ...(state.canMoveWorkspace
      ? [
          {
            id: "move-workspace" as const,
            label: resolve(msg("Move to project…")),
            icon: "folder",
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.canContinueElsewhere
      ? [
          {
            id: "continue-elsewhere" as const,
            label: resolve(msg("Continue on another machine…")),
            icon: "monitor-up",
            // A move waits for nothing: the server refuses one while a turn runs.
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.projectFilter
      ? [
          {
            id: "filter-by-project" as const,
            label: state.projectFilter.isActive
              ? resolve(msg("Show all projects"))
              : resolve(msg`Filter by ${{ project: state.projectFilter.label }}`),
            icon: "folder-tree",
          },
        ]
      : []),
    ...(state.canTurnIntoProject
      ? [
          {
            id: "turn-into-project" as const,
            label: resolve(msg("Turn into project")),
            icon: "folder-plus",
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.supports.autoSettleOptOut
      ? [
          {
            id: "auto-settle" as const,
            label: resolve(msg("Auto-settle behavior")),
            icon: "timer",
            children: [
              {
                id: "auto-settle:enabled" as const,
                label: resolve(msg("Follow settings")),
                checked: state.autoSettleEnabled,
              },
              {
                id: "auto-settle:disabled" as const,
                label: resolve(msg({ context: "auto-settle never" })`Never`),
                checked: !state.autoSettleEnabled,
              },
            ],
          },
        ]
      : []),
    {
      id: "copy",
      label: resolve(msg({ context: "submenu of things to copy" })`Copy`),
      icon: "copy",
      separatorBefore: true,
      children: [
        {
          id: "copy-path",
          label: resolve(msg({ context: "copy the file path" })`Path`),
          icon: "folder",
        },
        ...(state.branch
          ? [
              {
                id: "copy-branch" as const,
                label: resolve(msg({ context: "copy the git branch name" })`Branch`),
                icon: "git-branch",
              },
            ]
          : []),
        {
          id: "copy-thread",
          label: resolve(msg({ context: "copy the thread contents" })`Thread`),
          icon: "message-square",
        },
        { id: "copy-thread-id", label: resolve(msg("Thread ID")), icon: "hash" },
      ],
    },
    { id: "project-settings", label: resolve(msg("Project settings")), icon: "settings" },
    {
      id: "archive",
      label: resolve(msg("Archive thread")),
      icon: "archive",
      disabled: state.isRunning,
      separatorBefore: true,
    },
    {
      id: "delete",
      label: resolve(msg({ context: "verb, delete the thread" })`Delete`),
      destructive: true,
      icon: "trash",
    },
  ];
  return state.canOperate
    ? items
    : items.map((item) =>
        threadActionRequiresOperate(item.id) &&
        !(state.canTriage === true && isThreadTriageAction(item.id))
          ? {
              ...item,
              disabled: true,
              ...(item.children
                ? { children: item.children.map((child) => ({ ...child, disabled: true })) }
                : {}),
            }
          : item,
      );
}
