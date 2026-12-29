import { attachmentDisplayLabel, type AttachmentItem } from "../chat/composer-model";
import { msg } from "../locale";
import { FileTypeBadge } from "./FileTypeBadge";
import { IconImage } from "./Icons";
import { VideoThumbnail, type MediaPreviewItem } from "./MediaPreview";

function FileChip({ file }: { file: AttachmentItem }) {
  const label = attachmentDisplayLabel(file);
  const dot = label.lastIndexOf(".");
  const suffix = dot > 0 && /^\.[a-z0-9]{1,10}$/i.test(label.slice(dot)) ? label.slice(dot) : "";

  return (
    <span
      title={file.path || file.name}
      className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-ui-sm font-medium text-ink"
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
    </span>
  );
}

export function UserMessageAttachments({
  media,
  files,
  onPreview,
  compact = false,
}: {
  media: MediaPreviewItem[];
  files: AttachmentItem[];
  onPreview: (index: number) => void;
  compact?: boolean;
}) {
  const width = compact ? "max-w-[86%]" : "max-w-[82%]";
  return (
    <>
      {media.length > 0 && (
        <div className={`flex flex-wrap items-end justify-end ${width} ${compact ? "gap-1.5" : "gap-2"}`}>
          {media.map((item, index) => item.kind === "image" ? (
            <img
              key={item.id}
              src={`data:${item.mediaType};base64,${item.data}`}
              alt=""
              title={msg("双击查看大图")}
              onDoubleClick={() => onPreview(index)}
              className={`continuous-media cursor-zoom-in rounded-[12px] border border-line object-cover transition-opacity hover:opacity-95 ${compact ? "max-h-36 max-w-[min(100%,220px)]" : "max-h-40 max-w-[min(100%,240px)]"}`}
            />
          ) : (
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
              className={`continuous-media max-w-full cursor-pointer rounded-[12px] border border-line transition-opacity hover:opacity-95 ${compact ? "h-24 w-40" : "h-28 w-44"}`}
              badge={
                <span className={`pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-between gap-1.5 bg-gradient-to-t from-black/80 via-black/45 to-transparent text-[11px] text-white ${compact ? "px-2 pb-1 pt-3" : "px-2.5 pb-1.5 pt-4"}`}>
                  <span className="truncate font-medium">{item.name || item.label}</span>
                  <span className="shrink-0 rounded-full bg-black/65 px-1.5 font-mono text-[10px] leading-[15px]">
                    {item.index}
                  </span>
                </span>
              }
            />
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className={`flex min-w-0 flex-wrap justify-end gap-1.5 ${width}`}>
          {files.map((file) => <FileChip key={file.id} file={file} />)}
        </div>
      )}
    </>
  );
}
