---
name: codex
description: Only for the explicit /codex command to list this project's Codex subagent sessions and settings. Do not select for general tasks or mentions of Codex.
---

For `/codex` or `/codex status`, use `invoke_subagent` with TypeName `codex`, Role `Codex session list` and exactly `@codex status` as Prompt. Wait for its message and show the settings and project sessions. This is a query, so do not start a coding task.
