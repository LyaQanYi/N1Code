import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import { HttpServerRequest } from "effect/http";
import { RelayClientTracer } from "@n1code/shared/relayTracing";

import { traceAuthenticatedRelayRequest, traceLocalHandlerWork } from "./traceRelayRequest.ts";

const AUTHENTICATION = { startTime: 1_000n, endTime: 2_000n };

describe("relay request tracing boundary", () => {
  it.effect("exports a T3 Connect handler span but not its local work", () =>
    Effect.gen(function* () {
      const productSpans: Array<string> = [];
      const localSpans: Array<string> = [];
      const collect = (into: Array<string>) =>
        Tracer.make({
          span: (options) => {
            into.push(options.name);
            return new Tracer.NativeSpan(options);
          },
        });
      const request = HttpServerRequest.fromWeb(
        new Request("https://environment.example.test/api/orchestration/threads/thread-1"),
      );

      const handler = Effect.fn("environment.orchestration.threadSnapshot")(function* () {
        yield* Effect.void.pipe(
          Effect.withSpan("sql.execute"),
          Effect.withSpan("ServerSecretStore.get"),
          traceLocalHandlerWork,
        );
      });

      yield* traceAuthenticatedRelayRequest(handler(), AUTHENTICATION).pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        Effect.provideService(RelayClientTracer, Option.some(collect(productSpans))),
        Effect.withTracer(collect(localSpans)),
      );

      // N1 Code disables remote relay client tracing (`withRelayClientTracing` is a no-op),
      // so handler work remains on the local tracer alongside local DB/secret spans.
      expect(productSpans).toEqual([
        "environment.relay.request",
        "EnvironmentAuth.authenticateHttpRequest",
      ]);
      expect(localSpans).toEqual([
        "environment.orchestration.threadSnapshot",
        "ServerSecretStore.get",
        "sql.execute",
      ]);
    }),
  );
});
