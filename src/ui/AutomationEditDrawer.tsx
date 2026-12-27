import { useEffect, useMemo, useState } from "react";
import type {
  Automation,
  AutomationLocation,
  AutomationParam,
  AutomationProjectTarget,
} from "../bridge";
import { activeWorkspaceCwd, collectKnownProjectPaths, useAutomations } from "../automations-store";
import { msg } from "../locale";
import { disambiguateProjectParents } from "./sidebar-entries";
import { IconAlertTriangle, IconPlus, IconTrash, IconX } from "./Icons";

interface ParamDraft {
  id: string;
  key: string;
  label: string;
  type: "text" | "select" | "boolean";
  defaultText: string;
  defaultBool: boolean;
  optionsText: string;
  required: boolean;
}

interface EnvDraft {
  id: string;
  key: string;
  value: string;
}

interface FieldErrors {
  name?: string;
  description?: string;
  projectPath?: string;
  cwd?: string;
  command?: string;
  params?: string;
  env?: string;
  timeoutMinutes?: string;
  artifacts?: string;
  json?: string;
  submit?: string;
}

const PARAM_KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SECRET_KEY_RE = /KEY|TOKEN|SECRET|PASSWORD/i;

let rowSeq = 1;
function nextRowId(): string {
  rowSeq += 1;
  return `row-${rowSeq}`;
}

function paramToDraft(param: AutomationParam): ParamDraft {
  return {
    id: nextRowId(),
    key: param.key,
    label: param.label,
    type: param.type,
    defaultText: typeof param.default === "string" ? param.default : "",
    defaultBool: param.default === true,
    optionsText: (param.options ?? []).join(", "),
    required: param.required === true,
  };
}

function draftToParam(draft: ParamDraft): AutomationParam {
  const key = draft.key.trim();
  const label = draft.label.trim() || key;
  if (draft.type === "boolean") {
    return {
      key,
      label,
      type: "boolean",
      default: draft.defaultBool,
    };
  }
  if (draft.type === "select") {
    const options = [
      ...new Set(
        draft.optionsText
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];
    return {
      key,
      label,
      type: "select",
      options,
      ...(draft.defaultText.trim() ? { default: draft.defaultText.trim() } : {}),
      ...(draft.required ? { required: true } : {}),
    };
  }
  return {
    key,
    label,
    type: "text",
    ...(draft.defaultText ? { default: draft.defaultText } : {}),
    ...(draft.required ? { required: true } : {}),
  };
}

function buildDefinitionObject(state: {
  name: string;
  description: string;
  command: string;
  cwd: string;
  params: ParamDraft[];
  envRows: EnvDraft[];
  confirm: boolean;
  timeoutText: string;
  artifacts: string[];
}) {
  const env: Record<string, string> = {};
  for (const row of state.envRows) {
    const k = row.key.trim();
    if (k) env[k] = row.value;
  }
  const timeoutNum = Number(state.timeoutText.trim() || "60");
  return {
    schema: 1,
    name: state.name.trim(),
    description: state.description.trim(),
    command: state.command,
    cwd: state.cwd.trim() || ".",
    params: state.params.filter((p) => p.key.trim() || p.label.trim()).map(draftToParam),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    confirm: state.confirm,
    timeoutMinutes: Number.isFinite(timeoutNum) ? timeoutNum : 60,
    artifacts: state.artifacts.map((a) => a.trim()).filter(Boolean),
  };
}

export interface AutomationEditSeed {
  mode: "create" | "edit" | "duplicate";
  source?: Automation;
  defaultProjectPath?: string;
}

export function AutomationEditDrawer({
  seed,
  onClose,
}: {
  seed: AutomationEditSeed;
  onClose: () => void;
}) {
  const src = seed.source;
  const activeCwd = activeWorkspaceCwd();
  const loadProjectTargets = useAutomations((s) => s.loadProjectTargets);
  const projectTargetsByCwd = useAutomations((s) => s.projectTargetsByCwd);
  const saveAutomation = useAutomations((s) => s.save);

  const initialLocation: AutomationLocation =
    src?.location ?? (activeCwd || seed.defaultProjectPath ? "project-local" : "global");
  const initialProject =
    src?.projectPath ?? seed.defaultProjectPath ?? activeCwd ?? collectKnownProjectPaths()[0] ?? "";

  const [name, setName] = useState(() =>
    seed.mode === "duplicate" && src ? `${src.name} (${msg("副本")})` : (src?.name ?? ""),
  );
  const [description, setDescription] = useState(() => src?.description ?? "");
  const [location, setLocation] = useState<AutomationLocation>(initialLocation);
  const [projectPath, setProjectPath] = useState<string>(initialProject);
  const [cwd, setCwd] = useState(() => src?.cwd ?? ".");
  const [command, setCommand] = useState(() => src?.command ?? "");
  const [params, setParams] = useState<ParamDraft[]>(() => (src?.params ?? []).map(paramToDraft));
  const [envRows, setEnvRows] = useState<EnvDraft[]>(() =>
    Object.entries(src?.env ?? {}).map(([key, value]) => ({ id: nextRowId(), key, value })),
  );
  const [confirm, setConfirm] = useState(() => src?.confirm ?? false);
  const [timeoutText, setTimeoutText] = useState(() => String(src?.timeoutMinutes ?? 60));
  const [artifacts, setArtifacts] = useState<string[]>(() =>
    src?.artifacts.length ? [...src.artifacts] : [],
  );

  const [jsonMode, setJsonMode] = useState(false);
  const [jsonText, setJsonText] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const roots = new Set<string>();
    if (activeCwd) roots.add(activeCwd);
    if (initialProject) roots.add(initialProject);
    for (const p of collectKnownProjectPaths()) roots.add(p);
    for (const r of roots) {
      if (!projectTargetsByCwd[r]) {
        void loadProjectTargets(r);
      }
    }
  }, [activeCwd, initialProject, loadProjectTargets, projectTargetsByCwd]);

  const projectOptions = useMemo(() => {
    const byPath = new Map<string, AutomationProjectTarget>();
    for (const list of Object.values(projectTargetsByCwd)) {
      for (const item of list) {
        if (!byPath.has(item.path)) byPath.set(item.path, item);
      }
    }
    for (const p of collectKnownProjectPaths()) {
      if (!byPath.has(p)) {
        const base = p.split("/").filter(Boolean).pop() || p;
        byPath.set(p, { path: p, name: base, relPath: ".", isWorkspaceRoot: true });
      }
    }
    if (projectPath && !byPath.has(projectPath)) {
      const base = projectPath.split("/").filter(Boolean).pop() || projectPath;
      byPath.set(projectPath, { path: projectPath, name: base, relPath: ".", isWorkspaceRoot: true });
    }
    const items = [...byPath.values()];
    const parents = disambiguateProjectParents(items.map((i) => i.path));
    return items.map((item) => {
      const parent = parents.get(item.path);
      return {
        path: item.path,
        label: parent ? `${item.name} (${parent})` : item.name,
      };
    });
  }, [projectPath, projectTargetsByCwd]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const validateFields = (
    def: ReturnType<typeof buildDefinitionObject>,
    loc: AutomationLocation,
    proj: string,
  ): FieldErrors => {
    const next: FieldErrors = {};
    if (!def.name || def.name.length > 120) {
      next.name = msg("请输入 1–120 个字符的名称");
    }
    if (def.description.length > 1000) {
      next.description = msg("说明不能超过 1000 个字符");
    }
    if (loc !== "global" && !proj.trim()) {
      next.projectPath = msg("请选择归属项目");
    }
    const trimmedCwd = def.cwd.trim();
    if (loc !== "global") {
      if (trimmedCwd.startsWith("/") || trimmedCwd.startsWith("~")) {
        next.cwd = msg("项目脚本的工作目录必须相对于项目根目录");
      } else {
        let depth = 0;
        for (const seg of trimmedCwd.split(/[\\/]+/)) {
          if (!seg || seg === ".") continue;
          if (seg === "..") {
            depth -= 1;
            if (depth < 0) {
              next.cwd = msg("工作目录不能越出项目根目录");
              break;
            }
          } else {
            depth += 1;
          }
        }
      }
    }
    if (!def.command.trim()) {
      next.command = msg("请输入要执行的命令");
    }
    const seenParamKeys = new Set<string>();
    for (const p of def.params) {
      if (!PARAM_KEY_RE.test(p.key)) {
        next.params = msg("参数变量名需使用大写字母、数字或下划线（如 SKIP_TESTS）");
        break;
      }
      if (seenParamKeys.has(p.key)) {
        next.params = msg("参数变量名不能重复：{key}", { key: p.key });
        break;
      }
      seenParamKeys.add(p.key);
      if (p.type === "select" && (!p.options || p.options.length === 0)) {
        next.params = msg("下拉参数 {key} 至少需要一个选项", { key: p.key });
        break;
      }
      if (
        p.type === "select" &&
        typeof p.default === "string" &&
        p.default &&
        !p.options?.includes(p.default)
      ) {
        next.params = msg("下拉参数 {key} 的默认值必须在选项列表中", { key: p.key });
        break;
      }
    }
    if (def.env) {
      for (const k of Object.keys(def.env)) {
        if (!ENV_KEY_RE.test(k)) {
          next.env = msg("环境变量名格式无效：{key}", { key: k });
          break;
        }
        if (k.toUpperCase().startsWith("HELM_PARAM_")) {
          next.env = msg("环境变量不能使用保留前缀 HELM_PARAM_");
          break;
        }
        if (SECRET_KEY_RE.test(k)) {
          next.env = msg("环境变量 {key} 疑似密钥，请移除并改用本机 shell 环境", { key: k });
          break;
        }
      }
    }
    if (
      !Number.isInteger(def.timeoutMinutes) ||
      def.timeoutMinutes < 1 ||
      def.timeoutMinutes > 1440
    ) {
      next.timeoutMinutes = msg("超时时间需为 1–1440 之间的整数（分钟）");
    }
    if (loc === "project-shared") {
      for (const art of def.artifacts) {
        if (art.startsWith("/") || art.startsWith("~")) {
          next.artifacts = msg("随仓库共享的脚本不能使用本机绝对产物路径");
          break;
        }
      }
    }
    return next;
  };

  const applyJsonToForm = (rawText: string): ReturnType<typeof buildDefinitionObject> | null => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      setErrors({
        json: msg("JSON 格式错误：{message}", {
          message: err instanceof Error ? err.message : String(err),
        }),
      });
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setErrors({ json: msg("自动化定义必须是 JSON 对象") });
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const nextName = typeof obj.name === "string" ? obj.name : "";
    const nextDesc = typeof obj.description === "string" ? obj.description : "";
    const nextCmd = typeof obj.command === "string" ? obj.command : "";
    const nextCwd = typeof obj.cwd === "string" ? obj.cwd : ".";
    const nextParams: ParamDraft[] = Array.isArray(obj.params)
      ? obj.params
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .map((item) =>
            paramToDraft({
              key: typeof item.key === "string" ? item.key : "",
              label: typeof item.label === "string" ? item.label : "",
              type:
                item.type === "select" || item.type === "boolean" ? item.type : "text",
              default:
                typeof item.default === "string" || typeof item.default === "boolean"
                  ? item.default
                  : undefined,
              options: Array.isArray(item.options)
                ? item.options.map((o) => String(o))
                : undefined,
              required: item.required === true,
            }),
          )
      : [];
    const nextEnv: EnvDraft[] =
      obj.env && typeof obj.env === "object" && !Array.isArray(obj.env)
        ? Object.entries(obj.env as Record<string, unknown>).map(([k, v]) => ({
            id: nextRowId(),
            key: k,
            value: String(v ?? ""),
          }))
        : [];
    const nextConfirm = Boolean(obj.confirm);
    const nextTimeout =
      typeof obj.timeoutMinutes === "number" ? String(obj.timeoutMinutes) : "60";
    const nextArtifacts = Array.isArray(obj.artifacts)
      ? obj.artifacts.map((a) => String(a))
      : [];

    setName(nextName);
    setDescription(nextDesc);
    setCommand(nextCmd);
    setCwd(nextCwd);
    setParams(nextParams);
    setEnvRows(nextEnv);
    setConfirm(nextConfirm);
    setTimeoutText(nextTimeout);
    setArtifacts(nextArtifacts);

    return buildDefinitionObject({
      name: nextName,
      description: nextDesc,
      command: nextCmd,
      cwd: nextCwd,
      params: nextParams,
      envRows: nextEnv,
      confirm: nextConfirm,
      timeoutText: nextTimeout,
      artifacts: nextArtifacts,
    });
  };

  const toggleJsonMode = () => {
    if (!jsonMode) {
      const def = buildDefinitionObject({
        name,
        description,
        command,
        cwd,
        params,
        envRows,
        confirm,
        timeoutText,
        artifacts,
      });
      setJsonText(JSON.stringify(def, null, 2));
      setErrors({});
      setJsonMode(true);
    } else {
      const synced = applyJsonToForm(jsonText);
      if (synced) {
        setErrors({});
        setJsonMode(false);
      }
    }
  };

  const handleSave = async () => {
    let def: ReturnType<typeof buildDefinitionObject>;
    if (jsonMode) {
      const parsed = applyJsonToForm(jsonText);
      if (!parsed) return;
      def = parsed;
    } else {
      def = buildDefinitionObject({
        name,
        description,
        command,
        cwd,
        params,
        envRows,
        confirm,
        timeoutText,
        artifacts,
      });
    }
    const fieldErrs = validateFields(def, location, projectPath);
    if (Object.keys(fieldErrs).length > 0) {
      setErrors(fieldErrs);
      return;
    }
    setSaving(true);
    setErrors({});
    try {
      await saveAutomation({
        ...(seed.mode === "edit" && src ? { id: src.id } : {}),
        location,
        ...(location !== "global" ? { projectPath } : {}),
        definition: def,
      });
      onClose();
    } catch (err) {
      const message =
        err && typeof err === "object" && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      setErrors({ submit: message });
    } finally {
      setSaving(false);
    }
  };

  const inputCls =
    "w-full rounded-lg border border-line-default bg-canvas px-2.5 py-1.5 text-ui-sm text-ink outline-none transition-colors focus:border-line-strong";

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={seed.mode === "edit" ? msg("编辑自动化") : msg("新建自动化")}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-40 flex justify-end bg-black/28 backdrop-blur-[1.5px]"
    >
      <div className="flex h-full w-[min(560px,94vw)] flex-col border-l border-line bg-surface shadow-2xl">
        <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
          <h2 className="text-[15px] font-semibold text-ink">
            {seed.mode === "edit" ? msg("编辑自动化") : msg("新建自动化")}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={msg("关闭")}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconX size={15} />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {/* Save location selector (always visible in both Form and JSON views) */}
          <div className="space-y-2">
            <label className="block text-ui-xs font-medium text-muted">{msg("保存到")}</label>
            <div className="grid grid-cols-3 gap-1.5 rounded-xl bg-canvas p-1 border border-line/70">
              {(
                [
                  { id: "project-local", label: msg("本项目 · 仅本机") },
                  { id: "project-shared", label: msg("本项目 · 随仓库共享") },
                  { id: "global", label: msg("全局") },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setLocation(opt.id)}
                  className={`rounded-lg px-2 py-1.5 text-ui-xs font-medium transition-colors ${
                    location === opt.id
                      ? "bg-surface text-ink shadow-xs"
                      : "text-muted hover:text-ink"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            {location !== "global" && projectOptions.length > 0 && (
              <div className="pt-1">
                <select
                  aria-label={msg("归属项目")}
                  value={projectPath}
                  onChange={(e) => setProjectPath(e.target.value)}
                  className={inputCls}
                >
                  {projectOptions.map((opt) => (
                    <option key={opt.path} value={opt.path}>
                      {opt.label} — {opt.path}
                    </option>
                  ))}
                </select>
                {errors.projectPath && (
                  <p className="mt-1 text-ui-xs text-danger">{errors.projectPath}</p>
                )}
              </div>
            )}
            {location === "project-shared" && (
              <div className="flex items-start gap-2 rounded-lg bg-warn-soft/60 px-3 py-2 text-ui-xs text-warn">
                <IconAlertTriangle size={14} className="mt-0.5 shrink-0" />
                <span>{msg("会写入仓库 .helm/automations/ 目录随 Git 共享，请勿包含本机绝对路径或密钥。")}</span>
              </div>
            )}
          </div>

          {jsonMode ? (
            <div className="space-y-1.5">
              <label className="block text-ui-xs font-medium text-muted">
                {msg("定义 JSON（schema 1）")}
              </label>
              <textarea
                value={jsonText}
                onChange={(e) => setJsonText(e.target.value)}
                spellCheck={false}
                rows={18}
                className={`${inputCls} font-mono text-code leading-[1.55]`}
              />
              {errors.json && <p className="text-ui-xs text-danger">{errors.json}</p>}
              {Object.entries(errors)
                .filter(([k]) => k !== "json" && k !== "submit")
                .map(([k, v]) => (
                  <p key={k} className="text-ui-xs text-danger">
                    {v}
                  </p>
                ))}
            </div>
          ) : (
            <>
              <div className="space-y-1">
                <label className="block text-ui-xs font-medium text-muted">{msg("名称")}</label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={msg("例如：打包桌面应用")}
                  className={inputCls}
                />
                {errors.name && <p className="text-ui-xs text-danger">{errors.name}</p>}
              </div>

              <div className="space-y-1">
                <label className="block text-ui-xs font-medium text-muted">{msg("说明")}</label>
                <input
                  type="text"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder={msg("简要说明脚本用途（可选）")}
                  className={inputCls}
                />
                {errors.description && <p className="text-ui-xs text-danger">{errors.description}</p>}
              </div>

              <div className="space-y-1">
                <label className="block text-ui-xs font-medium text-muted">{msg("工作目录")}</label>
                <input
                  type="text"
                  value={cwd}
                  onChange={(e) => setCwd(e.target.value)}
                  placeholder={location === "global" ? msg("默认用户主目录（. 或绝对路径）") : "."}
                  className={`${inputCls} font-mono text-code`}
                />
                {errors.cwd && <p className="text-ui-xs text-danger">{errors.cwd}</p>}
              </div>

              <div className="space-y-1">
                <label className="block text-ui-xs font-medium text-muted">{msg("命令")}</label>
                <textarea
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  spellCheck={false}
                  rows={5}
                  placeholder="pnpm typecheck && pnpm test && pnpm tauri build"
                  className={`${inputCls} font-mono text-code leading-[1.55]`}
                />
                {errors.command && <p className="text-ui-xs text-danger">{errors.command}</p>}
              </div>

              {/* Parameters */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-ui-xs font-medium text-muted">{msg("参数")}</span>
                  <button
                    type="button"
                    onClick={() =>
                      setParams((prev) => [
                        ...prev,
                        {
                          id: nextRowId(),
                          key: "",
                          label: "",
                          type: "boolean",
                          defaultText: "",
                          defaultBool: false,
                          optionsText: "",
                          required: false,
                        },
                      ])
                    }
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    <IconPlus size={13} />
                    {msg("添加参数")}
                  </button>
                </div>
                {params.length > 0 && (
                  <p className="text-ui-xs text-subtle">
                    {msg("脚本中通过环境变量 $HELM_PARAM_<变量名> 读取（开关勾选时值为 1，未勾选不设置）。")}
                  </p>
                )}
                {params.map((row, idx) => (
                  <div key={row.id} className="space-y-2 rounded-xl border border-line/80 bg-canvas/60 p-3">
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        value={row.key}
                        onChange={(e) => {
                          const upper = e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "");
                          setParams((prev) =>
                            prev.map((item, i) => (i === idx ? { ...item, key: upper } : item)),
                          );
                        }}
                        placeholder="SKIP_TESTS"
                        className={`${inputCls} flex-1 font-mono text-code-sm`}
                      />
                      <input
                        type="text"
                        value={row.label}
                        onChange={(e) =>
                          setParams((prev) =>
                            prev.map((item, i) => (i === idx ? { ...item, label: e.target.value } : item)),
                          )
                        }
                        placeholder={msg("显示名称")}
                        className={`${inputCls} flex-1`}
                      />
                      <select
                        value={row.type}
                        onChange={(e) =>
                          setParams((prev) =>
                            prev.map((item, i) =>
                              i === idx
                                ? { ...item, type: e.target.value as ParamDraft["type"] }
                                : item,
                            ),
                          )
                        }
                        className="rounded-lg border border-line-default bg-canvas px-2 py-1.5 text-ui-xs text-ink outline-none"
                      >
                        <option value="boolean">{msg("开关")}</option>
                        <option value="text">{msg("文本")}</option>
                        <option value="select">{msg("下拉")}</option>
                      </select>
                      <button
                        type="button"
                        onClick={() => setParams((prev) => prev.filter((_, i) => i !== idx))}
                        aria-label={msg("移除参数")}
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-danger"
                      >
                        <IconTrash size={13.5} />
                      </button>
                    </div>
                    {row.type === "boolean" ? (
                      <label className="inline-flex items-center gap-2 text-ui-xs text-muted">
                        <input
                          type="checkbox"
                          checked={row.defaultBool}
                          onChange={(e) =>
                            setParams((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, defaultBool: e.target.checked } : item,
                              ),
                            )
                          }
                        />
                        {msg("默认开启")}
                      </label>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        {row.type === "select" && (
                          <input
                            type="text"
                            value={row.optionsText}
                            onChange={(e) =>
                              setParams((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, optionsText: e.target.value } : item,
                                ),
                              )
                            }
                            placeholder={msg("选项（用逗号分隔，如 debug, release）")}
                            className={`${inputCls} flex-1`}
                          />
                        )}
                        <input
                          type="text"
                          value={row.defaultText}
                          onChange={(e) =>
                            setParams((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, defaultText: e.target.value } : item,
                              ),
                            )
                          }
                          placeholder={msg("默认值（可选）")}
                          className={`${inputCls} flex-1`}
                        />
                        <label className="inline-flex shrink-0 items-center gap-1.5 text-ui-xs text-muted">
                          <input
                            type="checkbox"
                            checked={row.required}
                            onChange={(e) =>
                              setParams((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, required: e.target.checked } : item,
                                ),
                              )
                            }
                          />
                          {msg("必填")}
                        </label>
                      </div>
                    )}
                  </div>
                ))}
                {errors.params && <p className="text-ui-xs text-danger">{errors.params}</p>}
              </div>

              {/* Optional Non-Secret Environment Variables */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-ui-xs font-medium text-muted">{msg("环境变量（非密钥）")}</span>
                  <button
                    type="button"
                    onClick={() =>
                      setEnvRows((prev) => [...prev, { id: nextRowId(), key: "", value: "" }])
                    }
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    <IconPlus size={13} />
                    {msg("添加变量")}
                  </button>
                </div>
                {envRows.map((row, idx) => (
                  <div key={row.id} className="flex items-center gap-2">
                    <input
                      type="text"
                      value={row.key}
                      onChange={(e) =>
                        setEnvRows((prev) =>
                          prev.map((item, i) => (i === idx ? { ...item, key: e.target.value } : item)),
                        )
                      }
                      placeholder="RUST_LOG"
                      className={`${inputCls} w-44 font-mono text-code-sm`}
                    />
                    <input
                      type="text"
                      value={row.value}
                      onChange={(e) =>
                        setEnvRows((prev) =>
                          prev.map((item, i) => (i === idx ? { ...item, value: e.target.value } : item)),
                        )
                      }
                      placeholder="info"
                      className={`${inputCls} flex-1 font-mono text-code-sm`}
                    />
                    <button
                      type="button"
                      onClick={() => setEnvRows((prev) => prev.filter((_, i) => i !== idx))}
                      aria-label={msg("移除环境变量")}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-danger"
                    >
                      <IconTrash size={13.5} />
                    </button>
                  </div>
                ))}
                {errors.env && <p className="text-ui-xs text-danger">{errors.env}</p>}
              </div>

              {/* Confirm & Timeout */}
              <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-line/70 bg-canvas/50 px-3.5 py-2.5">
                <label className="inline-flex items-center gap-2 text-ui-sm text-ink">
                  <input
                    type="checkbox"
                    checked={confirm}
                    onChange={(e) => setConfirm(e.target.checked)}
                  />
                  {msg("运行前弹窗确认")}
                </label>
                <div className="flex items-center gap-2">
                  <span className="text-ui-xs text-muted">{msg("超时（分钟）")}</span>
                  <input
                    type="number"
                    min={1}
                    max={1440}
                    value={timeoutText}
                    onChange={(e) => setTimeoutText(e.target.value)}
                    className="w-20 rounded-lg border border-line-default bg-canvas px-2 py-1 text-ui-sm text-ink outline-none"
                  />
                </div>
              </div>
              {errors.timeoutMinutes && (
                <p className="text-ui-xs text-danger">{errors.timeoutMinutes}</p>
              )}

              {/* Artifact paths */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-ui-xs font-medium text-muted">{msg("产物路径")}</span>
                  <button
                    type="button"
                    onClick={() => setArtifacts((prev) => [...prev, ""])}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    <IconPlus size={13} />
                    {msg("添加产物")}
                  </button>
                </div>
                {artifacts.map((art, idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    <input
                      type="text"
                      value={art}
                      onChange={(e) =>
                        setArtifacts((prev) =>
                          prev.map((item, i) => (i === idx ? e.target.value : item)),
                        )
                      }
                      placeholder="src-tauri/target/release/bundle/macos/Helm.app"
                      className={`${inputCls} flex-1 font-mono text-code-sm`}
                    />
                    <button
                      type="button"
                      onClick={() => setArtifacts((prev) => prev.filter((_, i) => i !== idx))}
                      aria-label={msg("移除产物路径")}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-danger"
                    >
                      <IconTrash size={13.5} />
                    </button>
                  </div>
                ))}
                {errors.artifacts && <p className="text-ui-xs text-danger">{errors.artifacts}</p>}
              </div>
            </>
          )}

          {errors.submit && (
            <div role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-ui-sm text-danger">
              {errors.submit}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-line px-5 py-3.5">
          <button
            type="button"
            onClick={toggleJsonMode}
            className="rounded-lg px-2.5 py-1.5 text-ui-xs font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            {jsonMode ? msg("切换为表单编辑") : msg("以 JSON 编辑")}
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg px-3 py-1.5 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              {msg("取消")}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="rounded-lg bg-accent px-4 py-1.5 text-ui-sm font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {saving ? msg("保存中…") : msg("保存")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
