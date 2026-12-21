import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@n1code/contracts";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import * as Effect from "effect/Effect";

import type * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import { acpRequestPromptFailure, makeAcpConfigModelSelectionApplier } from "./flavorHelpers.ts";

describe("flavorHelpers", () => {
  it("translates AcpRequestError details in acpRequestPromptFailure", () => {
    const rpcError = new EffectAcpErrors.AcpRequestError({
      code: -32001,
      errorMessage: "Quota exceeded",
      method: "session/prompt",
    });
    const failure = acpRequestPromptFailure(rpcError);
    assert.equal(failure.class, "provider_error");
    assert.equal(failure.message, "Quota exceeded");
    assert.equal(failure.code, "-32001");

    const generic = acpRequestPromptFailure(new Error("boom"));
    assert.equal(generic.class, "provider_error");
    assert.equal(generic.code, undefined);
  });

  it.effect(
    "applies model and reasoning effort config options, skips default sentinel, and tolerates rejected effort",
    () =>
      Effect.gen(function* () {
        const calls: Array<{ id: string; value: string | boolean; allowUnlisted?: boolean }> = [];
        let configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
          {
            type: "select",
            id: "model",
            name: "Model",
            category: "model",
            currentValue: "m-1",
            options: [
              { value: "m-1", name: "M1" },
              { value: "m-2", name: "M2" },
            ],
          },
          {
            type: "select",
            id: "thought_level",
            name: "Thought",
            category: "thought_level",
            currentValue: "low",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        ];

        let rejectEffort = false;
        const runtime = {
          getConfigOptions: Effect.sync(() => configOptions),
          setConfigOption: (
            id: string,
            value: string | boolean,
            opts?: { readonly allowUnlistedValue?: boolean },
          ) => {
            calls.push({
              id,
              value,
              ...(opts?.allowUnlistedValue === undefined
                ? {}
                : { allowUnlisted: opts.allowUnlistedValue }),
            });
            if (id === "thought_level" && rejectEffort) {
              return Effect.fail(
                new EffectAcpErrors.AcpRequestError({
                  code: -32602,
                  errorMessage: "Unsupported effort",
                  method: "session/set_config_option",
                }),
              );
            }
            configOptions = configOptions.map((opt) =>
              opt.id === id && opt.type === "select"
                ? { ...opt, currentValue: String(value) }
                : opt,
            );
            return Effect.succeed({ configOptions: [...configOptions] });
          },
        } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];

        const startResult = {} as AcpSessionRuntime.AcpSessionRuntimeStartResult;
        const apply = makeAcpConfigModelSelectionApplier({
          providerLabel: "DemoACP",
          modelConfigId: "model",
          effortConfigId: "thought_level",
          defaultModel: "auto",
        });

        // Default sentinel leaves current model untouched.
        const defaultApplied = yield* apply({
          runtime,
          startResult,
          modelSelection: {
            instanceId: ProviderInstanceId.make("demo"),
            model: "auto",
          },
        });
        assert.equal(defaultApplied, "m-1");
        assert.deepEqual(calls, []);

        // Switching model + supported effort writes both.
        const switched = yield* apply({
          runtime,
          startResult,
          modelSelection: {
            instanceId: ProviderInstanceId.make("demo"),
            model: "m-2",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
        });
        assert.equal(switched, "m-2");
        assert.deepEqual(calls, [
          { id: "model", value: "m-2", allowUnlisted: true },
          { id: "thought_level", value: "high" },
        ]);

        // Unlisted effort is skipped; rejected effort logs warning without failing turn.
        rejectEffort = true;
        calls.length = 0;
        const afterReject = yield* apply({
          runtime,
          startResult,
          modelSelection: {
            instanceId: ProviderInstanceId.make("demo"),
            model: "m-2",
            options: [{ id: "reasoningEffort", value: "low" }],
          },
        });
        assert.equal(afterReject, "m-2");
        assert.deepEqual(calls, [{ id: "thought_level", value: "low" }]);
      }),
  );
});
