import { useState } from "react";
import type { UsageBreakdownItem, UsageDimension, UsageFilter } from "../usage";
import { formatUsd } from "../usage-pricing";
import { HarnessIcon } from "./Icons";
import { formatShortCount } from "./UsageChart";

const DIM_LABEL: Record<UsageDimension, string> = {
  model: "模型",
  project: "项目",
  agent: "智能体",
  type: "类型",
};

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
  const [hover, setHover] = useState<string | null>(null);
  const activeKey = filter?.dim === dimension ? filter.value : null;

  if (items.length === 0) {
    return <p className="u-none">所选范围内没有记录</p>;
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
        <span>{DIM_LABEL[dimension]}</span>
        <span className="u-col-num">Token</span>
        <span className="u-col-num">费用</span>
        <span className="u-col-pct">占比</span>
      </div>

      <ul className="u-dist-list" role="listbox" aria-label={`按${DIM_LABEL[dimension]}分布，点击可筛选看板`}>
        {items.map((item, i) => {
          const isSelected = activeKey === item.key;
          const isHover = hover === item.key;
          const isUnpriced = item.costUsd <= 0 && item.unpricedTokens > 0;
          const costText = item.costUsd > 0 ? formatUsd(item.costUsd) : isUnpriced ? "无价格" : "—";
          return (
            <li key={item.key}>
              <button
                type="button"
                role="option"
                aria-selected={isSelected}
                className={`u-dist-row ${isSelected ? "is-selected" : ""} ${isHover ? "is-hover" : ""}`}
                title={`${item.label} · ${item.tokens.toLocaleString("zh-CN")} Token${item.requests > 0 ? ` · ${item.requests.toLocaleString("zh-CN")} 次请求` : ""}`}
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
