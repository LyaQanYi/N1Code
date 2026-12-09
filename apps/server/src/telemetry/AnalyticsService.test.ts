import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";

import * as AnalyticsService from "./AnalyticsService.ts";

const failingHttpClientLayer = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(() =>
    Effect.die(new Error("Unexpected outbound HTTP request from AnalyticsService")),
  ),
);

it.effect("AnalyticsService never records or sends outbound telemetry requests", () =>
  Effect.gen(function* () {
    const analytics = yield* AnalyticsService.AnalyticsService;
    const first = yield* analytics.record("app.started", { source: "test" });
    const second = yield* analytics.record("turn.completed");
    yield* analytics.recordOwners([], "server");
    yield* analytics.flush;

    assert.isFalse(first);
    assert.isFalse(second);
  }).pipe(Effect.provide(Layer.mergeAll(AnalyticsService.layer, failingHttpClientLayer))),
);

it.effect("AnalyticsService.make builds a pure local no-op service", () =>
  Effect.gen(function* () {
    const analytics = yield* AnalyticsService.make;
    const recorded = yield* analytics.record("test.event");
    yield* analytics.flush;
    assert.isFalse(recorded);
  }),
);
