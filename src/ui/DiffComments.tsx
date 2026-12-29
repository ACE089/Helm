import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useApp } from "../app-store";
import { msg } from "../locale";
import { addDiffCommentToDraft, type DiffCommentLine, type DiffCommentSource } from "../review/comments";
import { IconPlus } from "./Icons";
import { isImeComposing } from "./ime";

const lineKey = (line: DiffCommentLine) => JSON.stringify([line.side, line.line, line.text]);
type Selection = { line: DiffCommentLine; anchor: HTMLElement };
const Comments = createContext<{
  active: string | null;
  select: (selection: Selection) => void;
} | null>(null);

export function DiffCommentProvider({ children, ...source }: DiffCommentSource & { children: ReactNode }) {
  const available = useApp(s => !!source.tabId && s.tabs[source.tabId]?.cwd === source.cwd);
  const [selection, setSelection] = useState<Selection | null>(null);
  const drafts = useRef(new Map<string, string>());
  const select = useCallback((next: Selection) => {
    setSelection(prev => (prev && lineKey(prev.line) === lineKey(next.line) ? null : next));
  }, []);
  const close = useCallback(() => setSelection(null), []);
  return <Comments.Provider value={available ? { active: selection ? lineKey(selection.line) : null, select } : null}>
    {children}
    {available && selection && createPortal(<CommentForm
      key={lineKey(selection.line)} source={source} selection={selection} drafts={drafts.current}
      close={close}
    />, document.body)}
  </Comments.Provider>;
}

export function DiffCommentButton({ line }: { line: DiffCommentLine | null }) {
  const context = useContext(Comments);
  if (!context) return null;
  if (!line) return <span aria-hidden="true" className="inline-block w-5 shrink-0" />;
  const isActive = context.active === lineKey(line);
  const label = msg("批注{side}第 {line} 行", { side: line.side === "old" ? msg("旧版") : msg("新版"), line: line.line });
  return <button
    type="button" title={label} aria-label={label}
    aria-expanded={isActive}
    onClick={event => context.select({ line, anchor: event.currentTarget })}
    className={`inline-flex h-[var(--code-line-height)] w-5 shrink-0 select-none items-center justify-center rounded transition-colors hover:bg-hover hover:text-ink focus-visible:opacity-100 ${
      isActive ? "bg-hover text-ink opacity-100" : "text-muted opacity-0 group-hover/diff-line:opacity-100"
    }`}
  ><IconPlus size={12} /></button>;
}

function CommentForm({ source, selection: { line, anchor }, drafts, close }: {
  source: DiffCommentSource; selection: Selection; drafts: Map<string, string>; close: () => void;
}) {
  const key = lineKey(line);
  const [text, setText] = useState(drafts.get(key) ?? "");
  const root = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: 8, top: 8 });
  useLayoutEffect(() => {
    const place = () => {
      if (!anchor.isConnected) { close(); return; }
      const rect = anchor.getBoundingClientRect();
      const height = root.current?.offsetHeight ?? 180;
      const width = Math.min(420, window.innerWidth - 16);
      setPosition({
        left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
        top: Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - height - 8)),
      });
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => { window.removeEventListener("scroll", place, true); window.removeEventListener("resize", place); };
  }, [anchor, close]);
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target) && !anchor.contains(event.target)) close();
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [anchor, close]);
  const add = () => {
    if (!addDiffCommentToDraft(source, line, text)) return;
    drafts.delete(key);
    close();
  };
  return <div ref={root} role="dialog" aria-label={msg("行批注")} data-modal-overlay="true"
    style={{ ...position, width: "min(420px, calc(100vw - 16px))", maxHeight: "calc(100vh - 16px)" }}
    className="fixed z-[100] overflow-y-auto rounded-lg border border-line bg-surface p-3 font-sans text-ui-sm leading-normal shadow-lg"
    onKeyDown={event => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); anchor.focus(); }
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); add(); }
    }}>
    <div className="mb-2 text-ui-xs text-muted">{msg("批注{side}第 {line} 行", { side: line.side === "old" ? msg("旧版") : msg("新版"), line: line.line })}</div>
    <textarea
      autoFocus aria-label={msg("行批注")} placeholder={msg("描述这一行需要调整的地方…")}
      rows={3} value={text}
      onChange={event => { setText(event.target.value); drafts.set(key, event.target.value); }}
      className="block w-full resize-y rounded-md border border-line bg-canvas px-2 py-1.5 text-ink outline-none focus:border-blue"
    />
    <div className="mt-2 flex justify-end gap-2">
      <button type="button" className="rounded px-2 py-1 text-muted transition-colors hover:bg-hover hover:text-ink" onClick={() => { close(); anchor.focus(); }}>{msg("取消")}</button>
      <button type="button" disabled={!text.trim()} className="rounded bg-blue px-2.5 py-1 text-white disabled:opacity-40" onClick={add}>{msg("加入会话草稿")}</button>
    </div>
  </div>;
}
