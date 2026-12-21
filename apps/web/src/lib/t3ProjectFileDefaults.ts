import {
  type EnvironmentId,
  type ProjectId,
  type ProjectResolveConfigResult,
  type T3ProjectFile,
} from "@n1code/contracts";
import { executeAtomQuery } from "@n1code/client-runtime/state/runtime";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import { getProjectConfigQueryAtom } from "~/components/files/projectFilesQueryState";
import { appAtomRegistry } from "~/rpc/atomRegistry";

function toT3ProjectFile(result: ProjectResolveConfigResult | null): T3ProjectFile | null {
  return result !== null && result.status === "valid" ? result.file : null;
}

// Matches the destination read bound used when a draft changes project or machine.
const REFRESH_WAIT_MS = 5_000;

export async function readResolvedProjectConfig(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  options?: { readonly projectId?: ProjectId; readonly signal?: AbortSignal },
): Promise<ProjectResolveConfigResult | null> {
  const query = getProjectConfigQueryAtom(environmentId, workspaceRoot, options?.projectId);
  // A refresh that fails, or stalls on a reconnecting host, keeps the last resolved config.
  const current = appAtomRegistry.get(query);
  const lastRead = Option.getOrNull(AsyncResult.value(current));
  const refreshWait = AbortSignal.timeout(REFRESH_WAIT_MS);
  const signal = options?.signal;
  const result = await executeAtomQuery(appAtomRegistry, query, {
    refresh: lastRead?.status === "invalid" || AsyncResult.isFailure(current),
    reportDefect: false,
    reportFailure: false,
    signal:
      lastRead === null ? signal : AbortSignal.any(signal ? [signal, refreshWait] : [refreshWait]),
  });
  return result._tag === "Success" ? result.value : lastRead;
}

/** The project's settled server-resolved config, or `undefined` while none has loaded or a refresh is in flight. */
export function peekResolvedProjectConfig(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  projectId?: ProjectId,
): ProjectResolveConfigResult | null | undefined {
  const result = appAtomRegistry.get(
    getProjectConfigQueryAtom(environmentId, workspaceRoot, projectId),
  );
  return AsyncResult.isSuccess(result) && !result.waiting ? result.value : undefined;
}

export async function readT3ProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<T3ProjectFile | null> {
  return toT3ProjectFile(
    await readResolvedProjectConfig(environmentId, workspaceRoot, signal ? { signal } : undefined),
  );
}

/** The project's settled n1.json/t3.json file, or `undefined` while none has loaded or a refresh is in flight. */
export function peekT3ProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): T3ProjectFile | null | undefined {
  const resolved = peekResolvedProjectConfig(environmentId, workspaceRoot);
  return resolved === undefined ? undefined : toT3ProjectFile(resolved);
}
