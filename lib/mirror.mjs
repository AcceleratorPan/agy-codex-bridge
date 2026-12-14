// Adapted from cc-subagent-bridge/hooks/core/mirror.ts for read-only MCP results.
export function mirrorCommand({ command, status, exitCode, output }) {
  const call = { tool: 'codex_bash', input: { command } }
  if (status === undefined) return call
  let error
  if (status === 'declined') error = 'Command declined by the codex sandbox'
  else if (status === 'failed' || (exitCode != null && exitCode !== 0)) {
    error = exitCode == null ? 'Command failed' : `Exit code ${exitCode}`
  }
  call.text = [error ? `FAILED ${error}` : 'RESULT Bash', `$ ${command}`, output].filter(Boolean).join('\n')
  return call
}

function quotePath(path) {
  const operand = path.startsWith('-') ? `./${path}` : path
  return '"' + operand.replace(/["\\$`]/g, '\\$&') + '"'
}

export function* mirrorPatch({ changes, status }) {
  const failed = status === 'failed' || status === 'declined'
  const result = (name, detail) => `${failed ? "FAILED codex's patch " + status : 'RESULT ' + name}\n${detail}`
  const bash = command => ({ tool: 'codex_bash', input: { command }, text: result('Bash', `$ ${command}`) })
  for (const { path, kind, diff, movePath } of changes) {
    const input = { file_path: path }
    if (kind === 'add') {
      yield { tool: 'codex_write', input, text: result('Write', `${path}\n${diff}`) }
    } else if (kind === 'delete') {
      yield bash(`rm ${quotePath(path)}`)
    } else {
      for (const hunk of diff.split(/(?=^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/m)) {
        if (hunk.startsWith('@@')) yield { tool: 'codex_edit', input, text: result('Edit', `${path}\n${hunk}`) }
      }
      if (movePath) yield bash(`mv ${quotePath(path)} ${quotePath(movePath)}`)
    }
  }
}
