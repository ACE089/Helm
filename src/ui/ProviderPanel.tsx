import { useCallback, useEffect, useRef, useState } from "react";
import { isImeComposing } from "./ime";
import { bridge } from "../bridge";
import type {
  ProviderPreview,
  ProviderProfile,
  ProviderProfileInput,
  ProviderRoute,
} from "../bridge/types";
import { useApp } from "../app-store";
import { msg } from "../locale";
import {
  extractKnownTiers,
  parseCapabilities,
  serializeEffortTiers,
  toggleEffortTier,
  type EffortTiers,
} from "../provider/capabilities";
import { parseAutoCompactWindow, parseContextWindow } from "../provider/context-window";
import { DiffView } from "./DiffView";
import { IconCheck, IconChevronDown, IconPlus, IconX } from "./Icons";

type Selection = "official" | "new" | string;

function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url.trim()).hostname.toLowerCase();
    return host === "localhost" || host === "::1" || host === "[::1]" || host.startsWith("127.");
  } catch {
    return false;
  }
}

const inputClass =
  "h-[34px] w-full rounded-md border border-line bg-canvas px-2.5 py-1.5 font-mono text-[12.5px] outline-none placeholder:text-muted";

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-[12.5px] text-muted">{label}</span>
      {children}
    </label>
  );
}

interface FormFields {
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  opusModel: string;
  sonnetModel: string;
  haikuModel: string;
  subagentModel: string;
  effortLevel: string;
  modelCapabilities: string;
  apiTimeoutMs: string;
  contextWindow: string;
  autoCompactWindow: string;
  route: ProviderRoute;
}

function effortOptions(): { value: string; label: string }[] {
  return [
    { value: "", label: msg("跟随会话 / CLI 默认") },
    { value: "low", label: msg("低（low）") },
    { value: "medium", label: msg("中（medium）") },
    { value: "high", label: msg("高（high）") },
    { value: "xhigh", label: msg("超高（xhigh）") },
    { value: "max", label: msg("最大（max）") },
  ];
}

const EFFORT_TIER_OPTIONS: { key: keyof EffortTiers; label: string }[] = [
  { key: "basic", label: "low / medium / high" },
  { key: "xhigh", label: "xhigh" },
  { key: "max", label: "max" },
];

function uncoveredEffortWarning(effortLevel: string, tiers: EffortTiers): string | null {
  const level = effortLevel.trim().toLowerCase();
  if (!level) return null;
  if (!tiers.basic) {
    return level === "max"
      ? msg("当前默认强度为 max，建议至少勾选 max 档位（会同时启用基础档位）")
      : level === "xhigh"
        ? msg("当前默认强度为 xhigh，建议至少勾选 xhigh 档位（会同时启用基础档位）")
        : msg("当前默认强度为 {level}，建议勾选 low / medium / high 档位", { level });
  }
  if (level === "max" && !tiers.max) {
    return msg("当前默认强度为 max，建议同时勾选 max 档位");
  }
  if (level === "xhigh" && !tiers.xhigh) {
    return msg("当前默认强度为 xhigh，建议同时勾选 xhigh 档位");
  }
  return null;
}

function fieldsOf(profile: ProviderProfile | null): FormFields {
  return {
    name: profile?.name ?? "",
    baseUrl: profile?.baseUrl ?? "",
    apiKey: "",
    model: profile?.model ?? "",
    opusModel: profile?.opusModel ?? "",
    sonnetModel: profile?.sonnetModel ?? "",
    haikuModel: profile?.haikuModel ?? "",
    subagentModel: profile?.subagentModel ?? "",
    effortLevel: profile?.effortLevel ?? "",
    modelCapabilities: profile?.modelCapabilities ?? "",
    apiTimeoutMs: profile?.apiTimeoutMs != null ? String(profile.apiTimeoutMs) : "",
    contextWindow: profile?.contextWindow != null ? String(profile.contextWindow) : "",
    autoCompactWindow: profile?.autoCompactWindow != null ? String(profile.autoCompactWindow) : "",
    route: profile?.route ?? "residential",
  };
}

function isDirty(fields: FormFields, profile: ProviderProfile | null): boolean {
  if (!profile) return true;
  return (
    fields.name !== profile.name ||
    fields.baseUrl !== profile.baseUrl ||
    fields.apiKey !== "" ||
    fields.model !== profile.model ||
    (fields.opusModel.trim() || null) !== profile.opusModel ||
    (fields.sonnetModel.trim() || null) !== profile.sonnetModel ||
    (fields.haikuModel.trim() || null) !== profile.haikuModel ||
    (fields.subagentModel.trim() || null) !== profile.subagentModel ||
    (fields.effortLevel.trim() || null) !== profile.effortLevel ||
    (fields.modelCapabilities.trim() || null) !== profile.modelCapabilities ||
    fields.apiTimeoutMs.trim() !== (profile.apiTimeoutMs != null ? String(profile.apiTimeoutMs) : "") ||
    fields.contextWindow.trim() !== (profile.contextWindow != null ? String(profile.contextWindow) : "") ||
    fields.autoCompactWindow.trim() !== (profile.autoCompactWindow != null ? String(profile.autoCompactWindow) : "") ||
    fields.route !== profile.route
  );
}

function parseTimeoutMs(raw: string): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: msg("请求超时请填写正整数（毫秒）") };
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value)) {
    return { ok: false, error: msg("请求超时请填写正整数（毫秒）") };
  }
  return { ok: true, value };
}

function toInput(
  fields: FormFields,
  id: string | null,
  apiTimeoutMs: number | null,
  contextWindow: number | null,
  autoCompactWindow: number | null,
): ProviderProfileInput {
  const opt = (s: string) => (s.trim() ? s.trim() : null);
  return {
    id,
    name: fields.name,
    baseUrl: fields.baseUrl,
    apiKey: fields.apiKey.trim() ? fields.apiKey : null,
    model: fields.model,
    opusModel: opt(fields.opusModel),
    sonnetModel: opt(fields.sonnetModel),
    haikuModel: opt(fields.haikuModel),
    subagentModel: opt(fields.subagentModel),
    effortLevel: opt(fields.effortLevel),
    modelCapabilities: opt(fields.modelCapabilities),
    apiTimeoutMs,
    contextWindow,
    autoCompactWindow,
    route: fields.route,
  };
}

function ProfileForm({
  profile,
  active,
  liveCount,
  onError,
  onSaved,
  onApplied,
  onRegisterEscapeDismiss,
}: {
  profile: ProviderProfile | null;
  active: boolean;
  liveCount: number;
  onError: (message: string | null) => void;
  onSaved: (id: string) => void;
  onApplied: (warnings: string[]) => void;
  onRegisterEscapeDismiss?: (handler: (() => boolean) | null) => void;
}) {
  const guardEnabled = useApp((s) => s.guardEnabled === true);
  const provider = useApp((s) => s.provider);
  const { saveProfile, deleteProfile, applyProvider } = useApp.getState();
  const [fields, setFields] = useState<FormFields>(() => fieldsOf(profile));
  const [savedId, setSavedId] = useState<string | null>(null);
  const [preview, setPreview] = useState<ProviderPreview | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [customCapsMode, setCustomCapsMode] = useState(
    () => parseCapabilities(profile?.modelCapabilities).kind === "custom",
  );
  const [previewSeq, setPreviewSeq] = useState(0);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const loopback = isLoopbackUrl(fields.baseUrl);
  const dirty = isDirty(fields, profile);
  const effectiveId = profile?.id ?? savedId;
  const parsedCaps = parseCapabilities(fields.modelCapabilities);
  const contextValue = parseContextWindow(fields.contextWindow);
  const compactValue = parseAutoCompactWindow(fields.autoCompactWindow);
  const compactError = !compactValue.ok ? compactValue.error :
    contextValue.ok && contextValue.value !== null && compactValue.value !== null && compactValue.value > contextValue.value
      ? msg("自动压缩长度不能大于上下文长度") : null;

  useEffect(() => {
    setFields(fieldsOf(profile));
    setSavedId(null);
    setPreview(null);
    setConfirmDelete(false);
    setCustomCapsMode(parseCapabilities(profile?.modelCapabilities).kind === "custom");
  }, [profile?.id]);

  useEffect(() => {
    if (!preview) return;
    const raf = requestAnimationFrame(() => {
      previewRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    });
    return () => cancelAnimationFrame(raf);
  }, [preview, previewSeq]);

  useEffect(() => {
    if (!onRegisterEscapeDismiss) return;
    if (!preview && !confirmDelete) {
      onRegisterEscapeDismiss(null);
      return;
    }
    onRegisterEscapeDismiss(() => {
      if (preview) {
        setPreview(null);
        return true;
      }
      if (confirmDelete) {
        setConfirmDelete(false);
        return true;
      }
      return false;
    });
    return () => onRegisterEscapeDismiss(null);
  }, [onRegisterEscapeDismiss, preview, confirmDelete]);

  const set = (patch: Partial<FormFields>) => {
    setConfirmDelete(false);
    setPreview(null);
    setFields((f) => ({ ...f, ...patch }));
  };

  const save = async (): Promise<string | null> => {
    const parsedTimeout = parseTimeoutMs(fields.apiTimeoutMs);
    if (!parsedTimeout.ok) {
      onError(parsedTimeout.error);
      return null;
    }
    const parsedContextWindow = parseContextWindow(fields.contextWindow);
    if (!parsedContextWindow.ok) {
      onError(parsedContextWindow.error);
      return null;
    }
    if (!compactValue.ok || compactError) {
      onError(compactError);
      return null;
    }
    try {
      const before = new Set((useApp.getState().provider?.profiles ?? []).map((p) => p.id));
      const state = await saveProfile(
        toInput(fields, effectiveId, parsedTimeout.value, parsedContextWindow.value, compactValue.value),
      );
      const id = effectiveId ?? state.profiles.find((p) => !before.has(p.id))?.id ?? null;
      if (id && id !== effectiveId) setSavedId(id);
      return id;
    } catch (error) {
      onError(errorMessage(error));
      return null;
    }
  };

  const saveAndSelect = async () => {
    onError(null);
    setBusy(true);
    try {
      const id = await save();
      if (id) {
        useApp.getState().showToast(msg("已保存模型来源"), "info");
        onSaved(id);
      }
    } finally {
      setBusy(false);
    }
  };

  const openPreview = async () => {
    setBusy(true);
    onError(null);
    try {
      const id = dirty || !effectiveId ? await save() : effectiveId;
      if (!id) return;
      setPreview(await bridge.providerPreview(id));
      setPreviewSeq((n) => n + 1);
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    const id = effectiveId;
    if (!id) return;
    setBusy(true);
    onError(null);
    try {
      const result = await applyProvider(id);
      setPreview(null);
      useApp.getState().showToast(msg("已应用模型来源配置"), "info");
      onApplied(result.warnings);
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!profile) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setConfirmDelete(false);
    setBusy(true);
    onError(null);
    try {
      await deleteProfile(profile.id);
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      {active && <span className="self-start rounded border border-line px-1.5 py-0.5 font-mono text-[11px] text-warn">{msg("使用中")}</span>}
      <div className="grid grid-cols-2 gap-x-4 gap-y-3">
        <Field label={msg("名称")}>
          <input autoCorrect="off" autoCapitalize="off" spellCheck={false} className={inputClass} value={fields.name} onChange={(e) => set({ name: e.target.value })} placeholder="DeepSeek" />
        </Field>
        <Field label={msg("主模型")}>
          <input autoCorrect="off" autoCapitalize="off" spellCheck={false} className={inputClass} value={fields.model} onChange={(e) => set({ model: e.target.value })} placeholder="deepseek-chat" />
        </Field>
      </div>
      <Field label="Base URL">
        <input autoCorrect="off" autoCapitalize="off" spellCheck={false} className={inputClass} value={fields.baseUrl} onChange={(e) => set({ baseUrl: e.target.value })} placeholder="https://api.deepseek.com/anthropic" />
      </Field>
      <Field label="API Key">
        <input
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          type="password"
          className={inputClass}
          value={fields.apiKey}
          onChange={(e) => set({ apiKey: e.target.value })}
          placeholder={profile ? msg("留空则保留已保存的 Key（••••{tail}）", { tail: profile.keyTail }) : "sk-..."}
        />
      </Field>
      <div className="grid grid-cols-3 gap-x-4 gap-y-3">
        <Field label={msg("Opus 档位模型")}>
          <input autoCorrect="off" autoCapitalize="off" spellCheck={false} className={inputClass} value={fields.opusModel} onChange={(e) => set({ opusModel: e.target.value })} placeholder={msg("留空则使用主模型")} />
        </Field>
        <Field label={msg("Sonnet 档位模型")}>
          <input autoCorrect="off" autoCapitalize="off" spellCheck={false} className={inputClass} value={fields.sonnetModel} onChange={(e) => set({ sonnetModel: e.target.value })} placeholder={msg("留空则使用主模型")} />
        </Field>
        <Field label={msg("Haiku 档位模型")}>
          <input autoCorrect="off" autoCapitalize="off" spellCheck={false} className={inputClass} value={fields.haikuModel} onChange={(e) => set({ haikuModel: e.target.value })} placeholder={msg("留空则使用主模型")} />
        </Field>
      </div>
      <Field label={msg("子代理模型（可选）")}>
        <input autoCorrect="off" autoCapitalize="off" spellCheck={false} className={inputClass} value={fields.subagentModel} onChange={(e) => set({ subagentModel: e.target.value })} placeholder={msg("留空则跟随默认")} />
      </Field>
      <div className="flex flex-col gap-3 rounded-[10px] border border-line bg-surface/40 p-3.5">
        <span className="text-[12.5px] font-medium text-ink">{msg("思考与请求（可选）")}</span>
        <div className="grid grid-cols-2 gap-x-4 gap-y-3">
          <Field label={msg("默认思考强度")}>
            <div className="relative">
              <select
                className="h-[34px] w-full appearance-none rounded-md border border-line bg-canvas pl-2.5 pr-8 text-[12.5px] text-ink outline-none"
                value={fields.effortLevel}
                onChange={(e) => set({ effortLevel: e.target.value })}
              >
                {effortOptions().map((opt) => (
                  <option key={opt.value || "default"} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <IconChevronDown
                size={14}
                className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-muted"
              />
            </div>
          </Field>
          <Field label={msg("请求超时（ms）")}>
            <input
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              inputMode="numeric"
              className={inputClass}
              value={fields.apiTimeoutMs}
              onChange={(e) => set({ apiTimeoutMs: e.target.value })}
              placeholder={msg("留空用默认，如 3000000")}
            />
          </Field>
          <div className="col-span-2"><Field label={msg("上下文长度（tokens）")}>
            <input
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              inputMode="numeric"
              className={inputClass}
              value={fields.contextWindow}
              onChange={(e) => set({ contextWindow: e.target.value })}
              placeholder={msg("留空用默认，如 200k 或 1m")}
            />
            <span className="text-[11.5px] leading-relaxed text-muted">{msg("告诉 Claude Code 该模型的真实上下文窗口，同时作为上下文占用显示的上限。")}</span>
          </Field></div>
          <div className="col-span-2"><Field label={msg("自动压缩长度（tokens）")}>
            <input autoCorrect="off" autoCapitalize="off" spellCheck={false} inputMode="numeric" className={inputClass} value={fields.autoCompactWindow}
              onChange={(e) => set({ autoCompactWindow: e.target.value })}
              placeholder={msg("留空则由 Claude Code 按上下文长度决定")} />
            <span className="text-[11.5px] leading-relaxed text-muted">{msg("对话达到这个长度时自动压缩，最小 100000，不能大于上下文长度。")}</span>
            {compactError && <span className="text-[11.5px] text-danger">{compactError}</span>}
          </Field></div>
        </div>
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] text-muted">{msg("支持的思考档位")}</span>
            <div className="flex items-center gap-3">
              {customCapsMode && fields.modelCapabilities.trim() !== "" && (
                <button
                  type="button"
                  onClick={() => set({ modelCapabilities: "" })}
                  className="text-[11.5px] text-muted transition-colors hover:text-ink"
                >
                  {msg("清空")}
                </button>
              )}
              {!customCapsMode ? (
                <button
                  type="button"
                  onClick={() => setCustomCapsMode(true)}
                  className="text-[11.5px] text-muted transition-colors hover:text-ink"
                >
                  {msg("高级规则")}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    const cleaned = serializeEffortTiers(extractKnownTiers(fields.modelCapabilities));
                    set({ modelCapabilities: cleaned });
                    setCustomCapsMode(false);
                  }}
                  className="text-[11.5px] text-blue transition-opacity hover:opacity-80"
                >
                  {msg("切回档位勾选")}
                </button>
              )}
            </div>
          </div>
          {!customCapsMode && parsedCaps.kind === "tiers" ? (
            <>
              <div className="flex flex-wrap gap-2">
                {EFFORT_TIER_OPTIONS.map((option) => {
                  const checked = parsedCaps.tiers[option.key];
                  return (
                    <button
                      key={option.key}
                      type="button"
                      aria-pressed={checked}
                      onClick={() => {
                        const next = toggleEffortTier(parsedCaps.tiers, option.key);
                        set({ modelCapabilities: serializeEffortTiers(next) });
                      }}
                      className={`inline-flex h-[30px] items-center gap-1.5 rounded-md border px-2.5 font-mono text-[12px] transition-colors ${
                        checked
                          ? "border-blue bg-blue-soft/60 font-medium text-ink"
                          : "border-line bg-canvas text-muted hover:border-line-strong hover:bg-hover hover:text-ink"
                      }`}
                    >
                      {checked && <IconCheck size={12} className="text-blue" />}
                      <span>{option.label}</span>
                    </button>
                  );
                })}
              </div>
              {fields.modelCapabilities.trim() ? (
                <span className="text-[11.5px] text-muted">
                  {msg("将写入")} <code className="font-mono text-ink/90">CLAUDE_CODE_MODEL_CAPABILITIES=&quot;{fields.modelCapabilities}&quot;</code>
                </span>
              ) : (
                <span className="text-[11.5px] text-muted">
                  {msg("未勾选时不写入；第三方模型需勾选支持的档位，否则 CLI 可能隐藏或忽略思考强度。")}
                </span>
              )}
              {(() => {
                const warn = uncoveredEffortWarning(fields.effortLevel, parsedCaps.tiers);
                return warn ? <span className="text-[11.5px] text-warn">{warn}</span> : null;
              })()}
            </>
          ) : (
            <input
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              className={inputClass}
              value={fields.modelCapabilities}
              onChange={(e) => set({ modelCapabilities: e.target.value })}
              placeholder={msg("如 effort,max_effort 或 glm-5.3=effort,max_effort")}
            />
          )}
        </div>
        <p className="text-[11.5px] leading-relaxed text-muted">
          {msg("默认思考强度留空时，可在输入框按会话自由切换；设置后写入 CLAUDE_CODE_EFFORT_LEVEL 并全局覆盖会话选择。")}
        </p>
      </div>
      {guardEnabled && <div className="flex flex-col gap-1">
        <span className="text-[12.5px] text-muted">{msg("路由")}</span>
        {loopback ? (
          <span className="text-[12.5px] text-muted">{msg("本机地址，不经过 ClaudeGuard")}</span>
        ) : (
          <div className="flex overflow-hidden rounded-md border border-line">
            {(
              [
                ["residential", msg("家宽出口"), msg("与 Claude 流量走同一出口，消耗家宽流量")],
                ["direct", msg("直连"), msg("由 ClaudeGuard 网关直连，不经家宽；闸门仍需开放")],
              ] as [ProviderRoute, string, string][]
            ).map(([route, label, hint]) => (
              <button
                key={route}
                type="button"
                title={hint}
                onClick={() => set({ route })}
                className={`flex-1 px-3 py-1.5 text-[13px] ${fields.route === route ? "bg-accent text-accent-ink" : "bg-canvas text-ink hover:bg-hover"}`}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {!loopback && (
          <span className="text-[11.5px] text-muted">
            {fields.route === "residential" ? msg("与 Claude 流量走同一出口，消耗家宽流量") : msg("由 ClaudeGuard 网关直连，不经家宽；闸门仍需开放")}
          </span>
        )}
      </div>}
      {active && provider && (
        <div className="flex flex-col gap-2">
          <span className="text-[12.5px] text-muted">{msg("已写入的配置")}</span>
          <DiffView changes={provider.changes} direction="apply" />
          {provider.drift.length > 0 && (
            <span className="text-[12.5px] text-warn">{msg("settings.json 与该配置不一致：{fields}", { fields: provider.drift.join(msg("、")) })}</span>
          )}
        </div>
      )}
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={busy || (!dirty && profile !== null)}
          title={
            busy
              ? msg("正在处理中…")
              : !dirty && profile !== null
                ? msg("暂无未保存的修改")
                : undefined
          }
          onClick={() => void saveAndSelect()}
          className="rounded-md border border-line px-3 py-1.5 text-[13px] transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/60 disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
        >
          {msg("保存")}
        </button>
        {profile && (
          <button
            type="button"
            disabled={busy || active}
            title={active ? msg("使用中的配置不能删除") : busy ? msg("正在处理中…") : undefined}
            onClick={() => void remove()}
            className={`rounded-md border px-3 py-1.5 text-[13px] text-danger transition-colors hover:bg-danger-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/60 disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent ${confirmDelete ? "border-danger bg-danger-soft/60" : "border-line"}`}
          >
            {confirmDelete ? msg("确认删除") : msg("删除")}
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={() => void openPreview()}
          className="ml-auto rounded-md bg-accent px-3 py-1.5 text-[13px] text-accent-ink transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/60 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {active ? msg("重新应用") : msg("预览并应用")}
        </button>
      </div>
      {preview && (
        <div
          ref={previewRef}
          className="flex flex-col gap-2.5 rounded-[10px] border border-blue/40 bg-surface/40 p-3.5"
        >
          <span className="text-[12.5px] font-medium text-ink">
            {msg("预览写入变更（确认后点击下方「应用配置」生效）")}
          </span>
          {preview.changes.length === 0 ? (
            <span className="text-[12.5px] text-muted">{msg("settings.json 已是该配置，无需改动")}</span>
          ) : (
            <DiffView changes={preview.changes} direction="apply" />
          )}
          {preview.warnings.map((w) => (
            <span key={w} className="text-[12.5px] text-warn">{w}</span>
          ))}
          <p className="text-[12.5px] text-muted">
            {msg("写入当前 Claude 配置目录下的 settings.json（使用同一配置目录的终端里的 claude 也会使用该配置）。将结束 {count} 个运行中的进程，会话保留。", { count: liveCount })}
          </p>
          <div className="flex justify-end gap-2">
            <button type="button" disabled={busy} onClick={() => setPreview(null)} className="rounded-md border border-line px-3 py-1.5 text-[13px] transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/60 disabled:cursor-not-allowed disabled:opacity-50">
              {msg("取消")}
            </button>
            <button type="button" disabled={busy} onClick={() => void apply()} className="rounded-md bg-accent px-3 py-1.5 text-[13px] text-accent-ink transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/60 disabled:cursor-not-allowed disabled:opacity-50">
              {msg("应用配置")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function errorMessage(error: unknown): string {
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

export function handleProviderPanelEscape(
  event: {
    key: string;
    defaultPrevented?: boolean;
    isComposing?: boolean;
    keyCode?: number;
    nativeEvent?: { isComposing?: boolean; keyCode?: number };
    preventDefault: () => void;
    stopPropagation: () => void;
  },
  dismissSubState: (() => boolean) | null | undefined,
  closeProvider: () => void,
): "ignored" | "dismissed-substate" | "closed-panel" {
  if (isImeComposing(event) || event.defaultPrevented || event.key !== "Escape") {
    return "ignored";
  }
  event.preventDefault();
  event.stopPropagation();
  if (dismissSubState?.()) return "dismissed-substate";
  closeProvider();
  return "closed-panel";
}

export function ProviderPanel() {
  const provider = useApp((s) => s.provider);
  const view = useApp((s) => s.providerView);
  const tabs = useApp((s) => s.tabs);
  const { closeProvider, restoreProvider } = useApp.getState();
  const [picked, setPicked] = useState<Selection | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const [restorePreview, setRestorePreview] = useState<ProviderPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const dismissSubStateRef = useRef<(() => boolean) | null>(null);
  const registerEscapeDismiss = useCallback((handler: (() => boolean) | null) => {
    dismissSubStateRef.current = handler;
  }, []);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    return () => {
      previous?.focus?.();
    };
  }, []);

  const applied = provider?.activeProfileId != null;
  const liveCount = Object.values(tabs).filter((t) => t.live).length;
  const sel: Selection = picked ?? (view === "restore" ? "official" : (provider?.activeProfileId ?? "official"));
  const selProfile = provider?.profiles.find((p) => p.id === sel) ?? null;

  useEffect(() => {
    if (view === "restore") setPicked("official");
  }, [view]);

  useEffect(() => {
    if (sel === "official" && applied) {
      setRestorePreview(null);
      bridge
        .providerPreview(null)
        .then(setRestorePreview)
        .catch((e) => setError(errorMessage(e)));
    } else {
      setRestorePreview(null);
    }
  }, [sel, applied, provider?.appliedAtMs]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      handleProviderPanelEscape(event, dismissSubStateRef.current, closeProvider);
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [closeProvider]);

  const choose = (next: Selection) => {
    setPicked(next);
    setError(null);
    setNotes([]);
  };

  const restore = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await restoreProvider();
      setNotes(result.warnings);
      useApp.getState().showToast(msg("已恢复官方登录"), "info");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="helm-modal-backdrop fixed inset-0 z-40 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[2px]"
      onMouseDown={closeProvider}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={msg("模型来源管理")}
        onMouseDown={(event) => event.stopPropagation()}
        className="helm-modal-panel flex h-[min(600px,84vh)] w-[min(800px,92vw)] overflow-hidden rounded-[16px] border border-line-strong bg-canvas shadow-2xl outline-none"
      >
        <div className="provider-modal-sidebar flex w-[220px] shrink-0 flex-col gap-0.5 border-r border-line/70 bg-surface p-3">
          <div className="px-2 pb-1.5 pt-1 text-[11px] font-medium text-subtle">{msg("模型来源")}</div>
          <button
            type="button"
            onClick={() => choose("official")}
            className={`rounded-[8px] px-2.5 py-1.5 text-left text-[13px] transition-colors ${sel === "official" ? "bg-active font-medium text-ink" : "text-muted hover:bg-hover hover:text-ink"}`}
          >
            {msg("官方登录（claude.ai）")}
          </button>
          {provider?.profiles.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => choose(p.id)}
              className={`flex flex-col rounded-[8px] px-2.5 py-1.5 text-left transition-colors ${sel === p.id ? "bg-active text-ink" : "text-ink/85 hover:bg-hover hover:text-ink"}`}
            >
              <span className="flex items-center gap-1.5 text-[13px]">
                <span className={`truncate ${sel === p.id ? "font-medium" : ""}`}>{p.name}</span>
                {p.id === provider.activeProfileId && (
                  <span className="shrink-0 rounded bg-warn/15 px-1.5 py-px font-mono text-[10.5px] text-warn">{msg("使用中")}</span>
                )}
              </span>
              <span className="max-w-full truncate font-mono text-[11px] text-muted">{p.host}</span>
            </button>
          ))}
          <button
            type="button"
            onClick={() => choose("new")}
            className={`mt-1 flex items-center gap-1.5 rounded-[8px] px-2.5 py-1.5 text-left text-[13px] transition-colors ${sel === "new" ? "bg-active font-medium text-ink" : "text-muted hover:bg-hover hover:text-ink"}`}
          >
            <IconPlus size={14} />
            <span>{msg("添加配置")}</span>
          </button>
        </div>
        <div className="min-w-0 flex-1 overflow-y-auto bg-canvas p-6">
          <div className="mb-4 flex items-center justify-between">
            <div className="text-[16px] font-semibold text-ink">
              {sel === "official" ? msg("官方登录") : sel === "new" ? msg("新增模型来源") : (selProfile?.name ?? msg("模型配置"))}
            </div>
            <button
              type="button"
              onClick={closeProvider}
              title={msg("关闭 (Esc)")}
              aria-label={msg("关闭模型来源管理")}
              className="flex h-7 w-7 items-center justify-center rounded-[8px] text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconX size={16} />
            </button>
          </div>
          {error && <div className="mb-3 text-[13px] text-danger">{error}</div>}
          {notes.map((n) => (
            <div key={n} className="mb-3 text-[13px] text-warn">{n}</div>
          ))}
          {sel === "official" && applied && (
            <div className="flex flex-col gap-3">
              <div className="text-[15px] font-medium">{msg("恢复官方登录")}</div>
              <p className="text-[13px] text-muted">{msg("只撤销这次配置写入的内容；期间你改过的其它设置会保留。")}</p>
              {restorePreview && <DiffView changes={restorePreview.changes} direction="restore" />}
              {restorePreview?.warnings.map((w) => (
                <span key={w} className="text-[12.5px] text-warn">{w}</span>
              ))}
              <div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void restore()}
                  className="rounded-md bg-accent px-3 py-1.5 text-[13px] text-accent-ink"
                >
                  {msg("恢复官方登录")}
                </button>
              </div>
            </div>
          )}
          {sel === "official" && !applied && (
            <p className="text-[13px] text-muted">{msg("当前使用 claude.ai 登录，当前 Claude 配置目录下的 settings.json 中没有自配置模型的内容。")}</p>
          )}
          {(sel === "new" || selProfile) && (
            <ProfileForm
              key={sel}
              profile={selProfile}
              active={selProfile?.id != null && selProfile.id === provider?.activeProfileId}
              liveCount={liveCount}
              onError={setError}
              onSaved={(id) => setPicked(id)}
              onApplied={(warnings) => {
                setNotes(warnings);
                setPicked(null);
              }}
              onRegisterEscapeDismiss={registerEscapeDismiss}
            />
          )}
        </div>
      </div>
    </div>
  );
}
