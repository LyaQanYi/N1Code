import { createAuthEnvironmentAtoms } from "@n1code/client-runtime/state/auth";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const authEnvironment = createAuthEnvironmentAtoms(connectionAtomRuntime);
