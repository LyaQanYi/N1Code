import { describe, expect, it } from "vite-plus/test";

import {
  buildDraftActionMenuItems,
  buildThreadActionMenuItems,
  parseSplitMoveMenuAction,
  threadActionRequiresOperate,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  projectFilter: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });

  it("places the Open in submenu first with Split view, New window, and editors without numeric details", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      canOperate: false,
      openIn: {
        canOpenEditor: false,
        editors: [
          { id: "cursor", label: "Cursor" },
          { id: "vscode", label: "VS Code" },
          { id: "file-manager", label: "Finder" },
        ],
      },
    });

    const openIn = items[0];
    expect(openIn?.id).toBe("open-in");
    expect(openIn?.disabled).not.toBe(true);
    expect(openIn?.children?.map((child) => child.id)).toEqual([
      "open-in:split-right",
      "open-in:new-window",
      "open-in:editor:cursor",
      "open-in:editor:vscode",
      "open-in:editor:file-manager",
    ]);
    expect(openIn?.children?.every((child) => child.detail === undefined)).toBe(true);
    expect(openIn?.children?.[0]?.disabled).not.toBe(true);
    expect(openIn?.children?.[1]?.disabled).not.toBe(true);
    expect(openIn?.children?.[2]?.separatorBefore).toBe(true);
    expect(openIn?.children?.[2]?.disabled).toBe(true);
  });

  it("adds Claude Desktop Move submenu and Close split view, and omits Split view inside Open in when already open in split", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      canOperate: false,
      isOpenInSplit: true,
      availableMoveDirections: [
        "top_left",
        "left",
        "right",
        "up",
        "down",
        "bottom_left",
        "new_column",
      ],
      openIn: {
        canOpenEditor: true,
        editors: [{ id: "cursor", label: "Cursor" }],
      },
    });

    const openIn = items[0];
    expect(openIn?.id).toBe("open-in");
    expect(openIn?.children?.map((child) => child.id)).toEqual([
      "open-in:new-window",
      "open-in:editor:cursor",
    ]);
    expect(openIn?.children?.every((child) => child.detail === undefined)).toBe(true);

    const moveItem = items[1];
    expect(moveItem?.id).toBe("split-move");
    expect(moveItem?.label).toBe("Move");
    expect(moveItem?.disabled).not.toBe(true);
    expect(moveItem?.children?.map((child) => [child.id, child.label])).toEqual([
      ["split-move:top_left", "Top left"],
      ["split-move:left", "Left"],
      ["split-move:right", "Right"],
      ["split-move:up", "Up"],
      ["split-move:down", "Down"],
      ["split-move:bottom_left", "Bottom left"],
      ["split-move:new_column", "New column"],
    ]);

    const closeSplit = items[2];
    expect(closeSplit?.id).toBe("split-close");
    expect(closeSplit?.label).toBe("Close split view");
    expect(closeSplit?.disabled).not.toBe(true);

    // Next item separates from the split action group
    expect(items[3]?.separatorBefore).toBe(true);
  });

  it("supports split Move and Close split view on draft context menus and parses move action ids", () => {
    const draftItems = buildDraftActionMenuItems({
      hasPath: true,
      hasBranch: false,
      hasProject: true,
      openIn: {
        isOpenInSplit: true,
        availableMoveDirections: ["left", "new_column"],
        editors: [],
      },
    });

    expect(draftItems.map((item) => item.id)).toEqual([
      "open-in",
      "split-move",
      "split-close",
      "copy",
      "project-settings",
      "discard",
    ]);
    expect(draftItems[0]?.children?.map((c) => c.id)).toEqual(["open-in:new-window"]);
    expect(draftItems[3]?.separatorBefore).toBe(true);

    expect(parseSplitMoveMenuAction("split-move:top_left")).toBe("top_left");
    expect(parseSplitMoveMenuAction("split-move:new_column")).toBe("new_column");
    expect(parseSplitMoveMenuAction("split-move:invalid")).toBeNull();
    expect(parseSplitMoveMenuAction("split-close")).toBeNull();
    expect(threadActionRequiresOperate("split-move:left")).toBe(false);
    expect(threadActionRequiresOperate("split-close")).toBe(false);
  });
});
