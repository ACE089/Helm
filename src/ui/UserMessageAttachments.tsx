import { rejectsImages, useApp } from "../app-store";
import { bridge } from "../bridge";
import { hasCapability } from "../harness";
import { openContextActions } from "./AppContextMenu";
import { writeClipboardText } from "./clipboard";
import { attachmentFilePath, isExternalFilePath, isVirtualDependencyPath, stripExternalFilePrefix } from "./file-path-resolver";
import { attachmentDisplayLabel, type AttachmentItem } from "../chat/composer-model";
import { msg } from "../locale";
import { FileTypeBadge } from "./FileTypeBadge";
import { IconImage } from "./Icons";
import { VideoThumbnail, type MediaPreviewItem } from "./MediaPreview";

interface AttachmentTarget {
  tabId?: string;
  threadId?: string;
  cwd?: string;
}

function fullPath(file: AttachmentItem, cwd?: string) {
  if (!file.path) return file.name;
  const path = stripExternalFilePrefix(file.path);
  if (!cwd || path.startsWith("/") || path.startsWith("~/") || isVirtualDependencyPath(path)) return path;
  return cwd.replace(/\/+$/, "") + "/" + path.replace(/^\.\//, "");
}

export async function handleSentFile(
  file: AttachmentItem, { tabId, threadId, cwd }: AttachmentTarget, action: "open" | "new" | "attach",
) {
  if (!tabId || !file.path) return;
  const tab = useApp.getState().tabs[tabId];
  if (!tab || !tab.cwd || (cwd && tab.cwd !== cwd)) return;
  const path = attachmentFilePath(file.path, tab.cwd);
  try {
    if (!path) throw new Error();
    const content = await bridge.readWorkspaceFile(tab.cwd, path);
    const state = useApp.getState();
    if (state.tabs[tabId]?.cwd !== tab.cwd) return;
    if (action !== "attach") {
      await state.openFileInWorkbench(content.path || path, {
        tabId, knownRelative: true, preloaded: content, newTab: action === "new", attachmentPreview: true,
      });
      return;
    }
    if (file.kind === "image" && rejectsImages(tab)) {
      state.showToast(msg("此运行环境不支持图片"), "warn");
      return;
    }
    if (file.kind !== "image" && !hasCapability(tab.harness, "chat.files")) {
      state.showToast(msg("此运行环境不支持文件引用"), "warn");
      return;
    }
    const attachment = { ...file, id: crypto.randomUUID(), path: fullPath(file, tab.cwd) };
    if (file.kind === "image" && !file.data) {
      if (!content.imageData || !content.mediaType) throw new Error();
      attachment.data = content.imageData;
      attachment.mediaType = content.mediaType;
    }
    if (threadId) state.addSideChatAttachments([attachment], tabId, threadId);
    else if (state.activeTabId === tabId) state.addAttachments([attachment]);
  } catch (error) {
    const reason = isExternalFilePath(path ?? "") && error && typeof error === "object" &&
      "code" in error && error.code === "external_preview_unavailable" && "message" in error && error.message;
    useApp.getState().showToast(typeof reason === "string" ? reason :
      msg("无法打开附件，文件可能已移动或删除：{name}", { name: file.name }), "warn");
  }
}

function FileChip({ file, target }: { file: AttachmentItem; target: AttachmentTarget }) {
  const label = attachmentDisplayLabel(file);
  const dot = label.lastIndexOf(".");
  const suffix = dot > 0 && /^\.[a-z0-9]{1,10}$/i.test(label.slice(dot)) ? label.slice(dot) : "";

  const interactive = Boolean(target.tabId && file.path);
  const Tag = interactive ? "button" : "span";
  const path = fullPath(file, target.cwd);
  return (
    <Tag
      title={path}
      {...(interactive ? { type: "button" as const } : {})}
      onClick={interactive ? event => {
        event.stopPropagation();
        void handleSentFile(file, target, event.metaKey || event.ctrlKey ? "new" : "open");
      } : undefined}
      onContextMenu={interactive ? event => {
        event.preventDefault();
        event.stopPropagation();
        openContextActions(event.clientX, event.clientY, [
          { label: msg("在右侧打开文件"), run: () => void handleSentFile(file, target, "open") },
          { label: msg("复制路径"), run: async () => {
            const ok = await writeClipboardText(path);
            useApp.getState().showToast(ok ? msg("已复制路径") : msg("复制路径失败"), ok ? "info" : "warn");
          } },
          { label: msg("重新添加到输入框"), run: () => void handleSentFile(file, target, "attach") },
        ]);
      } : undefined}
      className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-ui-sm font-medium text-ink [&:is(button)]:cursor-pointer [&:is(button)]:hover:bg-hover"
    >
      <span data-find-ignore aria-hidden="true" className="flex shrink-0">
        {file.kind === "image" ? (
          <IconImage size={14} className="text-muted" />
        ) : (
          <FileTypeBadge fileName={file.name} />
        )}
      </span>
      <span className="flex min-w-0 max-w-[220px]">
        <span data-file-stem className="truncate">{suffix ? label.slice(0, dot) : label}</span>
        {suffix && <span className="shrink-0">{suffix}</span>}
      </span>
    </Tag>
  );
}

export function UserMessageAttachments({
  tabId, threadId, cwd,
  media,
  files,
  onPreview,
  highlightedMediaId,
  compact = false,
}: AttachmentTarget & {
  media: MediaPreviewItem[];
  files: AttachmentItem[];
  onPreview: (index: number) => void;
  highlightedMediaId?: string | null;
  compact?: boolean;
}) {
  const width = compact ? "max-w-[86%]" : "max-w-[82%]";
  const imageCount = media.reduce((count, item) => count + (item.kind === "image" ? 1 : 0), 0);
  const showImageBadge = imageCount >= 2;
  let imageOrdinal = 0;

  return (
    <>
      {media.length > 0 && (
        <div className={`flex flex-wrap items-end justify-end ${width} ${compact ? "gap-1.5" : "gap-2"}`}>
          {media.map((item, index) => {
            const isHighlighted = Boolean(highlightedMediaId && highlightedMediaId === item.id);
            const highlightClass = isHighlighted
              ? "ring-2 ring-blue ring-offset-2 ring-offset-canvas opacity-100"
              : "";
            if (item.kind === "image") {
              imageOrdinal += 1;
              const badgeIndex = item.index ?? imageOrdinal;
              const imgEl = (
                <img
                  key={showImageBadge ? undefined : item.id}
                  src={`data:${item.mediaType};base64,${item.data}`}
                  alt=""
                  title={msg("双击查看大图")}
                  onDoubleClick={() => onPreview(index)}
                  className={`continuous-media cursor-zoom-in rounded-[12px] border border-line object-cover transition-[opacity,box-shadow] hover:opacity-95 ${compact ? "max-h-36 max-w-[min(100%,220px)]" : "max-h-40 max-w-[min(100%,240px)]"} ${highlightClass}`}
                />
              );
              if (!showImageBadge) return imgEl;
              return (
                <div key={item.id} className="relative">
                  {imgEl}
                  <span
                    data-find-ignore
                    aria-hidden="true"
                    className="pointer-events-none absolute bottom-1.5 right-1.5 rounded-full bg-black/70 px-1.5 font-mono text-[10px] leading-[15px] text-white"
                  >
                    {badgeIndex}
                  </span>
                </div>
              );
            }
            return (
              <VideoThumbnail
                key={item.id}
                src={item.previewUrl}
                path={item.path}
                alt={item.label}
                title={
                  item.name && item.name !== item.label
                    ? msg("{label} · {name}（点击预览）", { label: item.label, name: item.name })
                    : msg("{label}（点击预览）", { label: item.label })
                }
                playIconSize={20}
                onClick={() => onPreview(index)}
                className={`continuous-media max-w-full cursor-pointer rounded-[12px] border border-line transition-[opacity,box-shadow] hover:opacity-95 ${compact ? "h-24 w-40" : "h-28 w-44"} ${highlightClass}`}
                badge={
                  <span className={`pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-between gap-1.5 bg-gradient-to-t from-black/80 via-black/45 to-transparent text-[11px] text-white ${compact ? "px-2 pb-1 pt-3" : "px-2.5 pb-1.5 pt-4"}`}>
                    <span className="truncate font-medium">{item.name || item.label}</span>
                    <span className="shrink-0 rounded-full bg-black/65 px-1.5 font-mono text-[10px] leading-[15px]">
                      {item.index}
                    </span>
                  </span>
                }
              />
            );
          })}
        </div>
      )}
      {files.length > 0 && (
        <div className={`flex min-w-0 flex-wrap justify-end gap-1.5 ${width}`}>
          {files.map((file) => <FileChip key={file.id} file={file} target={{ tabId, threadId, cwd }} />)}
        </div>
      )}
    </>
  );
}
