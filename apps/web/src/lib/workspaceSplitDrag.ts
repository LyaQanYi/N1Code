import { isElectron } from "../env";
import { readLocalApi } from "../localApi";
import type { WorkspaceRect } from "../workspaceSplitLayout";

export type SplitDropOverlayLabelKind = "split_view" | "open_here" | "move_here" | "swap";

export interface SplitDropOverlayState {
  readonly rect: WorkspaceRect;
  readonly labelKind: SplitDropOverlayLabelKind;
  readonly isHint: boolean;
  readonly onExistingPane: boolean;
}

export interface SplitDragGhostState {
  readonly mode: "pill" | "tearoff";
  readonly clientX: number;
  readonly clientY: number;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly armed: boolean;
}

export interface SplitDragVisualSnapshot {
  readonly overlay: SplitDropOverlayState | null;
  readonly ghost: SplitDragGhostState | null;
  readonly draggingPaneId: string | null;
}

const EMPTY_SNAPSHOT: SplitDragVisualSnapshot = {
  overlay: null,
  ghost: null,
  draggingPaneId: null,
};

let snapshot: SplitDragVisualSnapshot = EMPTY_SNAPSHOT;
const listeners = new Set<() => void>();

let splitHostElement: HTMLElement | null = null;
let haloActive = false;
let lastScreenPoint: { readonly screenX: number; readonly screenY: number } | null = null;
let trackingScreenPointer = false;

function handleTrackedPointerEvent(event: PointerEvent) {
  lastScreenPoint = { screenX: event.screenX, screenY: event.screenY };
}

export function startTrackingDragPointerScreenCoords(): void {
  if (typeof window === "undefined" || trackingScreenPointer) return;
  trackingScreenPointer = true;
  window.addEventListener("pointermove", handleTrackedPointerEvent, { capture: true, passive: true });
  window.addEventListener("pointerup", handleTrackedPointerEvent, { capture: true, passive: true });
}

export function stopTrackingDragPointerScreenCoords(): void {
  if (typeof window === "undefined" || !trackingScreenPointer) return;
  trackingScreenPointer = false;
  window.removeEventListener("pointermove", handleTrackedPointerEvent, { capture: true });
  window.removeEventListener("pointerup", handleTrackedPointerEvent, { capture: true });
  lastScreenPoint = null;
}

export function resolveDragScreenCoords(
  clientX: number,
  clientY: number,
  explicit?: { readonly screenX?: number | undefined; readonly screenY?: number | undefined },
): { readonly screenX: number; readonly screenY: number } {
  if (
    explicit?.screenX !== undefined &&
    explicit?.screenY !== undefined &&
    Number.isFinite(explicit.screenX) &&
    Number.isFinite(explicit.screenY)
  ) {
    return { screenX: explicit.screenX, screenY: explicit.screenY };
  }
  if (lastScreenPoint !== null) {
    return lastScreenPoint;
  }
  const winX = typeof window !== "undefined" ? window.screenX : 0;
  const winY = typeof window !== "undefined" ? window.screenY : 0;
  return { screenX: winX + clientX, screenY: winY + clientY };
}

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeSplitDragVisual(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSplitDragVisualSnapshot(): SplitDragVisualSnapshot {
  return snapshot;
}

export function getEmptySplitDragVisualSnapshot(): SplitDragVisualSnapshot {
  return EMPTY_SNAPSHOT;
}

export function setSplitDragVisual(next: Partial<SplitDragVisualSnapshot>): void {
  const merged: SplitDragVisualSnapshot = {
    overlay: next.overlay !== undefined ? next.overlay : snapshot.overlay,
    ghost: next.ghost !== undefined ? next.ghost : snapshot.ghost,
    draggingPaneId:
      next.draggingPaneId !== undefined ? next.draggingPaneId : snapshot.draggingPaneId,
  };
  if (
    merged.overlay === snapshot.overlay &&
    merged.ghost === snapshot.ghost &&
    merged.draggingPaneId === snapshot.draggingPaneId
  ) {
    return;
  }
  snapshot = merged;
  emit();
}

export function updateTearOffHalo(options: {
  readonly active: boolean;
  readonly armed: boolean;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly screenX?: number | undefined;
  readonly screenY?: number | undefined;
}): void {
  const api = readLocalApi();
  if (!api || !isElectron) {
    haloActive = false;
    return;
  }
  if (!options.active) {
    if (haloActive) {
      haloActive = false;
      api.window.endTearOffHalo();
    }
    return;
  }
  if (!haloActive) {
    haloActive = true;
    void api.window.beginTearOffHalo({
      title: options.title,
      ...(options.subtitle ? { subtitle: options.subtitle } : {}),
    });
  }
  api.window.setTearOffHalo({
    armed: options.armed,
    ...(options.screenX !== undefined ? { screenX: Math.round(options.screenX) } : {}),
    ...(options.screenY !== undefined ? { screenY: Math.round(options.screenY) } : {}),
  });
}

export function clearSplitDragVisual(): void {
  stopTrackingDragPointerScreenCoords();
  if (haloActive) {
    haloActive = false;
    readLocalApi()?.window.endTearOffHalo();
  }
  if (
    snapshot.overlay === null &&
    snapshot.ghost === null &&
    snapshot.draggingPaneId === null
  ) {
    return;
  }
  snapshot = EMPTY_SNAPSHOT;
  emit();
}

export function registerSplitHostElement(element: HTMLElement | null): void {
  splitHostElement = element;
}

export function getSplitHostElement(): HTMLElement | null {
  return splitHostElement;
}

export function readSplitHostGeometry(): {
  readonly hostRect: WorkspaceRect;
  readonly colRects: ReadonlyArray<WorkspaceRect>;
} | null {
  if (!splitHostElement || !splitHostElement.isConnected) return null;
  const rawHost = splitHostElement.getBoundingClientRect();
  if (rawHost.width <= 0 || rawHost.height <= 0) return null;

  const hostRect: WorkspaceRect = {
    left: rawHost.left,
    top: rawHost.top,
    width: rawHost.width,
    height: rawHost.height,
  };

  // Measure actual rendered column widths from row 0 panes (each column always has a row 0 pane).
  const colEntries: Array<{ col: number; rect: WorkspaceRect }> = [];
  const colNodes = splitHostElement.querySelectorAll<HTMLElement>('[data-n1-pane][data-row="0"]');
  for (const node of colNodes) {
    const colAttr = node.getAttribute("data-col");
    const col = colAttr !== null ? Number.parseInt(colAttr, 10) : Number.NaN;
    if (!Number.isInteger(col) || col < 0) continue;
    const rect = node.getBoundingClientRect();
    if (rect.width <= 0) continue;
    colEntries.push({
      col,
      rect: {
        left: rect.left,
        top: rawHost.top,
        width: rect.width,
        height: rawHost.height,
      },
    });
  }
  colEntries.sort((a, b) => a.col - b.col);
  return {
    hostRect,
    colRects: colEntries.map((entry) => entry.rect),
  };
}

export function isPointOverThreadContextDropTarget(point: { x: number; y: number }): boolean {
  if (typeof document === "undefined") return false;
  return (
    document.elementFromPoint(point.x, point.y)?.closest("[data-thread-context-drop]") != null
  );
}
