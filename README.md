# agy-codex-bridge

让 Antigravity CLI（agy）的主代理根据任务选择子代理。选择 `codex` 时，插件将任务交给本机 Codex。

## 安装

需要 macOS 或 Linux、Node.js 18+、已登录的 agy 和支持 `app-server` 的 Codex CLI。确保 `node`、`codex` 在 agy 的 PATH 中。

### 从 GitHub 安装

在任意目录运行：

```sh
agy plugin install https://github.com/AcceleratorPan/agy-codex-bridge
```

### 从 Marketplace 界面安装

先克隆仓库：

```sh
git clone https://github.com/AcceleratorPan/agy-codex-bridge.git
```

在 agy 中输入 `/plugin`，切换到 **Discover**，选择 **Install from local directory…**，填入克隆目录的绝对路径。插件目前通过 GitHub 分发，Google 的合作伙伴目录需经审核收录。见 [Antigravity Marketplace 文档](https://antigravity.google/docs/marketplace/#discover-tab)。

### 从本地目录安装

在插件目录运行：

```sh
agy plugin install "$PWD"
```

以上方式都安装到 `~/.gemini/config/plugins/agy-codex-bridge/`。同一用户从任意目录启动的 agy 会话都会加载插件，已打开的窗口可退出后重新启动。用 `agy plugin list` 查看启用状态。

只在某个项目使用时，可以把整个插件目录放到该项目的 `.agents/plugins/agy-codex-bridge/`。

## 用法

- 「用 Codex 子代理定位登录测试失败的原因，只读检查。」
- 「让 Codex subagent 修复这个问题并运行相关测试。」
- 「使用 Codex 优化 bubble-wrap.html。」

可在首行指定会话名称，下一行写任务。

```text
@codex name=login
检查登录测试，给出失败用例和原因。
```

同项目再次指定 `name=login` 会恢复上下文。加 `new` 强制新建。不指定 `name` 时按任务描述生成新名称。

通过 `/codex` 或 `@codex status` 查询本项目会话。也可在终端执行 `codex resume agy-subagent-login`。

## 消息与中断

在 agy 的子代理列表中查看任务。给同一个子代理发消息即可追加要求，完成后发送会续接原线程。停止该子代理会中断执行。Codex 提问时，主代理会优先根据任务上下文直接回复，只有缺少必要信息时才询问用户。

工具调用、命令输出、文件差异和中间文本写入本地 `execution.jsonl`，不会为了展示这些内容额外调用 Gemini。原生子代理启动、双向通信、问答和最终报告仍会使用 agy 模型。报告附有执行日志路径、Codex 线程 ID 和可用的 rollout 路径。

## 运行方式

固定调用 PATH 中的 `codex app-server`。新建和续接会话都使用 `gpt-6.3-astra`、`medium` 推理强度和普通服务层级（Fast 关闭）。

插件根据 [agy 执行模式](https://antigravity.google/docs/cli/modes/)及[权限设置](https://antigravity.google/docs/settings/)映射 Codex 沙箱，按以下顺序匹配。

| agy 权限 | Codex 沙箱 |
| --- | --- |
| 计划模式、严格权限或只读任务 | `read-only` |
| 始终允许工具、允许访问工作区外、未启用终端沙箱，且没有 ask 或 deny 规则 | `danger-full-access` |
| 其他情况 | `workspace-write`，auto 模式使用 Codex 自动审核 |

agy 没有向插件传递完整的实时权限。插件每次启动或续接时读取 agy 的 `settings.json`，从父进程参数识别 `--mode plan`、`--mode auto` 和 `--sandbox`。使用 `--settings` 或无法读取启动参数时不会授予完全访问。agy 的逐条审批和命令规则无法直接转交给 Codex。

## 开发

```sh
agy plugin validate .
node --test test/*.test.mjs
```

Codex helper 和测试替身改编自 [cc-subagent-bridge](https://github.com/AcceleratorPan/cc-subagent-bridge)，保留原项目的 [MIT 许可](LICENSE)。
