import * as HostProcess from "@n1code/shared/HostProcess";
import { windowsSystem32Path } from "@n1code/shared/windowsSystem";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const DEFAULT_TERMINATION_GRACE = Duration.seconds(1);
const DEFAULT_TERMINATION_POLL_INTERVAL = Duration.millis(20);

/** `kill(0)` signals this server's group; `kill(-1)` signals every process the user owns. */
export function signalProcessGroup(pid: number, signal: NodeJS.Signals | 0): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    throw Object.assign(new Error(`kill ESRCH: not a spawned process group (${pid})`), {
      code: "ESRCH",
    });
  }
  process.kill(-pid, signal);
}

export function isProcessGroupAlive(pid: number, platform: NodeJS.Platform): boolean {
  try {
    if (platform === "win32") process.kill(pid, 0);
    else signalProcessGroup(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface TerminateChildProcessGroupOptions {
  readonly pid: number;
  readonly hasExited: () => boolean;
  readonly platform: NodeJS.Platform;
  readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"] | undefined;
  readonly gracePeriod?: Duration.Input | undefined;
  readonly pollInterval?: Duration.Input | undefined;
}

/**
 * Terminates a spawned child process group (or Windows process tree via `taskkill.exe`).
 * Polls wall-clock time via `Clock.Clock.defaultValue()` so `TestClock` tests never stall,
 * and checks `hasExited` before each signal so recycled OS pids never receive SIGKILL.
 */
export const terminateChildProcessGroup = Effect.fn("ProcessGroup.terminateChildProcessGroup")(
  function* (options: TerminateChildProcessGroupOptions): Effect.fn.Return<void> {
    const { pid, platform, spawner } = options;
    const hasExited = (): boolean => options.hasExited() || !isProcessGroupAlive(pid, platform);
    if (hasExited()) return;

    if (platform === "win32" && spawner !== undefined) {
      const env = yield* HostProcess.Environment;
      yield* Effect.scoped(
        Effect.gen(function* () {
          if (hasExited()) return;
          const taskkill = yield* spawner.spawn(
            ChildProcess.make(windowsSystem32Path(env, "taskkill.exe"), [
              "/PID",
              String(pid),
              "/T",
              "/F",
            ]),
          );
          yield* taskkill.exitCode;
        }),
      ).pipe(Effect.ignore);
      return;
    }

    const send = (signal: NodeJS.Signals): boolean => {
      try {
        if (platform === "win32") process.kill(pid, signal);
        else signalProcessGroup(pid, signal);
        return true;
      } catch {
        return false;
      }
    };

    const groupGone = (): boolean => {
      if (platform === "win32") return hasExited();
      try {
        signalProcessGroup(pid, 0);
        return false;
      } catch (cause) {
        return (cause as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
      }
    };

    if (!send("SIGTERM")) return;
    yield* Effect.sleep(options.pollInterval ?? DEFAULT_TERMINATION_POLL_INTERVAL).pipe(
      Effect.repeat({ until: groupGone }),
      Effect.timeoutOption(options.gracePeriod ?? DEFAULT_TERMINATION_GRACE),
      // Process teardown polls wall-clock time so TestClock tests never stall.
      Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
    );
    if (hasExited()) return;
    send("SIGKILL");
  },
);
