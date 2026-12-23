import { msg } from "./locale";

const system = '"SF Pro Text", "Platform Chinese", -apple-system, BlinkMacSystemFont, system-ui, sans-serif';
const mono = '"SF Mono", ui-monospace, Menlo, monospace';

export const UI_FONTS = [
  { value: "system", get label() { return msg("系统"); }, fontFamily: system },
  { value: "pingfang", get label() { return msg("苹方 SC"); }, fontFamily: '"SF Pro Text", "Platform Chinese", "PingFang SC", -apple-system, BlinkMacSystemFont, system-ui, sans-serif' },
  { value: "songti", get label() { return msg("宋体 · Georgia"); }, fontFamily: 'Georgia, "Songti SC", STSong, serif' },
  { value: "inter", get label() { return msg("冬青黑体 · Inter"); }, fontFamily: 'Inter, "Hiragino Sans GB", "Platform Chinese", -apple-system, BlinkMacSystemFont, system-ui, sans-serif' },
  { value: "avenir", get label() { return msg("圆体 · Avenir Next"); }, fontFamily: '"Avenir Next", "Yuanti SC", "Platform Chinese", -apple-system, BlinkMacSystemFont, system-ui, sans-serif' },
  { value: "geist", get label() { return msg("苹方 · Geist"); }, fontFamily: 'Geist, "Platform Chinese", -apple-system, BlinkMacSystemFont, system-ui, sans-serif' },
] as const;

export const CODE_FONTS = [
  { value: "system", get label() { return msg("系统等宽"); }, fontFamily: mono },
  { value: "fira", label: "Fira Code", fontFamily: `"Fira Code", ${mono}` },
  { value: "jetbrains", label: "JetBrains Mono", fontFamily: `"JetBrains Mono", ${mono}` },
  { value: "idea", label: "JetBrains Mono (IDEA)", fontFamily: `"JetBrains Mono NL", "Platform Chinese", ${mono}` },
  { value: "plex", label: "IBM Plex Mono", fontFamily: `"IBM Plex Mono", ${mono}` },
  { value: "menlo", label: "Menlo", fontFamily: "Menlo, monospace" },
] as const;

export interface Typography {
  uiFont: typeof UI_FONTS[number]["value"];
  codeFont: typeof CODE_FONTS[number]["value"];
  uiFontSize: number;
  codeFontSize: number;
}

export const FONT_SIZES = {
  uiFontSize: { min: 13, max: 18, initial: 15 },
  codeFontSize: { min: 11, max: 22, initial: 14 },
};

export const DEFAULT_TYPOGRAPHY: Typography = {
  uiFont: "system",
  codeFont: "system",
  uiFontSize: FONT_SIZES.uiFontSize.initial,
  codeFontSize: FONT_SIZES.codeFontSize.initial,
};

function validSize(value: unknown, { min, max, initial }: typeof FONT_SIZES.uiFontSize) {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : initial;
}

export function readTypography(raw: Partial<Typography>): Typography {
  return {
    uiFont: UI_FONTS.find(f => f.value === raw.uiFont)?.value ?? "system",
    codeFont: CODE_FONTS.find(f => f.value === raw.codeFont)?.value ?? "system",
    uiFontSize: validSize(raw.uiFontSize, FONT_SIZES.uiFontSize),
    codeFontSize: validSize(raw.codeFontSize, FONT_SIZES.codeFontSize),
  };
}

export function codeFamily(value: Typography["codeFont"]) {
  return CODE_FONTS.find(f => f.value === value)?.fontFamily ?? mono;
}

export function applyTypography({ uiFont, codeFont, uiFontSize, codeFontSize }: Typography) {
  const style = document.documentElement.style;
  style.setProperty("--font-sans", UI_FONTS.find(f => f.value === uiFont)?.fontFamily ?? system);
  style.setProperty("--font-mono", codeFamily(codeFont));
  style.setProperty("--code-ligatures", codeFont === "idea" ? "none" : "normal");
  style.setProperty("--code-font-features", codeFont === "idea" ? '"calt" 0, "liga" 0' : "normal");
  style.setProperty("--prose-size", uiFontSize + "px");
  style.setProperty("--code-size", codeFontSize + "px");
  style.setProperty("--code-line-height", Math.round(codeFontSize * 1.6) + "px");
}
