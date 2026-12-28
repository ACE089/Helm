import type { MediaPreviewItem } from "./MediaPreview";

export function isMermaidBlock(text: string, className = ""): boolean {
  const language = /(?:^|\s)language-([^\s]+)/i.exec(className)?.[1].toLowerCase();
  if (language === "mermaid") return true;
  if (language && !["text", "plaintext", "mmd"].includes(language)) return false;
  return /^\s*(?:%%[^\n]*\n\s*)*(?:(?:graph|flowchart)\s+(?:TD|TB|LR|RL|BT)\b|sequenceDiagram\b)/i.test(text);
}

export interface Diagram {
  image: MediaPreviewItem;
  width: number;
}

// Keep chart markup out of the document. Both the thumbnail and the lightbox
// consume the same self-contained image and never bind links or callbacks.
export async function renderDiagram(text: string): Promise<Diagram> {
  const { render } = await import("mermaid");
  const { svg } = await render("diagram", text, {
    availableWidth: 680,
    config: {
      startOnLoad: false, securityLevel: "stricter", imageLabels: false,
      linkSchemes: [], output: { cssVariables: false },
      limits: { maxSourceLength: 40_000, maxEdges: 400, maxNodes: 240, maxDepth: 16, maxOutputLength: 1_500_000 },
      theme: "base", fontFamily: "system-ui, sans-serif",
      themeVariables: {
        primaryColor: "#eff6ff", primaryBorderColor: "#94a3b8", primaryTextColor: "#1e293b",
        lineColor: "#64748b", edgeLabelBackground: "#ffffff",
      },
    },
  });
  const box = /\bviewBox="([^"]+)"/.exec(svg)?.[1].split(/\s+/).map(Number);
  if (!box || box.length !== 4 || !box.every(Number.isFinite) || box[2] <= 0 || box[3] <= 0) {
    throw new Error("Missing diagram dimensions");
  }
  const [x, y, width, height] = box;
  // Provide a bounded, high-resolution intrinsic size for PNG clipboard export.
  const scale = Math.min(2, 4096 / Math.max(width, height));
  const sized = svg.replace(/^<svg\b[^>]*>/, tag => {
    const attrs = tag.slice(0, -1).replace(/\s(?:width|height)="[^"]*"/g, "").replace(/max-width:[\d.]+px;?/, "");
    return `${attrs} width="${Math.ceil(width * scale)}" height="${Math.ceil(height * scale)}">` +
      `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="white"/>`;
  });
  const bytes = new TextEncoder().encode(sized);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return {
    width,
    image: { kind: "image", id: "diagram", label: "Mermaid", mediaType: "image/svg+xml", data: btoa(binary) },
  };
}
