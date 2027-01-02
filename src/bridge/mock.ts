import { codexOptions } from "../codex";
import { createMockCloudBridge } from "./mock-cloud";
import { createMockRouter } from "./mock-router";
import { localizeBackendMessage } from "./localize";
import { demoUsage } from "../usage-demo";
import defaultTurn from "../fixtures/mock-claude/default.ndjson?raw";
import editTurn from "../fixtures/mock-claude/edit.ndjson?raw";
import askTurn from "../fixtures/mock-claude/ask.ndjson?raw";
import planTurn from "../fixtures/mock-claude/plan.ndjson?raw";
import authTurn from "../fixtures/mock-claude/auth.ndjson?raw";
import titledHistory from "../../src-tauri/tests/fixtures/history/projects/-Users-demo-app/titled.jsonl?raw";
import type {
  AcpConfigOption,
  AuthStatus,
  Automation,
  AutomationParam,
  AutomationRun,
  AutomationSaveInput,
  Bridge,
  BuiltinHarnessId,
  BuiltinSkillId,
  SkillTargetHost,
  ExtensionsSnapshot,
  ExternalDependencyEntry,
  ExternalDependencyQuery,
  FileChange,
  FileMeta,
  GitActionResult,
  GitBlameRange,
  GitBranchInfo,
  GitBranchTip,
  GitCommitDetail,
  GitCommitFileStat,
  GitCommitLogPage,
  GitCommitRef,
  GitCommitResult,
  GitCreatePlan,
  GitDiffContextLines,
  GitDiffContextSource,
  GitDiffHunk,
  GitFileDiff,
  GitFileStatus,
  GitMergePlan,
  GitMergePreview,
  GitPushPreview,
  GitPushTarget,
  GitResetMode,
  GitStashEntry,
  GitSyncResult,
  GuardStatus,
  HarnessAuthChangedPayload,
  HarnessChangelog,
  HarnessUpdateCheck,
  HarnessUpdateResult,
  InitResponse,
  LoadedSubagentSession,
  PermissionDecision,
  ProviderProfile,
  ProviderProfileInput,
  ProviderState,
  RepoFileChange,
  RepoSummary,
  ResolvedExternalDependency,
  SearchWorkspaceTextOpts,
  SessionEvent,
  SessionEventPayload,
  SessionSummary,
  StartSessionArgs,
  SwarmBoard,
  SubagentSummary,
  TreeDiffFile,
  TreeDiffFiles,
  TreeFileDiff,
  TreeRestoreResult,
  WorktreeCandidates,
  WorktreeCreateArgs,
  WorktreeCreateResult,
  WorktreeRemoveArgs,
  WorktreeRemoveResult,
  WorktreeRepoInfo,
  WorktreeRepoStatus,
  WorkspaceFileContent,
  WorkspaceFileEntry,
  WorkspaceFileWriteResult,
  WorkspaceSymbolMatch,
  WorkspaceTextMatch,
  WorkspaceTextSearchResult,
  WorkspaceGitFileStatuses,
  WorkspaceGitSnapshot,
  WorkspaceTreeCapture,
} from "./types";

const TURN_DELAY_MS = 70;

const MOCK_HARNESS_ORDER: readonly BuiltinHarnessId[] = ["claude", "codex", "antigravity", "pi", "opencode", "kimi"];

const MOCK_HARNESS_UPDATE_META: Record<
  BuiltinHarnessId,
  { name: string; latest: string; releaseUrl: string; notes: string }
> = {
  claude: {
    name: "Claude Code",
    latest: "2.1.348",
    releaseUrl: "https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md",
    notes:
      "### 新特性\n- 优化工具调用并发与响应流式输出\n- 改进长会话上下文压缩稳定性\n\n### 修复\n- 修复工作区路径包含特殊字符时的匹配问题",
  },
  codex: {
    name: "Codex",
    latest: "0.178.0",
    releaseUrl: "https://github.com/openai/codex/releases",
    notes:
      "### 更新亮点\n- 增强 `app-server` 增量事件与子任务状态同步\n- 提升多仓库 diff 检索与补丁应用速度\n\n### 修复\n- 修复长时间等待审批后的断线恢复",
  },
  antigravity: {
    name: "Google Antigravity",
    latest: "1.5.31",
    releaseUrl: "https://antigravity.google/docs/changelog/?tab=cli",
    notes:
      "### Antigravity CLI\n- 优化 ACP 流式会话恢复与工具权限交互\n- 提升代码检索与多步规划稳定性\n\n### 修复\n- 修复部分工作区文件监听延迟",
  },
  pi: {
    name: "Pi",
    latest: "1.0.0",
    releaseUrl: "https://github.com/badlogic/pi-mono/releases",
    notes: "### 更新说明\n- 当前已是最新版本，无额外变更",
  },
  kimi: {
    name: "Kimi Code",
    latest: "2.3.1",
    releaseUrl: "https://github.com/MoonshotAI/kimi-code/releases",
    notes: "### 更新说明\n- 当前已是最新版本，无额外变更",
  },
  opencode: {
    name: "OpenCode",
    latest: "1.0.0",
    releaseUrl: "https://github.com/anomalyco/opencode/releases",
    notes: "### 更新说明\n- 当前已是最新版本，无额外变更",
  },
};

function compareSimpleVersion(a: string, b: string): number {
  const pa = a.replace(/^v/, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.replace(/^v/, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

const turns: Record<string, string> = {
  default: defaultTurn,
  edit: editTurn,
  ask: askTurn,
  plan: planTurn,
  auth: authTurn,
};

const openGuard: GuardStatus = {
  reachable: true,
  gateOpen: true,
  gateCode: "open",
  reason: "独立链式出口与安全租约已验证",
  paused: false,
  exitCountry: "US",
  timezone: "America/Chicago",
  leaseRemainingSec: 96,
  leaseDurationSec: 120,
  guardVersion: "2.1.0",
  claudeBin: "/Users/demo/.local/bin/claude",
  canLaunch: true,
};

const sampleSessions: SessionSummary[] = [
  {
    harness: "claude",
    id: "mock-a",
    path: "/mock/a.jsonl",
    cwd: "/Users/demo/claude-guard",
    projectName: "claude-guard",
    title: "修复闸门状态轮询",
    modifiedAtMs: Date.now() - 3 * 60_000,
  },
  {
    harness: "claude",
    id: "titled",
    path: "/mock/titled.jsonl",
    cwd: "/Users/demo/app",
    projectName: "app",
    customTitle: true,
    title: "Renamed by user",
    modifiedAtMs: Date.now() - 2 * 3600_000,
  },
  {
    harness: "claude",
    id: "mock-c",
    path: "/mock/c.jsonl",
    cwd: "/Users/demo/notes",
    projectName: "notes",
    title: "Summarize the meeting",
    modifiedAtMs: Date.now() - 3 * 86400_000,
  },
];

const sampleFiles = ["src/App.tsx", "src/main.tsx", "src/chat/reducer.ts", "README.md", "package.json", "src-tauri/src/lib.rs"];

const sampleProfile: ProviderProfile = {
  id: "prof-deepseek",
  name: "DeepSeek",
  baseUrl: "https://api.deepseek.com/anthropic",
  host: "api.deepseek.com",
  loopback: false,
  keyTail: "cdef",
  model: "deepseek-chat",
  opusModel: "deepseek-reasoner",
  sonnetModel: null,
  haikuModel: null,
  subagentModel: null,
  effortLevel: null,
  modelCapabilities: null,
  apiTimeoutMs: null,
  contextWindow: 1_000_000,
  autoCompactWindow: 600_000,
  route: "direct",
};

function settingsChangeFor(profile: ProviderProfile): FileChange {
  const lines: FileChange["lines"] = [
    { op: "+", text: '  "env": {' },
    { op: "+", text: `    "ANTHROPIC_BASE_URL": "${profile.baseUrl}"` },
    { op: "+", text: '    "ANTHROPIC_AUTH_TOKEN": "••••"' },
    { op: "+", text: `    "ANTHROPIC_MODEL": "${profile.model}"` },
    { op: "+", text: `    "ANTHROPIC_DEFAULT_OPUS_MODEL": "${profile.opusModel ?? profile.model}"` },
    { op: "+", text: `    "ANTHROPIC_DEFAULT_SONNET_MODEL": "${profile.sonnetModel ?? profile.model}"` },
    { op: "+", text: `    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "${profile.haikuModel ?? profile.model}"` },
  ];
  if (profile.subagentModel) {
    lines.push({ op: "+", text: `    "CLAUDE_CODE_SUBAGENT_MODEL": "${profile.subagentModel}"` });
  }
  if (profile.effortLevel) {
    lines.push({ op: "+", text: `    "CLAUDE_CODE_EFFORT_LEVEL": "${profile.effortLevel}"` });
  }
  if (profile.modelCapabilities) {
    lines.push({ op: "+", text: `    "CLAUDE_CODE_MODEL_CAPABILITIES": "${profile.modelCapabilities}"` });
  }
  if (profile.apiTimeoutMs != null) {
    lines.push({ op: "+", text: `    "API_TIMEOUT_MS": "${profile.apiTimeoutMs}"` });
  }
  if (profile.contextWindow != null) {
    lines.push({ op: "+", text: `    "CLAUDE_CODE_MAX_CONTEXT_TOKENS": "${profile.contextWindow}"` });
  }
  if (profile.autoCompactWindow != null) {
    lines.push({ op: "+", text: `    "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "${profile.autoCompactWindow}"` });
  }
  return {
    path: "settings.json",
    created: false,
    removed: false,
    lines,
  };
}

function grantChangeFor(profile: ProviderProfile): FileChange {
  return {
    path: profile.route === "direct" ? "ClaudeGuard · 直连域名" : "ClaudeGuard · 家宽白名单",
    created: false,
    removed: false,
    lines: [{ op: "+", text: profile.host }],
  };
}

function parseLines(raw: string): Record<string, unknown>[] {
  return raw
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const MOCK_WT_BRANCHES = [
  "dev",
  "main",
  "release/2.4",
  "release/2.3",
  "release/2.2",
  "feature/auth",
  "feature/billing",
  "feature/search",
  "feature/notify",
  "fix/leak",
  "fix/crash",
  "chore/deps",
];

function mockWorktreeRepos(): WorktreeRepoInfo[] {
  return ["api-server", "web-console", "shared-lib", "worker", "docs"].map((name, i) => {
    const hasDev = name !== "docs";
    return {
      relPath: name,
      name,
      currentBranch: i % 2 === 0 ? "main" : "dev",
      defaultBase: hasDev ? "refs/remotes/origin/dev" : "refs/remotes/origin/main",
      remoteBranches: MOCK_WT_BRANCHES.filter((b) => hasDev || b !== "dev").map(
        (b) => `refs/remotes/origin/${b}`,
      ),
      localBranches: ["refs/heads/main", ...(hasDev ? ["refs/heads/dev"] : [])],
      error: null,
    };
  });
}

const sampleExtensions: ExtensionsSnapshot = {
  skills: [
    {
      slug: "browser-demo",
      name: "browser-demo",
      description: "控制真实浏览器执行网页导航、截图与自动化操作",
      argumentHint: "<url-or-task>",
      scope: "user",
      source: "user",
    },
    {
      slug: "review-demo",
      name: "review-demo",
      description: "拉起独立高推理顾问对当前方案提供第二意见",
      argumentHint: "<question>",
      scope: "user",
      source: "user",
    },
    {
      slug: "frontend-design",
      name: "frontend-design",
      description: "构建高完成度前端界面与交互设计系统",
      argumentHint: null,
      scope: "project",
      source: "project",
    },
    {
      slug: "code-review",
      name: "code-review",
      description: "针对变更代码执行结构化缺陷、安全与边界审查",
      argumentHint: "<target>",
      scope: "project",
      source: "project",
    },
  ],
  plugins: [
    {
      id: "planning-with-files@official",
      name: "planning-with-files",
      marketplace: "official",
      version: "1.2.0",
      scope: "user",
      description: "基于工作区 Markdown 计划文件推进多阶段复杂任务",
      commands: [
        {
          name: "plan",
          invocation: "/planning-with-files:plan",
          description: "创建或更新持久化任务计划与进度文件",
        },
      ],
      skills: [],
    },
    {
      id: "codex@official",
      name: "codex",
      marketplace: "official",
      version: "0.9.4",
      scope: "user",
      description: "交叉代码审查与状态查询插件",
      commands: [
        {
          name: "review",
          invocation: "/codex:review",
          description: "使用 Codex 对当前 git diff 进行深度代码审查",
        },
        {
          name: "status",
          invocation: "/codex:status",
          description: "查看正在运行的 Codex 后台审查任务状态",
        },
      ],
      skills: [],
    },
  ],
};

function inferFileMeta(path: string): FileMeta {
  const name = path.split("/").filter(Boolean).pop() ?? path;
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
  const imageMedia: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
  };
  const videoMedia: Record<string, string> = {
    mp4: "video/mp4",
    mov: "video/quicktime",
    webm: "video/webm",
    mkv: "video/x-matroska",
    avi: "video/x-msvideo",
    m4v: "video/x-m4v",
  };
  const isImage = ext in imageMedia || ["svg", "bmp", "ico"].includes(ext);
  const fileKind: FileMeta["fileKind"] = isImage
    ? "image"
    : ext in videoMedia
      ? "video"
      : ["rs", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "java", "c", "cpp", "h", "hpp", "css", "scss", "html", "json", "toml", "yaml", "yml", "sh", "zsh", "sql"].includes(ext)
        ? "code"
        : ["md", "mdx", "txt", "pdf", "doc", "docx", "csv", "log"].includes(ext)
          ? "doc"
          : "file";
  return {
    path,
    name,
    size: 2048,
    isImage: ext in imageMedia,
    mediaType: imageMedia[ext] ?? videoMedia[ext] ?? null,
    fileKind,
  };
}

interface MockWorkspaceFileSpec {
  path: string;
  content?: string;
  isBinary?: boolean;
  isImage?: boolean;
  mediaType?: string | null;
  imageData?: string | null;
  mediaUrl?: string | null;
  absPath?: string | null;
  size?: number;
  language?: string | null;
}

const MOCK_PREVIEW_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFklEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC";

const MOCK_WORKSPACE_FILES: MockWorkspaceFileSpec[] = [
  {
    path: "src/example/Limits.java",
    content: "package example;\n\npublic interface Limits {\n    int MAX_SIZE = 100;\n}\n",
  },
  {
    path: "src/example/Batch.java",
    content: "package example;\n\nclass Batch {\n    int size = Limits.MAX_SIZE;\n}\n",
  },
  {
    path: ".claude/settings.json",
    content: JSON.stringify(
      {
        permissions: {
          allow: ["Read", "Glob", "Grep"],
        },
        env: {
          ANTHROPIC_MODEL: "claude-sonnet-4-5",
        },
      },
      null,
      2,
    ),
  },
  {
    path: ".gitignore",
    content: ["node_modules/", "dist/", "src-tauri/target/", "*.log", ".DS_Store"].join("\n"),
  },
  {
    path: ".DS_Store",
    isBinary: true,
    size: 6148,
  },
  {
    path: "order-core/package.json",
    content: JSON.stringify(
      {
        name: "@demo/order-core",
        version: "1.4.0",
        type: "module",
        scripts: {
          test: "vitest run",
          typecheck: "tsc --noEmit",
        },
      },
      null,
      2,
    ),
  },
  {
    path: "order-core/order-service/src/order/types.ts",
    content: [
      "export interface OrderItem {",
      "  sku: string;",
      "  quantity: number;",
      "  unitPriceCents: number;",
      "}",
      "",
      "export interface OrderRequest {",
      "  customerId: string;",
      "  warehouseId: string;",
      "  currency: string;",
      "  amountCents: number;",
      "  items: OrderItem[];",
      "}",
      "",
      "export interface OrderReceipt {",
      "  orderId: string;",
      "  accepted: boolean;",
      "}",
    ].join("\n"),
  },
  {
    path: "order-core/order-service/src/order/validator.ts",
    content: [
      'import type { OrderRequest } from "./types";',
      "",
      "export class OrderValidationError extends Error {}",
      "",
      "export function validateOrderRequest(req: OrderRequest): void {",
      "  if (req.amountCents <= 0) {",
      '    throw new OrderValidationError("amount must be positive");',
      "  }",
      "  if (!req.currency) {",
      '    throw new OrderValidationError("currency is required");',
      "  }",
      "}",
    ].join("\n"),
  },
  {
    path: "order-core/order-service/src/order/placement.ts",
    content: [
      'import type { OrderReceipt, OrderRequest } from "./types";',
      'import { validateOrderRequest } from "./validator";',
      "",
      "export async function placeOrder(",
      "  req: OrderRequest,",
      "  deps: { reserve: (req: OrderRequest) => Promise<string> },",
      "): Promise<OrderReceipt> {",
      "  validateOrderRequest(req);",
      "  const orderId = await deps.reserve(req);",
      "  return { orderId, accepted: true };",
      "}",
    ].join("\n"),
  },
  {
    path: "order-core/order-service/tests/placement.test.ts",
    content: [
      'import { describe, expect, it } from "vitest";',
      'import { placeOrder } from "../src/order/placement";',
      "",
      'describe("placeOrder", () => {',
      '  it("rejects orders with non-positive amounts", async () => {',
      "    await expect(",
      "      placeOrder(",
      '        { customerId: "c1", warehouseId: "w1", currency: "USD", amountCents: 0, items: [] },',
      "        { reserve: async () => 'ord-1' },",
      "      ),",
      '    ).rejects.toThrow("amount must be positive");',
      "  });",
      "});",
    ].join("\n"),
  },
  {
    path: "payment-gateway/gateway-adapter/internal/refund/client.go",
    content: [
      "package refund",
      "",
      "type Client struct {",
      "\tEndpoint string",
      "}",
      "",
      "func (c *Client) Refund(chargeID string, amountCents int64) error {",
      "\t_ = chargeID",
      "\t_ = amountCents",
      "\treturn nil",
      "}",
    ].join("\n"),
  },
  {
    path: "payment-gateway/gateway-adapter/config/application-prod.yml",
    content: [
      "payment:",
      "  stripe:",
      "    timeout-ms: 5000",
      "    max-retries: 2",
      "    webhook-tolerance-sec: 300",
    ].join("\n"),
  },
  {
    path: "src/App.tsx",
    content: [
      'import { useState } from "react";',
      "",
      "export function App() {",
      "  const [count, setCount] = useState(0);",
      "  return (",
      '    <main className="p-6">',
      '      <h1 className="text-lg font-semibold">Helm Workspace</h1>',
      "      <button onClick={() => setCount((c) => c + 1)}>Count: {count}</button>",
      "    </main>",
      "  );",
      "}",
    ].join("\n"),
  },
  {
    path: "src/main.tsx",
    content: [
      'import { StrictMode } from "react";',
      'import { createRoot } from "react-dom/client";',
      'import { App } from "./App";',
      "",
      'createRoot(document.getElementById("root")!).render(',
      "  <StrictMode>",
      "    <App />",
      "  </StrictMode>,",
      ");",
    ].join("\n"),
  },
  {
    path: "src/chat/reducer.ts",
    content: [
      "export interface ChatState {",
      "  running: boolean;",
      "  turns: number;",
      "}",
      "",
      'export type ChatAction = { type: "start" } | { type: "finish" };',
      "",
      "export function chatReducer(state: ChatState, action: ChatAction): ChatState {",
      '  if (action.type === "start") return { ...state, running: true };',
      '  return { running: false, turns: state.turns + 1 };',
      "}",
    ].join("\n"),
  },
  {
    path: "src-tauri/src/lib.rs",
    content: [
      "pub fn run() {",
      '    println!("Helm backend ready");',
      "}",
    ].join("\n"),
  },
  {
    path: "assets/preview.png",
    isImage: true,
    mediaType: "image/png",
    imageData: MOCK_PREVIEW_PNG_BASE64,
    size: 89,
  },
  {
    path: "assets/logo.svg",
    mediaType: "image/svg+xml",
    language: "xml",
    content: [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">',
      '  <rect width="64" height="64" rx="16" fill="#18181b" />',
      '  <path d="M18 44L32 16L46 44" stroke="#60a5fa" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" />',
      "</svg>",
    ].join("\n"),
  },
  {
    path: "assets/archive.bin",
    isBinary: true,
    size: 4096,
  },
  {
    path: "README.md",
    content: [
      "# Workspace Preview",
      "",
      "这是一个用于浏览与调试工作区文件树的示例项目。",
      "",
      "## 结构说明",
      "",
      "- `order-core/`：订单校验与下单核心服务（TypeScript）",
      "- `payment-gateway/`：退款网关适配与生产配置（Go / YAML）",
      "- `src/`：前端界面与状态归约器（React / TypeScript）",
      "- `assets/`：图标与示例图片资源",
      "",
      "```ts",
      'const greeting = "Hello from Helm";',
      "console.log(greeting);",
      "```",
    ].join("\n"),
  },
  {
    path: "package.json",
    content: JSON.stringify(
      {
        name: "demo-workspace",
        private: true,
        scripts: {
          dev: "vite",
          test: "vitest run",
        },
      },
      null,
      2,
    ),
  },
  {
    path: "Cargo.toml",
    content: [
      "[package]",
      'name = "helm"',
      'version = "0.1.0"',
      'edition = "2021"',
    ].join("\n"),
  },
];

function normalizeMockRelPath(raw: string, allowEmpty: boolean): string {
  if (raw.includes("\0")) {
    throw { code: "bad_request", message: `非法路径: ${raw}` };
  }
  if (allowEmpty && (raw === "" || raw === ".")) {
    return "";
  }
  if (raw.startsWith("/") || raw.startsWith("\\")) {
    throw { code: "bad_request", message: `不允许绝对路径: ${raw}` };
  }
  const parts: string[] = [];
  for (const segment of raw.replace(/\\/g, "/").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      throw { code: "bad_request", message: `路径越界: ${raw}` };
    }
    parts.push(segment);
  }
  if (parts.length === 0) {
    if (allowEmpty) return "";
    throw { code: "bad_request", message: `无效相对路径: ${raw}` };
  }
  return parts.join("/");
}

function inferMockLanguage(path: string): string | null {
  const name = path.split("/").pop() ?? path;
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
  const byExt: Record<string, string> = {
    ts: "typescript",
    mts: "typescript",
    cts: "typescript",
    tsx: "tsx",
    js: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    jsx: "jsx",
    rs: "rust",
    py: "python",
    go: "go",
    java: "java",
    kt: "kotlin",
    swift: "swift",
    c: "c",
    h: "c",
    cpp: "cpp",
    hpp: "cpp",
    cs: "csharp",
    rb: "ruby",
    php: "php",
    json: "json",
    jsonc: "json",
    md: "markdown",
    mdx: "markdown",
    css: "css",
    scss: "scss",
    html: "html",
    xml: "xml",
    svg: "xml",
    toml: "toml",
    yaml: "yaml",
    yml: "yaml",
    sh: "bash",
    zsh: "bash",
    sql: "sql",
  };
  if (ext && ext in byExt) return byExt[ext];
  const lower = name.toLowerCase();
  if (lower === "dockerfile") return "dockerfile";
  if (lower === "makefile" || lower === "gnumakefile") return "makefile";
  return null;
}

const MAX_WORKSPACE_TEXT_BYTES = 2 * 1024 * 1024;

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function sortWorkspaceEntries(entries: WorkspaceFileEntry[]): WorkspaceFileEntry[] {
  return entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    const lowerCmp = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    if (lowerCmp !== 0) return lowerCmp;
    return a.name.localeCompare(b.name);
  });
}

function mockListWorkspaceDir(relDir: string, showHidden: boolean): WorkspaceFileEntry[] {
  const cleanDir = normalizeMockRelPath(relDir, true);
  if (cleanDir && MOCK_WORKSPACE_FILES.some((f) => f.path === cleanDir)) {
    throw { code: "bad_request", message: `目标路径不是有效目录: ${relDir}` };
  }
  const prefix = cleanDir ? `${cleanDir}/` : "";
  const entries = new Map<string, WorkspaceFileEntry>();

  for (const file of MOCK_WORKSPACE_FILES) {
    if (prefix && !file.path.startsWith(prefix)) continue;
    const rest = prefix ? file.path.slice(prefix.length) : file.path;
    if (!rest) continue;
    const slashIdx = rest.indexOf("/");
    const name = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
    if (!name || name === ".git") continue;
    const isHidden = name.startsWith(".");
    if (!showHidden && isHidden) continue;

    const isDir = slashIdx >= 0;
    const entryPath = prefix ? `${prefix}${name}` : name;
    if (!entries.has(entryPath)) {
      const size = isDir
        ? null
        : (file.size ?? (file.content !== undefined ? utf8ByteLength(file.content) : 0));
      entries.set(entryPath, {
        name,
        path: entryPath,
        isDir,
        size,
        isHidden,
      });
    }
  }

  if (cleanDir && entries.size === 0) {
    const hasHiddenDirChild = MOCK_WORKSPACE_FILES.some((f) => f.path.startsWith(prefix));
    if (!hasHiddenDirChild) {
      throw { code: "bad_request", message: `路径不存在: ${relDir}` };
    }
  }

  return sortWorkspaceEntries(Array.from(entries.values()));
}

function mockSearchWorkspaceFiles(query: string, showHidden: boolean): WorkspaceFileEntry[] {
  const needle = query.trim().toLowerCase();
  const seenDirs = new Set<string>();
  const allEntries: WorkspaceFileEntry[] = [];

  for (const file of MOCK_WORKSPACE_FILES) {
    const parts = file.path.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const dirPath = parts.slice(0, i).join("/");
      if (!seenDirs.has(dirPath)) {
        seenDirs.add(dirPath);
        const dirName = parts[i - 1];
        const isHidden = parts.slice(0, i).some((seg) => seg.startsWith("."));
        allEntries.push({
          name: dirName,
          path: dirPath,
          isDir: true,
          size: null,
          isHidden,
        });
      }
    }
    const name = parts[parts.length - 1];
    const isHidden = parts.some((seg) => seg.startsWith("."));
    const size = file.size ?? (file.content !== undefined ? utf8ByteLength(file.content) : 0);
    allEntries.push({
      name,
      path: file.path,
      isDir: false,
      size,
      isHidden,
    });
  }

  const matched = allEntries
    .filter((entry) => {
      if (!showHidden && entry.isHidden) return false;
      if (!needle) return true;
      return entry.path.toLowerCase().includes(needle);
    })
    .map((entry) => {
      const nameLower = entry.name.toLowerCase();
      const relLower = entry.path.toLowerCase();
      const tier = !needle || nameLower === needle ? 0 : nameLower.startsWith(needle) ? 1 : nameLower.includes(needle) ? 2 : 3;
      const depth = entry.path.split("/").length - 1;
      return { entry, tier, depth, relLower };
    })
    .sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (a.entry.isDir !== b.entry.isDir) return a.entry.isDir ? 1 : -1;
      if (a.depth !== b.depth) return a.depth - b.depth;
      return a.relLower.localeCompare(b.relLower);
    })
    .slice(0, 200)
    .map((item) => item.entry);

  return matched;
}

const MOCK_EXTERNAL_FILES: Record<string, MockWorkspaceFileSpec> = {
  "/tmp/screenshot.png": {
    path: "external:/tmp/screenshot.png",
    isImage: true,
    mediaType: "image/png",
    imageData: MOCK_PREVIEW_PNG_BASE64,
    size: 68,
  },
  "~/.gemini/antigravity-cli/brain/example/verify/preview.png": {
    path: "external:~/.gemini/antigravity-cli/brain/example/verify/preview.png",
    isImage: true,
    mediaType: "image/png",
    imageData: MOCK_PREVIEW_PNG_BASE64,
    size: 68,
  },
  "/etc/hosts": {
    path: "external:/etc/hosts",
    content: "# Example host table\n",
  },
  "/tmp/debug-report.md": {
    path: "external:/tmp/debug-report.md",
    language: "markdown",
    content: "# Preview report\n\nGenerated outside the workspace in `/tmp`.\n",
  },
};

const MOCK_EXTERNAL_DEPS: Record<string, WorkspaceFileContent> = {
  "jar:/Users/demo/.m2/repository/com/example/dep/demo-lib/1.2.0/demo-lib-1.2.0-sources.jar!com/example/dep/WidgetParam.java": {
    path: "jar:/Users/demo/.m2/repository/com/example/dep/demo-lib/1.2.0/demo-lib-1.2.0-sources.jar!com/example/dep/WidgetParam.java",
    name: "WidgetParam.java",
    size: 168,
    isBinary: false,
    isImage: false,
    truncated: false,
    content: [
      "package com.example.dep;",
      "",
      "public class WidgetParam {",
      "    private final String code;",
      "    public WidgetParam(String code) { this.code = code; }",
      "    public String getCode() { return code; }",
      "}",
    ].join("\n"),
    mediaType: null,
    imageData: null,
    language: "java",
    stamp: "virtual",
    originLabel: "demo-lib-1.2.0-sources.jar",
    isDecompiled: false,
  },
  "jar:/Users/demo/.m2/repository/com/example/domain/demo-domain/1.0-SNAPSHOT/demo-domain-1.0-SNAPSHOT.jar!com/example/domain/model/TaskPayloadDTO.class": {
    path: "jar:/Users/demo/.m2/repository/com/example/domain/demo-domain/1.0-SNAPSHOT/demo-domain-1.0-SNAPSHOT.jar!com/example/domain/model/TaskPayloadDTO.class",
    name: "TaskPayloadDTO.class",
    size: 214,
    isBinary: false,
    isImage: false,
    truncated: false,
    content: [
      "// Decompiled from demo-domain-1.0-SNAPSHOT.jar (com.example.domain.model.TaskPayloadDTO.class)",
      "package com.example.domain.model;",
      "",
      "public class TaskPayloadDTO {",
      "    private Long id;",
      "    private String name;",
      "}",
    ].join("\n"),
    mediaType: null,
    imageData: null,
    language: "java",
    stamp: "virtual",
    originLabel: "demo-domain-1.0-SNAPSHOT.jar",
    isDecompiled: true,
  },
  "external:/Users/demo/.cargo/registry/src/index.example/serde-1.0.229/src/de/mod.rs": {
    path: "external:/Users/demo/.cargo/registry/src/index.example/serde-1.0.229/src/de/mod.rs",
    name: "mod.rs",
    size: 108,
    isBinary: false,
    isImage: false,
    truncated: false,
    content: [
      "/// Sample deserialization trait.",
      "pub trait Deserialize<'de>: Sized {",
      "    fn deserialize() -> Self;",
      "}",
    ].join("\n"),
    mediaType: null,
    imageData: null,
    language: "rust",
    stamp: "mock:serde",
    originLabel: "serde 1.0.229",
  },
  "external:/Users/demo/app/.venv/lib/python3.12/site-packages/requests/sessions.py": {
    path: "external:/Users/demo/app/.venv/lib/python3.12/site-packages/requests/sessions.py",
    name: "sessions.py",
    size: 86,
    isBinary: false,
    isImage: false,
    truncated: false,
    content: [
      "class Session:",
      "    def get(self, url: str, **kwargs):",
      "        return self.request('GET', url, **kwargs)",
    ].join("\n"),
    mediaType: null,
    imageData: null,
    language: "python",
    stamp: "mock:requests",
    originLabel: "site-packages · requests",
  },
  "node_modules/zustand/esm/index.d.ts": {
    path: "node_modules/zustand/esm/index.d.ts",
    name: "index.d.ts",
    size: 76,
    isBinary: false,
    isImage: false,
    truncated: false,
    content: [
      "export declare function create<T>(initializer: () => T): () => T;",
    ].join("\n"),
    mediaType: null,
    imageData: null,
    language: "typescript",
    stamp: "mock:zustand",
    originLabel: "zustand@5.0.0",
  },
};

function mockSearchExternalDependencies(query: string): ExternalDependencyEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const entries: ExternalDependencyEntry[] = [
    {
      name: "WidgetParam.java",
      path: "jar:/Users/demo/.m2/repository/com/example/dep/demo-lib/1.2.0/demo-lib-1.2.0-sources.jar!com/example/dep/WidgetParam.java",
      displayPath: "com/example/dep/WidgetParam.java",
      origin: "com.example.dep:demo-lib:1.2.0",
      ecosystem: "jvm",
      isDecompiled: false,
    },
    {
      name: "TaskPayloadDTO.class",
      path: "jar:/Users/demo/.m2/repository/com/example/domain/demo-domain/1.0-SNAPSHOT/demo-domain-1.0-SNAPSHOT.jar!com/example/domain/model/TaskPayloadDTO.class",
      displayPath: "com/example/domain/model/TaskPayloadDTO.class",
      origin: "com.example.domain:demo-domain:1.0-SNAPSHOT",
      ecosystem: "jvm",
      isDecompiled: true,
    },
    {
      name: "mod.rs",
      path: "external:/Users/demo/.cargo/registry/src/index.example/serde-1.0.229/src/de/mod.rs",
      displayPath: "serde/de/mod.rs",
      origin: "serde 1.0.229",
      ecosystem: "rust",
      isDecompiled: false,
    },
    {
      name: "sessions.py",
      path: "external:/Users/demo/app/.venv/lib/python3.12/site-packages/requests/sessions.py",
      displayPath: "requests/sessions.py",
      origin: "site-packages · requests",
      ecosystem: "python",
      isDecompiled: false,
    },
    {
      name: "index.d.ts",
      path: "node_modules/zustand/esm/index.d.ts",
      displayPath: "zustand/esm/index.d.ts",
      origin: "zustand@5.0.0",
      ecosystem: "node",
      isDecompiled: false,
    },
  ];
  const slashNeedle = needle.replaceAll(".", "/");
  return entries.filter((entry) => {
    const nameLower = entry.name.toLowerCase();
    const pathLower = entry.displayPath.toLowerCase();
    return nameLower.includes(needle) || pathLower.includes(needle) || pathLower.includes(slashNeedle);
  });
}

function mockSearchWorkspaceText(
  getContent: (path: string, fallback?: string) => string | undefined,
  query: string,
  opts?: SearchWorkspaceTextOpts,
): WorkspaceTextSearchResult {
  const trimmed = query.trim();
  if (!trimmed) return { matches: [], truncated: false };
  const caseSensitive = Boolean(opts?.caseSensitive);
  const wholeWord = Boolean(opts?.wholeWord);
  const showHidden = Boolean(opts?.showHidden);
  const needle = caseSensitive ? query : query.toLowerCase();
  const isWordChar = (ch: string | undefined) => Boolean(ch && /[\p{L}\p{N}_]/u.test(ch));
  const matches: WorkspaceTextMatch[] = [];
  let truncated = false;

  for (const file of MOCK_WORKSPACE_FILES) {
    if (file.isBinary || file.isImage) continue;
    const isHidden = file.path.split("/").some((seg) => seg.startsWith("."));
    if (!showHidden && isHidden) continue;
    const content = getContent(file.path, file.content);
    if (!content) continue;
    const name = file.path.split("/").pop() ?? file.path;
    const lines = content.split("\n");
    let perFile = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i];
      const hay = caseSensitive ? rawLine : rawLine.toLowerCase();
      let from = 0;
      let hitIdx = -1;
      while (from <= hay.length - needle.length) {
        const idx = hay.indexOf(needle, from);
        if (idx < 0) break;
        if (
          !wholeWord ||
          (!isWordChar(rawLine[idx - 1]) && !isWordChar(rawLine[idx + query.length]))
        ) {
          hitIdx = idx;
          break;
        }
        from = idx + 1;
      }
      if (hitIdx < 0) continue;
      if (perFile >= 20) {
        truncated = true;
        break;
      }
      const trimmedStart = rawLine.length - rawLine.trimStart().length;
      const lineText = rawLine.trim();
      const matchStart = Math.max(0, hitIdx - trimmedStart);
      const matchEnd = Math.min(lineText.length, matchStart + query.length);
      matches.push({
        path: file.path,
        name,
        line: i + 1,
        column: hitIdx + 1,
        lineText,
        matchStart,
        matchEnd,
      });
      perFile += 1;
      if (matches.length >= 200) {
        truncated = true;
        return { matches, truncated };
      }
    }
  }
  return { matches, truncated };
}

function mockResolveExternalDependency(
  query: ExternalDependencyQuery,
): ResolvedExternalDependency | null {
  const spec = query.specifier.trim();
  if (query.ecosystem === "jvm" && (spec.includes("WidgetParam") || query.extraPackages?.some((p) => p.includes("com.example.dep")))) {
    const content = MOCK_EXTERNAL_DEPS["jar:/Users/demo/.m2/repository/com/example/dep/demo-lib/1.2.0/demo-lib-1.2.0-sources.jar!com/example/dep/WidgetParam.java"];
    return { path: content.path, content, line: query.symbol === "getCode" ? 6 : 3 };
  }
  if (query.ecosystem === "rust" && spec.startsWith("serde")) {
    const content = MOCK_EXTERNAL_DEPS["external:/Users/demo/.cargo/registry/src/index.example/serde-1.0.229/src/de/mod.rs"];
    return { path: content.path, content, line: 2 };
  }
  if (query.ecosystem === "python" && spec.startsWith("requests")) {
    const content = MOCK_EXTERNAL_DEPS["external:/Users/demo/app/.venv/lib/python3.12/site-packages/requests/sessions.py"];
    return { path: content.path, content, line: 1 };
  }
  if (query.ecosystem === "node" && spec.startsWith("zustand")) {
    const content = MOCK_EXTERNAL_DEPS["node_modules/zustand/esm/index.d.ts"];
    return { path: content.path, content, line: 1 };
  }
  return null;
}

function mockReadWorkspaceFile(relPath: string): WorkspaceFileContent {
  if (relPath in MOCK_EXTERNAL_DEPS) {
    return MOCK_EXTERNAL_DEPS[relPath];
  }
  if (relPath.startsWith("jar:")) {
    throw { code: "bad_request", message: `JAR 中不存在条目: ${relPath}` };
  }
  if (relPath.startsWith("external:")) {
    const extAbs = relPath.slice("external:".length).replaceAll("\\", "/");
    if (extAbs.split("/").includes("..")) {
      throw { code: "external_preview_unavailable", message: `外部路径不允许包含上级目录跳转: ${extAbs}` };
    }
    if (
      /\/(?:\.env(?:\.(?!example$|sample$|template$|dist$).*)?|id_(?:rsa|ed25519|ecdsa|dsa)|credentials|session\.token)$/i.test(extAbs) ||
      /\/(?:profiles|applied|auth|oauth_creds|\.credentials|credentials|\.claude\/settings(?:\.local)?)\.json$/i.test(extAbs) ||
      /\.(?:key|pem|p12|pfx|ppk|p8)$/i.test(extAbs)
    ) {
      throw { code: "external_preview_unavailable", message: `涉及敏感路径，禁止预览: ${extAbs}` };
    }
    const normalizedExt = extAbs.startsWith("/private/tmp/")
      ? extAbs.slice("/private".length)
      : extAbs;
    const extFile = MOCK_EXTERNAL_FILES[normalizedExt];
    if (!extFile) {
      const code = normalizedExt.startsWith("/tmp/") || normalizedExt.startsWith("~/")
        ? "external_preview_unavailable"
        : "bad_request";
      throw { code, message: `路径不存在: ${extAbs}` };
    }
    const name = normalizedExt.split("/").pop() ?? normalizedExt;
    if (extFile.isImage) {
      return {
        path: extFile.path,
        name,
        size: extFile.size ?? 0,
        isBinary: !extFile.imageData,
        isImage: true,
        truncated: false,
        content: null,
        mediaType: extFile.mediaType ?? null,
        imageData: extFile.imageData ?? null,
        language: null,
        ...(extFile.mediaUrl !== undefined ? { mediaUrl: extFile.mediaUrl } : {}),
        ...(extFile.absPath !== undefined ? { absPath: extFile.absPath } : {}),
      };
    }
    const content = extFile.content ?? "";
    return {
      path: extFile.path,
      name,
      size: extFile.size ?? utf8ByteLength(content),
      isBinary: false,
      isImage: false,
      truncated: false,
      content,
      mediaType: extFile.mediaType ?? null,
      imageData: null,
      language: extFile.language !== undefined ? extFile.language : inferMockLanguage(normalizedExt),
    };
  }
  const cleanPath = normalizeMockRelPath(relPath, false);
  const file = MOCK_WORKSPACE_FILES.find((f) => f.path === cleanPath);
  if (!file) {
    const isDir = MOCK_WORKSPACE_FILES.some((f) => f.path.startsWith(`${cleanPath}/`));
    if (isDir) {
      throw { code: "bad_request", message: `目标路径不是有效文件: ${relPath}` };
    }
    throw { code: "bad_request", message: `路径不存在: ${relPath}` };
  }

  const name = cleanPath.split("/").pop() ?? cleanPath;
  if (file.isImage) {
    return {
      path: cleanPath,
      name,
      size: file.size ?? 0,
      isBinary: !file.imageData,
      isImage: true,
      truncated: false,
      content: null,
      mediaType: file.mediaType ?? null,
      imageData: file.imageData ?? null,
      language: null,
      ...(file.mediaUrl !== undefined ? { mediaUrl: file.mediaUrl } : {}),
      ...(file.absPath !== undefined ? { absPath: file.absPath } : {}),
    };
  }
  if (file.isBinary) {
    return {
      path: cleanPath,
      name,
      size: file.size ?? 0,
      isBinary: true,
      isImage: false,
      truncated: false,
      content: null,
      mediaType: file.mediaType ?? null,
      imageData: null,
      language: null,
    };
  }

  const content = file.content ?? "";
  const size = file.size ?? utf8ByteLength(content);
  const truncated = size > MAX_WORKSPACE_TEXT_BYTES;
  return {
    path: cleanPath,
    name,
    size,
    isBinary: false,
    isImage: false,
    truncated,
    content: truncated
      ? new TextDecoder().decode(new TextEncoder().encode(content).subarray(0, MAX_WORKSPACE_TEXT_BYTES), { stream: true })
      : content,
    mediaType: file.mediaType ?? null,
    imageData: null,
    language: file.language !== undefined ? file.language : inferMockLanguage(cleanPath),
  };
}

interface MockGitEntry {
  path: string;
  oldPath: string | null;
  status: GitFileStatus;
  wasUntracked?: boolean;
  staged: boolean;
  additions: number;
  deletions: number;
  hunks: GitDiffHunk[];
  rawSnippet: string;
}

interface MockGitCommit {
  hash: string;
  shortHash: string;
  subject: string;
  body: string;
  authorName: string;
  authoredAtMs: number;
  parents: string[];
  refs: GitCommitRef[];
  pushed: boolean;
  files: GitCommitFileStat[];
  restorableEntries?: MockGitEntry[];
}

interface MockGitRepo {
  stashes?: (Omit<GitStashEntry, "index"> & { entries: MockGitEntry[] })[];
  mergeHead?: string;
  relPath: string;
  name: string;
  branch: string;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  entries: MockGitEntry[];
  commits: MockGitCommit[];
  remotes: string[];
  localBranches: string[];
  remoteBranches: string[];
  occupied: string[];
  refActivityMs?: Record<string, number>;
}

function mockCommitsRetainedByReset(commits: MockGitCommit[], target: string): Set<string> {
  const byHash = new Map(commits.map((commit) => [commit.hash, commit]));
  const retained = new Set<string>();
  const pending = [target];
  for (let hash = pending.pop(); hash !== undefined; hash = pending.pop()) {
    if (retained.has(hash)) continue;
    retained.add(hash);
    pending.push(...(byHash.get(hash)?.parents ?? []));
  }
  return retained;
}

function mockBranchHistory(repo: MockGitRepo, ref: string): MockGitCommit[] {
  if (ref === "HEAD" || ref === `refs/heads/${repo.branch}`) return repo.commits;
  const tip = repo.commits.find(c => c.hash === ref || c.refs.some(r =>
    r.kind !== "tag" && `refs/${r.kind === "local" ? "heads" : "remotes"}/${r.name}` === ref,
  ));
  if (!tip) {
    if (repo.localBranches.some(b => ref === `refs/heads/${b}`)) return repo.commits;
    throw { code: "not_found", message: "无法解析提交标识" };
  }
  const reachable = mockCommitsRetainedByReset(repo.commits, tip.hash);
  return repo.commits.filter(c => reachable.has(c.hash));
}

function mockBranchTip({ hash, shortHash, subject, authorName, authoredAtMs }: MockGitCommit): GitBranchTip {
  return { hash, shortHash, subject, authorName, authoredAtMs };
}

function markMockPushed(repo: MockGitRepo, ref: string) {
  for (const c of repo.commits) {
    c.pushed = true;
    c.refs = c.refs.filter(r => r.kind !== "remote" || r.name !== ref);
  }
  repo.commits[0]?.refs.push({ name: ref, kind: "remote" });
}

function makeMockHash(seed: string): string {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const part = (n: number) => ((Math.imul(h ^ n, 2654435761) >>> 0).toString(16)).padStart(8, "0");
  return `${part(1)}${part(2)}${part(3)}${part(4)}${part(5)}`.slice(0, 40);
}

function mockEntryToFileStat(entry: MockGitEntry): GitCommitFileStat {
  const status: GitCommitFileStat["status"] =
    entry.status === "untracked" || entry.status === "added"
      ? "added"
      : entry.status === "deleted"
        ? "deleted"
        : entry.status === "renamed"
          ? "renamed"
          : entry.status === "copied"
            ? "copied"
            : "modified";
  return {
    path: entry.path,
    oldPath: entry.oldPath,
    status,
    additions: entry.additions,
    deletions: entry.deletions,
  };
}

function mockFileStatToEntry(stat: GitCommitFileStat, staged: boolean): MockGitEntry {
  const status: GitFileStatus =
    stat.status === "added" ? "added" : stat.status;
  return {
    path: stat.path,
    oldPath: stat.oldPath,
    status,
    staged,
    additions: stat.additions ?? 0,
    deletions: stat.deletions ?? 0,
    hunks: [],
    rawSnippet: "",
  };
}

function createInitialMockRepos(): MockGitRepo[] {
  const previousReservation = "  const reservation = await inventoryClient.reserve(req.items, { customerId: req.customerId, warehouseId: req.warehouseId, shippingAddress: req.shippingAddress, billingAddress: req.billingAddress, currency: req.currency, priority: req.priority, source: req.source });";
  const nextReservation = "  const reservation = await inventoryClient.reserve(req.items, { customerId: req.customerId, warehouseId: req.warehouseId, shippingAddress: req.shippingAddress, billingAddress: req.billingAddress, currency: req.currency, priority: req.priority, source: req.source, idempotencyKey: idemKey });";
  const now = Date.now();
  const min = 60_000;
  const hour = 60 * min;
  const day = 24 * hour;

  const ocHash1 = "a7f3c91b2d4e5f6a7b8c9d0e1f2a3b4c5d6e7f81";
  const ocHash2 = "b6e2d80a1c3f4e5d6c7b8a9f0e1d2c3b4a5f6e72";
  const ocHash3 = "c5d1e79f0b2a3c4d5e6f7a8b9c0d1e2f3a4b5c63";
  const ocHash4 = "d4c0f68e9a1b2c3d4e5f60718293a4b5c6d7e894";
  const ocHash4b = "e3b9a57d8c0f1e2d3c4b5a69788796a5b4c3d285";
  const ocHash5 = "f2a8b46c7d9e0f1a2b3c4d5e6f708192a3b4c576";

  const pgHash1 = "19f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d1";
  const pgHash2 = "28e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c2";
  const pgHash3 = "37d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b3";

  return [
    {
      relPath: "order-core",
      name: "order-core",
      branch: "feat/order-validation",
      detached: false,
      upstream: "origin/feat/order-validation",
      ahead: 1,
      behind: 0,
      commits: [
        {
          hash: ocHash1,
          shortHash: ocHash1.slice(0, 7),
          subject: "feat(order): add idempotency guard for inventory reserve",
          body: "Ensure duplicate checkout requests share the same reservation key and emit structured audit logs.",
          authorName: "Alex",
          authoredAtMs: now - 12 * min,
          parents: [ocHash2],
          refs: [{ name: "feat/order-validation", kind: "local" }],
          pushed: false,
          files: [
            { path: "order-service/src/order/idempotency.ts", oldPath: null, status: "added", additions: 64, deletions: 0 },
            { path: "order-service/src/order/placement.ts", oldPath: null, status: "modified", additions: 18, deletions: 6 },
            { path: "order-service/tests/idempotency.test.ts", oldPath: null, status: "added", additions: 42, deletions: 0 },
          ],
        },
        {
          hash: ocHash2,
          shortHash: ocHash2.slice(0, 7),
          subject: "refactor(order): split currency rules from validator",
          body: "Keep validation helpers focused and reuse the ISO currency table across checkout endpoints.",
          authorName: "Alex",
          authoredAtMs: now - 2 * hour,
          parents: [ocHash3],
          refs: [],
          pushed: false,
          files: [
            { path: "order-service/src/order/currency-rules.ts", oldPath: "order-service/src/order/currencies.ts", status: "renamed", additions: 14, deletions: 8 },
            { path: "order-service/src/order/types.ts", oldPath: null, status: "modified", additions: 9, deletions: 3 },
          ],
        },
        {
          hash: ocHash3,
          shortHash: ocHash3.slice(0, 7),
          subject: "fix(order): handle empty warehouse priority list",
          body: "",
          authorName: "Sam",
          authoredAtMs: now - 1 * day,
          parents: [ocHash4, ocHash4b],
          refs: [{ name: "origin/feat/order-validation", kind: "remote" }, { name: "origin/feature/reports", kind: "remote" }],
          pushed: true,
          files: [
            { path: "order-service/src/order/routing.ts", oldPath: null, status: "modified", additions: 27, deletions: 11 },
            { path: "order-service/src/order/legacy-fallback.ts", oldPath: null, status: "deleted", additions: 0, deletions: 38 },
          ],
        },
        {
          hash: ocHash4,
          shortHash: ocHash4.slice(0, 7),
          subject: "feat(ledger): emit retry metadata on transient failures",
          body: "Propagate attempt count and backoff delay so dashboards can spot flaky downstream calls.",
          authorName: "Jordan",
          authoredAtMs: now - 3 * day,
          parents: [ocHash5],
          refs: [{ name: "v1.4.0", kind: "tag" }, { name: "origin/dev", kind: "remote" }],
          pushed: true,
          files: [
            { path: "order-service/src/ledger/client.ts", oldPath: null, status: "modified", additions: 31, deletions: 5 },
          ],
        },
        {
          hash: ocHash5,
          shortHash: ocHash5.slice(0, 7),
          subject: "chore: initialize order-core workspace",
          body: "Initial service layout, build configuration, and baseline test runner setup.",
          authorName: "Taylor",
          authoredAtMs: now - 12 * day,
          parents: [],
          refs: [{ name: "origin/main", kind: "remote" }, { name: "main", kind: "local" }],
          pushed: true,
          files: [
            { path: "package.json", oldPath: null, status: "added", additions: 48, deletions: 0 },
            { path: "tsconfig.json", oldPath: null, status: "added", additions: 22, deletions: 0 },
            { path: "order-service/src/index.ts", oldPath: null, status: "added", additions: 16, deletions: 0 },
          ],
        },
      ],
      entries: [
        {
          path: "order-service/src/order/validator.ts",
          oldPath: null,
          status: "added",
          staged: true,
          additions: 12,
          deletions: 0,
          hunks: [
            {
              header: "@@ -0,0 +1,12 @@",
              sectionHeading: "",
              oldStart: 0,
              oldCount: 0,
              newStart: 1,
              newCount: 12,
              lines: [
                { type: "add", oldLine: null, newLine: 1, text: 'import type { OrderRequest } from "./types";' },
                { type: "add", oldLine: null, newLine: 2, text: "" },
                { type: "add", oldLine: null, newLine: 3, text: "export class OrderValidationError extends Error {}" },
                { type: "add", oldLine: null, newLine: 4, text: "" },
                { type: "add", oldLine: null, newLine: 5, text: "export function validateOrderRequest(req: OrderRequest): void {" },
                { type: "add", oldLine: null, newLine: 6, text: "  if (req.amountCents <= 0) {" },
                { type: "add", oldLine: null, newLine: 7, text: '    throw new OrderValidationError("amount must be positive");' },
                { type: "add", oldLine: null, newLine: 8, text: "  }" },
                { type: "add", oldLine: null, newLine: 9, text: "  if (!req.currency) {" },
                { type: "add", oldLine: null, newLine: 10, text: '    throw new OrderValidationError("currency is required");' },
                { type: "add", oldLine: null, newLine: 11, text: "  }" },
                { type: "add", oldLine: null, newLine: 12, text: "}" },
              ],
            },
          ],
          rawSnippet: [
            "+++ b/order-service/src/order/validator.ts",
            "@@ -0,0 +1,12 @@",
            '+import type { OrderRequest } from "./types";',
            "+export class OrderValidationError extends Error {}",
            "+export function validateOrderRequest(req: OrderRequest): void {",
            '+    throw new OrderValidationError("amount must be positive");',
            "+}",
          ].join("\n"),
        },
        {
          path: "order-service/src/order/placement.ts",
          oldPath: null,
          status: "modified",
          staged: false,
          additions: 4,
          deletions: 4,
          hunks: [
            {
              header: "@@ -42,7 +42,7 @@ export async function placeOrder",
              sectionHeading: "export async function placeOrder",
              oldStart: 42,
              oldCount: 7,
              newStart: 42,
              newCount: 7,
              lines: [
                { type: "context", oldLine: 42, newLine: 42, text: "export async function placeOrder(req: OrderRequest): Promise<OrderReceipt> {" },
                { type: "del", oldLine: 43, newLine: null, text: "  if (!req) {" },
                { type: "del", oldLine: 44, newLine: null, text: "    return OrderReceipt.invalid();" },
                { type: "del", oldLine: 45, newLine: null, text: "  }" },
                { type: "add", oldLine: null, newLine: 43, text: "  validateOrderRequest(req);" },
                { type: "add", oldLine: null, newLine: 44, text: "  const idemKey = idempotencyKey(req);" },
                { type: "add", oldLine: null, newLine: 45, text: "  logger.info(`reserved inventory for ${idemKey}`);" },
                { type: "del", oldLine: 46, newLine: null, text: previousReservation },
                { type: "add", oldLine: null, newLine: 46, text: nextReservation },
                { type: "context", oldLine: 47, newLine: 47, text: "  return ledger.record(req, reservation);" },
                { type: "context", oldLine: 48, newLine: 48, text: "}" },
              ],
            },
          ],
          rawSnippet: [
            "@@ -42,7 +42,7 @@ export async function placeOrder",
            "-  if (!req) {",
            "-    return OrderReceipt.invalid();",
            "-  }",
            "+  validateOrderRequest(req);",
            "+  const idemKey = idempotencyKey(req);",
            "+  logger.info(`reserved inventory for ${idemKey}`);",
            `-${previousReservation}`,
            `+${nextReservation}`,
          ].join("\n"),
        },
        {
          path: "order-service/tests/placement.test.ts",
          oldPath: null,
          status: "untracked",
          wasUntracked: true,
          staged: false,
          additions: 10,
          deletions: 0,
          hunks: [
            {
              header: "@@ -0,0 +1,10 @@",
              sectionHeading: "",
              oldStart: 0,
              oldCount: 0,
              newStart: 1,
              newCount: 10,
              lines: [
                { type: "add", oldLine: null, newLine: 1, text: 'import { describe, expect, it } from "vitest";' },
                { type: "add", oldLine: null, newLine: 2, text: 'import { placeOrder } from "../src/order/placement";' },
                { type: "add", oldLine: null, newLine: 3, text: "" },
                { type: "add", oldLine: null, newLine: 4, text: 'describe("placeOrder", () => {' },
                { type: "add", oldLine: null, newLine: 5, text: '  it("rejects orders with non-positive amounts", async () => {' },
                { type: "add", oldLine: null, newLine: 6, text: "    await expect(placeOrder({ amountCents: 0 }, {} as never)).rejects.toThrow(" },
                { type: "add", oldLine: null, newLine: 7, text: '      "amount must be positive",' },
                { type: "add", oldLine: null, newLine: 8, text: "    );" },
                { type: "add", oldLine: null, newLine: 9, text: "  });" },
                { type: "add", oldLine: null, newLine: 10, text: "});" },
              ],
            },
          ],
          rawSnippet: [
            '+import { describe, expect, it } from "vitest";',
            '+import { placeOrder } from "../src/order/placement";',
            '+describe("placeOrder", () => {',
            '+  it("rejects orders with non-positive amounts", async () => {',
            "+    await expect(placeOrder({ amountCents: 0 }, {} as never)).rejects.toThrow(",
            '+      "amount must be positive",',
            "+    );",
            "+  });",
            "+});",
          ].join("\n"),
        },
      ],
      remotes: ["origin"],
      localBranches: ["main", "feat/order-validation"],
      remoteBranches: [
        "origin/main",
        "origin/dev",
        "origin/feat/order-validation",
        "origin/feature/reports",
      ],
      occupied: [],
    },
    {
      relPath: "payment-gateway",
      name: "payment-gateway",
      branch: "main",
      detached: false,
      upstream: "origin/main",
      ahead: 0,
      behind: 1,
      commits: [
        {
          hash: pgHash1,
          shortHash: pgHash1.slice(0, 7),
          subject: "fix(refund): surface upstream error code in response",
          body: "Preserve structured error codes so callers can distinguish retryable timeouts from invalid charges.",
          authorName: "Sam",
          authoredAtMs: now - 5 * hour,
          parents: [pgHash2],
          refs: [
            { name: "main", kind: "local" },
            { name: "origin/main", kind: "remote" },
          ],
          pushed: true,
          files: [
            { path: "gateway-adapter/internal/refund/errors.go", oldPath: null, status: "modified", additions: 19, deletions: 4 },
            { path: "gateway-adapter/internal/refund/client_test.go", oldPath: null, status: "modified", additions: 28, deletions: 3 },
          ],
        },
        {
          hash: pgHash2,
          shortHash: pgHash2.slice(0, 7),
          subject: "feat(config): support per-provider circuit breaker limits",
          body: "",
          authorName: "Jordan",
          authoredAtMs: now - 4 * day,
          parents: [pgHash3],
          refs: [{ name: "v0.9.2", kind: "tag" }, { name: "origin/dev", kind: "remote" }],
          pushed: true,
          files: [
            { path: "gateway-adapter/config/application-prod.yml", oldPath: null, status: "modified", additions: 12, deletions: 2 },
            { path: "gateway-adapter/internal/breaker/policy.go", oldPath: null, status: "added", additions: 54, deletions: 0 },
          ],
        },
        {
          hash: pgHash3,
          shortHash: pgHash3.slice(0, 7),
          subject: "chore: bootstrap payment-gateway adapter",
          body: "",
          authorName: "Alex",
          authoredAtMs: now - 16 * day,
          parents: [],
          refs: [],
          pushed: true,
          files: [
            { path: "gateway-adapter/go.mod", oldPath: null, status: "added", additions: 15, deletions: 0 },
            { path: "gateway-adapter/cmd/server/main.go", oldPath: null, status: "added", additions: 39, deletions: 0 },
          ],
        },
      ],
      entries: [
        {
          path: "gateway-adapter/internal/refund/client.go",
          oldPath: null,
          status: "modified",
          staged: false,
          additions: 5,
          deletions: 2,
          hunks: [
            {
              header: "@@ -88,5 +88,8 @@ func (c *Client) Refund",
              sectionHeading: "func (c *Client) Refund",
              oldStart: 88,
              oldCount: 5,
              newStart: 88,
              newCount: 8,
              lines: [
                { type: "context", oldLine: 88, newLine: 88, text: "func (c *Client) Refund(chargeID string, amountCents int64) (*Refund, error) {" },
                { type: "del", oldLine: 89, newLine: null, text: '\treturn c.http.Post("/v1/refunds", map[string]string{"charge": chargeID})' },
                { type: "del", oldLine: 90, newLine: null, text: "}" },
                { type: "add", oldLine: null, newLine: 89, text: '\tpayload := map[string]any{"charge": chargeID, "amount": amountCents}' },
                { type: "add", oldLine: null, newLine: 90, text: "\treturn c.retryPolicy.Do(func() (*Refund, error) {" },
                { type: "add", oldLine: null, newLine: 91, text: '\t\treturn c.http.Post("/v1/refunds", payload)' },
                { type: "add", oldLine: null, newLine: 92, text: "\t})" },
                { type: "add", oldLine: null, newLine: 93, text: "}" },
                { type: "context", oldLine: 91, newLine: 94, text: "" },
                { type: "context", oldLine: 92, newLine: 95, text: "func (c *Client) Get(chargeID string) (*Charge, error) {" },
              ],
            },
          ],
          rawSnippet: [
            "@@ -88,5 +88,8 @@ func (c *Client) Refund",
            '-\treturn c.http.Post("/v1/refunds", map[string]string{"charge": chargeID})',
            "-}",
            '+\tpayload := map[string]any{"charge": chargeID, "amount": amountCents}',
            "+\treturn c.retryPolicy.Do(func() (*Refund, error) {",
            '+\t\treturn c.http.Post("/v1/refunds", payload)',
            "+\t})",
            "+}",
          ].join("\n"),
        },
        {
          path: "gateway-adapter/config/application-prod.yml",
          oldPath: null,
          status: "modified",
          staged: false,
          additions: 2,
          deletions: 1,
          hunks: [
            {
              header: "@@ -14,3 +14,4 @@ payment:",
              sectionHeading: "payment:",
              oldStart: 14,
              oldCount: 3,
              newStart: 14,
              newCount: 4,
              lines: [
                { type: "context", oldLine: 14, newLine: 14, text: "  stripe:" },
                { type: "del", oldLine: 15, newLine: null, text: "    timeout-ms: 3000" },
                { type: "add", oldLine: null, newLine: 15, text: "    timeout-ms: 5000" },
                { type: "add", oldLine: null, newLine: 16, text: "    max-retries: 2" },
              ],
            },
          ],
          rawSnippet: [
            "@@ -14,3 +14,4 @@ payment:",
            "-    timeout-ms: 3000",
            "+    timeout-ms: 5000",
            "+    max-retries: 2",
          ].join("\n"),
        },
      ],
      remotes: ["origin"],
      localBranches: ["main"],
      remoteBranches: ["origin/main", "origin/dev"],
      occupied: [],
    },
  ];
}

export function createMockBridge(scenario: string): Bridge {
  const installedSkills = new Set<string>();
  const automationsChangedHandlers = new Set<() => void>();
  const automationRunHandlers = new Set<(run: AutomationRun) => void>();
  const mockRunsByAutomation = new Map<string, AutomationRun[]>([
    [
      "mock-global-clean",
      [
        {
          runId: "run-demo-clean-1",
          automationId: "mock-global-clean",
          status: "succeeded",
          startedAt: Date.now() - 86_400_000,
          endedAt: Date.now() - 86_396_000,
          exitCode: 0,
          params: {},
        },
      ],
    ],
    [
      "mock-proj-pack",
      [
        {
          runId: "run-demo-pack-2",
          automationId: "mock-proj-pack",
          status: "succeeded",
          startedAt: Date.now() - 7_200_000,
          endedAt: Date.now() - 6_828_000,
          exitCode: 0,
          params: { SKIP_TESTS: "" },
        },
        {
          runId: "run-demo-pack-1",
          automationId: "mock-proj-pack",
          status: "failed",
          startedAt: Date.now() - 93_600_000,
          endedAt: Date.now() - 93_537_000,
          exitCode: 1,
          params: { SKIP_TESTS: "" },
        },
      ],
    ],
  ]);
  const mockRunOutputs = new Map<string, string>([
    [
      "run-demo-clean-1",
      "\u001b[36m$ rm -rf ~/Library/Caches/demo-build\u001b[0m\n\u001b[32m✓ Freed 1.4 GB of temporary build cache.\u001b[0m\n",
    ],
    [
      "run-demo-pack-2",
      "\u001b[1m> pnpm typecheck && pnpm test && pnpm tauri build\u001b[0m\n\u001b[32m✓\u001b[0m tsc --noEmit passed (0 errors)\n\u001b[32m✓\u001b[0m vitest run (128 tests passed)\n   \u001b[32;1mCompiling\u001b[0m helm v0.2.13\n    \u001b[32;1mFinished\u001b[0m `release` profile [optimized] target(s)\n    \u001b[32;1mBundling\u001b[0m Helm.app\n",
    ],
    [
      "run-demo-pack-1",
      "\u001b[1m> pnpm typecheck && pnpm test && pnpm tauri build\u001b[0m\n\u001b[31merror TS2345:\u001b[0m Argument of type 'string | undefined' is not assignable to parameter of type 'string'.\n",
    ],
  ]);
  const mockActiveTimers = new Map<string, ReturnType<typeof setInterval>>();
  let mockAutomations: Automation[] = [
    {
      id: "mock-global-clean",
      slug: "clean-build-cache",
      name: "清理构建缓存",
      description: "清理本机临时构建产物与缓存目录",
      command: "rm -rf ~/Library/Caches/demo-build",
      cwd: ".",
      location: "global",
      file: "~/Library/Application Support/local.helm.desktop/automations/global/clean-build-cache.json",
      params: [],
      confirm: true,
      timeoutMinutes: 10,
      artifacts: [],
      resolvedArtifacts: [],
      origin: "user",
      trust: "trusted",
      lastRun: mockRunsByAutomation.get("mock-global-clean")?.[0],
    },
    {
      id: "mock-proj-pack",
      slug: "pack-app",
      name: "打包桌面应用",
      description: "类型检查、测试后执行生产打包",
      command: "pnpm typecheck && { [ -n \"${HELM_PARAM_SKIP_TESTS:-}\" ] || pnpm test; } && pnpm tauri build",
      cwd: ".",
      location: "project-local",
      projectPath: "/Users/demo/app",
      file: "~/Library/Application Support/local.helm.desktop/automations/projects/demo/pack-app.json",
      params: [
        { key: "SKIP_TESTS", label: "跳过测试", type: "boolean", default: false },
      ],
      confirm: false,
      timeoutMinutes: 60,
      artifacts: ["src-tauri/target/release/bundle/macos/Helm.app"],
      resolvedArtifacts: [
        {
          raw: "src-tauri/target/release/bundle/macos/Helm.app",
          resolvedPath: "/Users/demo/app/src-tauri/target/release/bundle/macos/Helm.app",
          exists: true,
        },
      ],
      origin: "user",
      trust: "trusted",
      lastRun: mockRunsByAutomation.get("mock-proj-pack")?.[0],
    },
    {
      id: "mock-proj-release-check",
      slug: "release-check",
      name: "发布前检查",
      description: "运行只读发布门禁脚本，扫描工作树与构建二进制",
      command: "bash scripts/check-release.sh",
      cwd: ".",
      location: "project-shared",
      projectPath: "/Users/demo/app",
      file: "/Users/demo/app/.helm/automations/release-check.json",
      params: [],
      confirm: false,
      timeoutMinutes: 15,
      artifacts: [],
      resolvedArtifacts: [],
      origin: "agent",
      trust: "untrusted",
    },
  ];
  const emitAutomationsChanged = () => {
    for (const fn of automationsChangedHandlers) fn();
  };
  const emitAutomationRunUpdated = (run: AutomationRun) => {
    for (const fn of automationRunHandlers) fn(run);
  };
  const skillPathFor = (skill: BuiltinSkillId, host: SkillTargetHost): string => {
    switch (host) {
      case "claude": return `~/.claude/skills/${skill}`;
      case "codex": return `~/.agents/skills/${skill}`;
      case "antigravity": return `~/.gemini/config/skills/${skill}`;
      case "kimi": return `~/.kimi-code/skills/${skill}`;
      case "pi": return `~/.pi/agent/skills/${skill}`;
      case "opencode": return `~/.config/opencode/skills/${skill}`;
    }
  };
  const mockFileOverrides = new Map<string, { content: string; version: number }>();
  const mockFileKey = (cwd: string, path: string) => `${cwd}\0${path}`;
  const mockFileStampFor = (cwd: string, relPath: string): string => {
    if (relPath.startsWith("jar:") || relPath.startsWith("jdk:/")) return "virtual";
    if (relPath.startsWith("external:")) return `mock:${relPath}`;
    try {
      const cleanPath = normalizeMockRelPath(relPath, false);
      const override = mockFileOverrides.get(mockFileKey(cwd, cleanPath));
      return override ? `mock:${cleanPath}:v${override.version}` : `mock:${cleanPath}`;
    } catch {
      return `mock:${relPath}`;
    }
  };
  const demoPlugin = {
    id: "plugin.demo" as const, name: "示例助手", version: "1.0.0", apiVersion: "1.3.0", source: "demo", root: "/demo",
    enabled: true, status: "ready" as const, message: "", runtime: null, capabilities: ["chat.usage", "usage.history"], settings: [], values: {},
  };

  const mockVersions: Record<BuiltinHarnessId, string> = {
    claude: "2.1.346",
    codex: "0.174.0",
    antigravity: "1.5.21",
    pi: "1.0.0",
    opencode: "1.0.0",
    kimi: "2.3.1",
  };
  const activeScenario = (): string => {
    if (typeof window !== "undefined" && typeof window.location?.search === "string") {
      const fromQuery = new URLSearchParams(window.location.search).get("scenario");
      if (fromQuery) return fromQuery;
    }
    return scenario;
  };
  const latestMockVersion = (id: BuiltinHarnessId): string =>
    activeScenario() === "no-updates" ? mockVersions[id] : MOCK_HARNESS_UPDATE_META[id].latest;
  const codexModels = [
    { id: "gpt-test", name: "GPT Test", thoughtLevels: ["low", "medium", "high", "xhigh", "max", "ultra"], supportsFast: true },
    { id: "gpt-small", name: "GPT Small", thoughtLevels: ["low", "medium"] },
  ];
  const codexHistory = scenario === "codex" ? ["检查登录流程", "排查构建失败", "整理项目结构"].map((title, i) => ({
    id: `codex-demo-${i}`, title, cwd: "/demo/project", modifiedAtMs: Date.now() - 300000 * i, source: i ? "Codex" : "CLI",
  })) : [];
  const sessionHandlers = new Set<(payload: SessionEventPayload) => void>();
  const guardHandlers = new Set<(status: GuardStatus) => void>();
  const turnScript = turns[scenario] ?? defaultTurn;
  interface MockRunState {
    stopped: boolean;
    activeLoop: boolean;
    phase: "idle" | "thinking" | "streaming" | "tool";
    openThinkingIndex: number | null;
    pendingRequestIds: Set<string>;
    turnIndex: number;
  }

  const running = new Map<string, MockRunState>();
  const stdinQueues = new Map<string, string[]>();
  const tabTurnCounters = new Map<string, number>();
  const permissionWaiters = new Map<string, { tabId: string; toolUseId: string; resolve: (decision: PermissionDecision) => void }>();
  const lastPrompts = new Map<string, string>();
  const tabCwds = new Map<string, string>();
  const tabResumeSessionIds = new Map<string, string>();
  const recordedSessions = new Map<string, { cwd: string; lines: Record<string, unknown>[] }>();

  const enqueueStdin = (tabId: string, text: string) => {
    const queue = stdinQueues.get(tabId);
    if (queue) queue.push(text);
    else stdinQueues.set(tabId, [text]);
  };

  const shiftStdin = (tabId: string): string | undefined => {
    const queue = stdinQueues.get(tabId);
    if (!queue || queue.length === 0) return undefined;
    const next = queue.shift();
    if (queue.length === 0) stdinQueues.delete(tabId);
    return next;
  };
  let mockControlSeq = 0;
  let appUpdated = false;
  let sessions: SessionSummary[] = sampleSessions.map((item) => ({ ...item }));
  let acpSessions = [
    { sessionId: "agy-demo-1", cwd: "/Users/demo/app", title: "项目探索", updatedAt: new Date(Date.now() - 120_000).toISOString() as string | null },
    { sessionId: "agy-demo-2", cwd: "/Users/demo/notes", title: "整理笔记", updatedAt: null },
  ];
  let acpForkSeq = 0;
  let acpStepSeq = 1;
  const initialAcpHistory =
    scenario === "subagents"
      ? [
          { sessionUpdate: "user_message_chunk", content: { type: "text", text: "并行检查子代理状态流、图标组件与发布脚本" }, messageId: "u-1" },
          { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "先分派三个子智能体并行核对不同模块。" }, messageId: "step-1" },
          {
            sessionUpdate: "subagent_update",
            eventId: "demo-ev-1",
            subagentId: "demo-sub-arch",
            sessionId: "agy-demo-1-sub-backend",
            name: "状态同步审查",
            role: "developer",
            model: "gpt-6.2-sol",
            effort: "high",
            action: "started",
            status: "running",
          },
          {
            sessionUpdate: "subagent_update",
            eventId: "demo-ev-1b",
            subagentId: "demo-sub-arch",
            sessionId: "agy-demo-1-sub-backend",
            name: "状态同步审查",
            action: "interacted",
            detail: "重点检查生命周期事件去重与列表分组",
          },
          {
            sessionUpdate: "subagent_update",
            eventId: "demo-ev-1c",
            subagentId: "demo-sub-arch",
            sessionId: "agy-demo-1-sub-backend",
            name: "状态同步审查",
            action: "completed",
            status: "completed",
            detail: "已确认只读会话加载不会触发额外提示，生命周期事件按 eventId 稳定去重。",
          },
          {
            sessionUpdate: "subagent_update",
            eventId: "demo-ev-2",
            subagentId: "demo-sub-ui",
            sessionId: "agy-demo-1-sub-docs",
            name: "界面图标走查",
            role: "reviewer",
            model: "claude-sonnet-4-6",
            action: "started",
            status: "running",
            prompt: "检查 src/ui/Icons.tsx 与动效过渡配置",
          },
          {
            sessionUpdate: "subagent_update",
            eventId: "demo-ev-3",
            subagentId: "demo-sub-quota",
            name: "构建校验执行",
            role: "worker",
            model: "gpt-6.2-sol",
            action: "failed",
            status: "failed",
            detail: "测试环境额度已达上限，请切换模型或稍后重试。",
          },
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "状态同步审查已率先完成，界面走查仍在后台运行；我先单独派发文档核对任务。" },
            messageId: "step-2",
          },
          {
            sessionUpdate: "subagent_update",
            eventId: "demo-ev-4",
            subagentId: "demo-sub-docs-solo",
            sessionId: "agy-demo-1-sub-docs",
            name: "文档说明核对",
            role: "reviewer",
            model: "claude-haiku-4-5",
            effort: "medium",
            action: "completed",
            status: "completed",
            detail: "已核对插件 chat.subagents 能力描述。",
          },
        ]
      : [
          { sessionUpdate: "user_message_chunk", content: { type: "text", text: "请概述这个项目" } },
          { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "先查看项目结构。" }, messageId: "step-1" },
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "这是一个示例项目，可以继续提问。" }, messageId: "step-1" },
        ];
  const acpHistories = new Map<string, Record<string, unknown>[]>([
    ["agy-demo-1", structuredClone(initialAcpHistory)],
    ["agy-demo-2", structuredClone(initialAcpHistory)],
  ]);
  const mockReposByCwd = new Map<string, MockGitRepo[]>();
  const pendingAcpCommits = new Map<string, () => void>();

  const getMockRepos = (cwd: string): MockGitRepo[] => {
    let repos = mockReposByCwd.get(cwd);
    if (!repos) {
      repos = createInitialMockRepos();
      if (scenario === "git-single") {
        repos = [{ ...repos[0], relPath: ".", name: "workspace" }];
      }
      if (scenario === "merge") {
        repos[0].mergeHead = "abc123";
        repos[0].entries = ["validator.ts", "rules.ts", "validator.test.ts"].map(path => ({
          path: "src/order/" + path, oldPath: null, status: "conflicted",
          staged: false, additions: 0, deletions: 0, hunks: [], rawSnippet: "",
        }));
      }
      mockReposByCwd.set(cwd, repos);
    }
    return repos;
  };

  const MOCK_FILE_STATUS_PRIORITY: Record<GitFileStatus, number> = {
    conflicted: 7,
    added: 6,
    renamed: 5,
    copied: 4,
    modified: 3,
    untracked: 2,
    deleted: 1,
  };

  const mockRepoStamp = (repo: MockGitRepo): string => {
    const sig = repo.entries.map((e) => `${e.staged ? "S" : "U"}:${e.status}:${e.path}:${e.additions}:${e.deletions}`).join("|");
    return `${repo.branch}:${repo.mergeHead ?? ""}:${repo.commits.length}:${repo.stashes?.length ?? 0}:${sig}`;
  };

  const buildSnapshot = (cwd: string): WorkspaceGitSnapshot => {
    const baseCwd = cwd.replace(/\/+$/, "") || "/Users/demo/workspace";
    const repos = getMockRepos(baseCwd);
    const repoSummaries: RepoSummary[] = repos
      .map((repo) => {
        const toChange = (entry: MockGitEntry): RepoFileChange => ({
          path: entry.path,
          oldPath: entry.oldPath,
          workspaceRelPath: repo.relPath === "." ? entry.path : `${repo.relPath}/${entry.path}`,
          status: entry.status,
          staged: entry.staged,
          additions: entry.additions,
          deletions: entry.deletions,
        });
        const staged = repo.entries.filter((e) => e.staged).map(toChange);
        const unstaged = repo.entries.filter((e) => !e.staged).map(toChange);
        const additions = repo.entries.reduce((sum, e) => sum + e.additions, 0);
        const deletions = repo.entries.reduce((sum, e) => sum + e.deletions, 0);
        const unpushedCommits = repo.commits.filter((c) => !c.pushed).length;
        return {
          relPath: repo.relPath,
          mergeHead: repo.mergeHead,
          indexStamp: mockRepoStamp(repo),
          stashCount: repo.stashes?.length ?? 0,
          name: repo.name,
          absPath: repo.relPath === "." ? baseCwd : `${baseCwd}/${repo.relPath}`,
          branch: repo.branch,
          detached: repo.detached,
          upstream: repo.upstream,
          ahead: repo.ahead,
          behind: repo.behind,
          unpushedCommits,
          hasHead: repo.commits.length > 0,
          staged,
          unstaged,
          totalChanged: staged.length + unstaged.length,
          additions,
          deletions,
          error: null,
        };
      })
      .sort((a, b) => {
        if ((a.totalChanged > 0) !== (b.totalChanged > 0)) return a.totalChanged > 0 ? -1 : 1;
        return a.relPath.localeCompare(b.relPath);
      });

    return {
      cwd: baseCwd,
      repos: repoSummaries,
      totalChangedFiles: repoSummaries.reduce((sum, r) => sum + r.totalChanged, 0),
      totalAdditions: repoSummaries.reduce((sum, r) => sum + r.additions, 0),
      totalDeletions: repoSummaries.reduce((sum, r) => sum + r.deletions, 0),
      scannedAtMs: Date.now(),
    };
  };

  const emit = (tabId: string, event: SessionEvent) => {
    for (const handler of sessionHandlers) handler({ tabId, event });
  };

  interface MockAcpState {
    ready: Promise<void>;
    config: AcpConfigOption[];
    generation: number;
    active: boolean;
    sessionId: string;
    dangerouslySkipPermissions?: boolean;
    harness?: string;
    permission?: { id: string; resolve: (value: string | null) => void };
    form?: { id: string; resolve: () => void };
    question?: {
      id: string;
      asyncMessage: boolean;
      questions: { id: string; question: string; isSecret?: boolean }[];
      resolve?: () => void;
    };
  }
  const acpRuns = new Map<string, MockAcpState>();
  let acpPermissionSeq = 0;
  const workspaceModels = (harness: "pi" | "opencode") => {
    const provider = harness === "pi" ? "demo:" : "demo/";
    return [
      { id: `${provider}fast`, name: harness === "pi" ? "Pi Fast" : "OpenCode Fast", thoughtLevels: [] },
      { id: `${provider}balanced`, name: "Balanced", thoughtLevels: [] },
    ];
  };
  const kimiOptions = (): AcpConfigOption[] => [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "flash", options: [
      { value: "flash", name: "Kimi K3.2 Flash" }, { value: "default", name: "Kimi Default" },
    ] },
    { id: "thinking", name: "Thinking", category: "thought_level", type: "select", currentValue: "high",
      options: ["off", "low", "high", "max"].map(value => ({ value, name: value })) },
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
      options: ["default", "plan", "auto", "yolo"].map(value => ({ value, name: value.toUpperCase() })) },
  ];
  const acpOptions = (): AcpConfigOption[] => [
    { id: "model", name: "模型", category: "model", type: "select", currentValue: "gemini-neon", options: [
      { value: "gemini-neon", name: "Gemini 4 Neon" }, { value: "gemini-carbon", name: "Gemini 4 Carbon" }, { value: "claude-sonnet", name: "Claude Sonnet 5.5" },
    ] },
    { id: "thought_level", name: "思考程度", category: "thought_level", type: "select", currentValue: "high", options: [
      { value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }, { value: "xhigh", name: "Xhigh" },
    ] },
    { id: "mode", name: "模式", category: "mode", type: "select", currentValue: "default", options: [
      { value: "default", name: "Default" }, { value: "accept-edits", name: "Accept edits" }, { value: "auto", name: "Auto" }, { value: "plan", name: "Plan" },
    ] },
  ];
  const acpUpdate = (tabId: string, update: Record<string, unknown>) => {
    const state = acpRuns.get(tabId);
    if (state?.active && ["codex_turn", "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(String(update.sessionUpdate))) {
      acpHistories.get(state.sessionId)?.push(structuredClone(update));
    }
    emit(tabId, { kind: "acp_update", update });
  };
  const acpChunk = (tabId: string, kind: string, text: string, messageId?: string) =>
    acpUpdate(tabId, { sessionUpdate: kind, content: { type: "text", text }, ...(messageId ? { messageId } : {}) });
  let codexQuestionSeq = 0;
  const mockQuestions = () => [
    { id: "mock-q-scope", question: "接入范围？", isOther: false, isSecret: false, options: [
      { label: "[推荐] 完整接入", description: "包含问题与协作模式" },
      { label: "基础聊天", description: "仅普通对话" },
    ] },
    { id: "mock-q-note", question: "补充说明？", isOther: true, isSecret: false, options: [] },
  ];
  const emitMockQuestion = (tabId: string, state: MockAcpState, asyncMessage: boolean) => {
    const questions = mockQuestions();
    const id = `mock-codex-q-${++codexQuestionSeq}`;
    state.question = { id, asyncMessage, questions };
    acpUpdate(tabId, { sessionUpdate: "codex_question", requestId: id, blocking: !asyncMessage, asyncMessage, questions });
    return state.question;
  };
  const resolveMockQuestion = (tabId: string, state: MockAcpState, answers: Record<string, string> | null, followUp: boolean) => {
    const question = state.question;
    if (!question) throw { code: "unknown_request", message: "请求不存在" };
    const text = answers == null ? null : question.questions.map((q) => {
      const answer = q.isSecret ? "已隐藏" : answers[q.id] ?? "";
      return `问：${q.question}\n答：${answer}`;
    }).join("\n\n");
    delete state.question;
    acpUpdate(tabId, { sessionUpdate: "codex_question_resolved", requestId: question.id, text, followUp });
    question.resolve?.();
  };

  const mockModeKey = "helm.mock-claude-mode." + scenario;
  const initialMode = scenario === "local" || scenario === "local-missing" || scenario === "local-auth" ? false : true;
  let guardEnabled = initialMode;
  let localSignedIn = scenario !== "local-auth";
  const guardError = () => ({ code: guard.reachable ? "gate_closed" : "guard_unreachable", message: guard.reason ?? "" });
  const ensureClaudeReady = () => {
    if (guardEnabled && !guard.canLaunch) throw guardError();
    if (!guardEnabled && scenario === "local-missing") throw { code: "claude_not_found", message: "未检测到 Claude Code CLI" };
  };
  const guard: GuardStatus =
    scenario === "guard-down"
      ? { ...openGuard, reachable: false, gateOpen: false, canLaunch: false, reason: "ClaudeGuard 未运行", claudeBin: null }
      : scenario === "gate-closed"
        ? { ...openGuard, gateOpen: false, gateCode: "exit_policy_failed", reason: "出口 IP 校验未通过", canLaunch: false, leaseRemainingSec: 0 }
        : openGuard;

  const mockCommands = (harness: string) => harness === "kimi" ? [
    { name: "compact", description: "压缩上下文" },
    { name: "usage", description: "查看用量" },
    { name: "status", description: "查看会话状态" },
  ] : [
    { name: "goal", description: "设置目标" },
    { name: "compact", description: "压缩上下文" },
    { name: "plan", description: "规划任务" },
    ...(["codex", "antigravity"].includes(harness)
      ? [{ name: "code-review", description: "审查代码变更", kind: "skill" as const }]
      : []),
  ];

  const initFromFixture = (): InitResponse => {
    const first = parseLines(turnScript).find((line) => line.type === "control_response") as
      | { response: { response: InitResponse } }
      | undefined;
    return first?.response.response ?? {};
  };

  async function replayExtendedThinking(tabId: string, promptText: string, state: MockRunState) {
    const tabCwd = tabCwds.get(tabId) ?? "/Users/demo/app";
    const sessionId = tabResumeSessionIds.get(tabId) ?? `mock-thinking-${tabId}`;
    if (!recordedSessions.has(sessionId)) {
      recordedSessions.set(sessionId, { cwd: tabCwd, lines: [] });
      emit(tabId, {
        kind: "cli",
        value: {
          type: "system",
          subtype: "init",
          session_id: sessionId,
          cwd: tabCwd,
          model: "claude-opus-4-6",
          permissionMode: "default",
        },
      });
    }
    emit(tabId, {
      kind: "cli",
      value: {
        type: "user",
        isReplay: true,
        uuid: `u-think-${Date.now().toString(36)}`,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: promptText },
      },
    });

    const msgId = `msg_think_${Date.now().toString(36)}`;
    state.phase = "thinking";
    state.openThinkingIndex = 0;
    emit(tabId, {
      kind: "cli",
      value: {
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "message_start",
          message: {
            id: msgId,
            model: "claude-opus-4-6",
            usage: { input_tokens: 1800, cache_read_input_tokens: 6400, output_tokens: 12 },
          },
        },
      },
    });
    emit(tabId, {
      kind: "cli",
      value: {
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      },
    });

    const thoughtChunks = [
      ...(scenario === "thinking" ? ["Check the timeout in `auth.ts`.\n"] : []),
      "正在全面梳理安全边界与代理链路证据位置…\n",
      "检查 HTTP_PROXY / HTTPS_PROXY 注入路径与子进程环境白名单…\n",
      "核对直连域名放行策略与本地 127.0.0.1 回环规则…\n",
      "交叉比对配置文件权限与凭据隔离情况…\n",
      "整理暴露原因、影响等级与 ClaudeGuard 加固建议清单…\n",
      "汇总总体防护评分与优先修复顺序…",
    ];
    let fullThought = "";
    for (const chunk of thoughtChunks) {
      if (state.stopped) return;
      await delay(900);
      if (state.stopped) return;
      fullThought += chunk;
      emit(tabId, {
        kind: "cli",
        value: {
          type: "stream_event",
          parent_tool_use_id: null,
          event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: chunk } },
        },
      });
    }

    if (state.stopped) return;
    state.openThinkingIndex = null;
    state.phase = "streaming";
    emit(tabId, {
      kind: "cli",
      value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 0 } },
    });
    const replyText = `已完成深度分析，并整理出关键发现与优先修复清单（针对「${promptText.slice(0, 32)}」）。`;
    emit(tabId, {
      kind: "cli",
      value: {
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      },
    });
    emit(tabId, {
      kind: "cli",
      value: {
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: replyText } },
      },
    });
    emit(tabId, {
      kind: "cli",
      value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 1 } },
    });
    emit(tabId, {
      kind: "cli",
      value: {
        type: "assistant",
        uuid: `a-think-${Date.now().toString(36)}`,
        timestamp: new Date().toISOString(),
        message: {
          id: msgId,
          role: "assistant",
          content: [
            { type: "thinking", thinking: fullThought },
            { type: "text", text: replyText },
          ],
        },
      },
    });
    state.phase = "idle";
    emit(tabId, {
      kind: "cli",
      value: {
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 5600,
        total_cost_usd: 0.018,
        usage: { input_tokens: 1800, cache_read_input_tokens: 6400, output_tokens: 320 },
        num_turns: 1,
        result: replyText,
        terminal_reason: "completed",
      },
    });
  }

  async function replayMidTurnContinuation(tabId: string, injectedText: string, state: MockRunState) {
    emit(tabId, {
      kind: "cli",
      value: {
        type: "user",
        isReplay: true,
        uuid: `u-inject-${Date.now().toString(36)}`,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: injectedText },
      },
    });

    await delay(180);
    if (state.stopped) return;

    const msgId = `msg_inject_${Date.now().toString(36)}`;
    state.phase = "thinking";
    state.openThinkingIndex = 0;
    emit(tabId, {
      kind: "cli",
      value: {
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "message_start",
          message: {
            id: msgId,
            model: "claude-sonnet-4-5",
            usage: { input_tokens: 2800, cache_read_input_tokens: 9400, output_tokens: 24 },
          },
        },
      },
    });
    emit(tabId, {
      kind: "cli",
      value: {
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      },
    });
    await delay(220);
    if (state.stopped) return;
    const thought = "已收到工具调用边界注入的新指令，结合工具结果继续响应。";
    emit(tabId, {
      kind: "cli",
      value: {
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: thought } },
      },
    });
    state.openThinkingIndex = null;
    state.phase = "streaming";
    emit(tabId, {
      kind: "cli",
      value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 0 } },
    });

    const answer = `收到你在当前步骤后补充的指令「${injectedText}」，我已结合刚完成的工具结果按新要求继续处理完成。`;
    emit(tabId, {
      kind: "cli",
      value: {
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      },
    });
    for (const chunk of answer.match(/.{1,12}/g) ?? [answer]) {
      if (state.stopped) return;
      await delay(30);
      if (state.stopped) return;
      emit(tabId, {
        kind: "cli",
        value: {
          type: "stream_event",
          parent_tool_use_id: null,
          event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: chunk } },
        },
      });
    }
    if (state.stopped) return;
    emit(tabId, {
      kind: "cli",
      value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 1 } },
    });
    emit(tabId, {
      kind: "cli",
      value: {
        type: "assistant",
        uuid: `a-inject-${Date.now().toString(36)}`,
        timestamp: new Date().toISOString(),
        message: {
          id: msgId,
          role: "assistant",
          content: [
            { type: "thinking", thinking: thought },
            { type: "text", text: answer },
          ],
        },
      },
    });
    state.phase = "idle";
    emit(tabId, {
      kind: "cli",
      value: {
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 1120,
        total_cost_usd: 0.011,
        usage: { input_tokens: 2800, cache_read_input_tokens: 9400, output_tokens: 140 },
        num_turns: 2,
        result: answer,
        terminal_reason: "completed",
      },
    });
  }

  async function replayFollowUpTurn(tabId: string, promptText: string, state: MockRunState) {
    // Brief initial pause before first stream chunk so UI exercises immediate `正在思考` indicator
    await delay(220);
    if (state.stopped) return;

    emit(tabId, {
      kind: "cli",
      value: {
        type: "user",
        isReplay: true,
        uuid: `u-follow-${Date.now().toString(36)}`,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: promptText },
      },
    });

    const msgId = `msg_follow_${Date.now().toString(36)}`;
    state.phase = "thinking";
    state.openThinkingIndex = 0;
    emit(tabId, {
      kind: "cli",
      value: {
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "message_start",
          message: {
            id: msgId,
            model: "claude-opus-4-6",
            usage: { input_tokens: 2400, cache_read_input_tokens: 8200, output_tokens: 16 },
          },
        },
      },
    });
    emit(tabId, {
      kind: "cli",
      value: {
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      },
    });
    await delay(280);
    if (state.stopped) return;
    const thought = "已收到后续指令，直接进入实施步骤。";
    emit(tabId, {
      kind: "cli",
      value: {
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: thought } },
      },
    });
    state.openThinkingIndex = null;
    state.phase = "streaming";
    emit(tabId, {
      kind: "cli",
      value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 0 } },
    });

    const answer = `收到，已按你的后续指令「${promptText}」立即开始动手处理。`;
    emit(tabId, {
      kind: "cli",
      value: {
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      },
    });
    for (const chunk of answer.match(/.{1,10}/g) ?? [answer]) {
      if (state.stopped) return;
      await delay(35);
      if (state.stopped) return;
      emit(tabId, {
        kind: "cli",
        value: {
          type: "stream_event",
          parent_tool_use_id: null,
          event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: chunk } },
        },
      });
    }
    if (state.stopped) return;
    emit(tabId, {
      kind: "cli",
      value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 1 } },
    });
    emit(tabId, {
      kind: "cli",
      value: {
        type: "assistant",
        uuid: `a-follow-${Date.now().toString(36)}`,
        timestamp: new Date().toISOString(),
        message: {
          id: msgId,
          role: "assistant",
          content: [
            { type: "thinking", thinking: thought },
            { type: "text", text: answer },
          ],
        },
      },
    });
    state.phase = "idle";
    emit(tabId, {
      kind: "cli",
      value: {
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 950,
        total_cost_usd: 0.008,
        usage: { input_tokens: 2400, cache_read_input_tokens: 8200, output_tokens: 96 },
        num_turns: 1,
        result: answer,
        terminal_reason: "completed",
      },
    });
  }

  async function replay(tabId: string, promptText: string, state: MockRunState) {
    const wantsSlowThinking =
      scenario === "thinking" ||
      scenario === "steer" ||
      /思考|think|slow|long|深度分析|加固建议/i.test(promptText);
    if (wantsSlowThinking && state.turnIndex === 1) {
      await replayExtendedThinking(tabId, promptText, state);
      return;
    }
    if (state.turnIndex > 1 && scenario !== "auth") {
      await replayFollowUpTurn(tabId, promptText, state);
      return;
    }
    const tabCwd = tabCwds.get(tabId) ?? "/Users/demo/app";
    let activeSessionId: string | null = null;
    for (const message of parseLines(turnScript)) {
      if (state.stopped) return;
      await delay(TURN_DELAY_MS);
      if (state.stopped) return;
      if (message.type === "control_response") continue;
      if (message.type === "stream_event") {
        const ev = message.event as { type?: string; index?: number; content_block?: { type?: string } } | undefined;
        if (ev?.type === "content_block_start" && ev.content_block?.type === "thinking") {
          state.phase = "thinking";
          state.openThinkingIndex = ev.index ?? 0;
        } else if (ev?.type === "content_block_stop" && ev.index === state.openThinkingIndex) {
          state.openThinkingIndex = null;
          state.phase = "streaming";
        }
      }
      if (message.type === "control_request") {
        const request = message.request as {
          subtype: string;
          tool_name: string;
          input: Record<string, unknown>;
          tool_use_id: string;
          description?: string;
          decision_reason?: unknown;
          permission_suggestions?: unknown;
          agent_id?: string | null;
        };
        if (request.subtype !== "can_use_tool") continue;
        const requestId = message.request_id as string;
        state.phase = "tool";
        state.pendingRequestIds.add(requestId);
        emit(tabId, {
          kind: "permission_request",
          requestId,
          toolName: request.tool_name,
          input: request.input,
          toolUseId: request.tool_use_id,
          description: request.description ?? null,
          decisionReason: request.decision_reason ?? "该操作需要手动确认后执行",
          permissionSuggestions: request.permission_suggestions ?? [
            {
              type: "addRules",
              behavior: "allow",
              destination: "session",
              rules: [{ toolName: request.tool_name }],
            },
          ],
          agentId: request.agent_id ?? null,
        });
        const decision = await new Promise<PermissionDecision>((resolve) =>
          permissionWaiters.set(tabId+":"+requestId, { tabId, toolUseId: request.tool_use_id, resolve }),
        );
        state.pendingRequestIds.delete(requestId);
        if (state.stopped) return;
        if (decision.behavior === "deny" && decision.interrupt) {
          state.stopped = true;
          state.phase = "idle";
          emit(tabId, {
            kind: "cli",
            value: {
              type: "user",
              message: {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: request.tool_use_id,
                    content: "[Request interrupted by user for tool use]",
                    is_error: true,
                  },
                ],
              },
            },
          });
          emit(tabId, {
            kind: "cli",
            value: {
              type: "result",
              subtype: "error_during_execution",
              is_error: true,
              duration_ms: 420,
              total_cost_usd: 0,
              usage: { input_tokens: 0, output_tokens: 0 },
              num_turns: 1,
              result: "",
              terminal_reason: "aborted_tools",
            },
          });
          return;
        }
        continue;
      }
      if (message.type === "system" && message.subtype === "init" && typeof message.session_id === "string") {
        activeSessionId = tabResumeSessionIds.get(tabId) ?? message.session_id;
        if (activeSessionId !== message.session_id) {
          message.session_id = activeSessionId;
        }
        if (!recordedSessions.has(activeSessionId)) {
          recordedSessions.set(activeSessionId, { cwd: tabCwd, lines: [] });
        }
      } else if (activeSessionId) {
        const rec = recordedSessions.get(activeSessionId);
        if (rec) {
          if (message.type === "user" && message.isReplay === true) {
            rec.lines.push({
              type: "user",
              uuid: message.uuid,
              sessionId: activeSessionId,
              cwd: tabCwd,
              timestamp: new Date().toISOString(),
              message: { role: "user", content: promptText },
            });
          } else if (message.type === "user" || message.type === "assistant") {
            rec.lines.push({
              ...message,
              sessionId: activeSessionId,
              cwd: tabCwd,
              timestamp: typeof message.timestamp === "string" ? message.timestamp : new Date().toISOString(),
            });
          }
        }
      }
      if (message.type === "result") {
        if (scenario === "default") {
          const agentToolId = "toolu_mock_agent";
          const agentMsgId = `msg_mock_agent_${Date.now().toString(36)}`;
          emit(tabId, {
            kind: "cli",
            value: {
              type: "assistant",
              message: {
                id: agentMsgId,
                role: "assistant",
                content: [
                  {
                    type: "tool_use",
                    id: agentToolId,
                    name: "Agent",
                    input: { description: "检查工作区配置", subagent_type: "Explore" },
                  },
                ],
              },
            },
          });
          await delay(TURN_DELAY_MS);
          if (state.stopped) return;
          emit(tabId, {
            kind: "cli",
            value: {
              type: "stream_event",
              parent_tool_use_id: agentToolId,
              event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "定位关键配置文件..." } },
            },
          });
          emit(tabId, {
            kind: "cli",
            value: {
              type: "stream_event",
              parent_tool_use_id: agentToolId,
              event: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_sub_grep", name: "Grep", input: {} } },
            },
          });
          emit(tabId, {
            kind: "cli",
            value: {
              type: "stream_event",
              parent_tool_use_id: agentToolId,
              event: { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "已完成配置检查，一切正常。" } },
            },
          });
          await delay(TURN_DELAY_MS);
          if (state.stopped) return;
          emit(tabId, {
            kind: "cli",
            value: {
              type: "assistant",
              parent_tool_use_id: agentToolId,
              message: {
                id: `${agentMsgId}_sub`,
                role: "assistant",
                content: [
                  { type: "tool_use", id: "toolu_sub_grep", name: "Grep", input: { pattern: "guard" } },
                  { type: "text", text: "已完成配置检查，一切正常。" },
                ],
              },
            },
          });
          emit(tabId, {
            kind: "cli",
            value: {
              type: "user",
              message: {
                role: "user",
                content: [{ type: "tool_result", tool_use_id: agentToolId, content: "配置核验通过", is_error: false }],
              },
            },
          });
          const midTurnInjected = shiftStdin(tabId);
          if (midTurnInjected !== undefined) {
            await replayMidTurnContinuation(tabId, midTurnInjected, state);
            return;
          }
        }
        const enrichedResult: Record<string, unknown> = {
          ...message,
          usage: {
            input_tokens: 41200,
            cache_read_input_tokens: 26800,
            cache_creation_input_tokens: 1800,
            output_tokens: 1850,
          },
          modelUsage: {
            "claude-sonnet-4-5": {
              contextWindow: 200000,
              inputTokens: 41200,
              cacheReadInputTokens: 26800,
              cacheCreationInputTokens: 1800,
              outputTokens: 1850,
            },
          },
        };
        state.phase = "idle";
        emit(tabId, { kind: "token_speed", outputTokens: 1850, durationMs: 21970 });
        emit(tabId, { kind: "cli", value: enrichedResult });
        const nowSec = Math.floor(Date.now() / 1000);
        emit(tabId, {
          kind: "cli",
          value: {
            type: "rate_limit_event",
            rate_limits: {
              five_hour: {
                used_percentage: 33,
                resets_at: nowSec + 4 * 3600 + 22 * 60,
                status: "allowed",
              },
              seven_day: {
                used_percentage: 25,
                resets_at: nowSec + 4 * 86400 + 9 * 3600,
                status: "allowed",
              },
            },
          },
        });
        if (scenario !== "auth") {
          emit(tabId, {
            kind: "cli",
            value: {
              type: "prompt_suggestion",
              suggestion: "继续补充边界测试并验证改动",
            },
          });
        }
        continue;
      }
      emit(tabId, { kind: "cli", value: message });
      if (message.type === "user") {
        const content = (message.message as { content?: unknown } | undefined)?.content;
        const isToolResult =
          Array.isArray(content) &&
          content.some((block) => (block as { type?: unknown }).type === "tool_result");
        if (isToolResult) {
          const midTurnInjected = shiftStdin(tabId);
          if (midTurnInjected !== undefined) {
            await replayMidTurnContinuation(tabId, midTurnInjected, state);
            return;
          }
        }
      }
    }
  }

  async function runMainLoop(tabId: string, initialPrompt: string, state: MockRunState) {
    try {
      let currentPrompt: string | undefined = initialPrompt;
      while (currentPrompt !== undefined && !state.stopped) {
        const nextTurnIndex = (tabTurnCounters.get(tabId) ?? 0) + 1;
        tabTurnCounters.set(tabId, nextTurnIndex);
        state.turnIndex = nextTurnIndex;
        state.phase = "streaming";
        lastPrompts.set(tabId, currentPrompt);
        await replay(tabId, currentPrompt, state);
        if (state.stopped) return;
        currentPrompt = shiftStdin(tabId);
      }
    } finally {
      state.activeLoop = false;
      state.phase = "idle";
      state.openThinkingIndex = null;
    }
  }

  function synthesizeMockCommitMessage(prompt: string): string {
    const repoMatch =
      prompt.match(/^Repository:\s*(.+)$/m) ??
      prompt.match(/relative to the repository root,\s*([^\n]+?)\.?\s*$/m);
    const rawRepo = repoMatch ? repoMatch[1].trim().replace(/\/+$/, "") : "";
    const repoName = rawRepo.includes("/") ? (rawRepo.split("/").pop() ?? rawRepo) : rawRepo;
    const summaryBlock = /<change_summary>\s*([\s\S]*?)\s*<\/change_summary>/.exec(prompt)?.[1];
    const filePaths = summaryBlock
      ? [...summaryBlock.matchAll(/^[AMDRCU!]\s+(?:.+?\s+->\s+)?([^\s([]+)/gm)].map((m) => m[1])
      : [...prompt.matchAll(/^- \[[A-Z!]\]\s+(?:.+?\s+->\s+)?([^\s(]+)/gm)].map((m) => m[1]);
    const has = (suffix: string) => filePaths.some((p) => p.endsWith(suffix));

    if (repoName === "order-core") {
      const hasValidator = has("src/order/validator.ts");
      const hasService = has("src/order/placement.ts");
      const hasTest = has("tests/placement.test.ts");
      if (hasValidator && hasService && hasTest) {
        return [
          "feat(order): add order validation and placement test coverage",
          "",
          "- add validateOrderRequest to enforce positive amount and currency checks",
          "- integrate validator and idempotency logging in placeOrder",
          "- add unit test for rejecting non-positive order amounts",
        ].join("\n");
      }
      if (hasValidator && hasService) {
        return "feat(order): validate order requests with the new validator in the placement flow";
      }
      if (hasValidator && hasTest) {
        return "feat(order): add order validator and validation unit tests";
      }
      if (hasService && hasTest) {
        return "refactor(order): wire validator into placeOrder with test coverage";
      }
      if (hasValidator) {
        return "feat(order): add order validator for amount and currency validation";
      }
      if (hasService) {
        return "refactor(order): validate order requests and log inventory reservation";
      }
      if (hasTest) {
        return "test(order): add unit test for rejecting non-positive order amounts";
      }
    }

    if (repoName === "payment-gateway") {
      const hasClient = has("internal/refund/client.go");
      const hasConfig = has("application-prod.yml");
      if (hasClient && hasConfig) {
        return "fix(payment): pass refund amount with retries and raise Stripe timeout";
      }
      if (hasClient) {
        return "fix(payment): pass refund amount and wrap Stripe refund in retry policy";
      }
      if (hasConfig) {
        return "chore(payment): increase Stripe timeout to 5000ms and configure max retries";
      }
    }

    const scope = repoName ? `(${repoName.replace(/[^a-zA-Z0-9_-]/g, "")})` : "";
    if (filePaths.length === 1) {
      const name = filePaths[0].split("/").pop() ?? filePaths[0];
      return `chore${scope}: update ${name}`;
    }
    if (filePaths.length > 1) {
      const names = filePaths
        .slice(0, 2)
        .map((p) => p.split("/").pop() ?? p)
        .join(", ");
      return `chore${scope}: update ${filePaths.length} files (${names}${filePaths.length > 2 ? ", …" : ""})`;
    }
    return `chore${scope}: update selected changes`;
  }

  async function replayCommitMessage(tabId: string, prompt: string, state: { stopped: boolean }) {
    if (scenario === "auth") {
      await delay(40);
      if (state.stopped) return;
      emit(tabId, {
        kind: "cli",
        value: {
          type: "assistant",
          error: "authentication_failed",
          is_api_error_message: true,
          message: {
            id: `commit-auth-${Date.now().toString(36)}`,
            role: "assistant",
            content: [{ type: "text", text: "Not logged in · Please run /login" }],
          },
        },
      });
      emit(tabId, {
        kind: "cli",
        value: {
          type: "result",
          subtype: "error",
          is_error: true,
          duration_ms: 40,
          total_cost_usd: 0,
          usage: { input_tokens: 0, output_tokens: 0 },
          num_turns: 1,
          result: "Not logged in · Please run /login",
        },
      });
      return;
    }

    const messageId = `btw-commit-${Date.now().toString(36)}`;
    const commitMsg = `<commit_message>\n${synthesizeMockCommitMessage(prompt)}\n</commit_message>`;
    const chunks = commitMsg.match(/[\s\S]{1,18}/g) ?? [commitMsg];

    emit(tabId, {
      kind: "cli",
      value: { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: messageId } } },
    });
    emit(tabId, {
      kind: "cli",
      value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
    });

    for (const chunk of chunks) {
      if (state.stopped) return;
      await delay(25);
      if (state.stopped) return;
      emit(tabId, {
        kind: "cli",
        value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: chunk } } },
      });
    }

    if (state.stopped) return;
    emit(tabId, {
      kind: "cli",
      value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 0 } },
    });
    emit(tabId, {
      kind: "cli",
      value: {
        type: "assistant",
        uuid: `btw-commit-a-${Date.now().toString(36)}`,
        timestamp: new Date().toISOString(),
        message: { id: messageId, role: "assistant", content: [{ type: "text", text: commitMsg }] },
      },
    });
    emit(tabId, {
      kind: "cli",
      value: {
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 180,
        total_cost_usd: 0,
        usage: { input_tokens: 64, output_tokens: 24 },
        num_turns: 1,
        result: "",
      },
    });
  }

  async function replaySideChat(tabId: string, initialPrompt: string, state: MockRunState) {
    let currentPrompt: string | undefined = initialPrompt;
    while (currentPrompt !== undefined) {
      if (state.stopped) break;
      const messageId = `btw-msg-${Date.now().toString(36)}`;
      const answer = `快速侧边回答（无工具、不写入主会话）：关于「${currentPrompt}」— 这是基于当前上下文的即时解答。你可以继续追问，或关闭右侧边栏回到主对话。`;
      const chunks = answer.match(/.{1,12}/g) ?? [answer];
      const thought = scenario === "thinking" ? "Check the timeout in `session.ts`." : "";

      emit(tabId, {
        kind: "cli",
        value: { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: messageId } } },
      });
      if (thought) {
        emit(tabId, { kind: "cli", value: { type: "stream_event", parent_tool_use_id: null,
          event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: thought } } } });
        await delay(1200);
        if (state.stopped) break;
        emit(tabId, { kind: "cli", value: { type: "stream_event", parent_tool_use_id: null,
          event: { type: "content_block_stop", index: 0 } } });
      }
      const index = thought ? 1 : 0;
      emit(tabId, {
        kind: "cli",
        value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index, content_block: { type: "text", text: "" } } },
      });

      for (const chunk of chunks) {
        if (state.stopped) break;
        await delay(35);
        if (state.stopped) break;
        emit(tabId, {
          kind: "cli",
          value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index, delta: { type: "text_delta", text: chunk } } },
        });
      }

      if (state.stopped) break;
      emit(tabId, {
        kind: "cli",
        value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index } },
      });
      emit(tabId, {
        kind: "cli",
        value: {
          type: "assistant",
          uuid: `btw-a-${Date.now().toString(36)}`,
          timestamp: new Date().toISOString(),
          message: { id: messageId, role: "assistant", content: [
            ...(thought ? [{ type: "thinking", thinking: thought }] : []),
            { type: "text", text: answer },
          ] },
        },
      });
      emit(tabId, {
        kind: "cli",
        value: {
          type: "result",
          subtype: "success",
          is_error: false,
          duration_ms: 210,
          total_cost_usd: 0,
          usage: { input_tokens: 48, output_tokens: 36 },
          num_turns: 1,
          result: "",
        },
      });

      const nextInjected = shiftStdin(tabId);
      if (nextInjected !== undefined && !state.stopped) {
        emit(tabId, {
          kind: "cli",
          value: {
            type: "user",
            isReplay: true,
            uuid: `btw-u-inject-${Date.now().toString(36)}`,
            timestamp: new Date().toISOString(),
            message: { role: "user", content: nextInjected },
          },
        });
        currentPrompt = nextInjected;
      } else {
        currentPrompt = undefined;
      }
    }
    state.activeLoop = false;
    state.phase = "idle";
  }

  const finishPermission = (tabId:string,requestId: string, decision: PermissionDecision) => {
    const waiter = permissionWaiters.get(tabId+":"+requestId);
    if (!waiter) return;
    permissionWaiters.delete(tabId+":"+requestId);
    waiter.resolve(decision);
  };

  let profiles = [sampleProfile];
  let appliedId: string | null = scenario === "provider" ? sampleProfile.id : null;
  const activeChanges = (): FileChange[] => {
    const active = appliedId ? profiles.find((p) => p.id === appliedId) : null;
    if (!active) return [];
    return [settingsChangeFor(active), ...(!guardEnabled || active.loopback ? [] : [grantChangeFor(active)])];
  };
  const providerState = (): ProviderState => {
    const active = appliedId ? profiles.find((p) => p.id === appliedId) : null;
    return {
      profiles,
      activeProfileId: appliedId,
      appliedAtMs: appliedId ? Date.now() - 3600_000 : null,
      changes: activeChanges(),
      drift: [],
      settingsFingerprint: active
        ? `mock:${active.id}:${active.model}:${active.opusModel ?? ""}:${active.sonnetModel ?? ""}:${active.haikuModel ?? ""}`
        : "mock:official",
    };
  };
  const publicProfile = (input: ProviderProfileInput, id: string): ProviderProfile => {
    const base = profiles.find((p) => p.id === id);
    let host = "";
    try {
      host = new URL(input.baseUrl).hostname.toLowerCase();
    } catch {
      host = input.baseUrl;
    }
    return {
      id,
      name: input.name.trim(),
      baseUrl: input.baseUrl.trim().replace(/\/+$/, ""),
      host,
      loopback: ["localhost", "127.0.0.1", "::1"].includes(host) || host.startsWith("127."),
      keyTail: input.apiKey?.trim() ? input.apiKey.trim().slice(-4) : (base?.keyTail ?? "····"),
      model: input.model.trim(),
      opusModel: input.opusModel?.trim() || null,
      sonnetModel: input.sonnetModel?.trim() || null,
      haikuModel: input.haikuModel?.trim() || null,
      subagentModel: input.subagentModel?.trim() || null,
      effortLevel: input.effortLevel?.trim().toLowerCase() || null,
      modelCapabilities: input.modelCapabilities?.trim() || null,
      apiTimeoutMs: input.apiTimeoutMs ?? null,
      contextWindow: input.contextWindow ?? null,
      autoCompactWindow: input.autoCompactWindow ?? null,
      route: input.route,
    };
  };

  const stopMockSession = (tabId: string) => {
    const acp = acpRuns.get(tabId);
    if (acp) {
      acp.generation += 1;
      acp.permission?.resolve(null);
      if (acp.question) {
        emit(tabId, { kind: "permission_cancelled", requestId: acp.question.id });
        acp.question.resolve?.();
      }
      if (acp.form) {
        emit(tabId, { kind: "permission_cancelled", requestId: acp.form.id });
        acp.form.resolve();
      }
      acpRuns.delete(tabId);
    }
    const state = running.get(tabId);
    if (state) {
      state.stopped = true;
      for (const permId of [...state.pendingRequestIds]) {
        state.pendingRequestIds.delete(permId);
        permissionWaiters.delete(tabId+":"+permId);
      }
    }
    running.delete(tabId);
    stdinQueues.delete(tabId);
    tabTurnCounters.delete(tabId);
    tabCwds.delete(tabId);
    tabResumeSessionIds.delete(tabId);
    lastPrompts.delete(tabId);
  };

  const router = createMockRouter(emit);
  const updatedRouters = new Set<string>();
  const routerMemoryFiles = new Map<string, Map<string, string>>();
  return {
    routerWorkspaceDefault: async () => "/Users/demo",
    routerWorkspaceSetup: async ({parent,name,protectedPaths}) => {
      const path=name ? parent+"/"+name : parent;
      if(name?.includes("/") || protectedPaths.some(p=>path===p || path.startsWith(p+"/")))
        throw new Error("请选择普通项目以外的专属文件夹");
      return path;
    },
    routerWorkspaceValidate: async (path, _protectedPaths, apply) => {
      const updates = scenario === "router-update" && !updatedRouters.has(path)
        ? [".agents/skills/helm-router/SKILL.md"] : [];
      if (apply) updatedRouters.add(path);
      return { path, updates };
    },
    routerMemory:async ({path,file,text,expected})=>{
      const files=routerMemoryFiles.get(path)??new Map<string,string>();
      routerMemoryFiles.set(path,files);
      if(file!==undefined && text!==undefined) {
        if((files.get(file)??"")!==(expected??"")) throw {code:"router_memory",message:"记忆文件已在磁盘上更改，请重新载入后再保存"};
        if(text.trim()) files.set(file,text); else files.delete(file);
      }
      const body=file===undefined?"":files.get(file)??"";
      return {files:[...files.keys()].sort(),text:body,sensitive:/(password|token|secret)\s*[:=]/i.test(body)};
    },
    cancelSessionHistorySearch: async () => {},
    routerSearchHistory: async (query, sessions, recent) => {
      const samples: Record<string, string> = { "mock-a": "优化轮询的重试间隔", "mock-c": "整理会议决议和后续分工" };
      const matches = sessions.flatMap(s => samples[s.nativeId] && (recent || query.trim().split(/\s+/).every(term => samples[s.nativeId].toLowerCase().includes(term.toLowerCase())))
        ? [{ sessionId: s.sessionId, role: "user" as const, snippet: samples[s.nativeId] }] : []);
      const covered = matches.map(m => m.sessionId);
      return { covered, unavailable: sessions.map(s => s.sessionId).filter(id => !covered.includes(id)), matches };
    },
    onRouterCall:router.onRouterCall,
    routerReply:router.routerReply,
    async openTerminal() {
      throw new Error("请在 Helm 桌面应用中使用终端。");
    },
    codexHistory: async ({ ids, search }) => ({
      data: codexHistory.filter(t => (!ids || ids.includes(t.id)) && (!search || t.title.includes(search))), nextCursor: null,
    }),
    pluginManage: async ({ action }) => {
      if (scenario === "usage-plugin" && (action === "list" || action === "probe")) return [demoPlugin];
      if (action === "list") return [];
      throw new Error("请在 Helm 桌面端管理本机 CLI 插件");
    },
    harnessStatus: async (harness) => harness === "pi" || harness === "opencode" || harness === "kimi"
      ? { id: harness, label: MOCK_HARNESS_UPDATE_META[harness].name, installed: true, binPath: "/mock/" + harness, version: mockVersions[harness] }
      : harness === "codex"
        ? { id: harness, label: "Codex", installed: true, binPath: "/mock/codex", version: mockVersions.codex }
        : { id: harness, label: "Antigravity", installed: true, binPath: "/mock/agy", version: mockVersions.antigravity },
    listSlashCommands: async (harness) => {
      if (harness === "claude") {
        ensureClaudeReady();
        return initFromFixture().commands ?? [];
      }
      return mockCommands(harness);
    },
    harnessModels: async (harness) => harness === "codex" ? codexModels : [
      { id: "gemini-neon", name: "Gemini 4 Neon", thoughtLevels: ["low", "medium", "high", "xhigh"] },
      { id: "gemini-carbon", name: "Gemini 4 Carbon", thoughtLevels: ["low", "medium", "high"] },
      { id: "claude-sonnet", name: "Claude Sonnet 5.5", thoughtLevels: ["low", "medium", "high"] },
    ],
    harnessCatalog: async (harness) => {
      if (harness === "kimi") return {
        models: kimiOptions()[0].options.map(({ value, name }) => ({ id: value, name, thoughtLevels: [] })),
        defaultModel: "flash",
        defaultMode: "default",
      };
      return { models: harness === "pi" || harness === "opencode" ? workspaceModels(harness) : [] };
    },
    acpStart: async (args) => {
      const harness = args.harness;
      const options: AcpConfigOption[] = harness === "codex" ? codexOptions(codexModels)
        : harness === "kimi" ? kimiOptions()
        : harness === "pi" || harness === "opencode" ? [{
            id: "model", category: "model", name: "Model", currentValue: workspaceModels(harness)[0].id,
            options: workspaceModels(harness).map(({ id, name }) => ({ value: id, name })),
          }, {
            id: harness === "pi" ? "thought_level" : "effort", category: "thought_level", name: "Thinking", currentValue: "medium",
            options: ["low", "medium", "high"].map((value) => ({ value, name: value })),
          }]
        : acpOptions();
      const config = options.map((option) => {
        const choice = args.initialConfig.find((item) => item.configId === option.id && option.options.some((candidate) => candidate.value === item.value));
        return choice ? { ...option, currentValue: choice.value } : option;
      });
      const ephemeral = args.harness === "codex" && args.tabId.startsWith("btw:");
      const sessionId = ephemeral ? "side-" + args.tabId : args.resumeSessionId ?? `${args.harness === "antigravity" ? "agy" : args.harness}-${args.tabId}`;
      if (!acpHistories.has(sessionId)) acpHistories.set(sessionId, []);
      const state: MockAcpState = { ready: Promise.resolve(), config, generation: 0, active: false, sessionId, dangerouslySkipPermissions: Boolean(args.dangerouslySkipPermissions), harness: args.harness };
      acpRuns.set(args.tabId, state);
      state.ready = (async () => {
        if (args.resumeSessionId && !args.resumeWithoutReplay) {
          if (args.harness === "antigravity" && sessionId === "agy-demo-1") {
            emit(args.tabId, { kind: "acp_preview", sessionId, messages: [
              { role: "user", text: "请概述这个项目" },
              { role: "assistant", text: "这是一个示例项目，可以继续提问。" },
            ] });
          }
          for (const update of acpHistories.get(sessionId) ?? []) acpUpdate(args.tabId, structuredClone(update));
        }
        await delay(300);
        if (acpRuns.get(args.tabId) !== state) return;
        if (args.harness === "codex") {
          if (!ephemeral && !codexHistory.some(t => t.id === sessionId)) codexHistory.push({ id: sessionId, title: "新会话", source: "Helm", cwd: args.cwd, modifiedAtMs: Date.now() });
        } else if (!acpSessions.some((session) => session.sessionId === sessionId)) {
          acpSessions.push({ sessionId, cwd: args.cwd, title: "新会话", updatedAt: new Date().toISOString() });
        }
        emit(args.tabId, { kind: "acp_ready", sessionId, loaded: Boolean(args.resumeSessionId && !args.resumeWithoutReplay), agentName: args.harness === "kimi" ? "Kimi Code CLI" : args.harness === "codex" ? "Codex" : args.harness === "antigravity" ? "Antigravity" : args.harness, agentVersion: args.harness === "kimi" ? mockVersions.kimi : args.harness === "codex" ? mockVersions.codex : args.harness === "antigravity" ? mockVersions.antigravity : "1.0.0", configOptions: state.config, supportsImages: true });
        acpUpdate(args.tabId, { sessionUpdate: "available_commands_update", availableCommands: mockCommands(args.harness) });
        acpUpdate(args.tabId, { sessionUpdate: "usage_update", used: 0, size: 1048576 });
      })();
    },
    acpPrompt: async (tabId, text, images, routerMode) => {
      const state = acpRuns.get(tabId);
      if (!state) throw { code: "not_running", message: "session is not running" };
      await state.ready;
      if (routerMode) return router.prompt(tabId,text,true,routerMode,images.length);
      if (acpRuns.get(tabId) !== state) throw { code: "not_running", message: "session is not running" };
      if (state.active) throw { code: "busy", message: "上一轮还在进行" };
      state.active = true;
      if (text) {
        acpHistories.get(state.sessionId)?.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
      }
      for (const image of images) {
        if (image.label?.trim()) {
          acpHistories.get(state.sessionId)?.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text: image.label.trim() } });
        }
        acpHistories.get(state.sessionId)?.push({ sessionUpdate: "user_message_chunk", content: { type: "image", mimeType: image.mediaType, data: image.data } });
      }
      const generation = ++state.generation;
      const current = () => acpRuns.get(tabId) === state && state.generation === generation;
      void (async () => {
        if (state.harness === "antigravity" && text.trim().toLowerCase() === "/usage") {
          await delay(30);
          if (!current()) return;
          const report = [
            "- Context: 32000 / 200000 tokens (16%)",
            "- Total tokens: 64000 (input: 30000, cached read: 20000, output: 14000, incl. 4000 thinking)",
            "- **Antigravity Pro**: Shared quota",
            "  - Weekly Limit Remaining: 78% (resets 2026-12-20 08:00 CST)",
            "  - Five Hour Limit Remaining: 60% (resets 2026-12-16 15:30 CST)",
          ].join("\n");
          acpChunk(tabId, "agent_message_chunk", report);
          state.active = false;
          emit(tabId, { kind: "acp_turn_end", stopReason: "end_turn", usage: null });
          return;
        }
        const mockKind = state.harness === "codex" && text === "/mock-question" ? "sync" : state.harness === "codex" && text === "/mock-async" ? "async" : null;
        if (state.harness !== "codex" && text === "/mock-form") {
          const requestId = `mock-form-${++acpPermissionSeq}`;
          const answer = new Promise<void>(resolve => { state.form = { id: requestId, resolve }; });
          emit(tabId, { kind: "acp_question", requestId, message: "选择配置", questions: [
            { id: "enabled", question: "启用", type: "boolean", required: true, options: [], default: false },
            { id: "count", question: "数量", type: "integer", required: true, options: [], default: 0 },
          ] });
          await answer;
          if (!current()) return;
        }
        if (mockKind) {
          const question = emitMockQuestion(tabId, state, mockKind === "async");
          if (mockKind === "sync") {
            await new Promise<void>((resolve) => { question.resolve = resolve; });
            if (!current()) return;
          }
        }
        const turnMessageId = state.harness === "antigravity" ? `step-${++acpStepSeq}` : undefined;
        if (text === "/mock-retry") {
          acpUpdate(tabId, { sessionUpdate: "api_retry", attempt: 1, maxAttempts: 3, error: "connection", retryDelayMs: 5000 });
          await delay(5000);
          if (!current()) return;
          acpChunk(tabId, "agent_message_chunk", [
            "连接已恢复。", "", "```mermaid", "flowchart TD",
            '  A["发送消息"] --> B{"会话已就绪？"}',
            '  B -- "是" --> C["接收回复"]',
            '  B -- "否" --> D["保留草稿<br/>重新连接"]',
            "  D -.-> B", "  style D fill:#fff3cd,stroke:#d97706,stroke-width:2px", "```",
          ].join("\n"), turnMessageId);
          state.active = false;
          emit(tabId, { kind: "acp_turn_end", stopReason: "end_turn", usage: null });
          return;
        }
        acpChunk(tabId, "agent_thought_chunk", "让我想一想。", turnMessageId);
        await delay(130);
        if (!current()) return;
        acpChunk(tabId, "agent_message_chunk", "我会根据你的要求", turnMessageId);
        await delay(130);
        if (!current()) return;
        acpChunk(tabId, "agent_message_chunk", "处理这个任务。", turnMessageId);
        if (text.includes("edit") || text.includes("run")) {
          const edit = text.includes("edit");
          const call = edit
            ? { toolCallId: `mock-tool-${generation}`, name: "write_file", kind: "edit", title: "更新示例文件", status: "in_progress", locations: [{ path: "/Users/demo/app/example.ts" }], rawInput: { Path: "/Users/demo/app/example.ts", Content: "export const ready = true;\n" }, content: [{ type: "diff", path: "/Users/demo/app/example.ts", newText: "export const ready = true;\n" }] }
            : { toolCallId: `mock-tool-${generation}`, name: "run_command", kind: "execute", title: "查看项目", status: "in_progress", rawInput: { CommandLine: "ls -la", toolSummary: "查看项目文件" } };
          acpUpdate(tabId, { sessionUpdate: "tool_call", ...call });
          await delay(130);
          if (!current()) return;
          if (state.dangerouslySkipPermissions) {
            acpUpdate(tabId, { sessionUpdate: "tool_call_update", ...call, status: "completed", rawOutput: "完成" });
          } else {
            const requestId = `acp-perm-${++acpPermissionSeq}`;
            const decision = new Promise<string | null>((resolve) => { state.permission = { id: requestId, resolve }; });
            emit(tabId, { kind: "acp_permission", requestId, toolCall: call, options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" },
            ] });
            const selected = await decision;
            if (!current()) return;
            acpUpdate(tabId, { sessionUpdate: "tool_call_update", ...call, status: selected === "allow" ? "completed" : "failed", rawOutput: selected === "allow" ? "完成" : "user denied permission" });
          }
        }
        await delay(130);
        if (!current()) return;
        acpUpdate(tabId, { sessionUpdate: "usage_update", used: 12480, size: 1048576 });
        if (state.harness === "codex") acpUpdate(tabId, { sessionUpdate: "codex_turn", turnId: "turn-" + (++acpStepSeq), canRevert: true });
        state.active = false;
        emit(tabId, { kind: "acp_turn_end", stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 45, cachedReadTokens: 0 } });
      })();
    },
    acpSteer: async (tabId, text, images) => {
      if (tabId.startsWith("router:")) return router.steer(tabId, text, true, images.length);
      const state = acpRuns.get(tabId);
      if (!state?.active || state.permission || state.form || state.question?.resolve) {
        throw { code: "guard_rejected", message: "当前无法插入消息" };
      }
      const content = { type: "text", text: text || `[${images.length} 张图片]` };
      acpHistories.get(state.sessionId)?.push({ sessionUpdate: "user_message_chunk", content, inlineReply: true });
    },
    codexAnswer: async (tabId, requestId, answers, followUp) => {
      const state = acpRuns.get(tabId);
      if (!state?.question || state.question.id !== requestId) throw { code: "unknown_request", message: "请求不存在" };
      resolveMockQuestion(tabId, state, answers, followUp);
      if (followUp && answers) {
        void (async () => {
          await delay(80);
          if (acpRuns.get(tabId) !== state) return;
          acpChunk(tabId, "agent_message_chunk", "已收到你的补充回答。");
          await delay(80);
          if (acpRuns.get(tabId) !== state) return;
          emit(tabId, { kind: "acp_turn_end", stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 8, cachedReadTokens: 0 } });
        })();
      }
    },
    acpRespondPermission: async (tabId, requestId, optionId) => {
      const state = acpRuns.get(tabId);
      if (!state?.permission || state.permission.id !== requestId) throw { code: "unknown_request", message: "请求不存在" };
      state.permission.resolve(optionId);
      delete state.permission;
    },
    acpAnswerForm: async (tabId, requestId, response) => {
      const state = acpRuns.get(tabId);
      if (!state?.form || state.form.id !== requestId) throw { code: "unknown_request", message: "请求不存在" };
      if (response.action === "accept" && (typeof response.content.enabled !== "boolean"
        || !Number.isSafeInteger(response.content.count) || Object.keys(response.content).length !== 2)) {
        throw { code: "invalid_request", message: "无效的表单回答" };
      }
      state.form.resolve();
      delete state.form;
    },
    acpSetConfig: async (tabId, configId, value) => {
      const state = acpRuns.get(tabId);
      if (!state) throw { code: "not_running", message: "session is not running" };
      state.config = state.config.map((option) => option.id === configId ? { ...option, currentValue: value } : option);
      emit(tabId, { kind: "acp_config", configOptions: state.config });
    },
    acpCancel: async (tabId) => {
      const state = acpRuns.get(tabId);
      if (!state) throw { code: "not_running", message: "session is not running" };
      state.generation += 1;
      if (state.permission) {
        emit(tabId, { kind: "permission_cancelled", requestId: state.permission.id });
        state.permission.resolve(null);
        delete state.permission;
      }
      if (state.question) {
        emit(tabId, { kind: "permission_cancelled", requestId: state.question.id });
        state.question.resolve?.();
        delete state.question;
      }
      if (state.form) {
        emit(tabId, { kind: "permission_cancelled", requestId: state.form.id });
        state.form.resolve();
        delete state.form;
      }
      if (state.active) {
        state.active = false;
        emit(tabId, { kind: "acp_turn_end", stopReason: "cancelled", usage: null });
      }
    },
    acpStopWait: async (tabId) => {
      stopMockSession(tabId);
      return true;
    },
    acpListSessions: async (harness) => acpSessions.filter(s => (s.sessionId.startsWith("kimi-") ? "kimi" : s.sessionId.startsWith("pi-") ? "pi" : s.sessionId.startsWith("opencode-") ? "opencode" : "antigravity") === harness).map((session) => ({ ...session })),
    codexRevert: async (tabId, sessionId, turnId) => {
      const history = acpHistories.get(sessionId) ?? [];
      const index = history.findIndex(item => item.turnId === turnId);
      if (index < 0 || acpRuns.get(tabId)?.sessionId !== sessionId) throw new Error("未知轮次");
      let start = index;
      while (start && history[start - 1].sessionUpdate !== "codex_turn") start--;
      history.splice(start);
    },
    acpGenerateCommitMessage: async ({ requestId, prompt }) => {
      if (!requestId.trim()) throw { code: "bad_request", message: "提交信息请求 ID 不能为空" };
      if (!prompt.trim()) throw { code: "bad_request", message: "提交信息提示词为空" };
      if (pendingAcpCommits.has(requestId)) {
        throw { code: "commit_error", message: "提交信息生成请求已在进行中" };
      }
      return await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingAcpCommits.delete(requestId);
          resolve(`<commit_message>\n${synthesizeMockCommitMessage(prompt)}\n</commit_message>`);
        }, 350);
        pendingAcpCommits.set(requestId, () => {
          clearTimeout(timer);
          pendingAcpCommits.delete(requestId);
          reject({ code: "cancelled", message: "已取消生成提交信息" });
        });
      });
    },
    acpCancelCommitMessage: async (requestId) => {
      pendingAcpCommits.get(requestId)?.();
    },
    acpForkSession: async (harness, sessionId, cwd, messageId) => {
      const source = acpSessions.find((session) => session.sessionId === sessionId);
      const forkId = `${harness === "antigravity" ? "agy" : harness}-fork-${++acpForkSeq}`;
      if (harness === "codex") {
        const codexSource = codexHistory.find((thread) => thread.id === sessionId);
        const history = acpHistories.get(sessionId) ?? [];
        const cut = messageId ? history.findIndex(item => item.turnId === messageId) + 1 : history.length;
        if (messageId && !cut) throw new Error("未知轮次");
        acpHistories.set(forkId, structuredClone(history.slice(0, cut)));
        codexHistory.push({ id: forkId, title: codexSource?.title ?? "新会话", source: "Helm", cwd, modifiedAtMs: Date.now() });
        return forkId;
      }
      const sourceHistory = acpHistories.get(sessionId) ?? [];
      let forkedHistory = sourceHistory;
      if (messageId) {
        let matchIndex = -1;
        for (let i = sourceHistory.length - 1; i >= 0; i -= 1) {
          if (sourceHistory[i].messageId === messageId) {
            matchIndex = i;
            break;
          }
        }
        if (matchIndex < 0) {
          throw { code: "io", message: `fork point message "${messageId}" is not a message of this agent` };
        }
        let cut = sourceHistory.length;
        for (let i = matchIndex + 1; i < sourceHistory.length; i += 1) {
          if (sourceHistory[i].sessionUpdate === "user_message_chunk") {
            cut = i;
            break;
          }
        }
        forkedHistory = sourceHistory.slice(0, cut);
      }
      acpSessions.push({ sessionId: forkId, cwd, title: source?.title ?? "新会话", updatedAt: new Date().toISOString() });
      acpHistories.set(forkId, structuredClone(forkedHistory));
      return forkId;
    },
    acpDeleteSessions: async (harness, ids) => {
      if (harness === "codex") {
        let removed = 0;
        for (const id of ids) {
          const idx = codexHistory.findIndex((thread) => thread.id === id);
          if (idx >= 0) {
            codexHistory.splice(idx, 1);
            removed += 1;
          } else if (acpHistories.has(id)) {
            removed += 1;
          }
          acpHistories.delete(id);
        }
        return removed;
      }
      const before = acpSessions.length;
      acpSessions = acpSessions.filter((session) => !ids.includes(session.sessionId));
      for (const id of ids) acpHistories.delete(id);
      return before - acpSessions.length;
    },
    listSubagents: async (harness, sessionId): Promise<SubagentSummary[]> => {
      if (!sessionId || harness === "pi") return [];
      const now = Date.now();
      if (harness === "antigravity") {
        return [
          {
            id: `${sessionId}-swarm-tester`,
            sessionId: `${sessionId}-swarm-tester`,
            name: "tester",
            role: "worker",
            model: "Gemini 4 Neon",
            status: "running",
            createdAtMs: now - 180_000,
            updatedAtMs: now - 12_000,
            prompt: "验证会话回放与 Swarm 成员状态。",
            inspectable: true,
          },
          {
            id: `${sessionId}-swarm-reviewer`,
            sessionId: `${sessionId}-swarm-reviewer`,
            name: "reviewer",
            role: "worker",
            model: "Gemini 4 Carbon",
            status: "waiting",
            createdAtMs: now - 150_000,
            updatedAtMs: now - 34_000,
            prompt: "检查任务边界与可访问性。",
            inspectable: true,
          },
          {
            id: `${sessionId}-swarm-writer`,
            sessionId: `${sessionId}-swarm-writer`,
            name: "writer",
            role: "worker",
            model: "Gemini 4 Neon",
            status: "completed",
            createdAtMs: now - 240_000,
            updatedAtMs: now - 80_000,
            prompt: "整理实施摘要。",
            inspectable: true,
          },
        ];
      }
      return [
        {
          id: `${sessionId}-sub-backend`,
          sessionId: `${sessionId}-sub-backend`,
          name: "Backend",
          path: "/root/backend",
          role: "developer",
          model: harness === "codex" ? "gpt-6.2-sol" : "claude-sonnet-4-6",
          effort: "high",
          status: "completed",
          createdAtMs: now - 180_000,
          updatedAtMs: now - 57_000,
          prompt: "检查子代理注册表与状态同步逻辑，确认边界条件无遗漏。",
          inspectable: true,
        },
        {
          id: `${sessionId}-sub-docs`,
          sessionId: `${sessionId}-sub-docs`,
          name: "Docs",
          path: "/root/docs",
          role: "reviewer",
          model: harness === "codex" ? "gpt-6.2-sol" : "claude-haiku-4-5",
          effort: "medium",
          status: "completed",
          createdAtMs: now - 120_000,
          updatedAtMs: now - 30_000,
          prompt: "补充插件能力说明与前端使用说明。",
          inspectable: true,
        },
      ];
    },
    getSwarmBoard: async (sessionId): Promise<SwarmBoard | null> =>
      sessionId.startsWith("agy")
        ? {
            goal: {
              title: "让 Swarm 协作保持可读、可追踪",
              line: "先验证真实状态，再把结论交还给协调者。",
            },
            tasks: {
              tester: "验证会话回放与状态同步",
              reviewer: "检查任务边界与可访问性",
              writer: "整理实施摘要",
              coordinator: "合并检查结果",
            },
            threads: [
              {
                id: "quality",
                title: "质量验证",
                goal: "从用户路径检查状态与回放。",
                tasks: ["tester", "reviewer"],
              },
              {
                id: "delivery",
                title: "交付整理",
                goal: "将已验证的信息收束成简洁结论。",
                tasks: ["writer"],
              },
            ],
            messages: [
              {
                seq: 1,
                agent: "coordinator",
                time: "10:35",
                text: "@tester 验证成员详情和等待状态；@reviewer 留意键盘可达性。",
                kind: "brief",
              },
              {
                seq: 2,
                agent: "reviewer",
                time: "10:39",
                text: "等待中的成员应保持可检查，并与已完成成员分组。",
                kind: "reply",
              },
            ],
          }
        : null,
    loadSubagentSession: async (harness, _parentSessionId, subagentSessionId): Promise<LoadedSubagentSession> => {
      const isSwarm = subagentSessionId.includes("-swarm-");
      const isReviewer = subagentSessionId.endsWith("-swarm-reviewer");
      const isWriter = subagentSessionId.endsWith("-swarm-writer");
      const isDocs = subagentSessionId.endsWith("-sub-docs");
      const name = isSwarm
        ? isReviewer ? "reviewer" : isWriter ? "writer" : "tester"
        : isDocs ? "Docs" : "Backend";
      const role = isSwarm ? "worker" : isDocs ? "reviewer" : "developer";
      return {
        protocol: "acp",
        subagentId: subagentSessionId,
        sessionId: subagentSessionId,
        name,
        path: isSwarm ? undefined : isDocs ? "/root/docs" : "/root/backend",
        role,
        model: harness === "codex" ? "gpt-6.2-sol" : "claude-sonnet-4-6",
        effort: isDocs ? "medium" : "high",
        status: isSwarm && isReviewer ? "waiting" : "completed",
        durationMs: isDocs ? 45_000 : 123_000,
        updates: [
          {
            sessionUpdate: "user_message_chunk",
            content: {
              type: "text",
              text: isDocs
                ? "请检查并补充插件 capability 文档。"
                : "请检查子代理任务状态聚合与只读加载逻辑，并返回关键结论。",
            },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: `${subagentSessionId}-read-1`,
            name: "read_file",
            kind: "read",
            status: "completed",
            title: isDocs ? "读取 docs/harness-plugins.md" : "读取 src/chat/subagents.ts",
            rawInput: { path: isDocs ? "docs/harness-plugins.md" : "src/chat/subagents.ts" },
          },
          {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: isDocs
                ? "已核对文档并更新插件 `chat.subagents` 说明。"
                : "已完成检查：\n\n1. 只读会话加载路径不会向主会话或子代理发送新提示；\n2. 生命周期事件按 `eventId` 去重，列表按活跃与已结束分组。",
            },
          },
        ],
        claudeLines: [],
      };
    },
    pluginUsageHistory: async (id) => id === "plugin.demo"
      ? demoUsage(Date.now(), ["plugin.demo"], 3).map(({ at, tokens }) => ({ at, tokens }))
      : [],
    usageHistory: async () => ({ rows: scenario === "usage-empty" ? [] : demoUsage(Date.now(), ["claude", "codex", "antigravity", "pi"], 7), partial: false }),
    usagePricingCatalog: async () => ({ asOf: "2026-12-16", checkedAtMs: Date.now(), fromCache: true, refreshed: false, models: {} }),
    harnessUsage: async (harness, _force) => harness === "claude" ? (await delay(600), guardEnabled ? { groups: [{ name: "Claude 订阅额度", description: null, buckets: [
      { id: "five_hour", name: "5 小时额度", window: "5h", remainingFraction: 0.67, resetTime: new Date(Date.now() + 4 * 3_600_000).toISOString() },
      { id: "seven_day", name: "每周额度", window: "weekly", remainingFraction: 0.25, resetTime: new Date(Date.now() + 4 * 86_400_000).toISOString() },
    ] }] } : Promise.reject({ code: "usage_unavailable", message: "未接入 ClaudeGuard，不查询 Claude 额度" })) : harness === "codex" ? { groups: [{ name: "Codex", description: null, buckets: [
      { id: "codex-primary", name: "5 小时额度", window: "5h", remainingFraction: 0.8, resetTime: String(Math.floor(Date.now() / 1000) + 3600) },
    ] }] } : ({ groups: [
      { name: "Gemini Models", description: "Models within this group: Gemini 4 Neon, …", buckets: [
        { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remainingFraction: 0.2816830575466156, resetTime: new Date(Date.now() + 3 * 86_400_000).toISOString() },
        { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remainingFraction: 0.8173426389694214, resetTime: new Date(Date.now() + 2 * 3_600_000).toISOString() },
      ] },
      { name: "Claude and GPT models", description: null, buckets: [
        { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remainingFraction: 0.4667809009552002, resetTime: new Date(Date.now() + 5 * 86_400_000).toISOString() },
        { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remainingFraction: 1, resetTime: "1970-01-01T00:00:00Z" },
      ] },
    ] }),
    checkAppUpdate: async () => scenario === "app-update" ? { version: "0.2.0", installed: appUpdated } : null,
    installAppUpdate: async (_, progress) => {
      for (const percent of [12, 38, 65, 95]) {
        await delay(250);
        progress(percent);
      }
      appUpdated = true;
    },
    restartAfterUpdate: async () => {},
    harnessCheckUpdates: async (harnesses): Promise<HarnessUpdateCheck[]> => {
      await delay(80);
      const currentScenario = activeScenario();
      const targets = harnesses ?? MOCK_HARNESS_ORDER;
      return targets.map((id) => {
        if (!(id in MOCK_HARNESS_UPDATE_META)) {
          return {
            id,
            name: id,
            installed: true,
            currentVersion: "1.0.0",
            latestVersion: "1.0.0",
            updateAvailable: false,
            canUpdate: false,
            releaseUrl: "",
            error: null,
          };
        }
        const builtinId = id as BuiltinHarnessId;
        const meta = MOCK_HARNESS_UPDATE_META[builtinId];
        if (builtinId === "claude") {
          if (guardEnabled && !guard.canLaunch) {
            return {
              id: builtinId,
              name: meta.name,
              installed: true,
              currentVersion: null,
              latestVersion: null,
              updateAvailable: false,
              canUpdate: true,
              releaseUrl: meta.releaseUrl,
              error: "ClaudeGuard 未放行，暂无法检查 Claude 更新",
            };
          }
          if (!guardEnabled && currentScenario === "local-missing") {
            return {
              id: builtinId,
              name: meta.name,
              installed: false,
              currentVersion: null,
              latestVersion: null,
              updateAvailable: false,
              canUpdate: true,
              releaseUrl: meta.releaseUrl,
              error: null,
            };
          }
        }
        const currentVersion = mockVersions[builtinId];
        const latestVersion = latestMockVersion(builtinId);
        return {
          id: builtinId,
          name: meta.name,
          installed: true,
          currentVersion,
          latestVersion,
          updateAvailable: compareSimpleVersion(latestVersion, currentVersion) > 0,
          canUpdate: true,
          releaseUrl: meta.releaseUrl,
          error: null,
        };
      });
    },
    harnessRunUpdate: async (harness, options): Promise<HarnessUpdateResult> => {
      await delay(900);
      const currentScenario = activeScenario();
      if (!(harness in MOCK_HARNESS_UPDATE_META)) {
        return {
          id: harness,
          success: false,
          previousVersion: null,
          newVersion: null,
          message: "模拟模式不支持外部插件更新",
        };
      }
      const builtinId = harness as BuiltinHarnessId;
      if (builtinId === "claude" && guardEnabled && !guard.canLaunch && !options?.bypassGuard) {
        return {
          id: builtinId,
          success: false,
          previousVersion: null,
          newVersion: null,
          message: "ClaudeGuard 未放行，暂无法更新 Claude",
          canFallbackDirect: true,
        };
      }
      const previousVersion = mockVersions[builtinId];
      if (builtinId === "antigravity" && currentScenario === "update-error") {
        return {
          id: builtinId,
          success: false,
          previousVersion,
          newVersion: null,
          message: "模拟更新失败：请检查网络或在终端运行 agy update",
        };
      }
      const nextVersion = latestMockVersion(builtinId);
      mockVersions[builtinId] = nextVersion;
      return {
        id: builtinId,
        success: true,
        previousVersion,
        newVersion: nextVersion,
        message: null,
      };
    },
    checkHarnessAuth: async () => false,
    onHarnessAuthChanged: async (_handler: (payload: HarnessAuthChangedPayload) => void) => () => {},
    watchHarnessCatalog: async () => {},
    onHarnessCatalogChanged: async () => () => {},
    onCommitCleanupWarning: async () => () => {},
    onHarnessUpdateProgress: async () => () => {},
    harnessChangelog: async (harness, targetVersion): Promise<HarnessChangelog> => {
      await delay(180);
      if (!(harness in MOCK_HARNESS_UPDATE_META)) {
        return {
          id: harness,
          version: targetVersion ?? null,
          notes: null,
          releaseUrl: "",
          error: null,
        };
      }
      const builtinId = harness as BuiltinHarnessId;
      const meta = MOCK_HARNESS_UPDATE_META[builtinId];
      if (builtinId === "claude" && guardEnabled && !guard.canLaunch) {
        return {
          id: builtinId,
          version: targetVersion ?? null,
          notes: null,
          releaseUrl: meta.releaseUrl,
          error: "ClaudeGuard 未放行，暂无法获取更新说明",
        };
      }
      return {
        id: builtinId,
        version: targetVersion ?? latestMockVersion(builtinId),
        notes: meta.notes,
        releaseUrl: meta.releaseUrl,
        error: null,
      };
    },
    initClaudeMode: async () => {
      const saved = typeof localStorage === "undefined" ? null : localStorage.getItem(mockModeKey);
      guardEnabled = saved === null ? initialMode : saved === "true";
      return guardEnabled;
    },
    waitForScheduleMinute: () => new Promise(resolve => setTimeout(resolve, 60_000 - Date.now() % 60_000)),
    setClaudeGuardEnabled: async (enabled) => {
      if (enabled === guardEnabled) return;
      if ([...running.values()].some((state) => !state.stopped)) {
        throw { code: "claude_busy", message: "请关闭仍在运行的 Claude 会话，再切换接入方式" };
      }
      guardEnabled = enabled;
      if (typeof localStorage !== "undefined") localStorage.setItem(mockModeKey, String(enabled));
      if (enabled) for (const handler of guardHandlers) handler(guard);
    },
    localClaudeBin: async () => guardEnabled || scenario === "local-missing" ? null : "/Users/demo/.local/bin/claude",
    guardStatus: async () => {
      if (!guardEnabled) throw { code: "guard_disabled", message: "ClaudeGuard 接入已关闭" };
      return guard;
    },
    openGuardApp: async () => undefined,
    claudeLoginTerminal: async () => {
      ensureClaudeReady();
      if (!guardEnabled) localSignedIn = true;
    },
    cliAuthStatus: async (): Promise<AuthStatus> => {
      ensureClaudeReady();
      const loggedIn = guardEnabled ? scenario !== "auth" : localSignedIn;
      return { loggedIn, authMethod: loggedIn ? "claude.ai" : null };
    },
    cliVersion: async (): Promise<string | null> => {
      if (guardEnabled ? !guard.canLaunch : scenario === "local-missing") return null;
      return `${mockVersions.claude} (Claude Code)`;
    },
    startSession: async (args: StartSessionArgs) => {
      ensureClaudeReady();
      running.set(args.tabId, {
        stopped: false,
        activeLoop: false,
        phase: "idle",
        openThinkingIndex: null,
        pendingRequestIds: new Set(),
        turnIndex: 0,
      });
      stdinQueues.delete(args.tabId);
      tabTurnCounters.set(args.tabId, 0);
      tabCwds.set(args.tabId, args.cwd);
      if (args.resumeSessionId) tabResumeSessionIds.set(args.tabId, args.resumeSessionId);
      else tabResumeSessionIds.delete(args.tabId);
      emit(args.tabId, { kind: "init", response: { ...initFromFixture(), current_permission_mode: args.mode } });
    },
    sendUserMessage: async (tabId, text, images, routerMode) => {
      if (routerMode) return router.prompt(tabId,text,false,routerMode,images.length);
      if (tabId.startsWith("router:")) return router.steer(tabId, text, false, images.length);
      if (tabId.startsWith("btw:commit-gen:")) {
        const state: MockRunState = {
          stopped: false,
          activeLoop: true,
          phase: "streaming",
          openThinkingIndex: null,
          pendingRequestIds: new Set(),
          turnIndex: 1,
        };
        running.set(tabId, state);
        lastPrompts.set(tabId, text);
        void replayCommitMessage(tabId, text, state);
        return;
      }
      if (tabId.startsWith("btw:")) {
        const existingSide = running.get(tabId);
        if (existingSide && existingSide.activeLoop && !existingSide.stopped) {
          enqueueStdin(tabId, text);
          return;
        }
        const state: MockRunState = {
          stopped: false,
          activeLoop: true,
          phase: "streaming",
          openThinkingIndex: null,
          pendingRequestIds: new Set(),
          turnIndex: 1,
        };
        running.set(tabId, state);
        lastPrompts.set(tabId, text);
        void replaySideChat(tabId, text, state);
        return;
      }

      const existing = running.get(tabId);
      if (existing && existing.activeLoop && !existing.stopped) {
        // Pure native stdin injection: buffer into stdin without interrupting the running turn.
        enqueueStdin(tabId, text);
        return;
      }

      const state: MockRunState = {
        stopped: false,
        activeLoop: true,
        phase: "streaming",
        openThinkingIndex: null,
        pendingRequestIds: new Set(),
        turnIndex: tabTurnCounters.get(tabId) ?? 0,
      };
      running.set(tabId, state);
      void runMainLoop(tabId, text, state);
    },
    respondPermission: async (tabId, requestId, decision) => finishPermission(tabId, requestId, decision),
    setPermissionMode: async () => undefined,
    setModel: async () => undefined,
    setFastMode: async () => true,
    interrupt: async (tabId) => {
      const reqId = `mock-ctl-${++mockControlSeq}`;
      const state = running.get(tabId);
      const prevPhase = state?.phase ?? "idle";
      const openThinkingIdx = state?.openThinkingIndex ?? null;
      stdinQueues.delete(tabId);
      if (state) {
        state.stopped = true;
        state.activeLoop = false;
        state.phase = "idle";
        state.openThinkingIndex = null;
        for (const permId of [...state.pendingRequestIds]) {
          state.pendingRequestIds.delete(permId);
          permissionWaiters.delete(tabId+":"+permId);
          emit(tabId, { kind: "permission_cancelled", requestId: permId });
        }
      }
      // Mimic real Claude CLI async teardown: if a turn was actually active, close any open
      // thinking block and emit result + out-of-order synthetic cancel marker + control_response;
      // if already idle, only emit the matching control_response receipt.
      void (async () => {
        await delay(15);
        if (prevPhase !== "idle") {
          if (openThinkingIdx !== null) {
            emit(tabId, {
              kind: "cli",
              value: {
                type: "stream_event",
                parent_tool_use_id: null,
                event: { type: "content_block_stop", index: openThinkingIdx },
              },
            });
          }
          const terminalReason = prevPhase === "tool" ? "aborted_tools" : "aborted_streaming";
          emit(tabId, {
            kind: "cli",
            value: {
              type: "result",
              subtype: "error_during_execution",
              is_error: true,
              duration_ms: 900,
              total_cost_usd: 0,
              usage: { input_tokens: 0, output_tokens: 0 },
              num_turns: 1,
              result: "",
              terminal_reason: terminalReason,
            },
          });
          await delay(12);
          emit(tabId, {
            kind: "cli",
            value: {
              type: "user",
              interruptedByCancel: true,
              uuid: `cancel-${Date.now().toString(36)}`,
              message: { role: "user", content: "[Request interrupted by user]" },
            },
          });
          await delay(10);
        }
        emit(tabId, {
          kind: "cli",
          value: {
            type: "control_response",
            response: {
              subtype: "success",
              request_id: reqId,
              response: { still_queued: [] },
            },
          },
        });
      })();
      return reqId;
    },
    stopSession: async (tabId) => { stopMockSession(tabId); },
    listSessions: async () => (scenario === "empty" ? [] : sessions),
    resolveSessionPath: async (harness, sessionId, hintPath) => {
      if (hintPath) return hintPath;
      const matched = sessions.find((item) => item.harness === harness && item.id === sessionId);
      if (matched?.path) return matched.path;
      switch (harness) {
        case "claude":
          return `/Users/demo/.claude/projects/-Users-demo-app/${sessionId}.jsonl`;
        case "codex":
          return `/Users/demo/.codex/sessions/2026/01/01/rollout-2026-01-01T00-00-00-${sessionId}.jsonl`;
        case "antigravity":
          return `/Users/demo/.gemini/antigravity-cli/brain/${sessionId}`;
        case "kimi":
          return `/Users/demo/.kimi-code/sessions/wd_demo/${sessionId}`;
        case "pi":
          return `/Users/demo/.pi/agent/sessions/demo/${sessionId}.jsonl`;
        case "opencode":
          return `/Users/demo/.local/share/opencode/storage/session/demo/${sessionId}.json`;
        default:
          return null;
      }
    },
    loadSession: async (path) => {
      const summary = sessions.find((item) => item.path === path);
      const sessionId = summary?.id ?? "titled";
      const cwd = summary?.cwd ?? "/Users/demo/app";
      const sampleBody: Record<string, { prompt: string; reply: string }> = {
        "mock-a": {
          prompt: "优化轮询的重试间隔",
          reply: "已将闸门状态轮询的重试间隔改为按指数退避并在切回前台时立即校验。",
        },
        "mock-c": {
          prompt: "整理会议决议和后续分工",
          reply: "已整理会议决议、里程碑时间点与后续分工清单。",
        },
      };
      const custom = sampleBody[sessionId];
      const lines = custom
        ? [
            {
              type: "user",
              message: { role: "user", content: custom.prompt },
              uuid: `${sessionId}-u1`,
              parentUuid: null,
              isSidechain: false,
              sessionId,
              cwd,
              timestamp: "2026-12-01T10:00:01Z",
            },
            {
              type: "assistant",
              message: { id: `${sessionId}-msg1`, role: "assistant", content: [{ type: "text", text: custom.reply }] },
              uuid: `${sessionId}-a1`,
              parentUuid: `${sessionId}-u1`,
              isSidechain: false,
              sessionId,
              cwd,
              timestamp: "2026-12-01T10:00:03Z",
            },
          ]
        : parseLines(titledHistory).map((line) => ({ ...line, sessionId, cwd }));
      recordedSessions.set(sessionId, { cwd, lines });
      return {
        sessionId,
        cwd,
        truncated: false,
        lines,
      };
    },
    forkSession: async (sessionId, targetUuid) => {
      const existing = recordedSessions.get(sessionId);
      const summary = sessions.find((item) => item.id === sessionId);
      const source = existing ?? (summary ? { cwd: summary.cwd, lines: parseLines(titledHistory) } : null);
      if (!source) {
        throw { code: "not_found", message: `未找到会话 ${sessionId}` };
      }
      let cut = source.lines.length;
      if (targetUuid) {
        const found = source.lines.reduce((last, line, idx) => (line.uuid === targetUuid ? idx : last), -1);
        if (found < 0) {
          throw { code: "not_found", message: "未找到目标消息记录" };
        }
        cut = found + 1;
      }
      const newId = `fork-${sessionId}-${Date.now().toString(36)}`;
      const lines = source.lines.slice(0, cut).map((line) => ({ ...line, sessionId: newId }));
      recordedSessions.set(newId, { cwd: source.cwd, lines });
      return {
        sessionId: newId,
        cwd: source.cwd,
        truncated: false,
        lines,
      };
    },
    rewindSession: async (sessionId, targetUuid, userTurnIndex, userTurnsFromEnd) => {
      const existing = recordedSessions.get(sessionId);
      if (!existing) {
        return {
          sessionId: userTurnIndex === 0 ? null : `rewound-${sessionId}-${Date.now().toString(36)}`,
          path: null,
        };
      }
      let cut = -1;
      if (targetUuid) {
        cut = existing.lines.findIndex((line) => line.uuid === targetUuid);
      }
      if (cut < 0 && typeof userTurnsFromEnd === "number") {
        const userIndices: number[] = [];
        for (let i = 0; i < existing.lines.length; i += 1) {
          const line = existing.lines[i] as Record<string, unknown>;
          if (line.type !== "user" || line.isMeta === true || line.isCompactSummary === true ||
              line.isVisibleInTranscriptOnly === true || line.isSidechain === true) continue;
          const content = (line.message as { content?: unknown } | undefined)?.content;
          const isVisible = typeof content === "string" ||
            (Array.isArray(content) && content.some((b: Record<string, unknown>) => b.type === "text" || b.type === "image"));
          if (isVisible) userIndices.push(i);
        }
        const idx = userIndices.length - 1 - userTurnsFromEnd;
        cut = idx >= 0 ? (userIndices[idx] ?? -1) : -1;
      }
      if (cut < 0) {
        let seen = 0;
        cut = existing.lines.findIndex((line) => {
          if (
            line.type !== "user" ||
            line.isMeta === true ||
            line.isCompactSummary === true ||
            line.isVisibleInTranscriptOnly === true ||
            line.isSidechain === true
          ) {
            return false;
          }
          const content = (line.message as { content?: unknown } | undefined)?.content;
          const isVisible =
            typeof content === "string" ||
            (Array.isArray(content) && content.some((b: Record<string, unknown>) => b.type === "text" || b.type === "image"));
          if (!isVisible) return false;
          const match = seen === userTurnIndex;
          seen += 1;
          return match;
        });
      }
      if (cut <= 0) {
        return { sessionId: null, path: null };
      }
      const kept = existing.lines.slice(0, cut);
      const hasChat = kept.some((line) => line.type === "user" || line.type === "assistant");
      if (!hasChat) {
        return { sessionId: null, path: null };
      }
      const newId = `rewound-${sessionId}-${Date.now().toString(36)}`;
      const rewritten = kept.map((line) => ({ ...line, sessionId: newId }));
      recordedSessions.set(newId, { cwd: existing.cwd, lines: rewritten });
      return { sessionId: newId, path: null };
    },
    renameSession: async (sessionId, title) => {
      const trimmed = title.trim();
      if (!trimmed) return;
      const summary = sessions.find((item) => item.id === sessionId);
      if (summary) summary.title = trimmed;
      const recorded = recordedSessions.get(sessionId);
      if (recorded) {
        recorded.lines.push({ type: "custom-title", customTitle: trimmed, sessionId });
      }
    },
    deleteSession: async (sessionId) => {
      const before = sessions.length;
      sessions = sessions.filter((item) => item.id !== sessionId);
      const hadRecorded = recordedSessions.delete(sessionId);
      return sessions.length < before || hadRecorded;
    },
    antigravitySkill: async (harness, action) => {
      const key = `antigravity-subagent:${harness}`;
      if (action === "install") installedSkills.add(key);
      if (action === "uninstall") installedSkills.delete(key);
      return {
        state: installedSkills.has(key) ? "installed" : "missing",
        path: skillPathFor("antigravity-subagent", harness),
      };
    },
    builtinSkill: async (skill, host, action) => {
      const key = `${skill}:${host}`;
      if (action === "install") installedSkills.add(key);
      if (action === "uninstall") installedSkills.delete(key);
      return {
        state: installedSkills.has(key) ? "installed" : "missing",
        path: skillPathFor(skill, host),
      };
    },
    automationsList: async () =>
      mockAutomations.map((item) => ({
        ...item,
        lastRun: mockRunsByAutomation.get(item.id)?.[0],
      })),
    automationsProjectTargets: async (cwd) => {
      const clean = cwd || "/Users/demo/app";
      const name = clean.split("/").filter(Boolean).pop() || clean;
      return [{ path: clean, name, relPath: ".", isWorkspaceRoot: true }];
    },
    automationSave: async (input: AutomationSaveInput) => {
      const raw = (input.definition && typeof input.definition === "object"
        ? input.definition
        : {}) as Record<string, unknown>;
      const name = typeof raw.name === "string" ? raw.name.trim() : "";
      if (!name) throw { code: "invalid_name", message: "自动化名称不能为空，且不能超过 120 个字符" };
      const command = typeof raw.command === "string" ? raw.command : "";
      if (!command.trim()) throw { code: "invalid_command", message: "自动化命令不能为空，且不能超过 64 KB" };
      const env = raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)
        ? (raw.env as Record<string, string>)
        : undefined;
      if (env) {
        for (const k of Object.keys(env)) {
          if (/KEY|TOKEN|SECRET|PASSWORD/i.test(k)) {
            throw {
              code: "secret_env_key",
              message: `环境变量 ${k} 疑似包含密钥，请移除并改用本机 shell 环境`,
            };
          }
        }
      }
      const existing = input.id ? mockAutomations.find((a) => a.id === input.id) : undefined;
      const projectPath = input.location === "global" ? undefined : input.projectPath || "/Users/demo/app";
      const sameBucket =
        existing && existing.location === input.location && existing.projectPath === projectPath;
      const slug =
        input.slug?.trim() ||
        (sameBucket ? existing?.slug : undefined) ||
        name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "") ||
        `auto-${Math.random().toString(36).slice(2, 8)}`;
      const id = sameBucket && existing ? existing.id : `mock-${input.location}-${projectPath ?? "global"}-${slug}`;
      if (existing && existing.id !== id) {
        const oldRuns = mockRunsByAutomation.get(existing.id);
        if (oldRuns) {
          mockRunsByAutomation.set(
            id,
            oldRuns.map((r) => ({ ...r, automationId: id })),
          );
          mockRunsByAutomation.delete(existing.id);
        }
        mockAutomations = mockAutomations.filter((a) => a.id !== existing.id);
      }
      const artifacts = Array.isArray(raw.artifacts)
        ? raw.artifacts.map((item) => String(item).trim()).filter(Boolean)
        : [];
      const saved: Automation = {
        id,
        slug,
        name,
        description: typeof raw.description === "string" ? raw.description.trim() : "",
        command,
        cwd: typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : ".",
        location: input.location,
        projectPath,
        file:
          input.location === "global"
            ? `~/Library/Application Support/local.helm.desktop/automations/global/${slug}.json`
            : input.location === "project-shared"
              ? `${projectPath}/.helm/automations/${slug}.json`
              : `~/Library/Application Support/local.helm.desktop/automations/projects/demo/${slug}.json`,
        params: Array.isArray(raw.params) ? (raw.params as AutomationParam[]) : [],
        ...(env && Object.keys(env).length > 0 ? { env } : {}),
        confirm: Boolean(raw.confirm),
        timeoutMinutes: typeof raw.timeoutMinutes === "number" ? raw.timeoutMinutes : 60,
        artifacts,
        resolvedArtifacts: artifacts.map((art) => ({
          raw: art,
          resolvedPath: projectPath ? `${projectPath}/${art}` : art,
          exists: true,
        })),
        origin: existing?.origin ?? "user",
        trust: "trusted",
        lastRun: mockRunsByAutomation.get(id)?.[0],
      };
      const idx = mockAutomations.findIndex((a) => a.id === id);
      if (idx >= 0) mockAutomations[idx] = saved;
      else mockAutomations = [...mockAutomations, saved];
      emitAutomationsChanged();
      return saved;
    },
    automationDelete: async (id) => {
      mockAutomations = mockAutomations.filter((a) => a.id !== id);
      mockRunsByAutomation.delete(id);
      emitAutomationsChanged();
    },
    automationTrust: async (id) => {
      const idx = mockAutomations.findIndex((a) => a.id === id);
      if (idx < 0) throw { code: "not_found", message: "未找到指定的自动化脚本" };
      const updated: Automation = { ...mockAutomations[idx], trust: "trusted" };
      mockAutomations[idx] = updated;
      emitAutomationsChanged();
      return updated;
    },
    automationRun: async (id, params) => {
      const target = mockAutomations.find((a) => a.id === id);
      if (!target) throw { code: "not_found", message: "未找到指定的自动化脚本" };
      if (target.trust !== "trusted") {
        throw { code: "untrusted_automation", message: "请先审阅并信任该自动化脚本后再运行" };
      }
      const runs = mockRunsByAutomation.get(id) ?? [];
      if (runs[0]?.status === "running") {
        throw { code: "automation_running", message: "该自动化脚本正在运行中" };
      }
      const runId = `run-mock-${Date.now()}`;
      const run: AutomationRun = {
        runId,
        automationId: id,
        status: "running",
        startedAt: Date.now(),
        params,
      };
      mockRunsByAutomation.set(id, [run, ...runs].slice(0, 20));
      mockRunOutputs.set(runId, `\u001b[36m$ ${target.command}\u001b[0m\n`);
      emitAutomationRunUpdated(run);
      emitAutomationsChanged();

      const steps = [
        "\u001b[32m✓\u001b[0m Environment verified\n",
        "\u001b[34m→\u001b[0m Executing steps…\n",
        "\u001b[32;1m✓ Completed successfully.\u001b[0m\n",
      ];
      let stepIdx = 0;
      const timer = setInterval(() => {
        const list = mockRunsByAutomation.get(id) ?? [];
        const current = list.find((r) => r.runId === runId);
        if (!current || current.status !== "running") {
          clearInterval(timer);
          mockActiveTimers.delete(runId);
          return;
        }
        if (stepIdx < steps.length) {
          mockRunOutputs.set(runId, (mockRunOutputs.get(runId) ?? "") + steps[stepIdx]);
          stepIdx += 1;
          emitAutomationRunUpdated({ ...current });
        } else {
          clearInterval(timer);
          mockActiveTimers.delete(runId);
          const finished: AutomationRun = {
            ...current,
            status: "succeeded",
            endedAt: Date.now(),
            exitCode: 0,
          };
          mockRunsByAutomation.set(
            id,
            list.map((r) => (r.runId === runId ? finished : r)),
          );
          emitAutomationRunUpdated(finished);
          emitAutomationsChanged();
        }
      }, 650);
      mockActiveTimers.set(runId, timer);
      return run;
    },
    automationStop: async (runId) => {
      const timer = mockActiveTimers.get(runId);
      if (timer) {
        clearInterval(timer);
        mockActiveTimers.delete(runId);
      }
      for (const [id, list] of mockRunsByAutomation.entries()) {
        const idx = list.findIndex((r) => r.runId === runId);
        if (idx >= 0) {
          const stopped: AutomationRun = {
            ...list[idx],
            status: "stopped",
            endedAt: Date.now(),
          };
          const next = [...list];
          next[idx] = stopped;
          mockRunsByAutomation.set(id, next);
          mockRunOutputs.set(runId, (mockRunOutputs.get(runId) ?? "") + "\u001b[33m■ Stopped by user.\u001b[0m\n");
          emitAutomationRunUpdated(stopped);
          emitAutomationsChanged();
          return;
        }
      }
    },
    automationRuns: async (id) => mockRunsByAutomation.get(id) ?? [],
    automationRunOutput: async (runId, offset) => {
      const full = mockRunOutputs.get(runId) ?? "";
      let found: AutomationRun | undefined;
      for (const list of mockRunsByAutomation.values()) {
        found = list.find((r) => r.runId === runId);
        if (found) break;
      }
      if (!found) throw { code: "run_not_found", message: "未找到对应的运行记录" };
      const data = offset < full.length ? full.slice(offset) : "";
      return {
        data,
        nextOffset: full.length,
        truncated: false,
        run: found,
      };
    },
    revealPath: async (path) => {
      console.info("reveal path in finder (mock):", path);
    },
    onAutomationsChanged: async (handler) => {
      automationsChangedHandlers.add(handler);
      return () => automationsChangedHandlers.delete(handler);
    },
    onAutomationRunUpdated: async (handler) => {
      automationRunHandlers.add(handler);
      return () => automationRunHandlers.delete(handler);
    },
    antigravitySubagentHistory: async () => [],
    listExtensions: async () => sampleExtensions,
    inspectFile: async (path) => inferFileMeta(path),
    listProjectFiles: async (_cwd, query) => sampleFiles.filter((file) => file.toLowerCase().includes(query.toLowerCase())),
    listWorkspaceDir: async (_cwd, relDir, showHidden) => mockListWorkspaceDir(relDir, showHidden),
    cancelFileSearch: async () => {},
    searchWorkspaceFiles: async (_cwd, query, showHidden, _exact, options) => {
      const files = mockSearchWorkspaceFiles(query, showHidden);
      if (!options) return files;
      const priority = [...options.recent, ...options.changed];
      const rank = (path: string) => {
        const index = priority.indexOf(path);
        return index < 0 ? priority.length : index;
      };
      return files.sort((a, b) => rank(a.path) - rank(b.path));
    },
    searchWorkspaceText: async (cwd, query, opts) =>
      mockSearchWorkspaceText(
        (path, fallback) => mockFileOverrides.get(mockFileKey(cwd, path))?.content ?? fallback,
        query,
        opts,
      ),
    searchExternalDependencies: async (_cwd, query) => mockSearchExternalDependencies(query),
    searchWorkspaceSymbol: async (cwd, symbol, mode, opts) => {
      if (opts?.callKind !== "constant" || !symbol) return [];
      const { referenceAt } = await import("../ui/file-navigation");
      const matches: WorkspaceSymbolMatch[] = [];
      for (const file of MOCK_WORKSPACE_FILES) {
        if (!file.path.endsWith(".java")) continue;
        const content = mockFileOverrides.get(mockFileKey(cwd, file.path))?.content ?? file.content;
        const lines = content?.split("\n") ?? [];
        lines.forEach((lineText, i) => {
          for (let start = lineText.indexOf(symbol); start >= 0; start = lineText.indexOf(symbol, start + symbol.length)) {
            const ref = referenceAt(lineText, start, file.path, lines, i);
            if (!ref || ref.member !== symbol || (ref.typeName ?? ref.ownerType) !== opts.ownerType) continue;
            const isDeclaration = ref.constantKind === "declaration";
            if (isDeclaration !== (mode === "declarations")) continue;
            matches.push({
              path: file.path, name: file.path.split("/").pop()!, line: i + 1, lineText,
              matchStart: ref.start, matchEnd: ref.end, isDeclaration, ownerType: opts.ownerType,
            });
          }
        });
      }
      return matches;
    },
    readWorkspaceFile: async (cwd, relPath) => {
      const result = mockReadWorkspaceFile(relPath);
      if (
        !result.isBinary &&
        !result.isImage &&
        !relPath.startsWith("jar:") &&
        !relPath.startsWith("jdk:/") &&
        !relPath.startsWith("external:")
      ) {
        const override = mockFileOverrides.get(mockFileKey(cwd, result.path));
        if (override) {
          return {
            ...result,
            content: override.content,
            size: utf8ByteLength(override.content),
            stamp: `mock:${result.path}:v${override.version}`,
          };
        }
        return {
          ...result,
          stamp: result.stamp ?? `mock:${result.path}`,
        };
      }
      return result;
    },
    writeWorkspaceFile: async (
      cwd,
      relPath,
      content,
      expectedStamp,
    ): Promise<WorkspaceFileWriteResult> => {
      if (relPath.startsWith("jar:") || relPath.startsWith("jdk:/") || relPath.startsWith("external:")) {
        throw { code: "bad_request", message: `只读路径不支持写入: ${relPath}` };
      }
      const cleanPath = normalizeMockRelPath(relPath, false);
      const existing = MOCK_WORKSPACE_FILES.find((f) => f.path === cleanPath);
      const override = mockFileOverrides.get(mockFileKey(cwd, cleanPath));
      if (!existing && !override) {
        const isDir = MOCK_WORKSPACE_FILES.some((f) => f.path.startsWith(`${cleanPath}/`));
        if (isDir) {
          throw { code: "bad_request", message: `目标路径不是有效文件: ${relPath}` };
        }
        throw { code: "not_found", message: `路径不存在: ${relPath}` };
      }
      if (existing && (existing.isBinary || existing.isImage)) {
        throw { code: "bad_request", message: "二进制或图片文件不支持直接写入" };
      }
      if (utf8ByteLength(content) > MAX_WORKSPACE_TEXT_BYTES ||
          (!override && existing && (existing.size ?? utf8ByteLength(existing.content ?? "")) > MAX_WORKSPACE_TEXT_BYTES)) {
        throw { code: "bad_request", message: "文件超过 2 MB，仅支持预览" };
      }
      const currentStamp = override ? `mock:${cleanPath}:v${override.version}` : `mock:${cleanPath}`;
      if (expectedStamp != null && expectedStamp !== currentStamp) {
        throw { code: "file_conflict", message: "文件已在外部修改，请重新加载或覆盖保存" };
      }
      const nextVersion = (override?.version ?? 0) + 1;
      mockFileOverrides.set(mockFileKey(cwd, cleanPath), { content, version: nextVersion });
      return {
        path: cleanPath,
        size: utf8ByteLength(content),
        stamp: `mock:${cleanPath}:v${nextVersion}`,
      };
    },
    workspaceFileStamps: async (cwd, relPaths) => relPaths.map((path) => mockFileStampFor(cwd, path)),
    resolveExternalDependency: async (_cwd, query) => mockResolveExternalDependency(query),
    revealInFinder: async (_cwd, relPath) => {
      console.info("reveal in finder (mock):", relPath);
    },
    readImageFile: async () => {
      throw { code: "bad_request", message: "浏览器预览不支持读取本地图片" };
    },
    registerMediaFile: async () => {
      throw { code: "bad_request", message: "浏览器预览不支持读取本地媒体文件" };
    },
    openMediaFile: async () => {},
    copyImageToClipboard: async () => {
      throw { code: "bad_request", message: "浏览器预览使用网页剪贴板复制图片" };
    },
    openExternal: async (url) => console.info("open external (mock):", url),
    pickDirectory: async () => "/Users/demo/app",
    pickFiles: async () => [],
    onSessionEvent: async (handler) => {
      sessionHandlers.add(handler);
      return () => sessionHandlers.delete(handler);
    },
    onGuardStatus: async (handler) => {
      guardHandlers.add(handler);
      return () => guardHandlers.delete(handler);
    },
    onFileDrop: async () => () => undefined,
    onFileDragState: async () => () => undefined,
    setWindowMaterial: async () => false,
    setSleepPrevention: async () => {},
    translationCapabilities: async () => ({ appleAvailable: true }),
    translateThinking: async ({ text, targetLanguage }) => {
      await delay(180);
      const translateLine = (line: string) => {
        const sample = "Check the timeout in";
        if (targetLanguage === "zh-CN" && line.includes(sample)) return line.replace(sample, "检查超时设置，文件为");
        if (
          targetLanguage === "zh-CN" &&
          /\p{Script=Han}/u.test(line) &&
          !/[A-Za-z\p{Script=Cyrillic}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(line)
        ) {
          return line;
        }
        return line.trim() ? `[${targetLanguage}] ${line}` : line;
      };
      return text.includes("\n") ? text.split("\n").map(translateLine).join("\n") : translateLine(text);
    },
    cancelTranslation: async () => {},
    providerState: async () => providerState(),
    providerSaveProfile: async (input) => {
      if (input.id && profiles.some((p) => p.id === input.id)) {
        profiles = profiles.map((p) => (p.id === input.id ? publicProfile(input, p.id) : p));
      } else {
        profiles = [...profiles, publicProfile(input, `prof-${Date.now().toString(36)}`)];
      }
      return providerState();
    },
    providerDeleteProfile: async (id) => {
      if (id === appliedId) throw { code: "profile_active", message: "该配置正在使用中，请先恢复官方登录" };
      profiles = profiles.filter((p) => p.id !== id);
      return providerState();
    },
    providerPreview: async (profileId) => {
      if (profileId === null) {
        return { changes: activeChanges(), warnings: [] };
      }
      const profile = profiles.find((p) => p.id === profileId);
      if (!profile) throw { code: "not_found", message: "配置不存在" };
      return {
        changes: [settingsChangeFor(profile), ...(!guardEnabled || profile.loopback ? [] : [grantChangeFor(profile)])],
        warnings: [],
      };
    },
    providerApply: async (profileId) => {
      if (!profiles.some((p) => p.id === profileId)) throw { code: "not_found", message: "配置不存在" };
      appliedId = profileId;
      return { state: providerState(), warnings: [] };
    },
    providerRestore: async () => {
      appliedId = null;
      return { state: providerState(), warnings: [] };
    },
    gitWorkspaceSnapshot: async (cwd: string) => buildSnapshot(cwd),
    gitWorkspaceFileStatuses: async (cwd: string): Promise<WorkspaceGitFileStatuses> => {
      const baseCwd = cwd.replace(/\/+$/, "") || "/Users/demo/workspace";
      const repos = getMockRepos(baseCwd);
      const files: Record<string, GitFileStatus> = {};
      const repoStamps: Record<string, string> = {};
      for (const repo of repos) {
        repoStamps[repo.relPath] = mockRepoStamp(repo);
        for (const entry of repo.entries) {
          const workspaceRelPath = repo.relPath === "." ? entry.path : `${repo.relPath}/${entry.path}`;
          const prev = files[workspaceRelPath];
          if (!prev || MOCK_FILE_STATUS_PRIORITY[entry.status] > MOCK_FILE_STATUS_PRIORITY[prev]) {
            files[workspaceRelPath] = entry.status;
          }
        }
      }
      return { files, repoStamps };
    },
    gitCommitContext: async () => ({ recentCommits: [], conventions: [] }),
    gitDiffBlame: async (_cwd, _repoRelPath, _filePath, _source, _expectedOid, hunks) => {
      const changed = new Set(hunks.flatMap(hunk => hunk.lines.filter(line => line.type === "add").map(line => line.newLine)));
      const makeRanges = (side: "oldLine" | "newLine") => {
        const count = Math.max(0, ...hunks.flatMap(hunk => hunk.lines.map(line => line[side] ?? 0)));
        return Array.from({ length: count }, (_, index) => ({
          startLine: index + 1, lineCount: 1,
          author: side === "newLine" && changed.has(index + 1) ? "" : "alex",
          authorTime: side === "newLine" && changed.has(index + 1) ? 0 : 1_700_000_000,
          hash: side === "newLine" && changed.has(index + 1) ? "" : "8a4f21c0e19d72b34a50e819a2c4f671b9d2104a",
          summary: "feat: add sample implementation",
        }));
      };
      return { old: makeRanges("oldLine"), new: makeRanges("newLine") };
    },
    gitFileBlame: async (_cwd: string, relPath: string): Promise<GitBlameRange[]> => {
      const cleanPath = normalizeMockRelPath(relPath, false);
      const file = MOCK_WORKSPACE_FILES.find((f) => f.path === cleanPath);
      if (!file || file.isBinary || file.isImage || file.content === undefined) {
        throw { code: "bad_request", message: "仅普通文本文件支持显示作者信息" };
      }
      const text = file.content ?? "";
      const normalized = text.replace(/\r\n?/g, "\n");
      const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
      const lineCount = text.length === 0 ? 0 : trimmed.split("\n").length;
      if (lineCount === 0) return [];
      const nowSec = Math.floor(Date.now() / 1000);
      const day = 86400;
      const presets = [
        { author: "alex", time: nowSec - 900 * day, hash: "8a4f21c0e19d72b34a50e819a2c4f671b9d2104a", summary: "chore: bootstrap module structure" },
        { author: "lin", time: nowSec - 420 * day, hash: "3f92d7b418c5a0e29d17b84a6c30f52e81b4a9c2", summary: "feat: add workspace preview and navigation" },
        { author: "chen", time: nowSec - 120 * day, hash: "c71e84a92b03d65f41e9a78c20b5d3f16a84c2e9", summary: "refactor: streamline state snapshots and layout" },
        { author: "alex", time: nowSec - 14 * day, hash: "e5b091f24d7a38c6e12b59a04c83d7f29e16b4a7", summary: "fix: preserve scroll position across switches" },
        { author: "", time: 0, hash: "", summary: "" },
      ];
      const ranges: GitBlameRange[] = [];
      let line = 1;
      let idx = 0;
      while (line <= lineCount) {
        const preset = presets[idx % presets.length];
        const span = Math.min(lineCount - line + 1, idx === presets.length - 1 ? 2 : 3 + (idx % 4));
        ranges.push({
          startLine: line,
          lineCount: span,
          author: preset.author,
          authorTime: preset.time,
          hash: preset.hash,
          summary: preset.summary,
        });
        line += span;
        idx += 1;
      }
      return ranges;
    },
    gitFileDiff: async (
      cwd: string,
      repoRelPath: string,
      filePath: string,
      staged: boolean,
      _untracked: boolean,
    ): Promise<GitFileDiff> => {
      const repos = getMockRepos(cwd.replace(/\/+$/, "") || "/Users/demo/workspace");
      const repo = repos.find((r) => r.relPath === repoRelPath);
      const entry =
        repo?.entries.find((e) => e.path === filePath && e.staged === staged) ??
        repo?.entries.find((e) => e.path === filePath);
      if (!repo || !entry) {
        return {
          repoRelPath,
          filePath,
          workspaceRelPath: repoRelPath === "." ? filePath : `${repoRelPath}/${filePath}`,
          staged,
          hunks: [],
          additions: 0,
          deletions: 0,
          firstChangedLine: 1,
          isBinary: false,
          isTruncated: false,
          rawSnippet: "",
        };
      }
      const firstLine =
        entry.hunks[0]?.lines.find((l) => l.type !== "context")?.newLine ??
        entry.hunks[0]?.lines.find((l) => l.type !== "context")?.oldLine ??
        1;
      return {
        repoRelPath: repo.relPath,
        filePath: entry.path,
        workspaceRelPath: repo.relPath === "." ? entry.path : `${repo.relPath}/${entry.path}`,
        staged: entry.staged,
        hunks: entry.hunks,
        additions: entry.additions,
        deletions: entry.deletions,
        firstChangedLine: firstLine,
        isBinary: false,
        isTruncated: false,
        rawSnippet: entry.rawSnippet,
        oldPath: entry.oldPath,
      };
    },
    gitDiffContextLines: async (
      _cwd: string,
      repoRelPath: string,
      filePath: string,
      source: GitDiffContextSource,
      startLine: number,
      endLine: number,
    ): Promise<GitDiffContextLines> => {
      const targetPath = source.oldPath || filePath;
      if (source.kind === "tree") {
        const content = mockTrees.get(source.baseTree)?.get(targetPath);
        if (content === undefined) {
          throw new Error("未找到对应版本的原文件内容");
        }
        const allLines = content.replace(/\r\n?/g, "\n").split("\n");
        const safeStart = Math.max(1, startLine);
        const safeEnd = Math.min(allLines.length, endLine);
        return {
          lines: safeStart <= safeEnd ? allLines.slice(safeStart - 1, safeEnd) : [],
          startLine: safeStart,
          endLine: safeEnd,
          totalLines: allLines.length,
        };
      }
      const key = joinMockPath(repoRelPath, targetPath);
      const cached = mockWorktreeFiles.get(key);
      if (cached !== undefined) {
        const allLines = cached.replace(/\r\n?/g, "\n").split("\n");
        const safeStart = Math.max(1, startLine);
        const safeEnd = Math.min(allLines.length, endLine);
        return {
          lines: safeStart <= safeEnd ? allLines.slice(safeStart - 1, safeEnd) : [],
          startLine: safeStart,
          endLine: safeEnd,
          totalLines: allLines.length,
        };
      }
      const lines: string[] = [];
      for (let line = startLine; line <= endLine; line += 1) {
        lines.push(`  // ${targetPath} line ${line}`);
      }
      return {
        lines,
        startLine,
        endLine,
        totalLines: Math.max(endLine, 120),
      };
    },
    gitFileAction: async (
      cwd: string,
      repoRelPath: string,
      action: "stage" | "unstage" | "discard" | "delete" | "stageAll" | "unstageAll",
      filePath?: string,
      untracked?: boolean,
      _expectedWorktreeHash?: string | null,
    ): Promise<GitActionResult> => {
      const repos = getMockRepos(cwd.replace(/\/+$/, "") || "/Users/demo/workspace");
      const repo = repos.find((r) => r.relPath === repoRelPath);
      if (!repo) return { ok: false, message: `未找到仓库 ${repoRelPath}` };

      if (action === "stageAll") {
        let count = 0;
        for (const entry of repo.entries) {
          if (!entry.staged) {
            entry.staged = true;
            if (entry.status === "untracked") entry.status = "added";
            count += 1;
          }
        }
        return { ok: true, message: `已暂存 ${count} 个文件` };
      }
      if (action === "unstageAll") {
        let count = 0;
        for (const entry of repo.entries) {
          if (entry.staged) {
            entry.staged = false;
            if (entry.wasUntracked) entry.status = "untracked";
            count += 1;
          }
        }
        return { ok: true, message: `已取消暂存 ${count} 个文件` };
      }
      if (!filePath) return { ok: false, message: "缺少文件路径" };
      const idx = repo.entries.findIndex((e) => e.path === filePath);
      if (idx < 0) return { ok: false, message: `未找到文件 ${filePath}` };
      const entry = repo.entries[idx];

      if (action === "stage") {
        entry.staged = true;
        if (entry.status === "untracked") entry.status = "added";
        return { ok: true, message: `已暂存 ${filePath}` };
      }
      if (action === "unstage") {
        entry.staged = false;
        if (entry.wasUntracked) entry.status = "untracked";
        return { ok: true, message: `已取消暂存 ${filePath}` };
      }
      if (action === "discard") {
        repo.entries.splice(idx, 1);
        return { ok: true, message: `已还原 ${filePath}` };
      }
      if (action === "delete") {
        const matching = repo.entries.filter((e) => e.path === filePath);
        const isUntrackedOnly =
          untracked === true ||
          matching.every((e) => e.status === "untracked" || (e.wasUntracked && !e.staged));
        if (isUntrackedOnly) {
          repo.entries = repo.entries.filter((e) => e.path !== filePath);
          return { ok: true, message: `已删除 ${filePath}` };
        }
        const unstagedEntry = matching.find((e) => !e.staged);
        if (unstagedEntry) {
          if (unstagedEntry.status === "deleted") {
            return { ok: false, message: `文件不存在: ${filePath}` };
          }
          unstagedEntry.status = "deleted";
          unstagedEntry.additions = 0;
          unstagedEntry.deletions = Math.max(1, unstagedEntry.deletions || unstagedEntry.additions || 1);
          unstagedEntry.hunks = [];
          unstagedEntry.rawSnippet = "";
          return { ok: true, message: `已删除 ${filePath}` };
        }
        // Only a staged entry exists (e.g. staged added/modified): reflect working-tree deletion.
        repo.entries.push({
          ...entry,
          staged: false,
          status: "deleted",
          additions: 0,
          deletions: Math.max(1, entry.additions || entry.deletions || 1),
          hunks: [],
          rawSnippet: "",
        });
        return { ok: true, message: `已删除 ${filePath}` };
      }
      return { ok: false, message: `未知操作 ${action}` };
    },
    gitCommit: async (
      cwd: string,
      repoRelPath: string,
      message: string,
      stageAllIfEmpty?: boolean,
      files?: string[],
      expectedBranch?: string,
    ): Promise<GitCommitResult> => {
      const trimmed = message.trim();
      if (!trimmed) return { ok: false, commitHash: null, message: "提交信息不能为空" };
      const repos = getMockRepos(cwd.replace(/\/+$/, "") || "/Users/demo/workspace");
      const repo = repos.find((r) => r.relPath === repoRelPath);
      if (!repo) return { ok: false, commitHash: null, message: `未找到仓库 ${repoRelPath}` };
      if (expectedBranch !== undefined && repo.branch !== expectedBranch) {
        throw { code: "bad_request", message: "分支已变化，请刷新后重试" };
      }

      const prependCommit = (subject: string, committedEntries: MockGitEntry[]) => {
        const prevHead = repo.commits[0]?.hash ?? null;
        const hash = makeMockHash(`${repo.relPath}:${Date.now()}:${Math.random()}:${subject}`);
        const lines = subject.split("\n");
        const title = lines[0]?.trim() || subject;
        const body = lines.slice(1).join("\n").trim();
        for (const c of repo.commits) {
          c.refs = c.refs.filter((r) => !(r.kind === "local" && r.name === repo.branch));
        }
        repo.commits.unshift({
          hash,
          shortHash: hash.slice(0, 7),
          subject: title,
          body,
          authorName: "Alex",
          authoredAtMs: Date.now(),
          parents: prevHead ? [prevHead] : [],
          refs: [{ name: repo.branch, kind: "local" }],
          pushed: false,
          files: committedEntries.map(mockEntryToFileStat),
          restorableEntries: committedEntries.map((e) => structuredClone(e)),
        });
        return hash;
      };

      if (files !== undefined) {
        const selected = new Set(files.map((f) => f.trim()).filter(Boolean));
        if (selected.size === 0) {
          return { ok: false, commitHash: null, message: "请先勾选至少一个要提交的文件" };
        }
        const committedEntries = repo.entries.filter((e) => selected.has(e.path));
        if (committedEntries.length === 0) {
          return { ok: false, commitHash: null, message: "没有匹配的可提交文件" };
        }
        repo.entries = repo.entries.filter((e) => !selected.has(e.path));
        repo.ahead += 1;
        const hash = prependCommit(trimmed, committedEntries);
        return { ok: true, commitHash: hash, message: `[${repo.branch} ${hash.slice(0, 7)}] ${trimmed}` };
      }

      let stagedCount = repo.entries.filter((e) => e.staged).length;
      if (stagedCount === 0 && stageAllIfEmpty) {
        for (const entry of repo.entries) {
          entry.staged = true;
          if (entry.status === "untracked") entry.status = "added";
          stagedCount += 1;
        }
      }
      if (stagedCount === 0) {
        return { ok: false, commitHash: null, message: "没有可提交的已暂存改动" };
      }
      const committedEntries = repo.entries.filter((e) => e.staged);
      repo.entries = repo.entries.filter((e) => !e.staged);
      repo.ahead += 1;
      const hash = prependCommit(trimmed, committedEntries);
      return { ok: true, commitHash: hash, message: `[${repo.branch} ${hash.slice(0, 7)}] ${trimmed}` };
    },
    gitIndexStamps: async (cwd: string, repoRelPaths: string[]): Promise<string[]> => {
      const baseCwd = cwd.replace(/\/+$/, "") || "/Users/demo/workspace";
      const repos = getMockRepos(baseCwd);
      return repoRelPaths.map((rel) => {
        const repo = repos.find((r) => r.relPath === rel);
        return repo ? mockRepoStamp(repo) : "";
      });
    },
    gitStashList: async (cwd, rel) => {
      const repo = getMockRepos(cwd.replace(/\/+$/, "")).find(r => r.relPath === rel);
      if (!repo) throw new Error(localizeBackendMessage("找不到 Git 仓库"));
      return (repo.stashes ?? []).map(({ oid, timestamp, subject }, index) =>
        ({ oid, timestamp, subject, index }));
    },
    gitStash: async (cwd, rel, request) => {
      const repo = getMockRepos(cwd.replace(/\/+$/, "")).find(r => r.relPath === rel);
      const fail = (message: string) => ({ ok: false, message: localizeBackendMessage(message) });
      if (!repo) return fail("找不到 Git 仓库");
      const stashes = repo.stashes ??= [];
      if (request.kind === "drop") {
        const stash = stashes[request.index];
        if (!stash || stash.oid !== request.oid) return fail("储藏列表已变化，请重新选择");
        stashes.splice(request.index, 1);
        return { ok: true, message: localizeBackendMessage("已删除储藏") };
      }
      if (repo.mergeHead || repo.entries.some(e => e.status === "conflicted")) {
        return fail("请先解决冲突或完成当前合并");
      }
      if (mockRepoStamp(repo) !== request.stamp) return fail("仓库状态已变化，请刷新后重新确认");
      if (request.kind === "push") {
        const paths = new Set(request.paths);
        const selected = (entry: MockGitEntry) =>
          paths.has(entry.path) && (request.includeUntracked || entry.status !== "untracked");
        const entries = repo.entries.filter(selected);
        if (new Set(entries.map(e => e.path)).size !== paths.size) return fail("仓库状态已变化，请刷新后重新确认");
        if (!entries.length) return fail("没有可储藏的更改");
        const subject = request.message.trim()
          ? `On ${repo.branch}: ${request.message.trim()}`
          : `WIP on ${repo.branch}: ${repo.commits[0].subject}`;
        stashes.unshift({
          oid: makeMockHash(`${Date.now()}:${rel}:${subject}:${request.stamp}`),
          timestamp: Math.floor(Date.now() / 1000), subject, entries,
        });
        repo.entries = repo.entries.filter(e => !selected(e));
        return { ok: true, message: localizeBackendMessage("已储藏当前更改") };
      }
      const stash = stashes[request.index];
      if (!stash || stash.oid !== request.oid) return fail("储藏列表已变化，请重新选择");
      if (stash.entries.some(e => repo.entries.some(current => e.path === current.path))) {
        return fail("取出未完成，已保留储藏。请检查工作区：conflict");
      }
      repo.entries.push(...structuredClone(stash.entries));
      if (!request.keep) stashes.splice(request.index, 1);
      return { ok: true, message: localizeBackendMessage(request.keep ? "已取出更改并保留储藏" : "已取出储藏") };
    },
    gitMerge: async (cwd, rel, request) => {
      const repo = getMockRepos(cwd.replace(/\/+$/, "")).find(r => r.relPath === rel)!;
      if (request.kind === "read") {
        const working = `export function validate(order: Order) {
  const items = order.items
  if (!items.length) {
    throw Error("Empty order")
  }

${"<<<<<<< HEAD"}
  checkStock(items)
${"||||||| base"}
  checkItems(items)
${"======="}
  checkLimit(items)
${">>>>>>> incoming"}

  const total = calculateTotal(items)
  if (total <= 0) {
    throw Error("Invalid amount")
  }

${"<<<<<<< HEAD"}
  checkCredit(total)
${"======="}
  checkBudget(total)
${">>>>>>> incoming"}

  return { items, total }
}
`;
        return { version: request.path, ours: "local", theirs: "remote", base: "base",
          hasOurs: true, hasTheirs: true, working, binary: false };
      }
      if (request.kind === "resolve") {
        const entry = repo.entries.find(e => e.path === request.path)!;
        entry.status = "modified";
        entry.staged = true;
        entry.rawSnippet = request.result.kind === "text" ? request.result.text : "";
      } else {
        if (request.head !== repo.mergeHead || request.stamp !== mockRepoStamp(repo)) {
          throw { code: "bad_request", message: "文件或合并状态已在外部更新。已保留草稿，请重新读取后再处理。" };
        }
        repo.mergeHead = undefined;
        repo.entries = [];
        if (request.kind === "finish") repo.ahead++;
      }
      return null;
    },
    gitSync: async (
      cwd: string,
      repoRelPath: string,
      action: "fetch" | "pull" | "push",
    ): Promise<GitSyncResult> => {
      const repos = getMockRepos(cwd.replace(/\/+$/, "") || "/Users/demo/workspace");
      const repo = repos.find((r) => r.relPath === repoRelPath);
      if (!repo) return { ok: false, output: `未找到仓库 ${repoRelPath}` };

      if (action === "fetch") {
        return { ok: true, output: `Fetching ${repo.upstream ?? "origin"}` };
      }
      if (action === "pull") {
        const pulled = repo.behind;
        repo.behind = 0;
        return {
          ok: true,
          output: pulled > 0 ? "拉取成功 · 3 个文件变更，+42 −7" : "已是最新",
        };
      }
      const pushed = repo.commits.filter((c) => !c.pushed).length || repo.ahead;
      if (!repo.upstream) repo.upstream = `origin/${repo.branch}`;
      markMockPushed(repo, repo.upstream);
      repo.ahead = 0;
      return {
        ok: true,
        output: pushed > 0 ? `To ${repo.upstream}\n   ${repo.branch} -> ${repo.branch}` : "Everything up-to-date",
      };
    },
    gitBranches: async (cwd: string, repoRelPath: string): Promise<GitBranchInfo> => {
      const repos = getMockRepos(cwd.replace(/\/+$/, "") || "/Users/demo/workspace");
      const repo = repos.find((r) => r.relPath === repoRelPath);
      if (!repo) throw { code: "bad_request", message: `未找到仓库 ${repoRelPath}` };
      const defaultRemote = repo.remoteBranches.find((b) => b.endsWith("/main")) ?? repo.remoteBranches[0];
      const now = Date.now();
      const refActivityMs: Record<string, number> = {};
      repo.localBranches.forEach((b, idx) => {
        const ref = `refs/heads/${b}`;
        refActivityMs[ref] = repo.refActivityMs?.[ref] ?? now - (idx + 1) * 15 * 60_000;
      });
      repo.remoteBranches.forEach((b, idx) => {
        const ref = `refs/remotes/${b}`;
        refActivityMs[ref] = repo.refActivityMs?.[ref] ?? now - (idx + 2) * 3_600_000;
      });
      return {
        relPath: repo.relPath,
        name: repo.name,
        currentBranch: repo.detached ? "HEAD (detached)" : repo.branch,
        defaultBase: defaultRemote ? `refs/remotes/${defaultRemote}` : null,
        remoteBranches: repo.remoteBranches.map((b) => `refs/remotes/${b}`),
        localBranches: repo.localBranches.map((b) => `refs/heads/${b}`),
        error: null,
        remotes: [...repo.remotes].sort(),
        pushRemote: repo.remotes[0] ?? null,
        occupied: repo.occupied.map((b) => `refs/heads/${b}`),
        upstream: repo.upstream,
        defaultBranches: defaultRemote ? [`refs/remotes/${defaultRemote}`] : [],
        refActivityMs,
      };
    },
    gitPrepareBranch: async (
      cwd: string,
      repoRelPath: string,
      plan: GitCreatePlan,
    ): Promise<string> => {
      const repos = getMockRepos(cwd.replace(/\/+$/, "") || "/Users/demo/workspace");
      const repo = repos.find((r) => r.relPath === repoRelPath);
      if (!repo) throw { code: "bad_request", message: `未找到仓库 ${repoRelPath}` };
      const name = plan.branch.trim();
      if (!name || name.startsWith("-") || name === "HEAD") {
        throw { code: "bad_request", message: `分支名不合法：${plan.branch}` };
      }
      if (repo.localBranches.some((b) => b === name || b.startsWith(`${name}/`) || name.startsWith(`${b}/`))) {
        throw { code: "bad_request", message: `分支 ${name} 与已有分支冲突` };
      }
      const base = plan.baseRef;
      const known =
        base === "HEAD" ||
        repo.localBranches.some((b) => `refs/heads/${b}` === base) ||
        repo.remoteBranches.some((b) => `refs/remotes/${b}` === base);
      if (!known) throw { code: "bad_request", message: `不存在基线 ${base}` };
      return Math.random().toString(16).slice(2, 10).padEnd(8, "0").repeat(5).slice(0, 40);
    },
    gitCreateBranch: async (
      cwd: string,
      repoRelPath: string,
      plan: GitCreatePlan,
      _oid: string,
    ): Promise<void> => {
      const repos = getMockRepos(cwd.replace(/\/+$/, "") || "/Users/demo/workspace");
      const repo = repos.find((r) => r.relPath === repoRelPath);
      if (!repo) throw { code: "bad_request", message: `未找到仓库 ${repoRelPath}` };
      if (repo.localBranches.includes(plan.branch)) {
        throw { code: "bad_request", message: `分支 ${plan.branch} 与已有分支冲突` };
      }
      repo.localBranches.push(plan.branch);
      const now = Date.now();
      repo.refActivityMs ??= {};
      repo.refActivityMs[`refs/heads/${plan.branch}`] = now;
      if (plan.checkout) {
        if (!repo.detached && repo.branch) {
          repo.refActivityMs[`refs/heads/${repo.branch}`] = now - 1;
        }
        repo.branch = plan.branch;
        repo.upstream = null;
        repo.ahead = 0;
        repo.behind = 0;
      }
    },
    gitSwitchBranch: async (cwd: string, repoRelPath: string, refName: string): Promise<void> => {
      const repos = getMockRepos(cwd.replace(/\/+$/, "") || "/Users/demo/workspace");
      const repo = repos.find((r) => r.relPath === repoRelPath);
      if (!repo) throw { code: "bad_request", message: `未找到仓库 ${repoRelPath}` };
      const local = refName.startsWith("refs/heads/") ? refName.slice("refs/heads/".length) : null;
      const remote = refName.startsWith("refs/remotes/") ? refName.slice("refs/remotes/".length) : null;
      const name = local ?? remote?.split("/").slice(1).join("/");
      if (!name) throw { code: "bad_request", message: `引用不合法：${refName}` };
      if (local && !repo.localBranches.includes(local)) {
        throw { code: "bad_request", message: `分支 ${local} 不存在` };
      }
      if (repo.occupied.includes(name)) {
        throw { code: "bad_request", message: `分支 ${name} 已在其他 Worktree 检出` };
      }
      if (remote) {
        if (!repo.remoteBranches.includes(remote)) {
          throw { code: "bad_request", message: `引用不合法：${refName}` };
        }
        if (!repo.localBranches.includes(name)) repo.localBranches.push(name);
      }
      const now = Date.now();
      repo.refActivityMs ??= {};
      if (!repo.detached && repo.branch) {
        repo.refActivityMs[`refs/heads/${repo.branch}`] = now;
      }
      repo.refActivityMs[`refs/heads/${name}`] = now + 1;
      repo.branch = name;
      repo.detached = false;
      repo.upstream = repo.remoteBranches.find((b) => b === `origin/${name}`) ?? null;
      repo.ahead = 0;
      repo.behind = 0;
    },
    gitMergePreview: async (cwd, repoRelPath, branch, source): Promise<GitMergePreview> => {
      const repo = getMockRepos(cwd).find((r) => r.relPath === repoRelPath);
      if (!repo || repo.branch !== branch) throw new Error("分支已变化，请刷新后重试");
      const count = source === `refs/remotes/${repo.upstream}` ? repo.behind : 1;
      return {
        plan: { branch, source, head: "a".repeat(40), sourceOid: "b".repeat(40) },
        count,
        commits: count ? [{ hash: "bbbbbbb", subject: "更新接口文档" }] : [],
        files: count * 2,
        fastForward: !repo.ahead,
        conflicts: [],
      };
    },
    gitMergeBranch: async (cwd, repoRelPath, plan: GitMergePlan) => {
      const repo = getMockRepos(cwd).find((r) => r.relPath === repoRelPath);
      if (!repo || repo.branch !== plan.branch) throw new Error("分支已变化，请刷新后重试");
      if (plan.source === `refs/remotes/${repo.upstream}`) repo.behind = 0;
      else repo.ahead++;
      return { ok: true, output: `已合入 ${plan.branch}` };
    },
    gitPushPreview: async (
      cwd: string,
      repoRelPath: string,
      target: GitPushTarget,
    ): Promise<GitPushPreview> => {
      const repos = getMockRepos(cwd.replace(/\/+$/, "") || "/Users/demo/workspace");
      const repo = repos.find((r) => r.relPath === repoRelPath);
      if (!repo) throw { code: "bad_request", message: `未找到仓库 ${repoRelPath}` };
      const exists = repo.remoteBranches.includes(`${target.remote}/${target.target}`);
      const subjects = ["提交校验修复", "更新订单流程", "调整接口字段"];
      const commits = Array.from({ length: Math.min(repo.ahead, subjects.length) }, (_, i) => ({
        hash: Math.random().toString(16).slice(2, 9).padEnd(7, "0"),
        subject: subjects[i],
      }));
      return {
        exists,
        count: repo.ahead,
        commits,
        behind: exists ? repo.behind : 0,
        head: "1a2b3c4d5e6f".repeat(3).slice(0, 40) + "0000",
      };
    },
    gitPushTarget: async (
      cwd: string,
      repoRelPath: string,
      target: GitPushTarget,
      _expectedHead: string,
    ): Promise<GitSyncResult> => {
      const repos = getMockRepos(cwd.replace(/\/+$/, "") || "/Users/demo/workspace");
      const repo = repos.find((r) => r.relPath === repoRelPath);
      if (!repo) throw { code: "bad_request", message: `未找到仓库 ${repoRelPath}` };
      if (!repo.localBranches.includes(target.branch) || repo.branch !== target.branch) {
        return { ok: false, output: `分支已在外部更新，请刷新后重试` };
      }
      const ref = `${target.remote}/${target.target}`;
      if (!repo.remoteBranches.includes(ref)) repo.remoteBranches.push(ref);
      if (target.track) repo.upstream = ref;
      const pushed = repo.commits.filter((c) => !c.pushed).length || repo.ahead;
      markMockPushed(repo, ref);
      repo.ahead = 0;
      repo.behind = 0;
      return {
        ok: true,
        output: pushed > 0 ? `To ${ref}\n   ${target.branch} -> ${target.target}` : "Everything up-to-date",
      };
    },
    gitCommitLog: async (
      cwd: string,
      repoRelPath: string,
      limit = 50,
      skip = 0,
      targetRef = "HEAD",
      options?: { excludeRefs?: readonly string[]; firstParent?: boolean },
    ): Promise<GitCommitLogPage> => {
      const repos = getMockRepos(cwd.replace(/\/+$/, "") || "/Users/demo/workspace");
      const repo = repos.find((r) => r.relPath === repoRelPath);
      if (!repo) throw { code: "bad_request", message: "无法读取提交历史" };
      const safeSkip = Math.max(0, skip);
      const safeLimit = Math.max(1, limit);
      const fullHistory = mockBranchHistory(repo, targetRef);
      const excluded = new Set<string>();
      for (const ref of options?.excludeRefs ?? []) {
        try {
          for (const commit of mockBranchHistory(repo, ref)) {
            excluded.add(commit.hash);
          }
        } catch {
          // Ignore missing optional exclude refs in mock preview.
        }
      }
      let history: MockGitCommit[];
      if (options?.firstParent && fullHistory[0]) {
        const byHash = new Map(fullHistory.map((c) => [c.hash, c]));
        const walked: MockGitCommit[] = [];
        const seen = new Set<string>();
        let cursor: MockGitCommit | undefined = fullHistory[0];
        while (cursor && !seen.has(cursor.hash) && !excluded.has(cursor.hash)) {
          seen.add(cursor.hash);
          walked.push(cursor);
          const firstParentHash: string | undefined = cursor.parents[0];
          cursor = firstParentHash ? byHash.get(firstParentHash) : undefined;
        }
        history = walked;
      } else {
        history = excluded.size > 0
          ? fullHistory.filter((c) => !excluded.has(c.hash))
          : fullHistory;
      }
      const slice = history.slice(safeSkip, safeSkip + safeLimit);
      const head = repo.commits[0]?.hash ?? null;
      const mockCurrentUser = "Alex";
      const hasEarlier = excluded.size > 0 && (
        history.length === 0
        || (history[history.length - 1]?.parents.length ?? 0) > 0
        || Boolean(options?.firstParent && history.some((c) => c.parents.length > 1))
      );
      return {
        tip: fullHistory[0]?.hash ?? null,
        head,
        branch: repo.branch,
        detached: repo.detached,
        upstream: repo.upstream,
        unpushedCommits: history.filter((c) => !c.pushed).length,
        commits: slice.map((c) => ({
          hash: c.hash,
          shortHash: c.shortHash,
          subject: c.subject,
          body: c.body,
          authorName: c.authorName,
          authoredAtMs: c.authoredAtMs,
          parents: [...c.parents],
          refs: c.refs.map((r) => ({ ...r })),
          pushed: c.pushed,
          isHead: c.hash === head,
          isMine: c.authorName.trim().toLowerCase() === mockCurrentUser.toLowerCase(),
        })),
        hasMore: safeSkip + slice.length < history.length,
        hasEarlier,
        hasCurrentUser: true,
        hasUncommittedChanges: repo.entries.length > 0,
        operationInProgress: Boolean(repo.mergeHead),
      };
    },
    gitCompareBranch: async (cwd, repoRelPath, baseRef, targetRef) => {
      const repo = getMockRepos(cwd.replace(/\/+$/, "") || "/Users/demo/workspace").find(r => r.relPath === repoRelPath);
      if (!repo) throw { code: "not_found", message: "无法读取提交历史" };
      const baseHistory = mockBranchHistory(repo, baseRef);
      const base = new Set(baseHistory.map(c => c.hash));
      const target = mockBranchHistory(repo, targetRef);
      const fork = target.find(c => base.has(c.hash));
      if (!fork || !target[0] || !baseHistory[0]) throw { code: "bad_request", message: "所选分支与基线没有共同祖先" };
      const commits = target.filter(c => !base.has(c.hash));
      const files = new Map<string, TreeDiffFile>();
      for (const c of commits.reverse()) {
        for (const file of c.files) {
          const previous = files.get(file.oldPath ?? file.path);
          if (file.oldPath) files.delete(file.oldPath);
          if (file.status === "deleted" && previous?.status === "added") {
            files.delete(file.path);
            continue;
          }
          files.set(file.path, {
            ...file, isBinary: false,
            status: file.status === "copied" || previous?.status === "added" ? "added" : file.status,
          });
        }
      }
      return {
        repoRelPath, baseTree: fork.hash, targetTree: target[0].hash, commitCount: commits.length,
        baseTip: mockBranchTip(baseHistory[0]), targetTip: mockBranchTip(target[0]),
        files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)),
        truncated: false,
      };
    },
    gitCommitDetail: async (
      cwd: string,
      repoRelPath: string,
      hash: string,
    ): Promise<GitCommitDetail> => {
      const repos = getMockRepos(cwd.replace(/\/+$/, "") || "/Users/demo/workspace");
      const repo = repos.find((r) => r.relPath === repoRelPath);
      const commit = repo?.commits.find((c) => c.hash === hash || c.shortHash === hash);
      if (!repo || !commit) throw { code: "not_found", message: "无法读取提交详情" };
      const head = repo.commits[0].hash;
      const target = commit.hash === head ? commit.parents[0] : commit.hash;
      const retained = target ? mockCommitsRetainedByReset(repo.commits, target) : null;
      const affected = retained ? repo.commits.filter((item) => !retained.has(item.hash)) : [];
      return {
        hash: commit.hash,
        shortHash: commit.shortHash,
        subject: commit.subject,
        body: commit.body,
        authorName: commit.authorName,
        authoredAtMs: commit.authoredAtMs,
        parents: [...commit.parents],
        files: commit.files.map((f) => ({ ...f })),
        totalAdditions: commit.files.reduce((sum, f) => sum + (f.additions ?? 0), 0),
        totalDeletions: commit.files.reduce((sum, f) => sum + (f.deletions ?? 0), 0),
        truncated: false,
        resetImpact: target ? {
          head,
          target,
          count: affected.length,
          pushedCount: affected.filter((item) => item.pushed).length,
        } : null,
      };
    },
    gitResetCommit: async (
      cwd: string,
      repoRelPath: string,
      targetHash: string,
      mode: GitResetMode,
      expectedHead: string,
      expectedBranch?: string | null,
    ): Promise<GitActionResult> => {
      const repos = getMockRepos(cwd.replace(/\/+$/, "") || "/Users/demo/workspace");
      const repo = repos.find((r) => r.relPath === repoRelPath);
      if (!repo) return { ok: false, message: "回退失败：未找到仓库" };
      const currentHead = repo.commits[0]?.hash ?? null;
      const branchMismatch =
        expectedBranch === null
          ? !repo.detached
          : Boolean(expectedBranch && (repo.detached || repo.branch !== expectedBranch));
      if (currentHead !== expectedHead || branchMismatch) {
        return { ok: false, message: "分支或提交状态已变化，请刷新后重试" };
      }
      const targetIndex = repo.commits.findIndex((c) => c.hash === targetHash);
      if (targetIndex < 0) return { ok: false, message: "目标提交不在当前分支历史中" };
      if (targetIndex === 0) return { ok: false, message: "当前已位于该提交，无需回退" };

      const retained = mockCommitsRetainedByReset(repo.commits, targetHash);
      const removed = repo.commits.filter((commit) => !retained.has(commit.hash));
      repo.commits = repo.commits.filter((commit) => retained.has(commit.hash));
      const target = repo.commits[0];
      if (target) {
        for (const c of repo.commits) {
          c.refs = c.refs.filter((r) => !(r.kind === "local" && r.name === repo.branch));
        }
        target.refs.unshift({ name: repo.branch, kind: "local" });
      }
      if (mode === "hard") {
        repo.entries = [];
      } else {
        const staged = mode === "soft";
        const seen = new Set(repo.entries.map((e) => e.path));
        for (const commit of removed) {
          const restored = commit.restorableEntries
            ? commit.restorableEntries.map((e) => ({ ...structuredClone(e), staged }))
            : commit.files.map((stat) => mockFileStatToEntry(stat, staged));
          for (const entry of restored) {
            if (!seen.has(entry.path)) {
              seen.add(entry.path);
              repo.entries.push(entry);
            }
          }
        }
      }
      repo.ahead = Math.max(0, repo.ahead - removed.length);
      const shortHash = target?.shortHash ?? targetHash.slice(0, 7);
      const message =
        mode === "soft"
          ? `已回退 ${removed.length} 个提交至 ${shortHash}（保留在暂存区）`
          : mode === "hard"
            ? `已回退 ${removed.length} 个提交至 ${shortHash}（已丢弃改动）`
            : `已回退 ${removed.length} 个提交至 ${shortHash}（保留改动到工作区）`;
      return { ok: true, message };
    },
    gitRevertCommit: async (
      cwd: string,
      repoRelPath: string,
      targetHash: string,
      expectedHead: string,
      expectedBranch?: string | null,
    ): Promise<GitCommitResult> => {
      const repos = getMockRepos(cwd.replace(/\/+$/, "") || "/Users/demo/workspace");
      const repo = repos.find((r) => r.relPath === repoRelPath);
      if (!repo) return { ok: false, commitHash: null, message: "反向提交失败：未找到仓库" };
      const currentHead = repo.commits[0]?.hash ?? null;
      const branchMismatch =
        expectedBranch === null
          ? !repo.detached
          : Boolean(expectedBranch && (repo.detached || repo.branch !== expectedBranch));
      if (currentHead !== expectedHead || branchMismatch) {
        return { ok: false, commitHash: null, message: "分支或提交状态已变化，请刷新后重试" };
      }
      const target = repo.commits.find((c) => c.hash === targetHash);
      if (!target) return { ok: false, commitHash: null, message: "目标提交不在当前分支历史中" };
      if (target.parents.length === 0) return { ok: false, commitHash: null, message: "首次提交不支持反向提交" };
      if (target.parents.length > 1) {
        return { ok: false, commitHash: null, message: "合并提交暂不支持反向提交，请使用回退或在终端处理" };
      }
      const hash = makeMockHash(`revert:${target.hash}:${Date.now()}`);
      const shortHash = hash.slice(0, 7);
      for (const c of repo.commits) {
        c.refs = c.refs.filter((r) => !(r.kind === "local" && r.name === repo.branch));
      }
      const revertedFiles: GitCommitFileStat[] = target.files.map((f) => ({
        ...f,
        status: f.status === "added" ? "deleted" : f.status === "deleted" ? "added" : f.status,
        additions: f.deletions,
        deletions: f.additions,
      }));
      repo.commits.unshift({
        hash,
        shortHash,
        subject: `Revert "${target.subject}"`,
        body: `This reverts commit ${target.hash}.`,
        authorName: "Alex",
        authoredAtMs: Date.now(),
        parents: currentHead ? [currentHead] : [],
        refs: [{ name: repo.branch, kind: "local" }],
        pushed: false,
        files: revertedFiles,
      });
      repo.ahead += 1;
      return { ok: true, commitHash: hash, message: `已生成反向提交 (${shortHash})` };
    },
    gitChangedCount: async (cwd: string): Promise<number> => {
      const repos = getMockRepos(cwd.replace(/\/+$/, "") || "/Users/demo/workspace");
      let total = 0;
      for (const repo of repos) total += new Set(repo.entries.map((e) => e.path)).size;
      return total;
    },
    worktreeCandidates: async (cwd: string): Promise<WorktreeCandidates> => ({
      cwd,
      singleRepo: false,
      repos: mockWorktreeRepos(),
      sharedEntries: ["AGENTS.md", ".agents", ".claude"],
    }),
    worktreeCreate: async (args: WorktreeCreateArgs): Promise<WorktreeCreateResult> => {
      await delay(600);
      if (args.name === "demo-exists") {
        throw { code: "bad_request", message: "空间 demo-exists 已存在" };
      }
      return {
        path: `${args.cwd}/.worktree/${args.name}`,
        name: args.name,
        branch: args.branch,
        repos: args.repos.map((r) => ({ relPath: r.relPath, baseRef: r.baseRef, head: "a1b2c3d" })),
        linked: args.sharedEntries,
        warnings: [],
      };
    },
    worktreeStatus: async (
      _cwd: string,
      _name: string,
      _branch: string,
      repos: string[],
    ): Promise<WorktreeRepoStatus[]> =>
      repos.map((relPath) => ({
        relPath,
        exists: true,
        changedFiles: relPath === "web-console" ? 2 : 0,
        unpushedCommits: relPath === "api-server" ? 1 : 0,
        error: null,
      })),
    worktreeRemove: async (_args: WorktreeRemoveArgs): Promise<WorktreeRemoveResult> => {
      await delay(300);
      return { removedDir: true, warnings: [] };
    },
    // Review snapshots in the browser preview: trees are numbered copies of a tiny in-memory file
    // system, so the capture → diff → restore flow can be exercised without git.
    reviewCaptureTrees: async (cwd: string): Promise<WorkspaceTreeCapture> => {
      const repos = getMockRepos(cwd.replace(/\/+$/, "") || "/Users/demo/workspace");
      return {
        cwd,
        repos: repos.map((repo) => ({ ...captureMockTree(repo.relPath), error: null })),
        capturedAtMs: Date.now(),
      };
    },
    reviewTreeDiffFiles: async (_cwd, repoRelPath, baseTree, targetTree): Promise<TreeDiffFiles> => {
      const target = targetTree ?? captureMockTree(repoRelPath).tree ?? "empty";
      const before = mockTrees.get(baseTree);
      const after = mockTrees.get(target);
      const files: TreeDiffFile[] = [];
      if (before && after) {
        for (const [path, content] of after) {
          if (before.get(path) === content) continue;
          const lines = lineDiff(before.get(path) ?? "", content);
          files.push({
            path,
            oldPath: null,
            status: before.has(path) ? "modified" : "added",
            additions: lines.filter((line) => line.type === "add").length,
            deletions: lines.filter((line) => line.type === "del").length,
            isBinary: false,
          });
        }
        for (const path of before.keys()) {
          if (!after.has(path)) {
            files.push({ path, oldPath: null, status: "deleted", additions: 0, deletions: null, isBinary: false });
          }
        }
      }
      return { repoRelPath, baseTree, targetTree: target, files, truncated: false };
    },
    reviewTreeFileDiff: async (cwd, repoRelPath, baseTree, targetTree, filePath, oldPath) => {
      const target = targetTree ?? captureMockTree(repoRelPath).tree ?? "empty";
      if (!mockTrees.has(target)) {
        const repos = getMockRepos(cwd.replace(/\/+$/, "") || "/Users/demo/workspace");
        const repo = repos.find((r) => r.relPath === repoRelPath);
        const commit = repo?.commits.find((c) => c.hash === target);
        if (commit && repo) {
          const stat = mockBranchHistory(repo, target)
            .flatMap(c => c.files).find(f => f.path === filePath);
          const addCount = Math.max(1, Math.min(stat?.additions ?? 2, 6));
          const delCount = Math.min(stat?.deletions ?? 0, 4);
          const before =
            stat?.status === "added"
              ? null
              : [
                  `// ${oldPath ?? filePath} (${baseTree.slice(0, 7)})`,
                  ...Array.from({ length: delCount }, (_, i) => `const previousLine${i + 1} = ${i};`),
                  `export const ready = true;`,
                ].join("\n");
          const after =
            stat?.status === "deleted"
              ? null
              : [
                  `// ${filePath} (${commit.shortHash}: ${commit.subject})`,
                  ...Array.from({ length: addCount }, (_, i) => `const updatedLine${i + 1} = ${i + 1};`),
                  `export const ready = true;`,
                ].join("\n");
          return buildMockTreeFileDiff(repoRelPath, baseTree, target, filePath, oldPath ?? null, before, after);
        }
      }
      const before = mockTrees.get(baseTree)?.get(oldPath ?? filePath) ?? null;
      const after = mockTrees.get(target)?.get(filePath) ?? null;
      return buildMockTreeFileDiff(repoRelPath, baseTree, target, filePath, oldPath ?? null, before, after);
    },
    reviewRestoreTree: async (
      _cwd,
      repoRelPath,
      targetTree,
      files,
      excludedPaths,
    ): Promise<TreeRestoreResult> => {
      const safety = captureMockTree(repoRelPath).tree;
      const target = mockTrees.get(targetTree);
      if (!target) {
        return { ok: false, message: "快照已不存在", repoRelPath, safetyTree: safety, restored: [], removed: [], skipped: [] };
      }
      const current = captureMockTree(repoRelPath).tree ?? "";
      const now = mockTrees.get(current) ?? new Map<string, string>();
      const wanted = files ? new Set(files) : null;
      const excluded = new Set(excludedPaths ?? []);
      const restored: string[] = [];
      const removed: string[] = [];
      for (const [path, content] of target) {
        if (wanted && !wanted.has(path)) continue;
        if (now.get(path) === content) continue;
        mockWorktreeFiles.set(joinMockPath(repoRelPath, path), content);
        bumpMockRepoEntry(joinMockPath(repoRelPath, path));
        restored.push(path);
      }
      for (const path of now.keys()) {
        if (target.has(path) || excluded.has(path)) continue;
        if (wanted && !wanted.has(path)) continue;
        mockWorktreeFiles.delete(joinMockPath(repoRelPath, path));
        removeMockRepoEntry(joinMockPath(repoRelPath, path));
        removed.push(path);
      }
      return {
        ok: true,
        message: `已恢复 ${restored.length} 个文件，移除 ${removed.length} 个`,
        repoRelPath,
        safetyTree: safety,
        restored,
        removed,
        skipped: [],
      };
    },
    ...createMockCloudBridge(scenario),
  };
}

// --- In-memory stand-in for git trees (browser preview only) ---
const mockTrees = new Map<string, Map<string, string>>();
let mockTreeSeq = 0;
/** Working files, keyed by workspace-relative path. Seeded from the mock git entries. */
const mockWorktreeFiles = new Map<string, string>();

function joinMockPath(repoRelPath: string, path: string): string {
  return repoRelPath === "." ? path : `${repoRelPath}/${path}`;
}

function captureMockTree(repoRelPath: string): { relPath: string; head: string | null; tree: string | null; excludedPaths: string[] } {
  const prefix = repoRelPath === "." ? "" : `${repoRelPath}/`;
  const files = new Map<string, string>();
  for (const [path, content] of mockWorktreeFiles) {
    if (path.startsWith(prefix)) files.set(path.slice(prefix.length), content);
  }
  const tree = `mock-tree-${++mockTreeSeq}`;
  mockTrees.set(tree, files);
  return { relPath: repoRelPath, head: null, tree, excludedPaths: [] };
}


function bumpMockRepoEntry(_workspaceRelPath: string): void {
  // The mock git list is static; edits are visible in the diff views only.
}

function removeMockRepoEntry(_workspaceRelPath: string): void {
  // See bumpMockRepoEntry.
}

function buildMockTreeFileDiff(
  repoRelPath: string,
  baseTree: string,
  targetTree: string,
  filePath: string,
  oldPath: string | null,
  before: string | null,
  after: string | null,
): TreeFileDiff {
  const lines = lineDiff(before ?? "", after ?? "");
  const hunks: GitDiffHunk[] = lines.length
    ? [{
        header: "@@ -1,1 +1,1 @@",
        sectionHeading: "",
        oldStart: 1,
        oldCount: before === null ? 0 : 1,
        newStart: 1,
        newCount: after === null ? 0 : 1,
        lines,
      }]
    : [];
  return {
    repoRelPath,
    filePath,
    workspaceRelPath: joinMockPath(repoRelPath, filePath),
    staged: false,
    hunks,
    additions: lines.filter((line) => line.type === "add").length,
    deletions: lines.filter((line) => line.type === "del").length,
    firstChangedLine: 1,
    isBinary: false,
    isTruncated: false,
    rawSnippet: "",
    baseTree,
    targetTree,
    status: before === null ? "added" : after === null ? "deleted" : "modified",
    oldPath,
  };
}

function lineDiff(before: string, after: string): GitDiffHunk["lines"] {
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  const out: GitDiffHunk["lines"] = [];
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start += 1;
  let endOld = oldLines.length;
  let endNew = newLines.length;
  while (endOld > start && endNew > start && oldLines[endOld - 1] === newLines[endNew - 1]) {
    endOld -= 1;
    endNew -= 1;
  }
  for (let index = start; index < endOld; index += 1) {
    out.push({ type: "del", oldLine: index + 1, newLine: null, text: oldLines[index] });
  }
  for (let index = start; index < endNew; index += 1) {
    out.push({ type: "add", oldLine: null, newLine: index + 1, text: newLines[index] });
  }
  return out;
}
