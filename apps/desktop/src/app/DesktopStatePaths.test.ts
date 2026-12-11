import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { DEFAULT_BASE_DIR_NAME } from "@n1code/shared/devHome";

import { resolveDesktopBaseDir, resolveDesktopStateDir } from "./DesktopStatePaths.ts";

const TestLayer = Layer.mergeAll(NodeServices.layer, NodePath.layerPosix);

const baseDirFor = (homeDirectory: string, t3Home: Option.Option<string>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return resolveDesktopBaseDir({ homeDirectory, joinPath: path.join, t3Home });
  });

describe("resolveDesktopBaseDir", () => {
  it.effect("defaults to <home>/.n1, the shared default base dir name", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      assert.equal(yield* baseDirFor("/Users/alice", Option.none()), "/Users/alice/.n1");
      assert.equal(DEFAULT_BASE_DIR_NAME, ".n1");
      assert.equal(
        resolveDesktopStateDir({
          baseDir: "/Users/alice/.n1",
          isDevelopment: false,
          joinPath: path.join,
          t3Home: Option.none(),
        }),
        "/Users/alice/.n1/userdata",
      );
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("keeps an explicit T3CODE_HOME override", () =>
    Effect.gen(function* () {
      assert.equal(yield* baseDirFor("/Users/alice", Option.some("/elsewhere")), "/elsewhere");
    }).pipe(Effect.provide(TestLayer)),
  );
});
