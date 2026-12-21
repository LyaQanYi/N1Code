import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { ManagedRelay } from "@n1code/client-runtime/relay";
import { layerRemoteHttpClient } from "@n1code/client-runtime/rpc";
import { EnvironmentId } from "@n1code/contracts";
import { RelayEnvironmentConnectScope } from "@n1code/contracts/relay";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const nativeState = vi.hoisted(() => ({
  startupPhases: [] as Array<string>,
  secureReads: 0,
  dpopGenerations: 0,
}));

vi.mock("nitro-ui-runtime", () => ({}));
vi.mock("nitro-ui-core", () => ({
  Platform: { OS: "ios" },
}));
vi.mock("nitro-networking", () => ({
  WebSocket: class MockNitroWebSocket {
    constructor(readonly url: string) {}
  },
}));
vi.mock("app-t3uikit", () => ({
  T3UIKit: class MockT3UIKit {
    isListScrolling() {
      return false;
    }
    waitForScrollIdle() {
      return Promise.resolve();
    }
  },
}));
vi.mock("app-t3platform", () => ({
  T3Platform: class MockT3Platform {
    markStartupPhase(phase: string) {
      nativeState.startupPhases.push(phase);
    }
    markLiveThreadShellSubmitted() {}
    takePrefetchedGetSync() {
      return undefined;
    }
    takePrefetchedGet() {
      return Promise.resolve(undefined);
    }
    getSecureItem() {
      nativeState.secureReads += 1;
      return undefined;
    }
    setSecureItem() {}
    generateDpopKey() {
      nativeState.dpopGenerations += 1;
      return new ArrayBuffer(97);
    }
    dpopKeyMatches() {
      return false;
    }
    signDpop() {
      return new ArrayBuffer(64);
    }
    randomBytes(length: number) {
      return new Uint8Array(length).buffer;
    }
    digest() {
      return new Uint8Array(32).buffer;
    }
    getAppState() {
      return "active";
    }
    getLastBackgroundDurationMs() {
      return undefined;
    }
    getNetworkPath() {
      return { status: "online", kind: "wifi" };
    }
    setAppStateListener() {}
    setNetworkPathListener() {}
    readCacheFile() {
      return Promise.resolve(undefined);
    }
    writeCacheFile() {
      return Promise.resolve();
    }
  },
  T3WebSocket: class MockT3WebSocket {
    constructor(
      readonly url: string,
      readonly headers?: Record<string, string>,
    ) {}
  },
}));

import { RELAY_URL } from "../cloud/config.ts";
import * as Relay from "./relay.ts";
import {
  classifyTracedStartupRequest,
  connectionAtomRuntime,
  parseRelayOrigin,
  relayAtomRuntime,
} from "./runtime.ts";

const testCryptoLayer = Layer.mergeAll(
  Layer.succeed(
    SecureRandom.SecureRandom,
    SecureRandom.make((length) => new Uint8Array(length)),
  ),
  Layer.succeed(
    Digest.Digest,
    Digest.Digest.of({
      digest: () => Effect.succeed(new Uint8Array(32)),
      digestHex: () => Effect.succeed("0".repeat(64)),
    }),
  ),
);

describe("mobile-nitro connection runtime & relay startup", () => {
  it("evaluates runtime.ts and relay.ts cleanly when RELAY_URL is empty", () => {
    expect(RELAY_URL).toBe("");
    expect(connectionAtomRuntime).toBeDefined();
    expect(relayAtomRuntime).toBeDefined();
    expect(Relay.layer).toBeDefined();
  });

  it("parses relay origins safely without throwing on empty, invalid, or opaque URLs", () => {
    expect(parseRelayOrigin("")).toBeNull();
    expect(parseRelayOrigin("   ")).toBeNull();
    expect(parseRelayOrigin("not-a-url")).toBeNull();
    expect(parseRelayOrigin("mailto:user@example.com")).toBeNull();
    expect(parseRelayOrigin("data:text/plain,hello")).toBeNull();
    expect(parseRelayOrigin("https://relay.example.test/v1/extra")).toBe(
      "https://relay.example.test",
    );
    expect(parseRelayOrigin("http://localhost:8787")).toBe("http://localhost:8787");
  });

  it("classifies startup endpoints cleanly when RELAY_URL is disabled and when configured", () => {
    // Default pure-local mode (relayOrigin === null): direct endpoints trace, relay paths do not.
    expect(classifyTracedStartupRequest("http://192.168.1.5:3773/.well-known/t3/environment")).toBe(
      "Environment descriptor",
    );
    expect(classifyTracedStartupRequest("https://host.ts.net/api/auth/session")).toBe(
      "Auth session",
    );
    expect(classifyTracedStartupRequest("https://host.ts.net/api/orchestration/shell")).toBe(
      "HTTP shell snapshot",
    );
    expect(classifyTracedStartupRequest("http://192.168.1.5:3773/v1/client/dpop-token")).toBe(
      undefined,
    );
    expect(
      classifyTracedStartupRequest("http://192.168.1.5:3773/v1/environments/env-1/connect"),
    ).toBe(undefined);
    expect(classifyTracedStartupRequest("")).toBe(undefined);
    expect(classifyTracedStartupRequest("not-a-url")).toBe(undefined);

    // Configured relay origin traces relay routes only for that origin.
    const configuredOrigin = "https://relay.example.test";
    expect(
      classifyTracedStartupRequest(
        "https://relay.example.test/v1/client/dpop-token",
        configuredOrigin,
      ),
    ).toBe("T3 Connect DPoP token");
    expect(
      classifyTracedStartupRequest(
        "https://relay.example.test/v1/environments/env-1/connect",
        configuredOrigin,
      ),
    ).toBe("T3 Connect environment route");
    expect(
      classifyTracedStartupRequest(
        "https://relay.example.test/.well-known/t3/environment",
        configuredOrigin,
      ),
    ).toBe(undefined);
  });

  it.effect(
    "builds a lazy disabled ManagedRelayClient for empty RELAY_URL without network or relay layer calls",
    () => {
      nativeState.secureReads = 0;
      nativeState.dpopGenerations = 0;
      let fetchCalls = 0;
      const fetchFn = (() => {
        fetchCalls += 1;
        return Promise.resolve(Response.json({}));
      }) satisfies typeof globalThis.fetch;
      using managedRelayLayerSpy = vi.spyOn(ManagedRelay, "layer");

      const testLayer = Relay.layer.pipe(
        Layer.provide(Layer.mergeAll(testCryptoLayer, layerRemoteHttpClient(fetchFn))),
      );

      return Effect.gen(function* () {
        const client = yield* ManagedRelay.ManagedRelayClient;
        const signer = yield* ManagedRelay.ManagedRelayDpopSigner;

        expect(client.relayUrl).toBe("");
        expect(signer).toBeDefined();
        expect(managedRelayLayerSpy).not.toHaveBeenCalled();

        const listError = yield* client.listEnvironments({ clerkToken: "token" }).pipe(Effect.flip);
        expect(listError).toMatchObject({
          _tag: "ManagedRelayUrlInvalidError",
          relayUrl: "",
        });

        const connectError = yield* client
          .connectEnvironment({
            clerkToken: "token",
            scopes: [RelayEnvironmentConnectScope],
            environmentId: EnvironmentId.make("env-1"),
          })
          .pipe(Effect.flip);
        expect(connectError._tag).toBe("ManagedRelayUrlInvalidError");

        const resetResult = yield* client.resetTokenCache;
        expect(resetResult).toBeUndefined();

        expect(fetchCalls).toBe(0);
        expect(nativeState.secureReads).toBe(0);
        expect(nativeState.dpopGenerations).toBe(0);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect("returns a disabled ManagedRelayClient for invalid relay URLs without requests", () => {
    let fetchCalls = 0;
    const fetchFn = (() => {
      fetchCalls += 1;
      return Promise.resolve(Response.json({}));
    }) satisfies typeof globalThis.fetch;
    using managedRelayLayerSpy = vi.spyOn(ManagedRelay, "layer");

    const testLayer = Relay.makeRelayLayer("not-a-url").pipe(
      Layer.provide(Layer.mergeAll(testCryptoLayer, layerRemoteHttpClient(fetchFn))),
    );

    return Effect.gen(function* () {
      const client = yield* ManagedRelay.ManagedRelayClient;
      expect(client.relayUrl).toBe("not-a-url");
      expect(managedRelayLayerSpy).not.toHaveBeenCalled();

      const error = yield* client.listDevices({ clerkToken: "token" }).pipe(Effect.flip);
      expect(error._tag).toBe("ManagedRelayUrlInvalidError");
      expect(fetchCalls).toBe(0);
    }).pipe(Effect.provide(testLayer));
  });
});
