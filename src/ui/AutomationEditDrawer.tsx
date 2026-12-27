import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  bridge,
  type Automation,
  type AutomationLocation,
  type AutomationParam,
  type AutomationProjectTarget,
} from "../bridge";
import { activeWorkspaceCwd, collectKnownProjectPaths, useAutomations } from "../automations-store";
import { msg } from "../locale";
import { isImeComposing } from "./ime";
import { HoverHighlight, SelectionThumb } from "./SelectionMotion";
import { disambiguateProjectParents } from "./sidebar-entries";
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconFolder,
  IconFolderPlus,
  IconGitBranch,
  IconPlus,
  IconTrash,
  IconX,
} from "./Icons";

export interface ParamDraft {
  id: string;
  key: string;
  label: string;
  type: "text" | "select" | "boolean";
  defaultText: string;
  defaultBool: boolean;
  options: string[];
  required: boolean;
}

export interface EnvDraft {
  id: string;
  key: string;
  value: string;
}

interface ArtifactDraft {
  id: string;
  path: string;
}

export interface FieldErrors {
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

export interface AutomationDefinitionDraft {
  schema: 1;
  name: string;
  description: string;
  command: string;
  cwd: string;
  params: AutomationParam[];
  env?: Record<string, string>;
  confirm: boolean;
  timeoutMinutes: number;
  artifacts: string[];
}

export interface AutomationTemplatePreset {
  name: string;
  description: string;
  command: string;
  cwd?: string;
  confirm?: boolean;
  timeoutMinutes?: number;
  artifacts?: string[];
}

export interface AutomationEditSeed {
  mode: "create" | "edit" | "duplicate";
  source?: Automation;
  defaultProjectPath?: string;
  template?: AutomationTemplatePreset;
}

const PARAM_KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SECRET_KEY_RE = /KEY|TOKEN|SECRET|PASSWORD/i;

let rowSeq = 1;
function nextRowId(): string {
  rowSeq += 1;
  return `row-${rowSeq}`;
}

function normalizePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed === "/" ? "/" : trimmed.replace(/\/+$/, "");
}

function hasControlChars(value: string, allowNewlines = false): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0) return true;
    if (allowNewlines && (code === 9 || code === 10 || code === 13)) continue;
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function parseStrictTimeoutMinutes(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return 60;
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(num) || num < 1 || num > 1440) return null;
  return num;
}

function paramToDraft(param: AutomationParam): ParamDraft {
  return {
    id: nextRowId(),
    key: param.key,
    label: param.label,
    type: param.type,
    defaultText: typeof param.default === "string" ? param.default : "",
    defaultBool: param.default === true,
    options: param.options ? [...param.options] : [],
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
    const options = [...new Set(draft.options.map((s) => s.trim()).filter(Boolean))];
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
  artifacts: ArtifactDraft[];
}): AutomationDefinitionDraft {
  const env: Record<string, string> = {};
  for (const row of state.envRows) {
    const k = row.key.trim();
    if (k) env[k] = row.value;
  }
  const parsedTimeout = parseStrictTimeoutMinutes(state.timeoutText);
  return {
    schema: 1,
    name: state.name.trim(),
    description: state.description.trim(),
    command: state.command,
    cwd: state.cwd.trim() || ".",
    params: state.params
      .filter((p) => p.key.trim() || p.label.trim() || p.defaultText.trim() || p.options.some((o) => o.trim()))
      .map(draftToParam),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    confirm: state.confirm,
    timeoutMinutes: parsedTimeout ?? Number.NaN,
    artifacts: state.artifacts.map((a) => a.path.trim()).filter(Boolean),
  };
}

export function validateAutomationDraft(input: {
  definition: AutomationDefinitionDraft;
  location: AutomationLocation;
  projectPath: string;
  rawParams?: readonly ParamDraft[];
  rawEnvRows?: readonly EnvDraft[];
  rawTimeoutText?: string;
}): FieldErrors {
  const { definition: def, location: loc, projectPath: proj } = input;
  const next: FieldErrors = {};

  if (!def.name || def.name.length > 120 || hasControlChars(def.name, false)) {
    next.name = msg("请输入 1–120 个字符的名称");
  }
  if (def.description.length > 1000 || hasControlChars(def.description, true)) {
    next.description = msg("说明不能超过 1000 个字符");
  }
  if (loc !== "global" && !proj.trim()) {
    next.projectPath = msg("请选择归属项目");
  }

  const trimmedCwd = def.cwd.trim();
  if (hasControlChars(trimmedCwd, false)) {
    next.cwd = msg("工作目录包含无效字符");
  } else if (loc !== "global") {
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
  } else if (
    trimmedCwd !== "." &&
    trimmedCwd !== "~" &&
    !trimmedCwd.startsWith("~/") &&
    !trimmedCwd.startsWith("/")
  ) {
    let depth = 0;
    for (const seg of trimmedCwd.split(/[\\/]+/)) {
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        depth -= 1;
        if (depth < 0) {
          next.cwd = msg("相对工作目录不能越出起始目录");
          break;
        }
      } else {
        depth += 1;
      }
    }
  }

  if (!def.command.trim() || def.command.includes("\0")) {
    next.command = msg("请输入要执行的命令");
  }

  if (input.rawParams) {
    const hasEmptyRow = input.rawParams.some((row) => !row.key.trim());
    if (hasEmptyRow) {
      next.params = msg("请填写参数变量名，或移除未使用的参数行");
    }
  }
  if (!next.params) {
    if (def.params.length > 32) {
      next.params = msg("参数数量不能超过 32 个");
    } else {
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
        if (p.label.length > 80 || hasControlChars(p.label, false)) {
          next.params = msg("参数显示名称无效：{key}", { key: p.key });
          break;
        }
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
    }
  }

  if (input.rawEnvRows) {
    const seenRawKeys = new Set<string>();
    for (const row of input.rawEnvRows) {
      const k = row.key.trim();
      if (!k && row.value.trim()) {
        next.env = msg("请为已填写值的环境变量补充变量名");
        break;
      }
      if (!k) continue;
      if (seenRawKeys.has(k)) {
        next.env = msg("环境变量名不能重复：{key}", { key: k });
        break;
      }
      seenRawKeys.add(k);
    }
  }
  if (!next.env && def.env) {
    const entries = Object.entries(def.env);
    if (entries.length > 64) {
      next.env = msg("环境变量数量不能超过 64 个");
    } else {
      for (const [k, v] of entries) {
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
        if (v.includes("\0")) {
          next.env = msg("环境变量 {key} 的值包含无效字符", { key: k });
          break;
        }
      }
    }
  }

  if (input.rawTimeoutText !== undefined && parseStrictTimeoutMinutes(input.rawTimeoutText) === null) {
    next.timeoutMinutes = msg("超时时间需为 1–1440 之间的整数（分钟）");
  } else if (
    !Number.isInteger(def.timeoutMinutes) ||
    def.timeoutMinutes < 1 ||
    def.timeoutMinutes > 1440
  ) {
    next.timeoutMinutes = msg("超时时间需为 1–1440 之间的整数（分钟）");
  }

  if (def.artifacts.length > 32) {
    next.artifacts = msg("产物路径数量不能超过 32 个");
  } else {
    for (const art of def.artifacts) {
      if (hasControlChars(art, false)) {
        next.artifacts = msg("产物路径包含无效字符");
        break;
      }
      if (loc === "project-shared" && (art.startsWith("/") || art.startsWith("~"))) {
        next.artifacts = msg("随仓库共享的脚本不能使用本机绝对产物路径");
        break;
      }
    }
  }

  return next;
}

export function parseAutomationJsonDefinition(
  rawText: string,
): { ok: true; definition: AutomationDefinitionDraft } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      error: msg("JSON 格式错误：{message}", {
        message: err instanceof Error ? err.message : String(err),
      }),
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: msg("自动化定义必须是 JSON 对象") };
  }
  const obj = parsed as Record<string, unknown>;

  if (obj.schema !== undefined && obj.schema !== 1) {
    return { ok: false, error: msg("不支持的 schema 版本，目前仅支持 schema: 1") };
  }
  if (obj.name !== undefined && typeof obj.name !== "string") {
    return { ok: false, error: msg("字段 {field} 类型无效", { field: "name" }) };
  }
  if (obj.description !== undefined && typeof obj.description !== "string") {
    return { ok: false, error: msg("字段 {field} 类型无效", { field: "description" }) };
  }
  if (obj.command !== undefined && typeof obj.command !== "string") {
    return { ok: false, error: msg("字段 {field} 类型无效", { field: "command" }) };
  }
  if (obj.cwd !== undefined && typeof obj.cwd !== "string") {
    return { ok: false, error: msg("字段 {field} 类型无效", { field: "cwd" }) };
  }
  if (obj.confirm !== undefined && typeof obj.confirm !== "boolean") {
    return { ok: false, error: msg("字段 {field} 类型无效", { field: "confirm" }) };
  }

  let timeoutMinutes = 60;
  if (obj.timeoutMinutes !== undefined && obj.timeoutMinutes !== null) {
    if (
      typeof obj.timeoutMinutes !== "number" ||
      !Number.isInteger(obj.timeoutMinutes) ||
      obj.timeoutMinutes < 1 ||
      obj.timeoutMinutes > 1440
    ) {
      return { ok: false, error: msg("超时时间需为 1–1440 之间的整数（分钟）") };
    }
    timeoutMinutes = obj.timeoutMinutes;
  }

  const params: AutomationParam[] = [];
  if (obj.params !== undefined && obj.params !== null) {
    if (!Array.isArray(obj.params)) {
      return { ok: false, error: msg("字段 {field} 类型无效", { field: "params" }) };
    }
    for (const rawItem of obj.params) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
        return { ok: false, error: msg("字段 {field} 类型无效", { field: "params" }) };
      }
      const item = rawItem as Record<string, unknown>;
      if (typeof item.key !== "string") {
        return { ok: false, error: msg("参数变量名需使用大写字母、数字或下划线（如 SKIP_TESTS）") };
      }
      const key = item.key.trim();
      if (item.label !== undefined && typeof item.label !== "string") {
        return { ok: false, error: msg("字段 {field} 类型无效", { field: `params.${key}.label` }) };
      }
      const label = (typeof item.label === "string" && item.label.trim()) || key;
      if (item.type !== "text" && item.type !== "select" && item.type !== "boolean") {
        return {
          ok: false,
          error: msg("参数 {key} 的类型必须是 text、select 或 boolean", { key: key || "?" }),
        };
      }
      if (item.required !== undefined && typeof item.required !== "boolean") {
        return { ok: false, error: msg("字段 {field} 类型无效", { field: `params.${key}.required` }) };
      }
      if (item.type === "boolean") {
        if (item.default !== undefined && item.default !== null && typeof item.default !== "boolean") {
          return { ok: false, error: msg("参数 {key} 的默认值类型无效", { key }) };
        }
        params.push({
          key,
          label,
          type: "boolean",
          ...(typeof item.default === "boolean" ? { default: item.default } : {}),
        });
      } else if (item.type === "select") {
        if (!Array.isArray(item.options) || item.options.some((o) => typeof o !== "string")) {
          return { ok: false, error: msg("下拉参数 {key} 至少需要一个选项", { key }) };
        }
        const options = [...new Set(item.options.map((o) => o.trim()).filter(Boolean))];
        if (item.default !== undefined && item.default !== null && typeof item.default !== "string") {
          return { ok: false, error: msg("参数 {key} 的默认值类型无效", { key }) };
        }
        const defVal = typeof item.default === "string" ? item.default.trim() : "";
        params.push({
          key,
          label,
          type: "select",
          options,
          ...(defVal ? { default: defVal } : {}),
          ...(item.required === true ? { required: true } : {}),
        });
      } else {
        if (item.default !== undefined && item.default !== null && typeof item.default !== "string") {
          return { ok: false, error: msg("参数 {key} 的默认值类型无效", { key }) };
        }
        params.push({
          key,
          label,
          type: "text",
          ...(typeof item.default === "string" && item.default ? { default: item.default } : {}),
          ...(item.required === true ? { required: true } : {}),
        });
      }
    }
  }

  let env: Record<string, string> | undefined;
  if (obj.env !== undefined && obj.env !== null) {
    if (typeof obj.env !== "object" || Array.isArray(obj.env)) {
      return { ok: false, error: msg("字段 {field} 类型无效", { field: "env" }) };
    }
    const map: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj.env as Record<string, unknown>)) {
      if (typeof v !== "string") {
        return { ok: false, error: msg("环境变量 {key} 的值必须是字符串", { key: k }) };
      }
      map[k] = v;
    }
    if (Object.keys(map).length > 0) env = map;
  }

  const artifacts: string[] = [];
  if (obj.artifacts !== undefined && obj.artifacts !== null) {
    if (!Array.isArray(obj.artifacts) || obj.artifacts.some((a) => typeof a !== "string")) {
      return { ok: false, error: msg("产物路径必须是字符串列表") };
    }
    for (const a of obj.artifacts) {
      const trimmed = a.trim();
      if (trimmed) artifacts.push(trimmed);
    }
  }

  return {
    ok: true,
    definition: {
      schema: 1,
      name: typeof obj.name === "string" ? obj.name.trim() : "",
      description: typeof obj.description === "string" ? obj.description.trim() : "",
      command: typeof obj.command === "string" ? obj.command : "",
      cwd: typeof obj.cwd === "string" && obj.cwd.trim() ? obj.cwd.trim() : ".",
      params,
      ...(env ? { env } : {}),
      confirm: obj.confirm === true,
      timeoutMinutes,
      artifacts,
    },
  };
}

function DrawerSwitch({
  checked,
  ariaLabel,
  onToggle,
}: {
  checked: boolean;
  ariaLabel: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={ariaLabel}
      aria-checked={checked}
      onClick={onToggle}
      className="setting-switch focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/60"
    >
      <span aria-hidden="true" />
    </button>
  );
}

export function AutomationEditDrawer({
  seed,
  onClose,
}: {
  seed: AutomationEditSeed;
  onClose: () => void;
}) {
  const src = seed.source;
  const tpl = seed.template;
  const activeCwd = activeWorkspaceCwd();
  const loadProjectTargets = useAutomations((s) => s.loadProjectTargets);
  const projectTargetsByCwd = useAutomations((s) => s.projectTargetsByCwd);
  const saveAutomation = useAutomations((s) => s.save);

  const initialLocation: AutomationLocation =
    src?.location ?? (activeCwd || seed.defaultProjectPath ? "project-local" : "global");
  const initialProject = normalizePath(
    src?.projectPath ?? seed.defaultProjectPath ?? activeCwd ?? collectKnownProjectPaths()[0] ?? "",
  );

  const [name, setName] = useState(() =>
    seed.mode === "duplicate" && src
      ? `${src.name} (${msg("副本")})`
      : (src?.name ?? tpl?.name ?? ""),
  );
  const [description, setDescription] = useState(() => src?.description ?? tpl?.description ?? "");
  const [location, setLocation] = useState<AutomationLocation>(initialLocation);
  const [projectPath, setProjectPath] = useState<string>(initialProject);
  const [cwd, setCwd] = useState(() => src?.cwd ?? tpl?.cwd ?? ".");
  const [command, setCommand] = useState(() => src?.command ?? tpl?.command ?? "");
  const [params, setParams] = useState<ParamDraft[]>(() => (src?.params ?? []).map(paramToDraft));
  const [envRows, setEnvRows] = useState<EnvDraft[]>(() =>
    Object.entries(src?.env ?? {}).map(([key, value]) => ({ id: nextRowId(), key, value })),
  );
  const [confirm, setConfirm] = useState(() => src?.confirm ?? tpl?.confirm ?? false);
  const [timeoutText, setTimeoutText] = useState(() =>
    String(src?.timeoutMinutes ?? tpl?.timeoutMinutes ?? 60),
  );
  const [artifacts, setArtifacts] = useState<ArtifactDraft[]>(() =>
    (src?.artifacts ?? tpl?.artifacts ?? []).map((path) => ({ id: nextRowId(), path })),
  );

  const [jsonMode, setJsonMode] = useState(false);
  const [jsonText, setJsonText] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [saving, setSaving] = useState(false);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);

  const nameInputRef = useRef<HTMLInputElement>(null);
  const projectMenuRootRef = useRef<HTMLDivElement>(null);
  const paramsSectionRef = useRef<HTMLElement>(null);
  const envSectionRef = useRef<HTMLElement>(null);
  const artifactsSectionRef = useRef<HTMLElement>(null);
  const handleSaveRef = useRef<() => Promise<void>>(async () => {});

  const scrollSectionIntoView = (ref: React.RefObject<HTMLElement | null>) => {
    requestAnimationFrame(() => {
      ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  };

  useEffect(() => {
    if (seed.mode !== "edit") {
      const raf = requestAnimationFrame(() => {
        nameInputRef.current?.focus();
      });
      return () => cancelAnimationFrame(raf);
    }
  }, [seed.mode]);

  useEffect(() => {
    const roots = new Set<string>();
    if (activeCwd) roots.add(normalizePath(activeCwd));
    if (initialProject) roots.add(initialProject);
    for (const p of collectKnownProjectPaths()) roots.add(normalizePath(p));
    for (const r of roots) {
      if (r && !projectTargetsByCwd[r]) {
        void loadProjectTargets(r);
      }
    }
  }, [activeCwd, initialProject, loadProjectTargets, projectTargetsByCwd]);

  // Reconcile symlinked paths (e.g. /tmp/ws -> /private/tmp/ws) once canonical targets arrive.
  useEffect(() => {
    if (!projectPath) return;
    const directTargets = projectTargetsByCwd[projectPath];
    const canonicalRoot = directTargets?.find((t) => t.isWorkspaceRoot)?.path;
    if (canonicalRoot && normalizePath(canonicalRoot) !== normalizePath(projectPath)) {
      setProjectPath(normalizePath(canonicalRoot));
    }
  }, [projectPath, projectTargetsByCwd]);

  const projectOptions = useMemo(() => {
    const byPath = new Map<string, AutomationProjectTarget>();
    const rawRootAliases = new Set<string>();
    for (const [rawKey, list] of Object.entries(projectTargetsByCwd)) {
      const canonicalRoot = list.find((t) => t.isWorkspaceRoot)?.path;
      if (canonicalRoot && normalizePath(canonicalRoot) !== normalizePath(rawKey)) {
        rawRootAliases.add(normalizePath(rawKey));
      }
      for (const item of list) {
        const norm = normalizePath(item.path);
        if (!norm) continue;
        const prev = byPath.get(norm);
        if (!prev || (!item.isWorkspaceRoot && prev.isWorkspaceRoot)) {
          byPath.set(norm, { ...item, path: norm });
        }
      }
    }
    for (const p of collectKnownProjectPaths()) {
      const norm = normalizePath(p);
      if (norm && !byPath.has(norm) && !rawRootAliases.has(norm)) {
        const base = norm.split("/").filter(Boolean).pop() || norm;
        byPath.set(norm, { path: norm, name: base, relPath: ".", isWorkspaceRoot: true });
      }
    }
    const normSelected = normalizePath(projectPath);
    if (normSelected && !byPath.has(normSelected) && !rawRootAliases.has(normSelected)) {
      const base = normSelected.split("/").filter(Boolean).pop() || normSelected;
      byPath.set(normSelected, {
        path: normSelected,
        name: base,
        relPath: ".",
        isWorkspaceRoot: true,
      });
    }
    const items = [...byPath.values()];
    const parents = disambiguateProjectParents(items.map((i) => i.path));
    return items.map((item) => {
      const parent = parents.get(item.path);
      return {
        path: item.path,
        name: item.name,
        label: parent ? `${item.name} (${parent})` : item.name,
        isSubRepo: !item.isWorkspaceRoot && item.relPath !== ".",
        relPath: item.relPath,
      };
    });
  }, [projectPath, projectTargetsByCwd]);

  const selectedProjectOption = useMemo(
    () => projectOptions.find((opt) => opt.path === normalizePath(projectPath)),
    [projectOptions, projectPath],
  );

  useEffect(() => {
    if (!projectMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (!projectMenuRootRef.current?.contains(event.target as Node)) {
        setProjectMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [projectMenuOpen]);

  const pickProjectDirectory = async () => {
    setProjectMenuOpen(false);
    const picked = await bridge.pickDirectory();
    if (picked) {
      const norm = normalizePath(picked);
      setProjectPath(norm);
      setErrors((prev) => ({ ...prev, projectPath: undefined }));
      void loadProjectTargets(norm);
    }
  };

  const applyJsonToForm = (rawText: string): AutomationDefinitionDraft | null => {
    const res = parseAutomationJsonDefinition(rawText);
    if (!res.ok) {
      setErrors({ json: res.error });
      return null;
    }
    const def = res.definition;
    setName(def.name);
    setDescription(def.description);
    setCommand(def.command);
    setCwd(def.cwd);
    setParams(def.params.map(paramToDraft));
    setEnvRows(
      Object.entries(def.env ?? {}).map(([k, v]) => ({
        id: nextRowId(),
        key: k,
        value: v,
      })),
    );
    setConfirm(def.confirm);
    setTimeoutText(String(def.timeoutMinutes));
    setArtifacts(def.artifacts.map((path) => ({ id: nextRowId(), path })));
    return def;
  };

  const toggleJsonMode = () => {
    if (!jsonMode) {
      const preflightErrors: FieldErrors = {};
      if (parseStrictTimeoutMinutes(timeoutText) === null) {
        preflightErrors.timeoutMinutes = msg("超时时间需为 1–1440 之间的整数（分钟）");
      }
      if (params.some((row) => !row.key.trim())) {
        preflightErrors.params = msg("请填写参数变量名，或移除未使用的参数行");
      }
      const seenEnv = new Set<string>();
      for (const row of envRows) {
        const k = row.key.trim();
        if (!k && row.value.trim()) {
          preflightErrors.env = msg("请为已填写值的环境变量补充变量名");
          break;
        }
        if (k && seenEnv.has(k)) {
          preflightErrors.env = msg("环境变量名不能重复：{key}", { key: k });
          break;
        }
        if (k) seenEnv.add(k);
      }
      if (Object.keys(preflightErrors).length > 0) {
        setErrors((prev) => ({ ...prev, ...preflightErrors }));
        return;
      }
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
    let def: AutomationDefinitionDraft;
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
    const fieldErrs = validateAutomationDraft({
      definition: def,
      location,
      projectPath,
      ...(jsonMode
        ? {}
        : {
            rawParams: params,
            rawEnvRows: envRows,
            rawTimeoutText: timeoutText,
          }),
    });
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
        ...(location !== "global" ? { projectPath: normalizePath(projectPath) } : {}),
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
  handleSaveRef.current = handleSave;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (isImeComposing(event) || event.defaultPrevented) return;
      if (
        (event.metaKey || event.ctrlKey) &&
        (event.key === "Enter" || event.key.toLowerCase() === "s")
      ) {
        if (!saving) {
          event.preventDefault();
          void handleSaveRef.current();
        }
        return;
      }
      if (event.key === "Escape") {
        if (projectMenuOpen) {
          event.preventDefault();
          event.stopPropagation();
          setProjectMenuOpen(false);
          return;
        }
        if (!saving) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, projectMenuOpen, saving]);

  const inputCls = "drawer-field w-full px-2.5 py-1.5 text-ui-sm outline-none placeholder:text-subtle";

  const drawerNode = (
    <div
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
      className="helm-modal-backdrop fixed inset-0 z-50 flex justify-end bg-black/26 backdrop-blur-[2px]"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={seed.mode === "edit" ? msg("编辑自动化") : msg("新建自动化")}
        onMouseDown={(e) => e.stopPropagation()}
        className="helm-drawer-panel flex h-full w-[min(560px,94vw)] flex-col text-ink outline-none"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-line px-5 py-3.5">
          <h2 className="text-[15px] font-semibold tracking-tight text-ink">
            {seed.mode === "edit" ? msg("编辑自动化") : msg("新建自动化")}
          </h2>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label={msg("关闭")}
            title={msg("关闭 (Esc)")}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
          >
            <IconX size={15} />
          </button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {/* Section 1: Save location & target project */}
          <section className="space-y-2.5">
            <label className="block text-ui-xs font-medium text-muted">{msg("保存到")}</label>
            <div className="seg-track grid w-full grid-cols-3 p-[3px]">
              <SelectionThumb value={location} />
              {(
                [
                  { id: "project-local", label: msg("本项目 · 仅本机") },
                  { id: "project-shared", label: msg("本项目 · 随仓库共享") },
                  { id: "global", label: msg("全局") },
                ] as const
              ).map((opt) => {
                const active = location === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setLocation(opt.id);
                      setProjectMenuOpen(false);
                    }}
                    className={`rounded-[7px] px-2 py-1.5 text-center text-ui-xs transition-colors ${
                      active
                        ? "seg-thumb font-medium text-ink-strong"
                        : "text-muted hover:text-ink"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            {location !== "global" && (
              <div className="space-y-1.5 pt-0.5">
                {projectOptions.length > 0 ? (
                  <div ref={projectMenuRootRef} className="relative">
                    <button
                      type="button"
                      aria-haspopup="listbox"
                      aria-expanded={projectMenuOpen}
                      aria-label={msg("归属项目")}
                      onClick={() => setProjectMenuOpen((v) => !v)}
                      className="drawer-field flex h-9 w-full items-center justify-between gap-2 px-3 text-left text-ui-sm"
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-2">
                        {selectedProjectOption?.isSubRepo ? (
                          <IconGitBranch size={13.5} className="shrink-0 text-muted" />
                        ) : (
                          <IconFolder size={13.5} className="shrink-0 text-muted" />
                        )}
                        <span className="shrink-0 font-medium text-ink">
                          {selectedProjectOption?.label ??
                            (projectPath.split("/").filter(Boolean).pop() || msg("请选择归属项目"))}
                        </span>
                        {projectPath && (
                          <span className="min-w-0 truncate font-mono text-code-sm text-subtle">
                            {projectPath}
                          </span>
                        )}
                      </span>
                      <IconChevronDown
                        size={13.5}
                        className={`shrink-0 text-muted transition-transform duration-150 ${
                          projectMenuOpen ? "rotate-180" : ""
                        }`}
                      />
                    </button>

                    {projectMenuOpen && (
                      <div
                        role="listbox"
                        aria-label={msg("归属项目")}
                        className="popover-panel absolute left-0 right-0 top-[calc(100%+6px)] z-30 max-h-64 overflow-y-auto p-1.5"
                      >
                        <HoverHighlight />
                        {projectOptions.map((opt) => {
                          const isSelected = opt.path === normalizePath(projectPath);
                          return (
                            <button
                              key={opt.path}
                              type="button"
                              role="option"
                              aria-selected={isSelected}
                              onClick={() => {
                                setProjectPath(opt.path);
                                setProjectMenuOpen(false);
                                if (errors.projectPath) {
                                  setErrors((prev) => ({ ...prev, projectPath: undefined }));
                                }
                              }}
                              className="menu-option flex w-full items-center justify-between gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors focus:outline-none"
                            >
                              <span className="flex min-w-0 flex-1 flex-col">
                                <span className="flex items-center gap-1.5 text-ui-sm text-ink">
                                  {opt.isSubRepo ? (
                                    <IconGitBranch size={13} className="shrink-0 text-muted" />
                                  ) : (
                                    <IconFolder size={13} className="shrink-0 text-muted" />
                                  )}
                                  <span className="truncate font-medium">{opt.label}</span>
                                </span>
                                <span className="truncate pl-5 font-mono text-code-sm text-subtle">
                                  {opt.path}
                                </span>
                              </span>
                              <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                                {isSelected && <IconCheck size={13} className="text-ink-strong" />}
                              </span>
                            </button>
                          );
                        })}
                        <div className="my-1 border-t border-line" />
                        <button
                          type="button"
                          onClick={() => void pickProjectDirectory()}
                          className="menu-option flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui-sm text-muted transition-colors hover:text-ink"
                        >
                          <IconFolderPlus size={13.5} className="shrink-0" />
                          <span>{msg("选择项目目录…")}</span>
                        </button>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="drawer-group flex items-center justify-between gap-2 px-3 py-2 text-ui-xs text-muted">
                    <span>{msg("尚未打开任何项目")}</span>
                    <button
                      type="button"
                      onClick={() => void pickProjectDirectory()}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-line-default bg-surface-2 px-2.5 py-1 font-medium text-ink transition-colors hover:border-line-strong hover:bg-hover"
                    >
                      <IconFolderPlus size={12.5} />
                      {msg("选择项目目录…")}
                    </button>
                  </div>
                )}
                {errors.projectPath && (
                  <p className="text-ui-xs text-danger">{errors.projectPath}</p>
                )}
              </div>
            )}

            {location === "project-shared" && (
              <div className="flex items-start gap-2 rounded-lg border border-warn/25 bg-warn-soft/55 px-3 py-2 text-ui-xs text-warn">
                <IconAlertTriangle size={13.5} className="mt-0.5 shrink-0" />
                <span>{msg("会写入仓库 .helm/automations/ 目录随 Git 共享，请勿包含本机绝对路径或密钥。")}</span>
              </div>
            )}
          </section>

          {jsonMode ? (
            <section className="space-y-1.5">
              <label className="block text-ui-xs font-medium text-muted">
                {msg("定义 JSON（schema 1）")}
              </label>
              <textarea
                value={jsonText}
                onChange={(e) => {
                  setJsonText(e.target.value);
                  if (errors.json) setErrors((prev) => ({ ...prev, json: undefined }));
                }}
                spellCheck={false}
                rows={18}
                className={`${inputCls} font-mono text-code leading-[1.55]`}
              />
              {errors.json && <p className="text-ui-xs text-danger">{errors.json}</p>}
              {Object.entries(errors)
                .filter(([k, v]) => Boolean(v) && k !== "json" && k !== "submit" && k !== "projectPath")
                .map(([k, v]) => (
                  <p key={k} className="text-ui-xs text-danger">
                    {v}
                  </p>
                ))}
            </section>
          ) : (
            <>
              {/* Section 2: Core definition */}
              <section className="space-y-3.5">
                <div className="space-y-1.5">
                  <label className="block text-ui-xs font-medium text-muted">{msg("名称")}</label>
                  <input
                    ref={nameInputRef}
                    type="text"
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value);
                      if (errors.name) setErrors((prev) => ({ ...prev, name: undefined }));
                    }}
                    placeholder={msg("例如：打包桌面应用")}
                    className={inputCls}
                  />
                  {errors.name && <p className="text-ui-xs text-danger">{errors.name}</p>}
                </div>

                <div className="space-y-1.5">
                  <label className="block text-ui-xs font-medium text-muted">{msg("说明")}</label>
                  <input
                    type="text"
                    value={description}
                    onChange={(e) => {
                      setDescription(e.target.value);
                      if (errors.description) {
                        setErrors((prev) => ({ ...prev, description: undefined }));
                      }
                    }}
                    placeholder={msg("简要说明脚本用途（可选）")}
                    className={inputCls}
                  />
                  {errors.description && (
                    <p className="text-ui-xs text-danger">{errors.description}</p>
                  )}
                </div>

                <div className="space-y-1.5">
                  <label className="block text-ui-xs font-medium text-muted">{msg("命令")}</label>
                  <textarea
                    value={command}
                    onChange={(e) => {
                      setCommand(e.target.value);
                      if (errors.command) setErrors((prev) => ({ ...prev, command: undefined }));
                    }}
                    spellCheck={false}
                    rows={3}
                    placeholder="pnpm typecheck && pnpm test && pnpm tauri build"
                    className={`${inputCls} resize-y py-2 font-mono text-code leading-[1.55]`}
                  />
                  {errors.command && <p className="text-ui-xs text-danger">{errors.command}</p>}
                </div>

                <div className="space-y-1.5">
                  <label className="block text-ui-xs font-medium text-muted">{msg("工作目录")}</label>
                  <input
                    type="text"
                    value={cwd}
                    onChange={(e) => {
                      setCwd(e.target.value);
                      if (errors.cwd) setErrors((prev) => ({ ...prev, cwd: undefined }));
                    }}
                    placeholder={location === "global" ? msg("默认用户主目录（. 或绝对路径）") : "."}
                    className={`${inputCls} font-mono text-code-sm`}
                  />
                  {errors.cwd && <p className="text-ui-xs text-danger">{errors.cwd}</p>}
                </div>
              </section>

              {/* Section 3: Execution policy (clean unified group card) */}
              <section className="space-y-1.5">
                <span className="block text-ui-xs font-medium text-muted">{msg("执行策略")}</span>
                <div className="drawer-group divide-y divide-line px-3.5">
                  <div className="flex items-center justify-between gap-4 py-2.5">
                    <div className="min-w-0">
                      <div className="text-ui-sm text-ink">{msg("运行前弹窗确认")}</div>
                      <div className="text-ui-xs text-subtle">
                        {msg("点击运行时先核对命令与参数再启动")}
                      </div>
                    </div>
                    <DrawerSwitch
                      checked={confirm}
                      ariaLabel={msg("运行前弹窗确认")}
                      onToggle={() => setConfirm((v) => !v)}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-4 py-2.5">
                    <div className="min-w-0">
                      <div className="text-ui-sm text-ink">{msg("超时限制")}</div>
                      <div className="text-ui-xs text-subtle">{msg("超时后自动终止进程组（1–1440 分钟）")}</div>
                    </div>
                    <label className="drawer-field inline-flex h-8 shrink-0 items-center gap-1.5 px-2.5">
                      <input
                        type="text"
                        inputMode="numeric"
                        aria-label={msg("超时（分钟）")}
                        value={timeoutText}
                        onChange={(e) => {
                          const cleaned = e.target.value.replace(/[^\d]/g, "").slice(0, 4);
                          setTimeoutText(cleaned);
                          if (errors.timeoutMinutes) {
                            setErrors((prev) => ({ ...prev, timeoutMinutes: undefined }));
                          }
                        }}
                        placeholder="60"
                        className="w-11 bg-transparent text-right font-mono text-ui-sm tabular-nums text-ink outline-none placeholder:text-subtle"
                      />
                      <span className="text-ui-xs text-muted">{msg("分钟")}</span>
                    </label>
                  </div>
                </div>
                {errors.timeoutMinutes && (
                  <p className="text-ui-xs text-danger">{errors.timeoutMinutes}</p>
                )}
              </section>

              {/* Section 4: Parameters */}
              <section ref={paramsSectionRef} className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-ui-xs font-medium text-muted">{msg("参数")}</span>
                  <button
                    type="button"
                    onClick={() => {
                      setParams((prev) => [
                        ...prev,
                        {
                          id: nextRowId(),
                          key: "",
                          label: "",
                          type: "boolean",
                          defaultText: "",
                          defaultBool: false,
                          options: [],
                          required: false,
                        },
                      ]);
                      if (errors.params) setErrors((prev) => ({ ...prev, params: undefined }));
                      scrollSectionIntoView(paramsSectionRef);
                    }}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    <IconPlus size={12.5} />
                    {msg("添加参数")}
                  </button>
                </div>
                {params.length > 0 && (
                  <p className="text-ui-xs text-subtle">
                    {msg("脚本中通过环境变量 $HELM_PARAM_<变量名> 读取（开关勾选时值为 1，未勾选不设置）。")}
                  </p>
                )}
                {params.map((row, idx) => (
                  <div key={row.id} className="drawer-group space-y-2.5 p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        value={row.key}
                        onChange={(e) => {
                          const upper = e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "");
                          setParams((prev) =>
                            prev.map((item, i) => (i === idx ? { ...item, key: upper } : item)),
                          );
                          if (errors.params) setErrors((prev) => ({ ...prev, params: undefined }));
                        }}
                        placeholder="SKIP_TESTS"
                        className={`${inputCls} min-w-[120px] flex-1 font-mono text-code-sm`}
                      />
                      <input
                        type="text"
                        value={row.label}
                        onChange={(e) =>
                          setParams((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, label: e.target.value } : item,
                            ),
                          )
                        }
                        placeholder={msg("显示名称")}
                        className={`${inputCls} min-w-[120px] flex-1`}
                      />
                      <div className="seg-track shrink-0 p-0.5">
                        {(
                          [
                            { id: "boolean", label: msg("开关") },
                            { id: "text", label: msg("文本") },
                            { id: "select", label: msg("下拉") },
                          ] as const
                        ).map((tOpt) => (
                          <button
                            key={tOpt.id}
                            type="button"
                            aria-pressed={row.type === tOpt.id}
                            onClick={() => {
                              setParams((prev) =>
                                prev.map((item, i) =>
                                  i === idx
                                    ? {
                                        ...item,
                                        type: tOpt.id,
                                        options:
                                          tOpt.id === "select" && item.options.length === 0
                                            ? [""]
                                            : item.options,
                                      }
                                    : item,
                                ),
                              );
                            }}
                            className={`rounded-[6px] px-2 py-1 text-ui-xs transition-colors ${
                              row.type === tOpt.id
                                ? "seg-thumb font-medium text-ink-strong"
                                : "text-muted hover:text-ink"
                            }`}
                          >
                            {tOpt.label}
                          </button>
                        ))}
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setParams((prev) => prev.filter((_, i) => i !== idx));
                          if (errors.params) setErrors((prev) => ({ ...prev, params: undefined }));
                        }}
                        aria-label={msg("移除参数")}
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-danger"
                      >
                        <IconTrash size={13.5} />
                      </button>
                    </div>

                    {row.type === "boolean" ? (
                      <div className="flex items-center justify-between pt-0.5">
                        <span className="text-ui-xs text-muted">{msg("默认开启")}</span>
                        <DrawerSwitch
                          checked={row.defaultBool}
                          ariaLabel={msg("默认开启")}
                          onToggle={() =>
                            setParams((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, defaultBool: !item.defaultBool } : item,
                              ),
                            )
                          }
                        />
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {row.type === "select" && (
                          <div className="space-y-1.5">
                            {row.options.map((opt, optIdx) => (
                              <div key={optIdx} className="flex items-center gap-1.5">
                                <input
                                  type="text"
                                  value={opt}
                                  onChange={(e) =>
                                    setParams((prev) =>
                                      prev.map((item, i) =>
                                        i === idx
                                          ? {
                                              ...item,
                                              options: item.options.map((v, j) =>
                                                j === optIdx ? e.target.value : v,
                                              ),
                                            }
                                          : item,
                                      ),
                                    )
                                  }
                                  placeholder={msg("选项值（如 debug）")}
                                  className={`${inputCls} flex-1`}
                                />
                                <button
                                  type="button"
                                  onClick={() =>
                                    setParams((prev) =>
                                      prev.map((item, i) =>
                                        i === idx
                                          ? {
                                              ...item,
                                              options: item.options.filter((_, j) => j !== optIdx),
                                            }
                                          : item,
                                      ),
                                    )
                                  }
                                  aria-label={msg("移除选项")}
                                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-danger"
                                >
                                  <IconX size={13} />
                                </button>
                              </div>
                            ))}
                            <button
                              type="button"
                              onClick={() =>
                                setParams((prev) =>
                                  prev.map((item, i) =>
                                    i === idx ? { ...item, options: [...item.options, ""] } : item,
                                  ),
                                )
                              }
                              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
                            >
                              <IconPlus size={12} />
                              {msg("添加选项")}
                            </button>
                          </div>
                        )}
                        <div className="flex flex-wrap items-center gap-3">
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
                          <div className="flex shrink-0 items-center gap-2">
                            <span className="text-ui-xs text-muted">{msg("必填")}</span>
                            <DrawerSwitch
                              checked={row.required}
                              ariaLabel={msg("必填")}
                              onToggle={() =>
                                setParams((prev) =>
                                  prev.map((item, i) =>
                                    i === idx ? { ...item, required: !item.required } : item,
                                  ),
                                )
                              }
                            />
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                ))}
                {errors.params && <p className="text-ui-xs text-danger">{errors.params}</p>}
              </section>

              {/* Section 5: Non-Secret Environment Variables */}
              <section ref={envSectionRef} className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-ui-xs font-medium text-muted">
                    {msg("环境变量（非密钥）")}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setEnvRows((prev) => [...prev, { id: nextRowId(), key: "", value: "" }]);
                      if (errors.env) setErrors((prev) => ({ ...prev, env: undefined }));
                      scrollSectionIntoView(envSectionRef);
                    }}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    <IconPlus size={12.5} />
                    {msg("添加变量")}
                  </button>
                </div>
                {envRows.map((row, idx) => (
                  <div key={row.id} className="flex items-center gap-2">
                    <input
                      type="text"
                      value={row.key}
                      onChange={(e) => {
                        setEnvRows((prev) =>
                          prev.map((item, i) =>
                            i === idx ? { ...item, key: e.target.value } : item,
                          ),
                        );
                        if (errors.env) setErrors((prev) => ({ ...prev, env: undefined }));
                      }}
                      placeholder="RUST_LOG"
                      className={`${inputCls} w-44 font-mono text-code-sm`}
                    />
                    <input
                      type="text"
                      value={row.value}
                      onChange={(e) => {
                        setEnvRows((prev) =>
                          prev.map((item, i) =>
                            i === idx ? { ...item, value: e.target.value } : item,
                          ),
                        );
                        if (errors.env) setErrors((prev) => ({ ...prev, env: undefined }));
                      }}
                      placeholder="info"
                      className={`${inputCls} flex-1 font-mono text-code-sm`}
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setEnvRows((prev) => prev.filter((_, i) => i !== idx));
                        if (errors.env) setErrors((prev) => ({ ...prev, env: undefined }));
                      }}
                      aria-label={msg("移除环境变量")}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-danger"
                    >
                      <IconTrash size={13.5} />
                    </button>
                  </div>
                ))}
                {errors.env && <p className="text-ui-xs text-danger">{errors.env}</p>}
              </section>

              {/* Section 6: Artifact paths */}
              <section ref={artifactsSectionRef} className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-ui-xs font-medium text-muted">{msg("产物路径")}</span>
                  <button
                    type="button"
                    onClick={() => {
                      setArtifacts((prev) => [...prev, { id: nextRowId(), path: "" }]);
                      if (errors.artifacts) {
                        setErrors((prev) => ({ ...prev, artifacts: undefined }));
                      }
                      scrollSectionIntoView(artifactsSectionRef);
                    }}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    <IconPlus size={12.5} />
                    {msg("添加产物")}
                  </button>
                </div>
                {artifacts.map((art, idx) => (
                  <div key={art.id} className="flex items-center gap-2">
                    <input
                      type="text"
                      value={art.path}
                      onChange={(e) => {
                        setArtifacts((prev) =>
                          prev.map((item, i) =>
                            i === idx ? { ...item, path: e.target.value } : item,
                          ),
                        );
                        if (errors.artifacts) {
                          setErrors((prev) => ({ ...prev, artifacts: undefined }));
                        }
                      }}
                      placeholder="src-tauri/target/release/bundle/macos/Helm.app"
                      className={`${inputCls} flex-1 font-mono text-code-sm`}
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setArtifacts((prev) => prev.filter((_, i) => i !== idx));
                        if (errors.artifacts) {
                          setErrors((prev) => ({ ...prev, artifacts: undefined }));
                        }
                      }}
                      aria-label={msg("移除产物路径")}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-danger"
                    >
                      <IconTrash size={13.5} />
                    </button>
                  </div>
                ))}
                {errors.artifacts && <p className="text-ui-xs text-danger">{errors.artifacts}</p>}
              </section>
            </>
          )}

          {errors.submit && (
            <div
              role="alert"
              className="rounded-lg border border-danger/25 bg-danger/10 px-3 py-2 text-ui-sm text-danger"
            >
              {errors.submit}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between border-t border-line px-5 py-3.5">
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
              disabled={saving}
              onClick={onClose}
              className="rounded-lg px-3 py-1.5 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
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

  return typeof document !== "undefined" ? createPortal(drawerNode, document.body) : drawerNode;
}
