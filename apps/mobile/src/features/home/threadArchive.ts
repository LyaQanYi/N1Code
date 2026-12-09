import {
  threadRuntimeCanArchive,
  type ThreadRuntimeSummary,
} from "@n1code/client-runtime/state/models";

export function threadCanArchive(runtime: ThreadRuntimeSummary | null | undefined): boolean {
  return threadRuntimeCanArchive(runtime);
}
