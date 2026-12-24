import { describe, expect, it } from "vitest";
import {
  buildSvgDataUrl,
  getBinaryMediaKind,
  getTextPreviewKind,
  isTsvFile,
  parseDelimitedTable,
  withCacheStamp,
} from "./file-preview";

describe("file-preview helpers", () => {
  it("classifies previewable text files accurately", () => {
    const base = { isBinary: false, isImage: false, mediaType: null, language: null };
    expect(getTextPreviewKind({ ...base, name: "README.md", path: "README.md" })).toBe("markdown");
    expect(getTextPreviewKind({ ...base, name: "guide.mdx", path: "docs/guide.mdx" })).toBe("markdown");
    expect(getTextPreviewKind({ ...base, name: "demo.html", path: "demo.html" })).toBe("html");
    expect(getTextPreviewKind({ ...base, name: "page.HTM", path: "page.HTM" })).toBe("html");
    expect(getTextPreviewKind({ ...base, name: "logo.svg", path: "assets/logo.svg", mediaType: "image/svg+xml" })).toBe("svg");
    expect(getTextPreviewKind({ ...base, name: "data.csv", path: "data.csv" })).toBe("csv");
    expect(getTextPreviewKind({ ...base, name: "data.tsv", path: "data.tsv" })).toBe("csv");
    expect(getTextPreviewKind({ ...base, name: "app.ts", path: "src/app.ts", language: "typescript" })).toBeNull();
    expect(getTextPreviewKind({ ...base, name: "page.html", path: "page.html", isBinary: true })).toBeNull();
    expect(isTsvFile({ name: "metrics.tsv", path: "metrics.tsv" })).toBe(true);
    expect(isTsvFile({ name: "metrics.csv", path: "metrics.csv" })).toBe(false);
  });

  it("classifies binary media files accurately", () => {
    expect(getBinaryMediaKind({ name: "a.gif", path: "a.gif", isImage: true, mediaType: "image/gif" })).toBe("image");
    expect(getBinaryMediaKind({ name: "a.mp4", path: "a.mp4", isImage: false, mediaType: "video/mp4" })).toBe("video");
    expect(getBinaryMediaKind({ name: "a.mp3", path: "a.mp3", isImage: false, mediaType: "audio/mpeg" })).toBe("audio");
    expect(getBinaryMediaKind({ name: "a.pdf", path: "a.pdf", isImage: false, mediaType: "application/pdf" })).toBe("pdf");
    expect(getBinaryMediaKind({ name: "a.bin", path: "a.bin", isImage: false, mediaType: null })).toBeNull();
  });

  it("appends cache-busting stamps only to non-inline URLs", () => {
    expect(withCacheStamp("helm-media://localhost/abc", "f:1.2:90:1")).toBe(
      "helm-media://localhost/abc?v=f%3A1.2%3A90%3A1",
    );
    expect(withCacheStamp("helm-preview://localhost/abc/index.html?x=1", "s1")).toBe(
      "helm-preview://localhost/abc/index.html?x=1&v=s1",
    );
    expect(withCacheStamp("data:image/gif;base64,R0lGOD", "s1")).toBe("data:image/gif;base64,R0lGOD");
    expect(withCacheStamp("blob:http://localhost/123", "s1")).toBe("blob:http://localhost/123");
    expect(withCacheStamp(null, "s1")).toBeNull();
  });

  it("builds safe SVG data URLs only for valid SVG markup and injects missing xmlns", () => {
    const url = buildSvgDataUrl('<svg viewBox="0 0 10 10"><circle r="4"/></svg>');
    expect(url).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
    const decoded = decodeURIComponent(url!.split(",")[1]);
    expect(decoded).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(decoded).toContain("<circle");
    expect(buildSvgDataUrl("<svg/>")).toContain("xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22");
    expect(buildSvgDataUrl("not an svg")).toBeNull();
    expect(buildSvgDataUrl("")).toBeNull();
  });

  it("parses RFC 4180 CSV and TSV including quotes, escaped quotes, newlines, row caps, and truncation", () => {
    const csv = '\uFEFFname,note,score\r\n"Alice, Jr.","line 1\nline ""2""",98\nBob,plain,85\n';
    const parsed = parseDelimitedTable(csv, ",");
    expect(parsed.headers).toEqual(["name", "note", "score"]);
    expect(parsed.rows).toEqual([
      ["Alice, Jr.", 'line 1\nline "2"', "98"],
      ["Bob", "plain", "85"],
    ]);
    expect(parsed.totalRows).toBe(2);
    expect(parsed.columnCount).toBe(3);
    expect(parsed.truncated).toBe(false);

    // Rows beyond maxRows must not inject ghost columns into columnCount.
    const wideTail = "a,b\n1,2\n3,4\n5,6,7,8,9\n";
    const cappedCsv = parseDelimitedTable(wideTail, ",", 2);
    expect(cappedCsv.columnCount).toBe(2);
    expect(cappedCsv.rows).toEqual([["1", "2"], ["3", "4"]]);
    expect(cappedCsv.truncated).toBe(true);

    // Truncated source drops partial final line.
    const partialCsv = parseDelimitedTable("a,b\n1,2\n3,partial", ",", 10, true);
    expect(partialCsv.rows).toEqual([["1", "2"]]);

    // TSV leading quote does not swallow subsequent rows.
    const tsv = 'id\tdesc\n1\t"5 inch bolt\n2\tnormal\n3\t"quoted"';
    const parsedTsv = parseDelimitedTable(tsv, "\t", 10);
    expect(parsedTsv.rows).toEqual([
      ["1", '"5 inch bolt'],
      ["2", "normal"],
      ["3", "quoted"],
    ]);
  });
});
