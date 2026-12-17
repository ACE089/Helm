import { describe, expect, it } from "vitest";
import { formatSeconds } from "./format";

describe("formatSeconds", () => {
  it("formats sub-10s durations with one decimal place", () => {
    expect(formatSeconds(0)).toBe("0.0s");
    expect(formatSeconds(-500)).toBe("0.0s");
    expect(formatSeconds(420)).toBe("0.4s");
    expect(formatSeconds(9_940)).toBe("9.9s");
  });

  it("formats 10s to under 1m as whole seconds", () => {
    expect(formatSeconds(9_950)).toBe("10s");
    expect(formatSeconds(10_000)).toBe("10s");
    expect(formatSeconds(45_400)).toBe("45s");
    expect(formatSeconds(59_400)).toBe("59s");
  });

  it("formats minute-scale durations as minutes and seconds", () => {
    expect(formatSeconds(59_600)).toBe("1m");
    expect(formatSeconds(60_000)).toBe("1m");
    expect(formatSeconds(123_000)).toBe("2m 3s");
    expect(formatSeconds(1_888_000)).toBe("31m 28s");
  });

  it("formats hour-scale durations as hours and minutes", () => {
    expect(formatSeconds(3_599_600)).toBe("1h");
    expect(formatSeconds(3_600_000)).toBe("1h");
    expect(formatSeconds(3_720_000)).toBe("1h 2m");
    expect(formatSeconds(7_530_000)).toBe("2h 5m");
  });
});
