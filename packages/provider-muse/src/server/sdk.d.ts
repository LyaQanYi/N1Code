import {
  spawnMspConnection,
  type Connection,
  type ProcessExit,
  type SpawnedMspConnection,
} from "@muse-code/sdk";
import type { RuntimeMode } from "@n1code/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
declare const MuseSdkError_base: Schema.Class<
  MuseSdkError,
  Schema.TaggedStruct<
    "MuseSdkError",
    {
      readonly operation: Schema.String;
      readonly cause: Schema.Defect;
    }
  >,
  import("effect/Cause").YieldableError
>;
export declare class MuseSdkError extends MuseSdkError_base {
  get message(): string;
}
export interface MuseSdkHost {
  readonly connection: Pick<
    Connection,
    | "command"
    | "request"
    | "mintCommandId"
    | "onNotification"
    | "onServerRequest"
    | "onProtocolError"
    | "closed"
  >;
  readonly initializeResult: Pick<SpawnedMspConnection["initializeResult"], "grantedCapabilities"> &
    Partial<Pick<SpawnedMspConnection["initializeResult"], "museHome">>;
  readonly exited: Promise<ProcessExit>;
  readonly stderrTail?: () => ReadonlyArray<string>;
  readonly close: () => Promise<void>;
}
export interface MuseLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}
export interface MuseSdkHostOptions {
  readonly binaryPath: string;
  readonly launchArgs?: ReadonlyArray<string>;
  readonly launch?: MuseLaunch;
  readonly cwd?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly runtimeMode?: RuntimeMode;
  readonly readOnly?: boolean;
  /** Read-only generation needs session logging for turn/item notifications. */
  readonly sessionLogging?: boolean;
  readonly signal?: AbortSignal;
  readonly startupTimeoutMs?: number;
  readonly onProcessExit?: (exit: ProcessExit) => void;
}
export declare function makeMuseEnvironment(environment?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export declare const museCanonicalPath: (path: string) => Effect.Effect<string, never, never>;
export declare const museWorkspaceRoot: (path: string) => Effect.Effect<string, never, never>;
/** Resolve Windows launchers with PATHEXT and run .cmd/.bat under cmd.exe; SDK spawn has no shell. */
export declare const museLaunch: (
  binaryPath: string,
  environment?: NodeJS.ProcessEnv | undefined,
) => Effect.Effect<MuseLaunch, never, never>;
export declare function museApprovalMode(runtimeMode: RuntimeMode): "allowAll" | "promptUnmatched";
export declare function musePermissionProfile(
  runtimeMode: RuntimeMode,
): ":ask-me" | ":unrestricted";
export declare function museServeArgs(
  options: Pick<MuseSdkHostOptions, "readOnly" | "sessionLogging" | "runtimeMode">,
): string[];
export declare function museInitializeParams(readOnly?: boolean): {
  clientInfo: {
    name: string;
    title: string;
    version: string;
  };
  capabilities: {
    requestedCapabilities: string[];
  };
};
/** Owns cleanup before the handshake, even if initialize never replies. */
export declare function createMuseSdkHost(
  options: MuseSdkHostOptions,
  spawn?: typeof spawnMspConnection,
): Promise<MuseSdkHost>;
/** Cancellation waits for native shutdown before callers release startup resources. */
export declare const createMuseSdkHostEffect: (
  options: Omit<MuseSdkHostOptions, "signal">,
  createHost?: typeof createMuseSdkHost | undefined,
) => Effect.Effect<MuseSdkHost, MuseSdkError, never>;
export {};
