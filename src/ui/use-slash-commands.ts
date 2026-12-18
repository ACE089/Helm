import { useEffect, useState } from "react";
import type { TabState } from "../app-store";
import { bridge, type CommandInfo } from "../bridge";
import { isAcp, type HarnessId } from "../harness";

const empty: CommandInfo[] = [];
let recent: { key: string; until: number; request: Promise<CommandInfo[]> } | undefined;

// Reuse concurrent probes and quick successive new chats without persisting project commands.
function discover(key: string, harness: HarnessId, cwd: string) {
  if (recent?.key === key && recent.until > Date.now()) return recent.request;
  const request = bridge.listSlashCommands(harness, cwd).catch(() => {
    if (recent?.request === request) recent = undefined;
    return empty;
  });
  recent = { key, until: Date.now() + 60_000, request };
  return request;
}

export function useSlashCommands(
  tab: TabState,
  enabled: boolean,
  guardEnabled: boolean | null,
  appliedAt: number | null | undefined,
) {
  const { harness, cwd, chat } = tab;
  const live = isAcp(harness) ? chat.acp?.commands : chat.init?.commands;
  const supported = harness === "claude" || harness === "codex" || harness === "antigravity";
  const key = JSON.stringify([harness, cwd, ...(harness === "claude" ? [guardEnabled, appliedAt] : [])]);
  const [snapshot, setSnapshot] = useState<{ key: string; commands: CommandInfo[] }>();
  const preload = enabled && supported && !!cwd && !tab.live && !chat.sessionId && !live?.length;
  useEffect(() => {
    if (!preload) return;
    let disposed = false;
    void discover(key, harness, cwd).then(commands => {
      if (!disposed) setSnapshot({ key, commands });
    });
    return () => { disposed = true; };
  }, [preload, key, harness, cwd, tab.id]);

  if (live?.length || chat.sessionId) return live ?? empty;
  return enabled && snapshot?.key === key ? snapshot.commands : empty;
}
