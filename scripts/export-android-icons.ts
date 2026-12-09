#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import sharp from "sharp";

import { BRAND_ASSET_PATHS } from "./lib/brand-assets.ts";

const ADAPTIVE_CANVAS = 432;
const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 };
const OUTPUT_DIRECTORY = "apps/mobile/assets";

class AndroidIconRenderError extends Schema.TaggedError<
  AndroidIconRenderError,
  { readonly brand: unique symbol }
>()("AndroidIconRenderError", { layer: Schema.String, cause: Schema.Defect() }) {}

const renderForegroundLayer = (source: Buffer, canvas: number, width: number) =>
  Effect.tryPromise({
    try: async () => {
      const { data, info } = await sharp(source)
        .resize({ width })
        .png()
        .toBuffer({ resolveWithObject: true });
      const top = Math.floor((canvas - info.height) / 2);
      const left = Math.floor((canvas - info.width) / 2);
      return sharp(data)
        .extend({
          top,
          bottom: canvas - info.height - top,
          left,
          right: canvas - info.width - left,
          background: TRANSPARENT,
        })
        .png()
        .toBuffer();
    },
    catch: (cause) => new AndroidIconRenderError({ layer: "N1 mark", cause }),
  });

const exportAndroidIcons = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(import.meta.dirname, "..");
  const mark = yield* fs.readFileString(path.join(root, BRAND_ASSET_PATHS.appIconMarkSvg));

  // Android masks the central 72dp of the 108dp canvas, including for round icons.
  const foreground = yield* renderForegroundLayer(Buffer.from(mark), ADAPTIVE_CANVAS, 208);
  const monochrome = Buffer.from(mark.replaceAll(/fill="[^"]+"/g, 'fill="#FFFFFF"'));
  const notification = yield* renderForegroundLayer(monochrome, 96, 64);
  const themed = yield* renderForegroundLayer(monochrome, ADAPTIVE_CANVAS, 208);
  const backgrounds = yield* Effect.forEach(
    [
      ["dev", BRAND_ASSET_PATHS.developmentIconComposerProject],
      ["nightly", BRAND_ASSET_PATHS.nightlyIconComposerProject],
      ["prod", BRAND_ASSET_PATHS.productionIconComposerProject],
    ] as const,
    ([variant, project]) =>
      Effect.tryPromise({
        try: async () => {
          const png = await sharp(path.join(root, project, "Assets", "background.svg"))
            .resize(ADAPTIVE_CANVAS, ADAPTIVE_CANVAS)
            .png()
            .toBuffer();
          return [`${OUTPUT_DIRECTORY}/android-icon-background-${variant}.png`, png] as const;
        },
        catch: (cause) => new AndroidIconRenderError({ layer: `${variant} background`, cause }),
      }),
  );

  const outputs = [
    [`${OUTPUT_DIRECTORY}/android-icon-foreground.png`, foreground],
    [`${OUTPUT_DIRECTORY}/android-icon-mark.png`, themed],
    [`${OUTPUT_DIRECTORY}/android-notification-icon.png`, notification],
    [
      "apps/mobile-nitro/android/app/src/main/res/drawable-nodpi/ic_launcher_foreground.png",
      foreground,
    ],
    ...backgrounds,
  ] as const;
  for (const [relativePath, contents] of outputs) {
    yield* fs.writeFile(path.join(root, relativePath), contents);
    yield* Console.log(`Wrote ${relativePath}`);
  }
});

if (import.meta.main) {
  exportAndroidIcons.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
