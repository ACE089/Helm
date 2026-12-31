import { useCallback, useEffect, useRef, useState, type ClipboardEvent } from "react";
import { bridge } from "../bridge";
import {
  attachmentDisplayLabel,
  formatQueuedAttachmentSummary,
  imagesToAttachments,
  normalizeAttachments,
  reindexAttachments,
  type AttachmentItem,
  type AttachmentKind,
} from "../chat/composer-model";
import { useQueueEdit } from "../chat/queue-edits";
import type { UserImage } from "../chat/types";
import { msg } from "../locale";
import { FileDropHint, fileDropZoneTone } from "./FileDropHint";
import { fileDropHandler } from "./file-drag";
import {
  IconArrowRight,
  IconCheck,
  IconChevronDown,
  IconFile,
  IconImage,
  IconPaperclip,
  IconPencil,
  IconTrash,
  IconVideo,
  IconX,
} from "./Icons";
import { extractClipboardAttachmentFiles } from "./image-files";
import { missingQueueImage } from "../chat/queue-images";
import { useImeGuard } from "./ime";
import { MediaLightbox, VideoThumbnail, type MediaPreviewItem } from "./MediaPreview";
import {
  QUEUED_EDIT_DRAG_EVENT,
  QUEUED_EDIT_DROP_EVENT,
  attachQueuedFiles,
  buildQueuedMediaPreviewItems,
  clearQueuedEditDragTarget,
} from "./queued-attachments";

function QueuedKindIcon({ kind, size = 14 }: { kind: AttachmentKind; size?: number }) {
  if (kind === "image") return <IconImage size={size} />;
  if (kind === "video") return <IconVideo size={size} />;
  return <IconFile size={size} />;
}

export function QueuedPromptsDock({
  tabId,
  cwd,
  running,
  canLaunch,
  allowImages,
  allowFiles,
  queueHold,
  queuedPrompts,
  queuedIds,
  queuedImages,
  queuedAttachments,
  injectedPrompts,
  injectedImages,
  injectedAttachments,
  onSteerNow,
  onUpdate,
  onRemove,
  onToast,
  className = "",
}: {
  tabId: string;
  cwd: string;
  running: boolean;
  canLaunch: boolean;
  allowImages: boolean;
  allowFiles: boolean;
  queueHold?: "restored" | "uncertain";
  queuedPrompts: string[];
  queuedIds?: string[];
  queuedImages?: UserImage[][];
  queuedAttachments?: AttachmentItem[][];
  injectedPrompts: string[];
  injectedImages?: UserImage[][];
  injectedAttachments?: AttachmentItem[][];
  onSteerNow: (index: number, queueId?: string) => void;
  onUpdate: (index: number, text: string, attachments: AttachmentItem[], queueId?: string) => void;
  onRemove: (index: number, queueId?: string) => void;
  onToast: (text: string, level?: "info" | "warn" | "error") => void;
  className?: string;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [editing, setEditing] = useQueueEdit(tabId);
  const [editDragOver, setEditDragOver] = useState(false);
  const [preview, setPreview] = useState<{ items: MediaPreviewItem[]; index: number } | null>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const editRef = useRef<HTMLTextAreaElement>(null);
  const editFileInputRef = useRef<HTMLInputElement>(null);
  const attachFilesToEditRef = useRef<(files: Iterable<string | File>) => Promise<void>>(async () => undefined);
  const editIme = useImeGuard();
  const allowUploads = allowImages || allowFiles;
  const uploadLabel = allowFiles && allowImages
    ? msg("上传文件或图片")
    : allowFiles
      ? msg("上传文件")
      : allowImages
        ? msg("上传图片")
        : msg("此运行环境不支持附件");

  const resizeEditArea = useCallback((el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, []);

  useEffect(() => {
    setCollapsed(false);
    setEditDragOver(false);
    setPreview(null);
  }, [tabId]);

  useEffect(() => {
    if (!queuedPrompts.length) setCollapsed(false);
    if (!editing) setEditDragOver(false);
  }, [queuedPrompts.length, editing]);

  useEffect(() => {
    if (!editing) return;
    const el = editRef.current;
    if (!el) return;
    el.focus();
    resizeEditArea(el);
    const len = el.value.length;
    el.setSelectionRange(len, len);
  }, [editing?.token, resizeEditArea]);

  const itemAttachmentsFor = (index: number): AttachmentItem[] => {
    const structured = queuedAttachments?.[index];
    if (structured !== undefined) return structured;
    const legacyImgs = queuedImages?.[index];
    return legacyImgs && legacyImgs.length > 0 ? imagesToAttachments(legacyImgs) : [];
  };

  const attachFilesToEdit = async (files: Iterable<string | File>) => {
    const token = editing?.token;
    if (!token) return;
    await attachQueuedFiles({
      files,
      supportsImages: allowImages,
      supportsFiles: allowFiles,
      onAdd: (items) => {
        setEditing((prev) =>
          prev && prev.token === token
            ? { ...prev, attachments: normalizeAttachments(prev.attachments, items) }
            : prev,
        );
      },
      onToast,
    });
  };
  attachFilesToEditRef.current = attachFilesToEdit;

  const isEditingAny = editing !== undefined;
  useEffect(() => {
    if (!isEditingAny) {
      setEditDragOver(false);
      return;
    }
    const el = dockRef.current;
    if (!el) return;
    const onNativeDrop = (event: Event) => {
      const paths = (event as CustomEvent<{ paths?: string[] }>).detail?.paths;
      setEditDragOver(false);
      if (paths?.length) {
        void attachFilesToEditRef.current(paths);
      }
    };
    const onNativeDrag = (event: Event) => {
      const dragging = Boolean((event as CustomEvent<{ dragging?: boolean }>).detail?.dragging);
      setEditDragOver(dragging);
    };
    el.addEventListener(QUEUED_EDIT_DROP_EVENT, onNativeDrop);
    el.addEventListener(QUEUED_EDIT_DRAG_EVENT, onNativeDrag);
    return () => {
      el.removeEventListener(QUEUED_EDIT_DROP_EVENT, onNativeDrop);
      el.removeEventListener(QUEUED_EDIT_DRAG_EVENT, onNativeDrag);
      clearQueuedEditDragTarget(el);
      setEditDragOver(false);
    };
  }, [isEditingAny]);

  const handlePickEditFiles = async () => {
    if (!allowUploads || !editing) {
      if (!allowUploads) onToast(msg("此运行环境不支持附件"), "warn");
      return;
    }
    const inTauri = "__TAURI_INTERNALS__" in window;
    if (!inTauri) {
      editFileInputRef.current?.click();
      return;
    }
    try {
      const paths = await bridge.pickFiles();
      if (paths.length > 0) {
        await attachFilesToEdit(paths);
      }
    } catch (error: unknown) {
      const message =
        error && typeof error === "object" && "message" in error
          ? String((error as { message: unknown }).message)
          : String(error);
      onToast(msg("无法添加附件：{message}", { message }), "error");
    } finally {
      editRef.current?.focus();
    }
  };

  const handleEditPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = extractClipboardAttachmentFiles(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    void attachFilesToEdit(files);
  };

  const startEdit = (index: number, prompt: string, attachments: AttachmentItem[]) => {
    if (editing) return;
    setCollapsed(false);
    setEditing({
      index,
      original: prompt,
      id: queuedIds?.[index],
      attachments: attachments.slice(),
      token: Symbol(),
      value: prompt,
    });
  };

  const cancelEdit = () => {
    setEditing(undefined);
    setEditDragOver(false);
  };

  const commitEdit = () => {
    if (!editing) return;
    onUpdate(editing.index, editing.value, editing.attachments, editing.id);
    setEditing(undefined);
    setEditDragOver(false);
  };

  const handleRemove = (index: number) => {
    const rowId = queuedIds?.[index];
    if (editing !== undefined) {
      const removingEditedRow = editing.id && rowId ? editing.id === rowId : editing.index === index;
      if (removingEditedRow) {
        setEditing(undefined);
        setEditDragOver(false);
      } else if (!editing.id && index < editing.index) {
        setEditing({ ...editing, index: editing.index - 1 });
      }
    }
    onRemove(index, rowId);
  };

  if (queuedPrompts.length === 0 && injectedPrompts.length === 0) return null;

  const helperText = editing?.index === 0 ? msg("编辑期间暂停自动发送")
    : missingQueueImage(queuedAttachments?.[0]) ? msg("无法读取队列图片，请重新添加后再发送")
    : queueHold === "uncertain" ? msg("发送结果未确认，请检查会话后再重发")
    : queueHold === "restored" ? msg("队列已恢复，点击首条 → 继续发送")
    : running ? msg("当前回复完成后自动发送") : msg("点击 → 立即发送");

  return (
    <div
      ref={dockRef}
      data-queued-edit-drop={isEditingAny ? tabId : undefined}
      data-file-drop={fileDropZoneTone(editDragOver, allowUploads)}
      onDrop={isEditingAny ? fileDropHandler(attachFilesToEdit) : undefined}
      className={`queued-dock file-drop-zone file-drop-bordered relative overflow-hidden rounded-[16px] border border-line bg-surface-2 transition-colors ${className}`.trim()}
    >
      <input
        ref={editFileInputRef}
        type="file"
        multiple
        accept={allowFiles ? undefined : "image/*"}
        hidden
        onChange={(event) => {
          if (event.target.files?.length) {
            void attachFilesToEdit(event.target.files);
          }
          event.target.value = "";
          editRef.current?.focus();
        }}
      />
      {injectedPrompts.length > 0 && (
        <div
          className={`flex flex-col divide-y divide-line/40 ${
            queuedPrompts.length > 0 ? "border-b border-line/60 bg-surface/60" : ""
          }`}
        >
          {injectedPrompts.map((prompt, idx) => {
            const injectedAtts =
              injectedAttachments?.[idx] ??
              (injectedImages?.[idx]?.length ? imagesToAttachments(injectedImages[idx]) : []);
            const summary = formatQueuedAttachmentSummary(injectedAtts, prompt);
            return (
              <div
                key={`injected-${idx}-${prompt.slice(0, 24)}`}
                className="flex items-center gap-2 px-3.5 py-2 text-ui-sm"
              >
                <span className="spinner !h-3 !w-3 shrink-0" aria-hidden="true" />
                <span className="shrink-0 font-medium text-muted">{msg("已发送，等待当前步骤生效：")}</span>
                <span className="min-w-0 flex-1 truncate text-ink" title={summary}>
                  {summary}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {queuedPrompts.length > 0 && (
        <div className="relative">
          <FileDropHint
            active={editDragOver}
            supportsFiles={allowFiles}
            supportsImages={allowImages}
            placement="top"
          />
          <button
            type="button"
            onClick={() => setCollapsed((prev) => !prev)}
            aria-expanded={!collapsed}
            aria-label={collapsed ? msg("展开排队消息") : msg("收起排队消息")}
            title={collapsed ? msg("展开排队消息") : msg("收起排队消息")}
            className={`file-drop-yield group flex w-full items-center justify-between gap-2 px-3.5 text-left transition-colors ${
              collapsed ? "py-2.5" : "pb-1.5 pt-2.5"
            }`}
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 text-ui font-medium leading-none text-ink">
                {msg("排队消息")}
              </span>
              <span className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-active/80 px-1.5 text-code-sm font-medium leading-none text-ink/75">
                {queuedPrompts.length}
              </span>
              <span className="truncate text-ui-sm text-muted">{helperText}</span>
            </div>
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors group-hover:bg-hover group-hover:text-ink">
              <IconChevronDown
                size={15}
                className={`transition-transform duration-150 ${collapsed ? "rotate-180" : ""}`}
              />
            </span>
          </button>

          {!collapsed && (
            <div className="max-h-[240px] divide-y divide-line/50 overflow-y-auto pb-2">
              {queuedPrompts.map((prompt, index) => {
                const rowId = queuedIds?.[index];
                const isEditing = editing
                  ? editing.id && rowId
                    ? editing.id === rowId
                    : editing.index === index
                  : false;
                const attachments = isEditing && editing ? editing.attachments : itemAttachmentsFor(index);
                const mediaItems = buildQueuedMediaPreviewItems(attachments);
                const emptyFallback = formatQueuedAttachmentSummary(attachments);
                return (
                  <div
                    key={rowId ?? `${index}-${prompt.slice(0, 24)}`}
                    className="space-y-1.5 px-3.5 py-1.5 transition-colors"
                  >
                    <div className="flex items-start gap-2.5">
                      {isEditing ? (
                        <>
                          <textarea
                            autoCorrect="off"
                            autoCapitalize="off"
                            spellCheck={false}
                            ref={editRef}
                            rows={1}
                            value={editing?.value ?? ""}
                            onChange={(e) => {
                              const value = e.target.value;
                              setEditing((prev) => prev && { ...prev, value });
                              resizeEditArea(e.target);
                            }}
                            onPaste={handleEditPaste}
                            onCompositionStart={editIme.onCompositionStart}
                            onCompositionEnd={editIme.onCompositionEnd}
                            onKeyDown={(e) => {
                              if (editIme.isImeEvent(e)) return;
                              if (e.key === "Enter" && !e.shiftKey) {
                                e.preventDefault();
                                commitEdit();
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                cancelEdit();
                              }
                            }}
                            className="min-w-0 flex-1 resize-none rounded-[8px] border border-line bg-canvas px-2.5 py-1 text-[13.5px] leading-[1.5] text-ink outline-none focus:border-line-strong"
                          />
                          <div className="flex shrink-0 items-center gap-0.5 pt-0.5">
                            <button
                              type="button"
                              disabled={!allowUploads}
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => void handlePickEditFiles()}
                              title={uploadLabel}
                              aria-label={uploadLabel}
                              className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent disabled:hover:text-muted"
                            >
                              <IconPaperclip size={14} />
                            </button>
                            <button
                              type="button"
                              onClick={commitEdit}
                              title={msg("保存 (Enter)")}
                              aria-label={msg("保存")}
                              className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                            >
                              <IconCheck size={14} />
                            </button>
                            <button
                              type="button"
                              onClick={cancelEdit}
                              title={msg("取消 (Esc)")}
                              aria-label={msg("取消")}
                              className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                            >
                              <IconX size={14} />
                            </button>
                          </div>
                        </>
                      ) : (
                        <>
                          <div
                            className="line-clamp-3 min-w-0 flex-1 py-[2px] whitespace-pre-wrap break-words text-[13.5px] leading-[22px] text-ink select-text"
                            title={prompt || emptyFallback}
                          >
                            {prompt || emptyFallback}
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              disabled={!canLaunch}
                              onClick={() => onSteerNow(index, rowId)}
                              title={running ? msg("立即发送到当前会话（将在工具边界或本轮结束后生效）") : msg("立即发送")}
                              aria-label={running ? msg("立即注入当前会话") : msg("立即发送")}
                              className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                            >
                              <IconArrowRight size={14.5} />
                            </button>
                            <button
                              type="button"
                              disabled={isEditingAny}
                              onClick={() => startEdit(index, prompt, attachments)}
                              title={msg("编辑")}
                              aria-label={msg("编辑")}
                              className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                            >
                              <IconPencil size={14} />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemove(index)}
                              title={msg("删除")}
                              aria-label={msg("删除")}
                              className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-danger"
                            >
                              <IconTrash size={14} />
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                    {attachments.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {attachments.map((att) => {
                          const canPreviewImage = att.kind === "image" && Boolean(att.data && att.mediaType);
                          if (canPreviewImage) {
                            const mediaIdx = mediaItems.findIndex((item) => item.id === att.id);
                            return (
                              <div key={att.id} className="relative">
                                <img
                                  src={`data:${att.mediaType};base64,${att.data}`}
                                  alt={attachmentDisplayLabel(att)}
                                  title={msg("双击查看大图")}
                                  onDoubleClick={() => {
                                    if (mediaIdx >= 0) setPreview({ items: mediaItems, index: mediaIdx });
                                  }}
                                  className="h-10 w-10 cursor-zoom-in rounded-md border border-line bg-canvas object-cover transition-opacity hover:opacity-90"
                                />
                                {isEditing && (
                                  <button
                                    type="button"
                                    aria-label={msg("移除图片")}
                                    title={msg("移除图片")}
                                    onMouseDown={(e) => e.preventDefault()}
                                    onClick={() =>
                                      setEditing((prev) =>
                                        prev
                                          ? { ...prev, attachments: reindexAttachments(prev.attachments.filter((item) => item.id !== att.id)) }
                                          : prev,
                                      )
                                    }
                                    className="absolute -right-1 -top-1 flex h-3.5 w-3.5 items-center justify-center rounded-full border border-line bg-surface-elevated text-muted shadow-sm hover:bg-hover hover:text-ink"
                                  >
                                    <IconX size={9} />
                                  </button>
                                )}
                              </div>
                            );
                          }
                          if (att.kind === "video") {
                            const mediaIdx = mediaItems.findIndex((item) => item.id === att.id);
                            const label = attachmentDisplayLabel(att);
                            return (
                              <div key={att.id} className="relative">
                                <VideoThumbnail
                                  src={att.previewUrl}
                                  path={att.path}
                                  alt={label}
                                  playIconSize={14}
                                  onDoubleClick={() => {
                                    if (mediaIdx >= 0) setPreview({ items: mediaItems, index: mediaIdx });
                                  }}
                                  title={
                                    att.name && att.name !== label
                                      ? msg("{label} · {name}（双击预览）", { label, name: att.name })
                                      : msg("{label}（双击预览）", { label })
                                  }
                                  className="h-10 w-10 cursor-zoom-in rounded-md border border-line"
                                />
                                {isEditing && (
                                  <button
                                    type="button"
                                    aria-label={msg("移除附件")}
                                    title={msg("移除附件")}
                                    onMouseDown={(e) => e.preventDefault()}
                                    onClick={() =>
                                      setEditing((prev) =>
                                        prev
                                          ? { ...prev, attachments: reindexAttachments(prev.attachments.filter((item) => item.id !== att.id)) }
                                          : prev,
                                      )
                                    }
                                    className="absolute -right-1 -top-1 flex h-3.5 w-3.5 items-center justify-center rounded-full border border-line bg-surface-elevated text-muted shadow-sm hover:bg-hover hover:text-ink"
                                  >
                                    <IconX size={9} />
                                  </button>
                                )}
                              </div>
                            );
                          }
                          const unavailableImage = att.kind === "image" && (!att.data || !att.mediaType);
                          return (
                            <div
                              key={att.id}
                              title={unavailableImage ? msg("无法读取队列图片，请重新添加后再发送") : (att.path ?? att.name)}
                              className={`inline-flex max-w-[220px] min-w-0 items-center gap-1.5 rounded-md border bg-canvas px-2 py-1 text-ui-sm ${
                                unavailableImage ? "border-warn/50 text-warn" : "border-line text-muted"
                              }`}
                            >
                              <QueuedKindIcon kind={att.kind} size={13} />
                              <span className={`min-w-0 truncate ${unavailableImage ? "text-warn" : "text-ink/90"}`}>
                                {att.name}
                              </span>
                              {isEditing && (
                                <button
                                  type="button"
                                  aria-label={msg("移除附件")}
                                  title={msg("移除附件")}
                                  onMouseDown={(e) => e.preventDefault()}
                                  onClick={() =>
                                    setEditing((prev) =>
                                      prev
                                        ? { ...prev, attachments: reindexAttachments(prev.attachments.filter((item) => item.id !== att.id)) }
                                        : prev,
                                    )
                                  }
                                  className="-mr-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink"
                                >
                                  <IconX size={10} />
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
      {preview && (
        <MediaLightbox
          items={preview.items}
          index={preview.index}
          cwd={cwd}
          onChangeIndex={(index) => setPreview((prev) => (prev ? { ...prev, index } : null))}
          onClose={() => setPreview(null)}
        />
      )}
    </div>
  );
}
