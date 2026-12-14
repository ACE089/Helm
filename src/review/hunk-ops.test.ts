import { describe, expect, it } from "vitest";
import type { GitDiffHunk } from "../bridge/types";
import { computeHunkFingerprints, hunkFingerprint } from "./hunk-ops";

const sampleHunk: GitDiffHunk = {
  header: "@@ -10,3 +10,4 @@",
  sectionHeading: "function greet()",
  oldStart: 10,
  oldCount: 3,
  newStart: 10,
  newCount: 4,
  lines: [
    { type: "context", oldLine: 10, newLine: 10, text: "function greet() {" },
    { type: "del", oldLine: 11, newLine: null, text: '  return "hi";' },
    { type: "add", oldLine: null, newLine: 11, text: '  const msg = "hello";' },
    { type: "add", oldLine: null, newLine: 12, text: "  return msg;" },
    { type: "context", oldLine: 12, newLine: 13, text: "}" },
  ],
};

describe("review diff fingerprints", () => {
  it("generates stable content fingerprints and disambiguates identical hunks", () => {
    const fp1 = hunkFingerprint(sampleHunk);
    const modified: GitDiffHunk = {
      ...sampleHunk,
      lines: sampleHunk.lines.map((l) =>
        l.type === "add" && l.newLine === 11 ? { ...l, text: '  const msg = "hey";' } : l,
      ),
    };
    expect(hunkFingerprint(modified)).not.toBe(fp1);

    const fps = computeHunkFingerprints([sampleHunk, sampleHunk]);
    expect(fps[0]).toBe(fp1);
    expect(fps[1]).toBe(`${fp1}#1`);
  });

});
