import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { resolveCodebuddyLaunchArgs } from "../settings.ts";
import {
  buildCodebuddyAcpArgs,
  codebuddyModeValue,
  stripCodebuddyStdoutNoise,
} from "./acpSupport.ts";
import { codebuddyContinuationIdentity } from "./driver.ts";
import {
  parseCodebuddyAcpCommandsAndSkills,
  parseCodebuddyAcpModels,
  resolveCodebuddyAuth,
} from "./status.ts";

describe("provider-codebuddy settings, ACP support, and status parsing", () => {
  it("validates launch args and blocks reserved ACP/serve flags", () => {
    expect(resolveCodebuddyLaunchArgs("")).toEqual({ ok: true, args: [] });
    expect(resolveCodebuddyLaunchArgs("--verbose --max-turns 8")).toEqual({
      ok: true,
      args: ["--verbose", "--max-turns", "8"],
    });
    expect(resolveCodebuddyLaunchArgs("--acp").ok).toBe(false);
    expect(resolveCodebuddyLaunchArgs("--serve").ok).toBe(false);
    expect(resolveCodebuddyLaunchArgs("-- positional").ok).toBe(false);
  });

  it("maps runtimeMode and plan interactionMode to CodeBuddy mode values", () => {
    expect(codebuddyModeValue({ runtimeMode: "approval-required" })).toBe("default");
    expect(codebuddyModeValue({ runtimeMode: "auto-accept-edits" })).toBe("acceptEdits");
    expect(codebuddyModeValue({ runtimeMode: "auto" })).toBe("auto");
    expect(codebuddyModeValue({ runtimeMode: "full-access" })).toBe("bypassPermissions");
    expect(
      codebuddyModeValue({ runtimeMode: "full-access", interactionMode: "plan" }),
    ).toBe("plan");
  });

  it("builds distinct ACP args for standalone CodeBuddy vs WorkBuddy lite-wb bundle", () => {
    expect(buildCodebuddyAcpArgs({ isWorkbuddyLiteBundle: false }, ["--verbose"])).toEqual([
      "--acp",
      "--acp-transport",
      "stdio",
      "--verbose",
    ]);
    expect(buildCodebuddyAcpArgs({ isWorkbuddyLiteBundle: true }, [])).toEqual([
      "--serve",
      "--acp",
      "--acp-transport",
      "stdio",
      "--port",
      "0",
      "--auth",
      "none",
    ]);
  });

  it.effect("strips non-JSON banner lines while preserving JSON-RPC stdout frames", () =>
    Effect.gen(function* () {
      const encoder = new TextEncoder();
      const raw = Stream.make(
        encoder.encode(
          "\n  CodeBuddy Code HTTP Server\n\n  Endpoint  http://127.0.0.1:65325\n\n{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n",
        ),
      );
      const chunks = yield* stripCodebuddyStdoutNoise(raw).pipe(
        Stream.decodeText(),
        Stream.runCollect,
      );
      expect([...chunks].join("")).toBe('{"jsonrpc":"2.0","id":1,"result":{}}\n');
    }),
  );

  it("parses CodeBuddy ACP models, per-model effort options, commands, and skills", () => {
    const models = parseCodebuddyAcpModels({
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "auto",
          options: [
            { value: "auto", name: "Auto" },
            { value: "glm-5.1", name: "GLM-5.1" },
          ],
        },
        {
          id: "thought_level",
          name: "Deep Thinking",
          category: "thought_level",
          type: "select",
          currentValue: "enabled",
          options: [
            { value: "disabled", name: "Off" },
            { value: "high", name: "High" },
            { value: "enabled", name: "On (default)" },
          ],
        },
      ],
      models: {
        currentModelId: "auto",
        availableModels: [
          {
            modelId: "glm-5.1",
            name: "GLM-5.1",
            _meta: {
              effortOptions: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            },
          } as never,
        ],
      },
    });
    expect(models.map((m) => m.slug)).toEqual(["auto", "glm-5.1"]);
    expect(models[0]?.isDefault).toBe(true);
    expect(models[1]?.capabilities?.optionDescriptors?.[0]?.id).toBe("reasoningEffort");

    const { slashCommands, skills } = parseCodebuddyAcpCommandsAndSkills([
      { name: "review", description: "Review changes" },
      { name: "theme", description: "TUI only" },
      { name: "skill-demo", description: "[Skill] Demo skill" },
    ]);
    expect(slashCommands.map((c) => c.name)).toEqual(["compact", "review"]);
    expect(skills).toHaveLength(1);
    expect(skills[0]?.name).toBe("skill-demo");
  });

  it("resolves auth state and isolates continuation identity by config directory", () => {
    expect(resolveCodebuddyAuth({ CODEBUDDY_API_KEY: "sk-test" }, 0)).toEqual({
      status: "authenticated",
      type: "apiKey",
      label: "CodeBuddy API key",
    });
    expect(resolveCodebuddyAuth({}, 5)).toEqual({
      status: "authenticated",
      type: "oauth",
      label: "CodeBuddy account",
    });
    expect(codebuddyContinuationIdentity({ configDir: "/tmp/.workbuddy" })).toEqual({
      driverKind: "codebuddy",
      continuationKey: "codebuddy:config:/tmp/.workbuddy",
    });
  });
});
