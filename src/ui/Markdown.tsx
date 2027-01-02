import {
  cloneElement,
  createContext,
  isValidElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useAnchorScroll } from "./use-anchor-scroll";
import { isImeComposing } from "./ime";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { bridge } from "../bridge";
import { useApp } from "../app-store";
import { msg, useUiLanguage } from "../locale";
import { resolveSessionKey, useReviewStore } from "../review/store";
import {
  extractSessionFilePaths,
  parseFileReference,
  resolveWorkspaceFileCandidates,
  splitPlainTextFileRefs,
  type FileCandidate,
  type ParsedFileRef,
} from "./file-path-resolver";
import { FileTypeBadge } from "./FileTypeBadge";
import { IconCheck, IconChevronRight, IconCopy } from "./Icons";
import { MediaLightbox, isRasterImagePath, type MediaPreviewItem } from "./MediaPreview";
import { isMermaidBlock } from "./mermaid";
import { MermaidBlock, SvgDiagramBlock, TextDiagramBlock } from "./MermaidBlock";
import { isSvgDiagramBlock, isTextBoxDiagram } from "./text-diagram";
import { parseMarkdownDetails, type MarkdownSegment } from "./details-markdown";
import {
  hastTableToMarkdown,
  tableElementToMarkdown,
  type HastNodeLike,
} from "./table-markdown";

import { writeClipboardText } from "./clipboard";
export { writeClipboardText };

function IconMoreVertical({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : "shrink-0"}
    >
      <circle cx="12" cy="5.5" r="1.5" fill="currentColor" />
      <circle cx="12" cy="12" r="1.5" fill="currentColor" />
      <circle cx="12" cy="18.5" r="1.5" fill="currentColor" />
    </svg>
  );
}

function IconMoveHorizontal({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : "shrink-0"}
    >
      <path d="m18 8 4 4-4 4" />
      <path d="M2 12h20" />
      <path d="m6 8-4 4 4 4" />
    </svg>
  );
}

function IconShrinkHorizontal({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : "shrink-0"}
    >
      <path d="M2 12h7" />
      <path d="m6 8 4 4-4 4" />
      <path d="M22 12h-7" />
      <path d="m18 8-4 4 4 4" />
    </svg>
  );
}

const InsidePreContext = createContext(false);
const DiagramPreviewContext = createContext(true);
const InsideLinkContext = createContext(false);

export interface MarkdownNavigationContextValue {
  tabId?: string;
  cwd?: string;
  sessionId?: string;
}

const MarkdownNavigationContext = createContext<MarkdownNavigationContextValue | null>(null);

export function MarkdownNavigationProvider({
  value,
  children,
}: {
  value: MarkdownNavigationContextValue;
  children: ReactNode;
}) {
  return (
    <MarkdownNavigationContext.Provider value={value}>
      {children}
    </MarkdownNavigationContext.Provider>
  );
}

const BARE_EXTRA_IMAGE_RE = /^[^/\s\\]+\.(?:avif|heic)$/i;

export function isImageFileRef(ref: ParsedFileRef | string | null | undefined): boolean {
  if (!ref) return false;
  const rawPath = typeof ref === "string" ? ref : ref.rawPath;
  return isRasterImagePath(rawPath);
}

function parseImageAwareFileRef(
  input: string,
  opts?: { allowBareFilename?: boolean; fromLinkHref?: boolean },
): ParsedFileRef | null {
  const parsed = parseFileReference(input, opts);
  if (parsed) return parsed;
  if (opts?.allowBareFilename) {
    const trimmed = input.trim().replace(/^[`"']|[`"']$/g, "");
    if (BARE_EXTRA_IMAGE_RE.test(trimmed)) {
      return { rawPath: trimmed };
    }
  }
  return null;
}

export function normalizeImageGalleryKey(rawPath: string): string {
  let value = rawPath.trim();
  if (/^external:/i.test(value)) {
    value = value.slice("external:".length);
  }
  if (/^helm-file:\/\//i.test(value)) {
    value = value.replace(/^helm-file:\/\//i, "");
  } else if (/^file:\/\//i.test(value)) {
    value = value.replace(/^file:\/\/(?:localhost)?/i, "");
    if (/^\/[a-zA-Z]:\//.test(value)) value = value.slice(1);
  }
  if (value.includes("%")) {
    try {
      value = decodeURIComponent(value);
    } catch {
      // keep raw value when percent encoding is malformed
    }
  }
  value = value.replaceAll("\\", "/").replace(/[?#].*$/, "");
  if (value.startsWith("/private/tmp/")) {
    value = value.slice("/private".length);
  }
  return value.toLowerCase();
}

function readMarkdownDestination(
  line: string,
  startIdx: number,
): { dest: string; nextIdx: number } | null {
  let i = startIdx;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  if (i >= line.length) return null;

  if (line[i] === "<") {
    const endAngle = line.indexOf(">", i + 1);
    if (endAngle === -1) return null;
    const dest = line.slice(i + 1, endAngle).trim();
    const closeParen = line.indexOf(")", endAngle + 1);
    if (closeParen === -1) return null;
    return { dest, nextIdx: closeParen + 1 };
  }

  let depth = 0;
  let j = i;
  while (j < line.length) {
    const ch = line[j];
    if (ch === "\\" && j + 1 < line.length) {
      j += 2;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      if (depth === 0) break;
      depth -= 1;
    } else if ((ch === " " || ch === "\t") && depth === 0) {
      break;
    }
    j += 1;
  }
  const dest = line.slice(i, j).trim();
  const closeParen = line.indexOf(")", j);
  if (closeParen === -1) return null;
  return { dest, nextIdx: closeParen + 1 };
}

function collectMarkdownImageRefsFromChunk(
  text: string,
  seen: Set<string>,
  out: ParsedFileRef[],
): void {
  const push = (ref: ParsedFileRef | null) => {
    if (!ref || !isImageFileRef(ref)) return;
    const key = normalizeImageGalleryKey(ref.rawPath);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ rawPath: ref.rawPath });
  };

  const lines = text.split(/\r?\n/);
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    const fenceMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const ch = marker[0] as "`" | "~";
      if (fenceChar === null) {
        fenceChar = ch;
        fenceLen = marker.length;
        continue;
      }
      if (ch === fenceChar && marker.length >= fenceLen && line.trim() === marker) {
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
    }
    if (fenceChar !== null) continue;

    let plainStart = 0;
    const flushPlain = (end: number) => {
      if (end <= plainStart) return;
      const chunk = line.slice(plainStart, end);
      for (const part of splitPlainTextFileRefs(chunk)) {
        if (part.kind === "file") {
          push(part.ref);
        }
      }
    };

    let i = 0;
    while (i < line.length) {
      const ch = line[i];

      // Inline code span
      if (ch === "`") {
        let tickEnd = i;
        while (tickEnd < line.length && line[tickEnd] === "`") tickEnd += 1;
        const tickCount = tickEnd - i;
        const marker = "`".repeat(tickCount);
        const closeIdx = line.indexOf(marker, tickEnd);
        if (closeIdx !== -1) {
          flushPlain(i);
          const inner = line.slice(tickEnd, closeIdx).trim();
          push(parseImageAwareFileRef(inner, { allowBareFilename: true }));
          i = closeIdx + tickCount;
          plainStart = i;
          continue;
        }
      }

      // Markdown image `![alt](dest)` or link `[label](dest)`
      if (ch === "[" || (ch === "!" && line[i + 1] === "[")) {
        const bracketStart = ch === "!" ? i + 1 : i;
        let bracketDepth = 0;
        let k = bracketStart;
        while (k < line.length) {
          if (line[k] === "\\" && k + 1 < line.length) {
            k += 2;
            continue;
          }
          if (line[k] === "[") bracketDepth += 1;
          else if (line[k] === "]") {
            bracketDepth -= 1;
            if (bracketDepth === 0) break;
          }
          k += 1;
        }
        if (bracketDepth === 0 && line[k + 1] === "(") {
          const parsedDest = readMarkdownDestination(line, k + 2);
          if (parsedDest) {
            flushPlain(i);
            push(
              parseImageAwareFileRef(parsedDest.dest, {
                allowBareFilename: true,
                fromLinkHref: true,
              }),
            );
            i = parsedDest.nextIdx;
            plainStart = i;
            continue;
          }
        }
      }

      i += 1;
    }

    flushPlain(line.length);
  }
}

export function collectMarkdownImageRefs(
  texts: string | readonly string[],
): ParsedFileRef[] {
  const list = typeof texts === "string" ? [texts] : texts;
  const seen = new Set<string>();
  const out: ParsedFileRef[] = [];

  const visitSegments = (segments: readonly MarkdownSegment[]) => {
    for (const seg of segments) {
      if (seg.kind === "markdown") {
        collectMarkdownImageRefsFromChunk(seg.text, seen, out);
      } else {
        visitSegments(seg.children);
      }
    }
  };

  for (const text of list) {
    if (!text) continue;
    visitSegments(parseMarkdownDetails(text));
  }
  return out;
}

function fileNameFromPath(path: string): string {
  const clean = path.replaceAll("\\", "/").replace(/[?#].*$/, "");
  return clean.split("/").filter(Boolean).pop() ?? clean;
}

export async function hydrateImageCandidate(
  api: Pick<typeof bridge, "readWorkspaceFile">,
  cwd: string | undefined,
  candidate: FileCandidate,
): Promise<FileCandidate | null> {
  if (candidate.preloaded) return candidate;
  if (!cwd) return candidate;
  try {
    const content = await api.readWorkspaceFile(cwd, candidate.relPath);
    return { ...candidate, preloaded: content };
  } catch {
    return null;
  }
}

export function buildMediaItemFromCandidate(
  candidate: FileCandidate,
  index: number,
  fallbackRef?: ParsedFileRef,
): MediaPreviewItem {
  const content = candidate.preloaded;
  const name = content?.name || candidate.fileName || fileNameFromPath(fallbackRef?.rawPath ?? candidate.relPath);
  const rawCandidatePath = content?.absPath ?? candidate.relPath;
  const safePath =
    content?.absPath ||
    rawCandidatePath.startsWith("external:/") ||
    rawCandidatePath.startsWith("external:~/") ||
    rawCandidatePath.startsWith("/") ||
    rawCandidatePath.startsWith("~/")
      ? rawCandidatePath
      : undefined;
  return {
    id: normalizeImageGalleryKey(candidate.relPath),
    kind: "image",
    label: msg("图片 {index}", { index: index + 1 }),
    name,
    index: index + 1,
    path: safePath,
    size: content?.size,
    mediaType: content?.mediaType ?? undefined,
    data: content?.imageData ?? undefined,
    previewUrl: content?.mediaUrl ?? undefined,
  };
}

interface MarkdownImageGalleryState {
  items: MediaPreviewItem[];
  index: number;
  cwd?: string;
  returnFocusTo?: HTMLElement | null;
}

interface MarkdownImageGalleryContextValue {
  refs: readonly ParsedFileRef[];
  openGallery: (
    target: FileCandidate,
    fallbackRef: ParsedFileRef,
    cwd?: string,
    sessionPaths?: readonly string[],
    returnFocusTo?: HTMLElement | null,
  ) => void;
}

const MarkdownImageGalleryContext = createContext<MarkdownImageGalleryContextValue | null>(null);

export function MarkdownImageGalleryProvider({
  texts,
  children,
}: {
  texts: string | readonly string[];
  children: ReactNode;
}) {
  const refs = useMemo(() => collectMarkdownImageRefs(texts), [texts]);
  const [gallery, setGallery] = useState<MarkdownImageGalleryState | null>(null);
  const genRef = useRef(0);

  const openGallery = useCallback(
    (
      target: FileCandidate,
      fallbackRef: ParsedFileRef,
      cwd?: string,
      sessionPaths?: readonly string[],
      returnFocusTo?: HTMLElement | null,
    ) => {
      const gen = ++genRef.current;
      const targetKey = normalizeImageGalleryKey(fallbackRef.rawPath);
      const targetRelKey = normalizeImageGalleryKey(target.relPath);
      const orderedRefs: ParsedFileRef[] = refs.length > 0 ? [...refs] : [fallbackRef];
      let targetIndex = orderedRefs.findIndex((ref) => {
        const key = normalizeImageGalleryKey(ref.rawPath);
        return key === targetKey || key === targetRelKey;
      });
      if (targetIndex < 0) {
        targetIndex = orderedRefs.length;
        orderedRefs.push({ rawPath: fallbackRef.rawPath });
      }

      const targetNeedsHydration = Boolean(cwd && !target.preloaded);
      const initialItems: MediaPreviewItem[] = orderedRefs.map((ref, idx) => {
        if (idx === targetIndex) {
          const item = buildMediaItemFromCandidate(target, idx, ref);
          return targetNeedsHydration ? { ...item, loading: true } : item;
        }
        const name = fileNameFromPath(ref.rawPath);
        return {
          id: normalizeImageGalleryKey(ref.rawPath),
          kind: "image",
          label: msg("图片 {index}", { index: idx + 1 }),
          name,
          index: idx + 1,
          loading: Boolean(cwd),
        };
      });

      setGallery({ items: initialItems, index: targetIndex, cwd, returnFocusTo });

      if (!cwd || (orderedRefs.length <= 1 && !targetNeedsHydration)) return;

      void Promise.allSettled(
        orderedRefs.map(async (ref, idx) => {
          if (idx === targetIndex) {
            if (!targetNeedsHydration) return null;
            const hydrated = await hydrateImageCandidate(bridge, cwd, target);
            if (!hydrated) return null;
            return { idx, item: buildMediaItemFromCandidate(hydrated, idx, ref) };
          }
          const resolved = await resolveWorkspaceFileCandidates(bridge, cwd, ref.rawPath, {
            sessionPaths,
          });
          if (resolved.candidates.length !== 1) return null;
          const hydrated = await hydrateImageCandidate(bridge, cwd, resolved.candidates[0]);
          if (!hydrated) return null;
          return { idx, item: buildMediaItemFromCandidate(hydrated, idx, ref) };
        }),
      ).then((results) => {
        if (genRef.current !== gen) return;
        setGallery((prev) => {
          if (!prev) return prev;
          const byIdx = new Map<number, MediaPreviewItem>();
          for (const result of results) {
            if (result.status !== "fulfilled" || !result.value) continue;
            byIdx.set(result.value.idx, result.value.item);
          }
          const nextItems = prev.items.map((item, idx) => {
            const resolved = byIdx.get(idx);
            if (resolved) return resolved;
            if (item.loading) return { ...item, loading: false };
            return item;
          });
          return { ...prev, items: nextItems };
        });
      });
    },
    [refs],
  );

  const closeGallery = useCallback(() => {
    genRef.current += 1;
    setGallery(null);
  }, []);

  const value = useMemo<MarkdownImageGalleryContextValue>(
    () => ({ refs, openGallery }),
    [refs, openGallery],
  );

  return (
    <MarkdownImageGalleryContext.Provider value={value}>
      {children}
      {gallery && (
        <MediaLightbox
          items={gallery.items}
          index={gallery.index}
          cwd={gallery.cwd}
          returnFocusTo={gallery.returnFocusTo}
          onChangeIndex={(next) =>
            setGallery((prev) => (prev ? { ...prev, index: next } : prev))
          }
          onClose={closeGallery}
        />
      )}
    </MarkdownImageGalleryContext.Provider>
  );
}

interface MdastNodeLike {
  type: string;
  value?: string;
  url?: string;
  children?: MdastNodeLike[];
}

const SKIP_AUTOLINK_PARENTS = new Set([
  "link",
  "linkReference",
  "code",
  "inlineCode",
  "html",
  "definition",
  "image",
  "imageReference",
]);

function remarkFilePaths() {
  return (tree: MdastNodeLike) => {
    const walk = (node: MdastNodeLike) => {
      if (!Array.isArray(node.children) || SKIP_AUTOLINK_PARENTS.has(node.type)) return;

      let changed = false;
      const nextChildren: MdastNodeLike[] = [];

      for (const child of node.children) {
        if (child.type === "text" && typeof child.value === "string") {
          const parts = splitPlainTextFileRefs(child.value);
          if (parts.length > 1 || (parts.length === 1 && parts[0].kind === "file")) {
            changed = true;
            for (const part of parts) {
              if (part.kind === "text") {
                if (part.text) nextChildren.push({ type: "text", value: part.text });
              } else {
                nextChildren.push({
                  type: "link",
                  url: `helm-file://${encodeURIComponent(part.text)}`,
                  children: [{ type: "text", value: part.text }],
                });
              }
            }
            continue;
          }
        }
        walk(child);
        nextChildren.push(child);
      }

      if (changed) {
        node.children = nextChildren;
      }
    };

    walk(tree);
  };
}

function markdownUrlTransform(url: string): string {
  const trimmed = url.trim();
  if (/^(?:helm-file|file):\/\//i.test(trimmed)) {
    return trimmed;
  }
  const safeUrl = defaultUrlTransform(url);
  if (safeUrl) return safeUrl;

  // Markdown treats a bare filename followed by a colon as a URL scheme.
  const ref = parseFileReference(trimmed, { allowBareFilename: true });
  return ref?.line && !ref.rawPath.includes(":")
    ? `helm-file://${encodeURIComponent(trimmed)}`
    : "";
}

export function hasNonCollapsedSelection(): boolean {
  if (typeof window === "undefined") return false;
  const sel = window.getSelection?.();
  return Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0);
}

export function CodeBlock(props: ComponentPropsWithoutRef<"pre">) {
  useUiLanguage();
  const previewDiagrams = useContext(DiagramPreviewContext);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const text = extractText(props.children);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    const ok = await writeClipboardText(text);
    if (ok) {
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1200);
    } else {
      useApp.getState().showToast(msg("复制失败"), "error");
    }
  };

  const source = <pre className="!my-0 overflow-x-auto p-3 font-mono text-code leading-[1.6]" {...props} />;
  const code = isValidElement<{ className?: string }>(props.children) ? props.children : null;
  if (previewDiagrams && code) {
    if (isMermaidBlock(text, code.props.className)) {
      return (
        <InsidePreContext.Provider value={true}>
          <MermaidBlock key={text} text={text} source={source} copied={copied} onCopy={() => void handleCopy()} />
        </InsidePreContext.Provider>
      );
    }
    if (isSvgDiagramBlock(text, code.props.className)) {
      return (
        <InsidePreContext.Provider value={true}>
          <SvgDiagramBlock key={text} text={text} source={source} copied={copied} onCopy={() => void handleCopy()} />
        </InsidePreContext.Provider>
      );
    }
    if (isTextBoxDiagram(text, code.props.className)) {
      return (
        <InsidePreContext.Provider value={true}>
          <TextDiagramBlock key={text} text={text} source={source} copied={copied} onCopy={() => void handleCopy()} />
        </InsidePreContext.Provider>
      );
    }
  }
  return (
    <InsidePreContext.Provider value={true}>
      <div className="group/code relative my-3 min-w-0 max-w-full overflow-hidden rounded-[10px] border border-line bg-code-block">
        <button
          type="button"
          onClick={() => void handleCopy()}
          className={`absolute right-2 top-2 z-10 rounded-md bg-code-block/90 px-2 py-0.5 text-ui-xs backdrop-blur-[2px] transition-opacity hover:bg-hover hover:text-ink focus-visible:opacity-100 ${
            copied
              ? "text-ok opacity-100"
              : "text-muted opacity-0 group-hover/code:opacity-100"
          }`}
        >
          {copied ? msg("已复制") : msg("复制")}
        </button>
        {source}
      </div>
    </InsidePreContext.Provider>
  );
}

const EXPANDED_MAX_WIDTH_PX = 1280;
const EXPANDED_SIDE_GUTTER_PX = 24;
const TABLE_MENU_WIDTH_PX = 176;
const TABLE_MENU_ESTIMATED_HEIGHT_PX = 88;

function findScrollContainer(el: HTMLElement | null): HTMLElement | null {
  let curr = el?.parentElement ?? null;
  while (curr) {
    const style = window.getComputedStyle(curr);
    if (style.overflowY === "auto" || style.overflowY === "scroll") {
      return curr;
    }
    curr = curr.parentElement;
  }
  return null;
}

interface ExpandedLayout {
  width: number;
  marginLeft: number;
}

type TableBlockProps = ComponentPropsWithoutRef<"table"> & {
  node?: HastNodeLike;
};

export function TableBlock({ node, children, ...tableProps }: TableBlockProps) {
  useUiLanguage();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [expandedLayout, setExpandedLayout] = useState<ExpandedLayout | null>(null);
  const [menuAlign, setMenuAlign] = useState<"right" | "left">("right");
  const [menuPlacement, setMenuPlacement] = useState<"bottom" | "top">("bottom");

  const wrapRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  useEffect(() => {
    if (!expanded) {
      setExpandedLayout(null);
      return;
    }

    const wrap = wrapRef.current;
    const parent = wrap?.parentElement;
    if (!wrap || !parent) return;

    const scrollContainer = findScrollContainer(wrap);

    const updateLayout = () => {
      const parentRect = parent.getBoundingClientRect();
      const parentWidth = parentRect.width;
      if (parentWidth <= 0) return;

      if (!scrollContainer) {
        setExpandedLayout({ width: parentWidth, marginLeft: 0 });
        return;
      }

      const containerRect = scrollContainer.getBoundingClientRect();
      const spaceLeft = Math.max(0, parentRect.left - containerRect.left - EXPANDED_SIDE_GUTTER_PX);
      const spaceRight = Math.max(
        0,
        containerRect.right - parentRect.right - EXPANDED_SIDE_GUTTER_PX,
      );
      const maxAvailable = Math.min(parentWidth + spaceLeft + spaceRight, EXPANDED_MAX_WIDTH_PX);
      const targetWidth = Math.max(parentWidth, Math.floor(maxAvailable));
      const extra = Math.max(0, targetWidth - parentWidth);
      if (extra <= 4) {
        setExpandedLayout(null);
        return;
      }
      const shiftLeft = Math.min(spaceLeft, Math.max(extra / 2, extra - spaceRight));

      setExpandedLayout({
        width: targetWidth,
        marginLeft: Math.round(shiftLeft),
      });
    };

    updateLayout();

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(updateLayout);
      observer.observe(parent);
      if (scrollContainer && scrollContainer !== parent) {
        observer.observe(scrollContainer);
      }
    }
    window.addEventListener("resize", updateLayout);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updateLayout);
    };
  }, [expanded]);

  const handleToggleMenu = () => {
    if (!open && wrapRef.current && triggerRef.current) {
      const wrapRect = wrapRef.current.getBoundingClientRect();
      const triggerRect = triggerRef.current.getBoundingClientRect();
      const scrollContainer = findScrollContainer(wrapRef.current);
      const containerRect = scrollContainer?.getBoundingClientRect();
      const leftBound = containerRect ? containerRect.left + 8 : 8;
      setMenuAlign(wrapRect.right - TABLE_MENU_WIDTH_PX < leftBound ? "left" : "right");
      const bottomBound = containerRect
        ? Math.min(window.innerHeight - 8, containerRect.bottom)
        : window.innerHeight - 8;
      const spaceBelow = bottomBound - triggerRect.bottom;
      const topBound = containerRect ? Math.max(8, containerRect.top) : 8;
      const spaceAbove = triggerRect.top - topBound;
      setMenuPlacement(
        spaceBelow < TABLE_MENU_ESTIMATED_HEIGHT_PX && spaceAbove > spaceBelow ? "top" : "bottom",
      );
    }
    setOpen((prev) => !prev);
  };

  const handleCopyMarkdown = async () => {
    setOpen(false);
    const markdown = hastTableToMarkdown(node) || tableElementToMarkdown(tableRef.current);
    const { showToast } = useApp.getState();
    if (!markdown) {
      showToast(msg("表格内容为空，无法复制"), "error");
      return;
    }

    const ok = await writeClipboardText(markdown);
    if (ok) {
      setCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopied(false), 1400);
      showToast(msg("已复制为 Markdown"), "info");
    } else {
      showToast(msg("复制失败"), "error");
    }
  };

  const handleToggleWidth = () => {
    setExpanded((prev) => !prev);
    setOpen(false);
  };

  const wrapStyle: CSSProperties | undefined =
    expanded && expandedLayout
      ? {
          width: `${expandedLayout.width}px`,
          maxWidth: "none",
          marginLeft: expandedLayout.marginLeft > 0 ? `-${expandedLayout.marginLeft}px` : undefined,
        }
      : undefined;

  return (
    <div
      ref={wrapRef}
      data-expanded={expanded ? "true" : undefined}
      style={wrapStyle}
      className={`md-table-wrap group/table relative my-3 ${
        expanded ? "w-full" : "w-fit max-w-full"
      }`}
    >
      <div className="md-table-frame overflow-hidden rounded-[10px] border border-line bg-canvas">
        <div className="md-table-scroll overflow-x-auto">
          <table ref={tableRef} {...tableProps}>
            {children}
          </table>
        </div>
      </div>

      <div
        ref={menuRef}
        className={`absolute right-1.5 top-[5px] z-20 transition-opacity ${
          open || copied
            ? "opacity-100"
            : "opacity-0 group-hover/table:opacity-100 group-focus-within/table:opacity-100"
        }`}
      >
        <button
          ref={triggerRef}
          type="button"
          aria-label={msg("表格操作")}
          aria-haspopup="menu"
          aria-expanded={open}
          title={copied ? msg("已复制") : msg("表格操作")}
          onClick={handleToggleMenu}
          className={`flex h-[26px] w-[26px] items-center justify-center rounded-full backdrop-blur-[2px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-line-strong ${
            open
              ? "bg-active text-ink"
              : copied
                ? "bg-surface/90 text-ok"
                : "bg-surface/85 text-muted hover:bg-hover hover:text-ink"
          }`}
        >
          {copied ? <IconCheck size={14} className="text-ok" /> : <IconMoreVertical size={14} />}
        </button>

        {open && (
          <div
            role="menu"
            aria-label={msg("表格操作")}
            className={`popover-panel absolute z-30 min-w-[172px] p-1 ${
              menuPlacement === "top" ? "bottom-full mb-1.5" : "top-full mt-1.5"
            } ${menuAlign === "right" ? "right-0" : "left-0"}`}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => void handleCopyMarkdown()}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-ui font-medium text-ink transition-colors hover:bg-hover"
            >
              <IconCopy size={14} className="text-muted" />
              <span>{msg("复制为 Markdown")}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={handleToggleWidth}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-ui font-medium text-ink transition-colors hover:bg-hover"
            >
              {expanded ? (
                <IconShrinkHorizontal size={14} className="text-muted" />
              ) : (
                <IconMoveHorizontal size={14} className="text-muted" />
              )}
              <span>{expanded ? msg("恢复宽度") : msg("展开宽度")}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function extractText(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (node && typeof node === "object" && "props" in node) {
    return extractText((node as { props: { children?: unknown } }).props.children);
  }
  return "";
}

export function openLink(href: string) {
  bridge.openExternal(href).catch((error: { code?: string; message?: string }) => {
    const { notify } = useApp.getState();
    if (error.code === "guard_required") {
      void writeClipboardText(href);
      notify(msg("已复制链接，请在 ClaudeGuard 的隔离浏览器中打开"), "info");
    } else {
      notify(msg("无法打开链接：{message}", { message: error.message ?? "" }), "error");
    }
  });
}

const FILE_PICKER_OPEN_EVENT = "helm:file-candidate-picker-open";
const FILE_PICKER_ESTIMATED_WIDTH = 360;
const FILE_PICKER_ESTIMATED_HEIGHT = 240;

interface CandidatePickerState {
  anchor: HTMLElement;
  anchorRect: DOMRect;
  fileName: string;
  line?: number;
  endLine?: number;
  tabId: string;
  newTab?: boolean;
  candidates: FileCandidate[];
}

function formatLineSuffix(line?: number, endLine?: number): string {
  if (!line) return "";
  return endLine ? `:${line}-${endLine}` : `:${line}`;
}

function FileCandidatePopover({
  picker,
  onSelect,
  onClose,
}: {
  picker: CandidatePickerState;
  onSelect: (candidate: FileCandidate, newTab?: boolean) => void;
  onClose: () => void;
}) {
  useUiLanguage();
  const [activeIndex, setActiveIndex] = useState(0);
  const popoverRef = useRef<HTMLDivElement>(null);
  useAnchorScroll(picker.anchor, onClose);
  useLayoutEffect(() => {
    popoverRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);
  const [coords, setCoords] = useState<{ left: number; top?: number; bottom?: number }>(() => {
    const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const left = Math.min(Math.max(12, picker.anchorRect.left), Math.max(12, vw - FILE_PICKER_ESTIMATED_WIDTH - 12));
    const spaceBelow = vh - picker.anchorRect.bottom;
    if (spaceBelow >= FILE_PICKER_ESTIMATED_HEIGHT + 16 || spaceBelow >= picker.anchorRect.top) {
      return { left, top: picker.anchorRect.bottom + 6 };
    }
    return { left, bottom: vh - picker.anchorRect.top + 6 };
  });

  useLayoutEffect(() => {
    const el = popoverRef.current;
    if (!el || typeof window === "undefined") return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.min(Math.max(12, picker.anchorRect.left), Math.max(12, vw - rect.width - 12));
    const spaceBelow = vh - picker.anchorRect.bottom;
    if (spaceBelow >= rect.height + 12 || spaceBelow >= picker.anchorRect.top) {
      setCoords({ left, top: picker.anchorRect.bottom + 6 });
    } else {
      setCoords({ left, bottom: vh - picker.anchorRect.top + 6 });
    }
  }, [picker.anchorRect, picker.candidates.length]);

  useEffect(() => {
    setActiveIndex(0);
  }, [picker]);

  useEffect(() => {
    const onMouseDown = (event: MouseEvent) => {
      if (!popoverRef.current?.contains(event.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveIndex((prev) => (prev + 1) % picker.candidates.length);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((prev) => (prev - 1 + picker.candidates.length) % picker.candidates.length);
      } else if (event.key === "Enter") {
        event.preventDefault();
        if (event.repeat) return;
        const chosen = picker.candidates[activeIndex];
        const isMac = typeof navigator === "undefined" || /Mac|iPhone|iPad/.test(navigator.platform);
        const mod = isMac ? event.metaKey : event.ctrlKey;
        if (chosen) onSelect(chosen, Boolean(picker.newTab || mod));
      }
    };
    const onResize = () => onClose();

    document.addEventListener("mousedown", onMouseDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onMouseDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onResize);
    };
  }, [activeIndex, onClose, onSelect, picker.candidates]);

  const lineLabel = formatLineSuffix(picker.line, picker.endLine);

  return createPortal(
    <div
      ref={popoverRef}
      role="listbox"
      aria-label={msg("选择要打开的 {name}", { name: picker.fileName })}
      data-file-candidate-picker="true"
      style={{
        position: "fixed",
        left: `${coords.left}px`,
        top: coords.top !== undefined ? `${coords.top}px` : undefined,
        bottom: coords.bottom !== undefined ? `${coords.bottom}px` : undefined,
        zIndex: 60,
      }}
      className="popover-panel w-[min(380px,calc(100vw-24px))] overflow-hidden"
    >
      <div className="flex items-center justify-between gap-2 border-b border-line/70 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <FileTypeBadge fileName={picker.fileName} />
          <span className="truncate text-ui-sm font-medium text-ink">
            {picker.fileName}
            {lineLabel}
          </span>
        </div>
        <span className="shrink-0 text-ui-xs text-subtle">
          {msg("{count} 个同名文件", { count: picker.candidates.length })}
        </span>
      </div>

      <div className="max-h-[260px] overflow-y-auto p-1">
        {picker.candidates.map((cand, idx) => (
          <button
            key={cand.relPath}
            type="button"
            role="option"
            aria-selected={idx === activeIndex}
            onMouseMove={() => setActiveIndex(idx)}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              const isMac = typeof navigator === "undefined" || /Mac|iPhone|iPad/.test(navigator.platform);
              const mod = isMac ? event.metaKey : event.ctrlKey;
              onSelect(cand, Boolean(picker.newTab || mod));
            }}
            className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
              idx === activeIndex ? "bg-hover text-ink" : "text-ink/90 hover:bg-hover"
            }`}
          >
            <FileTypeBadge fileName={cand.fileName} />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span
                  className="truncate font-mono text-ui-sm font-medium text-ink"
                  title={cand.relPath}
                >
                  {cand.dirPath || msg("根目录")}
                </span>
                {cand.inSession && (
                  <span className="shrink-0 rounded-full bg-blue-soft px-1.5 py-px text-ui-xs font-medium text-blue">
                    {msg("当前会话")}
                  </span>
                )}
              </div>
              <div className="truncate font-mono text-code-sm text-subtle">
                {cand.relPath}
              </div>
            </div>
          </button>
        ))}
      </div>
    </div>,
    document.body,
  );
}

function useFileReferenceOpener() {
  const pickerInstanceId = useId();
  const navCtx = useContext(MarkdownNavigationContext);
  const galleryCtx = useContext(MarkdownImageGalleryContext);
  const [picker, setPicker] = useState<CandidatePickerState | null>(null);
  const triggerElRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!picker) return;
    const onOtherOpen = (event: Event) => {
      const detail = (event as CustomEvent<string>).detail;
      if (detail !== pickerInstanceId) {
        setPicker(null);
      }
    };
    window.addEventListener(FILE_PICKER_OPEN_EVENT, onOtherOpen);
    return () => window.removeEventListener(FILE_PICKER_OPEN_EVENT, onOtherOpen);
  }, [picker, pickerInstanceId]);

  const closePicker = useCallback(() => {
    setPicker(null);
    triggerElRef.current?.focus({ preventScroll: true });
  }, []);

  const handleSelectCandidate = useCallback(
    (candidate: FileCandidate, newTab?: boolean) => {
      if (!picker) return;
      const targetTabId = picker.tabId;
      const targetLine = picker.line;
      const targetEndLine = picker.endLine;
      setPicker(null);
      if (!newTab && galleryCtx && isImageFileRef(candidate.relPath)) {
        const appState = useApp.getState();
        const cwd = appState.tabs[targetTabId]?.cwd ?? navCtx?.cwd;
        galleryCtx.openGallery(
          candidate,
          { rawPath: candidate.relPath },
          cwd,
          undefined,
          triggerElRef.current,
        );
        return;
      }
      void useApp.getState().openFileInWorkbench(candidate.relPath, {
        tabId: targetTabId,
        line: targetLine,
        endLine: targetEndLine,
        knownRelative: true,
        ...(newTab ? { newTab: true } : {}),
      });
    },
    [galleryCtx, navCtx, picker],
  );

  const openFileRef = useCallback(
    async (
      fileRef: ParsedFileRef,
      anchorEl: HTMLElement | null,
      opts?: { preferWorkbench?: boolean; newTab?: boolean },
    ) => {
      triggerElRef.current = anchorEl;
      const appState = useApp.getState();
      const targetTabId = navCtx?.tabId ?? appState.activeTabId ?? undefined;
      const tab = targetTabId ? appState.tabs[targetTabId] : undefined;
      const effectiveCwd = tab?.cwd ?? navCtx?.cwd;
      const effectiveSessionId = tab?.chat.sessionId ?? navCtx?.sessionId;
      const wantLightbox = Boolean(!opts?.preferWorkbench && galleryCtx && isImageFileRef(fileRef));

      if (!effectiveCwd) {
        if (wantLightbox && galleryCtx) {
          galleryCtx.openGallery(
            {
              relPath: fileRef.rawPath,
              fileName: fileNameFromPath(fileRef.rawPath),
              dirPath: "",
              inSession: false,
              suffixScore: 1,
              exactMatch: true,
            },
            fileRef,
            undefined,
            undefined,
            anchorEl,
          );
          return;
        }
        await appState.openFileInWorkbench(fileRef.rawPath, {
          tabId: targetTabId,
          cwd: effectiveCwd,
          sessionId: effectiveSessionId,
          line: fileRef.line,
          endLine: fileRef.endLine,
          ...(opts?.newTab ? { newTab: true } : {}),
        });
        return;
      }

      const sessionKey = tab ? resolveSessionKey(tab) : (effectiveSessionId ?? targetTabId);
      const turnPaths = sessionKey
        ? useReviewStore
            .getState()
            .getSessionTurns(sessionKey)
            .flatMap((turn) => turn.files.map((f) => f.workspaceRelPath))
        : [];
      const sessionPaths = tab ? extractSessionFilePaths(tab.chat.items, effectiveCwd, turnPaths) : turnPaths;

      const resolved = await resolveWorkspaceFileCandidates(bridge, effectiveCwd, fileRef.rawPath, {
        overrideLine: fileRef.line,
        overrideEndLine: fileRef.endLine,
        sessionPaths,
      });

      if (resolved.candidates.length === 1) {
        const only = resolved.candidates[0];
        if (wantLightbox && galleryCtx && (only.preloaded?.isImage || isImageFileRef(only.relPath))) {
          galleryCtx.openGallery(only, fileRef, effectiveCwd, sessionPaths, anchorEl);
          return;
        }
        await useApp.getState().openFileInWorkbench(only.relPath, {
          tabId: targetTabId,
          cwd: effectiveCwd,
          sessionId: effectiveSessionId,
          line: resolved.line,
          endLine: resolved.endLine,
          knownRelative: true,
          preloaded: only.preloaded,
          ...(opts?.newTab ? { newTab: true } : {}),
        });
        return;
      }

      if (resolved.candidates.length === 0 && resolved.blockedReason) {
        useApp.getState().showToast(resolved.blockedReason, "warn");
        return;
      }

      if (resolved.candidates.length > 1 && anchorEl && targetTabId) {
        window.dispatchEvent(
          new CustomEvent<string>(FILE_PICKER_OPEN_EVENT, { detail: pickerInstanceId }),
        );
        const fileName =
          fileRef.rawPath.split("/").filter(Boolean).pop() ?? fileRef.rawPath;
        setPicker({
          anchor: anchorEl,
          anchorRect: anchorEl.getBoundingClientRect(),
          fileName,
          line: resolved.line,
          endLine: resolved.endLine,
          tabId: targetTabId,
          ...(opts?.newTab ? { newTab: true } : {}),
          candidates: resolved.candidates,
        });
        return;
      }

      if (wantLightbox && galleryCtx) {
        useApp.getState().showToast(msg("无法预览图片"), "warn");
        return;
      }

      await useApp.getState().openFileInWorkbench(fileRef.rawPath, {
        tabId: targetTabId,
        cwd: effectiveCwd,
        sessionId: effectiveSessionId,
        line: fileRef.line,
        endLine: fileRef.endLine,
        ...(opts?.newTab ? { newTab: true } : {}),
      });
    },
    [galleryCtx, navCtx, pickerInstanceId],
  );

  const pickerNode = useMemo(
    () =>
      picker ? (
        <FileCandidatePopover
          picker={picker}
          onSelect={handleSelectCandidate}
          onClose={closePicker}
        />
      ) : null,
    [closePicker, handleSelectCandidate, picker],
  );

  return { openFileRef, pickerNode };
}

function renderFileLinkChildren(badgeFileName: string, children: ReactNode): ReactNode {
  if (Array.isArray(children) && children.length === 1) children = children[0] as ReactNode;
  if (
    isValidElement<{ children?: ReactNode }>(children) &&
    (children.type === MarkdownCode || children.type === "code") &&
    typeof children.props.children === "string"
  ) {
    return cloneElement(children, {}, renderFileLinkChildren(badgeFileName, children.props.children));
  }
  if (typeof children === "string" && children.length > 0) {
    // Glue the icon to a short leading prefix (up to first `/` or 14 chars, or whole short filename <= 28 chars)
    // so the icon is never orphaned alone at the end of a wrapped line while long paths still wrap cleanly.
    let splitAt = children.length;
    if (children.length > 28) {
      const firstSlash = children.indexOf("/");
      if (firstSlash >= 0 && firstSlash < 18) {
        splitAt = firstSlash + 1;
      } else {
        splitAt = 12;
      }
    }
    const head = children.slice(0, splitAt);
    const tail = children.slice(splitAt);
    return (
      <>
        <span className="inline-block whitespace-nowrap align-baseline">
          <FileTypeBadge fileName={badgeFileName} inline />
          {head}
        </span>
        {tail}
      </>
    );
  }

  return (
    <>
      <FileTypeBadge fileName={badgeFileName} inline />
      {children}
    </>
  );
}

function MarkdownLink({ href, children }: ComponentPropsWithoutRef<"a">) {
  useUiLanguage();
  const { openFileRef, pickerNode } = useFileReferenceOpener();
  const fileRef = href
    ? parseImageAwareFileRef(href, { allowBareFilename: true, fromLinkHref: true })
    : null;

  if (fileRef) {
    const lineLabel = formatLineSuffix(fileRef.line, fileRef.endLine);
    const badgeFileName =
      fileRef.rawPath.split("/").filter(Boolean).pop() ?? fileRef.rawPath;
    const isImage = isImageFileRef(fileRef);
    let showLineLabel = false;
    if (lineLabel && !isImage) {
      const label = extractText(children).trim();
      const labelRef = parseFileReference(label, { allowBareFilename: true });
      const labelHasLocation = labelRef?.line === fileRef.line && labelRef?.endLine === fileRef.endLine;
      showLineLabel = !labelHasLocation && !label.endsWith(lineLabel);
    }
    return (
      <>
        <a
          href={href}
          data-markdown-file-path={fileRef.rawPath}
          title={
            isImage
              ? msg("预览图片 {path}（⌘/Ctrl+点击在右侧打开）", { path: fileRef.rawPath })
              : msg("在右侧查看 {path}{line}", { path: fileRef.rawPath, line: lineLabel })
          }
          className="chat-file-link"
          onClick={(event) => {
            event.preventDefault();
            if (hasNonCollapsedSelection()) return;
            void openFileRef(fileRef, event.currentTarget, {
              preferWorkbench: event.metaKey || event.ctrlKey,
              newTab: (typeof navigator === "undefined" || /Mac|iPhone|iPad/.test(navigator.platform)) ? event.metaKey : event.ctrlKey,
            });
          }}
        >
          <InsideLinkContext.Provider value={true}>
            {renderFileLinkChildren(badgeFileName, children)}
            {showLineLabel && <span className="whitespace-nowrap tabular-nums">{lineLabel}</span>}
          </InsideLinkContext.Provider>
        </a>
        {pickerNode}
      </>
    );
  }

  return (
    <a
      href={href}
      onClick={(event) => {
        event.preventDefault();
        if (hasNonCollapsedSelection()) return;
        if (href) openLink(href);
      }}
    >
      <InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider>
    </a>
  );
}

function MarkdownImage({ src, alt }: ComponentPropsWithoutRef<"img">) {
  useUiLanguage();
  const { openFileRef, pickerNode } = useFileReferenceOpener();
  const fileRef = src
    ? parseImageAwareFileRef(src, { allowBareFilename: true, fromLinkHref: true })
    : null;

  if (fileRef && isImageFileRef(fileRef)) {
    const label = alt?.trim() || fileNameFromPath(fileRef.rawPath);
    return (
      <>
        <button
          type="button"
          data-markdown-file-path={fileRef.rawPath}
          title={msg("预览图片 {path}（⌘/Ctrl+点击在右侧打开）", { path: fileRef.rawPath })}
          onClick={(event) => {
            event.preventDefault();
            if (hasNonCollapsedSelection()) return;
            void openFileRef(fileRef, event.currentTarget, {
              preferWorkbench: event.metaKey || event.ctrlKey,
              newTab: (typeof navigator === "undefined" || /Mac|iPhone|iPad/.test(navigator.platform)) ? event.metaKey : event.ctrlKey,
            });
          }}
          className="chat-file-link"
        >
          <FileTypeBadge fileName={fileNameFromPath(fileRef.rawPath)} inline />
          <span>{label}</span>
        </button>
        {pickerNode}
      </>
    );
  }

  return <img src={src} alt={alt ?? ""} />;
}

function MarkdownCode({ className, children, ...props }: ComponentPropsWithoutRef<"code">) {
  useUiLanguage();
  const insidePre = useContext(InsidePreContext);
  const insideLink = useContext(InsideLinkContext);
  const { openFileRef, pickerNode } = useFileReferenceOpener();

  if (insidePre || insideLink) {
    return (
      <code className={className} {...props}>
        {children}
      </code>
    );
  }

  const text = extractText(children).trim();
  const fileRef = text ? parseImageAwareFileRef(text, { allowBareFilename: true }) : null;
  if (fileRef) {
    const lineLabel = formatLineSuffix(fileRef.line, fileRef.endLine);
    const badgeFileName =
      fileRef.rawPath.split("/").filter(Boolean).pop() ?? fileRef.rawPath;
    const isImage = isImageFileRef(fileRef);
    return (
      <>
        <code
          role="button"
          tabIndex={0}
          data-markdown-file-path={fileRef.rawPath}
          title={
            isImage
              ? msg("预览图片 {path}（⌘/Ctrl+点击在右侧打开）", { path: fileRef.rawPath })
              : msg("点击在右侧查看 {path}{line}", { path: fileRef.rawPath, line: lineLabel })
          }
          onClick={(event) => {
            event.preventDefault();
            if (hasNonCollapsedSelection()) return;
            event.stopPropagation();
            void openFileRef(fileRef, event.currentTarget, {
              preferWorkbench: event.metaKey || event.ctrlKey,
              newTab: (typeof navigator === "undefined" || /Mac|iPhone|iPad/.test(navigator.platform)) ? event.metaKey : event.ctrlKey,
            });
          }}
          onKeyDown={(event) => {
            if (isImeComposing(event)) return;
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              void openFileRef(fileRef, event.currentTarget, {
                preferWorkbench: event.metaKey || event.ctrlKey,
                newTab: (typeof navigator === "undefined" || /Mac|iPhone|iPad/.test(navigator.platform)) ? event.metaKey : event.ctrlKey,
              });
            }
          }}
          className="chat-file-link"
          {...props}
        >
          {renderFileLinkChildren(badgeFileName, children)}
        </code>
        {pickerNode}
      </>
    );
  }

  return (
    <code className={className} {...props}>
      {children}
    </code>
  );
}

const MARKDOWN_COMPONENTS: Components = {
  pre: CodeBlock,
  code: MarkdownCode,
  table: TableBlock,
  a: MarkdownLink,
  img: MarkdownImage,
};

const TEXT_ONLY_COMPONENTS: Components = {
  ...MARKDOWN_COMPONENTS,
  img: ({ alt }) => alt || null,
};

const SUMMARY_REMARK_PLUGINS = [remarkGfm];
const SUMMARY_INLINE_ELEMENTS = ["p", "a", "code", "em", "strong", "del", "img", "br"];
const SUMMARY_COMPONENTS: Components = {
  p: ({ children }) => <>{children}</>,
  a: MarkdownLink,
  img: ({ alt }) => alt || null,
};

const REMARK_PLUGINS = [remarkGfm, remarkFilePaths];
const REHYPE_PLUGINS = [rehypeHighlight];

export function MarkdownDetailsBlock({
  summary,
  defaultOpen = false,
  children,
}: {
  summary: string | null;
  defaultOpen?: boolean;
  children?: ReactNode;
}) {
  useUiLanguage();
  const [open, setOpen] = useState(defaultOpen);
  const label = summary ?? msg("详情");
  const needsInlineMarkdown = summary !== null && /[*_`~[\]\\<&]/.test(summary);
  const hasBody = children !== null && children !== undefined && children !== false;

  return (
    <details
      className="md-details"
      open={open}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        if (next !== open) setOpen(next);
      }}
    >
      <summary
        className="md-details-summary"
        onClick={(event) => {
          if (hasNonCollapsedSelection()) {
            event.preventDefault();
            return;
          }
          const target = event.target as HTMLElement | null;
          if (target?.closest("a, button, [role='button']")) {
            event.preventDefault();
          }
        }}
      >
        <IconChevronRight
          size={13}
          className={`md-details-chevron shrink-0 transition-transform duration-150 ${
            open ? "rotate-90" : ""
          }`}
        />
        <span className="md-details-title min-w-0">
          {needsInlineMarkdown ? (
            <ReactMarkdown
              remarkPlugins={SUMMARY_REMARK_PLUGINS}
              urlTransform={markdownUrlTransform}
              components={SUMMARY_COMPONENTS}
              allowedElements={SUMMARY_INLINE_ELEMENTS}
              unwrapDisallowed
            >
              {label}
            </ReactMarkdown>
          ) : (
            label
          )}
        </span>
      </summary>
      {hasBody && <div className="md-details-body">{children}</div>}
    </details>
  );
}

function renderMarkdownSegments(
  segments: readonly MarkdownSegment[],
  components: Components,
): ReactNode {
  return segments.map((segment, index) => {
    if (segment.kind === "markdown") {
      return (
        <ReactMarkdown
          key={`md-${index}`}
          remarkPlugins={REMARK_PLUGINS}
          rehypePlugins={REHYPE_PLUGINS}
          urlTransform={markdownUrlTransform}
          components={components}
        >
          {segment.text}
        </ReactMarkdown>
      );
    }
    return (
      <MarkdownDetailsBlock
        key={`details-${index}`}
        summary={segment.summary}
        defaultOpen={segment.defaultOpen}
      >
        {segment.children.length > 0
          ? renderMarkdownSegments(segment.children, components)
          : null}
      </MarkdownDetailsBlock>
    );
  });
}

export const Markdown = memo(function Markdown({
  text,
  hideImages,
  streaming,
}: {
  text: string;
  hideImages?: boolean;
  streaming?: boolean;
}) {
  const existingGallery = useContext(MarkdownImageGalleryContext);
  const components = hideImages ? TEXT_ONLY_COMPONENTS : MARKDOWN_COMPONENTS;
  const segments = useMemo(
    () => parseMarkdownDetails(text, { streaming }),
    [text, streaming],
  );

  const body = (
    <div className="prose-chat min-w-0 select-text text-ink">
      <DiagramPreviewContext.Provider value={!streaming && !hideImages}>
        {renderMarkdownSegments(segments, components)}
      </DiagramPreviewContext.Provider>
    </div>
  );

  if (existingGallery || hideImages) {
    return body;
  }

  return <MarkdownImageGalleryProvider texts={text}>{body}</MarkdownImageGalleryProvider>;
});
