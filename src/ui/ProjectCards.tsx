import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { msg } from "../locale";
import { projectNameOf } from "../sidebar-order";
import { IconChevronDown, IconEdit, IconLayers, IconSideChat } from "./Icons";
import { avatarImage, firstCharacter, loadProjectAvatar, projectInitial, saveProjectAvatar, type ProjectAvatar } from "./project-avatar";
import { visibleProjectCards, type ProjectCard } from "./sidebar-cards";
import { ParticleGlyph } from "./SidebarStatus";

const tones = [
  "bg-indigo-500/15 text-indigo-600 [[data-theme=dark]_&]:text-indigo-300",
  "bg-teal-500/15 text-teal-700 [[data-theme=dark]_&]:text-teal-300",
  "bg-amber-500/15 text-amber-700 [[data-theme=dark]_&]:text-amber-300",
  "bg-rose-500/15 text-rose-600 [[data-theme=dark]_&]:text-rose-300",
  "bg-sky-500/15 text-sky-700 [[data-theme=dark]_&]:text-sky-300",
  "bg-violet-500/15 text-violet-600 [[data-theme=dark]_&]:text-violet-300",
];

function Avatar({ cwd, value, large = false }: { cwd: string; value: ProjectAvatar | null; large?: boolean }) {
  const tone = [...cwd].reduce((sum, c) => (sum * 31 + c.codePointAt(0)!) % tones.length, 0);
  const size = large ? "size-14 rounded-[14px] text-[26px]" : "size-[23px] rounded-[6px] text-[12px]";
  return <span aria-hidden="true" className={`flex shrink-0 items-center justify-center overflow-hidden font-semibold ${size} ${tones[tone]}`}>
    {value && "image" in value
      ? <img className="size-full object-cover" alt="" src={value.image} />
      : value?.initial || projectInitial(projectNameOf(cwd))}
  </span>;
}

function AvatarEditor({ cwd, name, value, onSave, onClose }: {
  cwd: string;
  name: string;
  value: ProjectAvatar | null;
  onSave: (next: ProjectAvatar | null) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(value);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const title = msg("编辑 {name} 的头像", { name });
  const initial = draft && "initial" in draft ? firstCharacter(draft.initial) : "";
  const preview = draft && "image" in draft ? draft : initial ? { initial } : null;
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  const upload = async (file: File) => {
    setError("");
    setBusy(true);
    try {
      setDraft(await avatarImage(file));
    } catch {
      setError(msg("请选择不超过 10 MB 的 PNG、JPEG 或 WebP 图片。"));
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    setBusy(true);
    try {
      await saveProjectAvatar(cwd, preview);
      onSave(preview);
    } catch {
      setError(msg("无法保存头像，请检查本地存储空间。"));
      setBusy(false);
    }
  };

  const secondary = "rounded-lg px-2.5 py-1.5 text-ui-sm text-muted hover:bg-hover hover:text-ink";
  return <dialog ref={dialog} aria-label={title}
    className="popover-panel m-auto w-[min(360px,92vw)] rounded-[15px] p-0 text-ink backdrop:bg-black/35 backdrop:backdrop-blur-[2px]"
    onKeyDown={e => e.stopPropagation()}
    onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}
    onMouseDown={e => { if (e.target === e.currentTarget && !busy) onClose(); }}>
    <form className="flex flex-col gap-4 p-5" onSubmit={e => { e.preventDefault(); if (!busy) void save(); }}>
      <h3 className="truncate text-[15px] font-semibold" title={title}>{title}</h3>
      <div className="flex items-center gap-4">
        <Avatar cwd={cwd} value={preview} large />
        <div className="min-w-0 flex-1">
          <input type="file" hidden accept="image/png,image/jpeg,image/webp" ref={input} onChange={e => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void upload(file);
          }} />
          <button type="button" disabled={busy} className="text-ui font-medium text-blue hover:underline"
            onClick={() => input.current?.click()}>{msg("上传图片")}</button>
          <input type="text" disabled={busy} maxLength={32} autoComplete="off"
            className="mt-1.5 w-full rounded-lg border border-line bg-canvas px-2 py-1.5 text-ui outline-none focus:border-blue"
            placeholder={msg("或输入一个字符")} aria-label={msg("头像字符")}
            value={draft && "initial" in draft ? draft.initial : ""}
            onFocus={e => e.target.select()}
            onCompositionEnd={e => setDraft({ initial: firstCharacter(e.currentTarget.value) })}
            onChange={e => {
              const text = e.target.value;
              setDraft({ initial: (e.nativeEvent as InputEvent).isComposing ? text : firstCharacter(text) });
              setError("");
            }} />
        </div>
      </div>
      {error && <p role="alert" className="text-ui-sm text-danger">{error}</p>}
      <div className="flex flex-wrap items-center gap-1">
        <button type="button" disabled={busy} className={`-ml-2 mr-auto ${secondary}`}
          onClick={() => { setDraft(null); setError(""); }}>{msg("恢复默认")}</button>
        <button type="button" disabled={busy} className={secondary} onClick={onClose}>{msg("取消")}</button>
        <button type="submit" disabled={busy}
          className="rounded-lg bg-accent px-3 py-1.5 text-ui-sm font-medium text-accent-ink hover:opacity-90">{msg("保存")}</button>
      </div>
    </form>
  </dialog>;
}

function Card({ card, name, selected, onSelect }: {
  card: ProjectCard;
  name: string;
  selected: boolean;
  onSelect: () => void;
}) {
  const { cwd, count, summary } = card;
  const [avatar, setAvatar] = useState<ProjectAvatar | null>(null);
  const [editing, setEditing] = useState(false);
  const saved = useRef(false);
  useEffect(() => {
    if (!cwd) return;
    let current = true;
    void loadProjectAvatar(cwd).then(value => { if (current && !saved.current) setAvatar(value); }).catch(() => {});
    return () => { current = false; };
  }, [cwd]);
  const editLabel = msg("编辑 {name} 的头像", { name });
  const countLabel = count === 1 ? msg("1 个会话") : msg("{count} 个会话", { count });
  const status = summary?.status;
  const statusLabel = summary && (status === "pending" ? msg("等待确认") : status === "error" ? msg("出错")
    : status === "running" ? msg("运行中") : msg("有新回复")) + " · " + summary.count;
  return <div className="relative min-w-0">
    <button type="button" aria-pressed={selected} title={[cwd ?? name, countLabel, statusLabel].filter(Boolean).join("\n")}
      aria-label={[name, countLabel, statusLabel].filter(Boolean).join(" · ")}
      onClick={onSelect}
      onContextMenu={e => { if (cwd) { e.preventDefault(); setEditing(true); } }}
      className={`flex w-full items-center gap-2 rounded-[10px] px-2 py-1.5 text-left transition-colors focus-visible:outline-blue ${selected
        ? "bg-active text-ink-strong ring-[1.5px] ring-inset ring-ink/40"
        : "bg-ink/5 text-ink/85 hover:bg-hover"}`}>
      {cwd ? <Avatar cwd={cwd} value={avatar} /> :
        <span className="flex size-[23px] shrink-0 items-center justify-center rounded-[6px] bg-ink/10 text-muted"><IconLayers size={14} /></span>}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-ui font-semibold leading-snug">{name}</span>
        <span className="sidebar-time project-card-stats flex min-w-0 items-center gap-1 text-muted">
          <span className="project-total truncate">{countLabel}</span>
          <span className="project-total-short items-center gap-0.5"><IconSideChat size={11} />{count}</span>
          {summary && <span role="img" aria-label={statusLabel ?? undefined} className="flex shrink-0 items-center gap-0.5">
            {status === "running" || status === "unread"
              ? <ParticleGlyph state={status} harness={summary.harness} size={12} />
              : <span className={`size-1.5 rounded-full ${status === "error" ? "bg-danger" : "bg-warn"}`} />}
            {summary.count}
          </span>}
        </span>
      </span>
    </button>
    {cwd && <button type="button" title={editLabel} aria-label={editLabel} onClick={() => setEditing(true)}
      className="absolute left-2 top-1/2 flex size-[23px] -translate-y-1/2 items-center justify-center rounded-[6px] bg-black/55 text-white opacity-0 transition-opacity hover:opacity-100 focus-visible:opacity-100">
      <IconEdit size={13} />
    </button>}
    {editing && cwd && <AvatarEditor cwd={cwd} name={name} value={avatar} onClose={() => setEditing(false)}
      onSave={next => { saved.current = true; setAvatar(next); setEditing(false); }} />}
  </div>;
}

export function ProjectCards({ cards, selected, onSelect, projectLabel }: {
  cards: ProjectCard[];
  selected: string | null;
  onSelect: (cwd: string | null) => void;
  projectLabel: (cwd: string) => string;
}) {
  const [expanded, setExpanded] = useState(false);
  const visible = visibleProjectCards(cards, selected, expanded);
  return <section aria-label={msg("工作区")} className="mb-3 px-0.5">
    <div className="grid grid-cols-2 gap-1.5">
      {visible.map(card => <Card key={card.cwd ?? ""} card={card}
        name={card.cwd ? projectLabel(card.cwd) : msg("全部")}
        selected={selected === card.cwd} onSelect={() => onSelect(card.cwd)} />)}
    </div>
    {cards.length > 6 && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
      className="sidebar-caption mt-1 flex w-full items-center justify-center gap-1 rounded-md py-1 text-muted hover:bg-hover hover:text-ink">
      {expanded ? msg("收起") : msg("还有 {count} 个项目", { count: cards.length - visible.length })}
      <IconChevronDown size={11} className={expanded ? "rotate-180" : ""} />
    </button>}
  </section>;
}
