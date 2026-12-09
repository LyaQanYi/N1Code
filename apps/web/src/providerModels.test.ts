import {
  ProviderDriverKind,
  type ModelCapabilities,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  getProviderModelCapabilities,
  hasRuntimeModelCatalog,
  isRuntimeModelDefaultAlias,
} from "./providerModels";

const PROVIDER = ProviderDriverKind.make("claudeAgent");

function capabilities(id: string): ModelCapabilities {
  return {
    optionDescriptors: [{ id, label: id, type: "boolean" }],
  };
}

function model(input: {
  slug: string;
  capabilities: ModelCapabilities;
  aliases?: ReadonlyArray<string>;
  isCustom?: boolean;
}): ServerProviderModel {
  return {
    slug: input.slug,
    name: input.slug,
    ...(input.aliases ? { aliases: [...input.aliases] } : {}),
    isCustom: input.isCustom ?? false,
    capabilities: input.capabilities,
  };
}

describe("getProviderModelCapabilities", () => {
  it("resolves model-declared aliases", () => {
    const aliasCapabilities = capabilities("aliased-option");
    const models = [
      model({
        slug: "synthetic-model",
        aliases: ["Legacy-Synthetic-Model"],
        capabilities: aliasCapabilities,
      }),
    ];

    expect(getProviderModelCapabilities(models, "legacy-synthetic-model", PROVIDER)).toEqual(
      aliasCapabilities,
    );
  });
});

describe("kimi runtime model catalog helpers", () => {
  const kimi = ProviderDriverKind.make("kimi");

  it("treats kimi as a runtime model catalog with 'default' as its default alias", () => {
    expect(hasRuntimeModelCatalog(kimi)).toBe(true);
    expect(isRuntimeModelDefaultAlias(kimi, "default")).toBe(true);
    expect(isRuntimeModelDefaultAlias(kimi, "kimi-code/k3.1-pro")).toBe(false);
  });
});

describe("codebuddy runtime model catalog helpers", () => {
  const codebuddy = ProviderDriverKind.make("codebuddy");

  it("treats codebuddy as a runtime model catalog with auto default model slug", () => {
    expect(hasRuntimeModelCatalog(codebuddy)).toBe(true);
    expect(isRuntimeModelDefaultAlias(codebuddy, "glm-5.1")).toBe(false);
  });
});

describe("step runtime model catalog helpers", () => {
  const step = ProviderDriverKind.make("step");

  it("treats step as a runtime model catalog with concrete default model slug", () => {
    expect(hasRuntimeModelCatalog(step)).toBe(true);
    expect(isRuntimeModelDefaultAlias(step, "step/step-5")).toBe(false);
  });
});

describe("zcode runtime model catalog helpers", () => {
  const zcode = ProviderDriverKind.make("zcode");

  it("treats zcode as a runtime model catalog with concrete default model slug", () => {
    expect(hasRuntimeModelCatalog(zcode)).toBe(true);
    expect(isRuntimeModelDefaultAlias(zcode, "GLM-5.4")).toBe(false);
  });
});
