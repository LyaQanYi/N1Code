import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@n1code/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse, HttpServer, type HttpClientRequest } from "effect/http";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import { CLOUD_CLI_DESIRED_LINK_SECRET } from "./cloud/CliState.ts";
import * as CliTokenManager from "./cloud/CliTokenManager.ts";
import * as CloudLink from "./cloud/CloudLink.ts";
import {
  CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINKED_USER_ID,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "./cloud/config.ts";
import * as ConnectReachability from "./cloud/ConnectReachability.ts";
import * as EnvironmentKeys from "./cloud/environmentKeys.ts";
import * as ManagedEndpointRuntime from "./cloud/ManagedEndpointRuntime.ts";
import { hasCloudPublicConfig } from "./cloud/publicConfig.ts";
import * as ServerConfig from "./config.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as AgentAwarenessRelay from "./relay/AgentAwarenessRelay.ts";
import * as ServerActivation from "./serverActivation.ts";
import * as ServerSettings from "./serverSettings.ts";
import { makeCloudDesiredLinkReconcileLayer } from "./server.ts";

const LEGACY_RUNTIME_CONFIG =
  '{"providerKind":"cloudflare_tunnel","connectorToken":"legacy-token","tunnelId":"legacy-tunnel"}';
const LEGACY_CONFIRMED_ORIGIN = `{"config":${LEGACY_RUNTIME_CONFIG},"origin":{"localHttpHost":"127.0.0.1","localHttpPort":3773}}`;

const runReconcileWithLegacySecrets = Effect.fn("test.server.run_reconcile_with_legacy_secrets")(
  function* (options?: { readonly cloudPublicConfigEnabled?: boolean }) {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-server-cloud-isolation-" });
    const configLayer = ServerConfig.layerTest(process.cwd(), baseDir);
    const realSecrets = yield* ServerSecretStore.ServerSecretStore.pipe(
      Effect.provide(ServerSecretStore.layer.pipe(Layer.provide(configLayer))),
    );
    const encode = (value: string) => new TextEncoder().encode(value);
    for (const [name, value] of [
      [CLOUD_ENDPOINT_RUNTIME_CONFIG, LEGACY_RUNTIME_CONFIG],
      [CLOUD_ENDPOINT_CONFIRMED_ORIGIN, LEGACY_CONFIRMED_ORIGIN],
      [RELAY_URL_SECRET, "https://legacy-relay.example.invalid"],
      [RELAY_ISSUER_SECRET, "https://legacy-relay.example.invalid"],
      [CLOUD_LINKED_USER_ID, "user-legacy-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "legacy-environment-credential"],
      [CLOUD_CLI_DESIRED_LINK_SECRET, "managed"],
    ] as const) {
      yield* realSecrets.set(name, encode(value));
    }

    const secretReads: Array<string> = [];
    const spyingSecrets = ServerSecretStore.ServerSecretStore.of({
      ...realSecrets,
      get: (name) =>
        Effect.sync(() => {
          secretReads.push(name);
        }).pipe(Effect.andThen(realSecrets.get(name))),
    });

    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const applyConfigCalls: Array<unknown> = [];
    const recoveryRequested: Array<unknown> = [];
    let recoverySubscribed = false;
    let inspectConnectorCalls = 0;

    const activation = yield* Deferred.make<void>();
    const cloudLinkParked = yield* Deferred.make<void>();
    const requestSeen = yield* Deferred.make<void>();

    const endpointRuntime = ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
      applyConfig: (config) =>
        Effect.sync(() => {
          applyConfigCalls.push(config);
          return config === null
            ? ({
                status: "disabled",
              } satisfies ManagedEndpointRuntime.CloudManagedEndpointRuntimeStatus)
            : ({
                status: "running",
                providerKind: "cloudflare_tunnel",
                pid: 123,
              } satisfies ManagedEndpointRuntime.CloudManagedEndpointRuntimeStatus);
        }),
      recoveryRequests: Stream.suspend(() => {
        recoverySubscribed = true;
        return Stream.empty;
      }),
      requestRecovery: (config) =>
        Effect.sync(() => {
          recoveryRequested.push(config);
        }),
      restartConnector: () => Effect.succeed(false),
      tunnelConnected: Stream.empty,
      inspectConnector: Effect.sync((): ManagedEndpointRuntime.ConnectorFacts => {
        inspectConnectorCalls += 1;
        return {
          pid: 123,
          readyConnections: 1,
          hostname: "legacy.example.invalid",
          origin: "http://127.0.0.1:49999",
          protocol: "quic",
        };
      }),
      readinessChanged: Stream.empty,
      withLinkStateLock: (effect) => effect,
    });

    const httpClient = HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push(request);
      }).pipe(
        Effect.andThen(Deferred.succeed(requestSeen, undefined)),
        Effect.as(
          HttpClientResponse.fromWeb(
            request,
            Response.json(
              {
                _tag: "RelayAuthInvalidError",
                code: "auth_invalid",
                reason: "not_authorized",
                traceId: "trace-legacy",
              },
              { status: 401 },
            ),
          ),
        ),
      ),
    );

    const reconcileScope = yield* Scope.make();
    const depsLayer = Layer.mergeAll(
      configLayer,
      ManagedPolicy.layerTest(),
      Layer.succeed(ServerSecretStore.ServerSecretStore, spyingSecrets),
      Layer.succeed(ManagedEndpointRuntime.CloudManagedEndpointRuntime, endpointRuntime),
      Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
      Layer.succeed(
        HttpServer.HttpServer,
        HttpServer.HttpServer.of({
          address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
          serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
        }),
      ),
      Layer.succeed(HttpClient.HttpClient, httpClient),
      Layer.succeed(
        ConnectReachability.ConnectReachability,
        ConnectReachability.ConnectReachability.of({
          check: Effect.die("unused"),
          latest: Effect.succeedNone,
        }),
      ),
      Layer.succeed(
        AgentAwarenessRelay.AgentAwarenessRelay,
        AgentAwarenessRelay.AgentAwarenessRelay.of({
          publishThread: () => Effect.void,
          drain: Effect.void,
          requestCatchUp: () => Effect.void,
          start: () => Effect.void,
        }),
      ),
      Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env_legacy")),
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("env_legacy"),
            label: "Legacy test environment",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          }),
        }),
      ),
      Layer.succeed(
        EnvironmentAuth.EnvironmentAuth,
        EnvironmentAuth.EnvironmentAuth.of({} as EnvironmentAuth.EnvironmentAuth["Service"]),
      ),
      Layer.succeed(
        CliTokenManager.CloudCliTokenManager,
        CliTokenManager.CloudCliTokenManager.of({
          get: Effect.die("unused"),
          getExisting: Effect.succeedNone,
          hasCredential: Effect.succeed(false),
          store: () => Effect.die("unused"),
          clear: Effect.void,
        }),
      ),
    );

    const fullDepsLayer = CloudLink.layer.pipe(
      Layer.provide(EnvironmentKeys.layer),
      Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
      Layer.provideMerge(depsLayer),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: { T3CODE_RELAY_URL: "https://legacy-relay.example.invalid" },
          }),
        ),
      ),
    );
    const depsContext = yield* Layer.build(fullDepsLayer);
    // Ignore one-time EnvironmentKeys initialization reads so we measure only reconcile reads.
    secretReads.length = 0;

    const reconcileLayer = makeCloudDesiredLinkReconcileLayer({
      cloudLinkParked,
      ...(options?.cloudPublicConfigEnabled !== undefined
        ? { cloudPublicConfigEnabled: options.cloudPublicConfigEnabled }
        : {}),
    });

    yield* Layer.buildWithScope(reconcileLayer, reconcileScope).pipe(Effect.provide(depsContext));
    const parkedBeforeActivation = yield* Deferred.isDone(cloudLinkParked);
    yield* Deferred.succeed(activation, undefined);
    if (options?.cloudPublicConfigEnabled === true) {
      yield* Deferred.await(requestSeen);
    } else {
      yield* TestClock.adjust("5 minutes");
    }
    yield* Scope.close(reconcileScope, Exit.void);

    return {
      parkedBeforeActivation,
      requests,
      applyConfigCalls,
      recoveryRequested,
      recoverySubscribed,
      inspectConnectorCalls,
      secretReads,
    };
  },
);

describe("makeCloudDesiredLinkReconcileLayer", () => {
  it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("pure-local isolation", (it) => {
    it.effect(
      "short-circuits before reading legacy cloud secrets, starting tunnels, or dialing out when !hasCloudPublicConfig",
      () =>
        Effect.gen(function* () {
          expect(hasCloudPublicConfig).toBe(false);

          const isolated = yield* runReconcileWithLegacySecrets();
          expect(isolated.parkedBeforeActivation).toBe(true);
          expect(isolated.requests).toEqual([]);
          expect(isolated.applyConfigCalls).toEqual([]);
          expect(isolated.recoveryRequested).toEqual([]);
          expect(isolated.recoverySubscribed).toBe(false);
          expect(isolated.inspectConnectorCalls).toBe(0);
          expect(isolated.secretReads).toEqual([]);

          // Sanity check: the same seeded secrets dial out and register recovery when cloud config is enabled.
          const enabled = yield* runReconcileWithLegacySecrets({
            cloudPublicConfigEnabled: true,
          });
          expect(enabled.parkedBeforeActivation).toBe(true);
          expect(enabled.applyConfigCalls.length).toBeGreaterThan(0);
          expect(enabled.requests.length).toBeGreaterThan(0);
          expect(enabled.recoverySubscribed).toBe(true);
          expect(enabled.secretReads.some((name) => name.startsWith("cloud-"))).toBe(true);
        }),
    );
  });
});
