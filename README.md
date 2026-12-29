<p align="center">
  <img src="src-tauri/icons/icon.png" width="84" height="84" alt="Helm">
</p>

<h1 align="center">Helm</h1>

<p align="center">
  <img src="https://img.shields.io/badge/platform-macOS%2013%2B-555?style=flat" alt="macOS 13+">
  <img src="https://img.shields.io/badge/license-GPL--3.0-blue?style=flat" alt="License: GPL-3.0">
  <img src="https://img.shields.io/badge/agents-Claude%20Code%20%7C%20Codex%20%7C%20Antigravity%20%7C%20Pi%20%7C%20OpenCode%20%7C%20Kimi%20Code-333?style=flat" alt="Supported Agents">
</p>

<p align="center">在 Mac 上管理多个编程智能体，把同一项需求涉及的仓库放在一起审阅，再分开提交。</p>

<p align="center">
  <a href="#快速开始">快速开始</a> · <a href="docs/harness-support.md">运行环境对照</a> · <a href="#如何选择开发工作台">工作台对比</a> · <a href="#数据隐私与安全">隐私与安全</a>
</p>

![Helm 工作台，左侧按项目排列会话，中间是 Codex 的修改说明，右侧列出订单与支付两个仓库的变更](docs/screenshots/01-workspace.png)

Helm 是用 Tauri、Rust 和 React 构建的 macOS 开发工作台。它调用本机的 Claude Code、Codex、Antigravity、Pi、OpenCode 或 Kimi Code，沿用各自的登录和配置。装好其中一种就能开始。

假设你让智能体排查一笔订单。它改了订单服务，也改了支付网关。提交前，你需要知道**这次改了哪些文件、哪些已经看过、哪个仓库还不能提交**。在 Helm 里，打开两个仓库的上级目录，就能对着同一段对话检查两边的改动。

> 本页截图均来自浏览器预览。项目、对话、代码改动、任务状态、额度和费用都是模拟数据。

## 快速开始

- 想先看界面，可以在源码目录用 Node.js 22.13+ 和 pnpm 10 运行以下命令。浏览器预览使用模拟数据，无需登录智能体。

  ```sh
  pnpm install --frozen-lockfile
  pnpm dev
  ```

  打开 [本机预览](http://127.0.0.1:1420)，选择一个示例会话，点击顶部 Git 图标查看改动。

- 要用自己的项目，请在 macOS 上[从源码构建](#从源码构建)并打开 Helm，选择一个 Git 仓库或包含多个仓库的文件夹。欢迎页会检测可用的命令行工具。按提示完成登录后，选择运行环境并发送第一条消息。

## 跨仓库开发与审阅

### 在同一个 Git 面板里审阅，按仓库提交

从会话打开 Git，先看「本会话」，再切到「全部」检查工作树里还有哪些改动。展开文件看行内差异，或放大面板并排查看文件列表和代码。已读进度会保留，回来时可以接着看。

下图中，订单校验和退款逻辑分属两个仓库。你可以先勾选订单仓库的文件提交，把支付网关的改动留在工作树里，等确认重试逻辑后再处理。推送前可以核对目标分支和待推送的提交。

![Git 审阅视图，左侧显示两个仓库和已读进度，右侧高亮退款请求的代码差异](docs/screenshots/02-review-multi-repo.png)

- 有可用快照时，可以按轮次回看改动，或从检查点恢复文件。撤回聊天消息不会还原工作树。
- 可以批量创建分支、预览合并，在冲突编辑器中逐块核对结果。使用 Claude Code 时，还可根据勾选的改动生成提交说明。

### 想追问一个细节，又想保留主对话的思路

在主输入框用 `/btw` 或打开「侧边聊天」，单独问一句「如果退款已成功，响应却超时了，重试会怎样？」侧边线程首次发送时可取得主会话当时的上下文，后续问答留在侧边。可以在同一运行环境内为它单独选模型。

**两边共享工作目录。** 侧边聊天也可能执行已经获准的工具。要隔离文件改动，请使用 Worktree。

![主会话保留下单和退款的修改说明，侧边聊天单独分析超时重试风险](docs/screenshots/04-side-chat.png)

### 并行开发时，给一组仓库开一个 Worktree 空间

假设前端、接口和共享库需要一起联调，其他仓库不用动。新建空间时只勾选这三个仓库，统一指定基线，也可以让共享库单独从另一条分支开始。Helm 保留仓库间的相对路径，在各仓创建同名任务分支。单仓库项目也可以直接创建空间。

创建前可以先获取远端分支，也可选择以软链接共享工作区规则和技能。移除空间前，Helm 会逐仓检查未提交的改动和未推送的提交。

![新建 Worktree 空间，从五个仓库中选择三个，共享库单独使用 origin/main](docs/screenshots/05-worktree-space.png)

## 多个智能体同时工作

### 哪些任务在等我？

「全局任务」按状态汇总所有已接入运行环境的会话。先处理需要确认的请求，再看运行中的任务、后台命令和待查看的结果。可以按项目或智能体筛选，从完成摘要打开改动清单，直接回到对应会话或审阅视图。

- 运行中后台命令的停止与实时日志查看目前依赖 Claude Code CLI 2.1.337 及以上版本；已有返回结果的命令可直接查看日志，其他环境或更早版本仅作基础展示。
- 已完成任务摘要保存在应用本地网页存储中。

### 定时消息

在输入框的「添加」菜单中选「定时发送」，或从侧边栏打开「定时消息」。选择项目、智能体和发送时间，支持单次、每天、每周和每月。可以选择本地文件、添加图片，也可以直接粘贴截图。文件按路径引用，请保留原文件。图片随计划保存在本机，删除计划会清理对应图片，已发送的会话会保留。如果到点时找不到附件，本次发送会停止，可在「运行历史」查看原因。

也可以直接告诉 Router，例如「每个工作日 9 点，让 Antigravity 在网站项目里检查昨天的提交」。可以在 Router 输入框里粘贴截图或选择文件，附件只交给最终接收的智能体。点击草稿卡片上的「查看并确认」，可以改选项目、智能体、模型和权限，或增删附件。点击「定时发送」后计划才会生效。选择「全放行」需要额外确认。

Helm 按本机时间在指定项目中新建会话，直接发送给你确认的智能体并使用其额度。发送时不会再次调用 Router。请保持 Helm 运行，错过多次只补发一次。可在「定时消息」里暂停计划或从「运行历史」打开会话。

### 可选 Router：白盒调度、本地记忆、不侵入 Worker

你可以按需启用 **Router** 来跨项目找会话、查进度、整理标题或派发任务。它的设计尽量透明、可控，也不会污染你的业务仓库：

- **白盒化操作**：当前绑定的发送目标、工具执行步骤（查找工作区、检索会话、读取进度、转交消息等）和任务状态都会直接显示在界面里。遇到查询意图或目标不明确时，Router 不会静默派发，而是给出待发提案卡片（展示目标会话、工作区和消息正文），等你确认后才发送；拟定的新标题也会先预览、勾选后再应用。
- **本地记忆，越用越顺手**：开启记忆后，Router 会把你明确表达的偏好、别名和项目事实沉淀为独立的明文 Markdown（`USER.md`、`MEMORY.md` 和 `projects/*.md`），后续在相关话题中按需带入上下文，也会按需检索过往 Router 历史，越用越贴合你的习惯和项目背景。可以在设置中随时开关、查看和直接编辑；关闭记忆不会删除已有文件，写入前还会拦截常见凭据格式。
- **Skills 与 MCP 不侵入 Worker**：调度所需的 Skill（`.agents/skills/helm-router/SKILL.md`）、专属代理定义与策略文件全部放在你指定的独立 Router 目录中，并禁止与业务项目路径重叠。调度 MCP 通过 Helm 的本机临时 Unix socket（校验当前用户与进程祖先链）运行，只对活跃的 Router 会话开放。普通会话和被派发的 Worker 目录不需要安装任何调度脚本或 MCP 配置。

Helm 在使用 Router 前自动升级可识别的旧版配置。打开「设置 → 技能 → Helm Router」可以查看待更新的技能、MCP、钩子和代理文件，点击「更新」即可提前升级。遇到缺失或自行修改的配置时，Helm 会提示文件路径并停止更新。升级保留会话和记忆。

> Router 主会话支持 **Claude Code、Codex 和 Antigravity（≥ 1.5.22）**。即时派发和定时消息可以使用 Helm 中可用的内置智能体及已启用的运行环境插件。检索未加载的原生历史正文目前覆盖 Claude Code 和已关联历史的 Codex。派发后不会主动唤醒 Router 汇报，需要点「帮我总结」或再问一句进展。近期标题整理每次最多处理 8 个会话，仅保存为 Helm 本地别名，不改写 CLI 原生标题。

![全局任务按运行中和待查看分组，右侧 Router 汇总两个项目的进度](docs/screenshots/03-task-center-router.png)

### 哪个项目消耗了最多 Token？

侧栏显示当前运行环境能提供的账户额度。「用量」可以按项目、模型或智能体拆分历史消耗，查看趋势、缓存占比和活跃时段。费用按可用的模型价格估算，缺少价格的用量会单独标记，实际账单以服务商为准。

![用量看板按项目拆分近 90 天的模拟 Token 消耗和估算费用](docs/screenshots/06-usage.png)

## 会话与运行环境

- 运行中可以排队发送消息，部分环境支持中途追问。可展开执行过程、查看子智能体进度，在右侧浏览文件或打开分屏终端。
- 可以从已有会话分叉，或在空闲时点击输入框旁的上下文圆环，按 CLI 支持情况压缩上下文。分叉会话共享原工作目录。
- 可自定义快捷键，在外观设置里调整输入框天气和像素桌宠。插件也可以[自带桌宠](docs/harness-plugins.md#输入框桌宠mascotapi-170)。

### 运行环境插件

在「设置 → 运行环境插件」选择仓库外的本地文件夹，或导入 HTTPS Git 仓库。检查来源和启动命令，确认信任后启用。插件会以本机账户权限运行。更新 Helm 时，只要插件接口兼容且握手通过，已启用的插件会继续工作。异常会显示在侧栏和设置页。

[开发和发布 CLI 插件](docs/harness-plugins.md) · [纯配置示例](examples/harness-plugins/acp-opencode/) · [独立适配器示例](examples/harness-plugins/adapter-echo/)

### 内置命令行工具

| 运行环境 | 需要的本机命令 |
| --- | --- |
| Claude Code | `claude`，可选接入 ClaudeGuard |
| Codex | `codex` |
| Antigravity | `agy` |
| Pi | `pi` 和 `pi-acp` |
| OpenCode | `opencode`，通过 `opencode acp` 连接 |
| Kimi Code | `kimi`，运行 `kimi login` 登录，Helm 通过 `kimi acp` 连接 |

Pi、OpenCode 和 Kimi Code 可以在发送第一条消息前选择模型。Kimi Code 新会话跟随本地 CLI 的默认权限，也可以在输入框中为当前会话单独选择。Pi 原生工具可能直接执行，请只在可信项目中使用。登录、历史导入、分叉、撤回、权限和额度因环境而异，详见[完整功能表与安装说明](docs/harness-support.md)。

## 如何选择开发工作台

下面按常见工作场景列出各项目侧重的方向。链接指向项目自己的说明，各工具的能力会有重叠（例如多个工具现在都支持多仓库 Worktree）。

| 你经常遇到的情况 | 可以从这里了解 |
| --- | --- |
| 主要在本机 Mac 工作，会同时切换多个 CLI（或需要给 Claude 搭配本地代理保护），希望在一个窗口里看清本会话改动、已读进度、快照回滚与冲突，并用可查看可记忆的 Router 调度任务 | **Helm** 直接复用 5 款本机 CLI 与声明式 ACP 插件，可选接入 ClaudeGuard，提供「本会话 / 全部」双视图审阅、已读进度、按轮检查点和不侵入业务仓的本地 Router。 |
| 想从电脑、浏览器或手机继续操作编程智能体，同时管理多仓库项目与 Worktree | [T3 Code](https://github.com/pingdotgg/t3code) 提供多端入口，支持多仓项目与按仓库分组的 Git 操作。 |
| 代码放在开发机或服务器上，想从多个设备管理会话，或用脚本接入工作流 | [Paseo](https://github.com/getpaseo/paseo/blob/main/public-docs/index.md) 在代码所在机器运行服务，提供桌面、移动、网页和命令行客户端。 |
| 同时推进多个单仓或多仓任务，想把终端、编辑器和浏览器标签按任务归组 | [Orca](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/model/worktrees.mdx) 用 Git Worktree（含多仓任务目录）隔离任务，并保留各自的工作界面。 |

Helm 当前面向本地 macOS 桌面。远程主机、手机接管、托管平台的 PR 和 Issue 管理，以及把 Diff 行级批注发回智能体，均未内置。

## 从源码构建

构建桌面应用需要以下环境。

- macOS 13 或更新版本，已安装 Xcode 命令行工具（`xcode-select --install`）。
- Node.js 22.13 或更新版本（外部依赖，不随应用分发）和 pnpm 10。
- Rust 稳定版工具链（`rustup`）。

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build        # 类型检查并构建前端
pnpm tauri build  # 打包 Helm.app，产物在 src-tauri/target/release/bundle/macos/
cd src-tauri && cargo test --locked
```

`pnpm tauri build` 通过 `scripts/tauri.sh` 重映射本机路径。发布前请按 [RELEASE.md](RELEASE.md) 检查产物。

首次检测会按工具能力读取版本、登录状态、模型目录和历史会话，不会发送提示词或自动登录。安装新的 CLI 后，可以在设置中重新检测。

## Claude 连接方式

- 全新安装默认使用**本机模式**，调用本机 `claude`，沿用你的终端环境和模型来源设置。
- 需要**保护模式**时，先单独安装并配置 ClaudeGuard，再在「设置 → Claude」中开启「接入 ClaudeGuard」。Helm 启动的 Claude 会话将使用本机网关，具体出口由网关规则决定。网关未运行、闸门关闭、未选出口、找不到 CLI、代理环境不完整或已暂停时，会话不会启动，也**不会静默回退到本机模式**。
- Codex、Antigravity、Pi、OpenCode 和 Kimi Code 始终使用你自己的终端环境，与 ClaudeGuard 无关，Helm 也不会为它们读取 Guard 状态。

### 环境变量

| 变量 | 作用 |
| --- | --- |
| `CLAUDE_CONFIG_DIR` | Claude 配置目录，必须是绝对路径，相对路径会在启动时被拒绝。默认 `~/.claude`。非默认目录的模型来源数据保存在该目录的 `.helm-provider` 中。 |
| `CLAUDE_GUARD_UI_PORT` | ClaudeGuard 界面端口，1–65535 的十进制数，默认 17900。无效时不会回退默认端口，也不会发出请求。 |
| `CLAUDE_GUARD_APPS_DIR` | 检测 ClaudeGuard 应用时优先搜索的目录，其后是 `~/Applications` 和 `/Applications`。 |
| `JAVA_HOME` | 查看 JDK 源码时优先使用，其次是系统的 `java_home`。 |

从 Finder 或 Dock 启动的应用不会继承终端里设置的环境变量。需要时请用终端运行打包后的可执行文件，或在系统层面设置。

## 数据、隐私与安全

- **应用数据**默认位于 `~/Library/Application Support/local.helm.desktop/`；界面偏好、审阅进度和任务摘要等保存在应用的网页存储（`~/Library/WebKit/local.helm.desktop/`）中。各 CLI 也有自己的配置与历史。
- **Claude 配置目录**默认为 `~/.claude`。模型来源功能只修改 `settings.json` 中受它管理的字段。自定义密钥会保存在模型来源配置中，启用后也会写入当前 Claude 配置。两处都应视为敏感文件。
- **Router 的专属目录**与项目目录分开，存放调度记录和可选记忆。关闭记忆不会删除已有文件。写入时会检查常见凭据格式，请勿把密钥或密码写进记忆。
- 各 CLI 按自身配置联系模型服务。用量看板可从 LiteLLM 和 models.dev 更新公开价格。启用**在线思考过程翻译**后，自动或手动展开的思考内容会发送给选定的翻译服务，可能包含代码和对话细节。系统支持时可选 Apple 本机翻译。
- 公开反馈前请移除项目路径、对话内容和凭据。漏洞报告见 [SECURITY.md](SECURITY.md)，发布检查见 [RELEASE.md](RELEASE.md)。

## 迁移、重置与卸载

- 升级时会保留已有偏好。从尚无模式开关的版本升级时，如果检测到旧偏好或模型来源数据，Helm 会沿用保护模式。
- 重置前，先在 Helm 里把模型来源恢复为官方登录（这样 Claude 的 `settings.json` 会还原），再退出 Helm 并备份应用数据目录，确认无误后再按需要移走它和对应网页存储目录，不要直接删除。各个 CLI 自己的数据不会被触及。
- 卸载时删除 `Helm.app`。应用数据目录、网页存储目录与 Router 独立目录不会自动删除，需要时手动清理。

## 常见问题

### 首次打开提示「Apple 无法验证“Helm”」

Helm 的 macOS 安装包目前使用临时签名（ad-hoc），未经 Apple 公证。确认安装包来自本仓库 Release 且已核对 `SHA256SUMS`（或由你自己从源码构建）后，可任选以下方式打开：

1. **系统设置（推荐）**：点击弹窗中的 **「完成」**（不要点「移到废纸篓」），打开 **系统设置 → 隐私与安全性**，向下滚动到「安全性」区域，点击 `"Helm"` 旁的 **「仍要打开」** 并按提示确认。另见 [Apple 官方说明](https://support.apple.com/zh-cn/102445)。
2. **终端移除隔离属性**：将 `Helm.app` 拖入「应用程序」目录后，运行：

   ```sh
   xattr -dr com.apple.quarantine /Applications/Helm.app
   ```

   如果放在其他位置，请将命令中的路径替换为实际路径。

### 其他问题

- 如果未检测到 Claude Code CLI，请确认终端里 `command -v claude` 有输出。从 Finder 启动时 PATH 来自你的登录 shell。
- 如果保护模式提示「已安装但无法连接」，请先打开 ClaudeGuard。端口被改过时需让两端使用同一个 `CLAUDE_GUARD_UI_PORT`。
- 如果 `CLAUDE_CONFIG_DIR` 是相对路径，请改为绝对路径后重新打开。

## 已知限制

仅支持 macOS。Node.js 不随应用提供。保护模式下的登录终端需要较新的 ClaudeGuard，旧版本在自定义配置目录下会提示更新。

## 语言与平台 / Language and platforms

在「设置 → 通用 → 界面语言」中选择简体中文、英语、日语或韩语。默认跟随系统，未匹配时使用简体中文。切换界面语言不会翻译对话、代码或原始日志。

Helm supports Simplified Chinese, English, Japanese and Korean. Choose a language in Settings → General, or follow the system language.

| 平台 | 状态 |
| --- | --- |
| macOS 13+，Apple 芯片（arm64） | 开发与测试覆盖的平台 |
| macOS 13+，Intel（x86_64） | 仅在持续集成中交叉编译检查（`cargo check --target x86_64-apple-darwin`），未在真机上运行或打包验证 |
| Windows、Linux | 不支持 |

启动和进程管理依赖 macOS 的 `open`、Terminal.app 和登录 shell（`-ilc`）。路径使用 `~/Library/Application Support`、`/Applications` 和 `~/Applications`。打包产物是 `.app`，签名与公证按 macOS 规则处理。

## 第三方字体

`public/fonts/` 随源码附带以下字体，均采用 SIL Open Font License 1.1，许可证文本与字体放在同一目录。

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
