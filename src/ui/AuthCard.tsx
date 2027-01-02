import { bridge } from "../bridge";
import { useApp, type TabState } from "../app-store";
import { msg } from "../locale";
import { Alert } from "./Alert";

export function AuthCard({ tab, custom }: { tab: TabState; custom?: boolean }) {
  const guardEnabled = useApp((state) => state.guardEnabled === true);
  const checkAuth = useApp((state) => state.checkAuth);
  const refreshProvider = useApp((state) => state.refreshProvider);
  const { openProvider } = useApp.getState();

  if (custom) {
    return (
      <Alert
        variant="card"
        tone="warn"
        role="alert"
        className="mb-2.5"
        title={msg("自配置模型认证失败")}
        actions={
          <button
            type="button"
            onClick={() => openProvider()}
            className="helm-alert-btn"
          >
            {msg("打开模型来源")}
          </button>
        }
      >
        {msg("请检查该配置的 API Key 与 Base URL。")}
      </Alert>
    );
  }

  return (
    <Alert
      variant="card"
      tone="warn"
      role="status"
      className="mb-2.5"
      title={msg("尚未登录 Claude 账号")}
      actions={
        <>
          <button
            type="button"
            onClick={() => {
              void checkAuth(tab.cwd);
              void refreshProvider();
            }}
            className="helm-alert-btn"
          >
            {msg("重新检查")}
          </button>
          <button
            type="button"
            onClick={() => void bridge.claudeLoginTerminal(tab.cwd).catch((error: { message?: string }) => {
              useApp.getState().showToast(error.message ?? String(error), "warn");
            })}
            className="helm-alert-btn helm-alert-btn-primary"
          >
            {guardEnabled ? msg("在终端中登录（经 Guard）") : msg("在终端中登录")}
          </button>
        </>
      }
    >
      {msg("登录完成后，点击「重新检查」，再重新发送刚才的消息。")}
    </Alert>
  );
}
