import { msg } from "../locale";
import { IconAlertCircle, IconFile, IconImage, IconPaperclip } from "./Icons";
import "./file-drop.css";

export function fileDropZoneTone(active: boolean, supported: boolean) {
  return active ? supported ? "ready" : "unsupported" : undefined;
}

function describeDrop(files: boolean, images: boolean) {
  if (files && images) return { Icon: IconPaperclip, label: msg("松开以上传文件或图片") };
  if (files) return { Icon: IconFile, label: msg("松开以上传文件") };
  if (images) return { Icon: IconImage, label: msg("松开以上传图片") };
  return { Icon: IconAlertCircle, label: msg("此运行环境不支持附件") };
}

export function FileDropHint({ active, supportsFiles, supportsImages, placement = "bottom" }: {
  active: boolean;
  supportsFiles: boolean;
  supportsImages: boolean;
  placement?: "top" | "bottom";
}) {
  if (!active) return null;
  const { Icon, label } = describeDrop(supportsFiles, supportsImages);
  return (
    <div className="file-drop-overlay" data-placement={placement} role="status">
      <div className="file-drop-bar">
        <Icon size={15} />
        <span>{label}</span>
      </div>
    </div>
  );
}
