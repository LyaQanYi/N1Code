import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NetService from "@n1code/shared/Net";
import { Command } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestConsole from "effect/testing/TestConsole";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  makePersistedServerRuntimeState,
  PersistedServerRuntimeState,
} from "../serverRuntimeState.ts";
import { describeRunningServer, policyCommand } from "./policy.ts";

const encodeState = Schema.encodeEffect(Schema.fromJsonString(PersistedServerRuntimeState));

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, TestConsole.layer))(
  (it) => {
    it.effect("tells whether the running server loaded the installed policy", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const statePath = (yield* Path.Path).join(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-policy-show-" }),
          "server-runtime.json",
        );
        const loaded = (organization: string) =>
          ManagedPolicy.loadedPolicy({
            path: "/etc/t3code/policy.json",
            document: { schemaVersion: 1, organization },
          });
        const installed = yield* loaded("Example Corp");
        // A live server (this process) that loaded `managedPolicy`; undefined is an older server.
        const running = (managedPolicy: typeof installed | undefined, current = installed) =>
          Effect.gen(function* () {
            const state = yield* makePersistedServerRuntimeState({
              config: { host: undefined, devUrl: undefined },
              port: 3773,
              ...(managedPolicy === undefined ? {} : { managedPolicy }),
            });
            yield* fs.writeFileString(statePath, yield* encodeState(state));
            return yield* describeRunningServer(statePath, current);
          });

        const stoppedMessage = yield* describeRunningServer(statePath, installed);
        assert.include(stoppedMessage, "No N1 Code server is running from this N1 home.");
        assert.notInclude(stoppedMessage, "T3 home");
        assert.include(yield* running(installed), "loaded this policy.");
        assert.include(
          yield* running(yield* loaded("Other Corp")),
          "loaded Other Corp's policy from /etc/t3code/policy.json",
        );
        assert.include(yield* running(null), "loaded no policy. Restart N1 Code");
        assert.include(yield* running(installed, null), "Restart N1 Code to apply");
        assert.include(yield* running(null, null), "runs without a policy, as installed");
        assert.include(yield* running(undefined), "does not report which policy it loaded");
      }),
    );

    it.effect("writes n1code.{admx,adml,mobileconfig} policy templates", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const outDir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-policy-templates-" });

        yield* Command.runWith(policyCommand, { version: "0.0.0" })(["templates", outDir]);

        assert.isTrue(yield* fs.exists(path.join(outDir, "windows", "n1code.admx")));
        assert.isTrue(yield* fs.exists(path.join(outDir, "windows", "en-US", "n1code.adml")));
        assert.isTrue(yield* fs.exists(path.join(outDir, "macos", "n1code.mobileconfig")));
        assert.isFalse(yield* fs.exists(path.join(outDir, "windows", "t3code.admx")));
        assert.isFalse(yield* fs.exists(path.join(outDir, "windows", "en-US", "t3code.adml")));
        assert.isFalse(yield* fs.exists(path.join(outDir, "macos", "t3code.mobileconfig")));
      }),
    );
  },
);
