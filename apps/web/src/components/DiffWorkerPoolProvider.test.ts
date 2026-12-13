import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  createdPools: [] as Array<{ readonly terminate: ReturnType<typeof vi.fn> }>,
  subscribe: null as ((onStoreChange: () => void) => () => void) | null,
  getSnapshot: null as (() => unknown) | null,
}));

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useSyncExternalStore: (
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => unknown,
    ) => {
      mocks.subscribe = subscribe;
      mocks.getSnapshot = getSnapshot;
      return getSnapshot();
    },
  };
});

vi.mock("@pierre/diffs/react", () => ({
  WorkerPoolContext: () => null,
  useWorkerPool: () => undefined,
}));

vi.mock("@pierre/diffs/worker", () => ({
  WorkerPoolManager: class MockWorkerPoolManager {
    readonly terminate = vi.fn();
    readonly getDiffRenderOptions = vi.fn(() => ({ theme: "github-dark" }));
    readonly setRenderOptions = vi.fn(async () => {});
    readonly initialize = vi.fn(async () => {});
    readonly isInitialized = vi.fn(() => true);
    readonly isWorkingPool = vi.fn(() => true);

    constructor() {
      mocks.createdPools.push(this);
    }
  },
}));

vi.mock("@pierre/diffs/worker/worker.js?worker", () => ({
  default: vi.fn(),
}));

vi.mock("../hooks/useTheme", () => ({
  getRenderedAppearance: () => "dark",
  subscribeRenderedAppearance: () => () => {},
}));

vi.mock("../themePalette", () => ({
  getAppliedThemeSyntax: () => null,
  subscribeToThemeSyntax: () => () => {},
}));

import { useDiffWorkerPool } from "./DiffWorkerPoolProvider";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  mocks.createdPools.length = 0;
  mocks.subscribe = null;
  mocks.getSnapshot = null;
});

describe("DiffWorkerPoolProvider shared pool subscription", () => {
  it("invokes onStoreChange only when creating the shared pool, not for additional consumers", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});

    expect(useDiffWorkerPool()).toBeUndefined();
    const subscribe = mocks.subscribe!;
    const getSnapshot = mocks.getSnapshot!;
    expect(subscribe).toBeTypeOf("function");

    const onChangeFirst = vi.fn();
    const unsubscribeFirst = subscribe(onChangeFirst);
    expect(onChangeFirst).toHaveBeenCalledTimes(1);
    expect(mocks.createdPools).toHaveLength(1);
    const firstPool = getSnapshot();
    expect(firstPool).toBe(mocks.createdPools[0]);

    // Additional consumers reuse the live pool and must not fire redundant store notifications.
    const onChangeSecond = vi.fn();
    const unsubscribeSecond = subscribe(onChangeSecond);
    expect(onChangeSecond).not.toHaveBeenCalled();
    expect(mocks.createdPools).toHaveLength(1);
    expect(getSnapshot()).toBe(firstPool);

    // Reacquiring during the idle grace period also reuses the live pool without notifying.
    unsubscribeFirst();
    unsubscribeSecond();
    expect(mocks.createdPools[0]!.terminate).not.toHaveBeenCalled();

    const onChangeReacquired = vi.fn();
    const unsubscribeReacquired = subscribe(onChangeReacquired);
    expect(onChangeReacquired).not.toHaveBeenCalled();
    expect(mocks.createdPools).toHaveLength(1);

    // After all consumers release and the idle TTL elapses, a new subscriber recreates and notifies.
    unsubscribeReacquired();
    vi.advanceTimersByTime(30_000);
    expect(mocks.createdPools[0]!.terminate).toHaveBeenCalledTimes(1);
    expect(getSnapshot()).toBeUndefined();

    const onChangeRecreated = vi.fn();
    const unsubscribeRecreated = subscribe(onChangeRecreated);
    expect(onChangeRecreated).toHaveBeenCalledTimes(1);
    expect(mocks.createdPools).toHaveLength(2);
    expect(getSnapshot()).toBe(mocks.createdPools[1]);

    unsubscribeRecreated();
    vi.advanceTimersByTime(30_000);
    expect(mocks.createdPools[1]!.terminate).toHaveBeenCalledTimes(1);
  });
});
