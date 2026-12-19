import type { TerminalGitContext } from "../bridge/types";
import { msg } from "../locale";

export interface GitChoice {
  value: string;
  detail: string;
  kind: "command" | "flag" | "branch" | "remote" | "revision";
}

function getCommands(): Record<string, string> {
  return {
    status: msg("查看工作区状态"), add: msg("暂存文件"), commit: msg("提交改动"),
    push: msg("推送到远端"), pull: msg("拉取并整合更新"), fetch: msg("获取远端更新"),
    checkout: msg("切换分支或恢复文件"), switch: msg("切换分支"), branch: msg("管理分支"),
    diff: msg("比较改动"), log: msg("查看提交历史"), reset: msg("重置提交或暂存区"),
    restore: msg("恢复文件"), rebase: msg("变基"), revert: msg("撤销指定提交"),
    merge: msg("合并分支"), stash: msg("暂存工作区改动"), "cherry-pick": msg("应用指定提交"),
    show: msg("查看对象详情"), remote: msg("管理远端"), tag: msg("管理标签"),
    clone: msg("克隆仓库"), init: msg("初始化仓库"), worktree: msg("管理工作树"),
    config: msg("管理配置"), clean: msg("清理未跟踪文件"), rm: msg("移除文件"), mv: msg("移动文件"),
    blame: msg("查看逐行修改记录"), reflog: msg("查看引用变更"), bisect: msg("二分定位提交"),
    grep: msg("搜索仓库"), apply: msg("应用补丁"), prune: msg("清理不可达对象"),
  };
}

function getFlags(): Record<string, Record<string, string>> {
  return {
    reset: {
      "--soft": msg("保留暂存区和工作区"), "--mixed": msg("重置暂存区，保留工作区"),
      "--hard": msg("丢弃已跟踪文件的本地改动"), "--keep": msg("保留本地改动"), "--merge": msg("合并式重置"),
    },
    push: {
      "-u": msg("设置上游分支"), "--set-upstream": msg("设置上游分支"), "--dry-run": msg("预览推送"),
      "--force-with-lease": msg("检查远端状态后强制推送"), "--tags": msg("推送标签"),
    },
    fetch: { "--all": msg("获取所有远端"), "--prune": msg("清理失效的远端分支"), "--tags": msg("获取标签"), "--dry-run": msg("预览更新") },
    branch: { "-a": msg("列出所有分支"), "-r": msg("列出远端分支"), "-d": msg("删除已合并分支"), "-m": msg("重命名分支") },
    status: { "--short": msg("精简显示"), "--branch": msg("显示分支信息") },
    add: { "--all": msg("暂存所有改动"), "--patch": msg("逐块暂存"), "--update": msg("暂存已跟踪文件") },
    merge: { "--no-ff": msg("创建合并提交"), "--squash": msg("合并为一组改动"), "--abort": msg("中止合并"), "--continue": msg("继续合并") },
    rebase: { "--interactive": msg("交互式变基"), "--abort": msg("中止变基"), "--continue": msg("继续变基"), "--skip": msg("跳过本次提交") },
    pull: { "--rebase": msg("变基整合"), "--ff-only": msg("仅允许快进") },
    checkout: { "-b": msg("新建并切换分支"), "--detach": msg("分离 HEAD") },
    switch: { "-c": msg("新建并切换分支"), "--detach": msg("分离 HEAD") },
    commit: { "-m": msg("指定提交信息"), "--amend": msg("修改上一次提交"), "--no-edit": msg("沿用提交信息") },
    log: { "--oneline": msg("每条提交显示一行"), "--graph": msg("显示分支图"), "--all": msg("查看所有引用") },
    diff: { "--staged": msg("查看已暂存改动"), "--stat": msg("查看改动统计") },
  };
}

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
    const commands = getCommands();
    const extra = [...new Set(git.commands)].filter((name) => !Object.hasOwn(commands, name));
    return [
      ...Object.entries(commands).map(([value, detail]): GitChoice => ({ value, detail, kind: "command" })),
      ...names(extra, "command", "Git"),
    ];
  }
  if (args.includes("--")) return [];
  if (prefix.startsWith("-")) {
    const flags = getFlags();
    return Object.entries(flags[command] ?? {}).filter(([value]) => !args.includes(value))
      .map(([value, detail]) => ({ value, detail, kind: "flag" }));
  }

  const positional = args.filter((arg) => !arg.startsWith("-"));
  const remotes = () => names(git.remotes, "remote", msg("远端"));
  if (Object.hasOwn(subcommands, command)) {
    if (!positional.length) return names(subcommands[command], "command", command);
    if (command === "remote" && positional.length === 1 && positional[0] !== "add") return remotes();
    return [];
  }
  const local = () => names(git.branches, "branch", msg("本地分支"));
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
  if (command === "tag" && args.includes("-d")) return names(git.tags, "revision", msg("标签"));
  if (!["reset", "checkout", "switch", "merge", "rebase", "log", "diff", "show", "revert", "cherry-pick"].includes(command)) return [];

  if (command === "switch" && !args.includes("--detach")) return local();
  const refs = [
    ...local(),
    ...names(git.remoteBranches, "branch", msg("远端分支")),
    ...names(git.tags, "revision", msg("标签")),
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
