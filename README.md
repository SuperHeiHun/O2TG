# O2TG — OpenCode to Telegram

把 OpenCode V2 的每个会话镜像到 Telegram 论坛超级群组（Forum Supergroup）的一个话题中，并允许白名单用户直接在话题里与 OpenCode 交互的 OpenCode V2 插件。

- 目标版本：OpenCode V2 `2.6.7`
- 插件 ID：`O2TG`（原 `telegram-bot`）。OpenCode 2.6.7 按插件 ID 隔离存储。旧版用户请先备份并迁移话题映射、全局设置和轮询进度，再启用新版。仅复制 TOML 无法恢复绑定，直接升级可能创建重复话题。
- 运行时依赖：仅 `@opencode/plugin`（由 OpenCode 宿主提供）；Telegram Bot API 通过 Node 内置 `fetch` 长轮询访问，不依赖任何 Bot 框架

## 功能特性

- **中英双语 / Language**：在 General 话题发送 `/settings`，点击「简体中文」或「English」，立即切换全局语言并刷新命令菜单。To switch to English, send `/settings` in General and tap **English**. 语言选择保存在 OpenCode 中，优先于 `O2TG.toml` 的默认语言。用户输入、模型回复、表单原文及工具输出保持原样。两份 JSON 语言包位于 `src/locales/`，构建后随 `dist/locales/` 分发。

- **文件活动**：编辑文件、修改目录、读取文件在同一条消息中分别折叠，重复读写标记次数。
- **图片输入**：发送照片或原图文件，用配文指定分析任务。
- **结算速度**：API TPS 按已完成模型步骤的总输出除以累计请求秒数计算（含首字等待）；平均 TPS 按整轮秒数计算。步骤计时不完整时省略 API TPS 和时间拆分。推理 tokens 单独列出。

- **会话即话题**：新的根会话自动创建论坛话题；会话重命名同步话题名；分叉会话创建新话题并在原话题提示；子代理会话折叠到所属话题。
- **对话镜像**：显示助手回复文本与用户在 OpenCode 客户端输入的提示，**不显示思考/推理过程**（`session.reasoning.*` 全部忽略）。助手文本（含子代理文本）默认通过 Telegram **Rich Messages**（`sendRichMessage`）渲染 Markdown。
- **Shell 通知**：Shell 命令开始/结束时在所属话题通知；结束输出默认用 Telegram 可展开引用块折叠，子代理的 Shell 带子代理标签。
- **全局设置 `/settings`**：在 General 话题调整语言、每个工具的消息发送与静默通知及 TPS 显示。所有按钮都更新原菜单消息，选择会持久化。
- **模型切换 `/M`**：`/M` 不带参数时用投票列出最近使用的 5 个模型；`/M <模型名或 ID>` 直接按名称/ID 匹配切换；`/status` 显示当前模型。
- **回退 `/edit`**：打断当前执行（含子代理）并把会话回退到上一条用户消息（与 OpenCode `/undo` 相同的 stage revert，恢复被修改的文件并给出原提示词）。
- **停止 `/stop`**：打断根会话及全部子代理的当前执行，同时取消待回答表单并拒绝待处理权限请求。
- **工具活动**：批量展示读取的文件、编辑次数/文件/目录，以及失败的工具调用；网络搜索、网页抓取等工具会单独发送开始/完成/失败消息；每轮执行成功都会发送总结，纯工具执行也会汇总工具调用次数与 TPS（可在 General 话题的 `/settings` 中关闭）。
- **首字响应耗时**：从提交 OpenCode 请求到同会话首个有效文本、推理或工具参数增量，每轮提醒一次。按 OpenCode 事件估算 TTFT，不转发推理内容。整轮平均 TPS = 各步骤输出 tokens 之和 / 整轮秒数（含工具等待）。
- **失败重试**：执行失败后发送单选投票「重试 / 不重试」，点击「重试」即让 OpenCode 重试上一步操作。
- **表单 → 投票**：OpenCode V2 `question` 工具的表单自动转为 Telegram 投票（单选 / 多选）或文字提问，支持 `/skip`、`/done`、`/cancel`。
- **模型信息**：首字和执行结算消息显示当前步骤的模型名称与提供商 ID。没有显示名称时使用模型 ID；没有步骤信息时使用会话模型。
- **问题队列**：`question` 表单中的多个问题字段逐个展示，回答当前问题后再发送下一个；同一话题内连续创建多个表单也会排队展示。
- **打断并发送（steer）**：在话题里直接发送文字，会取消待回答表单、拒绝权限请求、中断当前执行并把文字发给 OpenCode。
- **白名单**：按 Telegram 用户 ID + 群组 ID 放行，默认 fail-closed（未配置白名单时拒绝启动）。
- **状态持久化**：会话映射、轮询 offset、投票与表单进度、最近使用的模型保存在 OpenCode 插件存储 `ctx.storage` 中，重启后可恢复。

## 环境要求

- OpenCode V2 `2.6.7`（Desktop / CLI 均可），且本地 OpenCode 服务正在运行（用于表单与活跃会话同步，见下文）。
- Node.js `>= 22.18` 或 `24`（仅构建与测试时需要；运行时由 OpenCode 加载 `dist/`）。
- 一个由 [@BotFather](https://t.me/BotFather) 创建的 Telegram Bot。
- 一个开启了 **Topics（话题）** 的论坛超级群组，且该 Bot 已被设为**管理员**并拥有**管理话题**权限。

## 快速开始

### 1. 准备 Telegram

1. 在 BotFather 使用 `/newbot` 创建机器人，记下 Bot Token（形如 `123456789:AA...`）。
2. 新建一个群组，在群组设置中开启 **Topics**，然后升级为超级群组（开启话题后通常已是超级群组）。
3. 把机器人拉进群组，并在「管理员」中赋予**管理话题**权限（建议直接设为管理员；管理员能收到群内全部消息，不受隐私模式限制）。
4. 获取群组 `chatId`：超级群组 ID 形如 `-1001234567890`。可在群里发一条消息后访问
   `https://api.telegram.org/bot<TOKEN>/getUpdates` 查看 `chat.id`，或把消息转发给 `@RawDataBot` 等工具。
5. 获取你自己的 Telegram 用户 ID（例如通过 `@userinfobot`），用于白名单 `allowedUserIds`。

### 2. 安装插件

从 [GitHub Releases](https://github.com/SuperHeiHun/O2TG/releases/latest) 下载 `O2TG-<版本号>.zip`，解压到固定位置即可跳到第 3 步。升级前请备份 `O2TG.toml`。已有安装可以沿用原目录；如果更换目录，请同步更新插件路径，避免同时加载两个副本。

若使用源码，请在项目根目录执行：

```powershell
npm ci
npm run build
```

构建产物位于 `dist/`。插件目录通过 `package.json` 的 `name` + `exports` 暴露入口 `dist/index.js`，可被 OpenCode 直接按目录加载。

### 3. 配置 OpenCode

推荐将 `O2TG.example.toml` 复制为插件根目录（与 `package.json` 同级）的 `O2TG.toml`，填入群组 ID、用户白名单和 Token 文件路径或环境变量名。`opencode.json` 的插件条目只需保留 `package`。保存后在 OpenCode 中执行 `/reload`。

存在 `O2TG.toml` 时使用该文件的完整配置，避免混用两份白名单；宿主 `enabled: false` 仍可禁用插件。文件不存在时兼容下方旧版 `options`。`/settings` 菜单的开关仍由 OpenCode 存储。执行成功时，结算消息会再次显示本轮测得的首字响应耗时，独立于 TPS 开关。

在 OpenCode 配置文件（如 `~/.config/opencode/opencode.json`）的 `plugins` 数组中添加插件目录，示例路径请替换为实际路径：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["C:/Tools/O2TG"]
}
```

如果未使用 `O2TG.toml`，则改用以下对象形式传入 `options`：

```json
{
  "plugins": [
    {
      "package": "C:/Tools/O2TG",
      "options": {
        "chatId": -1001234567890,
        "allowedUserIds": [123456789],
        "botTokenEnv": "TELEGRAM_BOT_TOKEN"
      }
    }
  ]
}
```

说明：

- `package` 可以是绝对路径、相对配置文件所在目录的相对路径（如 `"./plugins/O2TG"`）或 `file://` URL，指向插件**目录**（不是单个文件）。
- 保存配置后，在 OpenCode 中执行 `/reload`。

### 4. 提供 Bot Token

Token 不一定要明文写在配置里，以下方式任选其一。解析顺序为：先看 `botToken`（含其 `env:` / `file:` / `${}` 写法），其次 `botTokenFile`，最后 `botTokenEnv` 指定的环境变量（默认 `TELEGRAM_BOT_TOKEN`）：

| 写法 | 示例 | 说明 |
| --- | --- | --- |
| 直接值 | `"botToken": "123456:AA..."` | 直接写 Token（注意保护配置文件） |
| 环境变量引用 | `"botToken": "env:MY_TG_TOKEN"` 或 `"botToken": "${MY_TG_TOKEN}"` | 读取指定环境变量，未设置会报错 |
| 文件引用 | `"botToken": "file:C:/secrets/tg-token.txt"` | 读取文件内容（去除首尾空白） |
| 单独文件选项 | `"botTokenFile": "C:/secrets/tg-token.txt"` | 同上 |
| 环境变量名选项 | `"botTokenEnv": "TELEGRAM_BOT_TOKEN"` | 指定从哪个环境变量读取（默认就是 `TELEGRAM_BOT_TOKEN`） |
| 默认环境变量 | 不写任何 token 选项 | 读取 `TELEGRAM_BOT_TOKEN` |

`botToken` 的别名：`token`、`telegramBotToken`；`botTokenEnv` 的别名：`tokenEnv`；`botTokenFile` 的别名：`tokenFile`。

在 Windows 上设置用户级环境变量（设置后需重启 OpenCode 才能生效）：

```powershell
[Environment]::SetEnvironmentVariable("TELEGRAM_BOT_TOKEN", "123456:AA...", "User")
```

### 5. 验证

重启 OpenCode 后，在 OpenCode 里新建或使用一个会话，Telegram 群组中应出现同名话题。在话题内发送 `/help` 或 `/status` 应收到回复。插件不会向控制台打印日志，排查时请查看日志文件（见「日志」一节）。

## 配置选项

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | 设为 `false` 时插件直接跳过初始化（不校验其它配置） |
| `chatId` | number | **必填** | 论坛超级群组 ID（形如 `-1001234567890`）；别名 `chatID`、`chat_id`、`telegramChatId` |
| `allowedUserIds` | number[] | `[]` | 允许操作的用户 ID 白名单；为空且未显式设置 `allowAllUsers: true` 时插件报错拒绝启动；别名 `allowedUsers`、`whitelistUserIds`、`userIds` |
| `allowAllUsers` | boolean | `false` | 显式允许任意用户（不推荐）；别名 `allowAll` |
| `allowedChatIds` | number[] | `[chatId]` | 允许响应的群组 ID；`chatId` 始终包含在内；别名 `allowedChats`、`whitelistChatIds` |
| `botToken` | string | — | Bot Token；支持 `env:变量名`、`file:路径`、`${变量名}`；别名 `token`、`telegramBotToken` |
| `botTokenEnv` | string | `TELEGRAM_BOT_TOKEN` | 从该环境变量读取 Token；别名 `tokenEnv` |
| `botTokenFile` | string | — | 从文件读取 Token；别名 `tokenFile` |
| `language` | string | `zh-CN` | 仅支持 `zh-CN`（简体中文）和 `en-US`（英文），其他值回退到中文 |
| `retryPrompt` | string | `继续` / `Continue` | 重试时发给 OpenCode 的文本；显式配置优先，别名 `retryText` |
| `pollTimeoutSec` | integer 0–50 | `30` | Telegram `getUpdates` 长轮询超时秒数；别名 `pollingTimeout` |
| `multiSelectSubmitDelayMs` | integer 0–120000 | `3500` | 多选投票最后一次点选后等待多久自动提交（毫秒）；别名 `multiSelectDelayMs` |
| `toolFlushDelayMs` | integer 0–120000 | `1200` | 工具活动批量的合并延迟（毫秒）；别名 `toolBatchDelayMs` |
| `logLevel` | `silent` / `error` / `warn` / `info` / `debug` | `info` | 文件日志级别 |
| `logFile` | string | `%TEMP%\O2TG.log`（`os.tmpdir()` 下） | JSONL 日志文件路径 |
| `opencodeUrl` | string | 服务文件中的 `url`（或环境变量 `OPENCODE_URL`） | OpenCode 本地服务地址 |
| `opencodePassword` | string | 服务文件中的 `password`（或环境变量 `OPENCODE_PASSWORD`） | OpenCode 本地服务密码 |
| `opencodeServiceFile` | string | `$XDG_STATE_HOME/opencode/service.json` 或 `~/.local/state/opencode/service.json` | OpenCode 服务发现文件；别名 `serviceFile` |
| `syncActiveOnConnect` | boolean | `true` | 连接/重连 OpenCode 事件流时同步活跃会话并恢复待回答表单；别名 `hydrateOnConnect` |
| `maxTopicNameLength` | integer 1–128 | `128` | 话题名称最大长度 |
| `shellNotifications` | boolean | `true` | 是否发送 Shell 开始/结束静默通知；别名 `shellNotify` |
| `richMessages` | boolean | `true` | 助手文本是否通过 Rich Messages（`sendRichMessage`）渲染 Markdown；设为 `false` 时用纯文本 `sendMessage`；别名 `richMessage` |
| `apiBaseUrl` | string | `https://api.telegram.org` | 自定义 Telegram Bot API 地址（反代 / 本地 Bot API Server）；别名 `telegramApiBaseUrl` |

配置校验失败时，插件会把错误写入日志并从 `setup` 抛出 `ConfigError`（错误信息不会包含 Bot Token）。

## OpenCode 本地服务认证（表单、模型与回退）

在 OpenCode V2 `2.6.7` 上，插件在以下场景通过本地 HTTP 服务访问 OpenCode：

- 恢复活跃会话与待回答表单（`GET /api/session/active`、`GET /api/session/{id}/form`）；
- 提交 / 取消表单回答（`POST /api/session/{id}/form/{formID}/reply`、`DELETE /api/session/{id}/form/{formID}`）；
- 取消或列出不在本插件内存中的表单；
- 获取可用模型列表（`GET /api/model`）——`/M <查询>` 使用；
- 读取会话上下文（`GET /api/session/{id}/context`）——`/edit` 查找上一条用户消息（若 `ctx.session.context` 可用则优先使用）；
- 切换模型（`POST /api/session/{id}/model`）——当 `ctx.session.switchModel` 不可用时回退到 HTTP；
- 暂存回退（`POST /api/session/{id}/revert/stage`，请求体 `{ messageID, files: true }`）——`/edit` 使用。

认证方式为 HTTP Basic（用户名固定 `opencode`，密码取自服务文件）。默认从 OpenCode 的服务发现文件读取 `url` 与 `password`：

- Windows：`%USERPROFILE%\.local\state\opencode\service.json`
- 设置了 `XDG_STATE_HOME` 时：`$XDG_STATE_HOME/opencode/service.json`

如果 OpenCode 重启导致密码轮换，插件会在遇到连接错误或 401/403 时重新读取服务文件一次。也可以用 `opencodeUrl` + `opencodePassword`（或环境变量 `OPENCODE_URL` / `OPENCODE_PASSWORD`）显式指定，此时不再读取服务文件。

> 若服务文件不可用且未显式配置，事件镜像、话题、重试投票、`/stop` 与 steer 仍通过插件 `ctx` 工作；但表单回答、活跃会话/表单恢复、`/M` 查询（以及在 `ctx.session.switchModel` 不可用时的切换）和 `/edit` 回退会失败并在话题内提示。

## 行为说明

### 话题与会话映射

- **话题误删恢复**：向已绑定的话题发送消息或投票时，若 Telegram 明确返回话题不存在且 OpenCode 确认根会话或其子会话仍在运行，插件会在原群组重建同名话题，更新绑定并重试本次发送。不会恢复已删除的聊天记录。空闲会话、关闭的话题、网络异常和权限错误不会触发重建。每个根会话在 60 秒内最多尝试重建一次。

- **根会话**（`session.created` 且无 `parentID`）：调用 `createForumTopic` 创建话题，并在新话题中发送一条开场消息（`🆕 已为 OpenCode 会话创建话题`、标题、目录和代理）。名称取会话标题（去除换行并压缩空白）；无标题时使用 `OpenCode 会话 <会话 ID 后 6 位>`；超过 `maxTopicNameLength` 截断。创建返回 400（例如标题不合法）时会用回退名称重试，仍失败则记录日志。
- **重命名**（`session.renamed`）：话题名称变化时调用 `editForumTopic` 同步；子代理会话只更新记录标题。
- **分叉会话**（`session.created` 带 `parentID` 且含 `fork` 信息，或 `session.forked` 事件）：创建独立话题，并在原话题发送 `🍴 会话已分叉到新话题：<话题名>`。若此前被误记为子代理，会转为分叉话题。
- **子代理会话**（有 `parentID` 但非分叉）：不建话题，输出折叠到所属根/分叉话题：
  - 文本前加 `🤖 子代理（<agent>）`；
  - 工具活动行带 `[<agent>]` 标签；
  - 完成 / 失败 / 停止消息带 `· 子代理 <agent>` 后缀。
- **未知会话事件**：如果事件所属会话尚未建立记录，事件会先被缓存（每会话最多 200 条，最多 500 个会话），随后沿父链（最多 6 层）或调用 `session.get` 解析归属并回放；仍无法解析的孤立子会话会退化为创建根话题。
- **会话删除**（`session.deleted`）：清理执行状态、取消并遗忘表单、关闭相关重试投票与模型投票、删除会话记录。Telegram 话题本身保留（不再有新消息推送）。
- **代理切换**（`session.agent.selected`）：更新记录中的 agent 名称。
- **模型跟踪**（`session.created` 的 `model` 字段、`session.model.selected`）：更新记录中的当前模型（`/status` 显示 `模型: ...`），并把模型加入「最近使用的模型」列表（全局、按 `providerID/id` 去重、最近使用在前、最多保留 10 个）。`/M` 切换成功后也会更新该列表。

### Shell 通知

- Shell 开始和结束时命令使用 Telegram 代码块，输出默认折叠。默认静默通知，可在 General 话题通过 `/settings` 切换。读取和编辑活动每行一个文件。
- 开始消息：`🐚 Shell 开始 · <shell id>`、`命令: ...`、`目录: ...`；子代理的 Shell 在首行追加 `· 子代理 <agent>`。
- 结束消息：`🐚 Shell 结束 · <状态> · <退出码/信号/耗时>`、命令、输出（截断到 2500 字符并标注 `…（输出已截断）`；无输出时显示 `输出: （无输出）`）。状态包括 `已完成` / `已退出`（非 0 退出码）/ `已超时` / `已终止` / `已结束`。
- 字段缺失的异常载荷会被忽略；可通过 `shellNotifications: false`（别名 `shellNotify`）关闭。

### 消息镜像

- **助手文本**（`session.text.ended`）：发送到对应话题。`richMessages` 开启（默认）时通过 Telegram **Rich Messages**（`sendRichMessage`，`rich_message: { markdown }`）渲染 Markdown，按 UTF-8 字节上限 32768 分片（优先换行/空格边界，不拆分代理对）；关闭时用纯文本 `sendMessage`（4096 字符分片）。子代理文本加上 `🤖 子代理（<agent>）` 前缀后同样走 Rich Messages。系统提示、命令回复、Shell 通知、工具活动与用户提示始终为纯文本。**不转发**流式增量文本（仅在 `session.text.ended` 时发送完整文本；`session.text.delta` 仅用于首字响应计时），**不显示**思考/推理内容（`session.reasoning.*` 全部忽略）。
  - Rich 发送失败回退：非临时性 API 错误（如 400 无法解析 Markdown）时，仅把尚未发送的剩余分片降级为纯文本 `sendMessage`；404 或 `method not found` / `unknown method` / `not supported` / `unsupported` 等「不支持」错误会把当前客户端永久标记为不支持 Rich Messages，之后直接发送纯文本；网络/超时/429/5xx 等临时错误按正常重试处理，不重复发送纯文本。回退会记录 `telegram.rich_message.fallback` 日志。
- **用户提示**（`session.inbox.enqueued` 且 `item.type === "user"`）：在根/分叉话题中镜像为：

  ```text
  👤 用户
  <文本>
  ```

  由本插件从 Telegram 发起的提示（`payload.metadata.source` 为 `telegram` 或 `telegram-retry`）不会重复回显；`synthetic` / `compaction` / `move` 条目以及子代理的提示不镜像。每条用户提示的 `inboxID` 与文本同时被记为所属话题的「上一条用户提示」，供 `/edit` 在上下文被压缩或清空时回退使用（子代理提示不会覆盖所属话题的记录）。
- **工具活动**（`session.tool.*`）：
  - `read` 记为「读取」；
  - `edit` / `write` / `patch` / `apply_patch` / `multiedit` / `multi_edit` 记为「编辑」，路径从工具输入（`path`、`filePath`、`file_path`、`files`、`paths` 等）、补丁文本（`*** Add/Update/Delete File:`、`+++`/`---`、`diff --git`）或元数据中提取；
  - 其它工具不展示；被中止的工具失败不提示，其它工具失败以 `⚠️ 工具失败: <tool> <路径> — <错误>` 展示；
  - 批次在 `toolFlushDelayMs` 内无新活动时发送，发送文本或执行结束前会立即刷新。示例：

    ```text
    🔧 工具活动
    📖 读取: src/a.ts, src/b.ts
    ✏️ 编辑 2 次 · 1 个文件: src/a.ts (edit)
    ⚠️ 工具失败: bash — command failed
    ```

- **执行完成**（`session.execution.succeeded` / `session.idle`）：每轮成功都会发送 `✅ 完成 · <耗时>`；若有 token 用量且 TPS 开关开启，还会显示输出 TPS。`session.idle` 作为成功事件遗漏时的补充信号；纯工具调用也会总结工具调用次数：

  ```text
  ✅ 完成 · 3.2s
  ✏️ 编辑 2 次 · 1 个文件
  📖 读取 3 次 · 2 个文件
  ```

- **本轮文件活动**：结算前将编辑文件、修改目录和读取文件合并发送，三份清单可分别展开或折叠。空清单省略，重复操作标注次数。超出 Telegram 单条长度限制时自动分段。
- **执行被停止**（`session.execution.interrupted`）：发送 `⏹ 已停止（原因）` 及统计行。
- **执行失败**（`session.execution.failed`）：发送 `❌ 执行失败`（错误类型、HTTP 状态、错误信息、统计行），随后发送重试投票。
- **会话压缩**：OpenCode 自动压缩开始时主动提示。手动和自动压缩结束后显示耗时及 token 用量，摘要原文使用 Telegram 可展开引用，长文本分片后仍可折叠。失败时单独提示。`richMessages` 只影响助手回复。
- **网络工具**（工具名包含 `search`、`fetch`、`browser`、`http`、`url` 或 `web`）：发送调用开始、查询/URL、完成结果或失败原因。结果正文默认折叠，保留原有的 1400 字符上限。
- **工具消息与静默通知**：在 General 的 `/settings` 中分别打开两个菜单。点击工具名切换，也可以使用「全部开启」「全部关闭」。批量操作重置当前页所属类别的所有工具（含其他分页和以后发现的工具），不影响另一类设置。静默仅关闭提醒，仍会发送消息。`shellNotifications = false` 时 Shell 类消息保持关闭。
- `shell` 表示会话 Shell 事件，`bash`、`powershell`、`cmd` 分别设置。内置工具直接列出，其他工具首次调用后加入菜单。旧静默设置继续作为默认值。原先没有专用通知的工具默认关闭，启用后提示完成或失败。工具开关不影响权限投票、表单、压缩、助手回复和结算统计。
- 静默和普通文件工具分批通知。结算前仍将文件活动合并为一条，排除已关闭工具的路径；所有参与工具都静默时，汇总也静默。

### 重试投票

- 执行失败后在所属话题发送**非匿名、单选**投票：问题为 `❌ 执行失败，是否重试？` 加错误摘要（≤300 字符），选项为 `重试`（索引 0）与 `不重试`（索引 1）。
- 同一根会话只保留最新一个有效重试投票：新的失败会先关闭之前的投票。
- 只有来自允许群组、且投票者在白名单内的回答才有效；**第一个有效投票生效**，投票立即关闭（后续投票被忽略）。
- 选择 **重试**：
  1. 关闭投票；
  2. 取消目标会话（若目标是根会话则包括其子代理）的待回答表单；
  3. 拒绝待处理的权限请求；
  4. 尝试中断目标会话（失败忽略）；
  5. 回复 `🔁 正在重试…`；
  6. 以 `delivery: "steer"` 向失败的目标会话发送 `retryPrompt`（消息 ID `msg_tg_retry_<pollId>`，`metadata.source = "telegram-retry"`）。发送失败会回复 `⚠️ 重试失败：…`。
- 选择 **不重试**：关闭投票并回复 `👌 已选择不重试。`。
- 以下情况会自动关闭尚未处理的重试投票：目标会话或根会话开始/成功执行、用户在该话题发送新文字（steer）、`/edit`、会话被删除。投票状态持久化，重启后不会重复生效。

### 模型切换 `/M`

- 命令别名 `/model`，不区分大小写，可带 `@机器人用户名`。
- **不带参数**（`/M`）：
  - 先关闭该话题之前尚未处理的模型投票；
  - 取最近使用的至多 5 个模型发送**非匿名、单选**投票，问题形如 `🧠 选择要切换的模型（当前: <当前模型>）`，选项为模型标签（有名称时为 `名称 (providerID/id · variant)`，否则 `providerID/id`，超过 100 字符截断）；
  - 最近模型为 0 个时回复 `ℹ️ 还没有最近使用的模型。…`；仅有 1 个时回复 `ℹ️ 最近只使用过 1 个模型：…`（不会发送只有一个选项的投票）；
  - 只有来自允许群组、且投票者在白名单内的回答才有效；**第一个有效投票生效**：停止投票、删除投票记录并切换会话模型，后续投票被忽略；
  - 切换成功回复 `✅ 已切换模型：<标签>`，同时更新 `/status` 的模型行与最近模型列表；切换失败回复 `⚠️ 切换模型失败：…`；投票发送失败回复 `⚠️ 发送模型投票失败：…`。
  - 会话被删除时自动关闭其模型投票。
- **带参数**（`/M <模型名或 ID>`）：
  - 通过 `GET /api/model` 获取模型列表，忽略 `enabled === false` 的模型；
  - 在 `id`、`modelID`、`name`、`providerID/id`、`providerID/name`（以及 `providerID/<去掉组织前缀的 id>`，例如 `nvidia/glm-5.3-flash` 可匹配 `nvidia/z-ai/glm-5.3-flash`）上做不区分大小写的匹配；完全匹配优先于子串匹配；
  - 只有一个候选时直接切换并回复 `✅ 已切换模型：<标签>`；匹配到多个时列出候选（最多 10 个，超出显示 `… 以及另外 N 个`）且不切换；无匹配回复 `❓ 未找到匹配的模型：…`；获取模型列表失败回复 `⚠️ 获取模型列表失败：…`。
- 最近使用的模型来源：`session.created` 的 `model`、`session.model.selected` 的 `model`，以及成功的 `/M` 切换；持久化在 `ctx.storage`（`tg/models/recent`）。

### 回退 `/edit`

在话题中发送 `/edit`（始终作用于所属话题的根/分叉会话）：

1. 关闭所属根会话未处理的重试投票；
2. 取消根会话及全部子代理的待回答表单（取消理由「用户请求回退，已取消表单」），并拒绝待处理权限请求；
3. 逐一中断根会话及全部子代理的当前执行（单个失败忽略）；
4. 读取根会话上下文（`ctx.session.context` 优先，否则 `GET /api/session/{id}/context`），取**最后一条非空 `user` 消息**；若上下文不可用或其中没有用户消息，则回退到插件跟踪的最后一条用户提示（`inboxID` + 文本）；
5. 调用 `POST /api/session/{id}/revert/stage`（`{ messageID, files: true }`）暂存回退，语义与 OpenCode `/undo` 相同：恢复被修改的文件，并把该轮提示词放回输入框；若 OpenCode 返回 409 / `SessionBusy` 等忙碌错误，按 250ms、500ms、1000ms、1500ms 间隔重试（共最多 5 次尝试）；
6. 成功回复：

   ```text
   ↩️ 已打断当前执行并回退到上一条用户消息
   已恢复 2 个文件: src/a.ts, src/b.ts
   已恢复提示词:
   <原提示词>
   可直接编辑后重新发送；发送新消息时会自动提交本次回退。
   ```

   （没有文件被恢复时省略文件行；提示词未记录时显示 `已恢复提示词: （未记录）`。）

- OpenCode 成功暂存回退后，`/edit` 会立即删除该话题中对应轮次的机器人输出，包括助手和子代理回复、工具通知、任务投票与结算。用户消息、从 OpenCode 同步的用户提示、命令回复及更早轮次保留。Telegram 端删除不可撤销，即使随后取消 OpenCode 的回退也无法还原这些消息。
- 只清理插件已记录且与回退目标匹配的消息 ID。升级前未记录的消息不会补删。Telegram 通常只允许删除 48 小时内的消息，删除失败会在回退结果中提示。
- 找不到任何可回退的用户消息时回复 `⚠️ 未找到可回退的用户消息（会话可能已被压缩或清空）。`；暂存失败回复 `⚠️ 回退失败：…`。
- 插件只**暂存**回退（stage），不调用 commit：回退在 OpenCode 侧提交后，该条用户消息及其之后的回复会被撤回，文件恢复到该消息之前的状态；在话题里发送下一条消息时 OpenCode 会自动提交本次回退，随后正常 steer。

### 停止 `/stop`

- 中断所属根/分叉会话及其全部子代理的当前执行，同时取消待回答表单（理由「用户请求停止，已取消表单」）并拒绝待处理权限请求。
- 全部成功回复 `⏹ 已请求停止当前执行。`；若某个会话中断失败，仍会继续中断其余会话，并回复 `⚠️ 停止失败：<首个错误>`。
- `/stop` 只打断当前执行，不回退文件（需要回退请用 `/edit`）。

### 表单 / `question` 工具 → 投票

OpenCode V2 的 `question` 工具通过表单提问（`form.created`，`metadata.kind === "question"`）。插件把表单字段转换为 Telegram 投票或文字提问，表单字段遵循 `when` 条件与 `hidden` 标记；同一话题的多个表单也按队列逐个展示，前一表单提交/结束后才显示下一表单：

| 字段 | 呈现方式 |
| --- | --- |
| `boolean` | 单选投票：`是` / `否` |
| `string` 且带 2–12 个选项 | 单选投票；`custom: true` 时也可直接发送文字自定义回答 |
| `multiselect` 且带 2–12 个选项 | 多选投票；`custom: true` 时也可直接发送文字补充自定义回答 |
| 其它（数字、无选项或选项数不在 2–12 之间的字符串/多选） | 发送文字提示，等待用户直接回复文字 |

- 单选投票点选即提交；多选投票在最后一次点选后等待 `multiSelectSubmitDelayMs` 自动提交（期间可继续调整选择，清空选择会取消本次提交），或发送 `/done` 立即提交。
- 可选字段（`required: false`）可发送 `/skip` 跳过。
- 选项文本超过 100 字符会截断，重复的选项文本自动追加 ` (2)` 等后缀；投票答案始终按**选项索引**映射回原始值，不依赖选项文本。
- 投票发送失败时，该字段自动降级为文字回答。
- 表单进度与已发送投票会持久化。OpenCode 事件流连接/重连时（`syncActiveOnConnect`），插件通过本地 HTTP 服务同步活跃会话、列出待回答表单并恢复未完成的投票。
- OpenCode 侧回答或取消表单后（`form.replied` / `form.cancelled`），对应投票会被删除并停止。
- 当某字段正在等待文字回答（包括接受自定义文字的投票字段）时，该话题内的下一条文字会优先作为表单回答，**不会**触发 steer；只有纯投票、不接受自定义文字的表单才不拦截文字。
- 当所有必填字段都有答案后，插件提交回答并在话题内发送 `✅ 已提交回答：<表单标题>` 及回答摘要（选项值会映射回选项标签）。
- 提交回答失败时会在话题内提示：首次失败且已有回答时会重置进度与投票并提示「请重新回答。」；再次失败则提示发送 `/cancel` 取消表单，或在 OpenCode 中处理。

### 在 Telegram 中发送文字（打断 + steer）

在已映射的话题中发送普通文字（非命令）时，按以下顺序执行：

1. 关闭该话题根会话的所有未处理重试投票；
2. 取消根会话及其子代理的待回答表单（并列出、取消 OpenCode 侧其余表单）；
3. 拒绝根会话及其子代理的待处理权限请求；
4. 中断根会话的当前执行（失败忽略）；
5. 以 `delivery: "steer"` 向根会话发送文字（消息 ID `msg_tg_<chatId>_<messageId>`，`metadata.source = "telegram"`）。

发送失败时在话题内回复 `⚠️ 发送失败：…`。

在绑定会话的话题中直接发送照片或图片文件（JPEG、PNG、WebP、GIF，单张不超过 10 MiB），配文会作为提示词；没有配文时默认使用「请分析这张图片。」。照片选取最大分辨率，原图请以文件方式发送。图片作为新请求提交，需要当前模型支持图片输入。下载失败不会打断正在执行的任务。

以下消息会被忽略：机器人消息、投票消息本身、其他文件、贴纸、来自未允许群组或非白名单用户的消息、未知话题；General 话题支持 `/settings` 和 `/new`。

### 命令

| 命令 | 说明 |
| --- | --- |
| `/help`、`/start` | 显示帮助 |
| `/status` | 显示会话、模型、上下文用量（最近一步上报的 token 数、模型窗口上限和占比）、目录、执行状态及统计、待回答表单、待处理重试数 |
| `/compact` | 请求 OpenCode 在合适的步骤边界压缩当前会话上下文 |
| `/agentmode`、`/am` | 在会话话题中分页选择当前工作区的主 Agent，或用 `/am plan`、`/am build` 直接切换。按钮原地更新，`/status` 可查看当前模式。 |
| `/modellist` | 按提供商分组，点击模型切换当前会话。翻页、返回和切换结果都在原消息中更新。 |
| `/new [目录]` | 在 General 或已绑定话题中创建独立会话和新话题。例如 `/new E:\Projects\demo`。目录必须是 OpenCode 所在机器上已存在的绝对路径。省略参数时，请在 5 分钟内在原话题输入路径，或用 `/cancel` 取消。 |
| `/settings` | **仅 General 话题**：切换中英文、各工具消息与静默通知、TPS 显示，原地更新菜单 |
| `/stop` | 中断所属根会话及全部子代理的当前执行（并取消表单、拒绝权限），回复 `⏹ 已请求停止当前执行。`；失败回复 `⚠️ 停止失败：…` |
| `/M`、`/model` | 不带参数时用投票切换最近使用的 5 个模型；`/M <模型名或 ID>` 直接匹配并切换模型（见「模型切换 `/M`」） |
| `/edit` | 打断当前执行并回退到上一条用户消息，恢复文件并给出原提示词（见「回退 `/edit`」） |
| `/skip` | 跳过当前表单的可选字段 |
| `/done` | 立即提交多选并完成当前表单（必填项未完成时会提示） |
| `/cancel` | 取消当前表单（同时取消 OpenCode 侧表单） |

- 命令可带 `@机器人用户名` 后缀（如 `/status@my_bot`）；如果 `@` 的是其他机器人则忽略该消息。
- 未识别的斜杠命令（如 `/foo`）按普通文字处理（会触发 steer）。
- `/skip`、`/done`、`/cancel` 在没有待回答表单时回复 `ℹ️ 当前没有等待回答的表单。`。

### 白名单与安全

- 所有入站消息与投票回答都要求：来自允许的群组（`allowedChatIds`，默认仅 `chatId`）且发送者在 `allowedUserIds` 中（或显式 `allowAllUsers: true`）。
- `allowedUserIds` 为空且未设置 `allowAllUsers: true` 时插件拒绝启动（fail-closed），不会默认放行任何人。
- 投票选项到答案的映射按索引完成，不依赖选项文本。
- 配置校验错误信息不会包含 Bot Token。
- 建议通过环境变量或文件提供 Token，避免把 Token 明文提交到版本库。

### 日志

- 插件不向 stdout/stderr 输出任何内容（避免干扰 OpenCode TUI），日志写入 JSONL 文件，默认 `%TEMP%\O2TG.log`（即 `os.tmpdir()/O2TG.log`）。
- 文件超过 2 MB 时轮转为 `<日志文件>.1`（只保留一份历史）。
- 每条日志包含 `time`、`level`、`event` 及附加字段。查看最近日志：

  ```powershell
  Get-Content "$env:TEMP\O2TG.log" -Tail 50
  ```

- 排查连接问题时可把 `logLevel` 设为 `debug`。

### 状态存储

插件运行时不向被监听的插件目录写入任何文件，所有状态保存在 OpenCode 插件存储 `ctx.storage` 中，键前缀为 `tg/`：

| 键 | 内容 |
| --- | --- |
| `tg/offset` | Telegram `getUpdates` 的下一个 offset |
| `tg/session/<sessionID>` | 会话记录（类型 root/fork/child、chatId、threadId、话题名、标题、agent、目录、当前模型、最后一条用户提示的 inboxID 与文本、父会话等） |
| `tg/poll/<pollId>` | 表单字段对应的 Telegram 投票记录（选项值、标签、消息 ID、是否已关闭） |
| `tg/retry/<pollId>` | 重试投票记录（根会话、目标会话、是否已处理） |
| `tg/form/<formID>` | 表单回答进度与已跳过字段 |
| `tg/models/recent` | 最近使用的模型列表（最多 10 个，含 providerID、id、variant、name、usedAt） |
| `tg/modelpoll/<pollId>` | `/M` 模型投票记录（候选模型、标签、消息 ID、根/目标会话、是否已处理） |

同一 OpenCode 进程内多个工作区位置共用同一个运行时（一个 Telegram 轮询器 + 一个 OpenCode 事件订阅），最后一个位置卸载时停止轮询并释放事件流。事件流断开后按 1s → 2s → 4s → 8s → 15s 退避重连，重连收到 `server.connected` 后执行活跃会话/表单同步。

## 开发与测试

```powershell
npm install          # 安装依赖
npm run typecheck    # tsc --noEmit
npm test             # node --test --experimental-strip-types "test/*.test.ts"
npm run build        # 输出 dist/*.js 与 *.d.ts（相对导入改写为 .js）
npm run check        # typecheck + test + build
```

目录结构：

```text
src/
  index.ts       插件入口（Plugin.define、单例运行时、事件循环与轮询器生命周期）
  config.ts      配置解析与校验（ConfigError、白名单判断、密钥间接引用）
  gateway.ts     核心编排：话题路由、事件镜像、重试投票、steer、命令、水合（hydration）
  forms.ts       表单 → 投票状态机（字段规划、多选防抖、文字回答、恢复、提交/取消）
  opencode.ts    OpenCodeFormsClient（本地 HTTP）与 CtxOpenCodePort（ctx + HTTP）
  telegram.ts    TelegramClient（Bot API，含 Rich Messages 与静默发送）与 TelegramPoller（长轮询）
  store.ts       BotStore（基于 ctx.storage 的持久化）
  models.ts      模型引用解析、标签与 `/M` 查询匹配
  format.ts      文本/话题名/统计/投票/Shell/回退文案格式化与分片
  logger.ts      JSONL 文件日志（2 MB 轮转）
  types.ts       端口接口与共享类型
test/             node:test 单元测试与集成测试（使用内存存储与 Fake Telegram / Fake OpenCode）
```

测试使用 Node 的 `--experimental-strip-types` 直接运行 TypeScript，因此源码中不能使用 TypeScript 参数属性、`enum`、`namespace` 等需要转译的语法。

## 故障排查

| 现象 | 排查方向 |
| --- | --- |
| 日志出现 `config.invalid` | 检查 `chatId`、`allowedUserIds`、Token 是否配置；错误详情在日志的 `error` 字段 |
| 日志出现 `telegram.get_me.failed` 或 `getUpdates` 失败 | Token 是否正确、网络能否访问 `api.telegram.org`（或 `apiBaseUrl`） |
| 话题没有创建 | Bot 是否为群管理员并拥有「管理话题」权限；群组是否开启 Topics；查看日志中 `topic.create` / `createForumTopic` 相关警告 |
| 在话题里发消息没反应 | 是否在已映射的话题（而非 General 话题）中发送；发送者是否在 `allowedUserIds`；消息是否为文本；`chatId` 是否与群组 ID 一致 |
| 表单投票没有出现或回答失败 | 检查服务文件（`~/.local/state/opencode/service.json`）是否存在且 `url`/`password` 正确，或配置 `opencodeUrl`/`opencodePassword`；日志中查看 `opencode.*`、`form.*`、`hydrate.*` 警告 |
| 重启后没有恢复进行中的表单 | 确认 `syncActiveOnConnect` 未设为 `false`，且本地 HTTP 服务可访问 |
| 多选投票提交太快/太慢 | 调整 `multiSelectSubmitDelayMs`，或直接发送 `/done` 立即提交 |
| 没有收到 Shell 通知 | 确认 `shellNotifications` 未设为 `false`；Shell 通知是静默消息，不会响铃或弹出通知，但消息应出现在话题中；查看日志是否有 `telegram.send.failed` |
| 助手回复没有 Markdown 格式 | 查看日志是否有 `telegram.rich_message.fallback`（`sendRichMessage` 被拒绝或 Bot API 不支持，已自动降级为纯文本）；确认 `richMessages` 未设为 `false` |
| `/M` 提示获取模型列表失败 | 检查本地 OpenCode 服务（`opencodeUrl` / `opencodePassword` 或服务文件）是否可访问；`/M` 不带参数的投票不依赖模型列表 |
| `/edit` 提示回退失败 | 查看日志中的 `gateway.edit.*`；忙碌错误会自动重试，仍失败时确认本地 HTTP 服务可用；提示找不到用户消息时会话可能已被压缩/清空且插件未跟踪到上一条用户提示 |

## 已知限制

- Telegram 图片按单条消息处理，相册不会合并；语音、贴纸等其他附件不会转发。
- 不显示思考/推理过程（`session.reasoning.*`），也不展示助手文本的流式增量（仅在 `session.text.ended` 时发送完整文本）。
- 权限申请通过非匿名单选投票确认，第一位获准用户的有效选择生效：「仅允许本次」或「拒绝」。子代理申请发到所属话题。发送新提示、选择重试、`/stop` 或 `/edit` 时仍会拒绝待处理的权限请求。
- 工具活动仅展示读取与编辑/写入/补丁类工具及工具失败，其它工具调用不展示。
- 助手回复默认通过 Rich Messages 渲染 Markdown；若 Telegram Bot API 不支持或拒绝 `sendRichMessage`，会自动降级为纯文本（不再渲染格式），并记录 `telegram.rich_message.fallback`。
- Shell 通知默认静默发送（`disable_notification: true`），可以按工具调整；输出过长时截断到 2500 字符。
- `/M` 的「最近使用的模型」只记录插件运行期间收到的 `session.created`、`session.model.selected` 事件与成功的 `/M` 切换，不回溯 OpenCode 的历史会话。
- `/edit` 依赖 OpenCode 的 stage revert 接口，只暂存回退而不提交（commit）；在 OpenCode 中提交或发送下一条消息后才真正移除该轮消息。上下文被压缩且没有插件跟踪记录时无法回退。
- 会话删除后对应 Telegram 话题不会被删除（仅停止更新）。
- 依赖 OpenCode V2 `2.6.7` 的事件名与本地 HTTP 接口（`/api/session/active`、`/api/session/{id}/form*`、`/api/model`、`/api/session/{id}/context`、`/api/session/{id}/model`、`/api/session/{id}/revert/stage`）；升级 OpenCode 后如接口变化需同步调整 `src/opencode.ts` 与 `src/gateway.ts`。
- 一个 OpenCode 进程内的所有工作区位置共用同一个 Telegram 群组与话题空间（以 `ctx.storage` 中的会话映射为准）。
