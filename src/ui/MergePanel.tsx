import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { bridge, type RepoSummary } from "../bridge";
import { useApp } from "../app-store";
import { chatPrompt, conflicts, mergeError } from "../git/merge";
import { FileTypeBadge } from "./FileTypeBadge";
import { IconAlertTriangle, IconCheck, IconSparkles } from "./Icons";
import { MergeEditor } from "./MergeEditor";
import "./merge.css";

interface Props {
  cwd: string;
  tabId: string;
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
    <dialog ref={ref} aria-label={editor ? "解决冲突" : "合并操作"}
      className={editor ? "merge-ui merge-screen" : "merge-ui merge-confirm"}
      onCancel={e => { e.preventDefault(); close(); }}
      onKeyDown={e => e.stopPropagation()}>
      {children}
    </dialog>, document.body,
  );
}

export function MergePanel({ cwd, tabId, repo, refresh, compact }: Props) {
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
  const close = () => { if (!busy) { setDialog(null); setError(""); } };
  const open = (path: string) => { setPath(path); setDialog("editor"); };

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
      await bridge.gitMerge(cwd, repo.relPath, dialog === "finish"
        ? { kind: "finish", head, stamp, message } : { kind: "abort", head, stamp });
      setDialog(null);
      showToast(dialog === "finish" ? "本地合并已完成，尚未推送" : "已中止合并", "info");
    } catch (e) {
      setError(mergeError(e));
    } finally {
      setBusy(false);
      await refresh();
    }
  }

  const remaining = files.length;
  return <div className="merge-ui merge-panel">
    <div className={remaining ? "merge-banner" : "merge-banner ready"}>
      <div className="merge-row">
        {remaining ? <IconAlertTriangle size={16}/> : <IconCheck/>}
        <strong className="min-w-0 flex-1 truncate" title={repo.name}>
          {compact && repo.name + " · "}{remaining ? remaining + " 个文件存在冲突" : "冲突已解决，等待合并提交"}
        </strong>
        {head && <button className="text-muted" onClick={() => { setStamp(repo.indexStamp ?? ""); setDialog("abort"); }}>中止合并</button>}
      </div>
      <div className="merge-row mt-2">
        {remaining ? <>
          <button className="merge-primary" onClick={() => open(files[0].path)}>解决冲突</button>
          <button className="merge-secondary" onClick={() => ask(files.map(f => f.path))}>
            <IconSparkles size={14}/> AI 解决
          </button>
        </> : <button className="merge-primary" onClick={() => {
          setMessage(`Merge ${head?.slice(0, 10)} into ${repo.branch}`);
          setStamp(repo.indexStamp ?? "");
          setDialog("finish");
        }}>完成合并</button>}
      </div>
    </div>
    {!compact && files.map(f => <div key={f.path} className="merge-row merge-entry">
      <button className="min-w-0 flex-1" title={f.path} onClick={() => open(f.path)}>
        <IconAlertTriangle size={13} className="text-warn"/>
        <FileTypeBadge fileName={f.path}/>
        <span className="truncate">{f.path.split("/").at(-1)}</span>
        <span className="truncate text-subtle">{f.path.slice(0, f.path.lastIndexOf("/") + 1)}</span>
      </button>
      <button title={`用 AI 解决 ${f.path}`} className="text-muted" onClick={() => ask([f.path])}><IconSparkles size={14}/></button>
    </div>)}
    {dialog && <Overlay close={close} editor={dialog === "editor"}>
      {dialog === "editor" ?
        <MergeEditor {...{cwd, tabId, repo, refresh, path, open, close, ask, busy, setBusy}}/> :
        <>
          <h2 className="text-ui-lg font-semibold">{dialog === "abort" ? "中止本次合并？" : "完成合并"}</h2>
          <p className="my-3 text-muted">{repo.name} · {repo.branch}　{dialog === "abort"
            ? "将放弃本次合并中的处理结果，Git 会尝试恢复合并前的修改。"
            : `将提交当前索引中的全部 ${repo.staged.length} 个文件，包括自动合并与外部暂存的修改。不会推送。`}</p>
          {dialog === "finish" && <textarea aria-label="合并提交信息" rows={3} value={message}
            onChange={e => setMessage(e.target.value)}/>}
          {changed && <p role="alert" className="text-warn">暂存区已更新，请取消并重新核对本次合并。</p>}
          {error && <p role="alert" className="text-danger">{error}</p>}
          <div className="merge-row mt-4 justify-end">
            <button disabled={busy} onClick={close}>取消</button>
            <button className="merge-primary" disabled={busy || changed || (dialog === "finish" && (!message.trim() || !!remaining))}
              onClick={() => void confirm()}>{dialog === "abort" ? "确认中止" : "确认提交"}</button>
          </div>
        </>}
    </Overlay>}
  </div>;
}
