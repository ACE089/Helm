import { useLayoutEffect, useRef, useState } from "react";
import { bridge } from "../bridge";
import { msg } from "../locale";
import { IconChevronDown, IconFolder, IconX } from "../ui/Icons";
import { isImeComposing } from "../ui/ime";
import { setupWorkspace } from "./controller";
import { useRouter } from "./ledger";
import { describeError } from "./tools";

export function RouterSetup() {
  const open = useRouter((s) => s.setup);
  return open ? <WorkspaceDialog /> : null;
}

const ghost = "rounded-lg px-3 py-2 text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-50";

function WorkspaceDialog() {
  const current = useRouter((s) => s.prefs.path);
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState("Helm-Router");
  const [parent, setParent] = useState("");
  const [existing, setExisting] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const ready = existing ? true : !!parent && !!name.trim();
  const close = () => {
    if (!saving) useRouter.setState({ setup: false });
  };
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    const field = dialog.querySelector("input");
    field?.focus();
    field?.select();
    void bridge
      .routerWorkspaceDefault()
      .then((home) => setParent((v) => v || home))
      .catch((e) => setError(describeError(e)));
    return () => dialog.close();
  }, []);
  async function pick(useExisting: boolean) {
    try {
      const chosen = await bridge.pickDirectory();
      if (!chosen) return;
      setError("");
      setExisting(useExisting ? chosen : "");
      if (!useExisting) setParent(chosen);
    } catch (e) {
      setError(describeError(e));
    }
  }
  async function confirm() {
    if (!ready || saving) return;
    setSaving(true);
    try {
      await setupWorkspace(existing || parent, existing ? undefined : name);
    } catch (e) {
      setError(describeError(e));
      setSaving(false);
    }
  }
  return (
    <dialog
      ref={ref}
      aria-labelledby="router-setup-title"
      className="m-auto w-[min(440px,92vw)] rounded-2xl border border-line bg-surface-elevated p-0 text-[13px] text-ink shadow-2xl backdrop:bg-black/25"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <fieldset disabled={saving} className="min-w-0 p-5">
        <header className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 id="router-setup-title" className="text-[15px] font-semibold">
              {current ? msg("更换 Router 工作区") : msg("设置 Router 工作区")}
            </h2>
            <p className="mt-1.5 text-[12.5px] leading-5 text-muted">
              {msg("调度配置只写入这个文件夹，不影响项目和全局设置。")}
              <br />
              {current
                ? msg("更换后开始新对话，原文件夹和派发记录保留。")
                : msg("历史会话在本机检索，只把命中的片段发给 Router 模型。")}
            </p>
          </div>
          <button
            type="button"
            onClick={close}
            aria-label={msg("关闭")}
            className="-mr-1 -mt-1 rounded-md p-1 text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconX size={16} />
          </button>
        </header>
        {existing ? (
          <button
            type="button"
            onClick={() => void pick(true)}
            title={existing}
            className="mt-4 flex h-10 w-full items-center gap-2 rounded-lg border border-line bg-canvas px-3 text-left transition-colors hover:border-line-strong"
          >
            <IconFolder size={14} className="text-muted" />
            <span dir="rtl" className="min-w-0 flex-1 truncate text-left">
              <bdi>{existing}</bdi>
            </span>
            <span className="shrink-0 text-xs text-muted">{msg("更换")}</span>
          </button>
        ) : (
          <div className="mt-4 flex h-10 overflow-hidden rounded-lg border border-line bg-canvas transition-colors focus-within:border-line-strong">
            <button
              type="button"
              onClick={() => void pick(false)}
              title={parent ? msg("更改位置 · {path}", { path: parent }) : msg("选择位置")}
              className="flex min-w-0 max-w-[58%] shrink-0 items-center gap-1.5 border-r border-line pl-3 pr-2 text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconFolder size={14} />
              <span dir="rtl" className="min-w-0 truncate text-left">
                <bdi>{parent ? parent.replace(/\/$/, "") + "/" : msg("选择位置")}</bdi>
              </span>
              <IconChevronDown size={12} />
            </button>
            <input
              autoCorrect="off"
              autoCapitalize="off"
              value={name}
              aria-label={msg("文件夹名称")}
              placeholder={msg("文件夹名称")}
              spellCheck={false}
              className="min-w-0 flex-1 bg-transparent px-2.5 outline-none placeholder:text-subtle"
              onChange={(e) => {
                setName(e.target.value);
                setError("");
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposing(e)) void confirm();
              }}
            />
          </div>
        )}
        {error ? (
          <p role="alert" className="mt-2 break-all text-xs leading-5 text-danger">
            {error}
          </p>
        ) : (
          existing && <p className="mt-2 text-xs leading-5 text-muted">{msg("需为空文件夹，或此前创建的 Router 文件夹。")}</p>
        )}
        <footer className="mt-5 flex items-center gap-1.5">
          <button
            type="button"
            className={ghost + " -ml-3 mr-auto"}
            onClick={() => {
              if (!existing) return void pick(true);
              setExisting("");
              setError("");
            }}
          >
            {existing ? msg("改为新建文件夹") : msg("使用已有文件夹…")}
          </button>
          <button type="button" className={ghost} onClick={close}>
            {msg("取消")}
          </button>
          <button
            type="button"
            disabled={!ready}
            onClick={() => void confirm()}
            className="rounded-lg bg-accent px-4 py-2 font-medium text-accent-ink hover:opacity-85 disabled:opacity-40"
          >
            {saving ? msg("设置中…") : existing ? msg("使用此文件夹") : msg("创建并使用")}
          </button>
        </footer>
      </fieldset>
    </dialog>
  );
}
