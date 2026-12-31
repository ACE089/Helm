import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EFFORT_LABELS } from "../harness";
import {
  EffortBoltIcon,
  EffortParticleSlider,
  clampStopIndex,
  computeEffortEnergy,
  prefersReducedMotion,
  resolveEffortIndex,
  snapPointerToStopIndex,
  stepEffortStopIndex,
  type EffortParticleOption,
} from "./EffortParticleSlider";
import { UnifiedModelEffortPill } from "./ModelEffortPill";

const CLAUDE_OPTIONS: EffortParticleOption[] = [
  { value: "", label: "默认" },
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "max", label: "最大" },
];

const ACP_OPTIONS: EffortParticleOption[] = [
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "xhigh", label: "超高" },
];

describe("EffortParticleSlider stop mapping and clamping", () => {
  it("clamps stop indices cleanly within bounds", () => {
    expect(clampStopIndex(-3, 5)).toBe(0);
    expect(clampStopIndex(2, 5)).toBe(2);
    expect(clampStopIndex(9, 5)).toBe(4);
    expect(clampStopIndex(Number.NaN, 5)).toBe(0);
    expect(clampStopIndex(2, 0)).toBe(0);
  });

  it("resolves controlled values to discrete stop indices with safe fallbacks", () => {
    expect(resolveEffortIndex(CLAUDE_OPTIONS, "")).toBe(0);
    expect(resolveEffortIndex(CLAUDE_OPTIONS, "medium")).toBe(2);
    expect(resolveEffortIndex(CLAUDE_OPTIONS, "max")).toBe(4);
    expect(resolveEffortIndex(CLAUDE_OPTIONS, "unknown-tier")).toBe(-1);
    expect(resolveEffortIndex(CLAUDE_OPTIONS, undefined)).toBe(-1);
    expect(resolveEffortIndex([], "high")).toBe(-1);
  });
});

describe("snapPointerToStopIndex", () => {
  const baseTrack = {
    rectLeft: 100,
    rectWidth: 232, // usable span = 232 - 32 = 200 -> stops at 116, 166, 216, 266, 316
    optionCount: 5,
    trackInset: 16,
  };

  it("snaps left and right track caps to edge stops", () => {
    expect(snapPointerToStopIndex({ ...baseTrack, clientX: 90 })).toBe(0);
    expect(snapPointerToStopIndex({ ...baseTrack, clientX: 116 })).toBe(0);
    expect(snapPointerToStopIndex({ ...baseTrack, clientX: 316 })).toBe(4);
    expect(snapPointerToStopIndex({ ...baseTrack, clientX: 345 })).toBe(4);
  });

  it("snaps intermediate pointer coordinates to nearest discrete stop", () => {
    expect(snapPointerToStopIndex({ ...baseTrack, clientX: 166 })).toBe(1);
    expect(snapPointerToStopIndex({ ...baseTrack, clientX: 214 })).toBe(2);
    expect(snapPointerToStopIndex({ ...baseTrack, clientX: 266 })).toBe(3);
    expect(snapPointerToStopIndex({ ...baseTrack, clientX: 295 })).toBe(4);
  });

  it("handles degenerate track dimensions and single-option sliders safely", () => {
    expect(
      snapPointerToStopIndex({
        clientX: 150,
        rectLeft: 100,
        rectWidth: 200,
        optionCount: 1,
      }),
    ).toBe(0);
    expect(
      snapPointerToStopIndex({
        clientX: 150,
        rectLeft: 100,
        rectWidth: 0,
        optionCount: 4,
      }),
    ).toBe(0);
    expect(
      snapPointerToStopIndex({
        clientX: Number.NaN,
        rectLeft: 100,
        rectWidth: 200,
        optionCount: 4,
      }),
    ).toBe(0);
  });
});

describe("stepEffortStopIndex", () => {
  it("computes clamped keyboard navigation steps", () => {
    expect(stepEffortStopIndex(0, "ArrowLeft", 5)).toBe(0);
    expect(stepEffortStopIndex(0, "ArrowRight", 5)).toBe(1);
    expect(stepEffortStopIndex(2, "ArrowUp", 5)).toBe(3);
    expect(stepEffortStopIndex(2, "ArrowDown", 5)).toBe(1);
    expect(stepEffortStopIndex(1, "PageUp", 5)).toBe(2);
    expect(stepEffortStopIndex(1, "PageDown", 5)).toBe(0);
    expect(stepEffortStopIndex(4, "ArrowRight", 5)).toBe(4);
    expect(stepEffortStopIndex(3, "Home", 5)).toBe(0);
    expect(stepEffortStopIndex(1, "End", 5)).toBe(4);
  });

  it("ignores non-slider keys and empty option lists", () => {
    expect(stepEffortStopIndex(2, "Enter", 5)).toBeNull();
    expect(stepEffortStopIndex(2, "Escape", 5)).toBeNull();
    expect(stepEffortStopIndex(2, "a", 5)).toBeNull();
    expect(stepEffortStopIndex(0, "ArrowRight", 0)).toBeNull();
  });
});

describe("computeEffortEnergy", () => {
  it("scales energy monotonically across effort tiers", () => {
    const eDefault = computeEffortEnergy(0, 5, "");
    const eLow = computeEffortEnergy(1, 5, "low");
    const eMedium = computeEffortEnergy(2, 5, "medium");
    const eHigh = computeEffortEnergy(3, 5, "high");
    const eMax = computeEffortEnergy(4, 5, "max");

    expect(eDefault).toBeLessThan(0.22);
    expect(eLow).toBeGreaterThan(eDefault);
    expect(eMedium).toBeGreaterThan(eLow);
    expect(eHigh).toBeGreaterThan(eMedium);
    expect(eMax).toBeGreaterThanOrEqual(eHigh);
    expect(eMax).toBeLessThanOrEqual(1);
  });
});

describe("EffortParticleSlider SSR & reduced-motion rendering", () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalWindow === undefined) {
      Reflect.deleteProperty(globalThis, "window");
    } else {
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  it("detects reduced motion safely without browser globals", () => {
    expect(prefersReducedMotion()).toBe(false);

    Object.defineProperty(globalThis, "window", {
      value: {
        matchMedia: (query: string) => ({
          matches: query === "(prefers-reduced-motion: reduce)",
        }),
      },
      configurable: true,
      writable: true,
    });
    expect(prefersReducedMotion()).toBe(true);
  });

  it("renders accessible slider markup across effort tiers", () => {
    const defaultHtml = renderToStaticMarkup(
      createElement(EffortParticleSlider, {
        options: CLAUDE_OPTIONS,
        value: "",
        subtitle: "思考强度",
        onReset: () => undefined,
        resetDisabled: true,
        onChange: () => undefined,
      }),
    );

    expect(defaultHtml).toContain('role="slider"');
    expect(defaultHtml).toContain('aria-label="思考强度"');
    expect(defaultHtml).toContain('aria-valuemin="0"');
    expect(defaultHtml).toContain('aria-valuemax="4"');
    expect(defaultHtml).toContain('aria-valuenow="0"');
    expect(defaultHtml).toContain('aria-valuetext="默认"');
    expect(defaultHtml).toContain("<canvas");
    expect(defaultHtml).toContain('data-effort-energy="0.14"');
    expect(defaultHtml).toContain('aria-label="重置为默认"');
    expect(defaultHtml).toContain("disabled");
    expect(defaultHtml).not.toMatch(/<button[^>]*class="[^"]*\b(?:border-line|bg-surface-2)\b/);
    expect(defaultHtml).toContain('aria-label="滑档选择" aria-pressed="true"');
    expect(defaultHtml).toContain('aria-label="列表选择" aria-pressed="false"');
    for (const label of ["默认", "低", "中", "高", "最大"]) {
      expect(defaultHtml).toContain(`>${label}</button>`);
    }
    expect(defaultHtml.match(/h-\[3\.5px\] w-\[3\.5px\]/g)?.length).toBe(4);

    const maxHtml = renderToStaticMarkup(
      createElement(EffortParticleSlider, {
        options: CLAUDE_OPTIONS,
        value: "max",
        subtitle: "Opus",
        onReset: () => undefined,
        resetDisabled: false,
        onChange: () => undefined,
      }),
    );

    expect(maxHtml).toContain('aria-valuenow="4"');
    expect(maxHtml).toContain('aria-valuetext="最大"');
    expect(maxHtml).toContain("Opus");
    expect(maxHtml).toContain('data-effort-energy="1.00"');
    expect(maxHtml).toContain("linear-gradient");

    const boltHtml = renderToStaticMarkup(createElement(EffortBoltIcon, { size: 14 }));
    expect(boltHtml).toContain("<svg");
    expect(boltHtml).toContain('width="14"');
  });

  it("renders ACP thought_level stops without fast-mode lightning bolt or reset button by default, and supports clickable model header", () => {
    const acpHtml = renderToStaticMarkup(
      createElement(EffortParticleSlider, {
        options: ACP_OPTIONS,
        value: "xhigh",
        subtitle: "Gemini 4 Neon",
        onSubtitleClick: () => undefined,
        onChange: () => undefined,
      }),
    );

    expect(acpHtml).toContain('aria-valuemax="3"');
    expect(acpHtml).toContain('aria-valuenow="3"');
    expect(acpHtml).toContain('aria-valuetext="超高"');
    expect(acpHtml).toContain("Gemini 4 Neon");
    expect(acpHtml).toContain('aria-label="切换模型（当前 Gemini 4 Neon）"');
    expect(acpHtml).not.toContain('aria-label="重置为默认"');
    expect(acpHtml).not.toContain('aria-label="开启快速模式"');
    expect(acpHtml).not.toContain("M13 2 4.5 13.5");
  });

  it("shows effort choices without selecting an unreported current level", () => {
    const html = renderToStaticMarkup(createElement(EffortParticleSlider, {
      options: ACP_OPTIONS,
      onChange: () => undefined,
    }));
    expect(html).toContain(">未知<");
    expect(html).toContain('role="listbox"');
    expect(html).not.toContain('aria-selected="true"');
    expect(html).not.toContain('role="slider"');
  });

  it.each([
    ["high"],
    ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
    ["", "low", "medium", "high", "xhigh", "max", "ultra", "custom-long-level"],
  ].map((values) => ({ values })))("aligns labels with dots and the thumb for $values", ({ values }) => {
    const html = renderToStaticMarkup(createElement(EffortParticleSlider, {
      options: values.map((value) => ({ value, label: EFFORT_LABELS[value] ?? (value || "自动") })),
      value: "high",
      onChange: () => undefined,
    }));
    const positions = (tag: string) =>
      Array.from(html.matchAll(new RegExp(`<${tag} [^>]*style="left:([^;"]+)`, "g")), (match) => match[1]);
    const labels = positions("button");
    expect(labels).toHaveLength(values.length);
    expect(new Set(labels).size).toBe(values.length);
    expect(labels.slice().sort()).toEqual(positions("span").sort());
    expect(positions("span").at(-1)).toBe(labels[values.indexOf("high")]);
    if (values.length === 1) expect(labels[0]).toContain("* 0.5");
    if (values.includes("persistent")) expect(html).toContain(">持续</button>");
  });

  it("restores list mode with the selected option and without a slider canvas", () => {
    vi.stubGlobal("localStorage", { getItem: () => "list" });
    const html = renderToStaticMarkup(createElement(EffortParticleSlider, {
      options: [{ value: "", label: "自动", headerLabel: "自动 · 高" }, ...ACP_OPTIONS],
      value: "xhigh",
      subtitle: "Test Model",
      onSubtitleClick: () => undefined,
      onChange: () => undefined,
    }));
    expect(html).toContain('aria-label="列表选择" aria-pressed="true"');
    expect(html).toContain('role="listbox" aria-label="思考强度"');
    expect(html.match(/role="option"/g)).toHaveLength(5);
    expect(html).toContain('aria-selected="true" title="超高"');
    expect(html).toContain("自动 · 高");
    expect(html).toContain('aria-label="切换模型（当前 Test Model）"');
    expect(html).not.toContain("<canvas");
  });

  it("renders safely under prefers-reduced-motion: reduce", () => {
    Object.defineProperty(globalThis, "window", {
      value: {
        matchMedia: () => ({ matches: true }),
      },
      configurable: true,
      writable: true,
    });

    const html = renderToStaticMarkup(
      createElement(EffortParticleSlider, {
        options: ACP_OPTIONS,
        value: "high",
        onChange: () => undefined,
      }),
    );

    expect(html).toContain('data-reduced-motion="true"');
    expect(html).toContain("motion-reduce:transition-none");
  });

  it("renders empty string when options array is empty", () => {
    const html = renderToStaticMarkup(
      createElement(EffortParticleSlider, {
        options: [],
        value: "",
        onChange: () => undefined,
      }),
    );
    expect(html).toBe("");
  });

  it("renders the Fast Mode toggle row inside EffortParticleSlider when showFastToggle is enabled", () => {
    const offHtml = renderToStaticMarkup(
      createElement(EffortParticleSlider, {
        options: CLAUDE_OPTIONS,
        value: "high",
        subtitle: "Opus 4.6",
        onSubtitleClick: () => undefined,
        showFastToggle: true,
        fastActive: false,
        onToggleFast: () => undefined,
        onChange: () => undefined,
      }),
    );
    expect(offHtml).toContain("快速模式");
    expect(offHtml).toContain('aria-label="开启快速模式"');
    expect(offHtml).toContain('aria-pressed="false"');
    expect(offHtml).toContain("M13 2 4.5 13.5");

    const onHtml = renderToStaticMarkup(
      createElement(EffortParticleSlider, {
        options: CLAUDE_OPTIONS,
        value: "high",
        subtitle: "Opus 4.6",
        onSubtitleClick: () => undefined,
        showFastToggle: true,
        fastActive: true,
        onToggleFast: () => undefined,
        onChange: () => undefined,
      }),
    );
    expect(onHtml).toContain('aria-label="关闭快速模式"');
    expect(onHtml).toContain('aria-pressed="true"');
    expect(onHtml).toContain('fill="currentColor"');
  });

  it("renders the active Fast Mode bolt indicator on UnifiedModelEffortPill trigger only when active", () => {
    const inactiveHtml = renderToStaticMarkup(
      createElement(UnifiedModelEffortPill, {
        modelLabel: "GPT-5.4",
        modelValue: "gpt-5.4",
        modelOptions: [{ value: "gpt-5.4", label: "GPT-5.4" }],
        onModelChange: () => undefined,
        effortOptions: ACP_OPTIONS,
        effortValue: "high",
        onEffortChange: () => undefined,
        showFastToggle: true,
        fastActive: false,
        onToggleFast: () => undefined,
        open: false,
        onOpenChange: () => undefined,
      }),
    );
    expect(inactiveHtml).toContain("GPT-5.4");
    expect(inactiveHtml).not.toContain("快速模式");

    const activeHtml = renderToStaticMarkup(
      createElement(UnifiedModelEffortPill, {
        modelLabel: "GPT-5.4",
        modelValue: "gpt-5.4",
        modelOptions: [{ value: "gpt-5.4", label: "GPT-5.4" }],
        onModelChange: () => undefined,
        effortOptions: ACP_OPTIONS,
        effortValue: "high",
        onEffortChange: () => undefined,
        showFastToggle: true,
        fastActive: true,
        onToggleFast: () => undefined,
        open: false,
        onOpenChange: () => undefined,
      }),
    );
    expect(activeHtml).toContain('title="GPT-5.4 · 快速模式"');
    expect(activeHtml).toContain("M13 2 4.5 13.5");
  });
});
