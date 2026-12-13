import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";

import { rebrandN1 } from "./rebrand-n1.ts";

const ScriptTestLayer = Layer.mergeAll(NodeServices.layer, TestConsole.layer);

it.layer(ScriptTestLayer)("rebrand-n1", (it) => {
  it.effect("rebrands .astro and .ps1 files while skipping .astro cache directories", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "rebrand-n1-" });

      const astroPage = path.join(baseDir, "apps/marketing/src/pages/index.astro");
      const astroCache = path.join(baseDir, "apps/marketing/.astro/types.astro");
      const psScript = path.join(baseDir, "scripts/helper.ps1");

      yield* fs.makeDirectory(path.dirname(astroPage), { recursive: true });
      yield* fs.makeDirectory(path.dirname(astroCache), { recursive: true });
      yield* fs.makeDirectory(path.dirname(psScript), { recursive: true });

      yield* fs.writeFileString(astroPage, '---\nimport { x } from "@t3tools/shared";\n---\n');
      yield* fs.writeFileString(astroCache, 'import { cached } from "@t3tools/shared";\n');
      yield* fs.writeFileString(
        psScript,
        'vp run --filter t3 build\nWrite-Host "@t3tools/contracts"\n',
      );

      const checkBefore = yield* rebrandN1({ check: true, cwd: Option.some(baseDir) }).pipe(
        Effect.exit,
      );
      assert.strictEqual(checkBefore._tag, "Failure");
      assert.include(String(checkBefore), "apps/marketing/src/pages/index.astro");
      assert.include(String(checkBefore), "scripts/helper.ps1");
      assert.notInclude(String(checkBefore), ".astro/types.astro");

      yield* rebrandN1({ check: false, cwd: Option.some(baseDir) });

      assert.strictEqual(
        yield* fs.readFileString(astroPage),
        '---\nimport { x } from "@n1code/shared";\n---\n',
      );
      assert.strictEqual(
        yield* fs.readFileString(psScript),
        'vp run --filter @n1-code/cli build\nWrite-Host "@n1code/contracts"\n',
      );
      assert.strictEqual(
        yield* fs.readFileString(astroCache),
        'import { cached } from "@t3tools/shared";\n',
      );

      const checkAfter = yield* rebrandN1({ check: true, cwd: Option.some(baseDir) }).pipe(
        Effect.exit,
      );
      assert.strictEqual(checkAfter._tag, "Success");
    }),
  );
});
