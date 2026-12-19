import { bridge } from "../bridge";
import { useApp, type TabState } from "../app-store";
import { msg } from "../locale";
import { IconAlertCircle } from "./Icons";

export function AuthCard({ tab, custom }: { tab: TabState; custom?: boolean }) {
  const guardEnabled = useApp((state) => state.guardEnabled === true);
  const checkAuth = useApp((state) => state.checkAuth);
  const refreshProvider = useApp((state) => state.refreshProvider);
  const { openProvider } = useApp.getState();

  if (custom) {
    return (
      <div className="popover-panel mb-2.5 flex items-center justify-between gap-4 rounded-[14px] p-4">
        <div className="flex items-start gap-2.5">
          <IconAlertCircle size={17} className="mt-0.5 text-warn" />
          <div className="flex flex-col gap-0.5">
            <div className="text-[14px] font-medium text-ink">{msg("自配置模型认证失败")}</div>
            <div className="text-[13px] text-muted">{msg("请检查该配置的 API Key 与 Base URL。")}</div>
          </div>
        </div>
        <div className="flex shrink-0 gap-2">
          <button
            type="button"
            onClick={() => openProvider()}
            className="whitespace-nowrap rounded-[9px] border border-line bg-surface-2 px-3 py-1.5 text-[13px] font-medium text-ink transition-colors hover:bg-hover"
          >
            {msg("打开模型来源")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="popover-panel mb-2.5 flex items-center justify-between gap-4 rounded-[14px] p-4">
      <div className="flex items-start gap-2.5">
        <IconAlertCircle size={17} className="mt-0.5 text-warn" />
        <div className="flex flex-col gap-0.5">
          <div className="text-[14px] font-medium text-ink">{msg("尚未登录 Claude 账号")}</div>
          <div className="text-[13px] text-muted">{msg("登录完成后，点击「重新检查」，再重新发送刚才的消息。")}</div>
        </div>
      </div>
      <div className="flex shrink-0 gap-2">
        <button
          type="button"
          onClick={() => {
            void checkAuth(tab.cwd);
            void refreshProvider();
          }}
          className="whitespace-nowrap rounded-[9px] border border-line bg-surface-2 px-3 py-1.5 text-[13px] font-medium text-ink transition-colors hover:bg-hover"
        >
          {msg("重新检查")}
        </button>
        <button
          type="button"
          onClick={() => void bridge.claudeLoginTerminal(tab.cwd).catch((error: { message?: string }) => {
            useApp.getState().showToast(error.message ?? String(error), "warn");
          })}
          className="whitespace-nowrap rounded-[9px] bg-accent px-3 py-1.5 text-[13px] font-medium text-accent-ink transition-opacity hover:opacity-90"
        >
          {guardEnabled ? msg("在终端中登录（经 Guard）") : msg("在终端中登录")}
        </button>
      </div>
    </div>
  );
}
