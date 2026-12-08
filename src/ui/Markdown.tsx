import {
  memo,
  useEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type CSSProperties,
} from "react";
import { isImeComposing } from "./ime";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { bridge } from "../bridge";
import { useApp } from "../app-store";
import { IconCheck, IconCopy } from "./Icons";
import {
  hastTableToMarkdown,
  tableElementToMarkdown,
  type HastNodeLike,
} from "./table-markdown";

async function writeClipboardText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback if Clipboard API rejects.
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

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

function CodeBlock(props: ComponentPropsWithoutRef<"pre">) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const text = extractText(props.children);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <div className="group/code relative my-3 rounded-[10px] border border-line bg-canvas">
      <button
        type="button"
        onClick={() => {
          void writeClipboardText(text);
          setCopied(true);
          if (timerRef.current) clearTimeout(timerRef.current);
          timerRef.current = setTimeout(() => setCopied(false), 1200);
        }}
        className="absolute right-2 top-2 rounded-md px-2 py-0.5 font-mono text-[11px] text-muted opacity-0 transition-opacity group-hover/code:opacity-100 focus-visible:opacity-100 hover:bg-hover hover:text-ink"
      >
        {copied ? "已复制" : "复制"}
      </button>
      <pre className="overflow-x-auto p-3 font-mono text-[12.5px] leading-[1.6]" {...props} />
    </div>
  );
}

const EXPANDED_MAX_WIDTH_PX = 1280;
const EXPANDED_SIDE_GUTTER_PX = 24;
const TABLE_MENU_WIDTH_PX = 176;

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

function TableBlock({ node, children, ...tableProps }: TableBlockProps) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [expandedLayout, setExpandedLayout] = useState<ExpandedLayout | null>(null);
  const [menuAlign, setMenuAlign] = useState<"right" | "left">("right");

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
    if (!open && wrapRef.current) {
      const wrapRect = wrapRef.current.getBoundingClientRect();
      const scrollContainer = findScrollContainer(wrapRef.current);
      const leftBound = scrollContainer ? scrollContainer.getBoundingClientRect().left + 8 : 8;
      setMenuAlign(wrapRect.right - TABLE_MENU_WIDTH_PX < leftBound ? "left" : "right");
    }
    setOpen((prev) => !prev);
  };

  const handleCopyMarkdown = async () => {
    setOpen(false);
    const markdown = hastTableToMarkdown(node) || tableElementToMarkdown(tableRef.current);
    const { showToast } = useApp.getState();
    if (!markdown) {
      showToast("表格内容为空，无法复制", "error");
      return;
    }

    const ok = await writeClipboardText(markdown);
    if (ok) {
      setCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopied(false), 1400);
      showToast("已复制为 Markdown", "info");
    } else {
      showToast("复制失败", "error");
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
          aria-label="表格操作"
          aria-haspopup="menu"
          aria-expanded={open}
          title={copied ? "已复制" : "表格操作"}
          onClick={handleToggleMenu}
          className={`flex h-[26px] w-[26px] items-center justify-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-line-strong ${
            open
              ? "bg-active text-ink"
              : copied
                ? "text-ok"
                : "text-muted hover:bg-hover hover:text-ink"
          }`}
        >
          {copied ? <IconCheck size={14} className="text-ok" /> : <IconMoreVertical size={14} />}
        </button>

        {open && (
          <div
            role="menu"
            aria-label="表格操作"
            className={`popover-panel absolute top-full mt-1.5 z-30 min-w-[172px] p-1 ${
              menuAlign === "right" ? "right-0" : "left-0"
            }`}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => void handleCopyMarkdown()}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] font-medium text-ink transition-colors hover:bg-hover"
            >
              <IconCopy size={14} className="text-muted" />
              <span>复制为 Markdown</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={handleToggleWidth}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] font-medium text-ink transition-colors hover:bg-hover"
            >
              {expanded ? (
                <IconShrinkHorizontal size={14} className="text-muted" />
              ) : (
                <IconMoveHorizontal size={14} className="text-muted" />
              )}
              <span>{expanded ? "恢复宽度" : "展开宽度"}</span>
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

function openLink(href: string) {
  bridge.openExternal(href).catch((error: { code?: string; message?: string }) => {
    const { notify } = useApp.getState();
    if (error.code === "guard_required") {
      void writeClipboardText(href);
      notify("已复制链接，请在 ClaudeGuard 的隔离浏览器中打开", "info");
    } else {
      notify(`无法打开链接：${error.message ?? ""}`, "error");
    }
  });
}

function MarkdownLink({ href, children }: ComponentPropsWithoutRef<"a">) {
  return (
    <a
      href={href}
      onClick={(event) => {
        event.preventDefault();
        if (href) openLink(href);
      }}
    >
      {children}
    </a>
  );
}

const MARKDOWN_COMPONENTS: Components = {
  pre: CodeBlock,
  table: TableBlock,
  a: MarkdownLink,
};

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="prose-chat min-w-0 select-text text-ink">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeHighlight]}
        components={MARKDOWN_COMPONENTS}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
