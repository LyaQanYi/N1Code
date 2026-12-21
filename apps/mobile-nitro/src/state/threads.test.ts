import type {
  EnvironmentShellStatus,
  EnvironmentThreadShell,
} from "@n1code/client-runtime/state/shell";
import {
  EnvironmentId,
  type OrchestrationMode,
  ProviderInstanceId,
  ThreadId,
} from "@n1code/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  runAtomCommand: vi.fn(),
  shellStatusAtoms: new Map<string, Atom.Writable<EnvironmentShellStatus>>(),
  threadShellAtoms: new Map<string, Atom.Writable<EnvironmentThreadShell | null>>(),
}));

function statusAtomFor(environmentId: string): Atom.Writable<EnvironmentShellStatus> {
  let atom = mocks.shellStatusAtoms.get(environmentId);
  if (atom === undefined) {
    atom = Atom.make<EnvironmentShellStatus>("live").pipe(Atom.keepAlive);
    mocks.shellStatusAtoms.set(environmentId, atom);
  }
  return atom;
}

function threadShellAtomFor(
  environmentId: string,
  threadId: string,
): Atom.Writable<EnvironmentThreadShell | null> {
  const key = `${environmentId}:${threadId}`;
  let atom = mocks.threadShellAtoms.get(key);
  if (atom === undefined) {
    atom = Atom.make<EnvironmentThreadShell | null>(null).pipe(Atom.keepAlive);
    mocks.threadShellAtoms.set(key, atom);
  }
  return atom;
}

vi.mock("@n1code/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@n1code/client-runtime/state/runtime")>()),
  runAtomCommand: mocks.runAtomCommand,
}));

vi.mock("@n1code/client-runtime/state/threads", () => ({
  createEnvironmentThreadStateAtoms: () => ({ stateAtom: vi.fn() }),
  createEnvironmentThreadDetailAtoms: () => ({
    threadAtom: vi.fn(),
    pendingRequestsAtom: Atom.make([]),
  }),
  createThreadFamilyAtoms: () => ({ snapshotAtom: vi.fn() }),
  createThreadEnvironmentAtoms: () => ({
    snapshotAtom: vi.fn(),
    setModelSelection: { label: "setModelSelection" },
    setOrchestrationMode: { label: "setOrchestrationMode" },
    startTurn: { label: "startTurn" },
    visit: { label: "visit" },
  }),
  createEnvironmentThreadShellAtoms: () => ({
    childThreadInputsAtom: vi.fn(),
    threadShellAtom: (ref: { readonly environmentId: string; readonly threadId: string }) =>
      threadShellAtomFor(ref.environmentId, ref.threadId),
  }),
}));

vi.mock("@n1code/client-runtime/state/projects", () => ({
  createEnvironmentProjectAtoms: () => ({ projectAtom: vi.fn() }),
}));

vi.mock("@n1code/client-runtime/state/thread-requests", () => ({
  createChildThreadApprovalsAtom: () => Atom.make([]),
}));

vi.mock("../connection/runtime.ts", () => ({
  connectionAtomRuntime: {},
}));

vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "00000000-0000-4000-8000-000000000002",
}));

vi.mock("./environments.ts", () => ({
  environmentCatalog: { catalogValueAtom: Atom.make({ isReady: true, entries: new Map() }) },
  environmentPresentations: { connectionPhaseAtom: vi.fn(() => Atom.make("ready")) },
  environmentShell: {
    stateAtom: vi.fn(),
    statusAtom: (environmentId: string) => statusAtomFor(environmentId),
    commandHistoryAtom: vi.fn(),
  },
}));

vi.mock("./preferences.ts", () => ({
  readPreferences: () => ({ followUpBehavior: "queue" }),
}));

import { appAtomRegistry } from "./registry.ts";
import {
  composerSettingsAtom,
  resolveThreadOrchestrationMode,
  setComposerOrchestrationMode,
} from "./threads.ts";

function makeShell(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  orchestrationMode: OrchestrationMode,
): EnvironmentThreadShell {
  return {
    id: threadId,
    environmentId,
    orchestrationMode,
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
  } as unknown as EnvironmentThreadShell;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("mobile-nitro setComposerOrchestrationMode", () => {
  beforeEach(() => {
    mocks.runAtomCommand.mockReset();
  });

  it("rolls back optimistic orchestrationMode to the prior server value and surfaces an error on RPC failure", async () => {
    const environmentId = EnvironmentId.make("env-rollback");
    const threadId = ThreadId.make("thread-rollback");
    const ref = { environmentId, threadId };
    const shellAtom = threadShellAtomFor(environmentId, threadId);
    appAtomRegistry.set(statusAtomFor(environmentId), "live");
    appAtomRegistry.set(shellAtom, makeShell(environmentId, threadId, "orchestrate"));

    const rpc = deferred<AsyncResult.AsyncResult<unknown, unknown>>();
    mocks.runAtomCommand.mockReturnValueOnce(rpc.promise);

    const pending = setComposerOrchestrationMode(ref, "solo");

    const duringSync = appAtomRegistry.get(composerSettingsAtom(ref));
    expect(duringSync.orchestrationMode).toBe("solo");
    expect(duringSync.orchestrationModeSyncStatus).toBe("syncing");
    expect(duringSync.orchestrationModeError).toBeNull();
    expect(duringSync.orchestrationModeRevision).toBe(1);
    expect(resolveThreadOrchestrationMode(duringSync, appAtomRegistry.get(shellAtom))).toBe("solo");

    rpc.resolve(
      AsyncResult.failure(Cause.fail(new Error("Orchestration mode rejected by server"))),
    );
    await pending;

    const afterFailure = appAtomRegistry.get(composerSettingsAtom(ref));
    expect(afterFailure.orchestrationMode).toBeUndefined();
    expect(afterFailure.orchestrationModeSyncStatus).toBe("error");
    expect(afterFailure.orchestrationModeError).toBe("Orchestration mode rejected by server");
    expect(resolveThreadOrchestrationMode(afterFailure, appAtomRegistry.get(shellAtom))).toBe(
      "orchestrate",
    );
  });

  it("does not let an earlier failed switch A overwrite a newer switch B (even across A -> B -> C with matching mode)", async () => {
    const environmentId = EnvironmentId.make("env-rapid");
    const threadId = ThreadId.make("thread-rapid");
    const ref = { environmentId, threadId };
    const shellAtom = threadShellAtomFor(environmentId, threadId);
    appAtomRegistry.set(statusAtomFor(environmentId), "live");
    appAtomRegistry.set(shellAtom, makeShell(environmentId, threadId, "orchestrate"));

    const rpcA = deferred<AsyncResult.AsyncResult<unknown, unknown>>();
    const rpcB = deferred<AsyncResult.AsyncResult<unknown, unknown>>();
    const rpcC = deferred<AsyncResult.AsyncResult<unknown, unknown>>();
    mocks.runAtomCommand
      .mockReturnValueOnce(rpcA.promise)
      .mockReturnValueOnce(rpcB.promise)
      .mockReturnValueOnce(rpcC.promise);

    const switchA = setComposerOrchestrationMode(ref, "solo");
    expect(appAtomRegistry.get(composerSettingsAtom(ref)).orchestrationModeRevision).toBe(1);

    const switchB = setComposerOrchestrationMode(ref, "orchestrate");
    expect(appAtomRegistry.get(composerSettingsAtom(ref)).orchestrationModeRevision).toBe(2);

    // Switch A fails while B is still in flight: B must remain intact and error-free.
    rpcA.resolve(AsyncResult.failure(Cause.fail(new Error("A failed"))));
    await switchA;

    const afterAFailure = appAtomRegistry.get(composerSettingsAtom(ref));
    expect(afterAFailure.orchestrationMode).toBe("orchestrate");
    expect(afterAFailure.orchestrationModeSyncStatus).toBe("syncing");
    expect(afterAFailure.orchestrationModeError).toBeNull();
    expect(afterAFailure.orchestrationModeRevision).toBe(2);

    // Rapid switch C ("solo") starts before B finishes; B then fails and must not roll back C.
    const switchC = setComposerOrchestrationMode(ref, "solo");
    expect(appAtomRegistry.get(composerSettingsAtom(ref)).orchestrationModeRevision).toBe(3);

    rpcB.resolve(AsyncResult.failure(Cause.fail(new Error("B failed"))));
    await switchB;

    const afterBFailure = appAtomRegistry.get(composerSettingsAtom(ref));
    expect(afterBFailure.orchestrationMode).toBe("solo");
    expect(afterBFailure.orchestrationModeSyncStatus).toBe("syncing");
    expect(afterBFailure.orchestrationModeError).toBeNull();

    // C succeeds and reconciles once the updated server shell arrives.
    rpcC.resolve(AsyncResult.success({ sequence: 42 }));
    await switchC;

    const afterCSuccess = appAtomRegistry.get(composerSettingsAtom(ref));
    expect(afterCSuccess.orchestrationMode).toBe("solo");
    expect(afterCSuccess.orchestrationModeSyncStatus).toBe("idle");
    expect(afterCSuccess.orchestrationModeError).toBeNull();

    appAtomRegistry.set(shellAtom, makeShell(environmentId, threadId, "solo"));
    const afterShellEcho = appAtomRegistry.get(composerSettingsAtom(ref));
    expect(afterShellEcho.orchestrationMode).toBeUndefined();
    expect(resolveThreadOrchestrationMode(afterShellEcho, appAtomRegistry.get(shellAtom))).toBe(
      "solo",
    );
  });

  it("marks offline switches as pending and reconciles cleanly when authoritative threadShell arrives on reconnect", async () => {
    const environmentId = EnvironmentId.make("env-offline");
    const threadId = ThreadId.make("thread-offline");
    const ref = { environmentId, threadId };
    const statusAtom = statusAtomFor(environmentId);
    const shellAtom = threadShellAtomFor(environmentId, threadId);

    appAtomRegistry.set(statusAtom, "cached");
    appAtomRegistry.set(shellAtom, makeShell(environmentId, threadId, "orchestrate"));

    await setComposerOrchestrationMode(ref, "solo");

    expect(mocks.runAtomCommand).not.toHaveBeenCalled();
    const whileOffline = appAtomRegistry.get(composerSettingsAtom(ref));
    expect(whileOffline.orchestrationMode).toBe("solo");
    expect(whileOffline.orchestrationModeSyncStatus).toBe("pending");
    expect(whileOffline.orchestrationModeError).toBeNull();
    expect(resolveThreadOrchestrationMode(whileOffline, appAtomRegistry.get(shellAtom))).toBe(
      "solo",
    );

    // Intermediate synchronizing state does not prematurely clear pending status.
    appAtomRegistry.set(statusAtom, "synchronizing");
    expect(appAtomRegistry.get(composerSettingsAtom(ref)).orchestrationModeSyncStatus).toBe(
      "pending",
    );

    // Reconnect delivers the authoritative threadShell from the server.
    appAtomRegistry.set(shellAtom, makeShell(environmentId, threadId, "orchestrate"));
    appAtomRegistry.set(statusAtom, "live");

    const afterReconnect = appAtomRegistry.get(composerSettingsAtom(ref));
    expect(afterReconnect.orchestrationMode).toBeUndefined();
    expect(afterReconnect.orchestrationModeSyncStatus).toBe("idle");
    expect(afterReconnect.orchestrationModeError).toBeNull();
    expect(resolveThreadOrchestrationMode(afterReconnect, appAtomRegistry.get(shellAtom))).toBe(
      "orchestrate",
    );
  });
});
