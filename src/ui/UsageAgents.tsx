import { useState } from "react";
import { msg, useUiLanguage } from "../locale";
import type { UsageBreakdownItem, UsageDimension, UsageFilter } from "../usage";
import { formatUsd } from "../usage-pricing";
import { HarnessIcon } from "./Icons";
import { formatShortCount } from "./UsageChart";

function dimLabel(dimension: UsageDimension): string {
  switch (dimension) {
    case "model": return msg("模型");
    case "project": return msg("项目");
    case "agent": return msg("智能体");
    case "type": return msg("类型");
  }
}

function colorVar(index: number): string {
  return `var(--u-c${Math.min(index, 5)})`;
}

function pctLabel(share: number): string {
  const v = share * 100;
  if (v === 0) return "0%";
  if (v < 1) return "<1%";
  return v >= 10 ? `${Math.round(v)}%` : `${v.toFixed(1)}%`;
}

export function UsageAgents({
  dimension,
  items,
  filter,
  onSelect,
}: {
  dimension: UsageDimension;
  items: UsageBreakdownItem[];
  filter: UsageFilter;
  onSelect: (next: UsageFilter) => void;
}) {
  const lang = useUiLanguage();
  const [hover, setHover] = useState<string | null>(null);
  const activeKey = filter?.dim === dimension ? filter.value : null;

  if (items.length === 0) {
    return <p className="u-none">{msg("所选范围内没有记录")}</p>;
  }

  return (
    <div className="u-dist-body">
      <div className="u-prop-bar" aria-hidden="true">
        {items.map((item, i) => {
          const width = Math.max(0.8, item.share * 100);
          const dimmed = (hover && hover !== item.key) || (activeKey && activeKey !== item.key);
          return (
            <span
              key={item.key}
              className="u-prop-seg"
              style={{
                width: `${width}%`,
                background: colorVar(i),
                opacity: dimmed ? 0.28 : 1,
              }}
              onPointerEnter={() => setHover(item.key)}
              onPointerLeave={() => setHover(null)}
            />
          );
        })}
      </div>

      <div className="u-table-head" aria-hidden="true">
        <span>{dimLabel(dimension)}</span>
        <span className="u-col-num">{msg("Token")}</span>
        <span className="u-col-num">{msg("费用")}</span>
        <span className="u-col-pct">{msg("占比")}</span>
      </div>

      <ul className="u-dist-list" role="listbox" aria-label={msg("按{dimension}分布，点击可筛选看板", { dimension: dimLabel(dimension) })}>
        {items.map((item, i) => {
          const isSelected = activeKey === item.key;
          const isHover = hover === item.key;
          const isUnpriced = item.costUsd <= 0 && item.unpricedTokens > 0;
          const costText = item.costUsd > 0 ? formatUsd(item.costUsd) : isUnpriced ? msg("无价格") : "—";
          return (
            <li key={item.key}>
              <button
                type="button"
                role="option"
                aria-selected={isSelected}
                className={`u-dist-row ${isSelected ? "is-selected" : ""} ${isHover ? "is-hover" : ""}`}
                title={
                  item.requests > 0
                    ? msg("{label} · {tokens} Token · {requests} 次请求", {
                        label: item.label,
                        tokens: item.tokens.toLocaleString(lang),
                        requests: item.requests.toLocaleString(lang),
                      })
                    : msg("{label} · {tokens} Token", {
                        label: item.label,
                        tokens: item.tokens.toLocaleString(lang),
                      })
                }
                onClick={() =>
                  onSelect(isSelected ? null : { dim: dimension, value: item.key })
                }
                onPointerEnter={() => setHover(item.key)}
                onPointerLeave={() => setHover(null)}
                onFocus={() => setHover(item.key)}
                onBlur={() => setHover(null)}
              >
                <span className="u-dist-name-cell">
                  <i className="u-swatch-sq" style={{ background: colorVar(i) }} />
                  {item.agent && <HarnessIcon id={item.agent} size={14} />}
                  <span className={`u-dist-name ${dimension === "model" ? "is-mono" : ""}`}>
                    {item.label}
                  </span>
                </span>
                <span className="u-col-num u-dist-tok">{formatShortCount(item.tokens)}</span>
                <span className={`u-col-num u-dist-cost ${isUnpriced ? "is-unpriced" : ""}`}>
                  {costText}
                </span>
                <span className="u-col-pct u-dist-pct">{pctLabel(item.share)}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
