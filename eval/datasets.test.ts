import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

/**
 * Promptfoo's CSV parser takes its record delimiter from the first line, so
 * a file mixing CRLF and LF fails to load at all - "Invalid Record Length"
 * - and the suite grades nothing. The datasets are CRLF; rows appended by a
 * script writing LF broke a full run on 20 Dec, and the CI eval would have
 * failed the same way on its next scheduled run.
 */
describe("eval datasets", () => {
  for (const file of ["golden-dataset.csv", "followup-dataset.csv"]) {
    it(`${file} ends every line the same way`, () => {
      const text = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
      const lines = text.split("\n").slice(0, -1);
      const crlf = lines.filter((line) => line.endsWith("\r")).length;
      assert.ok(
        crlf === 0 || crlf === lines.length,
        `${file}: ${crlf} of ${lines.length} lines are CRLF - mixed endings`,
      );
    });
  }
});
