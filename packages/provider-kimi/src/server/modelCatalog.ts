import {
  type CustomModelSetting,
  type ModelCapabilities,
  type ProviderOptionChoice,
  type ProviderOptionDescriptor,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { providerModelsFromSettings } from "@t3tools/provider-core/server/snapshotProbe";
import { createModelCapabilities, getProviderOptionDescriptors } from "@t3tools/shared/model";
import * as Predicate from "effect/Predicate";

import { KIMI_DEFAULT_MODEL } from "../settings.ts";
import {
  kimiRecordArray,
  kimiRecordNonEmptyString,
  kimiRecordNumber,
  kimiRecordObject,
  kimiRecordStringArray,
  parseKimiJsonRecord,
  type KimiModelItem,
} from "./protocol.ts";

export const EMPTY_KIMI_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

const REASONING_EFFORT_ORDER = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

const REASONING_EFFORT_LABELS: Readonly<Record<string, string>> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

const FALLBACK_DEFAULT_KIMI_MODEL: ServerProviderModel = {
  slug: KIMI_DEFAULT_MODEL,
  name: "Default",
  isCustom: false,
  isDefault: true,
  capabilities: EMPTY_KIMI_MODEL_CAPABILITIES,
};

function formatReasoningEffortLabel(effort: string): string {
  const known = REASONING_EFFORT_LABELS[effort.toLowerCase()];
  if (known !== undefined) return known;
  return effort.length > 0 ? effort.charAt(0).toUpperCase() + effort.slice(1) : effort;
}

function sortReasoningEfforts(efforts: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of efforts) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  const rank = (value: string): number => {
    const index = REASONING_EFFORT_ORDER.indexOf(
      value.toLowerCase() as (typeof REASONING_EFFORT_ORDER)[number],
    );
    return index === -1 ? REASONING_EFFORT_ORDER.length : index;
  };
  return unique.toSorted((left, right) => rank(left) - rank(right));
}

function reasoningEffortDescriptor(model: KimiModelItem): ProviderOptionDescriptor | undefined {
  if (!model.support_efforts || model.support_efforts.length === 0) return undefined;
  const efforts = sortReasoningEfforts(model.support_efforts);
  if (efforts.length === 0) return undefined;
  const defaultEffort =
    efforts.find((effort) => effort === model.default_effort) ??
    efforts.find((effort) => effort === "high") ??
    efforts[0];
  return {
    id: "reasoningEffort",
    label: "Reasoning",
    type: "select",
    role: "reasoning",
    ...(defaultEffort !== undefined ? { currentValue: defaultEffort } : {}),
    options: efforts.map(
      (effort): ProviderOptionChoice => ({
        id: effort,
        label: formatReasoningEffortLabel(effort),
        ...(effort === defaultEffort ? { isDefault: true } : {}),
      }),
    ),
  };
}

function thinkingToggleDescriptor(model: KimiModelItem): ProviderOptionDescriptor | undefined {
  const capabilities = model.capabilities;
  if (!capabilities || capabilities.length === 0) return undefined;
  const hasThinking = capabilities.includes("thinking");
  const hasAlwaysThinking = capabilities.includes("always_thinking");
  if (!hasThinking || hasAlwaysThinking) return undefined;
  return {
    id: "thinking",
    label: "Thinking",
    type: "boolean",
    currentValue: true,
  };
}

export function kimiModelCapabilities(model?: KimiModelItem): ModelCapabilities {
  if (model === undefined) return EMPTY_KIMI_MODEL_CAPABILITIES;
  const optionDescriptors = [
    reasoningEffortDescriptor(model),
    thinkingToggleDescriptor(model),
  ].filter(Predicate.isNotUndefined);
  return optionDescriptors.length === 0
    ? EMPTY_KIMI_MODEL_CAPABILITIES
    : createModelCapabilities({ optionDescriptors });
}

/**
 * Converts `GET /api/v1/models` (`data.items[]`) and optional `config.default_model`
 * into N1 `ServerProviderModel[]`.
 *
 * Note: KAP `GET /api/v1/models` returns `item.model` already formatted as the Kimi model
 * alias (e.g. `"kimi-code/k3.1-pro"`), matching `config.default_model` and `agent_config.model`.
 */
export function parseKimiApiModels(
  items: ReadonlyArray<KimiModelItem>,
  defaultModel?: string,
): ReadonlyArray<ServerProviderModel> {
  const normalizedDefault = defaultModel?.trim();
  const seen = new Set<string>();
  const models: ServerProviderModel[] = [];

  for (const item of items) {
    const slug = item.model.trim();
    if (slug.length === 0 || seen.has(slug)) continue;
    seen.add(slug);
    const name = item.display_name?.trim() || slug;
    const aliases = name.toLowerCase() !== slug.toLowerCase() ? [name] : undefined;
    const isDefault = normalizedDefault !== undefined && slug === normalizedDefault;
    models.push({
      slug,
      name,
      ...(aliases !== undefined ? { aliases } : {}),
      isCustom: false,
      ...(isDefault ? { isDefault: true } : {}),
      capabilities: kimiModelCapabilities(item),
    });
  }

  // If config.default_model did not match any entry, mark the first discovered model default.
  if (models.length > 0 && !models.some((model) => model.isDefault === true)) {
    const first = models[0]!;
    models[0] = { ...first, isDefault: true };
  }

  return models;
}

export interface KimiProviderListParsed {
  readonly items: ReadonlyArray<KimiModelItem>;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly contextWindowBySlug: ReadonlyMap<string, number>;
  readonly hasProviders: boolean;
}

/**
 * Fallback parser for `kimi provider list --json` output.
 * Format: `{ providers: { ... }, models: { "<alias>": { provider, model, maxContextSize, capabilities, displayName, supportEfforts, defaultEffort } } }`.
 */
export function parseKimiProviderListJson(
  stdout: string,
  defaultModel?: string,
): KimiProviderListParsed | undefined {
  const root = parseKimiJsonRecord(stdout.trim());
  if (root === undefined) return undefined;

  const providersObj = kimiRecordObject(root, "providers");
  const modelsObj = kimiRecordObject(root, "models");
  if (providersObj === undefined && modelsObj === undefined) return undefined;

  const hasProviders = providersObj !== undefined && Object.keys(providersObj).length > 0;
  const items: KimiModelItem[] = [];

  if (modelsObj !== undefined) {
    for (const [aliasKey, rawEntry] of Object.entries(modelsObj)) {
      const slug = aliasKey.trim();
      if (slug.length === 0 || !Predicate.isObject(rawEntry) || Array.isArray(rawEntry)) continue;
      const provider = kimiRecordNonEmptyString(rawEntry, "provider") ?? "kimi";
      const maxContextSize =
        kimiRecordNumber(rawEntry, "maxContextSize") ??
        kimiRecordNumber(rawEntry, "max_context_size");
      if (maxContextSize === undefined || maxContextSize < 1) continue;
      const displayName =
        kimiRecordNonEmptyString(rawEntry, "displayName") ??
        kimiRecordNonEmptyString(rawEntry, "display_name");
      const capabilities = kimiRecordStringArray(rawEntry, "capabilities");
      const supportEfforts =
        kimiRecordStringArray(rawEntry, "supportEfforts") ??
        kimiRecordStringArray(rawEntry, "support_efforts");
      const defaultEffort =
        kimiRecordNonEmptyString(rawEntry, "defaultEffort") ??
        kimiRecordNonEmptyString(rawEntry, "default_effort");
      items.push({
        provider,
        model: slug,
        max_context_size: maxContextSize,
        ...(displayName !== undefined ? { display_name: displayName } : {}),
        ...(capabilities !== undefined ? { capabilities } : {}),
        ...(supportEfforts !== undefined ? { support_efforts: supportEfforts } : {}),
        ...(defaultEffort !== undefined ? { default_effort: defaultEffort } : {}),
      });
    }
  } else {
    // Forward-compatibility if a future CLI outputs an array under `models`.
    const modelsArr = kimiRecordArray(root, "models");
    if (modelsArr !== undefined) {
      for (const rawEntry of modelsArr) {
        if (!Predicate.isObject(rawEntry) || Array.isArray(rawEntry)) continue;
        const model = kimiRecordNonEmptyString(rawEntry, "model");
        const provider = kimiRecordNonEmptyString(rawEntry, "provider") ?? "kimi";
        const maxContextSize =
          kimiRecordNumber(rawEntry, "maxContextSize") ??
          kimiRecordNumber(rawEntry, "max_context_size");
        if (model === undefined || maxContextSize === undefined || maxContextSize < 1) continue;
        const displayName =
          kimiRecordNonEmptyString(rawEntry, "displayName") ??
          kimiRecordNonEmptyString(rawEntry, "display_name");
        const capabilities = kimiRecordStringArray(rawEntry, "capabilities");
        const supportEfforts =
          kimiRecordStringArray(rawEntry, "supportEfforts") ??
          kimiRecordStringArray(rawEntry, "support_efforts");
        const defaultEffort =
          kimiRecordNonEmptyString(rawEntry, "defaultEffort") ??
          kimiRecordNonEmptyString(rawEntry, "default_effort");
        items.push({
          provider,
          model,
          max_context_size: maxContextSize,
          ...(displayName !== undefined ? { display_name: displayName } : {}),
          ...(capabilities !== undefined ? { capabilities } : {}),
          ...(supportEfforts !== undefined ? { support_efforts: supportEfforts } : {}),
          ...(defaultEffort !== undefined ? { default_effort: defaultEffort } : {}),
        });
      }
    }
  }

  return {
    items,
    models: parseKimiApiModels(items, defaultModel),
    contextWindowBySlug: buildKimiContextWindowMap(items),
    hasProviders,
  };
}

export function kimiModelsFromSettings(
  customModels: ReadonlyArray<CustomModelSetting> | undefined,
  discovered: ReadonlyArray<ServerProviderModel> = [],
): ReadonlyArray<ServerProviderModel> {
  const baseModels = discovered.length > 0 ? discovered : [FALLBACK_DEFAULT_KIMI_MODEL];
  return providerModelsFromSettings(baseModels, customModels ?? [], EMPTY_KIMI_MODEL_CAPABILITIES);
}

/** Builds a lookup map of model slug -> `max_context_size` from `GET /api/v1/models` items. */
export function buildKimiContextWindowMap(
  items: ReadonlyArray<KimiModelItem>,
): ReadonlyMap<string, number> {
  const map = new Map<string, number>();
  for (const item of items) {
    const slug = item.model.trim();
    if (slug.length > 0 && Number.isFinite(item.max_context_size) && item.max_context_size > 0) {
      map.set(slug, item.max_context_size);
    }
  }
  return map;
}

/** Looks up `max_context_size` for a Kimi model slug from raw items or a precomputed map. */
export function lookupKimiModelMaxContextSize(
  source: ReadonlyArray<KimiModelItem> | ReadonlyMap<string, number>,
  modelSlug: string | undefined,
): number | undefined {
  const normalized = modelSlug?.trim();
  if (!normalized) return undefined;
  if (source instanceof Map) {
    return source.get(normalized);
  }
  for (const item of source as ReadonlyArray<KimiModelItem>) {
    if (item.model.trim() === normalized) {
      return Number.isFinite(item.max_context_size) && item.max_context_size > 0
        ? item.max_context_size
        : undefined;
    }
  }
  return undefined;
}

export function resolveKimiReasoningEffort(
  capabilities: ModelCapabilities | null | undefined,
  effort: string | undefined,
): string | undefined {
  const trimmed = effort?.trim();
  if (!capabilities) return trimmed || undefined;
  const descriptor = getProviderOptionDescriptors({
    caps: capabilities,
    selections: trimmed ? [{ id: "reasoningEffort", value: trimmed }] : undefined,
  }).find((candidate) => candidate.id === "reasoningEffort");
  if (descriptor?.type !== "select") return undefined;
  return descriptor.options.find((option) => option.id === descriptor.currentValue)?.id;
}

/**
 * Resolves the KAP `agent_config.thinking` string value from N1 model selection options.
 * - If `thinking` boolean option is explicitly `false` -> `"off"`
 * - Else if a supported `reasoningEffort` is selected -> that effort string (e.g. `"low"`, `"high"`, `"max"`)
 * - Else if `thinking` boolean option is explicitly `true` -> `"on"`
 */
export function resolveKimiThinkingOption(
  capabilities: ModelCapabilities | null | undefined,
  options: {
    readonly reasoningEffort?: string | undefined;
    readonly thinking?: boolean | undefined;
  },
): string | undefined {
  if (options.thinking === false) {
    return "off";
  }
  const effort = resolveKimiReasoningEffort(capabilities, options.reasoningEffort);
  if (effort !== undefined) {
    return effort;
  }
  if (options.thinking === true) {
    return "on";
  }
  return undefined;
}
