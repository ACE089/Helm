import { confirm } from "@tauri-apps/plugin-dialog";
import { useApp } from "../app-store";
import { useAppUpdate } from "../app-update";
import { bridge } from "../bridge";
import { msg, useUiLanguage } from "../locale";
import { IconArrowDown, IconCheck, IconX } from "./Icons";

async function restart() {
  const warning = msg("重启会中断正在运行的任务和终端。请先保存工作，确认重启 Helm 吗？");
  try {
    const accepted = "__TAURI_INTERNALS__" in window ? await confirm(warning, {
      title: msg("重启 Helm"), kind: "warning", okLabel: msg("立即重启"), cancelLabel: msg("取消"),
    }) : window.confirm(warning);
    if (accepted) {
      await bridge.restartAfterUpdate();
      useAppUpdate.getState().dismiss();
    }
  } catch {
    useApp.getState().showToast(msg("请手动重启 Helm 以完成更新"), "warn");
  }
}

export function AppUpdateCard() {
  useUiLanguage();
  const { phase, version, percent, checking, install, dismiss } = useAppUpdate();
  if (phase === "idle") return null;
  const installing = phase === "installing";
  const installed = phase === "installed";
  const failed = phase === "failed";
  const label = installed ? msg("立即重启") : failed ? msg("重试") : msg("更新");
  const subtitle = installed ? msg("已安装，重启后生效")
    : failed ? msg("更新失败")
    : installing ? msg("正在更新…") + (percent ? ` ${percent}%` : "")
    : msg("有新版本可用");
  return (
    <div className="sidebar-update mb-1 flex items-center gap-2 rounded-[13px] border border-line bg-surface-elevated p-2.5 shadow-[var(--raised-shadow)]">
      {installing ? (
        <span
          className="spinner !h-3.5 !w-3.5 shrink-0 !border-blue !border-t-transparent"
          aria-hidden="true"
        />
      ) : installed ? (
        <IconCheck size={16} className="shrink-0 text-ok" />
      ) : (
        <IconArrowDown size={16} className="shrink-0 text-blue" />
      )}
      <div role="status" className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-semibold text-ink" title={`Helm v${version}`}>Helm v{version}</div>
        <div className={`text-[11.5px] ${failed ? "text-danger" : "text-muted"}`}>{subtitle}</div>
      </div>
      {!installing && (
        <div className="flex shrink-0 items-center gap-1">
          <button type="button" onClick={installed ? restart : install} disabled={checking}
            className="rounded-[7px] bg-blue-soft px-2 py-1 text-ui-xs font-medium text-blue hover:bg-blue/15 disabled:opacity-50">
            {label}
          </button>
          <button type="button" onClick={dismiss} aria-label={msg("关闭")} title={msg("关闭")}
            className="grid size-5 place-items-center rounded-[6px] text-muted transition-colors hover:bg-hover hover:text-ink">
            <IconX size={13} />
          </button>
        </div>
      )}
    </div>
  );
}
