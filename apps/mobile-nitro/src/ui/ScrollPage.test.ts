import { createElement, Fragment, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

type CapturedEquality = (
  left: {
    readonly data: { readonly node: ReactNode; readonly gap: number; readonly inset: number };
  },
  right: {
    readonly data: { readonly node: ReactNode; readonly gap: number; readonly inset: number };
  },
) => boolean;

const harness = vi.hoisted(() => {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const effectDeps: Array<ReadonlyArray<unknown> | undefined> = [];
  const pendingEffects: Array<() => void> = [];
  let stateIndex = 0;
  let refIndex = 0;
  let effectIndex = 0;

  return {
    replaceData: vi.fn(),
    capturedBlockEqual: null as CapturedEquality | null,
    safeInsets: { left: 0, right: 0 },
    reset() {
      states.length = 0;
      refs.length = 0;
      effectDeps.length = 0;
      pendingEffects.length = 0;
      stateIndex = 0;
      refIndex = 0;
      effectIndex = 0;
      this.replaceData.mockReset();
      this.capturedBlockEqual = null;
      this.safeInsets = { left: 0, right: 0 };
    },
    beginRender() {
      stateIndex = 0;
      refIndex = 0;
      effectIndex = 0;
      pendingEffects.length = 0;
    },
    flushEffects() {
      for (const run of pendingEffects.splice(0)) run();
    },
    useState<T>(initial: T | (() => T)): [T, () => void] {
      const idx = stateIndex++;
      if (!(idx in states)) {
        states[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      return [states[idx] as T, () => {}];
    },
    useRef<T>(initial: T): { current: T } {
      const idx = refIndex++;
      if (!(idx in refs)) {
        refs[idx] = { current: initial };
      }
      return refs[idx] as { current: T };
    },
    useEffect(effect: () => void, deps?: ReadonlyArray<unknown>) {
      const idx = effectIndex++;
      const prev = effectDeps[idx];
      const changed =
        deps === undefined ||
        prev === undefined ||
        deps.length !== prev.length ||
        deps.some((value, i) => !Object.is(value, prev[i]));
      if (changed) {
        effectDeps[idx] = deps;
        pendingEffects.push(effect);
      }
    },
  };
});

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: harness.useState,
    useRef: harness.useRef,
    useEffect: harness.useEffect,
  };
});

vi.mock("nitro-ui-renderer", () => ({
  createListDataSource: (options: {
    readonly isContentEqualByType: { readonly block: CapturedEquality };
  }) => {
    harness.capturedBlockEqual = options.isContentEqualByType.block;
    return { replaceData: harness.replaceData };
  },
  List: "List",
  View: "View",
}));

vi.mock("./KeyboardInset.tsx", () => ({
  KeyboardInset: "KeyboardInset",
}));

vi.mock("./safeArea.ts", () => ({
  useSafeArea: () => harness.safeInsets,
}));

import { ScrollPage } from "./ScrollPage.tsx";

function renderScrollPage(props: Parameters<typeof ScrollPage>[0]) {
  harness.beginRender();
  const tree = ScrollPage(props);
  harness.flushEffects();
  return tree;
}

describe("ScrollPage", () => {
  beforeEach(() => {
    harness.reset();
  });

  it("compares gap and inset alongside node in isContentEqualByType.block", () => {
    const blockA = createElement("View", { key: "a" });
    const blockB = createElement("View", { key: "b" });

    renderScrollPage({ gap: 16, paddingHorizontal: 12, children: [blockA] });
    const equal = harness.capturedBlockEqual;
    expect(equal).not.toBeNull();
    if (equal === null) return;

    const firstPassRows = harness.replaceData.mock.calls[0]?.[0] as ReadonlyArray<{
      readonly key: string;
      readonly data: { readonly node: ReactNode; readonly gap: number; readonly inset: number };
    }>;
    expect(firstPassRows).toHaveLength(1);
    expect(firstPassRows[0]?.data).toEqual({ node: blockA, gap: 0, inset: 12 });

    // Dynamically inserting a trailing conditional block changes blockA's gap from 0 to 16.
    renderScrollPage({ gap: 16, paddingHorizontal: 12, children: [blockA, blockB] });
    const secondPassRows = harness.replaceData.mock.calls[1]?.[0] as ReadonlyArray<{
      readonly key: string;
      readonly data: { readonly node: ReactNode; readonly gap: number; readonly inset: number };
    }>;
    expect(secondPassRows).toHaveLength(2);
    expect(secondPassRows[0]?.data).toEqual({ node: blockA, gap: 16, inset: 12 });
    expect(secondPassRows[1]?.data).toEqual({ node: blockB, gap: 0, inset: 12 });

    expect(equal(firstPassRows[0]!, secondPassRows[0]!)).toBe(false);
    expect(equal(secondPassRows[0]!, { data: { node: blockA, gap: 16, inset: 12 } })).toBe(true);
    expect(equal(secondPassRows[0]!, { data: { node: blockA, gap: 16, inset: 20 } })).toBe(false);
    expect(equal(secondPassRows[0]!, { data: { node: blockB, gap: 16, inset: 12 } })).toBe(false);
  });

  it("does not invoke rows.replaceData on unrelated parent re-renders", () => {
    const memoA = createElement("View", { key: "a" });
    const memoB = createElement("View", { key: "b" });
    const stableChildren = [memoA, createElement(Fragment, { key: "frag" }, memoB)];

    renderScrollPage({
      gap: 16,
      paddingHorizontal: 16,
      paddingTop: 8,
      background: "#ffffff",
      children: stableChildren,
    });
    expect(harness.replaceData).toHaveBeenCalledTimes(1);

    // Unrelated prop changes with same children reference must not invoke replaceData.
    renderScrollPage({
      gap: 16,
      paddingHorizontal: 16,
      paddingTop: 24,
      background: "#f5f5f5",
      children: stableChildren,
    });
    expect(harness.replaceData).toHaveBeenCalledTimes(1);

    // A fresh children array containing identical memoized elements (and fragment) must also skip replaceData.
    renderScrollPage({
      gap: 16,
      paddingHorizontal: 16,
      paddingTop: 24,
      background: "#f5f5f5",
      children: [memoA, createElement(Fragment, { key: "frag" }, memoB)],
    });
    expect(harness.replaceData).toHaveBeenCalledTimes(1);

    // Changing paddingHorizontal updates inset and triggers replaceData.
    renderScrollPage({
      gap: 16,
      paddingHorizontal: 20,
      paddingTop: 24,
      background: "#f5f5f5",
      children: [memoA, createElement(Fragment, { key: "frag" }, memoB)],
    });
    expect(harness.replaceData).toHaveBeenCalledTimes(2);

    // Removing the trailing conditional block updates blockA's gap back to 0 and triggers replaceData.
    renderScrollPage({
      gap: 16,
      paddingHorizontal: 20,
      paddingTop: 24,
      background: "#f5f5f5",
      children: [memoA],
    });
    expect(harness.replaceData).toHaveBeenCalledTimes(3);
    const finalRows = harness.replaceData.mock.calls[2]?.[0] as ReadonlyArray<{
      readonly data: { readonly gap: number; readonly inset: number };
    }>;
    expect(finalRows).toHaveLength(1);
    expect(finalRows[0]?.data).toMatchObject({ gap: 0, inset: 20 });
  });
});
