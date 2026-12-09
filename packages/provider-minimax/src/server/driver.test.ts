import { assert, describe, it } from "@effect/vitest";

import { MinimaxDriver, minimaxContinuationIdentity } from "./driver.ts";

describe("MinimaxDriver", () => {
  it("exposes driver metadata and isolates continuation identity by MINIMAX_DATA_DIR", () => {
    assert.equal(MinimaxDriver.driverKind, "minimax");
    assert.equal(MinimaxDriver.metadata.displayName, "MiniMax Code");
    assert.isTrue(MinimaxDriver.metadata.supportsMultipleInstances);

    const defaults = MinimaxDriver.defaultConfig();
    assert.equal(defaults.enabled, false);
    assert.equal(defaults.binaryPath, "mcode");
    assert.equal(defaults.launchArgs, "");
    assert.deepEqual(defaults.customModels, []);

    assert.equal(minimaxContinuationIdentity({}).continuationKey, "minimax");
    assert.equal(
      minimaxContinuationIdentity({ dataDir: "/custom/minimax" }).continuationKey,
      "minimax:data:/custom/minimax",
    );
  });
});
