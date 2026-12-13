import { assert, it } from "@effect/vitest";
import {
  WINDOWS_POLICY_GROUPS,
  WINDOWS_POLICY_LISTS,
  WINDOWS_POLICY_VALUES,
} from "@n1code/shared/managedPolicyFile";

import { macosProfile, windowsAdmx } from "./policyTemplates.ts";

it("gives every registry value the Windows reader accepts a Group Policy control", () => {
  const admx = windowsAdmx();
  for (const name of Object.keys(WINDOWS_POLICY_VALUES)) {
    assert.include(admx, `valueName="${name}"`);
  }
  for (const key of Object.keys(WINDOWS_POLICY_LISTS)) {
    assert.include(admx, `key="SOFTWARE\\Policies\\N1Code\\N1Code\\${key}"`);
  }
  assert.notInclude(admx, "SOFTWARE\\Policies\\T3Tools\\T3Code");
  for (const name of Object.keys(WINDOWS_POLICY_GROUPS)) {
    assert.include(admx, `valueName="${name}"`);
  }

  const profile = macosProfile(
    { schemaVersion: 1, organization: "Example Corp" },
    {
      profile: "11111111-1111-4111-8111-111111111111",
      payload: "22222222-2222-4222-8222-222222222222",
    },
  );
  assert.equal(profile._tag, "Valid");
  if (profile._tag === "Valid") {
    assert.include(profile.profile, "<string>com.n1code.n1code</string>");
    assert.notInclude(profile.profile, "com.t3tools.t3code");
  }
});
