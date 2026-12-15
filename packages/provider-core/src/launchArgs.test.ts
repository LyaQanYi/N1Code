import { assert, describe, it } from "@effect/vitest";

import { parseLaunchArgs } from "./launchArgs.ts";

describe("parseLaunchArgs", () => {
  const reserved = new Set(["-h", "--help", "--port", "--mode"]);

  it("tokenizes valid arguments and rejects unclosed quotes, --, and reserved flags", () => {
    assert.deepEqual(parseLaunchArgs("", { providerLabel: "Demo", reservedFlags: reserved }), {
      ok: true,
      args: [],
    });
    assert.deepEqual(
      parseLaunchArgs("  --locale \"en US\" --tag='v1'  ", {
        providerLabel: "Demo",
        reservedFlags: reserved,
      }),
      { ok: true, args: ["--locale", "en US", "--tag=v1"] },
    );

    const unclosed = parseLaunchArgs('--locale "en', {
      providerLabel: "Demo",
      reservedFlags: reserved,
    });
    assert.deepEqual(unclosed, {
      ok: false,
      message: "Demo launch arguments contain an unclosed quote.",
    });

    const reservedFlag = parseLaunchArgs("--port=9999", {
      providerLabel: "Demo",
      reservedFlags: reserved,
    });
    assert.deepEqual(reservedFlag, {
      ok: false,
      message: "Demo launch argument '--port' is controlled by N1 Code and cannot be overridden.",
    });

    for (const shortForm of ["-hv", "-vh", "-hfoo"]) {
      assert.deepEqual(
        parseLaunchArgs(shortForm, { providerLabel: "Demo", reservedFlags: reserved }),
        {
          ok: false,
          message: "Demo launch argument '-h' is controlled by N1 Code and cannot be overridden.",
        },
      );
    }

    const separator = parseLaunchArgs("-- positional", {
      providerLabel: "Demo",
      reservedFlags: reserved,
    });
    assert.deepEqual(separator, {
      ok: false,
      message: "Demo launch arguments cannot include positional arguments.",
    });
  });

  it("enforces value/boolean flag shapes, short flags, and positionals in strict mode", () => {
    const strictOptions = {
      providerLabel: "StrictCLI",
      reservedFlags: reserved,
      mode: "strict" as const,
      flagsWithValues: new Set(["--log-level"]),
      flagsWithoutValues: new Set(["--debug"]),
      positionalLabel: { singular: "prompt", plural: "prompts" },
    };

    assert.deepEqual(
      parseLaunchArgs('--debug --log-level info --custom-opt "a b"', strictOptions),
      { ok: true, args: ["--debug", "--log-level", "info", "--custom-opt", "a b"] },
    );
    assert.deepEqual(parseLaunchArgs("--log-level", strictOptions), {
      ok: false,
      message: "StrictCLI launch argument '--log-level' requires a value.",
    });
    assert.deepEqual(parseLaunchArgs("-x", strictOptions), {
      ok: false,
      message: "StrictCLI launch argument '-x' is not supported by N1 Code.",
    });
    assert.deepEqual(parseLaunchArgs("hello", strictOptions), {
      ok: false,
      message: "StrictCLI launch arguments cannot include positional prompt 'hello'.",
    });
  });
});
