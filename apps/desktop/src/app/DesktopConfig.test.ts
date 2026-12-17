import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as DesktopConfig from "./DesktopConfig.ts";

describe("DesktopConfig", () => {
  it.effect("prefers N1CODE_* environment variables over legacy T3CODE_* fallbacks", () =>
    Effect.gen(function* () {
      const config = yield* DesktopConfig.DesktopConfig;

      assert.deepStrictEqual(config.t3Home, Option.some("/n1-home"));
      assert.deepStrictEqual(config.configuredBackendPort, Option.some(4123));
      assert.deepStrictEqual(config.desktopHttpsEndpointUrls, [
        "https://a.example",
        "https://b.example",
      ]);
      assert.strictEqual(config.disableAutoUpdate, false);
      assert.strictEqual(config.mockUpdates, true);
      assert.strictEqual(config.mockUpdateServerPort, 4321);
      assert.strictEqual(config.otlpExportIntervalMs, 15_000);
      assert.strictEqual(config.otlpProtocol, "http/protobuf");
    }).pipe(
      Effect.provide(
        DesktopConfig.layerTest({
          N1CODE_HOME: " /n1-home ",
          T3CODE_HOME: "/legacy-home",
          N1CODE_PORT: "4123",
          T3CODE_PORT: "3773",
          N1CODE_DESKTOP_HTTPS_ENDPOINTS: "https://a.example, https://b.example",
          T3CODE_DESKTOP_HTTPS_ENDPOINTS: "https://legacy.example",
          N1CODE_DISABLE_AUTO_UPDATE: "false",
          T3CODE_DISABLE_AUTO_UPDATE: "true",
          N1CODE_DESKTOP_MOCK_UPDATES: "true",
          N1CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT: "4321",
          T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT: "3001",
          N1CODE_OTLP_EXPORT_INTERVAL_MS: "15000",
          T3CODE_OTLP_EXPORT_INTERVAL_MS: "5000",
          N1CODE_OTLP_PROTOCOL: "http/protobuf",
          T3CODE_OTLP_PROTOCOL: "http/json",
        }),
      ),
    ),
  );

  it.effect("falls back to legacy T3CODE_* variables when N1CODE_* is unset or blank", () =>
    Effect.gen(function* () {
      const config = yield* DesktopConfig.DesktopConfig;

      assert.deepStrictEqual(config.t3Home, Option.some("/legacy-home"));
      assert.deepStrictEqual(config.configuredBackendPort, Option.some(3773));
      assert.strictEqual(config.disableAutoUpdate, true);
      assert.strictEqual(config.mockUpdateServerPort, 3001);
      assert.deepStrictEqual(config.desktopLauncherPath, Option.some("/usr/bin/n1code"));
    }).pipe(
      Effect.provide(
        DesktopConfig.layerTest({
          N1CODE_HOME: "   ",
          T3CODE_HOME: "/legacy-home",
          T3CODE_PORT: "3773",
          T3CODE_DISABLE_AUTO_UPDATE: "true",
          T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT: "3001",
          T3CODE_DESKTOP_LAUNCHER_PATH: "/usr/bin/n1code",
        }),
      ),
    ),
  );
});
