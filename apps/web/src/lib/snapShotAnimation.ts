import type { ScopedThreadRef, SnapShotSource } from "@t3tools/contracts";

import type { DraftId } from "../composerDraftStore";

type SnapShotTarget = DraftId | ScopedThreadRef;

export type PendingSnapShotAnimation = {
  readonly id: string;
  readonly target: SnapShotTarget;
  readonly source?: SnapShotSource | undefined;
};

const EMPTY_ANIMATIONS: ReadonlyArray<PendingSnapShotAnimation> = [];
const EMPTY_IDS: ReadonlyArray<string> = [];

export function shouldAnimateSnapShotArrival(_capturedAt: string, _now?: number): boolean {
  return false;
}

export function getPendingSnapShotAnimations(): ReadonlyArray<PendingSnapShotAnimation> {
  return EMPTY_ANIMATIONS;
}

export function subscribeToPendingSnapShotAnimations(_listener: () => void): () => void {
  return () => undefined;
}

export function pendingSnapShotAnimationIdsForTarget(
  _pending: ReadonlyArray<PendingSnapShotAnimation>,
  _target: SnapShotTarget,
): ReadonlyArray<string> {
  return EMPTY_IDS;
}

export function setSnapShotAnimationDestination(
  _id: string,
  _target: HTMLElement,
  _source?: SnapShotSource,
): void {}

export function scheduleSnapShotAnimationDestination(_id: string, _start: () => void): () => void {
  return () => undefined;
}
