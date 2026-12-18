<p align="center">
  <img src="src-tauri/icons/icon.png" width="84" height="84" alt="Helm">
</p>

<h1 align="center">Helm</h1>

<p align="center">
  <img src="https://img.shields.io/badge/platform-macOS%2013%2B-555?style=flat" alt="macOS 13+">
  <img src="https://img.shields.io/badge/license-GPL--3.0-blue?style=flat" alt="License: GPL-3.0">
  <img src="https://img.shields.io/badge/agents-Claude%20Code%20%7C%20Codex%20%7C%20Antigravity%20%7C%20Pi%20%7C%20OpenCode-333?style=flat" alt="Supported Agents">
</p>

<p align="center">macOS 桌面端多智能体会话管理工作台，支持 Claude Code、Codex、Antigravity、Pi 和 OpenCode。</p>

<p align="center">
  <img src="docs/screenshots/01-workspace-welcome.png" alt="Helm 主界面" width="100%">
</p>

## 项目介绍

Helm 是面向 macOS 的 AI 开发工作台（基于 Tauri 与 Rust 构建），调用本机的命令行工具和适配器，在一个窗口中管理多项目、多仓库和多智能体会话。

Helm 不做重型的智能体协作编排框架（不向业务仓库写入侵入式的调度 Skills 或回调脚本），而是专注于**多智能体会话管理**，重点解决多 Git 仓库并行开发中的隔离、审阅与全局调度问题。

### 多仓库关联 Worktree 空间

面向包含多个相互依赖 Git 仓库的工作区（如后端微服务、共享库与前端仓库共存于同一父目录），Helm 提供了组合式 Worktree 空间：

- **按需组合多仓库**：自动发现工作区下的全部 Git 仓库，可自由勾选参与本次任务的子仓库，在隔离目录下保持原有相对路径结构并统一创建任务分支，便于跨仓联调。
- **自主选择基线分支**：支持为整个空间自主选择统一基线分支，也支持针对单个仓库单独覆写基线分支；创建前可选自动 `fetch` 远程，失败时自动使用本地缓存继续。
- **规则与技能软链接共享**：可勾选将工作区根目录的 `AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`.agents`、`.claude` 以软链接挂载进空间，避免重复拷贝。
- **安全清理**：移除空间前逐仓检查未提交改动与未推送提交。

<p align="center">
  <img src="docs/screenshots/05-worktree-space.png" alt="新建多仓库 Worktree 空间" width="100%">
</p>

### 多仓库 Review 与提交

当单个会话同时修改多个 Git 仓库时，可在同一个 Review 面板内完成审阅与提交：

- **多仓库同屏展示**：同一视图平铺展示全部子仓库的变更文件、未跟踪文件与 `clean` 状态，支持逐仓拉取与推送。
- **双视角审阅与快照回滚**：支持在「本会话」与「全部」改动间切换，按轮次记录工作树快照，支持检查点回滚、文件级已读进度追踪、词级差异高亮与测试文件识别。
- **分仓勾选提交与 AI 提交说明**：底部提交区可在多个有改动的仓库间切换，支持按文件勾选提交或提交并推送，并支持基于已选改动自动生成提交说明。

<p align="center">
  <img src="docs/screenshots/02-review-multi-repo.png" alt="多仓库改动 Review 与分仓提交" width="100%">
</p>

### 全局任务中心与独立工作区 Router

- **全局任务中心**：按 `待处理`、`运行中`、`异常`、`待查看`、`待发送`、`后台命令`、`已完成` 分类汇总全部项目与 Agent 的会话，支持按项目和 Agent 筛选；已完成任务保留结构化完成摘要与跨仓库改动文件清单，可直接跳转源码或打开本轮 Review。
- **独立工作区 Router（不影响 Worker）**：任务中心底部内嵌 Router 主会话，运行在用户自选的独立文件夹内，禁止与业务项目、Git 仓库、Worktree 或全局配置目录重叠。调度配置仅保存在该独立工作区，普通 Worker 会话不注入任何调度提示词、角色约束或回调脚本。Router 可跨项目检索历史会话、查看任务进度并向明确目标派单，原始结果卡片由 Helm 自动更新，仅在用户主动要求时才调用模型生成总结。
- **Router 记忆模式**：支持开启记忆模式，参照 Hermes 的记忆结构，在 Router 独立工作区内分层保存用户偏好、全局记忆与按项目隔离的项目记忆；可在设置中随时查看、编辑或关闭（关闭不删除文件），并自动拦截密钥、令牌和密码写入。

<p align="center">
  <img src="docs/screenshots/03-task-center-router.png" alt="全局任务中心与 Router 面板" width="100%">
</p>

<p align="center">
  <img src="docs/screenshots/04-task-summary-diff.png" alt="任务完成摘要与改动文件清单" width="100%">
</p>

### 其他功能

- 支持运行中插队追问、消息排队、按轮次会话分叉以及不影响主对话的侧边快问（`/btw`）。
- 内置文件浏览与交互式终端分屏工作台，支持自定义快捷键与输入框氛围天气动效。
- 输入框上沿的像素桌宠随天气换装，切换运行环境时换班，可在「设置 → 外观」关闭；插件可以[自带桌宠](docs/harness-plugins.md#输入框桌宠mascotapi-170)。

## 运行环境插件

在「设置 → 运行环境插件」选择仓库外的本地文件夹，或导入 HTTPS Git 仓库。检查来源和启动命令，确认信任后启用。插件会以本机账户权限运行。更新 Helm 时，只要插件接口兼容且握手通过，已启用的插件会继续工作。异常会显示在侧栏和设置页。

[开发和发布 CLI 插件](docs/harness-plugins.md) · [纯配置示例](examples/harness-plugins/acp-opencode/) · [独立适配器示例](examples/harness-plugins/adapter-echo/)

## 运行环境功能对照

[查看五个运行环境的完整功能表](docs/harness-support.md)，包括接入、消息、分叉、侧边会话、模型与额度、工具权限、任务中心和 Git。

- 在空闲会话中点击输入框旁的上下文圆环，选择「压缩上下文」。可用性取决于 CLI 支持情况，操作保留当前草稿和附件。
- 侧边会话默认跟随主模型，可在输入框下方独立选择同一环境中的模型与思考强度。Claude 侧边会话的思考强度在首次发送时确定。
- Codex 可在已完成的回复下方分叉。支持撤回时，在提问旁点「撤回」会移除该轮及后续历史，并把原提问放回输入框。工作树文件保持不变。
- Pi 需要本机同时安装 `pi` 和 `pi-acp`，OpenCode 使用 `opencode acp`。首次连接后，模型选项会出现在设置中。工具权限由对应 CLI 管理，Pi 原生工具可能直接执行，请在可信目录中使用。

## 开源项目对比

下表基于各项目当前源码（截至 2026-12）对比主要功能支持情况：

| 功能支持情况 | Helm | T3 Code | Paseo | Orca |
| --- | --- | --- | --- | --- |
| 支持的主流 Agent | Claude Code、Codex、Antigravity、Pi、OpenCode | Claude Code、Codex、Antigravity、OpenCode 等（支持 ACP） | Claude Code、Codex、Antigravity、Copilot、OpenCode、Pi 等 | 任意终端 CLI Agent（30+ 预设） |
| 多 Git 仓库关联 Worktree | 支持 | 支持 | 不支持（单仓库） | 不支持（单仓库） |
| Worktree 自主选择基线分支 | 支持（支持单仓覆写） | 支持（统一基线） | 支持（单仓库） | 支持（单仓库） |
| 多仓库同屏聚合 Review | 支持 | 不支持（逐仓切换） | 不支持（单仓库） | 不支持（单仓库） |
| 分仓库勾选文件提交与推送 | 支持 | 支持（逐仓操作） | 不支持 | 不支持（单仓库） |
| AI 生成提交信息 | 支持 | 支持 | 支持 | 支持 |
| 按轮次改动快照与回滚 | 支持 | 支持 | 支持（依 Agent 而定） | 不支持（仅会话回退） |
| 本地 Review 文件级已读进度 | 支持 | 不支持（仅 PR 页面） | 不支持 | 不支持（仅 PR 页面） |
| Diff 行级批注回传 Agent | 不支持 | 支持 | 不支持 | 支持 |
| 是否支持 Router 会话管理 | 支持 | 不支持 | 不支持 | 不支持 |
| Router 记忆模式 | 支持 | 不支持 | 不支持 | 不支持 |
| 全局任务中心（状态与完成摘要） | 支持 | 部分支持 | 部分支持 | 支持 |
| 内置终端与文件浏览 | 支持 | 支持 | 支持 | 支持 |
| PR / Issue 托管平台集成 | 不支持 | 支持 | 支持 | 支持 |
| 远程能力（移动端操作） | 不支持 | 支持 | 支持 | 支持 |
| 跨平台桌面支持 | 仅 macOS | 支持 | 支持 | 支持 |

**当前不足说明**：Helm 目前仅支持 macOS 本地桌面使用，不支持远程主机或移动端操作，不支持在 Diff 中写行级批注直接回传 Agent，也未内置 GitHub / GitLab / Linear 等 PR 与 Issue 平台集成。

## 从源码构建

前置条件：

- macOS 13 或更新版本，已安装 Xcode 命令行工具（`xcode-select --install`）。
- Node.js 22.13 或更新版本（外部依赖，不随应用分发）和 pnpm 10。
- Rust 稳定版工具链（`rustup`）。

```sh
pnpm install --frozen-lockfile
pnpm dev          # 浏览器预览，使用模拟数据，地址 http://127.0.0.1:1420
pnpm typecheck
pnpm test
pnpm build        # 类型检查并构建前端
pnpm tauri build  # 打包 Helm.app，产物在 src-tauri/target/release/bundle/macos/
cd src-tauri && cargo test --offline --locked
```

`pnpm tauri build` 通过 `scripts/tauri.sh` 重映射本机路径；发布前请按 [RELEASE.md](RELEASE.md) 检查产物。

## 首次使用

1. 打开 Helm，选择工作区：单个 Git 仓库，或包含多个仓库的文件夹。
2. 欢迎页会检测本机已安装的 `claude`、`codex`、`agy`、`pi` 与 `pi-acp`、`opencode`。只安装了一种时自动选用，多种可用时可以在欢迎页改选。未安装的运行环境会提示命令名，安装后点“重新检测”。
3. 检测会按各工具支持情况读取版本、登录状态、模型目录和历史会话，不会发送提示词，也不会替你登录。需要登录时按界面提示在终端里完成。

## 支持 Claude 保护模式

### 本机模式与保护模式

- **本机模式**（全新安装的默认）：直接使用本机 `claude` 和你的终端环境、模型来源设置。
- **保护模式**：在设置 → Claude 中开启“接入 ClaudeGuard”后，Claude 流量必须经过本机的 ClaudeGuard 网关（另一个独立应用，见其仓库）。网关未运行、闸门关闭、未选出口、找不到 CLI、代理环境不完整或已暂停时，会话不会启动，也**不会静默回退到本机模式**。
- Codex、Antigravity、Pi 和 OpenCode 始终使用你自己的终端环境，与 ClaudeGuard 无关，Helm 也不会为它们读取 Guard 状态。

### 可选的应用与命令行工具

Helm 不要求安装全部组件：只装其中一种命令行工具即可使用。ClaudeGuard 只在保护模式下需要；Helm 与 ClaudeGuard 彼此独立发布、独立升级。

### 环境变量

| 变量 | 作用 |
| --- | --- |
| `CLAUDE_CONFIG_DIR` | Claude 配置目录，必须是绝对路径，相对路径会在启动时被拒绝；默认 `~/.claude`。非默认目录的模型来源数据保存在该目录的 `.helm-provider` 中。 |
| `CLAUDE_GUARD_UI_PORT` | ClaudeGuard 界面端口，1–65535 的十进制数，默认 17900；无效时不会回退默认端口，也不会发出请求。 |
| `CLAUDE_GUARD_APPS_DIR` | 检测 ClaudeGuard 应用时优先搜索的目录，其后是 `~/Applications` 和 `/Applications`。 |
| `JAVA_HOME` | 查看 JDK 源码时优先使用，其次是系统的 `java_home`。 |

从 Finder 或 Dock 启动的应用不会继承终端里设置的环境变量；需要时请用终端运行打包后的可执行文件，或在系统层面设置。

## 数据、隐私与安全

- **应用数据**：`~/Library/Application Support/local.claudehelm.desktop/`（保护模式开关、Router 工作区登记、模型来源配置等）；界面偏好保存在应用的网页存储中。
- **Router 独立目录与记忆数据**：保存在你主动选择的 Router 专属目录中（含局部配置与记忆文件，记忆目录权限 0700、文件权限 0600）；该目录与所有业务项目物理隔离，且写入前会拦截密钥、令牌和密码。
- **Claude 配置与历史**：会话历史与设置读取自 Claude 配置目录（默认 `~/.claude`）；写入 `settings.json` 的只有“模型来源”功能，且仅改动它管理的字段。
- **无遥测与敏感凭据保护**：Helm 自身不上传数据、不含遥测。运行环境的命令行工具会按各自规则联系模型服务；保护模式下 Claude 流量只经本机 ClaudeGuard。模型来源的密钥保存在应用数据目录的私有文件中（权限 0600），启用后还会写入当前 Claude 配置目录的 `settings.json`；Helm 不会把它放进日志和界面响应，但请把这两处都视为敏感文件。
- **漏洞报告与发布检查**：安全漏洞报告方式见 [SECURITY.md](SECURITY.md)，发布前检查清单见 [RELEASE.md](RELEASE.md)。

## 迁移、重置与卸载

- **升级**：覆盖安装即可，已有偏好会保留；已存在的 Helm 偏好或模型来源数据会让保护模式保持开启，全新安装才默认本机模式。
- **重置**：先在 Helm 里把模型来源恢复为官方登录（这样 Claude 的 `settings.json` 会还原），再退出 Helm 并备份应用数据目录，确认无误后再按需要移走它，不要直接删除。各个 CLI 自己的数据不会被触及。
- **卸载**：删除 `Helm.app`。应用数据目录与 Router 独立目录不会自动删除，需要时手动清理。

## 常见问题

- **提示“未检测到 Claude Code CLI”**：确认终端里 `which claude` 有输出；从 Finder 启动时 PATH 来自你的登录 shell。
- **保护模式提示“已安装但无法连接”**：先打开 ClaudeGuard；端口被改过时需让两端使用同一个 `CLAUDE_GUARD_UI_PORT`。
- **提示 `CLAUDE_CONFIG_DIR` 必须是绝对路径**：修正该变量后重新打开。

## 已知限制

仅支持 macOS；Node.js 不随应用提供；保护模式下的登录终端需要较新的 ClaudeGuard，旧版本在自定义配置目录下会提示更新。

## 语言与平台 / Language and platforms

界面以中文为主。当 macOS 网页视图的语言是英文（`en`、`en-*`）时，首次使用相关的内容会显示英文：欢迎问候、运行环境选择与检测状态、“找不到命令行工具”和 Claude 保护模式不可用的提示、相对时间与数字格式；其余界面仍是中文，这不是完整翻译。其他语言一律显示中文，不会自动修改任何偏好设置。

When the macOS web view language is English, the first-use surfaces show English: the welcome greeting, the runtime chooser and its detection status, "CLI not found" and Claude protected-mode messages, relative times and number formats. The rest of the interface remains Chinese; this is not a full translation. Other languages show Chinese, and no preference is changed automatically.

| 平台 | 状态 |
| --- | --- |
| macOS 13+，Apple 芯片（arm64） | 开发与测试覆盖的平台 |
| macOS 13+，Intel（x86_64） | 仅在持续集成中交叉编译检查（`cargo check --target x86_64-apple-darwin`），未在真机上运行或打包验证 |
| Windows、Linux | 不支持 |

支持范围外的主要差异：启动和进程管理依赖 macOS 的 `open`、Terminal.app 和登录 shell（`-ilc`）；路径使用 `~/Library/Application Support`、`/Applications` 和 `~/Applications`；自动写入的 shell 配置只覆盖 zsh；打包产物是 `.app`，签名与公证按 macOS 规则处理。

## 第三方字体

`public/fonts/` 随源码附带以下字体，均采用 SIL Open Font License 1.1，许可证文本与字体放在同一目录：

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
