import type { PluginInfo, PluginRequest } from "./bridge/types";
import { isPluginId } from "./harness";

export function pluginProblem(row: PluginInfo) {
  return row.status === "reapprove" || row.status === "incompatible" || row.status === "error" || row.status === "missing";
}

export function pluginMessage(row: PluginInfo) {
  if (row.status === "incompatible") return row.message.includes("更新") ? row.message : "接口不兼容，请更新插件。" + row.message;
  if (row.status === "checking") return "正在检测插件";
  return row.message || ({ disabled: "尚未启用", reapprove: "启动命令变更，请重新确认", ready: "可用", missing: "找不到插件或 CLI", error: "插件启动失败" })[row.status];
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
          if (!match) throw new Error("未找到插件，请重新检测");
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
