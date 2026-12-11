import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionSelection,
  type ServerProviderModel,
} from "@n1code/contracts";
import { createModelCapabilities } from "@n1code/shared/model";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import {
  ComposerEffortColumn,
  ComposerPickerFooter,
  describeComposerEffort,
  isUltracodeEnabled,
} from "./ComposerModelEffort";
import type { TraitsSelectionInput } from "./TraitsPicker";

// Shaped like Devin over ACP: its session mode comes first, and its reasoning id is its own.
const models: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "fusion",
    name: "Fusion (Claude Opus 5.5 Medium + SWE-2 High)",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: "mode",
          label: "Session Mode",
          type: "select",
          currentValue: "bypass",
          options: [
            { id: "code", label: "Code" },
            { id: "plan", label: "Plan" },
            { id: "bypass", label: "Bypass Permissions" },
          ],
        },
        {
          id: "thought_level",
          label: "Thinking",
          type: "select",
          role: "reasoning",
          currentValue: "medium",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
        {
          id: "speed",
          label: "Speed",
          type: "select",
          currentValue: "standard",
          options: [
            { id: "standard", label: "Standard" },
            { id: "fast", label: "Fast" },
          ],
        },
        { id: "auto_approve", label: "Auto-approve tools", type: "boolean", currentValue: false },
      ],
    }),
  },
];

function traitsInput(
  modelOptions: ReadonlyArray<ProviderOptionSelection>,
  onModelOptionsChange: (next: ReadonlyArray<ProviderOptionSelection> | undefined) => void,
): TraitsSelectionInput {
  return {
    provider: ProviderDriverKind.make("acpRegistry"),
    instanceId: ProviderInstanceId.make("devin"),
    models,
    model: "fusion",
    modelOptions,
    onModelOptionsChange,
  };
}

function Column() {
  const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>([]);
  const traits = traitsInput(options, (next) => setOptions(next ?? []));
  return (
    <>
      <div data-model-picker-effort>
        <ComposerEffortColumn traits={traits} />
      </div>
      <p role="status">{describeComposerEffort(traits, "bars", "sm").suffix}</p>
    </>
  );
}

it("draws an agent's reasoning as bars and keeps its mode out of the levels", async () => {
  await using screen = await render(<Column />, { router: false }); // no routes involved
  const status = screen.getByRole("status");
  expect(status.element().querySelector("[data-composer-effort-glyph]")).not.toBeNull();
  await expect.element(status).toHaveTextContent("");

  const levels = screen.getByRole("radiogroup", { name: "Thinking" });
  await expect.element(levels.getByRole("radio")).toHaveLength(3);
  await expect.element(screen.getByRole("radio", { name: "Plan" })).not.toBeInTheDocument();

  // Up and Down walk from the levels through the option rows without opening their menus.
  await userEvent.tab();
  await expect.element(screen.getByRole("radio", { name: "Medium" })).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
  const speed = screen.getByRole("button", { name: "Speed: Standard" });
  await expect.element(speed).toHaveFocus();
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(page.getByRole("menuitemradio", { name: "Standard" })).toHaveFocus();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
  await expect.element(speed).toHaveFocus();

  await userEvent.click(screen.getByText("Auto-approve tools"));
  await expect
    .element(screen.getByRole("switch", { name: "Auto-approve tools" }))
    .toHaveAttribute("aria-checked", "true");

  await userEvent.click(screen.getByRole("button", { name: "Session Mode: Bypass Permissions" }));
  await userEvent.click(page.getByRole("menuitemradio", { name: "Plan" }));
  await expect
    .element(screen.getByRole("button", { name: "Session Mode: Plan" }))
    .toBeInTheDocument();
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
});

const claudeModels: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "claude-opus-4-6",
    name: "Claude Opus 4.6",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          currentValue: "high",
          options: [
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra High" },
          ],
        },
        { id: "ultracode", label: "Ultracode", type: "boolean", currentValue: false },
      ],
    }),
  },
];

function UltracodeFooterHarness(props: {
  initialOptions?: ReadonlyArray<ProviderOptionSelection>;
  initialReason?: string;
}) {
  const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>(
    props.initialOptions ?? [],
  );
  const [reason, setReason] = useState<string | undefined>(props.initialReason);
  const traits: TraitsSelectionInput = {
    provider: ProviderDriverKind.make("claudeAgent"),
    instanceId: ProviderInstanceId.make("claudeAgent"),
    models: claudeModels,
    model: "claude-opus-4-6",
    modelOptions: options,
    onModelOptionsChange: (next) => setOptions(next ?? []),
  };
  return (
    <>
      <button type="button" onClick={() => setReason(undefined)}>
        Unlock Ultracode
      </button>
      <ComposerPickerFooter
        traits={traits}
        runtimeMode="full-access"
        runtimeModeOptions={[]}
        onRuntimeModeChange={() => {}}
        ultracodeDisabledReason={reason}
      />
      <p role="status">{isUltracodeEnabled(traits) ? "ultracode-on" : "ultracode-off"}</p>
    </>
  );
}

it("blocks enabling Ultracode while Orchestrate mode is active, but still allows turning it off", async () => {
  await using screen = await render(
    <UltracodeFooterHarness initialReason="Switch to Solo first to enable Ultracode." />,
    { router: false },
  );
  const ultracodeButton = screen.getByRole("button", { name: "Ultracode" });
  const status = screen.getByRole("status");

  await expect.element(ultracodeButton).toHaveAttribute("aria-pressed", "false");
  await expect.element(ultracodeButton).toHaveAttribute("aria-disabled", "true");
  await expect.element(status).toHaveTextContent("ultracode-off");

  await userEvent.click(ultracodeButton, { force: true });
  await expect.element(ultracodeButton).toHaveAttribute("aria-pressed", "false");
  await expect.element(status).toHaveTextContent("ultracode-off");

  await userEvent.click(screen.getByRole("button", { name: "Unlock Ultracode" }));
  await expect.element(ultracodeButton).not.toHaveAttribute("aria-disabled", "true");

  await userEvent.click(ultracodeButton);
  await expect.element(ultracodeButton).toHaveAttribute("aria-pressed", "true");
  await expect.element(status).toHaveTextContent("ultracode-on");
});

it("still allows turning off Ultracode if it was already on when Orchestrate lock applies", async () => {
  await using screen = await render(
    <UltracodeFooterHarness
      initialOptions={[{ id: "ultracode", value: true }]}
      initialReason="Switch to Solo first to enable Ultracode."
    />,
    { router: false },
  );
  const ultracodeButton = screen.getByRole("button", { name: "Ultracode" });
  const status = screen.getByRole("status");

  await expect.element(ultracodeButton).toHaveAttribute("aria-pressed", "true");
  await expect.element(ultracodeButton).not.toHaveAttribute("aria-disabled", "true");
  await expect.element(status).toHaveTextContent("ultracode-on");

  await userEvent.click(ultracodeButton);
  await expect.element(ultracodeButton).toHaveAttribute("aria-pressed", "false");
  await expect.element(ultracodeButton).toHaveAttribute("aria-disabled", "true");
  await expect.element(status).toHaveTextContent("ultracode-off");
});
