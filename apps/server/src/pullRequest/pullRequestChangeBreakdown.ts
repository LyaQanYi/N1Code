import type { PullRequestChangeBreakdown } from "@n1code/contracts";
import { summarizeChangedFiles } from "@n1code/shared/changedFileKind";
import type { ProviderFileStats } from "@n1code/source-control-core/server/PullRequestProvider";

export function toChangeBreakdown(stats: ProviderFileStats): PullRequestChangeBreakdown {
  if (stats.truncated) return null;
  return summarizeChangedFiles(stats.files);
}
