import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
declare const DevRunnerStateDirInUseError_base: Schema.Class<
  DevRunnerStateDirInUseError,
  Schema.TaggedStruct<
    "DevRunnerStateDirInUseError",
    {
      readonly stateDir: Schema.String;
      readonly owner: Schema.String;
    }
  >,
  import("effect/Cause").YieldableError
>;
export declare class DevRunnerStateDirInUseError extends DevRunnerStateDirInUseError_base {
  get message(): string;
}
declare const DevRunnerLockError_base: Schema.Class<
  DevRunnerLockError,
  Schema.TaggedStruct<
    "DevRunnerLockError",
    {
      readonly stateDir: Schema.String;
      readonly cause: Schema.Defect;
    }
  >,
  import("effect/Cause").YieldableError
>;
export declare class DevRunnerLockError extends DevRunnerLockError_base {
  get message(): string;
}
/**
 * One dev runner per state directory: its server restarts on every file change,
 * and the server's own ownership lock would hand the directory to whichever
 * runner restarts first. The OS releases this lock when the runner exits.
 */
export declare const acquireDevRunnerLock: (
  stateDir: string,
  owner: string,
) => Effect.Effect<
  undefined,
  DevRunnerLockError | DevRunnerStateDirInUseError,
  FileSystem.FileSystem | Path.Path | import("effect/Scope").Scope
>;
