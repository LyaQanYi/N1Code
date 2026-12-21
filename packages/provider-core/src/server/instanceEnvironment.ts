import type { ProviderInstanceEnvironment } from "@n1code/contracts";
import { stripAppImageRuntimeEnv } from "@n1code/shared/appImageRuntimeEnv";
import * as HostProcess from "@n1code/shared/HostProcess";
import * as Effect from "effect/Effect";

import { expandHomeVariable } from "./pathExpansion.ts";

/**
 * Agents launch with this set to their thread, and every job they start inherits it, so a
 * server stays attributed after its launching shell exits or the agent settles.
 */
export const AGENT_THREAD_ENV = "T3CODE_THREAD_ID";

export interface MergeProviderInstanceEnvironmentOptions {
  /**
   * Host environment variable names to strip before applying instance-configured variables.
   * Variables explicitly set in `environment` still apply.
   */
  readonly stripHostVariables?: ReadonlyArray<string> | undefined;
}

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
  options?: MergeProviderInstanceEnvironmentOptions,
) {
  // Commands the agent runs inherit this env; the AppImage mount's libraries would shadow the system's.
  const hostEnv = stripAppImageRuntimeEnv(baseEnv);
  const stripVariables = options?.stripHostVariables;
  const hasStripVariables = stripVariables !== undefined && stripVariables.length > 0;
  if ((!environment || environment.length === 0) && !hasStripVariables) {
    return hostEnv;
  }

  const windows = (yield* HostProcess.Platform) === "win32";
  const next: NodeJS.ProcessEnv = { ...hostEnv };

  if (hasStripVariables) {
    const stripSet = new Set(
      windows ? stripVariables.map((name) => name.toUpperCase()) : stripVariables,
    );
    for (const inherited of Object.keys(next)) {
      if (stripSet.has(windows ? inherited.toUpperCase() : inherited)) {
        delete next[inherited];
      }
    }
  }

  if (!environment || environment.length === 0) {
    return next;
  }

  const home = yield* HostProcess.HomeDirectory;
  for (const variable of environment) {
    // Windows reads names without regard to case, and a child gets the first spelling in sort
    // order. Upper case sorts first, so the configured value wins even where a spawn merges the
    // parent environment back in.
    const name = windows ? variable.name.toUpperCase() : variable.name;
    if (windows) {
      for (const inherited of Object.keys(next)) {
        if (inherited.toUpperCase() === name) delete next[inherited];
      }
    }
    // An unresolved secret reference carries no value (the registry resolves it for the
    // provider), and an inherited value of the same name must not stand in for it.
    if (typeof variable.value !== "string") delete next[name];
    else next[name] = expandHomeVariable(name, variable.value, home);
  }
  return next;
});
