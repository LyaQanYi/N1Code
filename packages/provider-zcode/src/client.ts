import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import {
  ZCODE_BIGMODEL_API_KEY_ENV_VAR,
  ZCODE_BIGMODEL_USAGE_API_KEY_ENV_VAR,
  ZCODE_DATA_BASE_DIR_ENV_VAR,
  ZCODE_HOME_ENV_VAR,
  ZCODE_ZAI_API_KEY_ENV_VAR,
  ZcodeSettings,
} from "./settings.ts";

export const zcodeClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("zcode"),
  label: "ZCode",
  modelFamilies: ["GLM-", "glm-"],
  acpRegistryAgentIds: ["zcode", "zcode-acp"],
  settingsSchema: ZcodeSettings,
  environmentFields: [
    {
      name: ZCODE_BIGMODEL_USAGE_API_KEY_ENV_VAR,
      label: "BigModel Usage API Key (Quota Only)",
      description:
        "Optional. Used only to query live Coding Plan remaining quota on bigmodel.cn while keeping OAuth browser sign-in enabled.",
      placeholder: "Paste BigModel API key for quota",
      sensitive: true,
    },
    {
      name: ZCODE_BIGMODEL_API_KEY_ENV_VAR,
      label: "BigModel API Key (CN)",
      description:
        "Optional. Authenticates ZCode Coding Plan or Standard API on bigmodel.cn and enables live quota probes.",
      placeholder: "Paste BigModel API key",
      sensitive: true,
    },
    {
      name: ZCODE_ZAI_API_KEY_ENV_VAR,
      label: "Z.ai API Key (Global)",
      description:
        "Optional. Authenticates ZCode Coding Plan or Standard API on z.ai and enables live quota probes.",
      placeholder: "Paste Z.ai API key",
      sensitive: true,
    },
    {
      name: ZCODE_DATA_BASE_DIR_ENV_VAR,
      label: "ZCode Data Base Directory",
      description:
        "Optional. Overrides the base directory containing `.zcode/v2` config and session data (default ~).",
      placeholder: "~",
    },
    {
      name: ZCODE_HOME_ENV_VAR,
      label: "ZCode Home Directory",
      description: "Optional. Legacy home directory hint mapped to ZCode data storage.",
      placeholder: "~",
    },
  ],
  icon: {
    // Official Z.ai geometric brand mark (@lobehub/icons-static-svg zai.svg) with Zhipu Blue accent.
    viewBox: "0 0 24 24",
    fill: { light: "#3859FF", dark: "#5B7BFF" },
    paths: [
      {
        d: "M12.105 2L9.927 4.953H.653L2.83 2h9.276zM23.254 19.048L21.078 22h-9.242l2.174-2.952h9.244zM24 2L9.264 22H0L14.736 2H24z",
      },
    ],
  },
});
