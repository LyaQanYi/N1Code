import { Fragment, isValidElement, type ReactNode, useEffect, useRef, useState } from "react";
import {
  createListDataSource,
  List,
  type ListRenderers,
  type RefreshControl,
  View,
} from "nitro-ui-renderer";

import { KeyboardInset } from "./KeyboardInset.tsx";
import { useSafeArea } from "./safeArea.ts";

type ScrollPageBlockData = {
  readonly node: ReactNode;
  readonly gap: number;
  readonly inset: number;
};
type Blocks = { block: ScrollPageBlockData };
type ScrollPageRow = {
  readonly type: "block";
  readonly key: string;
  readonly data: ScrollPageBlockData;
};

const renderers: ListRenderers<Blocks> = {
  block: ({ item }) => (
    <View
      layout={{
        paddingBottom: item.data.gap,
        paddingLeft: item.data.inset,
        paddingRight: item.data.inset,
      }}
    >
      {item.data.node}
    </View>
  ),
};

interface FlattenedBlock {
  readonly key: string | null;
  readonly node: ReactNode;
}

/**
 * Children, with fragments opened up so each block inside one gets its own cell and gap.
 * Avoids `Children.toArray`, which clones elements with prefixed keys and breaks reference equality.
 */
function flattenFragments(children: ReactNode, prefix = ""): FlattenedBlock[] {
  const result: FlattenedBlock[] = [];
  const visit = (node: ReactNode, scope: string, fallbackIndex: number | null) => {
    if (node === null || node === undefined || typeof node === "boolean") {
      return;
    }
    if (Array.isArray(node)) {
      const arrayScope = fallbackIndex === null ? scope : `${scope}.${fallbackIndex}:`;
      for (let index = 0; index < node.length; index += 1) {
        visit(node[index], arrayScope, index);
      }
      return;
    }
    if (isValidElement<{ readonly children?: ReactNode }>(node) && node.type === Fragment) {
      const fragmentSegment =
        node.key !== null ? `$${String(node.key)}` : String(fallbackIndex ?? 0);
      visit(node.props.children, `${scope}.${fragmentSegment}/`, null);
      return;
    }
    if (isValidElement(node) && node.key !== null) {
      result.push({ key: `${scope}.$${String(node.key)}`, node });
      return;
    }
    result.push({
      key: fallbackIndex === null ? (scope === "" ? null : scope) : `${scope}.${fallbackIndex}`,
      node,
    });
  };
  visit(children, prefix, null);
  return result;
}

function isScrollPageBlockContentEqual(
  left: { readonly data: ScrollPageBlockData },
  right: { readonly data: ScrollPageBlockData },
): boolean {
  return (
    left.data.node === right.data.node &&
    left.data.gap === right.data.gap &&
    left.data.inset === right.data.inset
  );
}

function buildScrollPageRows(children: ReactNode, gap: number, inset: number): ScrollPageRow[] {
  const blocks = flattenFragments(children);
  return blocks.map(({ key, node }, index) => ({
    type: "block",
    key: key ?? String(index),
    data: { node, gap: index === blocks.length - 1 ? 0 : gap, inset },
  }));
}

function scrollPageRowsEqual(
  left: ReadonlyArray<ScrollPageRow>,
  right: ReadonlyArray<ScrollPageRow>,
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (
      a === undefined ||
      b === undefined ||
      a.key !== b.key ||
      !isScrollPageBlockContentEqual(a, b)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * A vertically scrolling page whose children are stacked with `gap`. Alpha.17's layout measures
 * a ScrollView's content against the screen's height, so anything longer overflows a screen-tall
 * scroll range; List measures each child as its own cell, unbounded, so the page scrolls to its end.
 * It also keeps its content scrollable above the keyboard, so form pages need no keyboard code.
 */
export function ScrollPage(props: {
  readonly children: ReactNode;
  readonly gap?: number;
  readonly paddingTop?: number;
  readonly paddingBottom?: number;
  readonly paddingHorizontal?: number;
  readonly background?: string;
  /** Pads the sides for the safe area (UIKit insets top and bottom); off when the caller already insets. */
  readonly safeArea?: boolean;
  readonly refreshControl?: RefreshControl;
}) {
  const safeInsets = useSafeArea("left", "right");
  const insets = props.safeArea === false ? { left: 0, right: 0 } : safeInsets;
  const [rows] = useState(() =>
    createListDataSource<Blocks>({
      isContentEqualByType: { block: isScrollPageBlockContentEqual },
    }),
  );
  const gap = props.gap ?? 0;
  const inset = props.paddingHorizontal ?? 0;
  const previousRowsRef = useRef<ReadonlyArray<ScrollPageRow> | null>(null);

  // Sync only when flattened block keys, element references, gap, or inset actually change.
  useEffect(() => {
    const nextRows = buildScrollPageRows(props.children, gap, inset);
    if (
      previousRowsRef.current !== null &&
      scrollPageRowsEqual(previousRowsRef.current, nextRows)
    ) {
      return;
    }
    previousRowsRef.current = nextRows;
    rows.replaceData(nextRows);
  }, [rows, props.children, gap, inset]);

  return (
    <KeyboardInset layout={{ flex: 1 }}>
      <List
        dataSource={rows}
        renderers={renderers}
        estimatedItemSize={80}
        contentPadding={{
          left: insets.left,
          right: insets.right,
          top: props.paddingTop ?? 0,
          bottom: props.paddingBottom ?? 0,
        }}
        layout={{ flex: 1 }}
        {...(props.refreshControl === undefined ? {} : { refreshControl: props.refreshControl })}
        {...(props.background === undefined ? {} : { style: { background: props.background } })}
      />
      {/* KeyboardInset rides its last child on the keyboard; an empty one leaves only the inset. */}
      <View layout={{ height: 0 }} />
    </KeyboardInset>
  );
}
