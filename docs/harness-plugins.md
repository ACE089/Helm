# 开发 Helm 运行环境插件

Helm 可从仓库外的独立目录接入新的 CLI。已经提供 ACP v1 服务的 CLI 只需一个 `manifest.json`。使用其他协议的 CLI 可以通过独立适配器把自己的接口转换为 ACP v1。插件目录可以单独维护和发布，Helm 源码更新不会覆盖它。

## 导入和更新

1. 在 **设置 → 运行环境插件** 中导入本地目录或填写 HTTPS Git 地址。目录或仓库根目录应包含 `manifest.json`。Git 地址不应包含登录凭据、查询参数或片段。
2. 检查插件来源和启动命令后启用。导入只读取配置，启用后 Helm 才会启动插件进程进行握手。
3. 握手通过后，从新会话的运行环境列表选择插件。如果插件提供声明式配置，可以在同一设置页修改。新启动的进程读取保存后的配置。

本地导入引用原目录。修改插件文件后，在设置里选择「重新检测」。Git 导入由 Helm 将代码保存到应用数据目录。更新时获取并验证新版本，更新失败时保留旧版本。Git 提交没有变化时保持原有启用状态。下载到新提交后需要确认并启用新代码。移除插件会断开注册，已保存的 Helm 会话仍保留。

启用后，插件命令以当前系统用户的权限运行，可以使用该用户能访问的文件和网络。只启用可信来源的插件。Helm 使用独立进程处理插件协议，客户端不提供 ACP 文件读写和终端能力，插件进程和 CLI 自身的权限仍由操作系统及 CLI 管理。

## 从示例开始

| 示例 | 接入方式 | 依赖 |
| --- | --- | --- |
| [OpenCode](../examples/harness-plugins/acp-opencode/) | `manifest.json` 直接启动 `opencode acp` | 已安装的 OpenCode |
| [Echo](../examples/harness-plugins/adapter-echo/) | Node.js 适配器用标准输入调用示例 CLI，并转发流式输出 | Node.js 20 或更新版本 |

把其中一个目录完整复制到仓库外，修改 `manifest.json` 中的 `id` 和 `name`，再导入目录。导入 OpenCode 示例后，它会以单独的运行环境出现在列表里。安装和登录依照对应 CLI 的说明。Echo 只在本机回显输入，适合验证设置、流式消息和停止回复。 [OpenCode ACP 文档](https://opencode.ai/docs/cli/acp/)

从 Echo 改造时，保留 `sdk.mjs` 提供的最小握手和会话处理，将 `adapter.mjs` 的 `onPrompt` 换成你的 CLI 调用。适配器收到 `cwd`、`sessionId`、`text` 和 `AbortSignal`，通过 `emitText` 上报回复。用参数数组或标准输入传递用户输入，避免拼接 Shell 命令。需要多轮上下文时，按 `sessionId` 持有 CLI 会话。需要在 Helm 重启后恢复时，还要实现会话持久化和 ACP 加载或恢复。Echo 示例仅在适配器进程内保存会话 ID。

在 Helm 仓库根目录运行示例测试。测试通过独立进程验证初始化、配置注入、流式回复和中断，也可在插件目录内用 `node --test adapter.test.mjs` 运行。

```sh
node --test examples/harness-plugins/adapter-echo/adapter.test.mjs
```

## 配置清单

```json
{
  "id": "plugin.my-cli",
  "name": "My CLI",
  "version": "1.0.0",
  "apiVersion": "1.0.0",
  "runtime": { "type": "adapter", "command": "node", "args": ["./adapter.mjs"] },
  "capabilities": [],
  "settings": [{ "key": "verbose", "label": "详细输出", "type": "boolean", "default": false }]
}
```

| 字段 | 约定 |
| --- | --- |
| `id` | 保留 `plugin.` 前缀，后缀为 1 到 96 个字符，以小写字母或数字开头，也可包含连字符和下划线。Helm 用它关联设置和历史，发布后应保持不变。 |
| `name` | 界面显示名称。 |
| `version` | 插件自身的语义化版本，供识别发布版本。 |
| `apiVersion` | 插件所需 Helm 接口的语义化版本。目前为 `1.6.0`，继续兼容 `1.0.0` 至 `1.5.0` 插件。 |
| `runtime.type` | `acp` 直接启动 ACP CLI，`adapter` 启动自行编写的适配器。两者与 Helm 使用同一协议。 |
| `runtime.command` / `args` | 可执行文件和参数数组。命令可以从 `PATH` 查找。插件自带的相对路径写为 `./路径`，相对于导入的插件根目录。 |
| `capabilities` | 声明该插件支持的可选功能。基本对话只需空数组 `[]`。 |
| `settings` | 可选设置数组。每项包含 `key`、`label` 和 `type`。支持 `string`、`boolean` 和 `select`，可用 `default` 指定默认值。`select` 需提供非空字符串数组 `options`。未指定 `default` 时，三种类型分别使用空字符串、`false` 和首个选项。 |

进程可以读取 `HELM_HARNESS_PLUGIN_ID`、`HELM_PLUGIN_ROOT` 和 JSON 对象 `HELM_PLUGIN_SETTINGS`。设置用于普通配置，会保存在本机。账号密钥应由对应 CLI 或凭据管理器保存。

## 协议与能力

Helm 和插件通过标准输入和标准输出交换逐行 JSON-RPC 2.0。标准输出只写协议消息，诊断日志写入标准错误。Helm 的 `initialize` 请求使用 `protocolVersion: 1`，并附带 `_meta.helm.apiVersion`。健康检查只做握手，启动目录为插件目录。打开会话时，进程使用工作区作为启动目录，`session/new` 或加载请求也会携带 `cwd`。

最小接入需要处理 `initialize`、`session/new`、`session/prompt` 和 `session/cancel`。建立会话后返回稳定的 `sessionId`。回复过程中用 `session/update` 发送 `agent_message_chunk`，带上会话 ID 和 `content: { "type": "text", "text": "…" }`。一轮完成时答复 `session/prompt`，例如 `{"stopReason":"end_turn"}`。收到 `session/cancel` 通知时终止正在执行的工作，并为原请求返回 `{"stopReason":"cancelled"}`。 [ACP v1 协议](https://agentclientprotocol.com/protocol/v1/overview)

以下字段用来启用 Helm 操作。ACP 握手公布的能力也会参与判断。如实声明能力，避免让用户进入 CLI 无法完成的流程。

| 能力 | 要求 |
| --- | --- |
| `session.resume` | 声明 `agentCapabilities.loadSession: true` 并实现 `session/load`，或在 `agentCapabilities.sessionCapabilities` 下声明 `resume: {}` 并实现 `session/resume`。 |
| `session.list` | 在 `agentCapabilities.sessionCapabilities` 下声明 `list: {}` 并实现 `session/list`。历史中的会话要能通过 `session.resume` 打开。 |
| `session.fork` | 在 `agentCapabilities.sessionCapabilities` 下声明 `fork: {}` 并实现 `session/fork`，返回与原会话不同、可独立恢复的 `sessionId`。 |
| `session.forkAt` | 同时支持 `session.fork` 和 `session.resume`。在回复更新中传送稳定的 `messageId`，并识别 `session/fork` 参数中的 `_meta.helm.fork.messageId`。 |
| `chat.side` | 同时支持 `session.fork` 和 `session.resume`。Helm 用分叉创建继承主会话上下文的侧边线程。 |
| `chat.compact` | 识别 `session/prompt` 中单独发送的 `/compact`，实际执行 CLI 的上下文压缩。成功后可发送 `context_compacted` 更新。 |
| `chat.images` | 在握手中公布 `agentCapabilities.promptCapabilities.image: true`，并接受图像内容块。 |
| `chat.files` | 允许在输入区插入文本形式的文件引用，由 CLI 解释。 |
| `chat.plan` | 在握手中公布 `agentCapabilities._meta.helm.plan: true`，通过 ACP `plan` 更新显示执行进度。 |
| `chat.questions` | API 1.4.0：使用客户端提供的 ACP 表单能力，Agent 实际请求时显示问题。 |
| `chat.usage` | 在握手中公布 `agentCapabilities._meta.helm.turnUsage: true`，并在 `session/prompt` 结果中上报本轮 Token 总量。 |
| `usage.history` | 在握手中公布 `agentCapabilities._meta.helm.usageHistory: true`，并实现 `_helm/usage/history`。 |
| `quota` | API 1.5.0：在握手中公布 `agentCapabilities._meta.helm.quota: true`，并实现 `_helm/usage/quota`，在额度面板显示账户剩余额度。 |
| `updates` | API 1.6.0：在握手中公布 `agentCapabilities._meta.helm.updates`（`true` 或 `{ check: true, run?, changelog? }`），实现 `_helm/updates/check`，并按需实现 `_helm/updates/run` 与 `_helm/updates/changelog`。 |
| `chat.subagents` | 在握手中公布 `agentCapabilities._meta.helm.subagents: true`（或配置对象），通过 `session/update` 发送 `subagent_update` / `subagent_session_update`，并按需实现 `_helm/subagents/list` 与只读 `session/load`。 |
| `model.switch` | 返回 `category: "model"` 的 ACP 会话配置，并用 `session/set_config_option` 应用模型选择。 |

### 结构化表单（`chat.questions`）

在清单中声明 API `1.4.0` 和 `chat.questions`。客户端在 `initialize.clientCapabilities.elicitation.form` 公布支持，适配器仅在用户轮次内发起 `elicitation/create`，无需私有握手。支持平面字符串、选项、多选、布尔和数字字段；不支持嵌套、密码或 URL 模式。只有 Agent 实际请求时才显示卡片，Pi 的权限提示仍为权限请求。

```js
async onPrompt({ canElicitForm, elicitForm, emitText }) {
  if (!canElicitForm) return;
  const result = await elicitForm("Choose a mode", {
    type: "object",
    properties: { mode: { type: "string", enum: ["fast", "safe"] } },
    required: ["mode"],
  });
  if (result.action === "accept") emitText("Selection received.");
}
```

SDK 返回 `accept`（含类型化 `content`）、`decline` 或 `cancel`；不要输出或持久化回答。

会话选项、工具进度和授权也可以通过 ACP 提供。Helm 不提供外部插件专用的 Router Worker、ClaudeGuard、撤回和自定义界面。需要历史、分叉或压缩时，应调用对应 CLI 真实能力。对于未支持的请求，返回清晰的 JSON-RPC 错误。

### 用量上报和历史（API 1.3.0）

在清单中设置 `"apiVersion": "1.3.0"`，在 `capabilities` 中按需声明 `"chat.usage"`、`"usage.history"`，并在握手中确认。两项可独立启用。使用[示例 SDK](../examples/harness-plugins/adapter-echo/sdk.mjs) 时，下面的选项负责握手，`runAgent` 和 `readAuthorizedTotals` 由适配器实现：

```js
serve({
  agentInfo: { name: "my-cli", version: "1.0.0" },
  turnUsage: true,
  async onPrompt(context) {
    const result = await runAgent(context);
    return { totalTokens: result.turnTokens };
  },
  async onUsageHistory({ fromMs, toMs, bucketMs }) {
    return { rows: await readAuthorizedTotals(fromMs, toMs, bucketMs) };
  },
});
```

- 本轮用量：在 `session/prompt` 的结果中附加 `"_meta":{"helm":{"turnUsage":{"totalTokens":42}}}`。仅上报该轮实际总量，缓存只计一次。没有可靠数值时省略，不要用上下文占用、累计值或剩余额度代替。
- 历史：用户在用量页确认「仅本次读取」后，Helm 在插件目录启动独立进程，握手后调用 `_helm/usage/history`，不创建会话或发送提示。参数为 UTC 毫秒时间区间 `[fromMs, toMs)` 和 `bucketMs: 900000`，覆盖最近 90 天已结束的 15 分钟时间段。返回 `{"rows":[{"at":1800000,"tokens":42}]}`（示意）。`at` 必须为区间内对齐的起始时间，每段至多一行，`tokens` 和总和必须为正的安全整数；无记录时返回空数组。
- 只返回本插件的完整分段总量（包含通过 Helm 产生的用量）。同一插件同一时间段用历史替换实时记录，未返回的时间段保留实时记录。离开页面后不保留查询结果。只使用用户授权且来源允许的数据，不返回凭据、路径或对话内容。插件以本机用户权限运行，并非沙箱。

### 账户额度（`quota`，API 1.5.0）

在清单中设置 `"apiVersion": "1.5.0"`，将 `"quota"` 加入 `capabilities`，并在握手中确认。使用[示例 SDK](../examples/harness-plugins/adapter-echo/sdk.mjs) 时，提供 `onQuota` 即可自动完成握手声明，`readAccountQuota` 由适配器实现：

```js
serve({
  agentInfo: { name: "my-cli", version: "1.0.0" },
  onPrompt: runAgent,
  async onQuota() {
    const { left, resetsAt } = await readAccountQuota();
    return { groups: [{ name: "Pro 套餐", buckets: [
      { id: "five-hour", name: "5 小时额度", window: "5h", remainingFraction: left, resetTime: resetsAt },
    ] }] };
  },
});
```

- Helm 在插件目录启动独立进程，握手后调用 `_helm/usage/quota`（参数为空对象），不创建会话或发送提示，20 秒内未完成则视为失败。查询方式由插件自行决定。
- `groups` 最多 16 组，每组最多 16 个 `buckets`。`id` 在整个结果中唯一，`remainingFraction` 是 0 到 1 的剩余比例，`resetTime` 为可选的 ISO 8601 时间。`window` 可选，`"5h"` 和 `"weekly"` 使用 Helm 的统一名称，其他情况显示 `name`。
- 打开面板、切换会话和每轮结束时都可能触发查询，自动查询至少间隔一分钟。加载、更新时间、失败重试和过期提示由 Helm 处理，读取失败时返回 JSON-RPC 错误，不要返回估算值。返回内容不得包含凭据或账号信息。

### 更新检测与升级（`updates`，API 1.6.0）

在清单中设置 `"apiVersion": "1.6.0"`，将 `"updates"` 加入 `capabilities`，并在握手中公布 `agentCapabilities._meta.helm.updates`（仅检测可返回 `true`，支持自动更新或更新说明时返回 `{ "check": true, "run": true, "changelog": true }`）。使用[示例 SDK](../examples/harness-plugins/adapter-echo/sdk.mjs) 时，传入 `updates` 选项即可自动完成握手声明：

```js
serve({
  agentInfo: { name: "my-cli", version: "1.0.0" },
  onPrompt: runAgent,
  updates: {
    async onCheck() {
      const { current, latest } = await checkCliVersion();
      return {
        installed: true,
        currentVersion: current,
        latestVersion: latest,
        releaseUrl: "https://example.com/my-cli/releases",
      };
    },
    async onRun({ targetVersion, noTimeout, emitProgress }) {
      emitProgress(`正在安装 ${targetVersion ?? "最新版本"}…`);
      await installCliUpdate({ targetVersion, noTimeout });
      return { success: true };
    },
    async onChangelog({ targetVersion }) {
      return {
        version: targetVersion,
        notes: await fetchReleaseNotes(targetVersion),
        releaseUrl: "https://example.com/my-cli/releases",
      };
    },
  },
});
```

- **检测（`_helm/updates/check`，必填）**：Helm 在插件目录启动独立进程，握手后调用 `_helm/updates/check`（参数为空对象），20 秒内未完成视为超时。返回 `{ installed?, currentVersion, latestVersion, releaseUrl?, canUpdate?, error? }`。Helm 会统一解析和比较 `currentVersion` 与 `latestVersion` 来决定 `updateAvailable`，并只接受 `http://` / `https://` 格式的 `releaseUrl`。
- **更新（`_helm/updates/run`，可选）**：接收 `{ targetVersion?, noTimeout }`，默认 10 分钟超时（`noTimeout: true` 时不限超时）。执行期间可发送通知 `{"jsonrpc":"2.0","method":"_helm/updates/progress","params":{"detail":"..."}}` 上报进度。命令返回后，Helm 会重新调用 `_helm/updates/check` 校验安装后的真实版本；若版本异常回退、无法读取版本或未推进到目标版本，会判定更新失败而非成功。未实现 `run` 时，更新卡片自动显示「查看发布」打开 `releaseUrl`。
- **更新说明（`_helm/updates/changelog`，可选）**：接收 `{ targetVersion? }`，返回 `{ version?, notes?, releaseUrl? }`；未实现时仅提供发布页链接。
- 插件的更新检测会自动接入左下角更新卡片以及「设置 → 运行环境插件」页面，并参与启动与定时自动检查。

### 计划进度（`chat.plan`）

在 manifest 中设置 `"apiVersion": "1.2.0"`，并将 `"chat.plan"` 加入 `capabilities`。握手时同时返回 `agentCapabilities._meta.helm.plan: true`。在当前会话的 `session/update` 中发送 [ACP 单清单计划](https://agentclientprotocol.com/protocol/v1/agent-plan)。使用 [示例 SDK](../examples/harness-plugins/adapter-echo/sdk.mjs) 时，`plan: true` 自动完成握手声明。

```js
serve({
  agentInfo: { name: "review", version: "1.0.0" },
  plan: true,
  async onPrompt({ text, emitPlan, emitText, signal }) {
    const entry = { content: "检查变更", priority: "medium" };
    emitPlan([{ ...entry, status: "in_progress" }]);
    const result = await review(text, signal);
    emitPlan([{ ...entry, status: "completed" }]);
    emitText(result);
  },
});
```

自行实现 ACP 时，`params.update` 的格式如下。

```json
{"sessionUpdate":"plan","entries":[{"content":"检查变更","priority":"medium","status":"completed"},{"content":"运行测试","priority":"high","status":"pending"}]}
```

每次发送完整列表，使用 `pending`、`in_progress`、`completed` 标记状态。空数组清空本轮步骤。每次最多 200 项，每项 `content` 去除首尾空白后为 1 至 2048 个字符。格式错误的快照会被忽略。进度仅供展示，不触发模式切换或授权。插件同名工具调用仍按普通工具展示。

历史加载时可在对应轮次重放快照。也启用 `chat.subagents` 时，可在 `subagent_session_update.innerUpdate` 或子会话只读回放中发送独立的 `plan`，不会覆盖主会话进度。

### 子智能体协议扩展（`chat.subagents`）

声明并协商启用 `chat.subagents` 后，插件可向主对话流与右侧「子智能体」工作台报告子代理状态及独立对话：

- **`subagent_update`**（通过 `session/update` 发送）：报告子智能体生命周期（`action`: `"started" | "interacted" | "interrupted" | "completed" | "failed" | "status" | "metadata"`），包含 `subagentId`、`sessionId`、`name`、`path`、`role`、`model`、`effort`、`status`、`eventId`、`detail`、`prompt`、`summary`、`timestampMs`、`inspectable` 等字段。
- **`subagent_session_update`**（通过 `session/update` 发送）：携带 `{ sessionUpdate: "subagent_session_update", subagentId, innerUpdate }`，实时推送该子智能体内部的文本、思考与工具调用增量，无需等待后台拉取。
- **`_helm/subagents/list`**（可选 RPC）：接收 `{ sessionId, cwd }`，返回 `{ subagents: SubagentSummary[] }`。未实现时可返回标准 `-32601 Method not found`。
- **只读会话加载**：当子智能体拥有 `inspectable: true` 与有效 `sessionId`，且插件在 `initialize` 中声明 `agentCapabilities.loadSession: true` 时，Helm 会触发只读 `initialize -> session/load（携带 _meta.helm.subagentReadOnly: true）-> session/close`，且不会向子会话发送新的 `session/prompt`。

## 兼容性与排查

`apiVersion` 独立于 Helm 的应用版本。接口主版本一致、运行中的接口次版本达到插件的最低要求时，版本检查通过。补丁版本不参与判断。同一接口版本的 Helm 升级后，已启用且仍能握手的旧插件继续可用。

Helm 启动时会在后台重新检查已启用的插件。本地插件的启动命令或参数发生变化时，需再次确认信任。如果接口版本不符合要求，或清单、可执行文件、ACP 握手出现问题，前端会显示原因并暂时阻止该插件启动。其他运行环境可以继续使用。修复后选择「重新检测」，Git 插件也可在这里更新。

- **接口不兼容**。核对 `apiVersion` 与实际 ACP 协议版本是否匹配。发布方升级适配器后，再调整所需接口版本。
- **命令或文件缺失**。检查插件目录是否被移动，运行时命令是否可执行，以及依赖是否能从本机命令路径找到。
- **握手失败或超时**。确认命令支持以非交互方式启动 ACP，并在收到 `initialize` 后及时返回。把例行日志移到标准错误。
