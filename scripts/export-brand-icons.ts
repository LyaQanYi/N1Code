#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import sharp from "sharp";

import {
  BRAND_ASSET_PATHS,
  DEVELOPMENT_PUBLIC_ICON_OVERRIDES,
  resolveWebIconOverrides,
} from "./lib/brand-assets.ts";
import { encodePngIco, readPngDimensions, WINDOWS_ICON_SIZES } from "./lib/icon-export.ts";

const ICON_CANVAS = 1024;
const MAC_INSET = 100;
const TILE_OUTLINE =
  "M256 0H768C951 0 1024 73 1024 256V768C1024 951 951 1024 768 1024H256C73 1024 0 951 0 768V256C0 73 73 0 256 0Z";

const ICON_VARIANTS = [
  {
    brand: "development",
    project: BRAND_ASSET_PATHS.developmentIconComposerProject,
    ios: BRAND_ASSET_PATHS.developmentIosIconPng,
    mac: BRAND_ASSET_PATHS.developmentDesktopIconPng,
    universal: BRAND_ASSET_PATHS.developmentUniversalIconPng,
    windows: BRAND_ASSET_PATHS.developmentWindowsIconIco,
  },
  {
    brand: "nightly",
    project: BRAND_ASSET_PATHS.nightlyIconComposerProject,
    ios: BRAND_ASSET_PATHS.nightlyIosIconPng,
    mac: BRAND_ASSET_PATHS.nightlyMacIconPng,
    universal: BRAND_ASSET_PATHS.nightlyLinuxIconPng,
    windows: BRAND_ASSET_PATHS.nightlyWindowsIconIco,
  },
  {
    brand: "production",
    project: BRAND_ASSET_PATHS.productionIconComposerProject,
    ios: BRAND_ASSET_PATHS.productionIosIconPng,
    mac: BRAND_ASSET_PATHS.productionMacIconPng,
    universal: BRAND_ASSET_PATHS.productionLinuxIconPng,
    windows: BRAND_ASSET_PATHS.productionWindowsIconIco,
  },
] as const;

type IconVariant = (typeof ICON_VARIANTS)[number];

class IconRenderError extends Schema.TaggedError<IconRenderError>()("IconRenderError", {
  asset: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to render ${this.asset}.`;
  }
}

class IconExportAssetsStaleError extends Schema.TaggedError<IconExportAssetsStaleError>()(
  "IconExportAssetsStaleError",
  { paths: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `Generated icon assets are stale:\n${this.paths.map((path) => `- ${path}`).join("\n")}`;
  }
}

function iconSvg(background: string, mark: string, enclosure: "full" | "rounded" | "mac") {
  const layers = `${background.trim()}\n<g transform="translate(168 316)">${mark.trim()}</g>`;
  const masks = `<defs>
    <clipPath id="tile"><path d="${TILE_OUTLINE}"/></clipPath>
    <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%">
      <feGaussianBlur stdDeviation="12"/>
    </filter>
  </defs>`;
  const tile = `<g clip-path="url(#tile)">${layers}
    <path d="${TILE_OUTLINE}" fill="none" stroke="#E3F6FF" stroke-width="4" opacity=".24"/>
  </g>`;
  const macScale = (ICON_CANVAS - 2 * MAC_INSET) / ICON_CANVAS;
  const macTile = `<g transform="translate(${MAC_INSET} ${MAC_INSET}) scale(${macScale})">
    <path d="${TILE_OUTLINE}" transform="translate(0 12)" fill="#132A52" opacity=".22" filter="url(#shadow)"/>
    ${tile}
  </g>`;
  const body = enclosure === "full" ? layers : masks + (enclosure === "mac" ? macTile : tile);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_CANVAS}" height="${ICON_CANVAS}" viewBox="0 0 ${ICON_CANVAS} ${ICON_CANVAS}">\n${body}\n</svg>\n`;
}

const renderVariant = Effect.fn("iconExport.renderVariant")(function* (
  root: string,
  variant: IconVariant,
  mark: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const background = yield* fs.readFileString(
    path.join(root, variant.project, "Assets", "background.svg"),
  );
  const roundedSvg = iconSvg(background, mark, "rounded");
  const renditions = yield* Effect.tryPromise({
    try: async () => {
      const full = await sharp(Buffer.from(iconSvg(background, mark, "full")))
        .png()
        .toBuffer();
      const mac = await sharp(Buffer.from(iconSvg(background, mark, "mac")))
        .png()
        .toBuffer();
      const rounded = await sharp(Buffer.from(roundedSvg)).png().toBuffer();
      const resize = (size: number) => sharp(rounded).resize(size, size).png().toBuffer();
      const icons = new Map(
        await Promise.all(
          [...WINDOWS_ICON_SIZES, 180, 192, 512].map(
            async (size) => [size, await resize(size)] as const,
          ),
        ),
      );
      const png = (size: number) => {
        const result = icons.get(size);
        if (!result) throw new Error(`Missing ${size}×${size} rendition.`);
        const { width, height } = readPngDimensions(result);
        if (width !== size || height !== size) {
          throw new Error(`Expected a ${size}×${size} rendition, received ${width}×${height}.`);
        }
        return result;
      };
      const ico = encodePngIco(WINDOWS_ICON_SIZES.map((size) => ({ size, contents: png(size) })));
      return {
        full,
        mac,
        rounded,
        png,
        ico,
        webp: await sharp(mac).webp({ lossless: true }).toBuffer(),
      };
    },
    catch: (cause) => new IconRenderError({ asset: `${variant.brand} app icon`, cause }),
  });

  const webIcons = new Map([
    ["favicon.ico", renditions.ico],
    ["favicon-16x16.png", renditions.png(16)],
    ["favicon-32x32.png", renditions.png(32)],
    ["apple-touch-icon.png", renditions.png(180)],
    ["icon-192x192.png", renditions.png(192)],
    ["icon-512x512.png", renditions.png(512)],
  ]);
  const generated = new Map<string, Buffer>([
    [variant.ios, renditions.full],
    [variant.mac, renditions.mac],
    [variant.universal, renditions.rounded],
    [variant.windows, renditions.ico],
    [`${variant.project}/Assets/mark.svg`, Buffer.from(mark)],
  ]);
  for (const override of resolveWebIconOverrides(variant.brand, ".")) {
    const contents = webIcons.get(path.basename(override.targetRelativePath));
    if (!contents) {
      return yield* new IconRenderError({
        asset: override.targetRelativePath,
        cause: new Error("Missing web icon rendition."),
      });
    }
    generated.set(override.sourceRelativePath, contents);
  }
  if (variant.brand === "production") {
    generated.set("assets/prod/logo.svg", Buffer.from(roundedSvg));
    generated.set("apps/docs/public/favicon.ico", renditions.ico);
    generated.set("apps/docs/public/apple-touch-icon.png", renditions.png(180));
    generated.set(
      "apps/docs/public/logo.svg",
      Buffer.from(mark.replaceAll(/fill="[^"]+"/g, 'fill="currentColor"')),
    );
    generated.set("apps/marketing/public/favicon.ico", renditions.ico);
    generated.set("apps/marketing/public/favicon-16x16.png", renditions.png(16));
    generated.set("apps/marketing/public/favicon-32x32.png", renditions.png(32));
    generated.set("apps/marketing/public/apple-touch-icon.png", renditions.png(180));
    generated.set("apps/marketing/src/assets/icon.webp", renditions.webp);
    const nitroAssets = "apps/mobile-nitro/ios/ReactNitro/AppIcon.icon/Assets";
    generated.set(`${nitroAssets}/mark.svg`, Buffer.from(mark));
    generated.set(`${nitroAssets}/background.svg`, Buffer.from(background));
    for (const widgetMark of [
      "apps/mobile/assets/widget/T3Mark.svg",
      "apps/mobile-nitro/ios/ReactNitroWidgets/Assets.xcassets/T3Mark.imageset/T3Mark.svg",
      "apps/mobile-nitro/ios/ReactNitro/Assets.xcassets/T3Wordmark.imageset/wordmark.svg",
    ]) {
      generated.set(widgetMark, Buffer.from(mark));
    }
  }
  if (variant.brand === "nightly") {
    generated.set("apps/marketing/src/assets/icon-nightly.webp", renditions.webp);
  }
  return generated;
});

const writeAtomically = Effect.fn("iconExport.writeAtomically")(function* (
  target: string,
  contents: Buffer,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(target);
  yield* fs.makeDirectory(directory, { recursive: true });
  const temporaryPath = yield* fs.makeTempFileScoped({
    directory,
    prefix: ".n1-icon-",
    suffix: ".tmp",
  });
  yield* fs.writeFile(temporaryPath, contents);
  yield* fs.rename(temporaryPath, target);
});

export const exportBrandIcons = Effect.fn("exportBrandIcons")(function* (checkOnly: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(import.meta.dirname, "..");
  const mark = yield* fs.readFileString(path.join(root, BRAND_ASSET_PATHS.appIconMarkSvg));
  const variants = yield* Effect.forEach(ICON_VARIANTS, (variant) =>
    renderVariant(root, variant, mark),
  );
  const generated = new Map(variants.flatMap((variant) => [...variant]));
  for (const override of DEVELOPMENT_PUBLIC_ICON_OVERRIDES) {
    const contents = generated.get(override.sourceRelativePath);
    if (!contents) {
      return yield* new IconRenderError({
        asset: override.targetRelativePath,
        cause: new Error(`Missing ${override.sourceRelativePath}.`),
      });
    }
    generated.set(override.targetRelativePath, contents);
  }

  if (checkOnly) {
    const stalePaths: string[] = [];
    for (const [relativePath, contents] of generated) {
      const target = path.join(root, relativePath);
      if (!(yield* fs.exists(target)) || !contents.equals(yield* fs.readFile(target))) {
        stalePaths.push(relativePath);
      }
    }
    if (stalePaths.length > 0) {
      return yield* new IconExportAssetsStaleError({ paths: stalePaths });
    }
    yield* Console.log(`All ${generated.size} generated icon assets are current.`);
    return;
  }

  for (const [relativePath, contents] of generated) {
    yield* writeAtomically(path.join(root, relativePath), contents);
  }
  yield* Console.log(`Updated ${generated.size} generated icon assets.`);
});

export const exportBrandIconsCommand = Command.make(
  "export-brand-icons",
  {
    check: Flag.Boolean("check").pipe(
      Flag.withDescription("Verify generated icon assets without modifying files."),
      Flag.withDefault(false),
    ),
  },
  ({ check }) => exportBrandIcons(check).pipe(Effect.scoped),
).pipe(Command.withDescription("Export development, nightly, and production N1 Code icons."));

if (import.meta.main) {
  Command.run(exportBrandIconsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
