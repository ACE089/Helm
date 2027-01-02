import { useState } from "react";
import { useApp } from "../app-store";
import { bridge, type PluginInfo, type PluginRequest } from "../bridge";
import { type BuiltinHarnessId, BUILTINS, capabilityLabels, hasCapability } from "../harness";
import { msg } from "../locale";
import { pluginMessage, pluginProblem } from "../plugins";
import { pluginMascot } from "../mascot/registry";
import { Alert } from "./Alert";
import { HarnessIcon, IconRefresh } from "./Icons";

const button = "rounded-lg border border-line px-3 py-1.5 text-ui-sm text-ink hover:bg-hover disabled:opacity-50";
const primary = "rounded-lg bg-blue px-3 py-1.5 text-ui-sm text-white hover:opacity-90 disabled:opacity-50";
const field = "min-w-0 rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-ui-sm text-ink focus:border-blue";
function statusLabel(status: PluginInfo["status"]): string {
  switch (status) {
    case "ready": return msg("可用");
    case "disabled": return msg("未启用");
    case "reapprove": return msg("待重新确认");
    case "checking": return msg("检测中");
    case "incompatible": return msg("需要更新");
    case "missing": return msg("缺少文件");
    case "error": return msg("无法运行");
  }
}

type Run = (request: PluginRequest) => Promise<boolean>;

function PluginRow({ row, run }: { row: PluginInfo; run: Run }) {
  const [confirm, setConfirm] = useState<"enable" | "remove" | "update" | null>(null);
  const [values, setValues] = useState(row.values);
  const updateInfo = useApp(state => state.harnessUpdates?.[row.id]);
  const updateChecking = useApp(state => state.harnessUpdateChecking === true);
  const updating = useApp(state => state.harnessUpdating?.[row.id] === true);
  const updateProgress = useApp(state => state.harnessUpdateProgress?.[row.id]);
  const updateResult = useApp(state => state.harnessUpdateResults?.[row.id]);
  const { id, runtime } = row;
  const git = row.source.startsWith("https://");
  const problem = pluginProblem(row);
  const command = runtime && [runtime.command, ...runtime.args].map(s => /\s/.test(s) ? JSON.stringify(s) : s).join(" ");
  const capabilities = Object.entries(capabilityLabels).filter(([key]) =>
    hasCapability(id, key as keyof typeof capabilityLabels));
  const supportsUpdates = row.status === "ready" && hasCapability(id, "updates");
  const mascot = row.enabled ? pluginMascot(row) : null;
  const mascotError = row.mascotError ?? mascot?.error;
  const hasAvailableUpdate = Boolean(supportsUpdates && updateInfo?.updateAvailable && updateInfo.latestVersion);
  const canAutoUpdate = hasAvailableUpdate && updateInfo?.canUpdate !== false;
  const updateFailed = Boolean(updateResult && !updateResult.success);
  const openRelease = (url: string) => {
    if (!url) return;
    void bridge.openExternal(url).catch((err: { message?: string }) =>
      useApp.getState().showToast(err?.message ?? String(err), "warn"));
  };
  return (
    <article className="helm-card space-y-3 p-4">
      <div className="flex items-center gap-2">
        <HarnessIcon id={id} size={16} />
        <h4 className="setting-label min-w-0 truncate text-ink" title={row.name}>{row.name}</h4>
        <span className="truncate text-ui-xs text-muted">{row.version}</span>
        {supportsUpdates && updateInfo?.currentVersion && (
          <span className="truncate font-mono text-ui-xs text-subtle">CLI {updateInfo.currentVersion}</span>
        )}
        <span className={'ml-auto shrink-0 text-ui-sm ' + (problem ? "text-warn" : row.status === "ready" ? "text-ok" : "text-muted")}>
          {statusLabel(row.status)}
        </span>
      </div>
      <div className="space-y-1 break-all text-ui-xs text-muted">
        <p>{id} · API {row.apiVersion || msg("未知")} · {runtime?.type === "acp" ? "ACP" : msg("适配器")}</p>
        <p>{row.source}</p>
        {command && <code className="block rounded-md bg-surface px-2 py-1.5 text-ink">{command}</code>}
      </div>
      {row.status === "disabled" && !problem && row.message && <p className="setting-note">{row.message}</p>}
      {problem && (
        <Alert variant="inline" tone="warn" compact role="alert">
          {pluginMessage(row)}{!git && row.status !== "reapprove" && " " + msg("修复本地目录后，点击「重新检测」。")}
        </Alert>
      )}
      {row.status === "ready" && <div className="flex flex-wrap gap-1.5">
        {[msg("对话"), ...capabilities.map(([, label]) => label), ...(mascot?.pack ? [msg("桌宠")] : [])].map(label =>
          <span key={label} className="rounded-md bg-hover px-2 py-0.5 text-ui-xs text-muted">{label}</span>)}
      </div>}
      {row.enabled && mascotError && <p className="break-words text-ui-xs text-warn">{msg("桌宠未加载：{error}", { error: mascotError })}</p>}
      {supportsUpdates && (hasAvailableUpdate || updating || updateFailed || updateInfo?.error) && (
        <div className="flex flex-wrap items-center gap-2 text-ui-xs">
          {updating ? (
            <span className="inline-flex items-center gap-1.5 text-blue">
              <span className="spinner !h-2.5 !w-2.5 !border-blue !border-t-transparent" aria-hidden="true" />
              <span>{updateProgress || msg("正在更新…")}</span>
            </span>
          ) : updateFailed ? (
            <span className="break-words text-danger">{updateResult?.message || msg("更新失败")}</span>
          ) : updateInfo?.error ? (
            <span className="break-words text-warn">{updateInfo.error}</span>
          ) : hasAvailableUpdate ? (
            <span className="font-mono text-blue">{msg("可更新至 {version}", { version: updateInfo?.latestVersion ?? "" })}</span>
          ) : null}
        </div>
      )}
      {!!row.settings.length && <details className="text-ui-sm text-ink">
        <summary className="cursor-pointer">{msg("插件配置")}</summary>
        <p className="setting-note py-2">{msg("配置保存在本机，下一次启动插件进程时生效。请勿填入密钥。")}</p>
        {row.settings.map(item => {
          const value = values[item.key] ?? item.default ?? "";
          const change = (next: string | boolean) => setValues(v => ({ ...v, [item.key]: next }));
          return <label key={item.key} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
            <span className="break-all">{item.label}</span>
            {item.type === "boolean" ? <input type="checkbox" checked={value === true} onChange={e => change(e.target.checked)} />
              : item.type === "select" ? <select className={field} value={String(value)} onChange={e => change(e.target.value)}>
                {!value && <option value="">{msg("请选择")}</option>}
                {item.options?.map(option => <option key={option}>{option}</option>)}
              </select> : <input autoCorrect="off" autoCapitalize="off" spellCheck={false} className={field} value={String(value)} onChange={e => change(e.target.value)} />}
          </label>;
        })}
        <button className={button + " mt-2"} onClick={() => void run({ action: "save", id, values })}>{msg("保存配置")}</button>
      </details>}
      {confirm ? (
        <Alert variant="card" tone={confirm === "remove" ? "danger" : "warn"} compact role="status">
          <div className="space-y-3">
            <p className="text-ui-sm leading-relaxed text-ink">
              {confirm === "enable" ? msg("插件会以你的本机账户运行，可访问文件、环境变量和网络。启用后每次启动 Helm 都会检测它。请确认你信任此来源及目录内的代码。")
                : confirm === "update" ? msg("将重新拉取并校验 Git 仓库。有新提交时需要重新确认信任，下载或校验失败时保留当前版本。")
                : msg("仅移除 Helm 中的插件登记和配置。源目录和 CLI 会话历史会保留。")}
            </p>
            <div className="flex justify-end gap-2">
              <button className="helm-alert-btn" onClick={() => setConfirm(null)}>{msg("取消")}</button>
              <button
                className={confirm === "remove" ? "helm-alert-btn helm-alert-btn-danger" : "helm-alert-btn helm-alert-btn-primary"}
                onClick={async () => {
                  if (await run({ action: confirm, id, ...(confirm === "enable" ? { runtime } : {}) })) setConfirm(null);
                }}
              >
                {confirm === "enable" ? msg("信任并启用") : confirm === "update" ? msg("确认更新") : msg("确认移除")}
              </button>
            </div>
          </div>
        </Alert>
      ) : <div className="flex flex-wrap items-center gap-2">
        {row.enabled
          ? <button className={button} onClick={() => void run({ action: "disable", id })}>{msg("停用")}</button>
          : (row.status === "disabled" || row.status === "reapprove") && <button className={primary} onClick={() => setConfirm("enable")}>{msg("启用")}</button>}
        {git && <button className={button} onClick={() => setConfirm("update")}>{msg("从 Git 更新")}</button>}
        {supportsUpdates && (
          <>
            {canAutoUpdate && (
              <>
                {updateFailed && !updating && updateResult?.canRetryWithoutTimeout && (
                  <button
                    type="button"
                    className="rounded-lg bg-blue-soft px-3 py-1.5 text-ui-sm font-medium text-blue hover:bg-blue/15"
                    onClick={() => void useApp.getState().runHarnessUpdate(id, { noTimeout: true })}
                  >
                    {msg("不限超时下载")}
                  </button>
                )}
                <button
                  type="button"
                  disabled={updating}
                  className="rounded-lg bg-blue-soft px-3 py-1.5 text-ui-sm font-medium text-blue hover:bg-blue/15 disabled:opacity-50"
                  onClick={() => void useApp.getState().runHarnessUpdate(id)}
                >
                  {updating ? msg("更新中…") : updateFailed ? msg("重试更新") : msg("更新运行环境")}
                </button>
              </>
            )}
            {hasAvailableUpdate && !canAutoUpdate && updateInfo?.releaseUrl && (
              <button
                type="button"
                className={button}
                onClick={() => openRelease(updateInfo.releaseUrl)}
              >
                {msg("查看发布")}
              </button>
            )}
            <button
              type="button"
              disabled={updateChecking || updating}
              className={button}
              onClick={() => void useApp.getState().checkHarnessUpdates([id], { manual: true })}
            >
              {updateChecking ? msg("检查中…") : msg("检查更新")}
            </button>
          </>
        )}
        <button className="ml-auto px-2 py-1 text-ui-sm text-muted hover:text-danger" onClick={() => setConfirm("remove")}>{msg("移除")}</button>
      </div>}
    </article>
  );
}

export function HarnessPlugins({ onBuiltin }: { onBuiltin: (id: BuiltinHarnessId) => void }) {
  const plugins = useApp(state => state.plugins);
  const [url, setUrl] = useState("");
  const [git, setGit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run: Run = async request => {
    if (busy) return false;
    setBusy(true);
    setError("");
    try {
      if (request.id && ["disable", "remove", "update"].includes(request.action)) {
        const { tabs, sideChats } = useApp.getState();
        if (Object.values(tabs).some(t => t.harness === request.id &&
          (t.live || sideChats[t.id]?.threads.some(side => side.live)))) {
          throw new Error(msg("请先结束该插件正在运行的主会话和侧边会话"));
        }
      }
      await useApp.getState().managePlugins(request);
      if (request.action === "save") useApp.getState().showToast(msg("插件配置已保存"), "info");
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return <fieldset disabled={busy} className="min-w-0 space-y-5">
    <section className="helm-card space-y-3 p-4">
      <h3 className="setting-label text-ink">{msg("导入插件")}</h3>
      <p className="setting-note">{msg("选择包含 manifest.json 的文件夹，或导入 HTTPS Git 仓库。导入后需手动启用。本地目录中的修改会直接生效，请只选择可信目录。")}</p>
      <div className="flex flex-wrap gap-2">
        <button className={primary} onClick={async () => {
          try {
            const source = await bridge.pickDirectory();
            if (source) await run({ action: "import", source });
          } catch (e) { setError(String(e)); }
        }}>{msg("选择本地文件夹")}</button>
        <button className={button} aria-expanded={git} onClick={() => setGit(!git)}>{msg("从 Git 导入")}</button>
      </div>
      {git && <form className="flex flex-wrap gap-2" onSubmit={async e => {
        e.preventDefault();
        if (await run({ action: "import", source: url.trim() })) { setUrl(""); setGit(false); }
      }}>
        <input autoCorrect="off" autoCapitalize="off" spellCheck={false} className={field + " flex-1"} type="url" required pattern="https://.+" aria-label={msg("Git 仓库地址")}
          placeholder="https://example.org/author/plugin.git" value={url} onChange={e => setUrl(e.target.value)} />
        <button className={button} type="submit">{msg("导入")}</button>
      </form>}
    </section>
    {(busy || error) && <div role="status" className="helm-sticky-bar sticky top-1 z-10 break-all rounded-lg border border-line bg-canvas p-3 text-ui-sm text-ink">{busy ? msg("正在处理…") : error}</div>}
    <div className="flex items-center justify-between">
      <h3 className="text-ink">{msg("外部插件 · {count}", { count: plugins.length })}</h3>
      <button className={button + " inline-flex items-center gap-1.5"} onClick={() => void run({ action: "list" })}>
        <IconRefresh size={13} />{msg("重新检测")}
      </button>
    </div>
    {plugins.length === 0 && <p className="setting-note">{msg("尚未导入外部插件。启用后，可在新会话中选择对应的运行环境。")}</p>}
    {plugins.map(row => <PluginRow key={JSON.stringify([row.id, row.root, row.version, row.runtime, row.values])} row={row} run={run} />)}
    <section>
      <h3 className="mb-3 text-ink">{msg("内置运行环境")}</h3>
      <div className="helm-card divide-y divide-line/70 px-4">
        {BUILTINS.map(h => <button key={h.id} className="flex w-full items-center gap-2 py-3 text-left text-ui-sm text-ink hover:text-blue"
          onClick={() => onBuiltin(h.id)}>
          <HarnessIcon id={h.id} size={15} />{h.label}<span className="ml-auto text-muted">{msg("配置 ›")}</span>
        </button>)}
      </div>
    </section>
  </fieldset>;
}
