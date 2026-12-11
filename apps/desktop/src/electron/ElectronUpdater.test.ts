import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HostProcess from "@n1code/shared/HostProcess";

import * as ElectronUpdater from "./ElectronUpdater.ts";

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "ElectronUpdater AppImage install",
  () => {
    it.live("rejects quitAndInstall in N1 Code local-only mode", () =>
      Effect.gen(function* () {
        const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
        const error = yield* electronUpdater
          .quitAndInstall({ isSilent: true, isForceRunAfter: true })
          .pipe(Effect.flip);

        assert.strictEqual(error._tag, "ElectronUpdaterQuitAndInstallError");
        assert.include(String(error.cause), "Remote auto-updates are disabled");
      }).pipe(Effect.provide(ElectronUpdater.layer)),
    );
  },
);
