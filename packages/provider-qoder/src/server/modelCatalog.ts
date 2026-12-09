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

import { QODER_DEFAULT_MODEL } from "../settings.ts";
import type { QoderModelInfo } from "./protocol.ts";

export const EMPTY_QODER_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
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
  "ultracode",
] as const;

const REASONING_EFFORT_LABELS: Readonly<Record<string, string>> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  auto: "Auto",
  ultracode: "Ultracode",
};

const CORE_LIST_MODEL_SLUGS: Readonly<Record<string, string>> = {
  auto: "auto",
  ultimate: "ultimate",
  fast: "fast",
  efficient: "efficient",
};

const FALLBACK_DEFAULT_QODER_MODEL: ServerProviderModel = {
  slug: QODER_DEFAULT_MODEL,
  name: "Auto",
  isCustom: false,
  isDefault: true,
  capabilities: EMPTY_QODER_MODEL_CAPABILITIES,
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

export function formatQoderContextWindowLabel(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : Number(millions.toFixed(1))}M`;
  }
  if (tokens >= 1_000) {
    const thousands = tokens / 1_000;
    return `${Number.isInteger(thousands) ? thousands : Number(thousands.toFixed(1))}K`;
  }
  return String(tokens);
}

function reasoningEffortDescriptor(model: QoderModelInfo): ProviderOptionDescriptor | undefined {
  if (!model.efforts || model.efforts.length === 0) return undefined;
  const efforts = sortReasoningEfforts(model.efforts);
  if (efforts.length === 0) return undefined;
  const defaultEffort = efforts.find((effort) => effort === model.defaultEffort) ?? efforts[0];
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

function contextWindowDescriptor(model: QoderModelInfo): ProviderOptionDescriptor | undefined {
  if (!model.availableContextWindows || model.availableContextWindows.length <= 1) {
    return undefined;
  }
  const unique = Array.from(
    new Set(
      model.availableContextWindows.filter(
        (tokens) => Number.isFinite(tokens) && tokens > 0,
      ),
    ),
  ).toSorted((left, right) => left - right);
  if (unique.length <= 1) return undefined;
  const defaultWindow =
    unique.find((tokens) => tokens === model.defaultContextWindow) ?? unique[0];
  return {
    id: "contextWindow",
    label: "Context Window",
    type: "select",
    ...(defaultWindow !== undefined ? { currentValue: String(defaultWindow) } : {}),
    options: unique.map(
      (tokens): ProviderOptionChoice => ({
        id: String(tokens),
        label: formatQoderContextWindowLabel(tokens),
        ...(tokens === defaultWindow ? { isDefault: true } : {}),
      }),
    ),
  };
}

export function qoderModelCapabilities(model?: QoderModelInfo): ModelCapabilities {
  if (model === undefined) return EMPTY_QODER_MODEL_CAPABILITIES;
  const optionDescriptors = [
    reasoningEffortDescriptor(model),
    contextWindowDescriptor(model),
  ].filter(Predicate.isNotUndefined);
  return optionDescriptors.length === 0
    ? EMPTY_QODER_MODEL_CAPABILITIES
    : createModelCapabilities({ optionDescriptors });
}

export function parseQoderInitializeModels(
  models: ReadonlyArray<QoderModelInfo>,
): ReadonlyArray<ServerProviderModel> {
  const seen = new Set<string>();
  const parsed: ServerProviderModel[] = [];
  for (const model of models) {
    if (model.isEnabled === false) continue;
    const slug = model.value.trim();
    if (slug.length === 0 || seen.has(slug)) continue;
    seen.add(slug);
    const name = model.displayName.trim() || slug;
    const aliases =
      name.toLowerCase() !== slug.toLowerCase() ? [name] : undefined;
    parsed.push({
      slug,
      name,
      ...(aliases !== undefined ? { aliases } : {}),
      isCustom: false,
      ...(model.isDefault === true ? { isDefault: true } : {}),
      capabilities: qoderModelCapabilities(model),
    });
  }
  return parsed;
}

function stripAnsiCodes(input: string): string {
  return input.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "");
}

/**
 * Fallback parser for `<qodercli> --list-models` plain text output (`MODEL\nAuto\nUltimate\n...`).
 */
export function parseQoderListModelsOutput(stdout: string): ReadonlyArray<ServerProviderModel> {
  const cleaned = stripAnsiCodes(stdout);
  const seen = new Set<string>();
  const models: ServerProviderModel[] = [];

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    // Skip table headers and dividers.
    if (/^(?:MODEL|NAME)\b/i.test(trimmed) || /^[-=─━]+$/.test(trimmed)) continue;
    // First whitespace-delimited column is the model name.
    const token = trimmed.split(/\s{2,}|\t/)[0]?.trim() ?? "";
    if (token.length === 0 || /\s/.test(token)) continue;

    const coreSlug = CORE_LIST_MODEL_SLUGS[token.toLowerCase()];
    const slug = coreSlug ?? token;
    if (seen.has(slug)) continue;
    seen.add(slug);

    const aliases = token.toLowerCase() !== slug.toLowerCase() ? [token] : undefined;
    models.push({
      slug,
      name: token,
      ...(aliases !== undefined ? { aliases } : {}),
      isCustom: false,
      ...(slug === QODER_DEFAULT_MODEL ? { isDefault: true } : {}),
      capabilities: EMPTY_QODER_MODEL_CAPABILITIES,
    });
  }
  return models;
}

export function qoderModelsFromSettings(
  customModels: ReadonlyArray<CustomModelSetting> | undefined,
  discovered: ReadonlyArray<ServerProviderModel> = [],
): ReadonlyArray<ServerProviderModel> {
  const baseModels =
    discovered.length > 0 ? discovered : [FALLBACK_DEFAULT_QODER_MODEL];
  return providerModelsFromSettings(
    baseModels,
    customModels ?? [],
    EMPTY_QODER_MODEL_CAPABILITIES,
  );
}

export function resolveQoderReasoningEffort(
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

export function resolveQoderContextWindow(
  capabilities: ModelCapabilities | null | undefined,
  contextWindow: string | number | undefined,
): number | undefined {
  const raw =
    typeof contextWindow === "number"
      ? String(contextWindow)
      : contextWindow?.trim();
  if (!capabilities) {
    if (!raw) return undefined;
    const numeric = Number(raw);
    return Number.isFinite(numeric) && numeric > 0 ? numeric : undefined;
  }
  const descriptor = getProviderOptionDescriptors({
    caps: capabilities,
    selections: raw ? [{ id: "contextWindow", value: raw }] : undefined,
  }).find((candidate) => candidate.id === "contextWindow");
  if (descriptor?.type !== "select") return undefined;
  const matched = descriptor.options.find((option) => option.id === descriptor.currentValue)?.id;
  if (matched === undefined) return undefined;
  const numeric = Number(matched);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : undefined;
}
