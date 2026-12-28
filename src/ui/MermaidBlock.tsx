import { useEffect, useRef, useState, type ReactNode } from "react";
import { msg } from "../locale";
import { IconCheck, IconCopy, IconGitGraph, IconMaximize } from "./Icons";
import { imageDataUrl, MediaLightbox } from "./MediaPreview";
import { renderDiagram, type Diagram } from "./mermaid";

export function MermaidBlock({ text, source, onCopy, copied }: {
  text: string;
  source: ReactNode;
  onCopy: () => void;
  copied: boolean;
}) {
  const [diagram, setDiagram] = useState<Diagram | null>();
  const [showSource, setShowSource] = useState(false);
  const [zoom, setZoom] = useState(false);
  const thumbnail = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let disposed = false;
    void renderDiagram(text).then(
      value => { if (!disposed) setDiagram(value); },
      () => { if (!disposed) setDiagram(null); },
    );
    return () => { disposed = true; };
  }, [text]);

  const preview = diagram && !showSource;
  const action = "inline-flex h-7 items-center justify-center rounded-md px-1.5 text-muted transition-colors hover:bg-hover hover:text-ink";
  return (
    <div className="my-3 min-w-0 max-w-full overflow-hidden rounded-[12px] border border-line bg-code-block">
      <div className="flex min-h-10 items-center gap-1 border-b border-line px-2 text-ui-xs text-muted">
        <IconGitGraph size={14} className="ml-1 shrink-0" />
        <span className="mr-auto truncate font-medium">Mermaid</span>
        {diagram === undefined && <span className="spinner !h-3 !w-3" />}
        {diagram === null && <span className="truncate">{msg("图表无法预览，已显示源码")}</span>}
        {diagram && (
          <button type="button" onClick={() => setShowSource(!showSource)} className={action}>
            {showSource ? msg("预览") : msg("查看源码")}
          </button>
        )}
        <button type="button" className={action} onClick={onCopy}
          aria-label={msg("复制源码")} title={copied ? msg("已复制") : msg("复制源码")}>
          {copied ? <IconCheck size={14} className="text-ok" /> : <IconCopy size={14} />}
        </button>
        {preview && (
          <button type="button" className={action} onClick={() => setZoom(true)}
            aria-label={msg("点击查看大图")} title={msg("点击查看大图")}>
            <IconMaximize size={14} />
          </button>
        )}
      </div>
      {preview ? (
        <div className="max-h-[min(65vh,640px)] overflow-auto bg-white p-3">
          <button type="button" ref={thumbnail} onClick={() => setZoom(true)}
            className="mx-auto block max-w-full cursor-zoom-in" style={{ width: diagram.width }}
            title={msg("点击查看大图")}>
            <img className="block w-full" src={imageDataUrl(diagram.image)!} alt={msg("Mermaid 图表")}
              onError={() => setDiagram(null)} />
          </button>
        </div>
      ) : source}
      {zoom && diagram && <MediaLightbox items={[diagram.image]} index={0}
        onChangeIndex={() => {}} onClose={() => setZoom(false)} returnFocusTo={thumbnail.current} />}
    </div>
  );
}
