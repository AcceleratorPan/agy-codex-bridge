# agy-codex-bridge

让 Antigravity CLI（agy）按需把任务交给本机 Codex。只有用户明确指定 Codex 子代理时才使用它。一般的「派个子代理检查测试」仍由 agy 自行委派。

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
- 「用子代理审查改动。」由 agy 照常选择自己的子代理。

可在首行传递 Codex 选项，下一行写任务。

```text
@codex name=login effort=high sandbox=read-only
检查登录测试，给出失败用例和原因。
```

同项目再次指定 `name=login` 会恢复上下文。加 `new` 强制新建。不指定 `name` 时按任务描述生成新名称。还支持 `model=<模型 ID>`、`effort=low|medium|high|xhigh|max|ultra` 和 `fast=on|off`，具体取值由本机 Codex 支持的模型决定。

通过 `/codex` 或 `@codex status` 查询本项目会话和配置。也可在终端执行 `codex resume agy-subagent-login`。

## 消息与中断

在 agy 的子代理列表中查看任务。给同一个子代理发消息即可追加要求，完成后发送会续接原线程。停止该子代理会中断执行。Codex 发来的问题由主代理根据上下文回答，必要时再询问用户。

agy 使用一个原生子代理转发消息，因此会消耗 agy 模型调用。实际工作由 Codex 完成。命令和文件变更显示在子代理的 MCP 结果中。最终报告包含 Codex 线程 ID 和可用的 rollout 路径。

## 配置

Codex 使用独立权限。agy 不向插件传递当前权限模式，也不会逐条审批 Codex 内部命令。需要只读时指定 `sandbox=read-only`。要对整次 agy 会话强制只读，可执行 `AGY_CODEX_SANDBOX=read-only agy`。

启动 agy 前可设置以下环境变量。

| 变量 | 用途 |
| --- | --- |
| `AGY_CODEX_PATH` | Codex 可执行文件路径，默认为 PATH 中的 `codex` |
| `AGY_CODEX_MODEL`、`AGY_CODEX_EFFORT` | 新线程的默认模型和推理强度，省略时使用 Codex 配置 |
| `AGY_CODEX_FAST` | `on` 或 `off`，省略时使用 Codex 配置 |
| `AGY_CODEX_SANDBOX` | 默认 `workspace-write`，可收紧为 `read-only` |
| `AGY_CODEX_APPROVAL` | 默认 `never`，可设为 `auto-review` 使用 Codex 自动审核 |

## 开发

```sh
agy plugin validate .
node --test test/*.test.mjs
```

Codex helper 和测试替身改编自 [cc-subagent-bridge](https://github.com/AcceleratorPan/cc-subagent-bridge)，保留原项目的 [MIT 许可](LICENSE)。
