---
name: codex
description: Only for the explicit /codex or /codex status command to list this project's Codex subagent sessions.
---

For `/codex` or `/codex status`, use `invoke_subagent` with TypeName `codex`, Role `Codex session list` and exactly `@codex status` as Prompt. Wait for its message and show the project sessions. This is a query, so do not start a coding task.
