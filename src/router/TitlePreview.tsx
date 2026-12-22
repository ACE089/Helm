import { useState } from "react";
import { useApp } from "../app-store";
import { relativeTime } from "../format";
import { msg } from "../locale";
import { projectNameOf } from "../sidebar-order";
import { IconArrowLeft, IconArrowRight, IconPencil } from "../ui/Icons";
import { previewTitles, stopRouter } from "./controller";
import { useRouter } from "./ledger";
import { action, AgentIcon, primary } from "./Results";
import { applyTitles } from "./titles";

export function TitlePreview() {
  const { titlePreview, busy, activity } = useRouter();
  const [excluded, setExcluded] = useState(new Set<string>());
  const [error, setError] = useState("");
  if (!titlePreview) return null;
  const { suggestions, message } = titlePreview;
  const selected = suggestions.filter(s => !excluded.has(s.key));
  const back = () => {
    if (busy) stopRouter();
    useRouter.setState({ titlePreview: undefined });
  };
  const apply = () => {
    try {
      const changed = applyTitles(selected);
      const skipped = selected.length - changed;
      back();
      useApp.getState().showToast(
        changed && skipped
          ? msg("已更新 {changed} 个会话标题，{skipped} 个会话已变化，已跳过", { changed, skipped })
          : changed
            ? msg("已更新 {changed} 个会话标题", { changed })
            : skipped
              ? msg("未更新标题，{skipped} 个会话已变化，已跳过", { skipped })
              : msg("未更新标题"),
        skipped ? "warn" : "info",
      );
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    }
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col text-ui" onKeyDown={e => { if (e.key === "Escape") back(); }}>
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-3">
        <button type="button" autoFocus className={action} onClick={back} aria-label={msg("返回 Router")}>
          <IconArrowLeft size={16} />
        </button>
        <h3 className="font-semibold">{msg("整理最近会话标题")}</h3>
        {busy && <button type="button" className={action + " ml-auto"} onClick={back}>{msg("停止")}</button>}
      </header>
      {busy || !suggestions.length ? (
        <div role="status" className="flex min-h-24 flex-1 flex-col items-center justify-center gap-3 px-6 py-6 text-center text-muted">
          <IconPencil size={20} />
          <span className={busy ? "status-shimmer" : ""}>{busy ? activity : message || msg("最近的会话标题都可以保留")}</span>
          {!busy && <button className={action} onClick={() => void previewTitles()}>{msg("重新检查")}</button>}
        </div>
      ) : (
        <>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4">
            <p className="py-3 text-xs leading-relaxed text-muted">{msg("根据最近的对话拟定，只更改 Helm 显示名。已跳过手动命名和归档会话。")}</p>
            {suggestions.map(s => (
              <label key={s.key} className="flex cursor-pointer items-start gap-3 border-t border-line px-1 py-3">
                <input type="checkbox" checked={!excluded.has(s.key)} className="mt-1 accent-accent" aria-label={s.next}
                  onChange={e => {
                    const next = new Set(excluded);
                    if (e.target.checked) next.delete(s.key);
                    else next.add(s.key);
                    setExcluded(next);
                  }} />
                <span className="min-w-0 flex-1 space-y-1">
                  <span className="flex items-center gap-1.5 text-xs text-muted">
                    <AgentIcon id={s.harness} size={13} />
                    <span className="truncate" title={s.cwd}>{projectNameOf(s.cwd)}</span>
                    <span className="ml-auto shrink-0">{relativeTime(s.time, Date.now())}</span>
                  </span>
                  <span className="block line-clamp-2 break-words text-muted" title={s.title}>{s.title}</span>
                  <span className="flex items-center gap-1.5 break-words font-medium"><IconArrowRight size={13} className="shrink-0 text-subtle" />{s.next}</span>
                </span>
              </label>
            ))}
          </div>
          {error && <p role="alert" className="px-4 py-1 text-danger">{error}</p>}
          <footer className="flex shrink-0 items-center gap-2 border-t border-line px-4 py-3">
            <span className="mr-auto text-xs text-muted">{msg("已选 {selected} / {total}", { selected: selected.length, total: suggestions.length })}</span>
            <button type="button" className={action} onClick={back}>{msg("取消")}</button>
            <button type="button" disabled={!selected.length} className={primary} onClick={apply}>{msg("应用所选标题")}</button>
          </footer>
        </>
      )}
    </div>
  );
}
