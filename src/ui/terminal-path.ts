import type { TerminalPathEntry } from "../bridge/types";

const navigation = new Set(["cd", "pushd"]);
const fileCommands = new Set([
  "ls", "open", "cat", "less", "more", "head", "tail", "du", "file", "stat",
  "vim", "vi", "nvim", "nano", "code", "cp", "mv",
]);

interface PathQuery {
  directory: string;
  prefix: string;
  rawPrefix: string;
  quote: string;
  directoriesOnly: boolean;
}

export interface PathChoice {
  kind: "folder" | "file";
  value: string;
  detail: string;
  insert: string;
  descend: string;
}

// Parse literal path arguments only. Do not evaluate shell syntax, expand
// variables, or look up paths inside unrelated commands (e.g. git commit -m).
export function pathQuery(line: string): PathQuery | null {
  const command = line.match(/^(\w+) +/)?.[1];
  if (!command) return null;
  const directoriesOnly = navigation.has(command);
  if (!directoriesOnly && !fileCommands.has(command) && command !== "git") return null;

  const words: string[] = [];
  let word = "";
  let quote = "";
  let rawStart = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === " " && !quote) {
      if (word) words.push(word);
      word = "";
      rawStart = i + 1;
    } else if ((c === "'" || c === '"') && !quote && i === rawStart) {
      quote = c;
      rawStart++;
    } else if (c === quote) {
      if (line[i + 1] !== " ") return null;
      quote = "";
    } else if (c === "\\" && quote !== "'") {
      if (++i >= line.length) return null;
      word += line[i];
    } else {
      if (!quote && /[;&|<>(){}*?[\]'"#!]/.test(c)) return null;
      if (quote !== "'" && /[$\x60]/.test(c)) return null;
      word += c;
    }
  }
  const last = words.at(-1);
  if (!words.includes("--") && last && (
    (command === "open" && ["-a", "-b"].includes(last)) ||
    (["head", "tail"].includes(command) && ["-n", "-c"].includes(last)) ||
    (command === "git" && ["-s", "--source"].includes(last))
  )) return null;
  if (directoriesOnly && words.slice(1).some((arg) => !arg.startsWith("-"))) return null;
  if (command === "git") {
    const sub = words[1];
    const afterSeparator = words.includes("--") &&
      ["checkout", "diff", "reset", "log", "show", "status"].includes(sub);
    if (sub !== "add" && sub !== "restore" && !afterSeparator) return null;
  }
  if (word.startsWith("-") || (word.startsWith("~") && (quote || !word.startsWith("~/")))) return null;
  const split = word.lastIndexOf("/") + 1;
  const prefix = word.slice(split);
  if (prefix === "." || prefix === "..") return null;
  const rawPrefix = line.slice(Math.max(rawStart, line.lastIndexOf("/") + 1));
  return { directory: word.slice(0, split), prefix, rawPrefix, quote, directoriesOnly };
}

function escapeName(name: string, quote: string) {
  if (quote === "'") return name.replaceAll("'", "'\\''");
  if (quote === '"') return name.replace(/["\\$\x60!]/g, "\\$&");
  return name.replace(/[^\p{L}\p{N}\p{M}_.@+,-]/gu, "\\$&");
}

export function pathCompletions(query: PathQuery, entries: TerminalPathEntry[]) {
  const { prefix, quote, directory } = query;
  if (!quote && entries.some(({ name }) => name === prefix)) return null;
  const items: PathChoice[] = [];
  for (const { name, isDir } of entries) {
    if (!name || /[\x00-\x1f\x7f/]/.test(name)) continue;
    const guard = !directory && name.startsWith("-") ? "./" : "";
    const escaped = guard + escapeName(name, quote);
    items.push({
      kind: isDir ? "folder" : "file",
      value: name + (isDir ? "/" : ""),
      detail: "",
      insert: escaped + quote,
      descend: escaped + "/",
    });
  }
  return items.length ? { items, prefix } : null;
}
