import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
} from "@n1code/contracts";
export type ApplyOrchestrationV2ProjectionEventOptions = {
  readonly partialTimeline?: boolean;
  readonly latestLocalTurnOrdinal?: number | null;
};
export declare function getProjectionArrayReplacementIndex(
  previous: ReadonlyArray<unknown>,
  next: ReadonlyArray<unknown>,
): number | undefined;
export declare function restoreCachedProjectionVisibility(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection;
export declare function applyOrchestrationV2ProjectionEvent(
  projection: OrchestrationV2ThreadProjection | null,
  event: OrchestrationV2DomainEvent,
  options?: ApplyOrchestrationV2ProjectionEventOptions,
): OrchestrationV2ThreadProjection | null;
