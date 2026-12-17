import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/require-centered-scroll-gutter", {
  filename: "fixture.tsx",
});

const MESSAGE_PATTERN = /Add scrollbar-gutter-both\./;

describe("t3code/require-centered-scroll-gutter", () => {
  rule.valid(
    "allows non-centered vertical scrollers and horizontal-only scrollers",
    `
      const el = (
        <>
          <div className="overflow-y-auto flex flex-col">
            <span>Left aligned</span>
          </div>
          <div className="overflow-x-auto flex justify-center">
            <span>Horizontal only</span>
          </div>
        </>
      );
    `,
  );

  rule.valid(
    "allows centered scrollers that reserve a scrollbar gutter or hide scrollbars unconditionally",
    `
      const el = (
        <>
          <div className="overflow-y-auto scrollbar-gutter-both flex flex-col items-center" />
          <div className="overflow-auto scrollbar-gutter-stable flex justify-center" />
          <div className="overflow-y-auto [scrollbar-gutter:stable_both-edges]">
            <div className="mx-auto max-w-3xl" />
          </div>
          <div className="overflow-y-auto [scrollbar-width:none]">
            <div className="m-auto" />
          </div>
        </>
      );
    `,
  );

  rule.valid(
    "allows vertical centering in flex-col scrollers and ignores mx-auto inside JSX prop values",
    `
      const el = (
        <>
          <div className="flex flex-col justify-center overflow-y-auto">
            <span>Vertically centered only</span>
          </div>
          <div className="overflow-y-auto">
            <Dialog footer={<div className="mx-auto" />} />
          </div>
        </>
      );
    `,
  );

  rule.valid(
    "ignores template tokens directly touching an interpolation",
    "const el = <div className={`overflow-y-auto`}><div className={`${prefix}mx-auto`} /></div>;",
  );

  rule.invalid(
    "reports a flex-col scroller with horizontal item centering",
    `const el = <div className="overflow-y-auto flex flex-col items-center" />;`,
    (output) => {
      assert.match(output, MESSAGE_PATTERN);
    },
  );

  rule.invalid(
    "reports a row scroller with horizontal content centering",
    `const el = <div className="overflow-auto flex justify-center" />;`,
    (output) => {
      assert.match(output, MESSAGE_PATTERN);
    },
  );

  rule.invalid(
    "reports a column scroller that switches to row with justify-center",
    `const el = <div className="overflow-y-auto flex flex-col md:flex-row justify-center" />;`,
    (output) => {
      assert.match(output, MESSAGE_PATTERN);
    },
  );

  rule.invalid(
    "reports a scroller with a descendant centered by mx-auto",
    `
      const el = (
        <div className="overflow-y-auto">
          <section>
            <div className="mx-auto max-w-2xl" />
          </section>
        </div>
      );
    `,
    (output) => {
      assert.match(output, MESSAGE_PATTERN);
    },
  );

  rule.invalid(
    "reports a scroller when scrollbar-gutter-both is gated behind a responsive variant",
    `const el = <div className="overflow-y-auto lg:scrollbar-gutter-both flex justify-center" />;`,
    (output) => {
      assert.match(output, MESSAGE_PATTERN);
    },
  );

  rule.invalid(
    "reports a scroller when scrollbar-gutter-both is applied conditionally",
    `const el = <div className={cn("overflow-y-auto flex justify-center", wide && "scrollbar-gutter-both")} />;`,
    (output) => {
      assert.match(output, MESSAGE_PATTERN);
    },
  );
});
