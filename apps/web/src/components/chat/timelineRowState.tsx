import { createContext, use, useState, type ReactNode } from "react";
import type { RunId, RuntimeRequestId } from "@n1code/contracts";

import { useStableCallback } from "~/hooks/useStableCallback";
import type { PendingApproval } from "../../session-logic";
import { TimelineRowCtx, type TimelineRowSharedState } from "./timelineRowContext";
import type { HandoffTimelineRun } from "./V2LifecycleRow";

const EMPTY_PENDING_APPROVALS_MAP: ReadonlyMap<RuntimeRequestId, PendingApproval> = new Map();
const EMPTY_PENDING_APPROVAL_REQUEST_IDS: ReadonlySet<RuntimeRequestId> = new Set();
const EMPTY_HANDOFF_RUNS: ReadonlyArray<HandoffTimelineRun> = [];
const EMPTY_RESPONDING_REQUEST_IDS: TimelineRowSharedState["respondingRequestIds"] = [];
const EMPTY_RETRYABLE_RUN_IDS: ReadonlySet<RunId> = new Set();

export interface TimelineRowCallbacks {
  readonly onRespondToApproval: TimelineRowSharedState["onRespondToApproval"];
  readonly onReplyToResponse: TimelineRowSharedState["onReplyToResponse"];
  readonly onRevertToTurnCount: TimelineRowSharedState["onRevertToTurnCount"];
  readonly onUseArtifactTemplate: TimelineRowSharedState["onUseArtifactTemplate"];
  readonly onSendAppMessage: TimelineRowSharedState["onSendAppMessage"];
  readonly onAppFullscreenChange: TimelineRowSharedState["onAppFullscreenChange"];
  readonly onRunShellCommand: TimelineRowSharedState["onRunShellCommand"];
  readonly onImageExpand: TimelineRowSharedState["onImageExpand"];
  readonly onFileOpen: TimelineRowSharedState["onFileOpen"];
  readonly onFileDownload: TimelineRowSharedState["onFileDownload"];
  readonly openPullRequest: TimelineRowSharedState["openPullRequest"];
  readonly onOpenToolDiff: TimelineRowSharedState["onOpenToolDiff"];
  readonly onOpenThread: TimelineRowSharedState["onOpenThread"];
  readonly onForkFromRun: TimelineRowSharedState["onForkFromRun"];
  readonly onToggleTurnFold: TimelineRowSharedState["onToggleTurnFold"];
  readonly onToggleAttemptFold: TimelineRowSharedState["onToggleAttemptFold"];
  readonly onToggleWorkGroup: TimelineRowSharedState["onToggleWorkGroup"];
  readonly onToggleWorkEntry: TimelineRowSharedState["onToggleWorkEntry"];
  readonly onCancelWorktreeSetup: TimelineRowSharedState["onCancelWorktreeSetup"];
  readonly onRetryWorkspacePreparation: TimelineRowSharedState["onRetryWorkspacePreparation"];
  readonly onWorktreeSetupWorkLocally: TimelineRowSharedState["onWorktreeSetupWorkLocally"];
  readonly onOpenWorktreeSetupTerminal: TimelineRowSharedState["onOpenWorktreeSetupTerminal"];
}

export interface TimelineRowVolatileRunsState {
  readonly identity: string;
  readonly runs: TimelineRowSharedState["runs"];
  readonly retryableWorkspacePreparationRunIds: TimelineRowSharedState["retryableWorkspacePreparationRunIds"];
}

export interface TimelineRowVolatileWorkState {
  readonly identity: string;
  readonly pendingApprovals: TimelineRowSharedState["pendingApprovals"];
  readonly respondingRequestIds: TimelineRowSharedState["respondingRequestIds"];
  readonly turnItemSource: TimelineRowSharedState["turnItemSource"];
}

export interface StablePendingApprovalsState {
  readonly pendingApprovals: ReadonlyArray<PendingApproval>;
  readonly heldApprovalRequestIds: ReadonlySet<string> | undefined;
  readonly byRequestId: ReadonlyMap<RuntimeRequestId, PendingApproval>;
  readonly requestIds: ReadonlySet<RuntimeRequestId>;
}

export const TimelineRowCallbacksCtx = createContext<TimelineRowCallbacks>(null!);
export const TimelineRowVolatileRunsCtx = createContext<TimelineRowVolatileRunsState>(null!);
export const TimelineRowVolatileWorkCtx = createContext<TimelineRowVolatileWorkState>(null!);

export function useOptionalStableCallback<Args extends ReadonlyArray<unknown>, Result>(
  fn: ((...args: Args) => Result) | undefined,
): ((...args: Args) => Result) | undefined {
  const stable = useStableCallback((...args: Args): Result => {
    if (fn === undefined) {
      throw new Error("Optional timeline callback invoked while unset.");
    }
    return fn(...args);
  });
  return fn === undefined ? undefined : stable;
}

function useNullableStableCallback<Args extends ReadonlyArray<unknown>, Result>(
  fn: ((...args: Args) => Result) | null | undefined,
): ((...args: Args) => Result) | null {
  const stable = useStableCallback((...args: Args): Result => {
    if (fn == null) {
      throw new Error("Nullable timeline callback invoked while unset.");
    }
    return fn(...args);
  });
  return fn == null ? null : stable;
}

export function useStableTimelineRowCallbacks(input: TimelineRowCallbacks): TimelineRowCallbacks {
  const onRespondToApproval = useOptionalStableCallback(input.onRespondToApproval);
  const onReplyToResponse = useOptionalStableCallback(input.onReplyToResponse);
  const onRevertToTurnCount = useStableCallback(input.onRevertToTurnCount);
  const onUseArtifactTemplate = useStableCallback(input.onUseArtifactTemplate);
  const onSendAppMessage = useOptionalStableCallback(input.onSendAppMessage);
  const onAppFullscreenChange = useStableCallback(input.onAppFullscreenChange);
  const onRunShellCommand = useOptionalStableCallback(input.onRunShellCommand);
  const onImageExpand = useStableCallback(input.onImageExpand);
  const onFileOpen = useStableCallback(input.onFileOpen);
  const onFileDownload = useStableCallback(input.onFileDownload);
  const openPullRequest = useStableCallback(input.openPullRequest);
  const onOpenToolDiff = useOptionalStableCallback(input.onOpenToolDiff);
  const onOpenThread = useStableCallback(input.onOpenThread);
  const onForkFromRun = useOptionalStableCallback(input.onForkFromRun);
  const onToggleTurnFold = useStableCallback(input.onToggleTurnFold);
  const onToggleAttemptFold = useStableCallback(input.onToggleAttemptFold);
  const onToggleWorkGroup = useStableCallback(input.onToggleWorkGroup);
  const onToggleWorkEntry = useStableCallback(input.onToggleWorkEntry);
  const onCancelWorktreeSetup = useNullableStableCallback(input.onCancelWorktreeSetup);
  const onRetryWorkspacePreparation = useNullableStableCallback(input.onRetryWorkspacePreparation);
  const onWorktreeSetupWorkLocally = useNullableStableCallback(input.onWorktreeSetupWorkLocally);
  const onOpenWorktreeSetupTerminal = useNullableStableCallback(input.onOpenWorktreeSetupTerminal);

  return {
    onRespondToApproval,
    onReplyToResponse,
    onRevertToTurnCount,
    onUseArtifactTemplate,
    onSendAppMessage,
    onAppFullscreenChange,
    onRunShellCommand,
    onImageExpand,
    onFileOpen,
    onFileDownload,
    openPullRequest,
    onOpenToolDiff,
    onOpenThread,
    onForkFromRun,
    onToggleTurnFold,
    onToggleAttemptFold,
    onToggleWorkGroup,
    onToggleWorkEntry,
    onCancelWorktreeSetup,
    onRetryWorkspacePreparation,
    onWorktreeSetupWorkLocally,
    onOpenWorktreeSetupTerminal,
  };
}

export function reconcilePendingApprovals(
  previous: StablePendingApprovalsState | null,
  pendingApprovals: ReadonlyArray<PendingApproval>,
  heldApprovalRequestIds: ReadonlySet<string> | undefined,
): StablePendingApprovalsState {
  if (
    previous !== null &&
    previous.pendingApprovals === pendingApprovals &&
    previous.heldApprovalRequestIds === heldApprovalRequestIds
  ) {
    return previous;
  }

  let visibleCount = 0;
  let matchesPrevious = previous !== null;
  for (const approval of pendingApprovals) {
    if (heldApprovalRequestIds?.has(approval.requestId)) continue;
    visibleCount += 1;
    if (
      matchesPrevious &&
      previous !== null &&
      !Object.is(previous.byRequestId.get(approval.requestId), approval)
    ) {
      matchesPrevious = false;
    }
  }

  if (visibleCount === 0) {
    if (previous !== null && previous.byRequestId === EMPTY_PENDING_APPROVALS_MAP) {
      return previous;
    }
    return {
      pendingApprovals,
      heldApprovalRequestIds,
      byRequestId: EMPTY_PENDING_APPROVALS_MAP,
      requestIds: EMPTY_PENDING_APPROVAL_REQUEST_IDS,
    };
  }

  if (matchesPrevious && previous !== null && previous.byRequestId.size === visibleCount) {
    return previous;
  }

  const byRequestId = new Map<RuntimeRequestId, PendingApproval>();
  const requestIds = new Set<RuntimeRequestId>();
  for (const approval of pendingApprovals) {
    if (heldApprovalRequestIds?.has(approval.requestId)) continue;
    byRequestId.set(approval.requestId, approval);
    requestIds.add(approval.requestId);
  }
  return {
    pendingApprovals,
    heldApprovalRequestIds,
    byRequestId,
    requestIds,
  };
}

export function useStablePendingApprovals(
  pendingApprovals: ReadonlyArray<PendingApproval>,
  heldApprovalRequestIds: ReadonlySet<string> | undefined,
): StablePendingApprovalsState {
  const [state, setState] = useState<StablePendingApprovalsState>(() =>
    reconcilePendingApprovals(null, pendingApprovals, heldApprovalRequestIds),
  );
  const next = reconcilePendingApprovals(state, pendingApprovals, heldApprovalRequestIds);
  if (next !== state) setState(next);
  return next;
}

export function useStableReadonlyArray<T>(
  items: ReadonlyArray<T>,
  empty: ReadonlyArray<T>,
): ReadonlyArray<T> {
  const [value, setValue] = useState<ReadonlyArray<T>>(() => (items.length === 0 ? empty : items));
  if (items === value) return value;
  if (items.length === 0) {
    if (value === empty) return empty;
    setValue(empty);
    return empty;
  }
  if (
    items.length === value.length &&
    items.every((item, index) => Object.is(item, value[index]))
  ) {
    return value;
  }
  setValue(items);
  return items;
}

export function useStableReadonlySet<T>(
  items: ReadonlySet<T>,
  empty: ReadonlySet<T>,
): ReadonlySet<T> {
  const [value, setValue] = useState<ReadonlySet<T>>(() => (items.size === 0 ? empty : items));
  if (items === value) return value;
  if (items.size === 0) {
    if (value === empty) return empty;
    setValue(empty);
    return empty;
  }
  if (items.size === value.size) {
    let same = true;
    for (const item of items) {
      if (!value.has(item)) {
        same = false;
        break;
      }
    }
    if (same) return value;
  }
  setValue(items);
  return items;
}

export const EMPTY_TIMELINE_ROW_VOLATILE_DEFAULTS = {
  pendingApprovals: EMPTY_PENDING_APPROVALS_MAP,
  respondingRequestIds: EMPTY_RESPONDING_REQUEST_IDS,
  runs: EMPTY_HANDOFF_RUNS,
  turnItemSource: undefined,
  retryableWorkspacePreparationRunIds: EMPTY_RETRYABLE_RUN_IDS,
} as const satisfies Pick<
  TimelineRowSharedState,
  | "pendingApprovals"
  | "respondingRequestIds"
  | "runs"
  | "turnItemSource"
  | "retryableWorkspacePreparationRunIds"
>;

export interface TimelineListExtraData {
  readonly identity: string;
  readonly baseState: TimelineRowSharedState;
  readonly gapRowsKey: string;
}

export function reconcileTimelineRowBaseState(
  previous: TimelineRowSharedState | null,
  next: TimelineRowSharedState,
): TimelineRowSharedState {
  if (previous === null) return next;
  for (const key of Object.keys(next) as Array<keyof TimelineRowSharedState>) {
    if (!Object.is(previous[key], next[key])) return next;
  }
  return previous;
}

export function useStableTimelineRowBaseState(
  next: TimelineRowSharedState,
): TimelineRowSharedState {
  const [state, setState] = useState<TimelineRowSharedState>(() => next);
  const reconciled = reconcileTimelineRowBaseState(state, next);
  if (reconciled !== state) setState(reconciled);
  return reconciled;
}

export function reconcileTimelineListExtraData(
  previous: TimelineListExtraData | null,
  next: TimelineListExtraData,
): TimelineListExtraData {
  if (
    previous !== null &&
    Object.is(previous.identity, next.identity) &&
    Object.is(previous.baseState, next.baseState) &&
    Object.is(previous.gapRowsKey, next.gapRowsKey)
  ) {
    return previous;
  }
  return next;
}

export function useStableTimelineListExtraData(next: TimelineListExtraData): TimelineListExtraData {
  const [state, setState] = useState<TimelineListExtraData>(() => next);
  const reconciled = reconcileTimelineListExtraData(state, next);
  if (reconciled !== state) setState(reconciled);
  return reconciled;
}

export function EventRowContextBridge({
  identity,
  baseState,
  children,
}: {
  readonly identity: string;
  readonly baseState: TimelineRowSharedState;
  readonly children: ReactNode;
}) {
  const volatile = use(TimelineRowVolatileRunsCtx);
  const [snapshot, setSnapshot] = useState<TimelineRowVolatileRunsState>(() =>
    volatile.identity === identity
      ? volatile
      : {
          identity,
          runs: baseState.runs,
          retryableWorkspacePreparationRunIds: baseState.retryableWorkspacePreparationRunIds,
        },
  );
  // LegendList moves recycled rows one commit late on thread switches; keep the outgoing
  // thread's volatile snapshot until this container receives the incoming thread's identity.
  const effective =
    volatile.identity === identity
      ? volatile
      : snapshot.identity === identity
        ? snapshot
        : {
            identity,
            runs: baseState.runs,
            retryableWorkspacePreparationRunIds: baseState.retryableWorkspacePreparationRunIds,
          };
  if (
    effective.identity !== snapshot.identity ||
    effective.runs !== snapshot.runs ||
    effective.retryableWorkspacePreparationRunIds !== snapshot.retryableWorkspacePreparationRunIds
  ) {
    setSnapshot(effective);
  }
  const value: TimelineRowSharedState = {
    ...baseState,
    runs: effective.runs,
    retryableWorkspacePreparationRunIds: effective.retryableWorkspacePreparationRunIds,
  };
  return <TimelineRowCtx value={value}>{children}</TimelineRowCtx>;
}

export function WorkRowContextBridge({
  identity,
  baseState,
  children,
}: {
  readonly identity: string;
  readonly baseState: TimelineRowSharedState;
  readonly children: ReactNode;
}) {
  const volatile = use(TimelineRowVolatileWorkCtx);
  const [snapshot, setSnapshot] = useState<TimelineRowVolatileWorkState>(() =>
    volatile.identity === identity
      ? volatile
      : {
          identity,
          pendingApprovals: baseState.pendingApprovals,
          respondingRequestIds: baseState.respondingRequestIds,
          turnItemSource: baseState.turnItemSource,
        },
  );
  // Keep the outgoing thread's approvals/source during LegendList's 1-commit thread switch lag.
  const effective =
    volatile.identity === identity
      ? volatile
      : snapshot.identity === identity
        ? snapshot
        : {
            identity,
            pendingApprovals: baseState.pendingApprovals,
            respondingRequestIds: baseState.respondingRequestIds,
            turnItemSource: baseState.turnItemSource,
          };
  if (
    effective.identity !== snapshot.identity ||
    effective.pendingApprovals !== snapshot.pendingApprovals ||
    effective.respondingRequestIds !== snapshot.respondingRequestIds ||
    effective.turnItemSource !== snapshot.turnItemSource
  ) {
    setSnapshot(effective);
  }
  const value: TimelineRowSharedState = {
    ...baseState,
    pendingApprovals: effective.pendingApprovals,
    respondingRequestIds: effective.respondingRequestIds,
    turnItemSource: effective.turnItemSource,
  };
  return <TimelineRowCtx value={value}>{children}</TimelineRowCtx>;
}
