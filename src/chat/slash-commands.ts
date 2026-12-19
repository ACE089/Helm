import type { CommandInfo, SkillItem } from "../bridge/types";
import { hasCapability, isAcp, supportsCompact, supportsUsage, type HarnessId } from "../harness";
import { msg } from "../locale";

export interface SlashSuggestion {
  key: string;
  name: string;
  description: string;
  badge: string;
}

export const SCOPE_LABELS: Record<string, string> = {
  get user() {
    return msg("用户");
  },
  get project() {
    return msg("项目");
  },
  get plugin() {
    return msg("插件");
  },
};

export function slashSuggestionsFor(
  harness: HarnessId,
  commands: CommandInfo[],
  skills: SkillItem[],
  query: string,
  hasSession: boolean,
): SlashSuggestion[] {
  const acp = isAcp(harness);
  const allowSide = hasCapability(harness, "chat.side");
  const allowCompact = (!acp || hasSession) && supportsCompact(harness, commands);
  const seen = new Set<string>();
  const all: SlashSuggestion[] = [];
  function add(name: string, description: string, badge: string) {
    name = name.replace(/^\//, "");
    if (!name || seen.has(name) || (name === "btw" && !allowSide) ||
        (name === "compact" && !allowCompact)) return;
    if (acp && (/^(rewind|fork)$/i.test(name) ||
        (/^usage$/i.test(name) && (!hasSession || !supportsUsage(harness, commands))))) return;
    seen.add(name);
    all.push({ key: name, name, description, badge });
  }
  if (acp && allowCompact) add("compact", msg("压缩当前会话的上下文"), msg("命令"));
  if (allowSide) add("btw", msg("侧边聊天 · 不污染主上下文"), msg("内置"));
  if (!acp) {
    for (const skill of skills) {
      add(skill.slug, skill.description || skill.name, SCOPE_LABELS[skill.scope] ?? skill.scope);
    }
  }
  for (const cmd of commands) {
    add(cmd.name, cmd.description || cmd.argumentHint || "", cmd.kind === "skill" ? msg("技能") : msg("命令"));
  }

  const q = query.trim().toLowerCase();
  if (!q) return all;
  return all.filter(item => item.name.toLowerCase().includes(q) || item.description.toLowerCase().includes(q))
    .sort((a, b) => Number(b.name.toLowerCase().startsWith(q)) - Number(a.name.toLowerCase().startsWith(q)));
}
