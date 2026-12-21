import {
  type EnvironmentId,
  type ProjectFileName,
  type ProjectId,
  type ProjectResolveConfigIssue,
  type T3ProjectFile,
  type T3ProjectFileScript,
} from "@n1code/contracts";

import { useProjectConfigQuery } from "~/components/files/projectFilesQueryState";

const NO_SCRIPTS: ReadonlyArray<T3ProjectFileScript> = [];

export interface T3ProjectFileState {
  status: "loading" | "missing" | "invalid" | "valid";
  fileName: ProjectFileName | null;
  filePath: string | null;
  file: T3ProjectFile | null;
  scripts: ReadonlyArray<T3ProjectFileScript>;
  error: ProjectResolveConfigIssue | null;
  refresh: () => void;
}

export function useT3ProjectFileState(
  environmentId: EnvironmentId,
  cwd: string | null,
  projectId?: ProjectId,
): T3ProjectFileState {
  const query = useProjectConfigQuery(environmentId, cwd ?? "", cwd !== null, projectId);
  const data = query.data;
  const isPending = query.isPending;
  const refresh = query.refresh;
  if (data === null) {
    return {
      status: isPending ? "loading" : "missing",
      fileName: null,
      filePath: null,
      file: null,
      scripts: NO_SCRIPTS,
      error: null,
      refresh,
    } as const;
  }
  if (data.status === "missing") {
    return {
      status: "missing",
      fileName: null,
      filePath: null,
      file: null,
      scripts: NO_SCRIPTS,
      error: null,
      refresh,
    } as const;
  }
  if (data.status === "invalid") {
    return {
      status: "invalid",
      fileName: data.fileName,
      filePath: data.filePath,
      file: null,
      scripts: NO_SCRIPTS,
      error: data.error,
      refresh,
    } as const;
  }
  return {
    status: "valid",
    fileName: data.fileName,
    filePath: data.filePath,
    file: data.file,
    scripts: data.scripts.length > 0 ? data.scripts : NO_SCRIPTS,
    error: null,
    refresh,
  } as const;
}
