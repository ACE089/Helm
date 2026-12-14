export type ColumnAlign = "left" | "center" | "right" | null;

export interface HastNodeLike {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown> | undefined;
  children?: ReadonlyArray<HastNodeLike> | undefined;
}

export interface DomStyleLike {
  textAlign?: string;
}

export interface DomNodeLike {
  nodeType: number;
  nodeName?: string;
  tagName?: string;
  textContent?: string | null;
  nodeValue?: string | null;
  childNodes?: ArrayLike<DomNodeLike>;
  getAttribute?: (name: string) => string | null;
  style?: DomStyleLike | null;
  checked?: boolean;
}

type SimpleNode =
  | { kind: "text"; value: string }
  | {
      kind: "element";
      tag: string;
      attrs: Record<string, string>;
      align: ColumnAlign;
      checked?: boolean;
      children: SimpleNode[];
    };

interface TableCellData {
  text: string;
  align: ColumnAlign;
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

const BLOCK_TAGS = new Set([
  "p",
  "div",
  "li",
  "ul",
  "ol",
  "blockquote",
  "pre",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);

function normalizeAlign(raw: unknown): ColumnAlign {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  if (value === "center") return "center";
  if (value === "right" || value === "end") return "right";
  if (value === "left" || value === "start") return "left";
  return null;
}

function alignFromStyleString(style: string | null | undefined): ColumnAlign {
  if (!style) return null;
  const match = style.match(/(?:^|;)\s*text-align\s*:\s*([a-zA-Z-]+)/i);
  return match ? normalizeAlign(match[1]) : null;
}

function extractHastAlign(properties: Record<string, unknown> | undefined): ColumnAlign {
  if (!properties) return null;
  const direct = normalizeAlign(properties.align);
  if (direct) return direct;

  const style = properties.style;
  if (typeof style === "string") {
    return alignFromStyleString(style);
  }
  if (style && typeof style === "object" && "textAlign" in style) {
    return normalizeAlign((style as { textAlign?: unknown }).textAlign);
  }
  return null;
}

function extractDomAlign(node: DomNodeLike): ColumnAlign {
  const fromStyleProp = normalizeAlign(node.style?.textAlign);
  if (fromStyleProp) return fromStyleProp;

  const fromStyleAttr = alignFromStyleString(node.getAttribute?.("style"));
  if (fromStyleAttr) return fromStyleAttr;

  return normalizeAlign(node.getAttribute?.("align"));
}

function fromHast(node: HastNodeLike): SimpleNode | null {
  if (node.type === "text" || node.type === "raw") {
    return { kind: "text", value: node.value ?? "" };
  }
  if (node.type !== "element" || !node.tagName) {
    return null;
  }

  const props = node.properties ?? {};
  const attrs: Record<string, string> = {};
  for (const key of ["href", "src", "alt", "type", "colspan", "colSpan"]) {
    const val = props[key];
    if (typeof val === "string" || typeof val === "number") {
      attrs[key.toLowerCase()] = String(val);
    }
  }

  const checked =
    typeof props.checked === "boolean"
      ? props.checked
      : props.checked === "" || props.checked === "checked" || props.checked === "true"
        ? true
        : undefined;

  const children: SimpleNode[] = [];
  if (node.children) {
    for (const child of node.children) {
      const converted = fromHast(child);
      if (converted) children.push(converted);
    }
  }

  return {
    kind: "element",
    tag: node.tagName.toLowerCase(),
    attrs,
    align: extractHastAlign(props),
    checked,
    children,
  };
}

function fromDom(node: DomNodeLike): SimpleNode | null {
  if (node.nodeType === TEXT_NODE) {
    return { kind: "text", value: node.nodeValue ?? node.textContent ?? "" };
  }
  if (node.nodeType !== ELEMENT_NODE) {
    return null;
  }

  const tag = (node.tagName ?? node.nodeName ?? "").toLowerCase();
  if (!tag) return null;

  const attrs: Record<string, string> = {};
  if (node.getAttribute) {
    for (const key of ["href", "src", "alt", "type", "colspan"]) {
      const val = node.getAttribute(key);
      if (val !== null) attrs[key] = val;
    }
  }

  const checkedAttr = node.getAttribute?.("checked");
  const checked =
    typeof node.checked === "boolean"
      ? node.checked
      : checkedAttr !== null && checkedAttr !== undefined && checkedAttr !== "false"
        ? true
        : undefined;

  const children: SimpleNode[] = [];
  if (node.childNodes) {
    for (let i = 0; i < node.childNodes.length; i += 1) {
      const converted = fromDom(node.childNodes[i]);
      if (converted) children.push(converted);
    }
  }

  return {
    kind: "element",
    tag,
    attrs,
    align: extractDomAlign(node),
    checked,
    children,
  };
}

/**
 * Escapes pipes (and any immediately preceding backslashes) in plain text
 * inside a GFM table cell so the cell never splits on round-trip.
 */
function escapePlainCellText(text: string): string {
  return text
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/(\\*)\|/g, (_, slashes: string) => `${slashes}${slashes}\\|`);
}

/**
 * Escapes pipes inside an inline code span within a GFM table cell.
 * Per GFM §4.10 (and mdast-util-gfm-table), table cell splitting happens before
 * inline code parsing, so pipes preceded by an even number of backslashes must
 * be escaped with a leading backslash.
 */
function escapePipesInCodeSpan(code: string): string {
  let result = "";
  let start = 0;
  let index = code.indexOf("|");

  while (index !== -1) {
    let before = index;
    while (before > start && code.charCodeAt(before - 1) === 92 /* '\\' */) {
      before -= 1;
    }
    result += code.slice(start, index);
    if ((index - before) % 2 === 0) {
      result += "\\";
    }
    start = index;
    index = code.indexOf("|", index + 1);
  }

  result += code.slice(start);
  return result;
}

function formatInlineCode(raw: string): string {
  const singleLine = raw.replace(/\r\n|\r|\n/g, " ");
  if (singleLine.length === 0) return "";

  const escaped = escapePipesInCodeSpan(singleLine);
  let maxTicks = 0;
  let currentTicks = 0;
  for (let i = 0; i < escaped.length; i += 1) {
    if (escaped.charCodeAt(i) === 96 /* '`' */) {
      currentTicks += 1;
      if (currentTicks > maxTicks) maxTicks = currentTicks;
    } else {
      currentTicks = 0;
    }
  }

  const fence = "`".repeat(maxTicks + 1);
  const needsPadding =
    escaped.startsWith("`") ||
    escaped.endsWith("`") ||
    (escaped.startsWith(" ") && escaped.endsWith(" ") && escaped.trim().length > 0);

  return needsPadding ? `${fence} ${escaped} ${fence}` : `${fence}${escaped}${fence}`;
}

function extractRawText(nodes: ReadonlyArray<SimpleNode>): string {
  let out = "";
  for (const node of nodes) {
    if (node.kind === "text") {
      out += node.value;
    } else if (node.tag === "br") {
      out += " ";
    } else {
      out += extractRawText(node.children);
    }
  }
  return out;
}

function wrapEmphasis(inner: string, marker: string): string {
  const match = inner.match(/^(\s*)([\s\S]*?)(\s*)$/);
  if (!match) return inner;
  const [, lead, core, trail] = match;
  if (!core) return inner;
  return `${lead}${marker}${core}${marker}${trail}`;
}

function hasUnbalancedParens(url: string): boolean {
  let depth = 0;
  for (let i = 0; i < url.length; i += 1) {
    const ch = url[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth < 0) return true;
    }
  }
  return depth !== 0;
}

function formatLinkDestination(rawUrl: string): string {
  const safePipe = rawUrl.trim().replace(/\|/g, "%7C");
  if (!safePipe) return "";
  if (/[\s<>]/.test(safePipe) || hasUnbalancedParens(safePipe)) {
    if (!/[<>]/.test(safePipe)) {
      return `<${safePipe}>`;
    }
    return safePipe.replace(/ /g, "%20").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  }
  return safePipe;
}

function serializeInline(nodes: ReadonlyArray<SimpleNode>): string {
  const hasMultipleBlocks =
    nodes.filter((n) => n.kind === "element" && BLOCK_TAGS.has(n.tag)).length > 1;

  if (hasMultipleBlocks) {
    const parts: string[] = [];
    for (const node of nodes) {
      if (node.kind === "text") {
        const text = escapePlainCellText(node.value).trim();
        if (text) parts.push(text);
      } else if (node.tag === "br") {
        parts.push("");
      } else if (BLOCK_TAGS.has(node.tag)) {
        const inner = serializeInline(node.children).trim();
        if (inner) parts.push(inner);
      } else {
        const inner = serializeSingleNode(node).trim();
        if (inner) parts.push(inner);
      }
    }
    return parts.join("<br>");
  }

  let out = "";
  for (const node of nodes) {
    out += serializeSingleNode(node);
  }
  return out;
}

function serializeSingleNode(node: SimpleNode): string {
  if (node.kind === "text") {
    return escapePlainCellText(node.value);
  }

  switch (node.tag) {
    case "br":
      return "<br>";
    case "code":
      return formatInlineCode(extractRawText(node.children));
    case "strong":
    case "b":
      return wrapEmphasis(serializeInline(node.children), "**");
    case "em":
    case "i":
      return wrapEmphasis(serializeInline(node.children), "*");
    case "del":
    case "s":
    case "strike":
      return wrapEmphasis(serializeInline(node.children), "~~");
    case "a": {
      const label = serializeInline(node.children);
      const href = formatLinkDestination(node.attrs.href ?? "");
      if (!href) return label;
      const display = label.trim().length > 0 ? label : escapePlainCellText(node.attrs.href ?? "");
      return `[${display}](${href})`;
    }
    case "img": {
      const alt = (node.attrs.alt ?? "").replace(/([\]|])/g, "\\$1");
      const src = formatLinkDestination(node.attrs.src ?? "");
      if (!src) return escapePlainCellText(node.attrs.alt ?? "");
      return `![${alt}](${src})`;
    }
    case "input":
      if (node.attrs.type?.toLowerCase() === "checkbox") {
        return node.checked ? "[x]" : "[ ]";
      }
      return "";
    default:
      return serializeInline(node.children);
  }
}

function extractRowCells(tr: Extract<SimpleNode, { kind: "element" }>): TableCellData[] {
  const cells: TableCellData[] = [];
  for (const child of tr.children) {
    if (child.kind !== "element") continue;
    if (child.tag !== "th" && child.tag !== "td") continue;

    const text = serializeInline(child.children)
      .replace(/\r\n|\r|\n/g, " ")
      .trim();
    cells.push({ text, align: child.align });

    const span = Number.parseInt(child.attrs.colspan ?? "1", 10);
    if (Number.isFinite(span) && span > 1) {
      for (let i = 1; i < span; i += 1) {
        cells.push({ text: "", align: null });
      }
    }
  }
  return cells;
}

function collectRows(section: Extract<SimpleNode, { kind: "element" }>): TableCellData[][] {
  const rows: TableCellData[][] = [];
  for (const child of section.children) {
    if (child.kind === "element" && child.tag === "tr") {
      const cells = extractRowCells(child);
      if (cells.length > 0) rows.push(cells);
    }
  }
  return rows;
}

function alignSeparator(align: ColumnAlign): string {
  if (align === "center") return ":---:";
  if (align === "right") return "---:";
  return "---";
}

function formatMarkdownRow(cells: ReadonlyArray<string>): string {
  return `|${cells.map((cell) => (cell.length > 0 ? ` ${cell} ` : " ")).join("|")}|`;
}

function serializeSimpleTable(root: SimpleNode | null): string {
  if (!root || root.kind !== "element") return "";
  if (root.tag !== "table") return "";

  const headRows: TableCellData[][] = [];
  const bodyRows: TableCellData[][] = [];

  for (const child of root.children) {
    if (child.kind !== "element") continue;
    if (child.tag === "thead") {
      headRows.push(...collectRows(child));
    } else if (child.tag === "tbody" || child.tag === "tfoot") {
      bodyRows.push(...collectRows(child));
    } else if (child.tag === "tr") {
      const cells = extractRowCells(child);
      if (cells.length > 0) bodyRows.push(cells);
    }
  }

  let headerRow: TableCellData[];
  let dataRows: TableCellData[][];

  if (headRows.length > 0) {
    headerRow = headRows[0];
    dataRows = [...headRows.slice(1), ...bodyRows];
  } else if (bodyRows.length > 0) {
    headerRow = bodyRows[0];
    dataRows = bodyRows.slice(1);
  } else {
    return "";
  }

  let colCount = headerRow.length;
  for (const row of dataRows) {
    if (row.length > colCount) colCount = row.length;
  }
  if (colCount === 0) return "";

  const alignments: ColumnAlign[] = [];
  for (let col = 0; col < colCount; col += 1) {
    let found: ColumnAlign = headerRow[col]?.align ?? null;
    if (!found) {
      for (const row of dataRows) {
        if (row[col]?.align) {
          found = row[col].align;
          break;
        }
      }
    }
    alignments.push(found);
  }

  const padRow = (row: ReadonlyArray<TableCellData>): string[] => {
    const out: string[] = [];
    for (let col = 0; col < colCount; col += 1) {
      out.push(row[col]?.text ?? "");
    }
    return out;
  };

  const lines: string[] = [
    formatMarkdownRow(padRow(headerRow)),
    formatMarkdownRow(alignments.map(alignSeparator)),
    ...dataRows.map((row) => formatMarkdownRow(padRow(row))),
  ];

  return lines.join("\n");
}

/**
 * Serializes a HAST `<table>` element (such as react-markdown's `node` prop)
 * into clean GFM Markdown table syntax.
 */
export function hastTableToMarkdown(node: HastNodeLike | null | undefined): string {
  if (!node) return "";
  return serializeSimpleTable(fromHast(node));
}

/**
 * Serializes a rendered DOM `<table>` element into clean GFM Markdown table syntax.
 */
export function tableElementToMarkdown(table: DomNodeLike | null | undefined): string {
  if (!table) return "";
  return serializeSimpleTable(fromDom(table));
}
