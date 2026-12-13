import { EnvironmentId, ProviderInstanceId, RunId, RuntimeRequestId } from "@n1code/contracts";
import { use } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import type { PendingApproval } from "../../session-logic";
import { TimelineRowCtx, type TimelineRowSharedState } from "./timelineRowContext";
import {
  EMPTY_TIMELINE_ROW_VOLATILE_DEFAULTS,
  EventRowContextBridge,
  TimelineRowVolatileRunsCtx,
  TimelineRowVolatileWorkCtx,
  WorkRowContextBridge,
  reconcilePendingApprovals,
  reconcileTimelineListExtraData,
  reconcileTimelineRowBaseState,
} from "./timelineRowState";

function makeApproval(requestId: string, detail = "run command"): PendingApproval {
  return {
    requestId: RuntimeRequestId.make(requestId),
    requestKind: "command",
    createdAt: "2026-09-27T12:00:00.000Z",
    detail,
    responseCapability: "live",
  };
}

function makeBaseState(overrides: Partial<TimelineRowSharedState> = {}): TimelineRowSharedState {
  const noop = () => {};
  return {
    ...EMPTY_TIMELINE_ROW_VOLATILE_DEFAULTS,
    canOperateThread: true,
    onRespondToApproval: undefined,
    citationRequest: null,
    onReplyToResponse: undefined,
    listRef: { current: null },
    timestampFormat: "locale",
    routeThreadKey: "env-1:thread-a",
    threadRef: null,
    markdownCwd: "/repo",
    resolvedTheme: "dark",
    workspaceRoot: "/repo",
    skills: [],
    activeThreadEnvironmentId: EnvironmentId.make("env-1"),
    onRevertToTurnCount: noop,
    onUseArtifactTemplate: noop,
    onSendAppMessage: undefined,
    onAppFullscreenChange: noop,
    onRunShellCommand: undefined,
    findActive: false,
    onImageExpand: noop,
    onFileOpen: noop,
    onFileDownload: noop,
    openPullRequest: noop,
    onOpenToolDiff: undefined,
    onOpenThread: noop,
    renderHtmlRender: undefined,
    workflowOpening: null,
    onForkFromRun: undefined,
    onToggleTurnFold: noop,
    onToggleAttemptFold: noop,
    onToggleWorkGroup: noop,
    onToggleWorkEntry: noop,
    onCancelWorktreeSetup: null,
    onRetryWorkspacePreparation: null,
    onWorktreeSetupWorkLocally: null,
    onOpenWorktreeSetupTerminal: null,
    workGroupViewState: { scrollPositions: new Map(), expandedEntries: new Set() },
    ...overrides,
  };
}

describe("reconcilePendingApprovals", () => {
  it("reuses empty Map and Set references across streaming ticks without pending approvals", () => {
    const first = reconcilePendingApprovals(null, [], undefined);
    const second = reconcilePendingApprovals(first, [], new Set(["other"]));
    const heldOnly = reconcilePendingApprovals(second, [makeApproval("req-1")], new Set(["req-1"]));

    expect(first.byRequestId.size).toBe(0);
    expect(first.requestIds.size).toBe(0);
    expect(second.byRequestId).toBe(first.byRequestId);
    expect(second.requestIds).toBe(first.requestIds);
    expect(heldOnly.byRequestId).toBe(first.byRequestId);
    expect(heldOnly.requestIds).toBe(first.requestIds);
  });

  it("preserves Map and Set references when visible approvals are unchanged in a new array", () => {
    const approvalA = makeApproval("req-a");
    const approvalB = makeApproval("req-b");
    const first = reconcilePendingApprovals(null, [approvalA, approvalB], undefined);
    const second = reconcilePendingApprovals(first, [approvalA, approvalB], new Set(["req-other"]));

    expect(second.byRequestId).toBe(first.byRequestId);
    expect(second.requestIds).toBe(first.requestIds);
    expect(second.byRequestId.get(approvalA.requestId)).toBe(approvalA);
    expect(second.byRequestId.get(approvalB.requestId)).toBe(approvalB);
  });

  it("rebuilds Map and Set when visible approvals are added, updated, held, or removed", () => {
    const approvalA = makeApproval("req-a", "v1");
    const approvalAUpdated = makeApproval("req-a", "v2");
    const approvalB = makeApproval("req-b");

    const initial = reconcilePendingApprovals(null, [approvalA], undefined);
    const added = reconcilePendingApprovals(initial, [approvalA, approvalB], undefined);
    expect(added.byRequestId).not.toBe(initial.byRequestId);
    expect(added.byRequestId.size).toBe(2);

    const updated = reconcilePendingApprovals(added, [approvalAUpdated, approvalB], undefined);
    expect(updated.byRequestId).not.toBe(added.byRequestId);
    expect(updated.byRequestId.get(approvalA.requestId)).toBe(approvalAUpdated);

    const held = reconcilePendingApprovals(
      updated,
      [approvalAUpdated, approvalB],
      new Set(["req-b"]),
    );
    expect(held.byRequestId).not.toBe(updated.byRequestId);
    expect(held.byRequestId.size).toBe(1);
    expect(held.requestIds.has(approvalB.requestId)).toBe(false);

    const cleared = reconcilePendingApprovals(held, [], undefined);
    expect(cleared.byRequestId.size).toBe(0);
    expect(cleared.requestIds.size).toBe(0);
  });
});

describe("timeline row base state and listExtraData stability", () => {
  it("preserves baseState and listExtraData identity across streaming renders when only volatile state changes", () => {
    const initialBase = makeBaseState();
    const nextTickBase = reconcileTimelineRowBaseState(initialBase, { ...initialBase });
    expect(nextTickBase).toBe(initialBase);

    const initialExtra = reconcileTimelineListExtraData(null, {
      identity: "thread-a",
      baseState: initialBase,
      gapRowsKey: "",
    });
    const nextTickExtra = reconcileTimelineListExtraData(initialExtra, {
      identity: "thread-a",
      baseState: nextTickBase,
      gapRowsKey: "",
    });
    expect(nextTickExtra).toBe(initialExtra);
    expect("rowCount" in nextTickExtra).toBe(false);
    expect("runs" in nextTickExtra).toBe(false);
    expect("turnItemSource" in nextTickExtra).toBe(false);

    const themeChangedBase = reconcileTimelineRowBaseState(initialBase, {
      ...initialBase,
      resolvedTheme: "light",
    });
    expect(themeChangedBase).not.toBe(initialBase);

    const themeChangedExtra = reconcileTimelineListExtraData(initialExtra, {
      identity: "thread-a",
      baseState: themeChangedBase,
      gapRowsKey: "",
    });
    expect(themeChangedExtra).not.toBe(initialExtra);
  });

  it("delivers volatile runs and work state to matching rows without leaking across thread identities", () => {
    const baseState = makeBaseState();
    const runId = RunId.make("run-1");
    const approval = makeApproval("req-live");

    function ReadEventVolatile() {
      const ctx = use(TimelineRowCtx);
      return (
        <span>
          {`runs:${ctx.runs.length};retry:${ctx.retryableWorkspacePreparationRunIds.has(runId)}`}
        </span>
      );
    }

    function ReadWorkVolatile() {
      const ctx = use(TimelineRowCtx);
      return (
        <span>
          {`approvals:${ctx.pendingApprovals.size};responding:${ctx.respondingRequestIds.length};source:${ctx.turnItemSource !== undefined}`}
        </span>
      );
    }

    const instanceId = ProviderInstanceId.make("codex");
    const sampleRun = {
      id: runId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "gpt-5" },
    };

    const matchingEventHtml = renderToStaticMarkup(
      <TimelineRowVolatileRunsCtx
        value={{
          identity: "thread-a",
          runs: [sampleRun],
          retryableWorkspacePreparationRunIds: new Set([runId]),
        }}
      >
        <EventRowContextBridge identity="thread-a" baseState={baseState}>
          <ReadEventVolatile />
        </EventRowContextBridge>
      </TimelineRowVolatileRunsCtx>,
    );
    expect(matchingEventHtml).toContain("runs:1;retry:true");

    const mismatchedEventHtml = renderToStaticMarkup(
      <TimelineRowVolatileRunsCtx
        value={{
          identity: "thread-b",
          runs: [sampleRun],
          retryableWorkspacePreparationRunIds: new Set([runId]),
        }}
      >
        <EventRowContextBridge identity="thread-a" baseState={baseState}>
          <ReadEventVolatile />
        </EventRowContextBridge>
      </TimelineRowVolatileRunsCtx>,
    );
    expect(mismatchedEventHtml).toContain("runs:0;retry:false");

    const matchingWorkHtml = renderToStaticMarkup(
      <TimelineRowVolatileWorkCtx
        value={{
          identity: "thread-a",
          pendingApprovals: new Map([[approval.requestId, approval]]),
          respondingRequestIds: [approval.requestId],
          turnItemSource: { detail: {} as never },
        }}
      >
        <WorkRowContextBridge identity="thread-a" baseState={baseState}>
          <ReadWorkVolatile />
        </WorkRowContextBridge>
      </TimelineRowVolatileWorkCtx>,
    );
    expect(matchingWorkHtml).toContain("approvals:1;responding:1;source:true");

    const mismatchedWorkHtml = renderToStaticMarkup(
      <TimelineRowVolatileWorkCtx
        value={{
          identity: "thread-b",
          pendingApprovals: new Map([[approval.requestId, approval]]),
          respondingRequestIds: [approval.requestId],
          turnItemSource: { detail: {} as never },
        }}
      >
        <WorkRowContextBridge identity="thread-a" baseState={baseState}>
          <ReadWorkVolatile />
        </WorkRowContextBridge>
      </TimelineRowVolatileWorkCtx>,
    );
    expect(mismatchedWorkHtml).toContain("approvals:0;responding:0;source:false");
  });
});
