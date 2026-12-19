import { localizeBackendMessage } from "./bridge/localize";
import type { PluginInfo, PluginRequest } from "./bridge/types";
import { isPluginId } from "./harness";
import { msg } from "./locale";

export function pluginProblem(row: PluginInfo) {
  return row.status === "reapprove" || row.status === "incompatible" || row.status === "error" || row.status === "missing";
}

export function pluginMessage(row: PluginInfo) {
  if (row.status === "incompatible") {
    if (row.message.includes("更新")) return localizeBackendMessage(row.message);
    return row.message
      ? msg("接口不兼容，请更新插件。{detail}", { detail: localizeBackendMessage(row.message) })
      : msg("接口不兼容，请更新插件。");
  }
  if (row.status === "checking") return msg("正在检测插件");
  if (row.message) return localizeBackendMessage(row.message);
  switch (row.status) {
    case "disabled": return msg("尚未启用");
    case "reapprove": return msg("启动命令变更，请重新确认");
    case "ready": return msg("可用");
    case "missing": return msg("找不到插件或 CLI");
    case "error": return msg("插件启动失败");
  }
}

// The list is cheap and static. Only trusted entries run, independently, with
// bounded concurrency. A stale probe cannot revive a disabled/removed plugin.
export function pluginController(
  invoke: (request: PluginRequest) => Promise<PluginInfo[]>,
  publish: (rows: PluginInfo[]) => void,
  warn: (message: string) => void,
) {
  let current: PluginInfo[] = [];
  let generation = 0;
  let pending = Promise.resolve();

  async function refresh(request: PluginRequest) {
    const rows = await invoke(request);
    const token = ++generation;
    const old = new Map(current.map(row => [row.id, row]));
    current = rows.filter(row => isPluginId(row.id)).map(row => {
      if (!row.enabled || (row.status !== "ready" && request.action !== "list")) return row;
      const saved = old.get(row.id);
      if (request.action !== "list" && request.id !== row.id && saved?.enabled &&
          saved.status !== "checking" && saved.root === row.root && saved.version === row.version &&
          saved.apiVersion === row.apiVersion) return saved;
      return { ...row, status: "checking" };
    });
    publish(current);
    const report = (row: PluginInfo) => {
      if (pluginProblem(row) && (old.get(row.id)?.status !== row.status || request.id === row.id))
        warn(row.name + " · " + pluginMessage(row));
    };
    current.forEach(report);
    const queue = current.filter(row => row.status === "checking");
    const worker = async () => {
      while (queue.length && generation === token) {
        const row = queue.shift()!;
        let result: PluginInfo;
        try {
          const response = await invoke({ action: "probe", id: row.id });
          const match = response.find(item => item.id === row.id);
          if (!match) throw new Error(msg("未找到插件，请重新检测"));
          result = match;
        } catch (error) {
          result = { ...row, status: "error", message: String(error) };
        }
        if (generation !== token) return;
        current = current.map(item => item.id === row.id ? result : item);
        publish(current);
        report(result);
      }
    };
    void Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker));
  }
  return (request: PluginRequest = { action: "list" }) => {
    const result = pending.then(() => refresh(request));
    pending = result.catch(() => {});
    return result;
  };
}
