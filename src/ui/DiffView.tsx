import { useMemo, useState } from "react";
import { useApp } from "../app-store";
import type { FileChange } from "../bridge/types";
import { applyWordHighlightsToHtml, computeBlockWordDiffs, type TextRange } from "../git/word-diff";
import { msg, useUiLanguage } from "../locale";
import { fileTag, toRows, type DiffRow } from "../provider/diff-rows";

const COLLAPSE_AFTER = 14;

function computeRowWordDiffs(rows: readonly DiffRow[]): (TextRange[] | null)[] {
  const result: (TextRange[] | null)[] = new Array(rows.length).fill(null);
  let i = 0;

  while (i < rows.length) {
    if (rows[i].kind === "back") {
      i += 1;
      continue;
    }

    const delIndices: number[] = [];
    while (i < rows.length && rows[i].kind === "del") {
      delIndices.push(i);
      i += 1;
    }

    const addIndices: number[] = [];
    while (i < rows.length && rows[i].kind === "add") {
      addIndices.push(i);
      i += 1;
    }

    const matched = computeBlockWordDiffs(
      delIndices.map((idx) => rows[idx].text),
      addIndices.map((idx) => rows[idx].text),
    );
    for (let k = 0; k < delIndices.length; k += 1) {
      if (matched.del[k]) result[delIndices[k]] = matched.del[k];
    }
    for (let k = 0; k < addIndices.length; k += 1) {
      if (matched.add[k]) result[addIndices[k]] = matched.add[k];
    }
  }

  return result;
}

function Row({ row, wordRanges }: { row: DiffRow; wordRanges: TextRange[] | null }) {
  const isAdd = row.kind === "add";
  const isDel = row.kind === "del";
  const signClass = isAdd || row.kind === "back" ? "text-ok" : "text-danger";
  const rowTint = isAdd ? "diff-row-add" : isDel ? "diff-row-del" : "";
  const barClass = isAdd ? "diff-bar-add" : isDel ? "diff-bar-del" : "";
  const htmlText = useMemo(() => {
    if (!wordRanges || wordRanges.length === 0) return null;
    return applyWordHighlightsToHtml(
      null,
      row.text,
      wordRanges,
      isAdd ? "diff-word-add" : "diff-word-del",
    );
  }, [row.text, wordRanges, isAdd]);

  return (
    <div
      title={row.title}
      className={`flex items-stretch gap-1.5 pr-2.5 font-mono text-code leading-[1.6] ${rowTint}`}
    >
      <span aria-hidden="true" className={`w-[2.5px] shrink-0 self-stretch ${barClass}`} />
      <span className={`w-3 shrink-0 py-px select-none text-center ${signClass}`}>{row.sign}</span>
      {htmlText !== null ? (
        <span
          className={`min-w-0 flex-1 py-px whitespace-pre-wrap break-all ${
            isDel ? "text-danger" : "text-ink"
          }`}
          dangerouslySetInnerHTML={{ __html: htmlText }}
        />
      ) : (
        <span
          className={`min-w-0 flex-1 py-px whitespace-pre-wrap break-all ${
            isDel ? "text-danger" : "text-ink"
          }`}
        >
          {row.text}
        </span>
      )}
      {row.kind === "back" && (
        <span className="ml-1 my-auto shrink-0 rounded-[4px] bg-ok-soft px-1.5 py-px text-ui-xs font-medium text-ok">
          {msg("改回")}
        </span>
      )}
    </div>
  );
}

function FileBlock({ change, direction }: { change: FileChange; direction: "apply" | "restore" }) {
  const lang = useUiLanguage();
  const diffWordHighlight = useApp((s) => s.settings.diffWordHighlight);
  const [expanded, setExpanded] = useState(false);
  const rows = useMemo(() => toRows(change, direction), [change, direction, lang]);
  const wordDiffs = useMemo(
    () => (diffWordHighlight ? computeRowWordDiffs(rows) : []),
    [diffWordHighlight, rows],
  );
  const tag = fileTag(change, direction);
  const visible = expanded ? rows : rows.slice(0, COLLAPSE_AFTER);
  return (
    <div className="helm-card overflow-hidden">
      <div className="flex items-center gap-2 border-b border-line bg-canvas px-3 py-1.5">
        <span className="min-w-0 truncate font-mono text-ui-sm text-ink-strong">{change.path}</span>
        {tag && (
          <span className="shrink-0 rounded-[4px] bg-surface px-1.5 py-px text-ui-xs text-muted">
            {tag}
          </span>
        )}
      </div>
      <div className="bg-code-block">
        {visible.map((row, i) => (
          <Row key={i} row={row} wordRanges={wordDiffs[i]} />
        ))}
      </div>
      {rows.length > COLLAPSE_AFTER && !expanded && (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="w-full border-t border-line bg-canvas px-3 py-1.5 text-left text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
        >
          {msg("还有 {count} 行", { count: rows.length - COLLAPSE_AFTER })}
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
