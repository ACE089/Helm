import { useEffect, useRef, useState } from "react";
import { useApp } from "../app-store";
import { bridge, type CodexThread } from "../bridge";
import { codexIds, linkCodex, mergeCodex } from "../codex";
import { relativeTime } from "../format";
import { msg } from "../locale";
import { IconHarnessCodex, IconSearch, IconX } from "./Icons";

const offeredKey = "helm.codex.import-offered";

function readOffered(): boolean {
  try { return Boolean(localStorage.getItem(offeredKey)); } catch { return true; }
}

function markOffered() {
  try { localStorage.setItem(offeredKey, "1"); } catch { /* ignore unavailable storage */ }
}

export function CodexWelcomeImport({ onSettled }: { onSettled?: () => void } = {}) {
  const installed = useApp(state => state.harnessStatuses.codex?.installed);
  const [recent, setRecent] = useState<CodexThread[]>([]);
  const settledRef = useRef(false);
  const settle = () => {
    if (settledRef.current) return;
    settledRef.current = true;
    onSettled?.();
  };
  useEffect(() => {
    if (installed === undefined) return;
    if (!installed || readOffered()) {
      settle();
      return;
    }
    let active = true;
    void bridge.codexHistory({ recent: true }).then(page => {
      if (!active) return;
      const linked = new Set(codexIds());
      const candidates = page.data.filter(t => t.source !== "Helm" && !linked.has(t.id)).slice(0, 8);
      if (candidates.length) setRecent(candidates);
      else {
        markOffered();
        settle();
      }
    }).catch(() => {
      /* Retry on next launch, but unblock subsequent welcome imports. */
      if (active) settle();
    });
    return () => { active = false; };
  }, [installed]);
  return recent.length ? <CodexImport recent={recent} close={() => {
    markOffered();
    setRecent([]);
    settle();
  }} /> : null;
}

export function CodexImport({ recent, close }: { recent?: CodexThread[]; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [rows, setRows] = useState(recent ?? []);
  const [selected, setSelected] = useState(new Map<string, CodexThread>());
  const [search, setSearch] = useState("");
  const [cursor, setCursor] = useState<string>();
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(!recent);
  const [error, setError] = useState<"load" | "save" | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    if (recent) return;
    let active = true;
    setLoading(true);
    setError(null);
    const timer = setTimeout(() => {
      void bridge.codexHistory({ recent: false, cursor, search: search.trim() || undefined }).then(page => {
        if (!active) return;
        const linked = new Set(codexIds());
        setRows(prev => {
          const all = new Map((cursor ? prev : []).map(t => [t.id, t]));
          for (const thread of page.data) if (!linked.has(thread.id)) all.set(thread.id, thread);
          return Array.from(all.values());
        });
        setNext(page.nextCursor);
      }).catch(() => {
        if (active) setError("load");
      }).finally(() => { if (active) setLoading(false); });
    }, search ? 240 : 0);
    return () => { active = false; clearTimeout(timer); };
  }, [recent, cursor, search, retry]);

  const submit = () => {
    try { linkCodex([...selected.keys()]); } catch { setError("save"); return; }
    useApp.setState(state => ({ sessions: mergeCodex(state.sessions, [...selected.values()]) }));
    useApp.getState().showToast(msg("已导入 {count} 个 Codex 会话", { count: selected.size }));
    close();
  };
  const errorMessage = error === "load"
    ? msg("未能读取本机历史。请检查 Codex CLI 和登录状态。")
    : error === "save"
      ? msg("无法保存会话关联，请检查本地存储空间。")
      : null;
  return (
    <dialog ref={ref} aria-labelledby="codex-import-title" aria-modal="true" onCancel={close}
      onKeyDown={e => e.stopPropagation()}
      className="helm-modal-panel m-auto w-[540px] max-w-[92vw] rounded-2xl border border-line bg-surface text-ink shadow-2xl backdrop:bg-black/25">
      <div className="flex max-h-[80vh] flex-col">
        <header className="px-5 pt-5 pb-4">
          <div className="flex items-center gap-2">
            <IconHarnessCodex size={22} />
            <h2 id="codex-import-title" className="flex-1 text-[16px] font-semibold">{recent ? msg("要导入最近的 Codex 对话吗？") : msg("导入 Codex 会话")}</h2>
            <button type="button" aria-label={msg("关闭")} className="rounded-md p-1 text-muted hover:bg-hover hover:text-ink" onClick={close}><IconX /></button>
          </div>
          <p className="mt-2 text-[12.5px] leading-5 text-muted">
            {recent
              ? msg("勾选后可在 Helm 继续原对话，消息会同步到 Codex。归档仅在 Helm 生效，永久删除会同时删除 Codex 本地记录。稍后可在设置中导入更多历史。")
              : msg("勾选后可在 Helm 继续原对话，消息会同步到 Codex。归档仅在 Helm 生效，永久删除会同时删除 Codex 本地记录。")}
          </p>
          {!recent && <label className="mt-3 flex items-center gap-2 rounded-lg border border-line bg-canvas px-3 py-2 text-muted">
            <IconSearch size={14} />
            <input autoCorrect="off" autoCapitalize="off" spellCheck={false} autoFocus value={search} onChange={e => { setCursor(undefined); setNext(null); setRows([]); setSearch(e.target.value); }}
              className="w-full bg-transparent text-[13px] text-ink outline-none" placeholder={msg("搜索本机 Codex 历史")} />
          </label>}
        </header>
        <div className="min-h-0 overflow-y-auto border-y border-line px-2 py-1">
          {rows.map(thread => <label key={thread.id} className="flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 hover:bg-hover">
            <input type="checkbox" checked={selected.has(thread.id)} onChange={e => {
              const nextSelection = new Map(selected);
              if (e.target.checked) nextSelection.set(thread.id, thread);
              else nextSelection.delete(thread.id);
              setSelected(nextSelection);
            }} />
            <div className="min-w-0 flex-1">
              <div title={thread.title} className="truncate text-[13px] font-medium">{thread.title || msg("未命名会话")}</div>
              <div title={thread.cwd} dir="rtl" className="mt-0.5 truncate text-left text-[11.5px] text-muted"><bdi>{thread.source} · {thread.cwd}</bdi></div>
            </div>
            <span className="text-[11px] text-subtle">{relativeTime(thread.modifiedAtMs)}</span>
          </label>)}
          {errorMessage ? <div className="p-4 text-center text-[12px] text-danger">{errorMessage} <button onClick={() => setRetry(n => n + 1)}>{msg("重试")}</button></div> :
            loading ? <p className="py-5 text-center text-[13px] text-muted">{msg("正在读取历史…")}</p> :
            next ? <button className="w-full py-3 text-[13px] text-blue" onClick={() => setCursor(next)}>{msg("加载更多")}</button> :
            !rows.length && <p className="py-7 text-center text-[13px] text-muted">{msg("没有可导入的会话")}</p>}
        </div>
        <footer className="flex items-center justify-end gap-2 p-4 text-[13px]">
          <button className="rounded-lg px-3 py-2 text-muted hover:bg-hover" onClick={close}>{recent ? msg("暂不导入") : msg("取消")}</button>
          <button disabled={!selected.size} onClick={submit} className="rounded-lg bg-accent px-4 py-2 font-medium text-accent-ink disabled:opacity-40">
            {selected.size ? msg("导入所选 ({count})", { count: selected.size }) : msg("导入所选")}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
