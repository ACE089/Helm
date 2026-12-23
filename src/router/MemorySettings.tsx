import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../app-store";
import { msg, useUiLanguage } from "../locale";
import { SettingSelect } from "../ui/SettingSelect";
import { protectedPaths, workspaces } from "./catalog";
import { resetRouterMemoryContext, setMemoryEnabled } from "./controller";
import { useRouter } from "./ledger";
import { memoryFile, readMemory, writeMemory } from "./memory";

const message = (error: unknown) => String((error as { message?: string })?.message || error);

export function MemorySettings() {
  const lang = useUiLanguage();
  const path = useRouter((s) => s.prefs.path);
  const enabled = useRouter((s) => s.prefs.memoryEnabled);
  const busy = useRouter((s) => !!s.busy);
  const projects = useApp((s) => protectedPaths(s).join("\n"));
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState<string[]>([]);
  const [file, setFile] = useState("USER.md");
  const [disk, setDisk] = useState("");
  const [text, setText] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [switching, setSwitching] = useState<string>();
  const token = useRef(0);
  const dirty = text !== disk;

  const load = useCallback(async (next: string) => {
    const mine = ++token.current;
    setLoading(true);
    setError("");
    setSaved(false);
    setSwitching(undefined);
    try {
      const [listed, content] = await Promise.all([readMemory(), readMemory(next)]);
      if (mine !== token.current) return;
      setFiles(listed.files);
      setFile(next);
      setDisk(content.text);
      setText(content.text);
    } catch (e) {
      if (mine === token.current) setError(message(e));
    } finally {
      if (mine === token.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    token.current++;
    setOpen(false);
    setFiles([]);
    setFile("USER.md");
    setDisk("");
    setText("");
    setError("");
    setSaved(false);
    setSwitching(undefined);
    setLoading(false);
  }, [path]);

  const options = useMemo(() => {
    const known = workspaces().map((w) => ({ file: memoryFile("project", w.cwd), name: w.name, cwd: w.cwd }));
    const duplicated = (name: string) => known.filter((k) => k.name === name).length > 1;
    const rows = [
      { value: "USER.md", label: msg("用户偏好") },
      { value: "MEMORY.md", label: msg("全局记忆") },
      ...known.map((k) => ({
        value: k.file,
        label: duplicated(k.name)
          ? msg("项目 · {name}（{path}）", { name: k.name, path: k.cwd.split("/").slice(-2).join("/") })
          : msg("项目 · {name}", { name: k.name }),
      })),
    ];
    for (const extra of files) {
      if (!rows.some((r) => r.value === extra)) {
        rows.push({ value: extra, label: msg("项目 · {name}", { name: extra.replace(/^projects\//, "").replace(/\.md$/, "") }) });
      }
    }
    return rows;
  }, [files, projects, lang]);

  const choose = (next: string) => {
    if (next === file) return;
    if (dirty) setSwitching(next);
    else void load(next);
  };

  const save = async () => {
    if (busy || saving || !path) return;
    const mine = token.current;
    setSaving(true);
    setError("");
    setSaved(false);
    try {
      const result = await writeMemory(file, text, disk);
      if (mine !== token.current) return;
      setFiles(result.files);
      setDisk(result.text);
      setText(result.text);
      setSaved(true);
      resetRouterMemoryContext();
    } catch (e) {
      if (mine === token.current) setError(message(e));
    } finally {
      if (mine === token.current) setSaving(false);
    }
  };

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 py-4">
        <div className="min-w-[min(100%,12rem)] flex-1">
          <div className="setting-label text-ink">{msg("Router 记忆")}</div>
          <div className="setting-note mt-0.5">
            {msg("保存在本机 Router 工作区。启用后，相关记忆会随消息发送给所选 Agent；关闭不会删除文件。")}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            disabled={!path}
            onClick={() => {
              const next = !open;
              setOpen(next);
              if (next && !dirty) void load(file);
            }}
            className="rounded-lg px-2.5 py-1.5 text-[13px] text-blue hover:bg-hover disabled:opacity-50"
          >
            {open ? msg("收起") : msg("编辑")}
          </button>
          <button
            type="button"
            role="switch"
            aria-label={msg("Router 记忆")}
            aria-checked={enabled}
            disabled={busy}
            title={busy ? msg("Router 正在回复，稍后再切换") : undefined}
            onClick={() => setMemoryEnabled(!enabled)}
            className={`flex h-5 w-9 items-center rounded-full transition-colors disabled:opacity-50 ${enabled ? "bg-accent" : "bg-subtle"}`}
          >
            <span
              className={`h-4 w-4 rounded-full bg-canvas shadow transition-transform ${enabled ? "translate-x-[18px]" : "translate-x-[2px]"}`}
            />
          </button>
        </div>
      </div>
      {open && (
        <div className="flex flex-col gap-4 py-5">
          <div className="flex items-center gap-2">
            <SettingSelect value={file} options={options} filterLabel={msg("记忆范围")} align="start" disabled={saving} onChange={choose} />
            {loading && <span className="text-[12px] text-muted">{msg("载入中…")}</span>}
            {saved && !dirty && <span className="text-[12px] text-muted">{msg("已保存")}</span>}
          </div>
          {switching && (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-[12px] text-muted">
              <span>{msg("有未保存的修改，切换将丢弃。")}</span>
              <button type="button" className="text-blue hover:underline" onClick={() => void load(switching)}>
                {msg("放弃并切换")}
              </button>
              <button type="button" className="hover:underline" onClick={() => setSwitching(undefined)}>
                {msg("继续编辑")}
              </button>
            </div>
          )}
          <textarea
            autoCorrect="off"
            autoCapitalize="off"
            aria-label={msg("记忆内容")}
            value={text}
            disabled={loading || saving}
            spellCheck={false}
            placeholder={msg("用 Markdown 列表记录，例如：- 回复使用中文。留空保存会清除这份记忆。")}
            onChange={(e) => {
              setText(e.target.value);
              setSaved(false);
            }}
            className="h-[clamp(160px,24vh,260px)] w-full resize-y rounded-lg border border-line bg-canvas px-4 py-3 font-mono text-[12.5px] leading-5 outline-none focus:border-subtle disabled:opacity-60"
          />
          {error && (
            <p role="alert" className="text-[12px] text-danger">
              {error}
            </p>
          )}
          {busy && <p className="text-[12px] text-muted">{msg("Router 正在回复，完成后才能保存。")}</p>}
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              disabled={loading || saving || (!dirty && !error)}
              onClick={() => void load(file)}
              className="rounded-lg px-2.5 py-1.5 text-[13px] text-muted hover:bg-hover hover:text-ink disabled:opacity-50"
            >
              {msg("还原")}
            </button>
            <button
              type="button"
              disabled={loading || saving || busy || !dirty}
              onClick={() => void save()}
              className="rounded-lg bg-accent px-3 py-1.5 text-[13px] font-medium text-accent-ink hover:opacity-85 disabled:opacity-40"
            >
              {saving ? msg("保存中…") : msg("保存")}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
