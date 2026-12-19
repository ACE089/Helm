import { bridge } from "../bridge";
import type { GuardStatus } from "../bridge/types";
import { useApp } from "../app-store";
import { useNow } from "./use-now";
import { msg } from "../locale";

export function useLeaseRemaining(guard: GuardStatus | null, enabled: boolean): number {
  const now = useNow(enabled && guard?.gateOpen ? 1000 : null);
  const receivedAt = useApp((state) => state.guardReceivedAt);
  if (!enabled || !guard) return 0;
  return Math.max(0, guard.leaseRemainingSec - Math.floor((now - receivedAt) / 1000));
}

export function GuardPill({ guard, leaseRemaining }: { guard: GuardStatus | null; leaseRemaining: number }) {
  if (!guard) {
    return (
      <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 px-1.5 py-0.5 font-mono text-code-sm text-muted">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-subtle" />
        <span className="truncate">{msg("检查 ClaudeGuard…")}</span>
      </span>
    );
  }
  if (!guard.reachable) {
    const installed = guard.gateCode !== "guard_not_installed";
    const known = guard.gateCode === "guard_not_installed" || guard.gateCode === "guard_not_running" || guard.gateCode === "guard_rejected";
    return (
      <span
        className="inline-flex min-w-0 max-w-full items-center gap-2 px-1.5 py-0.5 font-mono text-code-sm text-muted"
        title={guard.reason ?? undefined}
      >
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-subtle" />
        <span className="truncate">{known ? guard.reason : msg("ClaudeGuard 未运行")}</span>
        {installed && (
          <button
            type="button"
            onClick={() => void bridge.openGuardApp().catch((error: { message?: string }) => {
              useApp.getState().showToast(error.message ?? String(error), "warn");
            })}
            className="shrink-0 rounded-md border border-line bg-surface px-2 py-0.5 font-sans text-ui-xs font-medium text-ink transition-colors hover:bg-hover"
          >
            {msg("打开 ClaudeGuard")}
          </button>
        )}
      </span>
    );
  }
  if (guard.gateOpen && !guard.canLaunch) {
    const cliMissing = guard.gateCode === "cli_missing";
    return (
      <span
        className="inline-flex min-w-0 max-w-full items-center gap-2 rounded-full bg-warn-soft px-2.5 py-0.5 font-mono text-code-sm text-warn"
        title={guard.reason ?? undefined}
      >
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" />
        <span className="truncate">{guard.reason ?? msg("暂不可启动")}</span>
        {cliMissing && (
          <button
            type="button"
            onClick={() => useApp.getState().setSettingsOpen(true, "claude")}
            className="shrink-0 rounded-md border border-line bg-surface px-2 py-0.5 font-sans text-ui-xs font-medium text-ink transition-colors hover:bg-hover"
          >
            {msg("打开 Claude 设置")}
          </button>
        )}
      </span>
    );
  }
  if (!guard.gateOpen) {
    return (
      <span
        className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full bg-danger-soft px-2.5 py-0.5 font-mono text-code-sm text-danger"
        title={guard.reason ?? undefined}
      >
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger" />
        <span className="truncate">
          {guard.reason ? msg("闸门关闭 · {reason}", { reason: guard.reason }) : msg("闸门关闭")}
        </span>
      </span>
    );
  }
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 px-1.5 py-0.5 font-mono text-code-sm text-ok">
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ok" />
      <span className="truncate">
        {msg("已放行 · {country} · {seconds}s", { country: guard.exitCountry ?? "--", seconds: leaseRemaining })}
      </span>
    </span>
  );
}

export function LeaseLine({ guard, leaseRemaining }: { guard: GuardStatus | null; leaseRemaining: number }) {
  const duration = guard?.leaseDurationSec || 1;
  const percent = guard?.gateOpen ? Math.min(100, (leaseRemaining / duration) * 100) : 0;
  return (
    <div className="absolute inset-x-0 bottom-0 h-[1.5px] bg-transparent">
      <div className="h-full bg-ok/75 transition-[width] duration-1000 ease-linear" style={{ width: `${percent}%` }} />
    </div>
  );
}
