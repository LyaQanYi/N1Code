/** Stops a dev server whose process tree outgrows a memory limit, so a leak cannot fill RAM and swap. */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
/** Half of RAM, at most 16 GiB. A fresh bundled-dev server uses about 7 GiB. */
export declare const defaultDevMemoryLimitBytes: (totalBytes?: number) => number;
declare const DevRunnerMemoryLimitError_base: Schema.Class<
  DevRunnerMemoryLimitError,
  Schema.TaggedStruct<
    "DevRunnerMemoryLimitError",
    {
      readonly usedBytes: Schema.Number;
      readonly limitBytes: Schema.Number;
    }
  >,
  import("effect/Cause").YieldableError
>;
export declare class DevRunnerMemoryLimitError extends DevRunnerMemoryLimitError_base {
  get message(): string;
}
export interface ProcessSample {
  readonly pid: number;
  readonly ppid: number;
}
/** `comm` can hold spaces and parentheses, so fields are read after its last `)`. */
export declare function parseProcStatParentPid(stat: string): number | undefined;
export declare function parseProcStatusBytes(status: string): number;
export declare function processTreePids(
  rootPid: number,
  processes: ReadonlyArray<ProcessSample>,
): Set<number>;
/**
 * Samples this process and its descendants every 30 seconds and fails once
 * they hold more than `limitBytes` of RAM plus swap. Linux only; elsewhere it
 * never completes.
 */
export declare const enforceDevMemoryLimit: (
  limitBytes: number,
) => Effect.Effect<never, DevRunnerMemoryLimitError, FileSystem.FileSystem>;
