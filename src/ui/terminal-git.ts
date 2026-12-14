import type { TerminalGitContext } from "../bridge/types";

export interface GitChoice {
  value: string;
  detail: string;
  kind: "command" | "flag" | "branch" | "remote" | "revision";
}

const commands = {
  status: "查看工作区状态", add: "暂存文件", commit: "提交改动",
  push: "推送到远端", pull: "拉取并整合更新", fetch: "获取远端更新",
  checkout: "切换分支或恢复文件", switch: "切换分支", branch: "管理分支",
  diff: "比较改动", log: "查看提交历史", reset: "重置提交或暂存区",
  restore: "恢复文件", rebase: "变基", revert: "撤销指定提交",
  merge: "合并分支", stash: "暂存工作区改动", "cherry-pick": "应用指定提交",
  show: "查看对象详情", remote: "管理远端", tag: "管理标签",
  clone: "克隆仓库", init: "初始化仓库", worktree: "管理工作树",
  config: "管理配置", clean: "清理未跟踪文件", rm: "移除文件", mv: "移动文件",
  blame: "查看逐行修改记录", reflog: "查看引用变更", bisect: "二分定位提交",
  grep: "搜索仓库", apply: "应用补丁", prune: "清理不可达对象",
};

const flags: Record<string, Record<string, string>> = {
  reset: {
    "--soft": "保留暂存区和工作区", "--mixed": "重置暂存区，保留工作区",
    "--hard": "丢弃已跟踪文件的本地改动", "--keep": "保留本地改动", "--merge": "合并式重置",
  },
  push: {
    "-u": "设置上游分支", "--set-upstream": "设置上游分支", "--dry-run": "预览推送",
    "--force-with-lease": "检查远端状态后强制推送", "--tags": "推送标签",
  },
  fetch: { "--all": "获取所有远端", "--prune": "清理失效的远端分支", "--tags": "获取标签", "--dry-run": "预览更新" },
  branch: { "-a": "列出所有分支", "-r": "列出远端分支", "-d": "删除已合并分支", "-m": "重命名分支" },
  status: { "--short": "精简显示", "--branch": "显示分支信息" },
  add: { "--all": "暂存所有改动", "--patch": "逐块暂存", "--update": "暂存已跟踪文件" },
  merge: { "--no-ff": "创建合并提交", "--squash": "合并为一组改动", "--abort": "中止合并", "--continue": "继续合并" },
  rebase: { "--interactive": "交互式变基", "--abort": "中止变基", "--continue": "继续变基", "--skip": "跳过本次提交" },
  pull: { "--rebase": "变基整合", "--ff-only": "仅允许快进" },
  checkout: { "-b": "新建并切换分支", "--detach": "分离 HEAD" },
  switch: { "-c": "新建并切换分支", "--detach": "分离 HEAD" },
  commit: { "-m": "指定提交信息", "--amend": "修改上一次提交", "--no-edit": "沿用提交信息" },
  log: { "--oneline": "每条提交显示一行", "--graph": "显示分支图", "--all": "查看所有引用" },
  diff: { "--staged": "查看已暂存改动", "--stat": "查看改动统计" },
};

const subcommands: Record<string, string[]> = {
  remote: ["add", "remove", "rename", "show", "get-url", "set-url", "prune", "update", "set-head", "set-branches"],
  stash: ["push", "pop", "list", "apply", "show", "drop", "branch", "clear"],
  worktree: ["add", "list", "remove", "move", "prune", "repair", "lock", "unlock"],
  submodule: ["add", "init", "update", "status", "sync", "foreach", "deinit"],
  bisect: ["start", "good", "bad", "reset", "log", "run"],
};

// Only offer literal shell words. Git refs can legally contain shell operators,
// quotes and substitutions, which must never be copied into the input line.
const safeName = /^[\p{L}\p{N}_@][\p{L}\p{N}\p{M}_.@/+\-]*$/u;

function names(values: string[], kind: GitChoice["kind"], detail: string): GitChoice[] {
  return values.filter((value) => safeName.test(value)).map((value) => ({ value, kind, detail }));
}

function choices(command: string, args: string[], prefix: string, git: TerminalGitContext): GitChoice[] {
  if (!command) {
    const extra = [...new Set(git.commands)].filter((name) => !Object.hasOwn(commands, name));
    return [
      ...Object.entries(commands).map(([value, detail]): GitChoice => ({ value, detail, kind: "command" })),
      ...names(extra, "command", "Git"),
    ];
  }
  if (args.includes("--")) return [];
  if (prefix.startsWith("-")) {
    return Object.entries(flags[command] ?? {}).filter(([value]) => !args.includes(value))
      .map(([value, detail]) => ({ value, detail, kind: "flag" }));
  }

  const positional = args.filter((arg) => !arg.startsWith("-"));
  const remotes = () => names(git.remotes, "remote", "远端");
  if (Object.hasOwn(subcommands, command)) {
    if (!positional.length) return names(subcommands[command], "command", command);
    if (command === "remote" && positional.length === 1 && positional[0] !== "add") return remotes();
    return [];
  }
  const local = () => names(git.branches, "branch", "本地分支");
  if (["push", "pull", "fetch"].includes(command)) {
    if (args.includes("--all") || args.includes("--multiple")) return [];
    if (!positional.length) return remotes();
    if (positional.length !== 1 || !git.remotes.includes(positional[0])) return [];
    if (command === "push" && !args.includes("--delete") && !args.includes("-d")) return local();
    const start = positional[0] + "/";
    return names(git.remoteBranches.filter((ref) => ref.startsWith(start))
      .map((ref) => ref.slice(start.length)), "branch", positional[0]);
  }
  if (positional.length || args.some((arg) => ["-b", "-B", "-c", "-C"].includes(arg))) return [];
  if (command === "branch" && (args.includes("-d") || args.includes("-D"))) return local();
  if (command === "tag" && args.includes("-d")) return names(git.tags, "revision", "标签");
  if (!["reset", "checkout", "switch", "merge", "rebase", "log", "diff", "show", "revert", "cherry-pick"].includes(command)) return [];

  if (command === "switch" && !args.includes("--detach")) return local();
  const refs = [
    ...local(),
    ...names(git.remoteBranches, "branch", "远端分支"),
    ...names(git.tags, "revision", "标签"),
  ];
  const head = git.ancestors.map((detail, i): GitChoice => ({
    value: i ? `HEAD~${i}` : "HEAD", detail, kind: "revision",
  }));
  return command === "reset" ? [...head, ...refs] : [...refs, ...head];
}

export function gitCompletions(line: string, git: TerminalGitContext) {
  if (!/^git +[\p{L}\p{N}\p{M}_@./+~ -]*$/u.test(line)) return null;
  const words = line.split(/ +/);
  const prefix = words.pop()!;
  const items = choices(words[1], words.slice(2), prefix, git);
  // Keep ordinary Enter when the user has already typed a complete word.
  if (items.some(({ value }) => value === prefix)) return null;
  const lower = prefix.toLowerCase();
  const matches = items.filter(({ value }) => value.toLowerCase().startsWith(lower));
  return matches.length ? { prefix, items: matches.slice(0, 100) } : null;
}

// Replace just the differing suffix (e.g. h -> HEAD), without a trailing newline.
export function completionInput(prefix: string, value: string) {
  let common = 0;
  while (common < prefix.length && prefix[common] === value[common]) common++;
  return "\x7f".repeat(Array.from(prefix.slice(common)).length) + value.slice(common);
}
