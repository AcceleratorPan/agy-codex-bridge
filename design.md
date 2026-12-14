# 架构与接口

## 参考项目

`cc-subagent-bridge/hooks/register.ts` 向 `core/bridge.ts` 注入两种后端。Claude 的 `session.start` 注册代理和命令，`agent.spawn` 关联代理，`turn.step` 替代模型调用，`session.send` 转发消息，终止事件取消执行。Runner 消费 helper 的 JSONL，mirror 将已执行的操作映射回宿主，persistence 记住线程。Codex adapter 组合 shared、policy 和 report 中的指令、选项与报告。

独立的 `bin/codex-agent.mjs` 通过 stdio JSON-RPC 操作 Codex app-server。它实现按目录找线程、命名锁、续接、steer、interrupt、提问、动态工具、rollout 补录和用量。复用这层及其 IO、问题与命名逻辑，随插件打包并保留 MIT 许可。运行时不依赖参考目录。

## agy 适配

[自定义子代理](https://antigravity.google/docs/subagents/)允许使用宿主模型和 MCP。[生命周期钩子](https://antigravity.google/docs/hooks/)提供调用参数、结果和会话身份，不提供替换模型单步的接口。目标为本机验证的 agy 1.5.30。使用 Node.js 内置模块和 Unix socket。

1. 主代理自行选择子代理类型。PostToolUse 在主代理成功调用 `invoke_subagent` 后，按返回的子会话 ID 登记 `TypeName: "codex"` 的 Prompt、Role 和实际 workspace。兼容单项参数与 Subagents 数组。
2. 原生 `codex` 子代理只负责调用 `mcp_agy-codex-bridge_bridge_codex_turn` 和转发消息。MCP 从 agy 的 `_meta` 取得会话、根会话和 artifacts 目录，仅读取匹配的委派。工具不接收自行指定的任务、目录或线程。无匹配记录时不启动 helper。
3. PostToolUse 将发往已登记子代理的 `send_message`、`manage_subagents` 停止操作写入同一信箱。MCP 运行时消费消息并通过 helper 的私有 socket 转发。已结束的正常线程收到消息后沿用 threadId，交界处的未投递消息留给下一轮。原生列表继续由 agy 管理。
4. 有 progressToken 时按事件发送 MCP notifications/progress。agy 1.5.30 的子代理详情页只显示工具结果，因此首批事件合并 2 秒后返回 RUNNING 预览，后续预览间隔至少 60 秒。消息、问题和结束事件立即返回，静默 55 分钟后续等一次（MCP 超时为 3600 秒）。执行事件追加到信箱目录下的 execution.jsonl，结束时在报告中附上日志路径。子代理按结果转发 Codex 的 send_message，回传调用结果。问题转给主代理，使用 `@bridge-answer <id>` 加换行和 JSON 对象或 null 在同一轮回答。报告携带线程元数据。收到停止或宿主断开时清理进程。`/codex` 技能和 `@codex status` 使用同一个查询，返回运行参数和当前项目的 agy-subagent-* 线程。

## 模块约定

- `lib/policy.mjs` 导出 `runRequest({prompt, description, cwd, threadId, controlSocket, sandbox})`，返回 helper 的 run 或 status 请求。`formatReport(final, thread)` 返回文本。helper 输出及四个控制端点沿用参考项目。
- `lib/inbox.mjs` 导出同步函数 `inbox(meta)`，根据 MCP 的 `antigravity.google/{artifacts_dir,conversation_id,root_conversation_id}` 定位信箱目录，未登记返回 undefined。`take(dir)` 按先后顺序取出并删除待处理事件，返回数组。钩子是唯一生产者，MCP 是消费者。事件为 `{type:"start",prompt,description,cwd}`、`{type:"message",text}`、`{type:"stop"}`。信箱放在根会话的 .system_generated/agy-codex/<子会话ID>/，线程信息可另存于该目录下的 thread.json。
- `bin/server.mjs` 实现 stdio MCP。`codex_turn` 的可选参数 `callId`、`error` 用于确认转发成功或报告失败。返回文本说明下一步，包括是否再次调用、是否转发或已完成。
- `runRequest` 固定模型、推理强度和服务层级。每次请求按 agy 权限映射沙箱，计划和只读任务由主代理在 Role 中标记 `[read-only]`。已保存的只读限制在续接时保留。
