import type { PluginInfo } from "../bridge/types";
import { isPluginId, type BuiltinHarnessId, type HarnessId } from "../harness";
import { pluginProblem } from "../plugins";
import { compileMascotPack, loadMascotPack } from "./pack";
import { cat } from "./packs/cat";
import { clawd } from "./packs/clawd";
import { dragon } from "./packs/dragon";
import { kimi } from "./packs/kimi";
import { opencode } from "./packs/opencode";
import { pi } from "./packs/pi";
import type { MascotPack, MascotPackSource } from "./types";

export const BUILTIN_MASCOTS: Record<BuiltinHarnessId, MascotPackSource> = {
  claude: clawd,
  codex: dragon,
  antigravity: cat,
  pi,
  opencode,
  kimi,
};

const builtins = new Map<string, MascotPack>();
const plugins = new Map<string, { raw: string; result: ReturnType<typeof loadMascotPack> }>();

export function pluginMascot(row: Pick<PluginInfo, "id" | "mascot">): ReturnType<typeof loadMascotPack> | null {
  if (row.mascot === undefined || row.mascot === null) return null;
  const raw = JSON.stringify(row.mascot);
  const cached = plugins.get(row.id);
  if (cached?.raw === raw) return cached.result;
  const result = loadMascotPack(row.mascot);
  plugins.set(row.id, { raw, result });
  return result;
}

export function mascotFor(harness: HarnessId, rows: readonly PluginInfo[]): MascotPack | null {
  if (isPluginId(harness)) {
    const row = rows.find(item => item.id === harness);
    return row?.enabled && !pluginProblem(row) ? pluginMascot(row)?.pack ?? null : null;
  }
  let pack = builtins.get(harness);
  if (!pack) builtins.set(harness, (pack = compileMascotPack(BUILTIN_MASCOTS[harness])));
  return pack;
}
