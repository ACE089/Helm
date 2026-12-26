import { useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../app-store";
import { bridge, type AcpSessionInfo } from "../bridge";
import { relativeTime } from "../format";
import { hiddenKimiIds, kimiImportCandidates, kimiModifiedAtMs, linkKimi, mergeKimi } from "../kimi";
import { msg } from "../locale";
import { HarnessIcon, IconSearch, IconX } from "./Icons";

const offeredKey = "helm.kimi.import-offered";
const PAGE_SIZE = 50;

function readOffered(): boolean {
  try {
    return Boolean(localStorage.getItem(offeredKey));
  } catch {
    return true;
  }
}

function markOffered() {
  try {
    localStorage.setItem(offeredKey, "1");
  } catch {
    /* ignore unavailable storage */
  }
}

export function KimiWelcomeImport({ ready = true }: { ready?: boolean }) {
  const installed = useApp((state) => state.harnessStatuses.kimi?.installed);
  const [recent, setRecent] = useState<AcpSessionInfo[]>([]);
  useEffect(() => {
    if (!ready || !installed || readOffered()) return;
    let active = true;
    void bridge
      .acpListSessions("kimi")
      .then((list) => {
        if (!active) return;
        const hidden = hiddenKimiIds(useApp.getState().workspace.hiddenAcpSessions);
        const candidates = kimiImportCandidates(list, hidden).slice(0, 8);
        if (candidates.length) setRecent(candidates);
        else markOffered();
      })
      .catch(() => {
        /* Retry on next launch. */
      });
    return () => {
      active = false;
    };
  }, [ready, installed]);
  return recent.length ? (
    <KimiImport
      recent={recent}
      close={() => {
        markOffered();
        setRecent([]);
      }}
    />
  ) : null;
}

export function KimiImport({ recent, close }: { recent?: AcpSessionInfo[]; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [allRows, setAllRows] = useState<AcpSessionInfo[]>(recent ?? []);
  const [selected, setSelected] = useState(new Map<string, AcpSessionInfo>());
  const [search, setSearch] = useState("");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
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
    void bridge
      .acpListSessions("kimi")
      .then((list) => {
        if (!active) return;
        const hidden = hiddenKimiIds(useApp.getState().workspace.hiddenAcpSessions);
        setAllRows(kimiImportCandidates(list, hidden));
      })
      .catch(() => {
        if (active) setError("load");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [recent, retry]);

  const filtered = useMemo(() => {
    if (recent) return allRows;
    const query = search.trim().toLowerCase();
    if (!query) return allRows;
    return allRows.filter(
      (session) =>
        session.title.toLowerCase().includes(query) ||
        session.cwd.toLowerCase().includes(query),
    );
  }, [allRows, recent, search]);

  const rows = recent ? filtered : filtered.slice(0, visibleCount);
  const hasMore = !recent && filtered.length > visibleCount;

  const submit = () => {
    if (!linkKimi([...selected.keys()])) {
      setError("save");
      return;
    }
    useApp.setState((state) => ({
      sessions: mergeKimi(state.sessions, [...selected.values()]),
    }));
    useApp
      .getState()
      .showToast(msg("已导入 {count} 个 Kimi Code 会话", { count: selected.size }));
    close();
  };

  const errorMessage =
    error === "load"
      ? msg("未能读取本机历史。请检查 Kimi Code CLI 和登录状态。")
      : error === "save"
        ? msg("无法保存会话关联，请检查本地存储空间。")
        : null;

  return (
    <dialog
      ref={ref}
      aria-labelledby="kimi-import-title"
      aria-modal="true"
      onCancel={close}
      onKeyDown={(e) => e.stopPropagation()}
      className="helm-modal-panel m-auto w-[540px] max-w-[92vw] rounded-2xl border border-line bg-surface text-ink shadow-2xl backdrop:bg-black/25"
    >
      <div className="flex max-h-[80vh] flex-col">
        <header className="px-5 pt-5 pb-4">
          <div className="flex items-center gap-2">
            <HarnessIcon id="kimi" size={22} />
            <h2 id="kimi-import-title" className="flex-1 text-[16px] font-semibold">
              {recent ? msg("要导入最近的 Kimi Code 对话吗？") : msg("导入 Kimi Code 会话")}
            </h2>
            <button
              type="button"
              aria-label={msg("关闭")}
              className="rounded-md p-1 text-muted hover:bg-hover hover:text-ink"
              onClick={close}
            >
              <IconX />
            </button>
          </div>
          <p className="mt-2 text-[12.5px] leading-5 text-muted">
            {recent
              ? msg("勾选后可在 Helm 继续原对话，消息会同步到 Kimi Code。归档和移除仅影响 Helm。稍后可在设置中导入更多历史。")
              : msg("勾选后可在 Helm 继续原对话，消息会同步到 Kimi Code。归档和移除仅影响 Helm。")}
          </p>
          {!recent && (
            <label className="mt-3 flex items-center gap-2 rounded-lg border border-line bg-canvas px-3 py-2 text-muted">
              <IconSearch size={14} />
              <input
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                autoFocus
                value={search}
                onChange={(e) => {
                  setVisibleCount(PAGE_SIZE);
                  setSearch(e.target.value);
                }}
                className="w-full bg-transparent text-[13px] text-ink outline-none"
                placeholder={msg("搜索本机 Kimi Code 历史")}
              />
            </label>
          )}
        </header>
        <div className="min-h-0 overflow-y-auto border-y border-line px-2 py-1">
          {rows.map((session) => {
            const modifiedAtMs = kimiModifiedAtMs(session.updatedAt);
            return (
              <label
                key={session.sessionId}
                className="flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 hover:bg-hover"
              >
                <input
                  type="checkbox"
                  checked={selected.has(session.sessionId)}
                  onChange={(e) => {
                    const nextSelection = new Map(selected);
                    if (e.target.checked) nextSelection.set(session.sessionId, session);
                    else nextSelection.delete(session.sessionId);
                    setSelected(nextSelection);
                  }}
                />
                <div className="min-w-0 flex-1">
                  <div title={session.title} className="truncate text-[13px] font-medium">
                    {session.title || msg("未命名会话")}
                  </div>
                  <div
                    title={session.cwd}
                    dir="rtl"
                    className="mt-0.5 truncate text-left text-[11.5px] text-muted"
                  >
                    <bdi>{session.cwd}</bdi>
                  </div>
                </div>
                {modifiedAtMs > 0 && (
                  <span className="shrink-0 text-[11px] text-subtle">
                    {relativeTime(modifiedAtMs)}
                  </span>
                )}
              </label>
            );
          })}
          {errorMessage ? (
            <div className="p-4 text-center text-[12px] text-danger">
              {errorMessage}{" "}
              {error === "load" && (
                <button type="button" onClick={() => setRetry((n) => n + 1)}>
                  {msg("重试")}
                </button>
              )}
            </div>
          ) : loading ? (
            <p className="py-5 text-center text-[13px] text-muted">{msg("正在读取历史…")}</p>
          ) : hasMore ? (
            <button
              type="button"
              className="w-full py-3 text-[13px] text-blue"
              onClick={() => setVisibleCount((n) => n + PAGE_SIZE)}
            >
              {msg("加载更多")}
            </button>
          ) : (
            !rows.length && (
              <p className="py-7 text-center text-[13px] text-muted">
                {msg("没有可导入的会话")}
              </p>
            )
          )}
        </div>
        <footer className="flex items-center justify-end gap-2 p-4 text-[13px]">
          <button
            type="button"
            className="rounded-lg px-3 py-2 text-muted hover:bg-hover"
            onClick={close}
          >
            {recent ? msg("暂不导入") : msg("取消")}
          </button>
          <button
            type="button"
            disabled={!selected.size}
            onClick={submit}
            className="rounded-lg bg-accent px-4 py-2 font-medium text-accent-ink disabled:opacity-40"
          >
            {selected.size
              ? msg("导入所选 ({count})", { count: selected.size })
              : msg("导入所选")}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
