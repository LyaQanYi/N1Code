import { assert, describe, it } from "@effect/vitest";

import { makeBoundedNdjsonFramer } from "./ndjsonFramer.ts";

describe("makeBoundedNdjsonFramer", () => {
  it("frames LF and split CRLF lines across arbitrary chunk boundaries and flushes trailing lines", () => {
    const frame = makeBoundedNdjsonFramer(64);
    assert.deepEqual(frame('{"a":1}\r'), { lines: [], droppedLengths: [] });
    assert.deepEqual(frame('\n{"b":'), { lines: ['{"a":1}'], droppedLengths: [] });
    assert.deepEqual(frame('2}\n{"c":3}'), { lines: ['{"b":2}'], droppedLengths: [] });
    assert.deepEqual(frame("\n"), { lines: ['{"c":3}'], droppedLengths: [] });
  });

  it("drops oversized lines across multiple chunks and recovers cleanly on the next newline", () => {
    const frame = makeBoundedNdjsonFramer(16);
    assert.deepEqual(frame("0123456789"), { lines: [], droppedLengths: [] });
    assert.deepEqual(frame("abcdefg"), { lines: [], droppedLengths: [17] });
    assert.deepEqual(frame("still-dropped-until-lf"), { lines: [], droppedLengths: [] });
    assert.deepEqual(frame('tail\n{"ok":true}\n'), {
      lines: ['{"ok":true}'],
      droppedLengths: [],
    });
  });
});
