import { DpopProof, ManagedRelay } from "@n1code/client-runtime/relay";
import { RelayMobileClientId } from "@n1code/contracts/relay";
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

export const layer = ManagedRelay.layer({
  relayUrl: RELAY_URL,
  clientId: RelayMobileClientId,
}).pipe(Layer.provideMerge(layerDpopSigner));
