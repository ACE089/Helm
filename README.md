# Helm

Helm 是 macOS 桌面端的 AI 开发工作台：在一个窗口里使用 Claude Code、Codex 和 Antigravity，查看改动、提交、管理多仓库工作区。它不托管模型，也不替你登录；各运行环境使用你本机已安装、已登录的命令行工具。

本仓库目前没有许可证文件，授权方式由所有者选定后才会添加（见 [RELEASE.md](RELEASE.md)）。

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
2. 欢迎页会检测本机已安装的 `claude`、`codex`、`agy`。只安装了一种时自动选用；未装 Claude 而装了多种时暂选 Codex 或 Antigravity，你可以随时在欢迎页改选，选择后才会保存。未安装的运行环境会提示命令名，安装后点“重新检测”。
3. 检测会读取各命令行工具的版本、登录状态、模型目录和历史会话，不会发送提示词，也不会替你登录。需要登录时按界面提示在终端里完成。

### Claude：本机模式与保护模式

- **本机模式**（全新安装的默认）：直接使用本机 `claude` 和你的终端环境、模型来源设置。
- **保护模式**：设置 → Claude 中开启“接入 ClaudeGuard”后，Claude 流量必须经过本机的 ClaudeGuard 网关（另一个独立应用，见其仓库）。网关未运行、闸门关闭、未选出口、找不到 CLI、代理环境不完整或已暂停时，会话不会启动，也**不会静默回退到本机模式**。
- Codex 和 Antigravity 始终使用你自己的终端环境，与 ClaudeGuard 无关，Helm 也不会为它们读取 Guard 状态。

## 可选的应用与命令行工具

Helm 不要求安装全部组件：只装其中一种命令行工具即可使用。ClaudeGuard 只在保护模式下需要；Helm 与 ClaudeGuard 彼此独立发布、独立升级。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `CLAUDE_CONFIG_DIR` | Claude 配置目录，必须是绝对路径，相对路径会在启动时被拒绝；默认 `~/.claude`。非默认目录的模型来源数据保存在该目录的 `.helm-provider` 中。 |
| `CLAUDE_GUARD_UI_PORT` | ClaudeGuard 界面端口，1–65535 的十进制数，默认 17900；无效时不会回退默认端口，也不会发出请求。 |
| `CLAUDE_GUARD_APPS_DIR` | 检测 ClaudeGuard 应用时优先搜索的目录，其后是 `~/Applications` 和 `/Applications`。 |
| `JAVA_HOME` | 查看 JDK 源码时优先使用，其次是系统的 `java_home`。 |

从 Finder 或 Dock 启动的应用不会继承终端里设置的环境变量；需要时请用终端运行打包后的可执行文件，或在系统层面设置。

## 数据与隐私

- 应用数据：`~/Library/Application Support/local.claudehelm.desktop/`（保护模式开关、Router 工作区、模型来源配置等）；界面偏好保存在应用的网页存储中。
- Claude 的会话历史、设置读取自 Claude 配置目录（默认 `~/.claude`）；写入 `settings.json` 的只有“模型来源”功能，且仅改动它管理的字段。
- Helm 自己不上传数据、不含遥测。运行环境的命令行工具会按各自的规则联系模型服务；保护模式下 Claude 流量只经本机 ClaudeGuard。
- 模型来源的密钥保存在应用数据目录的私有文件中（权限 0600），启用后还会写入当前 Claude 配置目录的 `settings.json`；Helm 不会把它放进日志和界面响应，但请把这两处都视为敏感文件。

## 迁移、重置与卸载

- 升级：覆盖安装即可，已有偏好会保留；已存在的 Helm 偏好或模型来源数据会让保护模式保持开启，全新安装才默认本机模式。
- 重置：先在 Helm 里把模型来源恢复为官方登录（这样 Claude 的 `settings.json` 会还原），再退出 Helm 并备份应用数据目录，确认无误后再按需要移走它，不要直接删除。Claude、Codex、Antigravity 自己的数据不会被触及。
- 卸载：删除 `Helm.app`。应用数据目录不会自动删除，需要时手动清理。

## 常见问题

- 提示“未检测到 Claude Code CLI”：确认终端里 `which claude` 有输出；从 Finder 启动时 PATH 来自你的登录 shell。
- 保护模式提示“已安装但无法连接”：先打开 ClaudeGuard；端口被改过时需让两端使用同一个 `CLAUDE_GUARD_UI_PORT`。
- 提示 `CLAUDE_CONFIG_DIR` 必须是绝对路径：修正该变量后重新打开。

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

## 安全与发布

漏洞报告方式见 [SECURITY.md](SECURITY.md)，发布前检查见 [RELEASE.md](RELEASE.md)。
