import {
  type ModelCapabilities,
  type ProviderOptionChoice,
  type ProviderOptionDescriptor,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Predicate from "effect/Predicate";

const STEP_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type StepThinkingLevel = (typeof STEP_THINKING_LEVELS)[number];

export function isStepThinkingLevel(value: string): value is StepThinkingLevel {
  return STEP_THINKING_LEVELS.some((level) => level === value);
}

const STEP_THINKING_LEVEL_LABELS: Record<StepThinkingLevel, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

export const EMPTY_STEP_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

export function stepModelCapabilities(
  model: unknown,
  defaultThinkingLevel: unknown,
): ModelCapabilities {
  const optionDescriptors = [thinkingDescriptor(model, defaultThinkingLevel)].filter(
    Predicate.isNotUndefined,
  );
  return optionDescriptors.length === 0
    ? EMPTY_STEP_MODEL_CAPABILITIES
    : createModelCapabilities({ optionDescriptors });
}

function thinkingDescriptor(
  model: unknown,
  defaultThinkingLevel: unknown,
): ProviderOptionDescriptor | undefined {
  const levels = supportedStepThinkingLevelsFromModel(model);
  if (levels.length === 0) return undefined;
  const defaultLevel = clampStepThinkingLevel(defaultThinkingLevel, levels);
  return {
    id: "thinking",
    label: "Thinking",
    type: "select",
    options: levels.map(
      (level): ProviderOptionChoice => ({
        id: level,
        label: STEP_THINKING_LEVEL_LABELS[level],
        ...(level === defaultLevel ? { isDefault: true } : {}),
      }),
    ),
  };
}

export function clampStepThinkingLevel(
  input: unknown,
  availableLevels: ReadonlyArray<StepThinkingLevel>,
): StepThinkingLevel | undefined {
  if (availableLevels.length === 0) return undefined;
  if (typeof input !== "string") return availableLevels[availableLevels.length - 1];
  const requestedIndex = STEP_THINKING_LEVELS.findIndex((level) => level === input);
  if (requestedIndex === -1) return availableLevels[availableLevels.length - 1];
  const exact = availableLevels.find((level) => level === input);
  if (exact !== undefined) return exact;
  for (let index = requestedIndex + 1; index < STEP_THINKING_LEVELS.length; index += 1) {
    const higher = availableLevels.find((level) => level === STEP_THINKING_LEVELS[index]);
    if (higher !== undefined) return higher;
  }
  for (let index = requestedIndex - 1; index >= 0; index -= 1) {
    const lower = availableLevels.find((level) => level === STEP_THINKING_LEVELS[index]);
    if (lower !== undefined) return lower;
  }
  return availableLevels[0];
}

export function supportedStepThinkingLevelsFromModel(
  model: unknown,
): ReadonlyArray<StepThinkingLevel> {
  if (recordField(model, "reasoning") !== true) return [];
  const thinkingLevelMap = thinkingLevelMapFromModel(model);
  return STEP_THINKING_LEVELS.filter((level) => {
    const mapped = thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

function thinkingLevelMapFromModel(model: unknown): Record<string, unknown> | undefined {
  const value = recordField(model, "thinkingLevelMap");
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function recordField(input: unknown, key: string): unknown {
  return Predicate.isObject(input) ? input[key] : undefined;
}
