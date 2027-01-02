import { MenuPresence } from "./MenuPresence";
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { msg } from "../locale";
import { applyPreviewOrder, projectNameOf } from "../sidebar-order";
import { startGridReorderDrag, useGridReorderMotion } from "./grid-drag";
import { IconArchive, IconArrowLeftRight, IconChevronDown, IconCloud, IconCloudUpload, IconEdit, IconGitBranch, IconLayers, IconMoreHorizontal, IconPlus, IconSideChat, IconTrash } from "./Icons";
import { avatarImage, firstCharacter, loadProjectAvatar, projectInitial, saveProjectAvatar, type ProjectAvatar } from "./project-avatar";
import { visibleProjectCards, type ProjectCard } from "./sidebar-cards";
import { useBoundedPopover } from "./use-bounded-popover";
import { ParticleGlyph, StatusDot } from "./SidebarStatus";

const avatarCache = new Map<string, ProjectAvatar | null>();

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

function cardMeta(card: ProjectCard) {
  const { count, summary } = card;
  const countLabel = count === 1 ? msg("1 个会话") : msg("{count} 个会话", { count });
  const status = summary?.status;
  const statusLabel = summary && (status === "pending" ? msg("等待确认") : status === "error" ? msg("出错")
    : status === "running" ? msg("运行中") : msg("有新回复")) + " · " + summary.count;
  return { countLabel, status, statusLabel };
}

function CardFaceContent({ card, name, avatar }: {
  card: ProjectCard;
  name: string;
  avatar: ProjectAvatar | null;
}) {
  const { kind, cwd, count, summary } = card;
  const { countLabel, status, statusLabel } = cardMeta(card);
  return <>
    {cwd ? <Avatar cwd={cwd} value={avatar} /> :
      <span className="flex size-[23px] shrink-0 items-center justify-center rounded-[6px] bg-ink/10 text-muted">
        {kind === "archived" ? <IconArchive size={13.5} /> : <IconLayers size={14} />}
      </span>}
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="project-card-name truncate text-ui font-semibold leading-snug">{name}</span>
      <span className="sidebar-time project-card-stats flex min-w-0 items-center gap-1 text-muted">
        <span className="project-total truncate">{countLabel}</span>
        <span className="project-total-short items-center gap-0.5"><IconSideChat size={11} />{count}</span>
        {summary && <span role="img" aria-label={statusLabel ?? undefined} className="flex shrink-0 items-center gap-0.5">
          {status === "running"
            ? <ParticleGlyph state="running" harness={summary.harness} size={12} />
            : status === "unread" || status === "error"
              ? <StatusDot tone={status} size={7} />
              : <span className="size-1.5 rounded-full bg-warn" />}
          <span className="project-status-count">{summary.count}</span>
        </span>}
      </span>
    </span>
  </>;
}

function Card({ card, name, selected, onSelect, onNewChat, onCreateWorktree, onCloudAction, onRemove, outerRef, draggable, onPointerDragStart }: {
  card: ProjectCard;
  name: string;
  selected: boolean;
  onSelect: () => void;
  onNewChat: (cwd: string) => void;
  onCreateWorktree?: (cwd: string) => void;
  onCloudAction?: (cwd: string, action: "continueInCloud" | "compare" | "open") => void;
  onRemove?: (cwd: string) => void;
  outerRef?: (el: HTMLDivElement | null) => void;
  draggable?: boolean;
  onPointerDragStart?: (event: ReactMouseEvent<HTMLDivElement>, el: HTMLDivElement) => void;
}) {
  const { cwd } = card;
  const [avatar, setAvatar] = useState<ProjectAvatar | null>(() => (cwd ? avatarCache.get(cwd) ?? null : null));
  const [editing, setEditing] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState(false);
  const panel = useBoundedPopover(root, menu, () => setMenu(false), 196, "right", "bottom", {
    preferredHeight: 320,
    overflowY: "hidden",
  });
  useEffect(() => {
    if (!menu) return;
    panel.current?.querySelector("button")?.focus({ preventScroll: true });
    const dismiss = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) setMenu(false);
    };
    document.addEventListener("mousedown", dismiss);
    return () => document.removeEventListener("mousedown", dismiss);
  }, [menu, panel]);
  const saved = useRef(false);
  useEffect(() => {
    if (!cwd) return;
    let current = true;
    void loadProjectAvatar(cwd).then(value => {
      avatarCache.set(cwd, value);
      if (current && !saved.current) setAvatar(value);
    }).catch(() => {});
    return () => { current = false; };
  }, [cwd]);
  const editLabel = msg("编辑 {name} 的头像", { name });
  const newLabel = msg("在 {name} 新建会话", { name });
  const { countLabel, statusLabel } = cardMeta(card);
  return <div
    ref={(el) => {
      root.current = el;
      outerRef?.(el);
    }}
    className={`project-card relative min-w-0${draggable ? " select-none" : ""}`}
    onMouseDown={(event) => {
      if (!draggable || !onPointerDragStart || menu || editing || event.button !== 0) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest(".project-card-actions, .project-avatar-edit, [role='menu'], dialog, input, textarea")) return;
      onPointerDragStart(event, event.currentTarget);
    }}
    onKeyDown={event => {
      if (menu && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMenu(false);
        trigger.current?.focus({ preventScroll: true });
      }
    }}
    onContextMenu={event => {
      if (!cwd || editing) return;
      event.preventDefault();
      setMenu(true);
    }}>
    <button type="button" aria-pressed={selected} title={[cwd ?? name, countLabel, statusLabel].filter(Boolean).join("\n")}
      aria-label={[name, countLabel, statusLabel].filter(Boolean).join(" · ")}
      onClick={() => { setMenu(false); onSelect(); }}
      className="project-card-face flex w-full items-center text-left transition-colors focus-visible:outline-blue">
      <CardFaceContent card={card} name={name} avatar={avatar} />
    </button>
    {cwd && <>
      <div className="project-card-actions">
        <button type="button" title={newLabel} aria-label={newLabel} onClick={() => { setMenu(false); onNewChat(cwd); }}
          className="project-card-action">
          <IconPlus size={14} />
        </button>
        <button ref={trigger} type="button" aria-haspopup="menu" aria-expanded={menu}
          title={msg("更多操作")} aria-label={msg("{name} 的项目操作", { name })}
          onClick={() => setMenu(!menu)}
          className="project-card-action">
          <IconMoreHorizontal size={14} />
        </button>
      </div>
      <button type="button" title={editLabel} aria-label={editLabel} onClick={() => { setMenu(false); setEditing(true); }}
        className="project-avatar-edit absolute top-1/2 flex size-[23px] -translate-y-1/2 items-center justify-center rounded-[6px] bg-black/55 text-white opacity-0 transition-opacity hover:opacity-100 focus-visible:opacity-100">
        <IconEdit size={13} />
      </button>
      <MenuPresence>{menu && <div ref={panel} role="menu" data-sidebar-menu="" aria-label={name}
        className="popover-panel absolute z-20 flex flex-col overflow-hidden p-1 text-ui-sm text-ink"
        onClick={() => setMenu(false)}>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <div className="flex flex-col gap-0.5">
            <span className="truncate px-2 py-1 text-ui-xs text-muted" title={cwd}>{name}</span>
            <button type="button" role="menuitem" className="menu-option" onClick={() => onNewChat(cwd)}>
              <IconPlus size={14} />{msg("新建会话")}
            </button>
            {onCreateWorktree && <button type="button" role="menuitem" className="menu-option" onClick={() => onCreateWorktree(cwd)}>
              <IconGitBranch size={14} />{msg("新建 Worktree 空间")}
            </button>}
            {onCloudAction && (
              <>
                <div className="my-0.5 border-t border-line" />
                <button type="button" role="menuitem" className="menu-option" onClick={() => onCloudAction(cwd, "continueInCloud")}>
                  <IconCloudUpload size={14} />{msg("在云端继续")}
                </button>
                <button type="button" role="menuitem" className="menu-option" onClick={() => onCloudAction(cwd, "compare")}>
                  <IconArrowLeftRight size={14} />{msg("对比两端")}
                </button>
                <button type="button" role="menuitem" className="menu-option" onClick={() => onCloudAction(cwd, "open")}>
                  <IconCloud size={14} />{msg("打开云端工作区")}
                </button>
                <div className="my-0.5 border-t border-line" />
              </>
            )}
            <button type="button" role="menuitem" className="menu-option" onClick={() => setEditing(true)}>
              <IconEdit size={14} />{msg("编辑头像")}
            </button>
            {onRemove && <button type="button" role="menuitem" className="menu-option text-danger" onClick={() => onRemove(cwd)}>
              <IconTrash size={14} />{msg("从项目列表移除")}
            </button>}
          </div>
        </div>
      </div>}</MenuPresence>
    </>}
    {editing && cwd && <AvatarEditor cwd={cwd} name={name} value={avatar} onClose={() => setEditing(false)}
      onSave={next => { saved.current = true; avatarCache.set(cwd, next); setAvatar(next); setEditing(false); }} />}
  </div>;
}

interface CardDragState {
  sourceId: string;
  card: ProjectCard;
  name: string;
  sourceIndex: number;
  targetIndex: number;
  width: number;
  height: number;
  padding: string;
  gap: string;
}

export function ProjectCards({
  cards,
  selected,
  onSelect,
  projectLabel,
  onNewChat,
  onCreateWorktree,
  onCloudAction,
  removable,
  onRemove,
  canReorder = false,
  onReorder,
  scrollContainerRef,
}: {
  cards: ProjectCard[];
  selected: string | null;
  onSelect: (id: string | null) => void;
  projectLabel: (cwd: string) => string;
  onNewChat: (cwd: string) => void;
  onCreateWorktree?: (cwd: string) => void;
  onCloudAction?: (cwd: string, action: "continueInCloud" | "compare" | "open") => void;
  removable: ReadonlySet<string>;
  onRemove: (cwd: string) => void;
  canReorder?: boolean;
  onReorder?: (fromId: string, toId: string) => void;
  scrollContainerRef?: RefObject<HTMLElement | null>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [dragState, setDragState] = useState<CardDragState | null>(null);
  const cardElsRef = useRef<Map<string, HTMLElement>>(new Map());
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const motion = useGridReorderMotion(dragState?.targetIndex);

  useEffect(() => () => { dragCleanupRef.current?.(); }, []);

  const selectedId = selected ?? "";
  const visible = visibleProjectCards(cards, selectedId, expanded);
  const allCard = visible.find((card) => card.kind === "all") ?? null;
  const visibleMovable = visible.filter((card) => card.kind !== "all");
  const reorderEnabled = Boolean(canReorder && onReorder && visibleMovable.length >= 2);

  useEffect(() => {
    if (!dragState) return;
    if (!reorderEnabled || !visibleMovable.some((card) => card.id === dragState.sourceId)) {
      dragCleanupRef.current?.();
    }
  }, [dragState, reorderEnabled, visibleMovable]);

  const cardName = (card: ProjectCard) =>
    card.kind === "archived" ? msg("已归档") : card.cwd ? projectLabel(card.cwd) : msg("全部");

  const startCardDrag = (
    card: ProjectCard,
    event: ReactMouseEvent<HTMLDivElement>,
    cardEl: HTMLDivElement,
  ) => {
    const sourceIndex = visibleMovable.findIndex((item) => item.id === card.id);
    if (sourceIndex < 0 || visibleMovable.length < 2) return;
    dragCleanupRef.current?.();
    const faceEl = cardEl.querySelector<HTMLElement>(".project-card-face");
    const faceStyle = faceEl ? getComputedStyle(faceEl) : null;
    const padding = faceStyle?.padding || "8px 10px";
    const gap = faceStyle?.gap || "9px";
    const snapshot = visibleMovable;
    const getItems = () => {
      const list = motion.renderedIndex.current !== undefined
        ? applyPreviewOrder(snapshot, sourceIndex, motion.renderedIndex.current)
        : snapshot;
      return list.flatMap((item) => {
        const element = cardElsRef.current.get(item.id);
        return element ? [{ id: item.id, element }] : [];
      });
    };
    const name = cardName(card);
    dragCleanupRef.current = startGridReorderDrag(event, {
      sourceId: card.id,
      sourceIndex,
      sourceElement: cardEl,
      getItems,
      scrollContainer: scrollContainerRef?.current ?? null,
      onDragStart: (info) => {
        motion.start(info, card.id, getItems);
        setDragState({
          sourceId: card.id,
          card,
          name,
          sourceIndex,
          targetIndex: sourceIndex,
          width: info.rect.width,
          height: info.rect.height,
          padding,
          gap,
        });
      },
      onPointerMove: motion.move,
      onTargetIndexChange: (targetIndex) => {
        setDragState((prev) => (prev ? { ...prev, targetIndex } : null));
      },
      onCommit: (targetIndex) => {
        const target = snapshot[targetIndex];
        if (target && target.id !== card.id) {
          onReorder?.(card.id, target.id);
        }
      },
      onEnd: () => {
        dragCleanupRef.current = null;
        setDragState(null);
      },
    });
  };

  const displayMovable = dragState
    ? applyPreviewOrder(visibleMovable, dragState.sourceIndex, dragState.targetIndex)
    : visibleMovable;

  const hidden = cards.filter((card) => !visible.includes(card));
  const hiddenProjects = hidden.filter((card) => card.kind === "project").length;
  const hiddenArchived = hidden.find((card) => card.kind === "archived");
  const expandLabel = expanded
    ? msg("收起")
    : hiddenProjects > 0
      ? msg("还有 {count} 个项目", { count: hiddenProjects })
      : hiddenArchived
        ? msg("已归档")
        : msg("还有 {count} 个项目", { count: hidden.length });
  return <section aria-label={msg("工作区")} className="project-cards mb-4 px-0.5">
    <div className="relative grid grid-cols-2 gap-1.5">
      {allCard && <Card key={allCard.id} card={allCard}
        name={cardName(allCard)}
        onNewChat={onNewChat}
        selected={selectedId === allCard.id}
        onSelect={() => onSelect(allCard.id || null)} />}
      {displayMovable.map((card) => {
        if (dragState && card.id === dragState.sourceId) {
          return <div
            key={card.id}
            ref={(el) => {
              if (el) cardElsRef.current.set(card.id, el);
              else cardElsRef.current.delete(card.id);
            }}
            style={{ height: dragState.height }}
            className="reorder-slot project-card-slot min-w-0"
          />;
        }
        return <Card key={card.id} card={card}
          name={cardName(card)}
          outerRef={(el) => {
            if (el) cardElsRef.current.set(card.id, el);
            else cardElsRef.current.delete(card.id);
          }}
          draggable={reorderEnabled}
          onPointerDragStart={(event, el) => startCardDrag(card, event, el)}
          onNewChat={onNewChat}
          onCreateWorktree={card.cwd ? onCreateWorktree : undefined}
          onCloudAction={card.cwd ? onCloudAction : undefined}
          onRemove={card.cwd && removable.has(card.cwd) ? onRemove : undefined}
          selected={selectedId === card.id}
          onSelect={() => onSelect(card.id || null)} />;
      })}
    </div>
    {dragState && typeof document !== "undefined" && createPortal(
      <div
        ref={motion.preview}
        aria-hidden="true"
        style={{
          left: 0,
          top: 0,
          width: dragState.width,
          height: dragState.height,
          padding: dragState.padding,
          gap: dragState.gap,
        }}
        className="reorder-preview fixed z-50 flex items-center rounded-[13px] text-left text-ink"
      >
        <CardFaceContent
          card={dragState.card}
          name={dragState.name}
          avatar={dragState.card.cwd ? avatarCache.get(dragState.card.cwd) ?? null : null}
        />
      </div>,
      document.body,
    )}
    {cards.length > 6 && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
      className="sidebar-caption mt-1 flex w-full items-center justify-center gap-1 rounded-md py-1 text-muted hover:bg-hover hover:text-ink">
      {expandLabel}
      <IconChevronDown size={11} className={expanded ? "rotate-180" : ""} />
    </button>}
  </section>;
}
