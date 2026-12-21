import {
  MAX_TOOL_OUTPUT_IMAGES,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
} from "@n1code/shared/toolOutput";

export const DEFAULT_MAX_NDJSON_RECORD_CHARS =
  2 * MAX_TOOL_OUTPUT_IMAGES * MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 8 * 1024 * 1024;

export interface NdjsonFramerOutput {
  readonly lines: ReadonlyArray<string>;
  readonly droppedLengths: ReadonlyArray<number>;
}

/**
 * LF-delimited NDJSON framer with trailing CR stripping, bounded per-record accumulation,
 * and oversized record dropping. Call with `"\n"` at EOF to flush a trailing unterminated line.
 */
export function makeBoundedNdjsonFramer(
  maxRecordChars: number = DEFAULT_MAX_NDJSON_RECORD_CHARS,
): (chunk: string) => NdjsonFramerOutput {
  let parts: Array<string> = [];
  let bufferedLength = 0;
  let dropping = false;

  return (chunk: string) => {
    const lines: Array<string> = [];
    const droppedLengths: Array<number> = [];
    let start = 0;

    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const end = newline < 0 ? chunk.length : newline;
      const segmentLength = end - start;

      if (!dropping) {
        if (bufferedLength + segmentLength > maxRecordChars) {
          droppedLengths.push(bufferedLength + segmentLength);
          parts = [];
          bufferedLength = 0;
          dropping = true;
        } else if (segmentLength > 0) {
          parts.push(start === 0 && end === chunk.length ? chunk : chunk.slice(start, end));
          bufferedLength += segmentLength;
        }
      }

      if (newline < 0) break;

      if (!dropping && bufferedLength > 0) {
        const raw = parts.length === 1 ? parts[0]! : parts.join("");
        lines.push(raw.endsWith("\r") ? raw.slice(0, -1) : raw);
      }
      parts = [];
      bufferedLength = 0;
      dropping = false;
      start = newline + 1;
    }

    return { lines, droppedLengths };
  };
}
