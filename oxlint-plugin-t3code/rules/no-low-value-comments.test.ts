import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-low-value-comments", {
  filename: "fixture.ts",
});

const jsRule = createOxlintRuleHarness("t3code/no-low-value-comments", {
  filename: "fixture.js",
});

describe("t3code/no-low-value-comments", () => {
  rule.valid(
    "allows lint/type directives and concise constraint comments up to 4 lines",
    `
      // oxlint-disable-next-line no-console -- CLI prints directly to stdout.
      console.log("ok");
      // @ts-expect-error fixture checks runtime fallback
      const count: number = "1";
      // Electron ignores CSS zoom on native traffic lights.
      // Reserve native points so reload does not shift them.
      // macOS reports 12pt dots with a 6pt radius.
      // Keep this matched to --workspace-topbar-height.
      const inset = 90;
    `,
  );

  rule.valid(
    "allows linked task markers, test markers, external issue refs, code-span refs, and license headers",
    `
      // TODO(#1234): drop legacy fallback after migration finishes.
      const legacyFallback = true;
      // FIXME: https://github.com/LyaQanYi/N1Code/issues/6
      const tracked = true;
      // regression: #19291 installer flag stayed set after restart
      const regressed = false;
      // quarantine: #4201 flaky on headless Wayland
      const quarantined = false;
      // Upstream tracked in oxc-project/oxc#27309.
      const externalRef = true;
      // Issue labels look like \`#1234\` in commit footers.
      const codeSpanRef = true;
      /** @public */
      export const READY = true;
      /**
       * SPDX-License-Identifier: MIT
       * Copyright (c) 2026 Contributors
       * Permission is hereby granted, free of charge, to any person obtaining a copy
       * of this software and associated documentation files, to deal in the Software
       * without restriction, including without limitation the rights to use and copy.
       */
      export const LICENSED = true;
    `,
  );

  jsRule.valid(
    "allows JSDoc type annotations in plain JavaScript files",
    `
      /** @param {string} name Display label for the channel. */
      export function formatChannel(name) {
        return name;
      }
    `,
  );

  rule.invalid(
    "reports section divider comments",
    `
      // ---- Window helpers ----
      export const x = 1;
    `,
    (output) => {
      assert.match(output, /Drop the section divider/);
    },
  );

  rule.invalid(
    "reports test step labels",
    `
      // Arrange
      const value = 1;
    `,
    (output) => {
      assert.match(output, /Drop the test step label/);
    },
  );

  rule.invalid(
    "reports task markers without an issue link",
    `
      // TODO: simplify this once the refactor lands.
      const value = 1;
    `,
    (output) => {
      assert.match(output, /Link the issue that tracks this/);
    },
  );

  rule.invalid(
    "reports bare issue or PR numbers outside task and test markers",
    `
      // Added in #1234 to avoid double rendering.
      const value = 1;
    `,
    (output) => {
      assert.match(output, /Drop the PR or issue number/);
    },
  );

  rule.invalid(
    "reports JSDoc type annotations in TypeScript files",
    `
      /** @param {string} name Display label for the channel. */
      export function formatChannel(name: string) {
        return name;
      }
    `,
    (output) => {
      assert.match(output, /Drop the JSDoc type; TypeScript already has it/);
    },
  );

  rule.invalid(
    "reports @public boilerplate comments",
    `
      /** @public Service construction is part of the canonical layer API. */
      export const make = () => ({});
    `,
    (output) => {
      assert.match(output, /Keep `@public` alone/);
    },
  );

  rule.invalid(
    "reports empty JSDoc tags without descriptions",
    `
      /**
       * @param value
       */
      export function identity(value: number) {
        return value;
      }
    `,
    (output) => {
      assert.match(output, /Drop the JSDoc tag that has no description/);
    },
  );

  rule.invalid(
    "reports commented-out code",
    `
      // const previous = compute(input);
      const current = 2;
    `,
    (output) => {
      assert.match(output, /Delete commented-out code/);
    },
  );

  rule.invalid(
    "reports comments that only restate the declaration name below them",
    `
      // Get current user count
      export function getUserCount() {
        return 0;
      }
    `,
    (output) => {
      assert.match(output, /it only repeats the name below it/);
    },
  );

  rule.invalid(
    "reports comments longer than 4 lines",
    `
      // Line one explains why this exists.
      // Line two adds extra background.
      // Line three keeps elaborating.
      // Line four adds historical context.
      // Line five pushes past the four-line cap.
      const value = 1;
    `,
    (output) => {
      assert.match(output, /Cut this to 4 lines or fewer/);
    },
  );
});
