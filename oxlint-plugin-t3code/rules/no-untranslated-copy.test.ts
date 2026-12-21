import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-untranslated-copy", {
  filename: "apps/web/src/components/Example.tsx",
});

const UNTRANSLATED_COPY_PATTERN = /Untranslated copy\./;

describe("t3code/no-untranslated-copy", () => {
  rule.valid(
    "allows text wrapped in translation components and non-copy elements",
    `
      const el = (
        <div>
          <T>Save changes</T>
          <Var>Display name</Var>
          <Num>{42}</Num>
          <kbd>Enter</kbd>
          <Kbd>Save</Kbd>
          <pre>Hello world</pre>
          <code>npm run build</code>
        </div>
      );
    `,
  );

  rule.valid(
    "allows proper nouns, acronyms, key names, URLs, code tokens, and Tailwind class lists",
    `
      const el = (
        <div>
          <span>N1 Code</span>
          <span>GitHub</span>
          <span>TypeScript</span>
          <span>SSH</span>
          <span>Enter</span>
          <span>https://example.com</span>
          <span>foo-bar</span>
          <div className="flex items-center gap-2" data-state="Open panel" />
        </div>
      );
    `,
  );

  rule.valid(
    "allows translated props, calls, object properties, and parameter defaults",
    `
      function Panel({ emptyLabel = m(msg("No items")) }: { emptyLabel?: string }) {
        const config = {
          title: m(msg("Settings")),
          description: gt\`Manage preferences\`,
          id: "Save changes",
        };
        announce(m(msg("Saved successfully")));
        document.body.setAttribute("aria-label", gt\`Close panel\`);
        document.body.setAttribute("data-testid", "Save changes");
        return <input placeholder={gt\`Search files\`} aria-label={emptyLabel} data-id={config.id} />;
      }
    `,
  );

  rule.valid(
    "allows error payloads, error message getters, log labels, and literal-union return types",
    `
      class CustomFailureError extends Error {
        constructor(_opts: { message: string }) {
          super();
        }
        override get message() {
          return "Socket closed unexpectedly.";
        }
      }
      type PanelMode = "Open panel" | "Closed panel" | null;
      function getMode(): PanelMode {
        return "Open panel";
      }
      function getInlineMode(): "Ready now" | undefined {
        return "Ready now";
      }
      function getClassName() {
        return "flex items-center gap-2";
      }
      const err = new CustomFailureError({ message: "Socket closed unexpectedly" });
      runAtomCommand({ label: "Refresh threads" });
      const opts = { label: "Sync repository", reportFailure: true };
    `,
  );

  rule.invalid(
    "reports untranslated JSX text",
    `const el = <button>Save changes</button>;`,
    (output) => {
      assert.match(output, UNTRANSLATED_COPY_PATTERN);
    },
  );

  rule.invalid(
    "reports OK as translatable JSX text",
    `const el = <button>OK</button>;`,
    (output) => {
      assert.match(output, UNTRANSLATED_COPY_PATTERN);
    },
  );

  rule.invalid(
    "reports proper nouns mixed with translatable copy",
    `const el = <p>Connect to GitHub account</p>;`,
    (output) => {
      assert.match(output, UNTRANSLATED_COPY_PATTERN);
    },
  );

  rule.invalid(
    "reports plain English sentences inside code tags",
    `const el = <code>Run the build first</code>;`,
    (output) => {
      assert.match(output, UNTRANSLATED_COPY_PATTERN);
    },
  );

  rule.invalid(
    "reports untranslated JSX expression containers including conditionals and fallbacks",
    `const el = <p>{busy ? "Saving changes" : (custom ?? "Save changes")}</p>;`,
    (output) => {
      assert.match(output, UNTRANSLATED_COPY_PATTERN);
    },
  );

  rule.invalid(
    "reports untranslated copy JSX attributes and copy-suffix props",
    `const el = <Dialog placeholder="Search files" emptyLabel="No items found" />;`,
    (output) => {
      assert.match(output, UNTRANSLATED_COPY_PATTERN);
    },
  );

  rule.invalid(
    "reports untranslated copy passed to setAttribute, dialogs, and copy setters",
    `
      element.setAttribute("aria-label", "Close dialog");
      announce("Thread archived");
      setError("Unable to connect");
    `,
    (output) => {
      assert.match(output, UNTRANSLATED_COPY_PATTERN);
    },
  );

  rule.invalid(
    "reports functions returning capitalized English copy sentences",
    `
      function emptyMessage(hasFilter: boolean) {
        return hasFilter ? "No matching threads found." : "Create a new thread.";
      }
    `,
    (output) => {
      assert.match(output, UNTRANSLATED_COPY_PATTERN);
    },
  );

  rule.invalid(
    "reports untranslated copy properties on plain objects",
    `const item = { title: "Workspace settings", emptyMessage: "Nothing to show" };`,
    (output) => {
      assert.match(output, UNTRANSLATED_COPY_PATTERN);
    },
  );

  rule.invalid(
    "reports untranslated copy parameter defaults",
    `function List({ emptyLabel = "No results found" }: { emptyLabel?: string }) { return emptyLabel; }`,
    (output) => {
      assert.match(output, UNTRANSLATED_COPY_PATTERN);
    },
  );
});
