import { useApp } from "../app-store";
import { selectWriteOverlaps, writeOverlapSessionId } from "../chat/write-overlap";
import { msg } from "../locale";
import { IconAlertCircle } from "./Icons";

export function WriteOverlapHint({ tabId, threadId, cwd }: { tabId: string; threadId?: string; cwd: string }) {
  const overlap = useApp(state => selectWriteOverlaps(state).get(writeOverlapSessionId(tabId, threadId)));
  if (!overlap) return null;
  const displayPath = (path: string) => path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path;
  const title = [
    msg("与 {count} 个活跃会话修改了相同文件", { count: overlap.peers.length }),
    ...overlap.peers.map(peer => peer.title),
    ...overlap.paths.map(displayPath),
  ].join("\n");
  return (
    <div role="status" title={title} className="flex min-w-0 items-center gap-1.5 px-1 py-1 text-[11.5px] text-warn">
      <IconAlertCircle size={13} className="shrink-0" />
      <span className="shrink-0">{msg("与其他会话修改了相同文件")}</span>
      <span className="truncate font-mono">{overlap.paths.map(displayPath).join(", ")}</span>
    </div>
  );
}
