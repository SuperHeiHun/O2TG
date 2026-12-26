# 更新日志

## v1.0.0

适配 OpenCode V2 2.6.7，插件 ID 为 `O2TG`。下载 `opencode-telegram-bot-1.0.0.zip`，解压后按 README 配置 Telegram 机器人和用户白名单。升级已有安装时请保留自己的 `O2TG.toml`。

- 在会话话题使用 `/agentmode` 或 `/am` 选择主 Agent，支持 `/am plan` 直接切换。
- 使用 `/settings` 即时切换简体中文与英文，所有设置按钮均编辑原菜单消息。`O2TG.toml` 的 `language` 提供默认语言。
- 在 General 或会话话题中使用 `/new` 指定工作区目录，创建独立会话和对应话题。
- 每个根会话对应一个 Telegram 话题，支持双向文字消息、Markdown 回复和图片输入。
- 用 `/modellist` 按提供商选择模型，用 `/stop` 停止执行，用 `/edit` 回退上一条提示。
- 通过 Telegram 投票确认单次权限申请，在 `/status` 查看上下文用量与窗口占比。
- 在话题内回答多步表单、处理重试投票，查看 Shell 输出、工具活动和压缩摘要。
- 结算前在同一条消息中分别折叠编辑文件、修改目录和读取文件，结算时显示首字耗时及速度统计。
- 支持独立 TOML 配置，在 General 话题用 `/settings` 调整静默通知和 TPS 显示。

**图片限制**：需使用视觉模型；单张最多 10 MiB，相册按单条消息处理。
