// Adapted from cc-subagent-bridge/hooks/backends/{shared,codex/policy,codex/report}.ts.
const PREFIX = 'agy-subagent-'
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']

const KNOWN_OPTION_KEYS = new Set(['new', 'name', 'model', 'effort', 'fast', 'sandbox'])

function sessionName(text) {
  const slug = String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .trim()
    .replace(/^agy-subagent-/, '')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-/, '')
    .match(/^.{0,48}/u)[0]
    .replace(/-$/, '')
  return PREFIX + (slug || 'agent')
}

export function runRequest({ prompt = '', description = '', cwd, threadId, controlSocket }) {
  const rawPrompt = String(prompt ?? '')
  const codexPath = process.env.AGY_CODEX_PATH?.trim() || 'codex'
  if (/^(?:\/codex|[@/]codex\s+status)$/i.test(rawPrompt.trim())) return { op: 'status', cwd, codexPath, prefix: PREFIX }

  const envSandbox = process.env.AGY_CODEX_SANDBOX?.trim()
  const envApproval = process.env.AGY_CODEX_APPROVAL?.trim()
  const envFast = process.env.AGY_CODEX_FAST?.trim()
  const request = {
    op: 'run', cwd, codexPath, threadId, controlSocket,
    input: rawPrompt,
    agyTools: true,
    developerInstructions: [
      'You are a Codex subagent of Antigravity (agy). Do the delegated task and incorporate follow-up messages.',
      'For essential clarification ask your lead via request_user_input or send_message.',
      'Report results, changed files, verification and open issues in your final reply.',
    ].join(' '),
    sandbox: envSandbox === 'read-only' ? 'read-only' : 'workspace-write',
    approvalPolicy: 'never',
  }
  if (envApproval === 'auto-review') {
    request.approvalPolicy = 'on-request'
    request.approvalsReviewer = 'auto_review'
  }
  if (envFast === 'on') request.serviceTier = 'priority'
  if (envFast === 'off') request.serviceTier = 'default'
  let name
  let fresh = false
  const directive = /^\s*[@/]codex(?=\s|$)([^\n]*)(?:\n|$)/i.exec(rawPrompt)
  if (directive) {
    const line = directive[1].trim()
    const body = rawPrompt.slice(directive[0].length).trimStart()
    request.input = body
    for (const token of line.matchAll(/\S+/g)) {
      const [rawKey, ...rest] = token[0].split('=')
      const key = rawKey.toLowerCase()
      const value = rest.join('=')
      const lower = value.toLowerCase()
      if (key === 'new' && !rest.length) fresh = true
      else if (key === 'name' && value) name = value
      else if (key === 'model' && value) request.model = value
      else if (key === 'effort' && EFFORTS.includes(lower)) request.effort = lower
      else if (key === 'fast' && /^(on|off|true|false)$/.test(lower)) request.serviceTier = /^(on|true)$/.test(lower) ? 'priority' : 'default'
      else if (key === 'sandbox' && lower === 'read-only') request.sandbox = 'read-only'
      else if (!rest.length || !KNOWN_OPTION_KEYS.has(key)) {
        request.input = [line.slice(token.index), body].filter(Boolean).join('\n')
        break
      }
    }
  }
  if (!threadId) {
    request.name = sessionName(name || description)
    request.reuseName = Boolean(name && !fresh)
    const model = process.env.AGY_CODEX_MODEL?.trim()
    if (!request.model && model && model !== 'inherit') request.defaultModel = model
    const effort = process.env.AGY_CODEX_EFFORT?.trim().toLowerCase()
    if (!request.effort && EFFORTS.includes(effort)) request.defaultEffort = effort
  }
  return request
}

const tokens = n => {
  const num = Number(n ?? 0)
  if (!Number.isFinite(num)) return '0'
  return num >= 1000 ? (num / 1000).toFixed(num >= 10000 ? 0 : 1) + 'k' : String(num)
}

export function formatReport(final, thread) {
  const body = String(final?.text ?? '').trim()
  let report = body || '(codex finished without a final message)'
  if (final?.status !== 'completed') {
    report = final?.status === 'interrupted' ? '⚠ The codex turn was interrupted.' : `⚠ The codex turn failed: ${final?.error ?? final?.status ?? 'unknown'}`
    if (body) report += `\n\nLast message:\n${body}`
  }
  if (!thread) return report
  const parts = [`codex session ${thread.name ?? '(unnamed)'}`, `thread ${thread.threadId}`]
  const model = [thread.model, thread.effort].filter(Boolean).join('/')
  if (model) parts.push(model)
  if (thread.serviceTier === 'priority') parts.push('fast')
  if (thread.sandbox) parts.push(`sandbox ${thread.sandbox}`)
  const usage = final?.usage
  if (usage) parts.push(`session tokens ${tokens(usage.inputTokens)} in (${tokens(usage.cachedInputTokens)} cached) / ${tokens(usage.outputTokens)} out`)
  if (thread.path) parts.push(`rollout ${thread.path}`)
  return `${report}\n\n[agy-codex-bridge] ${parts.join(' · ')}`
}
