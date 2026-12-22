import { useEffect, useMemo, useState } from "react";
import { bridge } from "../bridge";
import type { GitBranchInfo, GitMergePreview, RepoSummary } from "../bridge/types";
import { defaultPullSource, formatGitError, orderedBaseRefs } from "../git/branch-actions";
import { useApp } from "../app-store";
import { msg, useUiLanguage } from "../locale";
import {
  AnchoredMenu, GitModal, MenuSearch, RefOptionList, displayRef, useOptionKeys, useRefFilter,
} from "./GitControls";
import { IconArrowDown, IconChevronDown, IconGitBranch, IconGitGraph } from "./Icons";

interface Props {
  cwd: string;
  repo: RepoSummary;
  pull: boolean;
  aiBusy: boolean;
  onClose: () => void;
  onChanged: () => void;
}

export function GitMergeDialog({ cwd, repo, pull, aiBusy, onClose, onChanged }: Props) {
  const { relPath, branch } = repo;
  const [info, setInfo] = useState<GitBranchInfo | null>(null);
  const [source, setSource] = useState("");
  const [picker, setPicker] = useState<HTMLButtonElement | null>(null);
  const [preview, setPreview] = useState<GitMergePreview | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let stopped = false;
    bridge.gitBranches(cwd, relPath).then((next) => {
      if (stopped) return;
      if (next.error) return setError(next.error);
      setInfo(next);
      if (pull) setSource(defaultPullSource(next) ?? "");
    }).catch((err) => {
      if (!stopped) setError(formatGitError(err));
    });
    return () => { stopped = true; };
  }, [cwd, relPath, pull]);

  useEffect(() => {
    if (!source) return;
    let stopped = false;
    setError("");
    setPreview(null);
    bridge.gitMergePreview(cwd, relPath, branch, source).then((next) => {
      if (!stopped) setPreview(next);
    }).catch((err) => {
      if (!stopped) setError(formatGitError(err));
    });
    return () => { stopped = true; };
  }, [cwd, relPath, branch, source, retry]);

  const sources = useMemo(() => info ? orderedBaseRefs([info]).filter((ref) =>
    ref.startsWith("refs/remotes/") || (!pull && ref !== `refs/heads/${branch}`),
  ) : [], [info, branch, pull]);
  const remote = source.startsWith("refs/remotes/");
  const ready = preview?.plan.source === source && preview.count > 0 && !busy && !error;
  const confirm = async () => {
    if (!preview || !ready) return;
    setBusy(true);
    try {
      const result = await bridge.gitMergeBranch(cwd, relPath, preview.plan);
      useApp.getState().showToast(result.output, result.ok ? "info" : "error");
      onClose();
    } catch (err) {
      setError(formatGitError(err));
      setPreview(null);
    } finally {
      setBusy(false);
      onChanged();
    }
  };

  return (
    <GitModal
      title={pull ? msg("从远程分支拉取") : msg("合并到当前分支")}
      icon={<IconGitGraph size={17} className="text-muted" />}
      width={440}
      busy={busy}
      onClose={onClose}
      footer={<>
        <button type="button" className="git-btn git-btn-ghost" disabled={busy} onClick={onClose}>{msg("取消")}</button>
        <button type="button" className="git-btn git-btn-primary" disabled={!ready} onClick={() => void confirm()}>
          {busy ? msg("合并中…") : pull ? msg("拉取并合并") : msg("合并")}
        </button>
      </>}
    >
      {!info ? !error && <span className="text-ui-xs text-muted">{msg("正在读取分支…")}</span>
        : !sources.length ? (
          <div className="git-note git-note-info">
            {pull ? msg("没有可拉取的远程分支。") : msg("没有可合并的其他分支。")}
          </div>
        ) : (
          <>
            <button type="button" className="git-field-trigger" aria-label={msg("选择来源分支")} disabled={busy}
              onClick={(event) => setPicker(picker ? null : event.currentTarget)}>
              {source && <span className="shrink-0 text-ui-xs text-muted">{remote ? msg("远程") : msg("本地")}</span>}
              <span className="git-field-value font-mono" title={displayRef(source)}>
                {source ? displayRef(source) : pull ? msg("选择远程分支") : msg("选择本地或远程分支")}
              </span>
              <IconChevronDown size={11} className="shrink-0 text-subtle" />
            </button>
            <div className="git-push-arrow"><IconArrowDown size={13} /></div>
            <div className="git-push-src" title={repo.name + " · " + branch}>
              <IconGitBranch size={12} className="shrink-0 text-muted" />
              <span className="max-w-[45%] truncate text-ui-xs text-muted">{repo.name}</span>
              <span className="truncate font-mono text-ui-sm text-ink-strong">{branch}</span>
            </div>
            {pull && <p className="text-ui-xs text-muted">{msg("仅更新当前分支，不设置上游。发布时仍默认使用当前分支名。")}</p>}
          </>
        )}
      {error && <div role="alert" className="git-note git-note-error">
        <span className="flex-1">{error}</span>
        {source && <button type="button" className="shrink-0 hover:underline" onClick={() => setRetry(retry + 1)}>{msg("重新预览")}</button>}
      </div>}
      {source && !preview && !error && (
        <span role="status" className="text-ui-xs text-muted">{remote ? msg("正在获取远程更新并预览…") : msg("正在预览合并…")}</span>
      )}
      {preview && (preview.count === 0 ? (
        <div className="git-note git-note-info">{msg("已包含来源分支的全部提交。")}</div>
      ) : (
        <>
          <details>
            <summary className="cursor-pointer text-ui-xs text-muted">
              {preview.fastForward ? msg("可快进") : msg("将创建合并提交")} · {msg("待合入 {count} 个提交", { count: preview.count })} · {msg("来源改动 {files} 个文件", { files: preview.files })}
            </summary>
            <div className="mt-1.5 max-h-32 overflow-y-auto text-ui-xs">
              {preview.commits.map(({ hash, subject }) => (
                <div key={hash} className="flex gap-2 py-0.5">
                  <span className="font-mono text-muted">{hash}</span>
                  <span className="truncate" title={subject}>{subject}</span>
                </div>
              ))}
              {preview.count > preview.commits.length && <span>{msg("仅显示前 {count} 个提交", { count: preview.commits.length })}</span>}
            </div>
          </details>
          {preview.conflicts === null ? <div className="git-note git-note-warn">{msg("无法预判冲突，合并后可在改动面板中处理。")}</div>
            : preview.conflicts.length > 0 && (
              <div className="git-note git-note-warn flex-col">
                {msg("预计 {count} 个文件有冲突，可在改动面板中解决或中止合并。", { count: preview.conflicts.length })}
                <div className="max-h-24 w-full overflow-y-auto font-mono">
                  {preview.conflicts.map((file) => <div key={file}>{file}</div>)}
                </div>
              </div>
            )}
          {repo.totalChanged > 0 && (
            <div className="git-note git-note-warn">{msg("Git 会临时收起已跟踪的本地修改，恢复时仍可能产生冲突。预览仅比较已提交的内容。")}</div>
          )}
          {aiBusy && <div className="git-note git-note-warn">{msg("当前工作区有 AI 会话正在运行，合并可能影响进行中的任务。")}</div>}
        </>
      ))}
      {picker && (
        <SourcePicker anchor={picker} refs={sources} source={source}
          onClose={() => setPicker(null)} onPick={(ref) => {
            setPicker(null);
            if (source === ref) return;
            setPreview(null);
            setSource(ref);
          }} />
      )}
    </GitModal>
  );
}

function SourcePicker({ anchor, refs, source, onClose, onPick }: {
  anchor: HTMLButtonElement;
  refs: string[];
  source: string;
  onClose: () => void;
  onPick: (ref: string) => void;
}) {
  const uiLanguage = useUiLanguage();
  const [query, setQuery] = useState("");
  const mappedOptions = useMemo(
    () =>
      refs.map((key) => ({
        key,
        label: displayRef(key),
        tick: key === source,
        group: key.startsWith("refs/heads/") ? msg("本地分支") : msg("远程分支"),
      })),
    [refs, source, uiLanguage],
  );
  const options = useRefFilter(mappedOptions, query);
  const pick = ({ key }: { key: string }) => onPick(key);
  const keys = useOptionKeys(options, pick);
  return (
    <AnchoredMenu anchor={anchor} width={anchor.offsetWidth} ariaLabel={msg("来源分支")} onClose={onClose}>
      <MenuSearch value={query} onChange={setQuery} onKeyDown={keys.onKeyDown} />
      <RefOptionList options={options} activeIndex={keys.activeIndex} onHover={keys.setActiveIndex} onPick={pick} />
    </AnchoredMenu>
  );
}
