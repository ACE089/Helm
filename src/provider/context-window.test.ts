import { describe, expect, it } from "vitest";
import { formatTokenSetting, parseAutoCompactWindow, parseContextWindow } from "./context-window";

describe("parseContextWindow", () => {
  it("returns null for empty input", () => {
    expect(parseContextWindow("")).toEqual({ ok: true, value: null });
    expect(parseContextWindow("   ")).toEqual({ ok: true, value: null });
  });

  it("parses plain integers", () => {
    expect(parseContextWindow("200000")).toEqual({ ok: true, value: 200000 });
    expect(parseContextWindow("16000")).toEqual({ ok: true, value: 16000 });
    expect(parseContextWindow("10000000")).toEqual({ ok: true, value: 10000000 });
  });

  it("parses k/m suffixes case-insensitively with decimals", () => {
    expect(parseContextWindow("200k")).toEqual({ ok: true, value: 200000 });
    expect(parseContextWindow("256K")).toEqual({ ok: true, value: 256000 });
    expect(parseContextWindow("1m")).toEqual({ ok: true, value: 1000000 });
    expect(parseContextWindow("1.5m")).toEqual({ ok: true, value: 1500000 });
    expect(parseContextWindow("1.1m")).toEqual({ ok: true, value: 1100000 });
    expect(parseContextWindow("16k")).toEqual({ ok: true, value: 16000 });
    expect(parseContextWindow("10000k")).toEqual({ ok: true, value: 10000000 });
  });

  it("rejects out-of-range results", () => {
    for (const raw of ["15999", "10000001", "15.999k", "10.000001m"]) {
      expect(parseContextWindow(raw)).toEqual({
        ok: false,
        error: "上下文长度需在 16000 到 10000000 tokens 之间",
      });
    }
  });

  it("rejects unparseable input", () => {
    for (const raw of ["abc", "1.5", "-5", "200kb", "1e6", "200 k"]) {
      expect(parseContextWindow(raw)).toEqual({
        ok: false,
        error: "上下文长度格式不正确，可填 200000、200k 或 1m",
      });
    }
  });
});

describe("parseAutoCompactWindow", () => {
  it("accepts empty and token counts and rejects invalid and out of range values", () => {
    expect(parseAutoCompactWindow("")).toEqual({ ok: true, value: null });
    expect(parseAutoCompactWindow("600k")).toEqual({ ok: true, value: 600000 });
    expect(parseAutoCompactWindow("1m")).toEqual({ ok: true, value: 1000000 });
    expect(parseAutoCompactWindow("99999")).toEqual({ ok: false, error: "自动压缩长度需在 100000 到 10000000 tokens 之间" });
    expect(parseAutoCompactWindow("oops")).toEqual({ ok: false, error: "自动压缩长度格式不正确，可填 200000、200k 或 1m" });
    expect(formatTokenSetting(1_000_000)).toBe("1M");
    expect(formatTokenSetting(600_000)).toBe("600k");
  });
});
