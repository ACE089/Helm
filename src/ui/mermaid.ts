import type { MediaPreviewItem } from "./MediaPreview";

export type DiagramTheme = "light" | "dark";

const MERMAID_HEADER_RE =
  /^\s*(?:---[\s\S]*?---\s*)?(?:%%[^\n]*\n\s*)*(?:(?:graph|flowchart)\s+(?:TD|TB|LR|RL|BT)\b|sequenceDiagram\b|classDiagram(?:-v2)?\b|stateDiagram(?:-v2)?\b|erDiagram\b|gitGraph\b|gantt\b|mindmap\b|quadrantChart\b|xychart-beta\b|architecture-beta\b|sankey-beta\b|block-beta\b|C4(?:Context|Container|Component|Dynamic|Deployment)\b|pie(?:\s+showData\b|\s+title\b|\s*\r?\n))/i;

const CANVAS_PAD = 20;
const MAX_CACHE_ENTRIES = 64;

const THEME_PRESETS = {
  light: {
    mermaidTheme: "default" as const,
    background: "#fafbfd",
    themeVariables: {
      background: "#fafbfd",
      mainBkg: "#ffffff",
      primaryColor: "#eef4ff",
      primaryBorderColor: "#5b7cfa",
      primaryTextColor: "#0f172a",
      nodeBorder: "#7a90b8",
      nodeTextColor: "#0f172a",
      textColor: "#0f172a",
      titleColor: "#0f172a",
      secondaryColor: "#f1f5f9",
      secondaryBorderColor: "#cbd5e1",
      secondaryTextColor: "#334155",
      tertiaryColor: "#f8fafc",
      tertiaryBorderColor: "#cbd5e1",
      tertiaryTextColor: "#334155",
      lineColor: "#64748b",
      actorLineColor: "#cbd5e1",
      signalColor: "#475569",
      signalTextColor: "#0f172a",
      edgeLabelBackground: "#ffffff",
      clusterBkg: "#f1f5f9",
      clusterBorder: "#cbd5e1",
      noteBkgColor: "#fefce8",
      noteBorderColor: "#eab308",
      noteTextColor: "#422006",
      bkgColorArray: ["#eff6ff", "#ecfdf5", "#f5f3ff", "#fffbeb", "#ecfeff", "#fff1f2"],
      borderColorArray: ["#60a5fa", "#34d399", "#a78bfa", "#f59e0b", "#22d3ee", "#fb7185"],
      strokeWidth: 1.5,
      clusterStrokeWidth: 1.25,
      radius: 14,
      diamondRadius: 6,
      fontWeight: 500,
      dropShadow: "drop-shadow(0 2px 6px rgb(15 23 42 / 0.06))",
    },
  },
  dark: {
    mermaidTheme: "dark" as const,
    background: "#16171c",
    themeVariables: {
      background: "#16171c",
      mainBkg: "#21232d",
      primaryColor: "#252b42",
      primaryBorderColor: "#7c93f5",
      primaryTextColor: "#edf0f7",
      nodeBorder: "#6477a8",
      nodeTextColor: "#edf0f7",
      textColor: "#edf0f7",
      titleColor: "#edf0f7",
      secondaryColor: "#1d1f28",
      secondaryBorderColor: "#3b4154",
      secondaryTextColor: "#cbd5e1",
      tertiaryColor: "#252834",
      tertiaryBorderColor: "#474e66",
      tertiaryTextColor: "#e2e8f0",
      lineColor: "#8b97ad",
      actorLineColor: "#475066",
      signalColor: "#94a3b8",
      signalTextColor: "#edf0f7",
      edgeLabelBackground: "#1b1d25",
      clusterBkg: "#1b1d26",
      clusterBorder: "#3a4156",
      noteBkgColor: "#2e2816",
      noteBorderColor: "#ca8a04",
      noteTextColor: "#fef08a",
      bkgColorArray: ["#1b2538", "#162b24", "#231f38", "#2d2515", "#152a30", "#301c22"],
      borderColorArray: ["#5580cc", "#3ea37e", "#7d6bc2", "#b8892d", "#3a9ab0", "#c05d72"],
      strokeWidth: 1.5,
      clusterStrokeWidth: 1.25,
      radius: 14,
      diamondRadius: 6,
      fontWeight: 500,
      dropShadow: "drop-shadow(0 3px 10px rgb(0 0 0 / 0.36))",
    },
  },
};

export function getDiagramSurfaceColor(theme: DiagramTheme): string {
  return THEME_PRESETS[theme].background;
}

export function isMermaidBlock(text: string, className = ""): boolean {
  const language = /(?:^|\s)language-([^\s]+)/i.exec(className)?.[1].toLowerCase();
  if (language === "mermaid") return true;
  if (language && !["text", "plaintext", "mmd"].includes(language)) return false;
  return MERMAID_HEADER_RE.test(text);
}

export interface Diagram {
  image: MediaPreviewItem;
  width: number;
  height: number;
  theme: DiagramTheme;
}

const diagramCache = new Map<string, Diagram>();

export function clearDiagramCacheForTests(): void {
  diagramCache.clear();
}

function roundBoxCorners(svg: string): string {
  return svg
    .replace(
      /(<g\b[^>]*class="[^"]*\bcluster\b[^"]*"[^>]*><rect\b)([^>]*?)(\/?>)/g,
      (match, prefix: string, attrs: string, close: string) =>
        /\brx=/.test(attrs) ? match : `${prefix}${attrs} rx="12" ry="12"${close}`,
    )
    .replace(
      /(<g\b[^>]*class="[^"]*\bnode\b[^"]*"[^>]*><rect\b)([^>]*?)(\/?>)/g,
      (match, prefix: string, attrs: string, close: string) =>
        /\brx=/.test(attrs) ? match : `${prefix}${attrs} rx="8" ry="8"${close}`,
    )
    .replace(
      /(<rect\b[^>]*class="[^"]*\bnote\b[^"]*")([^>]*?)(\/?>)/g,
      (match, prefix: string, attrs: string, close: string) =>
        /\brx=/.test(attrs) ? match : `${prefix}${attrs} rx="6" ry="6"${close}`,
    );
}

// Keep chart markup out of the document. Both the inline canvas and the lightbox
// consume the same self-contained SVG image and never bind links or callbacks.
export async function renderDiagram(text: string, theme: DiagramTheme = "light"): Promise<Diagram> {
  const cacheKey = `${theme}\0${text}`;
  const cached = diagramCache.get(cacheKey);
  if (cached) {
    diagramCache.delete(cacheKey);
    diagramCache.set(cacheKey, cached);
    return cached;
  }

  const preset = THEME_PRESETS[theme];
  const { render } = await import("mermaid");
  const { svg } = await render("diagram", text, {
    config: {
      startOnLoad: false,
      securityLevel: "stricter",
      imageLabels: false,
      linkSchemes: [],
      output: { cssVariables: false },
      limits: {
        maxSourceLength: 40_000,
        maxEdges: 400,
        maxNodes: 240,
        maxDepth: 16,
        maxOutputLength: 1_500_000,
      },
      theme: preset.mermaidTheme,
      lineHops: "arc",
      fontFamily: '"SF Pro Text", "PingFang SC", -apple-system, BlinkMacSystemFont, system-ui, sans-serif',
      fontSize: 13.5,
      flowchart: {
        padding: 14,
        nodeSpacing: 44,
        rankSpacing: 50,
      },
      themeVariables: preset.themeVariables,
    },
  });
  const box = /\bviewBox="([^"]+)"/.exec(svg)?.[1].split(/\s+/).map(Number);
  if (!box || box.length !== 4 || !box.every(Number.isFinite) || box[2] <= 0 || box[3] <= 0) {
    throw new Error("Missing diagram dimensions");
  }
  const [x, y, rawWidth, rawHeight] = box;
  const vx = x - CANVAS_PAD;
  const vy = y - CANVAS_PAD;
  const vw = rawWidth + CANVAS_PAD * 2;
  const vh = rawHeight + CANVAS_PAD * 2;
  const width = Math.ceil(vw);
  const height = Math.ceil(vh);

  const polished = roundBoxCorners(svg).replace(/^<svg\b[^>]*>/, (tag) => {
    const attrs = tag
      .slice(0, -1)
      .replace(/\s(?:width|height|viewBox)="[^"]*"/g, "")
      .replace(/max-width:[\d.]+px;?/, "");
    return (
      `${attrs} viewBox="${vx} ${vy} ${vw} ${vh}" width="${width}" height="${height}">` +
      `<rect x="${vx}" y="${vy}" width="${vw}" height="${vh}" fill="${preset.background}"/>`
    );
  });
  const bytes = new TextEncoder().encode(polished);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  const diagram: Diagram = {
    width,
    height,
    theme,
    image: {
      kind: "image",
      id: `diagram-${theme}`,
      label: "Mermaid",
      mediaType: "image/svg+xml",
      data: btoa(binary),
    },
  };
  if (diagramCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = diagramCache.keys().next().value;
    if (oldest !== undefined) diagramCache.delete(oldest);
  }
  diagramCache.set(cacheKey, diagram);
  return diagram;
}
