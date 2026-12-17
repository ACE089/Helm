import { memo, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { bridge, type MergeConflict, type MergeResolution, type RepoSummary } from "../bridge";
import { useApp } from "../app-store";
import {
  blockPrompt,
  choiceText,
  conflicts,
  editsFor,
  mergeError,
  mergeText,
  parseAdvice,
  parseMerge,
  type Advice,
  type Edit,
  type Part,
} from "../git/merge";
import { FileTypeBadge } from "./FileTypeBadge";
import {
  IconAlertTriangle,
  IconArrowDown,
  IconArrowLeft,
  IconArrowRight,
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconCopy,
  IconEdit,
  IconGitBranch,
  IconRefresh,
  IconSparkles,
  IconUndo,
  IconX,
} from "./Icons";
import { KbdChip } from "./ReviewVisuals";
import { highlightCodeLines, highlightContainerClass } from "./syntax-highlight";

interface Props {
  cwd: string;
  tabId: string;
  repo: RepoSummary;
  path: string;
  open: (path: string) => void;
  close: () => void;
  ask: (paths: string[]) => void;
  refresh: () => Promise<void>;
  busy: boolean;
  setBusy: (busy: boolean) => void;
}

function splitPath(fullPath: string): { name: string; dir: string } {
  const slash = fullPath.lastIndexOf("/");
  if (slash < 0) return { name: fullPath, dir: "" };
  return {
    name: fullPath.slice(slash + 1),
    dir: fullPath.slice(0, slash),
  };
}

// Drafts survive workbench unmounts. Never silently apply a draft to a different version.
interface Draft {
  version: string;
  edits: Edit[];
}
const drafts = new Map<string, Draft>();
const draftKey = (repo: string, path: string) => repo + "\0" + path;

// Only offer a copy after an external resolution. Never write over its result.
export function RecoveredMergeDrafts({ repos }: { repos: RepoSummary[] }) {
  const [, redraw] = useState(0);
  if (!drafts.size) return null;
  const recovered = [];
  for (const [key, draft] of drafts) {
    const [root, path] = key.split("\0");
    const repo = repos.find((r) => r.absPath === root);
    if (!repo || repo.error || conflicts(repo).some((f) => f.path === path)) continue;
    const text = draft.edits.map((e) => e.text).join("");
    recovered.push(
      <details key={key} className="merge-ui merge-recovered">
        <summary>
          <IconAlertTriangle size={13} className="shrink-0 text-warn" />
          <span className="min-w-0 flex-1 truncate">
            {repo.name} / {path} 已在外部处理，查看保留的手动草稿
          </span>
        </summary>
        <pre>{text}</pre>
        <div className="merge-row justify-end">
          <button
            type="button"
            className="merge-ghost"
            onClick={() => {
              void navigator.clipboard?.writeText(text);
              useApp.getState().showToast("已复制保留的草稿内容", "info");
            }}
          >
            <IconCopy size={12} />
            复制草稿
          </button>
          <button
            type="button"
            className="merge-secondary"
            onClick={() => {
              drafts.delete(key);
              redraw((n) => n + 1);
            }}
          >
            移除草稿
          </button>
        </div>
      </details>,
    );
  }
  return <>{recovered}</>;
}

function FilePickerPopover({
  paths,
  pendingPaths,
  currentPath,
  disabled,
  onSelect,
}: {
  paths: string[];
  pendingPaths: Set<string>;
  currentPath: string;
  disabled: boolean;
  onSelect: (path: string) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [menuOpen]);

  const { name, dir } = splitPath(currentPath);

  return (
    <div ref={wrapRef} className="merge-picker">
      <button
        type="button"
        className="merge-picker-trigger"
        aria-label="切换冲突文件"
        aria-haspopup="listbox"
        aria-expanded={menuOpen}
        disabled={disabled}
        onClick={() => setMenuOpen((v) => !v)}
      >
        <FileTypeBadge fileName={currentPath} />
        {dir && <span className="merge-picker-dir">{dir}/</span>}
        <span className="merge-picker-name">{name}</span>
        <IconChevronDown
          size={13}
          className={`shrink-0 text-muted transition-transform duration-150 ${menuOpen ? "rotate-180" : ""}`}
        />
      </button>

      {menuOpen && (
        <div role="listbox" aria-label="冲突文件列表" className="merge-picker-menu">
          {paths.map((p) => {
            const done = !pendingPaths.has(p);
            const active = p === currentPath;
            const item = splitPath(p);
            return (
              <button
                key={p}
                type="button"
                role="option"
                aria-selected={active}
                data-active={active || undefined}
                data-done={done || undefined}
                disabled={disabled || done}
                className="merge-picker-item"
                title={p}
                onClick={() => {
                  setMenuOpen(false);
                  if (!done) onSelect(p);
                }}
              >
                {done ? (
                  <IconCheck size={13} className="shrink-0 text-ok" />
                ) : (
                  <span className="merge-dot warn" aria-hidden="true" />
                )}
                <FileTypeBadge fileName={p} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-ink-strong">{item.name}</span>
                  {item.dir && <span className="block truncate text-[11px] text-subtle">{item.dir}</span>}
                </span>
                {active && <IconCheck size={13} className="shrink-0 text-muted" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function MergeEditor(props: Props) {
  const { repo, path, open, close, busy, ask } = props;
  const pending = conflicts(repo);
  const [initial] = useState(() => pending.map((f) => f.path));
  const paths = [...new Set([...initial, ...pending.map((f) => f.path)])];
  const pendingSet = useMemo(() => new Set(pending.map((f) => f.path)), [pending]);
  const current = pending.find((f) => f.path === path);
  const [reload, setReload] = useState(0);
  const [loaded, setLoaded] = useState<{ path: string; data?: MergeConflict; error?: string }>();
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    let active = true;
    if (!current) return;
    bridge
      .gitMerge(props.cwd, repo.relPath, { kind: "read", path })
      .then((data) => {
        if (active && data) {
          setLoaded((previous) =>
            previous?.path === path && previous.data?.version === data.version
              ? previous
              : { path, data },
          );
        }
      })
      .catch((e) => {
        if (active) setLoaded({ path, error: mergeError(e) });
      });
    return () => {
      active = false;
    };
  }, [props.cwd, repo.relPath, path, current?.worktreeHash, !!current, repo.indexStamp, reload]);

  const selected = loaded?.path === path ? loaded : null;
  const resolvedCount = paths.length - pending.length;
  const progressPct = paths.length > 0 ? Math.round((resolvedCount / paths.length) * 100) : 100;

  return (
    <div className="merge-shell">
      <header className="merge-header" data-tauri-drag-region>
        <button type="button" className="merge-ghost" disabled={busy} onClick={close}>
          <IconArrowLeft size={14} />
          返回改动
        </button>

        <span className="merge-divider-v" aria-hidden="true" />

        <span className="merge-crumb-repo">{repo.name}</span>
        <span className="merge-crumb-sep" aria-hidden="true">
          /
        </span>

        <FilePickerPopover
          paths={paths}
          pendingPaths={pendingSet}
          currentPath={path}
          disabled={busy}
          onSelect={open}
        />

        <span className="flex-1" data-tauri-drag-region />

        {/* Document injects Undo/Redo & Conflict Stepper cleanly here */}
        <div ref={setHeaderSlot} className="merge-row" />

        <button
          type="button"
          className="merge-icon-btn"
          title="重新读取文件"
          aria-label="重新读取文件"
          disabled={busy}
          onClick={() => {
            setReload((x) => x + 1);
            void props.refresh();
          }}
        >
          <IconRefresh size={14} />
        </button>

        {current && (
          <>
            <span className="merge-divider-v" aria-hidden="true" />
            <button
              type="button"
              className="merge-secondary"
              disabled={busy}
              onClick={() => ask([path])}
            >
              <IconSparkles size={13} />
              AI 解决此文件
            </button>
          </>
        )}
      </header>

      <div className="merge-body">
        <aside className="merge-aside">
          <div className="merge-aside-head">
            <div className="merge-aside-title-row">
              <span className="merge-aside-title">冲突文件</span>
              <span className="merge-aside-progress-text">
                {resolvedCount} / {paths.length} 已解决
              </span>
            </div>
            <div className="merge-progress-track" aria-hidden="true">
              <div className="merge-progress-fill" style={{ width: `${progressPct}%` }} />
            </div>
          </div>

          <div className="merge-aside-list">
            {paths.map((p) => {
              const done = !pendingSet.has(p);
              const { name, dir } = splitPath(p);
              return (
                <button
                  key={p}
                  type="button"
                  className="merge-aside-item"
                  title={p}
                  disabled={busy || done}
                  aria-current={p === path ? "true" : undefined}
                  data-done={done || undefined}
                  onClick={() => open(p)}
                >
                  <span className="merge-aside-item-icon">
                    {done ? (
                      <IconCheck size={13} className="text-ok" />
                    ) : (
                      <span className="merge-dot warn" aria-hidden="true" />
                    )}
                    <FileTypeBadge fileName={p} />
                  </span>
                  <span className="merge-aside-item-text">
                    <span className="merge-aside-item-name">{name}</span>
                    {dir && <span className="merge-aside-item-dir">{dir}</span>}
                  </span>
                </button>
              );
            })}
          </div>
        </aside>

        {!current ? (
          <div className="merge-center-state">
            <IconCheck size={20} className="text-ok" />
            <p className="text-ui font-medium text-ink-strong">此文件已在外部处理</p>
            <button type="button" className="merge-secondary" onClick={close}>
              返回改动
            </button>
          </div>
        ) : selected?.data ? (
          <Document key={path} {...props} file={selected.data} headerSlot={headerSlot} />
        ) : (
          <div className="merge-center-state">
            {selected?.error ? (
              <>
                <IconAlertTriangle size={20} className="text-danger" />
                <p className="max-w-md text-ui-sm text-danger">{selected.error}</p>
              </>
            ) : (
              <>
                <span className="merge-spin" style={{ width: 18, height: 18 }} aria-hidden="true" />
                <p className="text-ui-sm">正在读取冲突版本…</p>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function asLines(text: string) {
  return text ? text.replace(/\r?\n$/, "").split(/\r?\n/) : [];
}

const Code = memo(function Code({ path, text, start }: { path: string; text: string; start: number }) {
  const lines = asLines(text);
  const highlighted = highlightCodeLines(lines, { filePath: path });
  return (
    <div className={highlightContainerClass({ filePath: path })}>
      {lines.map((line, i) => (
        <div className="merge-line" key={i}>
          <span className="merge-num">{start + i}</span>
          {highlighted?.[i] !== undefined ? (
            <span dangerouslySetInnerHTML={{ __html: highlighted[i] }} />
          ) : (
            <span>{line}</span>
          )}
        </div>
      ))}
    </div>
  );
});

function Input({
  text,
  update,
  start,
  path,
  index,
  placeholder,
}: {
  text: string;
  update: (value: string) => void;
  start: number;
  path: string;
  index: number;
  placeholder?: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (el && editing) {
      el.style.height = "0";
      el.style.height = el.scrollHeight + "px";
    }
  }, [text, editing]);

  const lines = asLines(text);
  const displayLines = lines.length > 0 ? lines : [""];

  if (editing) {
    return (
      <div className="merge-line">
        <span className="merge-num">{displayLines.map((_, i) => i + start).join("\n")}</span>
        <textarea
          autoFocus
          aria-label={`编辑合并结果 ${index + 1}`}
          ref={ref}
          spellCheck={false}
          onBlur={() => setEditing(false)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setEditing(false);
            }
          }}
          value={text}
          onChange={(e) => update(e.target.value)}
        />
      </div>
    );
  }

  return (
    <div
      className="merge-input"
      role="button"
      tabIndex={0}
      title="点击直接编辑合并结果"
      onClick={() => setEditing(true)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          setEditing(true);
        }
      }}
    >
      {text ? (
        <Code path={path} text={text} start={start} />
      ) : placeholder ? (
        <div className="merge-input-placeholder">
          <IconEdit size={13} className="shrink-0 opacity-75" />
          <span>{placeholder}</span>
        </div>
      ) : (
        <div className="merge-empty-side">（空内容，点击编辑）</div>
      )}
    </div>
  );
}

function Document(props: Props & { file: MergeConflict; headerSlot: HTMLDivElement | null }) {
  const { file, repo, path, cwd, tabId, close, open, refresh, busy, setBusy, headerSlot } = props;
  const key = draftKey(repo.absPath, path);
  const parts = useMemo(() => parseMerge(file), [file]);
  const blocks = useMemo(() => parts.flatMap((p, i) => (p.conflict ? [i] : [])), [parts]);
  const [saved, setSaved] = useState(() => drafts.get(key));
  const stale = !!saved && saved.version !== file.version;
  const edits = saved && !stale ? saved.edits : editsFor(parts);
  const remaining = blocks.filter((i) => !edits[i].choice);
  const [focus, setFocus] = useState(remaining[0] ?? blocks[0]);
  const [error, setError] = useState("");
  const [advice, setAdvice] = useState<(Advice & { index: number }) | null>(null);
  const [thinking, setThinking] = useState<number | null>(null);
  const controller = useRef<AbortController | null>(null);
  const past = useRef<Edit[][]>([]);
  const future = useRef<Edit[][]>([]);
  const area = useRef<HTMLDivElement>(null);
  const next = conflicts(repo).find((f) => f.path !== path);
  const eol = file.working?.includes("\r\n") ? "\r\n" : "\n";
  const ours = repo.mergeHead ? "本地" : "当前";
  const theirs = repo.mergeHead ? "远端" : "传入";
  const special = file.binary || !file.hasOurs || !file.hasTheirs;

  const choiceLabel = (choice: NonNullable<Edit["choice"]>) => {
    switch (choice) {
      case "ours":
        return `已采用${ours}`;
      case "theirs":
        return `已采用${theirs}`;
      case "both":
        return "已保留双方";
      case "manual":
        return "手动编辑";
      case "ai":
        return "已应用 AI 建议";
    }
  };

  function jump(i: number) {
    setFocus(i);
    requestAnimationFrame(() =>
      area.current?.querySelector(`[data-block="${i}"]`)?.scrollIntoView({
        block: "center",
        behavior: "smooth",
      }),
    );
  }

  const nav = (step: number) => {
    if (!blocks.length) return;
    const index = blocks.indexOf(focus) + step;
    if (index >= 0 && index < blocks.length) jump(blocks[index]);
    else {
      const files = conflicts(repo);
      const pos = files.findIndex((f) => f.path === path);
      if (files.length > 1) open(files[(pos + step + files.length) % files.length].path);
      else jump(step > 0 ? blocks[0] : blocks[blocks.length - 1]);
    }
  };

  useEffect(() => {
    past.current = [];
    future.current = [];
    setAdvice(null);
    setThinking(null);
    if (remaining[0] !== undefined || blocks[0] !== undefined) {
      jump(remaining[0] ?? blocks[0]);
    }
    return () => controller.current?.abort();
  }, [file.version]);

  function record(changes: Edit[]) {
    controller.current?.abort();
    setThinking(null);
    const draft = { version: file.version, edits: changes };
    drafts.set(key, draft);
    setSaved(draft);
    setError("");
    setAdvice(null);
  }

  function edit(i: number, value: Edit) {
    past.current = [...past.current.slice(-49), edits];
    future.current = [];
    record(edits.map((e, j) => (j === i ? value : e)));
    if (parts[i].conflict) setFocus(i);
  }

  function undo(redo = false) {
    const prev = (redo ? future : past).current.pop();
    if (!prev) return;
    (redo ? past : future).current.push(edits);
    record(prev);
  }

  function manual(i: number, text: string) {
    edit(i, { text: text.replace(/\r?\n/g, eol), choice: "manual" });
  }

  // Keyboard ergonomics: Cmd+Z / Cmd+Shift+Z for undo/redo, Alt+Up/Down to step conflicts
  useEffect(() => {
    if (special || stale) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inField =
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "INPUT" ||
        target?.isContentEditable;
      if (inField) return;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "z") {
        e.preventDefault();
        undo(e.shiftKey);
        return;
      }
      if (e.altKey && !e.metaKey && !e.ctrlKey && e.key === "ArrowUp") {
        e.preventDefault();
        nav(-1);
        return;
      }
      if (e.altKey && !e.metaKey && !e.ctrlKey && e.key === "ArrowDown") {
        e.preventDefault();
        nav(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  async function analyse(i: number) {
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setFocus(i);
    setThinking(i);
    setError("");
    setAdvice(null);
    try {
      const raw = await useApp.getState().generateCommitMessage({
        cwd,
        tabId,
        prompt: blockPrompt(path, parts, i),
        purpose: "merge",
        signal: abort.signal,
      });
      if (!abort.signal.aborted) {
        setAdvice({ ...parseAdvice(raw), index: i });
        jump(i);
      }
    } catch (e) {
      if (!abort.signal.aborted) setError(mergeError(e));
    } finally {
      if (!abort.signal.aborted) setThinking(null);
    }
  }

  async function save(result: MergeResolution) {
    if (busy || stale) return;
    setBusy(true);
    setError("");
    try {
      await bridge.gitMerge(cwd, repo.relPath, {
        kind: "resolve",
        path,
        version: file.version,
        result,
      });
      drafts.delete(key);
      if (next) open(next.path);
      else {
        setBusy(false);
        close();
        useApp
          .getState()
          .showToast(repo.mergeHead ? "冲突已解决，等待确认合并" : "冲突已解决，文件已暂存", "info");
      }
    } catch (e) {
      setError(mergeError(e));
    } finally {
      setBusy(false);
      await refresh();
    }
  }

  const [selection, setSelection] = useState<{ version: string; side: "ours" | "theirs" }>();
  const side = selection?.version === file.version ? selection.side : undefined;
  const position = Math.max(0, blocks.indexOf(focus));
  const nums = [1, 1, 1];

  const headerControls =
    !special && !stale && headerSlot
      ? createPortal(
          <>
            <div className="merge-nav-group">
              <button
                type="button"
                className="merge-icon-btn"
                disabled={!past.current.length}
                title="撤销 (⌘Z)"
                aria-label="撤销"
                onClick={() => undo()}
              >
                <IconUndo size={14} />
              </button>
              <button
                type="button"
                className="merge-icon-btn"
                disabled={!future.current.length}
                title="重做 (⇧⌘Z)"
                aria-label="重做"
                onClick={() => undo(true)}
              >
                <IconUndo size={14} className="-scale-x-100" />
              </button>
            </div>

            {blocks.length > 0 && (
              <>
                <span className="merge-divider-v" aria-hidden="true" />
                <div className="merge-nav-group">
                  <button
                    type="button"
                    className="merge-icon-btn"
                    title="上一处冲突 (⌥↑)"
                    aria-label="上一处冲突"
                    disabled={busy}
                    onClick={() => nav(-1)}
                  >
                    <IconArrowUp size={14} />
                  </button>
                  <span className="merge-nav-counter">
                    {position + 1} / {blocks.length}
                  </span>
                  <button
                    type="button"
                    className="merge-icon-btn"
                    title="下一处冲突 (⌥↓)"
                    aria-label="下一处冲突"
                    disabled={busy}
                    onClick={() => nav(1)}
                  >
                    <IconArrowDown size={14} />
                  </button>
                </div>
              </>
            )}
            <span className="merge-divider-v" aria-hidden="true" />
          </>,
          headerSlot,
        )
      : null;

  const renderPart = (p: Part, i: number) => {
    const current = edits[i];
    const addresses = nums.slice();
    [p.ours, current.text, p.theirs].forEach((t, j) => {
      nums[j] += asLines(t).length;
    });

    if (!p.conflict) {
      return (
        <div key={i} className="merge-grid merge-context-part">
          <div>
            <Code path={path} text={p.ours} start={addresses[0]} />
          </div>
          <div>
            <Input
              text={current.text}
              update={(text) => manual(i, text)}
              index={i}
              path={path}
              start={addresses[1]}
            />
          </div>
          <div>
            <Code path={path} text={p.theirs} start={addresses[2]} />
          </div>
        </div>
      );
    }

    const hunkNum = blocks.indexOf(i) + 1;
    const action = (choice: "ours" | "theirs" | "both") =>
      edit(i, { choice, text: choiceText(p, choice) });
    const pickedOurs = current.choice === "ours" || current.choice === "both";
    const pickedTheirs = current.choice === "theirs" || current.choice === "both";
    const cls =
      "merge-grid merge-conflict-part" +
      (current.choice ? " chosen" : "") +
      (focus === i ? " focused" : "");

    return (
      <div key={i} className={cls} data-block={i} onClick={() => setFocus(i)}>
        {/* Ours (Left) */}
        <div className="merge-hunk-cell" data-picked={pickedOurs || undefined}>
          <div className="merge-hunk-bar">
            <span className="merge-hunk-index">#{hunkNum}</span>
            <span className="flex-1" />
            {pickedOurs ? (
              <button
                type="button"
                className="merge-side-action ours"
                title={`仅采用${ours}版本`}
                onClick={(e) => {
                  e.stopPropagation();
                  action("ours");
                }}
              >
                <span className="merge-side-picked ours">
                  <IconCheck size={11} />
                  已采用
                </span>
              </button>
            ) : (
              <button
                type="button"
                className="merge-side-action ours"
                onClick={(e) => {
                  e.stopPropagation();
                  action("ours");
                }}
              >
                采用{ours}
                <IconArrowRight size={13} />
              </button>
            )}
          </div>
          <div className="merge-hunk-code">
            {p.ours ? (
              <Code path={path} text={p.ours} start={addresses[0]} />
            ) : (
              <div className="merge-empty-side">（此侧已删除）</div>
            )}
          </div>
        </div>

        {/* Result (Center) */}
        <div className="merge-hunk-cell">
          <div className="merge-hunk-bar">
            <span className={`merge-hunk-status ${current.choice ? "resolved" : "pending"}`}>
              {current.choice ? (
                <IconCheck size={12} className="shrink-0" />
              ) : (
                <span className="merge-dot warn" aria-hidden="true" />
              )}
              <span className="truncate">
                {current.choice ? choiceLabel(current.choice) : "待解决"}
              </span>
            </span>

            <span className="flex-1" />

            {!current.choice && !!p.initial && (
              <button
                type="button"
                className="merge-hunk-ghost"
                onClick={(e) => {
                  e.stopPropagation();
                  manual(i, current.text);
                }}
              >
                保留工作区
              </button>
            )}

            {current.choice ? (
              <button
                type="button"
                className="merge-hunk-ghost"
                onClick={(e) => {
                  e.stopPropagation();
                  edit(i, { text: p.initial });
                }}
              >
                重选
              </button>
            ) : (
              <button
                type="button"
                className="merge-hunk-ghost"
                onClick={(e) => {
                  e.stopPropagation();
                  action("both");
                }}
              >
                保留双方
              </button>
            )}

            <button
              type="button"
              title="使用 AI 分析这一处冲突"
              className="merge-pill-btn"
              disabled={thinking !== null}
              onClick={(e) => {
                e.stopPropagation();
                void analyse(i);
              }}
            >
              {thinking === i ? (
                <span className="merge-spin" aria-hidden="true" />
              ) : (
                <IconSparkles size={12} />
              )}
              {thinking === i ? "分析中…" : "AI 分析"}
            </button>
          </div>

          <div className="merge-hunk-code">
            <Input
              text={current.text}
              update={(text) => manual(i, text)}
              index={i}
              path={path}
              start={addresses[1]}
              placeholder={!current.choice ? "选择左侧或右侧方案，或点击此处直接编辑…" : undefined}
            />
          </div>
        </div>

        {/* Theirs (Right) */}
        <div className="merge-hunk-cell" data-picked={pickedTheirs || undefined}>
          <div className="merge-hunk-bar">
            {pickedTheirs ? (
              <button
                type="button"
                className="merge-side-action theirs"
                title={`仅采用${theirs}版本`}
                onClick={(e) => {
                  e.stopPropagation();
                  action("theirs");
                }}
              >
                <span className="merge-side-picked theirs">
                  <IconCheck size={11} />
                  已采用
                </span>
              </button>
            ) : (
              <button
                type="button"
                className="merge-side-action theirs"
                onClick={(e) => {
                  e.stopPropagation();
                  action("theirs");
                }}
              >
                <IconArrowLeft size={13} />
                采用{theirs}
              </button>
            )}
          </div>
          <div className="merge-hunk-code">
            {p.theirs ? (
              <Code path={path} text={p.theirs} start={addresses[2]} />
            ) : (
              <div className="merge-empty-side">（此侧已删除）</div>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="merge-doc" aria-busy={busy}>
      {headerControls}

      {/* Calm, balanced 3-way column header */}
      <div className="merge-grid merge-labels">
        <div className="merge-label-col">
          <span className="merge-label-title">
            <span className="merge-dot blue" aria-hidden="true" />
            <span>{ours}版本</span>
          </span>
          <span className="merge-ref-chip" title={repo.branch}>
            {repo.branch}
          </span>
        </div>

        <div className="merge-label-col">
          <span className="merge-label-title">
            <IconGitBranch size={13} className="shrink-0 text-muted" />
            <span>合并结果</span>
          </span>
          {special ? (
            <span className="merge-result-badge neutral">选择保留版本</span>
          ) : stale ? (
            <span className="merge-result-badge warn">文件已更新</span>
          ) : remaining.length > 0 ? (
            <span className="merge-result-badge warn">{remaining.length} 处待解决</span>
          ) : (
            <span className="merge-result-badge ok">
              <IconCheck size={11} />
              全部已解决
            </span>
          )}
        </div>

        <div className="merge-label-col">
          <span className="merge-label-title">
            <span className="merge-dot ok" aria-hidden="true" />
            <span>{theirs}版本</span>
          </span>
          <span className="merge-ref-chip" title={repo.mergeHead ?? "Stage 3"}>
            {repo.mergeHead?.slice(0, 10) ?? "Stage 3"}
          </span>
        </div>
      </div>

      {/* Main Content: Stale Draft / Special Conflict / 3-Way Code */}
      {stale && saved ? (
        <div className="merge-stale-wrap">
          <div className="merge-stale-card">
            <div className="merge-row">
              <span className="merge-card-tile" aria-hidden="true">
                <IconAlertTriangle size={15} />
              </span>
              <div className="min-w-0 flex-1">
                <h3 className="text-ui font-semibold text-ink-strong">
                  文件已在外部修改，无法直接覆盖
                </h3>
                <p className="mt-0.5 text-ui-xs text-muted">
                  以下为此前保留的手动合并草稿。你可以先复制备份，再加载最新版本继续处理。
                </p>
              </div>
            </div>
            <pre>{saved.edits.map((e) => e.text).join("")}</pre>
            <div className="merge-row justify-end">
              <button
                type="button"
                className="merge-ghost"
                onClick={() => {
                  void navigator.clipboard?.writeText(saved.edits.map((e) => e.text).join(""));
                  useApp.getState().showToast("已复制草稿内容", "info");
                }}
              >
                <IconCopy size={13} />
                复制草稿
              </button>
              <button
                type="button"
                className="merge-primary"
                onClick={() => {
                  drafts.delete(key);
                  setSaved(undefined);
                }}
              >
                放弃草稿，加载最新版本
              </button>
            </div>
          </div>
        </div>
      ) : special ? (
        <div className="merge-special-wrap">
          <div className="merge-special-panel">
            <div className="merge-special-head">
              <span className="merge-card-tile" aria-hidden="true">
                <IconAlertTriangle size={16} />
              </span>
              <div>
                <h2 className="text-[14px] font-semibold text-ink-strong">
                  {!file.hasOurs || !file.hasTheirs
                    ? "一侧已删除此文件，请选择最终状态"
                    : "二进制、大文件或非 UTF-8 文件，请选择保留版本"}
                </h2>
                <p className="mt-1 text-ui-xs text-muted">
                  无法逐行进行文本三方合并，请从下方选择要保留的完整版本。
                </p>
              </div>
            </div>

            <div className="merge-special-grid">
              {(["ours", "theirs"] as const).map((k) => {
                const name = k === "ours" ? ours : theirs;
                const exists = k === "ours" ? file.hasOurs : file.hasTheirs;
                const selectedCard = side === k;
                return (
                  <button
                    key={k}
                    type="button"
                    className="merge-choice-card"
                    data-selected={selectedCard || undefined}
                    onClick={() => setSelection({ version: file.version, side: k })}
                  >
                    <div className="merge-row w-full justify-between">
                      <span className="merge-row">
                        <span
                          className={`merge-dot ${k === "ours" ? "blue" : "ok"}`}
                          aria-hidden="true"
                        />
                        <strong className="text-ui font-semibold text-ink-strong">
                          {exists ? `保留${name}版本` : `按${name}版本删除文件`}
                        </strong>
                      </span>
                      {selectedCard && (
                        <span className="merge-result-badge ok">
                          <IconCheck size={11} />
                          已选择
                        </span>
                      )}
                    </div>
                    {exists && !file.binary && file[k] ? (
                      <pre>{file[k]}</pre>
                    ) : (
                      <p className="m-0 text-ui-xs text-muted">
                        {exists ? "二进制或大文件内容，无法直接预览。" : `此操作将在合并结果中移除 ${path}。`}
                      </p>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : (
        <div className="merge-scroll" ref={area}>
          {parts.map(renderPart)}
        </div>
      )}

      {/* AI Suggestion Dock */}
      {advice && !stale && (
        <div className="merge-advice">
          <div className="merge-advice-head">
            <span className="merge-advice-tile" aria-hidden="true">
              <IconSparkles size={13} />
            </span>
            <strong className="text-ui font-semibold text-ink-strong">AI 合并建议</strong>
            <span className="merge-advice-pill">第 {blocks.indexOf(advice.index) + 1} 处冲突</span>
            <span className="flex-1" />
            <button type="button" className="merge-ghost" onClick={() => setAdvice(null)}>
              忽略
            </button>
            <button
              type="button"
              className="merge-primary"
              onClick={() => {
                const i = advice.index;
                const text = advice.text.replace(/\r?\n/g, eol);
                edit(i, { choice: "ai", text });
                jump(i);
              }}
            >
              <IconCheck size={13} />
              应用建议
            </button>
          </div>
          <p className="merge-advice-reason">{advice.reason}</p>
          <div className="merge-advice-code">
            {advice.text ? (
              <Code path={path} text={advice.text} start={1} />
            ) : (
              <div className="merge-advice-empty">建议删除此冲突块</div>
            )}
          </div>
        </div>
      )}

      {/* Error Banner */}
      {error && (
        <div className="merge-error-bar" role="alert">
          <IconAlertTriangle size={14} className="shrink-0" />
          <span className="min-w-0 flex-1">{error}</span>
          <button
            type="button"
            className="merge-icon-btn sm text-danger hover:bg-danger-soft"
            aria-label="关闭错误提示"
            onClick={() => setError("")}
          >
            <IconX size={13} />
          </button>
        </div>
      )}

      {/* Footer Action Bar */}
      <footer className="merge-footer">
        {!special && !stale && (
          <>
            {remaining.length ? (
              <span className="merge-footer-status warn">
                <span className="merge-dot warn" aria-hidden="true" />
                <span>剩余 {remaining.length} 处冲突待解决</span>
              </span>
            ) : (
              <span className="merge-footer-status ok">
                <IconCheck size={14} />
                <span>所有冲突已处理，可以暂存</span>
              </span>
            )}
            <span className="merge-footer-hints" aria-hidden="true">
              <span className="merge-footer-hint-item">
                <KbdChip>⌥↑↓</KbdChip>
                <span>切换冲突</span>
              </span>
              <span className="merge-footer-hint-item">
                <KbdChip>⌘Z</KbdChip>
                <span>撤销</span>
              </span>
            </span>
          </>
        )}
        <span className="flex-1" />
        <button type="button" className="merge-ghost" disabled={busy} onClick={close}>
          稍后处理
        </button>
        <button
          type="button"
          className="merge-primary"
          disabled={busy || stale || (special ? !side : !!remaining.length)}
          title={
            !special && remaining.length > 0
              ? `请先处理剩余的 ${remaining.length} 处冲突`
              : undefined
          }
          onClick={() =>
            void save(
              special && side
                ? { kind: side }
                : { kind: "text", text: mergeText(parts, edits, eol) },
            )
          }
        >
          {busy ? (
            <span className="merge-spin" aria-hidden="true" />
          ) : (
            <IconCheck size={13} />
          )}
          {busy ? "正在暂存…" : next ? "应用并下一个" : "应用并返回改动"}
        </button>
      </footer>
    </div>
  );
}
