<p align="center">
  <img src="src-tauri/icons/icon.png" width="84" height="84" alt="Helm">
</p>

<h1 align="center">Helm</h1>

<p align="center">
  <img src="https://img.shields.io/badge/platform-macOS%2013%2B-555?style=flat" alt="macOS 13+">
  <img src="https://img.shields.io/badge/license-GPL--3.0-blue?style=flat" alt="License: GPL-3.0">
  <img src="https://img.shields.io/badge/agents-Claude%20Code%20%7C%20Codex%20%7C%20Antigravity%20%7C%20Pi%20%7C%20OpenCode%20%7C%20Kimi%20Code-333?style=flat" alt="Supported Agents">
</p>

<p align="center">在 Mac 上并行使用多个编程智能体，在一个窗口里读代码、审阅多仓库与分支改动、跑本机脚本并分开提交。</p>

<p align="center">
  <a href="#快速开始">快速开始</a> · <a href="docs/harness-support.md">运行环境对照</a> · <a href="#定位与边界">定位与边界</a> · <a href="#数据隐私与安全">隐私与安全</a>
</p>

![Helm 主工作台，左侧以项目卡片和粒子状态组织多个智能体会话，中间是 Codex 的修改说明，右侧列出订单与支付两个仓库的变更](docs/screenshots/01-workspace.png)

Helm 是用 Tauri、Rust 和 React 构建的 macOS 开发工作台。它直接调用你本机已安装的 Claude Code、Codex、Antigravity、Pi、OpenCode 或 Kimi Code，沿用各自的终端环境、登录状态与配置，装好其中任意一款即可开始。

假设你让智能体排查一笔订单。它同时改了订单服务和支付网关。提交前，你需要**顺着调用链核对源码和依赖、看清哪些改动已经审过、给某一行留批注让智能体返工、对比目标分支差异，再把可提交的仓库先送出去**。在 Helm 里，打开单个仓库或包含多个仓库的上级目录，就能对着同一段对话完成整套闭环。

> 本页截图均来自浏览器预览。项目、对话、代码改动、分支记录、脚本输出、任务状态、额度和费用均为模拟数据。

## 快速开始

- 想先体验界面，可以在源码目录用 Node.js 22.13+ 和 pnpm 10 运行以下命令。浏览器预览使用模拟数据，无需安装或登录任何智能体：

  ```sh
  pnpm install --frozen-lockfile
  pnpm dev
  ```

  打开 [本机预览](http://127.0.0.1:1420)，即可查看示例会话、多仓 Git 审阅、分支对比、文件查看器和自动化脚本。

- 要接入自己的项目，请在 macOS 上[从源码构建](#从源码构建)（或下载 Release 安装包）并打开 Helm，选择一个 Git 仓库或包含多个仓库的文件夹。欢迎页会自动检测本机可用的命令行工具，按提示完成登录后即可开始对话。

## 跨仓库开发与审阅

### 在同一个 Git 面板里审阅、内联修改、行批注并按仓库提交

从会话打开 Git 面板，可以先看「本会话」确认智能体刚动过的文件，再切到「工作区」核对剩余未提交改动。支持统一与并排视图、词级差异高亮、展开折叠的上下文代码、行内 Git Blame，已读进度会自动保留。

下图中，订单校验和退款逻辑分属 `order-core` 与 `payment-gateway` 两个仓库。你可以直接在 Diff 中对某一行点击 `+` 写下行级批注并加入会话草稿发回智能体，也可以直接在 Diff 里内联修改代码或逐块还原（切走标签时自动缓存草稿，保存前校验工作树防止覆盖外部修改），确认无误后按仓库分别勾选提交。

![全屏多仓库 Git 审阅视图，左侧展示两个仓库和已读进度，右侧高亮退款请求的代码差异并打开行批注弹窗](docs/screenshots/02-review-multi-repo.png)

- **按轮快照与检查点恢复**：有可用快照时，可按对话轮次回看改动或从检查点恢复文件；撤回聊天消息不会自动改写工作树。
- **分支与冲突工作流**：支持批量创建分支、合并预览，以及原生三栏冲突编辑器逐块核对解决冲突。
- **AI 生成提交说明**：可根据勾选的文件改动自动生成提交说明，可在设置中选用 Claude Code、Codex 或 Antigravity 作为生成环境。

### 分支审查：双行拓扑对比、头像提交列表与流式 Diff

Git 面板内置独立的「分支审查」视图，包含「提交列表」与「基线对比」两种模式，适合在合并前或发版前集中审阅整条分支的改动：

- **双行分支图对比条**：上方为目标分支、下方为基线分支，宽屏同时展示双方最新提交卡片并支持一键复制哈希；可一键互换上下对比方向，也可把任意历史提交固定为对比基线。
- **提交列表与安全回退**：头像化提交行支持按关键词、作者筛选，提供「仅看我」与「仅未推送」快捷过滤，功能分支默认折叠主干更早提交并可按需展开。在当前签出分支上支持生成反向提交、撤销或回退，执行前复检签出状态并提示已推送影响。
- **流式多文件 Diff**：按基线与目标树流式加载文件差异，支持拖拽缩放或折叠左侧文件栏、过滤文件、统一/并排切换、按文件标记已读以及复制原始 Diff。

![新版分支审查视图，顶部为双行分支拓扑对比条与双方最新提交卡片，左侧列出变更文件，右侧为流式多文件 Diff 列表](docs/screenshots/03-branch-review.png)

### 深度文件查看与源码编辑：不止于只读预览

审阅智能体改动时，经常需要跳进上下游代码或三方库源码核对实现，顺手改一两行。Helm 的文件查看器在不启动重型 LSP 的前提下，把读代码、查依赖和轻量编辑整合进了右侧工作台：

- **语义级代码跳转与查找用法（`Cmd+Click`）**：在文件查看器和 Git Diff 中都可以直接跳转定义或查找引用。对 Java/Kotlin 具备包与导入作用域、继承关系与方法重载参数解析，同时支持 TypeScript/JavaScript、Rust、Python 与 Go。
- **跨生态外部依赖源码直达**：支持通过 `Cmd+Click` 或 `Cmd+P` 快速打开搜索并浏览 **JVM（Maven/Gradle 源码 JAR、JDK 源码，缺失源码时自动反编译 `.class`）、Rust Cargo crate、Node `node_modules`、Python venv/stdlib、Go mod 与 GOROOT** 中的依赖文件。
- **源码内联编辑与行槽 Git 单块还原**：内置语法高亮、粘性作用域、符号出现高亮、局部重命名、查找替换、概览标尺和行内 Git Blame；左侧行槽实时标记 Git 新增/修改/删除区段，点击即可原地弹出词级对比卡片并一键「还原此块」。
- **多格式富预览与快速打开**：目录树带 Git 状态着色与测试目录/文件区分；`Cmd+P` 支持文件名模糊搜索、`:行号:列号` 精确定位、工作区全文搜索和外部依赖搜索；支持 Markdown（含 Mermaid 流程图与表格）、HTML、SVG、CSV/TSV 表格以及图片、视频、音频和 PDF 预览，选中代码片段可直接引用回会话。

![全屏文件查看器，顶部同时打开本地 TypeScript 源码、Maven JAR 与 Rust Cargo 外部依赖标签，主编辑区高亮符号并展开行槽 Git 变更预览与单块还原弹窗](docs/screenshots/04-file-viewer.png)

### 侧边聊天 `/btw`：随时追问细节，不打断主线思路

在主输入框使用 `/btw` 或在右侧打开「侧边聊天」，可以就某个边界问题单独开分支追问（例如「如果退款已成功但响应超时，重试会怎样？」）。侧边线程首次发送时会继承主会话当时的上下文快照，后续问答留在侧边，支持同一运行环境内单独选择模型与思考强度、附带图片或文件、继承或调整权限，以及运行中排队与中途插话。

**主会话与侧边聊天共享工作目录。** 侧边聊天仍可能执行已获授权的工具；需要隔离文件改动时，请使用 Worktree 空间。

![主会话保留下单和退款的修改说明，右侧侧边聊天单独分析超时重试风险，底部可独立配置权限与模型](docs/screenshots/06-side-chat.png)

### 并行开发时，给一组仓库开一个 Worktree 空间

同时推进多条需求时，可以为单仓或多仓项目创建独立的 Worktree 空间。在多仓库项目里只需勾选本次联调涉及的仓库，统一指定基线或为单个仓库覆盖基线分支（例如共享库单独基于 `main`），Helm 会保持仓库间的相对路径并在各仓创建同名任务分支。

创建前可先 fetch 远端分支，也支持以软链接共享工作区根目录的规则与技能文件（如 `.agents/skills`、`AGENTS.md`）。移除空间前，Helm 会逐仓检查未提交的改动和未推送的提交。

![新建 Worktree 空间对话框，从五个仓库中选择三个，为 shared-lib 单独覆盖基线并勾选软链接共享工作区规则与技能](docs/screenshots/07-worktree-space.png)

## 自动化脚本与定时消息

### 自动化脚本：沉淀常用命令，带参数、日志与信任门禁

在侧边栏「自动化」中，可以把构建、测试、打包、发布检查、缓存清理等常用命令保存为一键脚本卡片，按「项目本地」「项目共享（仓库内 `.helm/automations/`）」「全局」分类管理，支持拖拽排序、模板预设与抽屉编辑。

- **参数、实时日志与产物**：支持定义文本、下拉选择和布尔开关参数（自动以 `$HELM_PARAM_*` 传入命令），运行时实时渲染彩色 ANSI 日志、记录耗时并支持随时停止，完成后保留运行历史并可直接定位或打开构建产物。
- **信任门禁与智能体协作**：可在设置中为 Claude Code、Codex、Antigravity、Kimi Code、Pi、OpenCode 安装内置自动化技能，在对话里直接让智能体帮你起草或维护脚本。由仓库共享配置带入或由智能体新建、修改的脚本会自动进入待审阅状态，经内容哈希校验并由你显式信任后才会运行。

![自动化脚本中心，左侧按全局与项目分组展示脚本及待审阅标记，右侧展示打包桌面应用的命令、参数开关、彩色 ANSI 输出日志、产物路径与运行记录](docs/screenshots/05-automations.png)

### 定时消息：按计划自动触发任务

从侧边栏「定时消息」、输入框「添加」菜单或直接对 Router 下达指令，可以按单次、每天、每周或每月定时发送提示词，既可在指定项目新建会话，也可定向发送到当前已有会话。

- 支持附加本地文件与图片（截图随计划保存在本机，到点发送前会校验附件可用性），可在「运行历史」查看每次执行状态、等待原因并一键打开对应会话。
- 目标会话的权限模式若发生变更，到点前会要求重新确认权限后再发送；选择「全放行」同样需要额外确认。
- 可在设置中单独开启「有定时任务时防止系统休眠」，防止合盖之外的空闲休眠错过触发时间（Helm 需保持运行，错过多次只补发一次）。

## 多个智能体同时工作

### 全局任务中心与白盒 Router

「全局任务」按等待确认、运行中、后台命令和待查看汇总所有运行环境的会话，可按项目或智能体筛选，直接追加消息、停止任务或从完成摘要跳回会话与审阅视图。

按需启用 **Router** 后，可以跨项目检索会话、汇总进度、整理标题或派发即时与定时任务。它的设计尽量透明、可控，且不侵入业务仓库：

- **白盒化操作**：当前绑定目标、工具步骤和执行状态直接展示在界面中；派发任务或创建定时消息时会先给出可检查的提案卡片（如右图中的定时消息草稿），经你查看确认后才会发送或生效；批量整理近期标题也会先预览勾选，仅保存为 Helm 本地别名。
- **本地明文记忆**：开启记忆后，Router 会将明确表达的偏好、别名和项目事实沉淀为独立的 Markdown 文件（`USER.md`、`MEMORY.md` 与 `projects/*.md`），写入前自动拦截常见凭据格式，可随时在设置中开关、查看和编辑。
- **不侵入业务仓库**：调度所需的 Skill、代理定义与策略文件全部放在独立的 Router 目录中（禁止与业务项目路径重叠），调度 MCP 仅通过本机临时 Unix socket 向当前活跃的 Router 会话开放。

> Router 主会话支持 **Claude Code、Codex 和 Antigravity（≥ 1.5.22）**；即时派发与定时消息可使用 Helm 中所有内置智能体及已启用的外部插件。

![全局任务中心与 Router 分栏视图，左侧分组展示运行中与待查看任务，右侧 Router 汇总两个项目进度并生成待确认的定时消息草稿卡片](docs/screenshots/08-task-center-router.png)

### 用量看板与额度监控

侧栏左下角显示当前运行环境上报的账户剩余额度与重置倒计时。「用量」看板按项目、模型、智能体或 Token 类型拆分历史消耗，展示日/周趋势、缓存命中占比、估算费用、年度活动热力图与活跃时段。费用按可用的公开模型价格估算，缺少价格的用量会单独标出，实际账单以服务商为准。

![用量看板按项目拆分近 90 天的模拟 Token 消耗、估算费用、缓存占比、趋势曲线与活动热力图](docs/screenshots/09-usage.png)

## 界面、会话与运行环境

- **侧栏与外观**：侧栏提供「按项目分组 / 平铺列表 / 项目卡片」三种布局，项目卡片支持自定义头像、拖拽排序与粒子化的运行/未读状态指示；支持原生 macOS 液态玻璃（Liquid Glass）外观、连续圆角、浅色/深色主题、自定义快捷键、输入框天气与像素桌宠（插件也可[自带桌宠](docs/harness-plugins.md#输入框桌宠mascotapi-170)）。
- **会话体验与系统防休眠**：运行中可排队发送消息（队列支持持久化与异常恢复），部分环境支持中途插话；对话内容支持渲染 Mermaid 图表；可随时分叉会话、点击上下文圆环按 CLI 能力压缩上下文，或在右侧打开带撤销和选区编辑的分屏终端。设置中可独立开启「运行任务时防止系统休眠」与「有定时任务时防止系统休眠」。
- **内置更新检测**：在设置中可检测各内置 CLI 及 Helm 应用本身的新版本，并查看更新说明。

### 内置命令行工具

Helm 直接复用以下 6 款本机命令行工具及其各自的终端环境、登录状态与配置：

| 运行环境 | 需要的本机命令 |
| --- | --- |
| Claude Code | `claude` |
| Codex | `codex` |
| Antigravity | `agy` |
| Pi | `pi` 和 `pi-acp` |
| OpenCode | `opencode`（通过 `opencode acp` 连接） |
| Kimi Code | `kimi`（运行 `kimi login` 登录，通过 `kimi acp` 连接） |

Pi、OpenCode 和 Kimi Code 可在发送第一条消息前选择模型。Kimi Code 新会话跟随本地 CLI 的默认权限，也可在输入框中为当前会话单独切换。Pi 原生工具可能直接执行，请只在可信项目中使用。各环境在登录、历史导入、分叉、撤回、权限、上下文压缩与额度上的详细差异，见[完整功能对照与安装说明](docs/harness-support.md)。

### 运行环境插件

在「设置 → 运行环境插件」中选择仓库外的本地目录或导入 HTTPS Git 仓库，核对来源与启动命令并确认信任后即可启用。插件以本机账户权限运行；升级 Helm 时，只要协议版本兼容且握手通过即可继续使用。

[开发和发布 CLI 插件](docs/harness-plugins.md) · [纯配置示例](examples/harness-plugins/acp-opencode/) · [独立适配器示例](examples/harness-plugins/adapter-echo/)

## 定位与边界

Helm 聚焦于**本机 macOS 桌面单窗口开发协同**：如果你日常在 Mac 上同时使用多款编程 CLI，经常处理多仓库或跨分支改动，希望在同一个界面里完成对话、深度看代码与依赖、行级审阅微调、分支对比和本机脚本自动化，Helm 就是围绕这条工作流设计的。

以下能力**当前未内置**，选择前可以提前了解：

- **仅限本地 macOS 桌面**：不提供远程开发机守护进程、网页版或手机端接管。
- **不内置代码托管平台协作**：不管理 GitHub / GitLab 的 PR、Issue、评论流或云端 CI 看板。
- **不是重型全功能 IDE**：不运行完整 LSP、语言构建系统或断点调试器；复杂跨模块重构和断点调试仍建议切回主 IDE。

## 从源码构建

构建桌面应用需要以下环境：

- macOS 13 或更新版本，已安装 Xcode 命令行工具（`xcode-select --install`）。
- Node.js 22.13 或更新版本（外部依赖，不随应用分发）与 pnpm 10。
- Rust 稳定版工具链（`rustup`）。

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build        # 类型检查并构建前端
pnpm tauri build  # 打包 Helm.app，产物在 src-tauri/target/release/bundle/macos/
cd src-tauri && cargo test --locked
```

`pnpm tauri build` 会通过 `scripts/tauri.sh` 重映射本机路径。发布前请按 [RELEASE.md](RELEASE.md) 检查产物。

首次检测会按工具能力读取版本、登录状态、模型目录和历史会话，不会发送提示词或自动登录。后续安装新的 CLI 后，可在设置中重新检测。

### 环境变量

| 变量 | 作用 |
| --- | --- |
| `CLAUDE_CONFIG_DIR` | Claude 配置目录，必须是绝对路径，相对路径会在启动时被拒绝。默认 `~/.claude`。非默认目录的模型来源数据保存在该目录的 `.helm-provider` 中。 |
| `JAVA_HOME` | 查看 JDK 源码时优先使用，未设置时回退到系统的 `java_home`。 |

从 Finder 或 Dock 启动的应用不会继承终端里的临时环境变量。需要时请通过终端启动打包后的可执行文件，或在登录 shell / 系统层面配置。

## 数据、隐私与安全

- **应用数据**默认位于 `~/Library/Application Support/local.helm.desktop/`（含自动化脚本、运行记录等）；界面偏好、审阅进度、定时消息和任务摘要等保存在应用的网页存储（`~/Library/WebKit/local.helm.desktop/`）中。各 CLI 各自维护自身的配置与历史。
- **Claude 配置目录**默认为 `~/.claude`。模型来源功能只修改 `settings.json` 中受其管理的字段；自定义密钥保存在模型来源配置中并在启用时写入当前 Claude 配置，两处均应视为敏感文件。
- **Router 的专属目录**与业务项目目录隔离，存放调度记录与可选记忆。关闭记忆不会删除已有文件，写入前会检查常见凭据格式，请勿将密钥或密码写入记忆。
- 各 CLI 按自身配置连接对应的模型服务。用量看板可按需从 LiteLLM 和 models.dev 更新公开价格。启用**在线思考过程翻译**后，展开的思考内容会发往选定的翻译服务（可能包含代码与对话细节）；系统支持时可选用 Apple 本机翻译。
- 公开反馈问题前请先移除本地项目路径、对话内容与凭据。安全漏洞报告见 [SECURITY.md](SECURITY.md)，发布前隐私与合规检查见 [RELEASE.md](RELEASE.md)。

## 迁移、重置与卸载

- 升级 Helm 会保留已有偏好、审阅进度与自动化脚本。
- 需要重置配置时，建议先在 Helm 中将模型来源恢复为官方登录（还原 Claude 的 `settings.json`），退出 Helm 并备份应用数据目录，确认无误后再按需要移走应用数据目录和对应网页存储目录。各 CLI 自身的数据不会被触及。
- 卸载时直接删除 `Helm.app`。应用数据目录、网页存储目录和 Router 独立目录不会自动清理，需要时手动删除即可。

## 常见问题

### 首次打开提示「Apple 无法验证“Helm”」

Helm 的 macOS 安装包目前使用临时签名（ad-hoc），未经 Apple 公证。确认安装包来自本仓库 Release 且已核对 `SHA256SUMS`（或由你自己从源码构建）后，可任选以下方式打开：

1. **系统设置（推荐）**：点击弹窗中的 **「完成」**（不要点「移到废纸篓」），打开 **系统设置 → 隐私与安全性**，向下滚动到「安全性」区域，点击 `"Helm"` 旁的 **「仍要打开」** 并按提示确认。另见 [Apple 官方说明](https://support.apple.com/zh-cn/102445)。
2. **终端移除隔离属性**：将 `Helm.app` 拖入「应用程序」目录后，运行：

   ```sh
   xattr -dr com.apple.quarantine /Applications/Helm.app
   ```

   如果放在其他位置，请将路径替换为实际路径。

### 其他问题

- 如果未检测到某个 CLI（例如 `claude`），请先在终端确认 `command -v claude` 有输出。从 Finder 启动时，Helm 会读取你的登录 shell `PATH`。
- 如果 `CLAUDE_CONFIG_DIR` 设置为相对路径，请改为绝对路径后重新打开。

## 已知限制

仅支持 macOS 13+，Node.js 不随应用分发。

## 语言与平台 / Language and platforms

在「设置 → 通用 → 界面语言」中选择简体中文、英语、日语或韩语。默认跟随系统，未匹配时使用简体中文。切换界面语言不会翻译对话、代码或原始日志。

Helm supports Simplified Chinese, English, Japanese and Korean. Choose a language in Settings → General, or follow the system language.

| 平台 | 状态 |
| --- | --- |
| macOS 13+，Apple 芯片（arm64） | 开发与测试覆盖的平台 |
| macOS 13+，Intel（x86_64） | 仅在持续集成中交叉编译检查（`cargo check --target x86_64-apple-darwin`），未在真机上运行或打包验证 |
| Windows、Linux | 不支持 |

启动与进程管理依赖 macOS 的 `open`、Terminal.app 和登录 shell（`-ilc`），路径使用 `~/Library/Application Support`、`/Applications` 与 `~/Applications`。打包产物为 `.app`，签名与公证按 macOS 规则处理。

## 第三方字体

`public/fonts/` 随源码附带以下字体，均采用 SIL Open Font License 1.1，许可证文本与字体位于同一目录。

| 字体 | 许可证文件 |
| --- | --- |
| Fira Code | `fira-code-LICENSE.txt` |
| Geist | `geist-LICENSE.txt` |
| IBM Plex Mono | `ibm-plex-mono-LICENSE.txt` |
| Inter | `inter-LICENSE.txt` |
| JetBrains Mono | `jetbrains-mono-LICENSE.txt` |

npm 与 Cargo 依赖的许可证需在发布前另行核对，见 [RELEASE.md](RELEASE.md)。

## 许可证

本项目采用 [GNU General Public License v3.0](LICENSE)（GPL-3.0）开源许可。`public/fonts/` 中的第三方字体继续遵循各自的 SIL Open Font License 1.1。
