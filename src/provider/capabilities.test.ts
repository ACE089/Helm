import { describe, expect, it } from "vitest";
import {
  extractKnownTiers,
  parseCapabilities,
  serializeEffortTiers,
  toggleEffortTier,
} from "./capabilities";

describe("capabilities", () => {
  it("treats empty or whitespace values as empty tiers", () => {
    expect(parseCapabilities(null)).toEqual({
      kind: "tiers",
      tiers: { basic: false, xhigh: false, max: false },
    });
    expect(parseCapabilities("   ")).toEqual({
      kind: "tiers",
      tiers: { basic: false, xhigh: false, max: false },
    });
    expect(serializeEffortTiers({ basic: false, xhigh: false, max: false })).toBe("");
  });

  it("round-trips standard effort tier combinations", () => {
    const cases: [string, { basic: boolean; xhigh: boolean; max: boolean }][] = [
      ["effort", { basic: true, xhigh: false, max: false }],
      ["effort,max_effort", { basic: true, xhigh: false, max: true }],
      ["effort,xhigh_effort", { basic: true, xhigh: true, max: false }],
      ["effort,xhigh_effort,max_effort", { basic: true, xhigh: true, max: true }],
    ];
    for (const [raw, tiers] of cases) {
      expect(parseCapabilities(raw)).toEqual({ kind: "tiers", tiers });
      expect(serializeEffortTiers(tiers)).toBe(raw);
    }
  });

  it("maintains basic dependency when toggling tiers", () => {
    const afterMax = toggleEffortTier({ basic: false, xhigh: false, max: false }, "max");
    expect(afterMax).toEqual({ basic: true, xhigh: false, max: true });
    expect(serializeEffortTiers(afterMax)).toBe("effort,max_effort");

    const afterClearBasic = toggleEffortTier(afterMax, "basic");
    expect(afterClearBasic).toEqual({ basic: false, xhigh: false, max: false });
    expect(serializeEffortTiers(afterClearBasic)).toBe("");

    const afterXhigh = toggleEffortTier({ basic: false, xhigh: false, max: false }, "xhigh");
    expect(afterXhigh).toEqual({ basic: true, xhigh: true, max: false });
  });

  it("marks non-standard or scoped strings as custom and cleans up on extractKnownTiers", () => {
    expect(parseCapabilities("effort,high_effort,max_effort")).toEqual({
      kind: "custom",
      raw: "effort,high_effort,max_effort",
    });
    expect(parseCapabilities("glm-5.3=effort,max_effort")).toEqual({
      kind: "custom",
      raw: "glm-5.3=effort,max_effort",
    });
    expect(parseCapabilities("max_effort")).toEqual({
      kind: "custom",
      raw: "max_effort",
    });

    const extracted = extractKnownTiers("effort,high_effort,max_effort");
    expect(extracted).toEqual({ basic: true, xhigh: false, max: true });
    expect(serializeEffortTiers(extracted)).toBe("effort,max_effort");

    expect(extractKnownTiers("glm-5.3=effort,max_effort;-xhigh_effort")).toEqual({
      basic: true,
      xhigh: false,
      max: true,
    });
  });
});
