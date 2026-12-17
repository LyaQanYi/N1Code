import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { build } from "vite-plus/pack";
import { assert, describe, it } from "vite-plus/test";

import desktopConfig from "../vite.config.ts";
import {
  expectedDesktopBridgeApis,
  extractDesktopBridgeApis,
  verifyPreloadBundle,
} from "./verify-preload-bundle.mjs";

const serializeBridgeTree = (node) => {
  if (node === "fn") return "() => undefined";
  const entries = Object.entries(node).map(
    ([key, value]) => `${JSON.stringify(key)}: ${serializeBridgeTree(value)}`,
  );
  return `{ ${entries.join(", ")} }`;
};

const buildPreloadSource = (apis, overrides = {}) => {
  const root = {};
  for (const apiPath of apis) {
    const segments = apiPath.split(".");
    let cursor = root;
    for (let index = 0; index < segments.length - 1; index += 1) {
      const segment = segments[index];
      cursor[segment] ??= {};
      cursor = cursor[segment];
    }
    cursor[segments.at(-1)] = "fn";
  }

  let objectLiteral = serializeBridgeTree(root);
  for (const [key, replacement] of Object.entries(overrides)) {
    objectLiteral = objectLiteral.replace(
      `${JSON.stringify(key)}: () => undefined`,
      `${JSON.stringify(key)}: ${replacement}`,
    );
  }

  return `
    const electron = require("electron");
    electron.contextBridge.exposeInMainWorld("desktopBridge", ${objectLiteral});
  `;
};

const validPreload = buildPreloadSource(expectedDesktopBridgeApis);

describe("desktop preload bundle verifier", () => {
  it("extracts all top-level, nested, and referenced-interface DesktopBridge APIs from contracts", () => {
    assert.isAbove(expectedDesktopBridgeApis.length, 75);
    for (const api of [
      "getClientPlatform",
      "getLocalEnvironmentBootstraps",
      "getPathForFile",
      "pickFolder",
      "getWindowIdentity",
      "transferPane",
      "resetWindowPosition",
      "cliCommand.getState",
      "webLinks.onOpen",
      "appActivation.complete",
      "appleSpeech.transcribe",
      "preview.navigate",
      "preview.annotationVoice.onEvent",
      "preview.pictureInPicture.open",
      "preview.recording.save",
    ]) {
      assert.include(expectedDesktopBridgeApis, api);
    }
  });

  it("extracts nested namespaces, inherited interfaces, and multiline generics while ignoring comments", () => {
    const sample = `
      // interface IgnoredComment { fake: () => void; }
      export interface BaseBridge {
        /** Comment with { braces } and ; semicolons */
        baseCall: () => void;
      }
      export interface NestedBridge {
        action: (input: { readonly a: string; readonly b?: number }) => Promise<void>;
      }
      export interface SampleBridge extends BaseBridge {
        genericCall: <T extends string>(
          items: readonly T[],
          position?: { x: number; y: number },
        ) => Promise<T | null>;
        inlineGroup?: {
          first: () => Promise<void>;
          second(flag: boolean): void;
        };
        nested: NestedBridge;
      }
    `;

    assert.deepEqual(extractDesktopBridgeApis(sample, "SampleBridge"), [
      "baseCall",
      "genericCall",
      "inlineGroup.first",
      "inlineGroup.second",
      "nested.action",
    ]);

    assert.throws(
      () => extractDesktopBridgeApis("export interface Other { a: () => void; }", "DesktopBridge"),
      /Could not find interface DesktopBridge/,
    );
  });

  it("accepts a preload exposing every contract DesktopBridge API", () => {
    assert.doesNotThrow(() => verifyPreloadBundle(validPreload));
  });

  it("rejects a required top-level or nested API whose exposed value is not callable", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(
          buildPreloadSource(expectedDesktopBridgeApis, { getClientPlatform: "undefined" }),
        ),
      /missing executable APIs: getClientPlatform/,
    );

    assert.throws(
      () =>
        verifyPreloadBundle(
          buildPreloadSource(
            expectedDesktopBridgeApis.filter((api) => api !== "preview.recording.save"),
          ),
        ),
      /missing executable APIs: preview\.recording\.save/,
    );
  });

  it("rejects dynamic imports with comments before the opening parenthesis", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(`${validPreload}\nimport /* @vite-ignore */("unsupported-module");`),
      /dynamic import\(\)/,
    );
  });

  it("rejects unsupported require calls with comments before the opening parenthesis", () => {
    assert.throws(
      () => verifyPreloadBundle(`${validPreload}\nrequire /* @__PURE__ */ ("node:fs");`),
      /unsupported sandbox imports: node:fs/,
    );
  });

  it("verifies the real built desktop preload bundle against the full DesktopBridge contract", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n1-desktop-preload-"));
    try {
      assert.ok(Array.isArray(desktopConfig.pack));
      const packConfig = desktopConfig.pack.find(
        (config) => Array.isArray(config.entry) && config.entry.includes("src/preload.ts"),
      );
      assert.ok(packConfig);
      await build({
        ...packConfig,
        config: false,
        cwd: NodePath.join(import.meta.dirname, ".."),
        outDir: directory,
        sourcemap: false,
        logLevel: "silent",
      });
      const source = await NodeFSP.readFile(NodePath.join(directory, "preload.cjs"), "utf8");
      assert.doesNotThrow(() => verifyPreloadBundle(source));
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });
});
