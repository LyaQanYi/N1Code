import { describe, expect, it } from "@effect/vitest";
import * as Result from "effect/Result";

import { resolveStepLaunchArgs } from "../settings.ts";
import {
  parseStepCompactCommand,
  parseStepDiscoveredCommands,
  withStepBuiltinSlashCommands,
} from "./commands.ts";
import {
  clampStepThinkingLevel,
  stepModelCapabilities,
  supportedStepThinkingLevelsFromModel,
} from "./modelCapabilities.ts";
import { makeStepJsonlFramer, resolveStepModelSlug } from "./rpc.ts";
import { parseStepAuthCheckOutput, parseStepDiscoveredModels } from "./status.ts";

describe("provider-step settings, capabilities, commands, and status parsing", () => {
  it("validates Step Code launch arguments and blocks reserved flags", () => {
    expect(resolveStepLaunchArgs("")).toEqual({ ok: true, args: [] });
    expect(resolveStepLaunchArgs("--verbose --no-context-files")).toEqual({
      ok: true,
      args: ["--verbose", "--no-context-files"],
    });
    expect(resolveStepLaunchArgs("--mode json").ok).toBe(false);
    expect(resolveStepLaunchArgs("--print").ok).toBe(false);
    expect(resolveStepLaunchArgs("-- positional").ok).toBe(false);
  });

  it("extracts thinking levels respecting thinkingLevelMap null exclusions", () => {
    const step5 = {
      id: "step-5",
      provider: "step",
      reasoning: true,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "xhigh",
        max: "max",
      },
    };
    expect(supportedStepThinkingLevelsFromModel(step5)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(clampStepThinkingLevel("off", ["low", "medium", "high"])).toBe("low");
    const caps = stepModelCapabilities(step5, "max");
    expect(caps.optionDescriptors).toHaveLength(1);
    expect(caps.optionDescriptors?.[0]?.id).toBe("thinking");
  });

  it("parses discovered models and places step/step-5 first", () => {
    const result = parseStepDiscoveredModels(
      {
        models: [
          { id: "step-3.7-flash", name: "step-3.7-flash", provider: "step", reasoning: true },
          {
            id: "step-5",
            name: "step-5",
            provider: "step",
            reasoning: true,
            thinkingLevelMap: { off: null, minimal: null, low: "low", high: "high", max: "max" },
          },
        ],
      },
      {
        model: { provider: "step", id: "step-5" },
        thinkingLevel: "max",
      },
    );
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) {
      expect(result.success.map((m) => m.slug)).toEqual(["step/step-5", "step/step-3.7-flash"]);
    }
  });

  it("parses auth check JSON output", () => {
    expect(
      parseStepAuthCheckOutput('{"status":"ready","provider":"step","authType":"oauth"}', false),
    ).toEqual({
      status: "authenticated",
      type: "oauth",
      label: "Step account",
    });
    expect(parseStepAuthCheckOutput('{"status":"missing"}', false)).toEqual({
      status: "unauthenticated",
      type: "oauth",
    });
    expect(parseStepAuthCheckOutput("", true)).toEqual({
      status: "authenticated",
      type: "apiKey",
      label: "Step API key",
    });
  });

  it("parses extension slash commands, skills, and /compact", () => {
    const parsed = parseStepDiscoveredCommands({
      commands: [
        { name: "plan", description: "Toggle plan mode", source: "extension" },
        { name: "theme", description: "TUI only", source: "extension" },
        {
          name: "skill:orca-cli",
          description: "Operate Orca worktrees",
          source: "skill",
          sourceInfo: { path: "/tmp/SKILL.md", scope: "global" },
        },
      ],
    });
    expect(parsed.slashCommands).toEqual([{ name: "plan", description: "Toggle plan mode" }]);
    expect(parsed.skills).toHaveLength(1);
    expect(parsed.skills[0]).toMatchObject({
      name: "orca-cli",
      path: "/tmp/SKILL.md",
      scope: "user",
      enabled: true,
    });
    expect(withStepBuiltinSlashCommands(parsed.slashCommands).map((c) => c.name)).toEqual([
      "compact",
      "plan",
    ]);
    expect(parseStepCompactCommand("/compact keep summary brief")).toEqual({
      customInstructions: "keep summary brief",
    });
    expect(parseStepCompactCommand("/compact")).toEqual({});
    expect(parseStepCompactCommand("/compaction")).toBeNull();
  });

  it("frames LF/CRLF JSONL chunks and resolves model slugs", () => {
    const frame = makeStepJsonlFramer();
    expect(frame('{"a":1}\r\n{"b":')).toEqual({ lines: ['{"a":1}'], droppedLengths: [] });
    expect(frame("2}\n")).toEqual({ lines: ['{"b":2}'], droppedLengths: [] });

    expect(resolveStepModelSlug("step/step-5", [])).toEqual({
      provider: "step",
      modelId: "step-5",
    });
    expect(resolveStepModelSlug("step-5", [])).toEqual({
      provider: "step",
      modelId: "step-5",
    });
  });
});
