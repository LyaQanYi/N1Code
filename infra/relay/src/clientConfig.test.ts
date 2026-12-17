// @effect-diagnostics anyUnknownInErrorContext:off - ScratchStack.deploy is typed with `any` in its error channel by Alchemy.
import { inMemoryState } from "alchemy/State";
import * as Test from "@alchemy.run/test/Vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";

import { PublishClientConfig, reconcileEnvFile, tokenDigest } from "./clientConfig.ts";

describe("reconcileEnvFile", () => {
  it("replaces stale values and keeps unrelated lines", () => {
    const existing = "KEEP=yes\nA=old\n# comment\n";
    expect(reconcileEnvFile(existing, { A: "new", B: "2" })).toBe(
      "KEEP=yes\nA=new\n# comment\nB=2\n",
    );
  });
});

const { test } = Test.make({
  providers: Layer.empty,
  state: inMemoryState(),
});

const clientConfig = (token: string) => ({
  url: "https://relay.example.com",
  mobileTracingUrl: "https://axiom.example.com/v1/traces",
  mobileTracingDataset: "relay-traces",
  mobileTracingToken: Redacted.make(`mobile-${token}`),
  clientTracingUrl: "https://axiom.example.com/v1/traces",
  clientTracingDataset: "relay-traces",
  clientTracingToken: Redacted.make(`client-${token}`),
  tokenDigest: tokenDigest([Redacted.make(`mobile-${token}`), Redacted.make(`client-${token}`)]),
});

describe("PublishClientConfig", () => {
  test.provider("writes the env file on deploy and skips an unchanged redeploy", (stack) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-client-config-" });
      const target = path.join(dir, "client.env");
      yield* fs.writeFileString(target, "KEEP=yes\n");
      const configured = Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ T3CODE_RELAY_CLIENT_CONFIG_ENV: target }),
        ),
      );

      yield* stack.deploy(PublishClientConfig(clientConfig("v1"))).pipe(configured);
      const first = yield* fs.readFileString(target);
      expect(first).toContain("KEEP=yes\n");
      expect(first).toContain("T3CODE_RELAY_URL=https://relay.example.com\n");
      expect(first).toContain("T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN=client-v1\n");
      expect(first).toContain("T3CODE_MOBILE_OTLP_TRACES_TOKEN=mobile-v1\n");

      yield* fs.writeFileString(target, `${first}MANUAL=1\n`);
      yield* stack.deploy(PublishClientConfig(clientConfig("v1"))).pipe(configured);
      expect(yield* fs.readFileString(target)).toContain("MANUAL=1\n");

      yield* stack.deploy(PublishClientConfig(clientConfig("v2"))).pipe(configured);
      const third = yield* fs.readFileString(target);
      expect(third).toContain("T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN=client-v2\n");
      expect(third).not.toContain("client-v1");
      expect(third).toContain("KEEP=yes\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  test.provider("fails when the worker has no url rather than publishing an empty relay", (stack) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-client-config-" });
      const target = path.join(dir, "client.env");
      const exit = yield* stack
        .deploy(PublishClientConfig({ ...clientConfig("v1"), url: undefined }))
        .pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({ T3CODE_RELAY_CLIENT_CONFIG_ENV: target }),
            ),
          ),
          Effect.exit,
        );
      expect(exit._tag).toBe("Failure");
      expect(String(exit)).toContain("RelayUrlUnavailableError");
      expect(yield* fs.exists(target)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  test.provider("refuses a value with a line break rather than corrupting the file", (stack) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-client-config-" });
      const target = path.join(dir, "client.env");
      const exit = yield* stack
        .deploy(
          PublishClientConfig({
            ...clientConfig("v1"),
            clientTracingDataset: "relay-traces\nINJECTED=1",
          }),
        )
        .pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({ T3CODE_RELAY_CLIENT_CONFIG_ENV: target }),
            ),
          ),
          Effect.exit,
        );
      expect(exit._tag).toBe("Failure");
      expect(yield* fs.exists(target)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  test.provider("blocks overwriting the repository root .env without explicit opt-in", (stack) =>
    Effect.gen(function* () {
      let writes = 0;
      const mockFs = FileSystem.layerNoop({
        exists: () => Effect.succeed(false),
        readFileString: () => Effect.succeed(""),
        writeFileString: () =>
          Effect.sync(() => {
            writes += 1;
          }),
      });
      const exit = yield* stack
        .deploy(PublishClientConfig(clientConfig("v1")))
        .pipe(
          Effect.provide(Layer.merge(ConfigProvider.layer(ConfigProvider.fromUnknown({})), mockFs)),
          Effect.exit,
        );
      expect(exit._tag).toBe("Failure");
      expect(String(exit)).toContain("RootEnvOverwriteBlockedError");
      expect(writes).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  test.provider(
    "blocks explicit T3CODE_RELAY_CLIENT_CONFIG_ENV targeting repo root .env without opt-in",
    (stack) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const repoRootEnv = path.resolve(
          yield* path.fromFileUrl(new URL("../../../.env", import.meta.url)),
        );
        let writes = 0;
        const mockFs = FileSystem.layerNoop({
          exists: () => Effect.succeed(false),
          readFileString: () => Effect.succeed(""),
          writeFileString: () =>
            Effect.sync(() => {
              writes += 1;
            }),
        });
        const exit = yield* stack
          .deploy(PublishClientConfig(clientConfig("v1")))
          .pipe(
            Effect.provide(
              Layer.merge(
                ConfigProvider.layer(
                  ConfigProvider.fromUnknown({ T3CODE_RELAY_CLIENT_CONFIG_ENV: repoRootEnv }),
                ),
                mockFs,
              ),
            ),
            Effect.exit,
          );
        expect(exit._tag).toBe("Failure");
        expect(String(exit)).toContain("RootEnvOverwriteBlockedError");
        expect(writes).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  test.provider(
    "allows writing repository root .env when N1_ALLOW_PUBLISH_CLIENT_CONFIG_ENV=1 is set",
    (stack) =>
      Effect.gen(function* () {
        const written: Array<{ readonly path: string; readonly content: string }> = [];
        const mockFs = FileSystem.layerNoop({
          exists: () => Effect.succeed(true),
          readFileString: () => Effect.succeed("KEEP=yes\n"),
          writeFileString: (filePath, content) =>
            Effect.sync(() => {
              written.push({ path: filePath, content });
            }),
        });
        yield* stack
          .deploy(PublishClientConfig(clientConfig("v1")))
          .pipe(
            Effect.provide(
              Layer.merge(
                ConfigProvider.layer(
                  ConfigProvider.fromUnknown({ N1_ALLOW_PUBLISH_CLIENT_CONFIG_ENV: "1" }),
                ),
                mockFs,
              ),
            ),
          );
        expect(written).toHaveLength(1);
        expect(written[0]?.path.endsWith(".env")).toBe(true);
        expect(written[0]?.content).toContain("KEEP=yes\n");
        expect(written[0]?.content).toContain("T3CODE_RELAY_URL=https://relay.example.com\n");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
