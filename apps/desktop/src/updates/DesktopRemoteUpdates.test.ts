import { assert, describe, it } from "@effect/vitest";
import type {
  DesktopTelemetryRequestDesktopUpdate,
  DesktopUpdateStatusReport,
} from "@n1code/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopRemoteUpdates from "./DesktopRemoteUpdates.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import { makeHarness } from "./updatesTestHarness.ts";

describe("DesktopRemoteUpdates (N1 Code local-only disabled)", () => {
  it.effect(
    "ignores remote update requests and never checks, downloads, or installs updates",
    () => {
      const harness = makeHarness();

      return Effect.scoped(
        Effect.gen(function* () {
          const requests = yield* Queue.unbounded<DesktopTelemetryRequestDesktopUpdate>();
          const reports: DesktopUpdateStatusReport[] = [];
          const publisher = DesktopTelemetryPublisher.DesktopTelemetryPublisher.of({
            latest: Effect.succeedNone,
            changes: Stream.empty,
            encoded: Stream.empty,
            handleControlForSource: () => Effect.void,
            removeControlSource: () => Effect.void,
            publishUpdateReport: (report) =>
              Effect.sync(() => {
                reports.push(report);
              }),
            updateRequests: Stream.fromQueue(requests),
            updateCommits: Stream.empty,
            updateCancellations: Stream.empty,
          });

          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          yield* DesktopRemoteUpdates.listen.pipe(
            Effect.provideService(DesktopTelemetryPublisher.DesktopTelemetryPublisher, publisher),
          );

          yield* Queue.offer(requests, {
            version: 1,
            type: "requestDesktopUpdate",
            requestId: "req-disabled",
          });
          yield* Effect.yieldNow;

          assert.equal(harness.checkCount(), 0);
          assert.equal(harness.quitAndInstalls(), 0);
          assert.deepEqual(reports, []);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );
});
