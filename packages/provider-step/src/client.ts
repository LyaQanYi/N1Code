import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import {
  STEP_API_KEY_ENV_VAR,
  STEP_BASE_URL_ENV_VAR,
  STEP_CODING_AGENT_DIR_ENV_VAR,
  StepSettings,
} from "./settings.ts";

export const stepClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("step"),
  label: "Step Code",
  modelFamilies: ["step/", "step-"],
  acpRegistryAgentIds: ["step", "stepcode", "step-code"],
  settingsSchema: StepSettings,
  environmentFields: [
    {
      name: STEP_API_KEY_ENV_VAR,
      label: "Step API Key",
      description:
        "Optional. Uses a StepFun Platform API key for usage-based billing instead of the local `step login` OAuth session.",
      placeholder: "Paste Step API key",
      sensitive: true,
    },
    {
      name: STEP_BASE_URL_ENV_VAR,
      label: "Step API Base URL",
      description: "Optional. Overrides the Step provider API endpoint URL.",
      placeholder: "https://api.stepfun.com/step_plan",
    },
    {
      name: STEP_CODING_AGENT_DIR_ENV_VAR,
      label: "Step Agent Directory",
      description:
        "Optional. Overrides the Step Code agent directory (default `~/.stepcode/agent`).",
      placeholder: "~/.stepcode/agent",
    },
  ],
  icon: {
    // Official StepCode circular staircase brand mark (5 squares punched out of a solid circle).
    viewBox: "0 0 24 24",
    fill: { light: "#111111", dark: "#F5F5F5" },
    paths: [
      {
        d: "M12 0.5A11.5 11.5 0 1 0 12 23.5A11.5 11.5 0 1 0 12 0.5ZM9.9 4.9H14.1V9.1H9.9ZM14.9 4.9H19.1V9.1H14.9ZM9.9 9.9H14.1V14.1H9.9ZM4.9 14.9H9.1V19.1H4.9ZM9.9 14.9H14.1V19.1H9.9Z",
        fillRule: "evenodd",
      },
    ],
  },
});
