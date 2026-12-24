import type { WorkspaceFileContent } from "../bridge/types";

export type TextPreviewKind = "markdown" | "html" | "svg" | "csv";
export type BinaryMediaKind = "image" | "video" | "audio" | "pdf";

export interface ParsedDelimitedTable {
  headers: string[];
  rows: string[][];
  totalRows: number;
  columnCount: number;
  truncated: boolean;
}

const DEFAULT_MAX_TABLE_ROWS = 1000;

function fileExt(nameOrPath: string): string {
  const clean = nameOrPath.split(/[?#]/, 1)[0];
  const base = clean.slice(clean.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** Return the rich-preview category for text-based files that support Source / Preview switching. */
export function getTextPreviewKind(
  file: Pick<WorkspaceFileContent, "name" | "path" | "language" | "mediaType" | "isBinary" | "isImage">,
): TextPreviewKind | null {
  if (file.isBinary || file.isImage) return null;
  const lang = file.language?.toLowerCase();
  const ext = fileExt(file.name || file.path);

  if (lang === "markdown" || ext === "md" || ext === "mdx" || ext === "markdown") {
    return "markdown";
  }
  if (lang === "html" || ext === "html" || ext === "htm") {
    return "html";
  }
  if (file.mediaType === "image/svg+xml" || ext === "svg") {
    return "svg";
  }
  if (ext === "csv" || ext === "tsv") {
    return "csv";
  }
  return null;
}

/** Return the built-in media preview kind for non-text binary files. */
export function getBinaryMediaKind(
  file: Pick<WorkspaceFileContent, "name" | "path" | "isImage" | "mediaType">,
): BinaryMediaKind | null {
  if (file.isImage) return "image";
  const mime = file.mediaType?.toLowerCase() ?? "";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime === "application/pdf") return "pdf";
  return null;
}

/** Return whether a file extension represents a TSV (tab-separated) table. */
export function isTsvFile(file: Pick<WorkspaceFileContent, "name" | "path">): boolean {
  return fileExt(file.name || file.path) === "tsv";
}

/** Append a cache-busting stamp query param to custom-protocol URLs without mutating data:/blob: URLs. */
export function withCacheStamp(url: string | null | undefined, stamp: string | null | undefined): string | null {
  if (!url) return null;
  if (!stamp || url.startsWith("data:") || url.startsWith("blob:")) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}v=${encodeURIComponent(stamp)}`;
}

/** Encode SVG markup into a safe UTF-8 data URL suitable for rendering inside <img>. */
export function buildSvgDataUrl(svgContent: string | null | undefined): string | null {
  if (!svgContent) return null;
  const trimmed = svgContent.trim();
  if (!trimmed || !/<svg(?=[\s/>])/i.test(trimmed)) return null;
  // Standalone SVG loaded via data:image/svg+xml in <img> requires an XML namespace declaration.
  const normalized = trimmed.replace(/<svg\b([^>]*?)(\/?)>/i, (match, attrs: string, selfClose: string) =>
    /\bxmlns\s*=/i.test(attrs)
      ? match
      : `<svg xmlns="http://www.w3.org/2000/svg"${attrs}${selfClose}>`,
  );
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(normalized)}`;
}

function stripIncompleteLastLine(text: string): string {
  if (text.endsWith("\n") || text.endsWith("\r")) return text;
  const lastNl = text.lastIndexOf("\n");
  const lastCr = text.lastIndexOf("\r");
  const cut = Math.max(lastNl, lastCr);
  return cut >= 0 ? text.slice(0, cut + 1) : text;
}

/** Parse RFC 4180 CSV or tab-separated TSV text into a bounded header + rows table structure. */
export function parseDelimitedTable(
  raw: string,
  delimiter: "," | "\t" = ",",
  maxRows = DEFAULT_MAX_TABLE_ROWS,
  sourceTruncated = false,
): ParsedDelimitedTable {
  const withoutBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const text = sourceTruncated ? stripIncompleteLastLine(withoutBom) : withoutBom;
  if (text.length === 0) {
    return { headers: [], rows: [], totalRows: 0, columnCount: 0, truncated: false };
  }

  const parsedRows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let totalDataRows = 0;
  let capturedHeader = false;
  let columnCount = 0;
  let truncated = false;

  const commitRow = () => {
    row.push(field);
    field = "";
    // Skip a single trailing empty line caused by final newline.
    if (row.length === 1 && row[0] === "" && !capturedHeader && parsedRows.length === 0) {
      row = [];
      return;
    }
    if (!capturedHeader) {
      capturedHeader = true;
      columnCount = Math.max(columnCount, row.length);
      parsedRows.push(row);
    } else {
      totalDataRows += 1;
      if (parsedRows.length - 1 < maxRows) {
        columnCount = Math.max(columnCount, row.length);
        parsedRows.push(row);
      } else {
        truncated = true;
      }
    }
    row = [];
  };

  if (delimiter === "\t") {
    // Standard TSV files do not use RFC 4180 multiline quoting; a leading literal quote must not
    // swallow subsequent rows. Only unquote well-formed single-line quoted cells.
    const unquoteTsvCell = (cell: string): string => {
      if (cell.length >= 2 && cell.startsWith('"') && cell.endsWith('"')) {
        return cell.slice(1, -1).replaceAll('""', '"');
      }
      return cell;
    };
    const lines = text.split(/\r\n|\r|\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }
    for (const line of lines) {
      row = line.split("\t").map(unquoteTsvCell);
      field = "";
      if (!capturedHeader) {
        if (row.length === 1 && row[0] === "") continue;
        capturedHeader = true;
        columnCount = Math.max(columnCount, row.length);
        parsedRows.push(row);
      } else {
        totalDataRows += 1;
        if (parsedRows.length - 1 < maxRows) {
          columnCount = Math.max(columnCount, row.length);
          parsedRows.push(row);
        } else {
          truncated = true;
        }
      }
    }
  } else {
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i += 1;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
        continue;
      }

      if (ch === '"' && field.length === 0) {
        inQuotes = true;
      } else if (ch === delimiter) {
        row.push(field);
        field = "";
      } else if (ch === "\r") {
        if (text[i + 1] === "\n") i += 1;
        commitRow();
      } else if (ch === "\n") {
        commitRow();
      } else {
        field += ch;
      }
    }

    if (inQuotes || field.length > 0 || row.length > 0) {
      commitRow();
    }
  }

  if (parsedRows.length === 0) {
    return { headers: [], rows: [], totalRows: 0, columnCount: 0, truncated: false };
  }

  const [headers, ...rows] = parsedRows;
  return {
    headers,
    rows,
    totalRows: totalDataRows,
    columnCount,
    truncated,
  };
}
