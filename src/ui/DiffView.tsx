import { useState } from "react";
import type { FileChange } from "../bridge/types";
import { fileTag, toRows, type DiffRow } from "../provider/diff-rows";

const COLLAPSE_AFTER = 14;

const ROW_TINT: Record<DiffRow["kind"], string> = {
  add: "color-mix(in srgb, var(--ok) 10%, transparent)",
  del: "color-mix(in srgb, var(--danger) 10%, transparent)",
  back: "transparent",
};

function Row({ row }: { row: DiffRow }) {
  const signClass = row.kind === "add" || row.kind === "back" ? "text-ok" : "text-danger";
  return (
    <div
      title={row.title}
      className="flex items-start gap-1.5 px-2 py-px font-mono text-code leading-[1.6]"
      style={{ background: ROW_TINT[row.kind] }}
    >
      <span className={`w-3 shrink-0 select-none text-center ${signClass}`}>{row.sign}</span>
      <span className={`min-w-0 flex-1 whitespace-pre-wrap break-all ${row.kind === "del" ? "text-danger" : "text-ink"}`}>
        {row.text}
      </span>
      {row.kind === "back" && (
        <span className="ml-1 shrink-0 rounded border border-line px-1 text-[10.5px] text-ok">改回</span>
      )}
    </div>
  );
}

function FileBlock({ change, direction }: { change: FileChange; direction: "apply" | "restore" }) {
  const [expanded, setExpanded] = useState(false);
  const rows = toRows(change, direction);
  const tag = fileTag(change, direction);
  const visible = expanded ? rows : rows.slice(0, COLLAPSE_AFTER);
  return (
    <div className="overflow-hidden rounded-[9px] border border-line">
      <div className="flex items-center gap-2 border-b border-line bg-canvas px-2.5 py-1.5">
        <span className="min-w-0 truncate font-mono text-[11.5px] text-muted">{change.path}</span>
        {tag && (
          <span className="shrink-0 rounded border border-line px-1 font-mono text-[10.5px] text-muted">{tag}</span>
        )}
      </div>
      {visible.map((row, i) => (
        <Row key={i} row={row} />
      ))}
      {rows.length > COLLAPSE_AFTER && !expanded && (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="w-full px-2.5 py-1 text-left font-mono text-[11.5px] text-muted hover:bg-hover"
        >
          还有 {rows.length - COLLAPSE_AFTER} 行
        </button>
      )}
    </div>
  );
}

export function DiffView({ changes, direction }: { changes: FileChange[]; direction: "apply" | "restore" }) {
  return (
    <div className="flex flex-col gap-2.5">
      {changes.map((change, i) => (
        <FileBlock key={`${change.path}-${i}`} change={change} direction={direction} />
      ))}
    </div>
  );
}
