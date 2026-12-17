// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";

import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@n1code/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { signalProcessGroup, terminateChildProcessGroup } from "./processGroup.ts";

const errorCode = (run: () => void) => {
  try {
    run();
    return undefined;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code;
  }
};

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("signalProcessGroup", () => {
  // Signal 0 probes without killing.
  it("never reaches this server's group or every process the user owns", () => {
    for (const pid of [1, 0, -1, Number.NaN, 1.5]) {
      expect(
        errorCode(() => signalProcessGroup(pid, 0)),
        `pid ${pid}`,
      ).toBe("ESRCH");
    }
  });

  it("signals a spawned process group", async () => {
    const child = NodeChildProcess.spawn("/bin/sh", ["-c", "sleep 600 & wait"], {
      detached: true,
      stdio: "ignore",
    });
    const exited = new Promise<NodeJS.Signals | null>((resolve) =>
      child.once("exit", (_code, signal) => resolve(signal)),
    );
    const pid = child.pid!;

    expect(errorCode(() => signalProcessGroup(pid, 0))).toBeUndefined();
    signalProcessGroup(pid, "SIGKILL");
    expect(await exited).toBe("SIGKILL");
  });

  it.effect("escalates SIGTERM to SIGKILL under TestClock without advancing virtual time", () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const exited = yield* Deferred.make<NodeJS.Signals | null>();
      let hasExited = false;
      const child = NodeChildProcess.spawn(
        process.execPath,
        [
          "-e",
          "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 10_000);",
        ],
        { detached: true, stdio: ["ignore", "pipe", "ignore"] },
      );
      child.stdout.once("data", () => {
        Deferred.doneUnsafe(ready, Effect.void);
      });
      child.once("exit", (_code, signal) => {
        hasExited = true;
        Deferred.doneUnsafe(exited, Effect.succeed(signal));
      });
      const pid = child.pid!;
      yield* Deferred.await(ready);

      yield* terminateChildProcessGroup({
        pid,
        hasExited: () => hasExited,
        platform: HostProcess.Platform.defaultValue(),
        gracePeriod: Duration.millis(100),
      });

      expect(yield* Deferred.await(exited)).toBe("SIGKILL");
    }),
  );
});
