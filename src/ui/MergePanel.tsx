import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { bridge, type RepoSummary } from "../bridge";
import { useApp } from "../app-store";
import { chatPrompt, conflicts, mergeError } from "../git/merge";
import { msg } from "../locale";
import { FileTypeBadge } from "./FileTypeBadge";
import {
  IconAlertTriangle,
  IconCheck,
  IconFileDiff,
  IconGitBranch,
  IconSparkles,
} from "./Icons";
import { MergeEditor } from "./MergeEditor";
import "./merge.css";

interface Props {
  cwd: string;
  repo: RepoSummary;
  refresh: () => Promise<void>;
  compact?: boolean;
}

function Overlay({ children, close, editor }: { children: ReactNode; close: () => void; editor: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return createPortal(
    <dialog
      ref={ref}
      aria-label={editor ? msg("解决冲突") : msg("合并操作")}
      className={editor ? "merge-ui merge-screen" : "merge-ui merge-confirm"}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {children}
    </dialog>,
    document.body,
  );
}

function splitFilePath(fullPath: string): { name: string; dir: string } {
  const slash = fullPath.lastIndexOf("/");
  if (slash < 0) return { name: fullPath, dir: "" };
  return {
    name: fullPath.slice(slash + 1),
    dir: fullPath.slice(0, slash),
  };
}

export function MergePanel({ cwd, repo, refresh, compact }: Props) {
  const files = conflicts(repo);
  const [dialog, setDialog] = useState<"editor" | "abort" | "finish" | null>(null);
  const [path, setPath] = useState("");
  const [stamp, setStamp] = useState("");
  const changed = stamp !== (repo.indexStamp ?? "");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const head = repo.mergeHead;
  const showToast = useApp.getState().showToast;
  const close = () => {
    if (!busy) {
      setDialog(null);
      setError("");
    }
  };
  const open = (nextPath: string) => {
    setPath(nextPath);
    setDialog("editor");
  };

  const ask = (paths: string[]) => {
    const app = useApp.getState();
    app.newChat(cwd, chatPrompt(repo, paths));
    const next = useApp.getState().activeTabId;
    if (next && next !== app.activeTabId) {
      close();
      app.openReviewInWorkbench({ tabId: next, scopeHint: "all" });
    }
  };

  async function confirm() {
    if (!head || busy || changed || (dialog !== "finish" && dialog !== "abort")) return;
    setBusy(true);
    try {
      await bridge.gitMerge(
        cwd,
        repo.relPath,
        dialog === "finish"
          ? { kind: "finish", head, stamp, message }
          : { kind: "abort", head, stamp },
      );
      setDialog(null);
      showToast(dialog === "finish" ? msg("本地合并已完成，尚未推送") : msg("已中止合并"), "info");
    } catch (e) {
      setError(mergeError(e));
    } finally {
      setBusy(false);
      await refresh();
    }
  }

  const remaining = files.length;
  const isReady = remaining === 0;

  return (
    <div className="merge-ui merge-panel">
      <div className={`merge-card${isReady ? " ready" : ""}${compact ? " compact" : ""}`}>
        <div className="merge-card-head">
          <span className="merge-card-tile" aria-hidden="true">
            {remaining ? <IconAlertTriangle size={15} /> : <IconCheck size={15} />}
          </span>
          <div className="merge-card-copy">
            <span className="merge-card-title truncate" title={repo.name}>
              {compact && `${repo.name} · `}
              {remaining ? msg("{count} 个文件存在冲突", { count: remaining }) : msg("所有冲突已解决")}
            </span>
            {!compact && (
              <p className="merge-card-sub">
                {remaining
                  ? msg("打开三方对比逐块处理，或在 AI 会话中解决冲突")
                  : msg("冲突文件已暂存，确认后生成本地合并提交")}
              </p>
            )}
          </div>
          {head && (
            <button
              type="button"
              className="merge-danger-ghost shrink-0"
              onClick={() => {
                setStamp(repo.indexStamp ?? "");
                setDialog("abort");
              }}
            >
              {msg("中止合并")}
            </button>
          )}
        </div>

        <div className="merge-card-actions">
          {remaining ? (
            <>
              <button
                type="button"
                className="merge-primary"
                onClick={() => open(files[0].path)}
              >
                <IconFileDiff size={13} />
                {msg("解决冲突")}
              </button>
              <button
                type="button"
                className="merge-secondary"
                onClick={() => ask(files.map((f) => f.path))}
              >
                <IconSparkles size={13} />
                {msg("AI 解决")}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="merge-primary"
              onClick={() => {
                setMessage(`Merge ${head?.slice(0, 10)} into ${repo.branch}`);
                setStamp(repo.indexStamp ?? "");
                setDialog("finish");
              }}
            >
              <IconCheck size={13} />
              {msg("完成合并")}
            </button>
          )}
        </div>
      </div>

      {/* Conflict file list */}
      {!compact && remaining > 0 && (
        <div>
          <div className="merge-section-head">
            <span>{msg("冲突文件")}</span>
            <span className="merge-count-pill">{remaining}</span>
          </div>
          <div className="merge-file-list">
            {files.map((f) => {
              const { name, dir } = splitFilePath(f.path);
              return (
                <div key={f.path} className="merge-entry">
                  <button
                    type="button"
                    className="merge-entry-main"
                    title={f.path}
                    onClick={() => open(f.path)}
                  >
                    <FileTypeBadge fileName={f.path} />
                    <span className="merge-entry-name">{name}</span>
                    {dir && <span className="merge-entry-dir">{dir}</span>}
                    <span className="merge-entry-badge">{msg("冲突")}</span>
                  </button>
                  <button
                    type="button"
                    title={msg("用 AI 解决 {path}", { path: f.path })}
                    aria-label={msg("用 AI 解决 {path}", { path: f.path })}
                    className="merge-icon-btn sm merge-entry-ai"
                    onClick={() => ask([f.path])}
                  >
                    <IconSparkles size={13} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Fullscreen MergeEditor or Abort/Finish Sheet */}
      {dialog && (
        <Overlay close={close} editor={dialog === "editor"}>
          {dialog === "editor" ? (
            <MergeEditor {...{ cwd, repo, refresh, path, open, close, ask, busy, setBusy }} />
          ) : (
            <div>
              <div className="merge-confirm-head">
                <span
                  className={`merge-confirm-icon ${dialog === "abort" ? "danger" : "ok"}`}
                  aria-hidden="true"
                >
                  {dialog === "abort" ? <IconAlertTriangle size={16} /> : <IconCheck size={16} />}
                </span>
                <div className="min-w-0 flex-1">
                  <h2 className="text-[14px] font-semibold text-ink-strong">
                    {dialog === "abort" ? msg("中止本次合并？") : msg("完成本地合并")}
                  </h2>
                  <p className="mt-1 text-ui-xs leading-relaxed text-muted">
                    {dialog === "abort"
                      ? msg("将放弃本次合并中的所有处理结果，Git 会尝试恢复合并前的状态。")
                      : msg("将提交暂存区中的全部 {count} 个文件（含自动合并与外部暂存改动），不会自动推送。", { count: repo.staged.length })}
                  </p>
                </div>
              </div>

              <div className="merge-confirm-body">
                <span className="merge-confirm-meta">
                  <IconGitBranch size={11} />
                  <span>{repo.name}</span>
                  <span className="text-subtle">/</span>
                  <span>{repo.branch}</span>
                </span>

                {dialog === "finish" && (
                  <label className="flex flex-col gap-1.5">
                    <span className="text-ui-xs font-medium text-muted">{msg("合并提交信息")}</span>
                    <textarea
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      aria-label={msg("合并提交信息")}
                      rows={3}
                      value={message}
                      onChange={(e) => setMessage(e.target.value)}
                    />
                  </label>
                )}

                {changed && (
                  <div role="alert" className="merge-callout warn">
                    <IconAlertTriangle size={14} className="mt-0.5 shrink-0" />
                    <span>{msg("暂存区已更新，请取消并重新核对本次合并。")}</span>
                  </div>
                )}
                {error && (
                  <div role="alert" className="merge-callout danger">
                    <IconAlertTriangle size={14} className="mt-0.5 shrink-0" />
                    <span>{error}</span>
                  </div>
                )}
              </div>

              <div className="merge-confirm-foot">
                <button type="button" className="merge-secondary" disabled={busy} onClick={close}>
                  {msg("取消")}
                </button>
                <button
                  type="button"
                  className={dialog === "abort" ? "merge-danger-solid" : "merge-primary"}
                  disabled={
                    busy || changed || (dialog === "finish" && (!message.trim() || !!remaining))
                  }
                  onClick={() => void confirm()}
                >
                  {busy && <span className="merge-spin" aria-hidden="true" />}
                  {dialog === "abort" ? msg("确认中止") : msg("确认提交")}
                </button>
              </div>
            </div>
          )}
        </Overlay>
      )}
    </div>
  );
}
