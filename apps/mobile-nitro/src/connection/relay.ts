import { DpopProof, ManagedRelay } from "@n1code/client-runtime/relay";
import { RelayMobileClientId } from "@n1code/contracts/relay";
import { normalizeSecureRelayUrl } from "@n1code/shared/relayUrl";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { RELAY_URL } from "../cloud/config.ts";
import { makeLoadOrCreateProofKey } from "../cloud/dpop.ts";
import { t3Platform } from "../platform/native.ts";

// The Keychain-backed key reports as "expo-secure-store", the only native store the contract names.
const layerDpopSigner = DpopProof.layerSigner({
  keyStore: "expo-secure-store",
  loadOrCreateKey: Effect.suspend(() => makeLoadOrCreateProofKey(t3Platform())),
});

function disabledManagedRelayClient(relayUrl: string): ManagedRelay.ManagedRelayClient["Service"] {
  const unavailable = (spanName: string) =>
    Effect.fn(spanName)(function* () {
      return yield* new ManagedRelay.ManagedRelayUrlInvalidError({ relayUrl });
    });

  return ManagedRelay.ManagedRelayClient.of({
    relayUrl,
    listEnvironments: unavailable("mobileNitro.managedRelay.disabled.listEnvironments"),
    listDevices: unavailable("mobileNitro.managedRelay.disabled.listDevices"),
    createEnvironmentLinkChallenge: unavailable(
      "mobileNitro.managedRelay.disabled.createEnvironmentLinkChallenge",
    ),
    linkEnvironment: unavailable("mobileNitro.managedRelay.disabled.linkEnvironment"),
    unlinkEnvironment: unavailable("mobileNitro.managedRelay.disabled.unlinkEnvironment"),
    getT3ChatLink: unavailable("mobileNitro.managedRelay.disabled.getT3ChatLink"),
    createT3ChatLinkRequest: unavailable(
      "mobileNitro.managedRelay.disabled.createT3ChatLinkRequest",
    ),
    unlinkT3Chat: unavailable("mobileNitro.managedRelay.disabled.unlinkT3Chat"),
    getEnvironmentStatus: unavailable("mobileNitro.managedRelay.disabled.getEnvironmentStatus"),
    connectEnvironment: unavailable("mobileNitro.managedRelay.disabled.connectEnvironment"),
    registerDevice: unavailable("mobileNitro.managedRelay.disabled.registerDevice"),
    unregisterDevice: unavailable("mobileNitro.managedRelay.disabled.unregisterDevice"),
    registerLiveActivity: unavailable("mobileNitro.managedRelay.disabled.registerLiveActivity"),
    getAgentActivitySnapshot: unavailable(
      "mobileNitro.managedRelay.disabled.getAgentActivitySnapshot",
    ),
    resetTokenCache: Effect.void.pipe(
      Effect.withSpan("mobileNitro.managedRelay.disabled.resetTokenCache"),
    ),
  });
}

export function makeRelayLayer(relayUrl: string) {
  return Layer.suspend(() => {
    const trimmedRelayUrl = relayUrl.trim();
    const secureRelayUrl =
      trimmedRelayUrl.length === 0 ? null : normalizeSecureRelayUrl(trimmedRelayUrl);
    if (secureRelayUrl === null) {
      return Layer.sync(ManagedRelay.ManagedRelayClient, () =>
        disabledManagedRelayClient(trimmedRelayUrl),
      );
    }
    return ManagedRelay.layer({
      relayUrl: secureRelayUrl,
      clientId: RelayMobileClientId,
    });
  }).pipe(Layer.provideMerge(layerDpopSigner));
}

export const layer = makeRelayLayer(RELAY_URL);
