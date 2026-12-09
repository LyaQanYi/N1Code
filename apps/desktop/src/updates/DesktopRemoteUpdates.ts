import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import type * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import type * as DesktopUpdates from "./DesktopUpdates.ts";

// Remote desktop updates are permanently disabled in N1 Code local-only mode.
export const listen: Effect.Effect<
  void,
  never,
  | DesktopUpdates.DesktopUpdates
  | DesktopTelemetryPublisher.DesktopTelemetryPublisher
  | DesktopBackendPool.DesktopBackendPool
  | Scope.Scope
> = Effect.void;
