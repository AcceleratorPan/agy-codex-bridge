// Adapted from cc-subagent-bridge/hooks/backends/{shared,codex/policy,codex/report}.ts.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const PREFIX = 'agy-subagent-'
const sessionHeader = /^\s*[@/]codex(?=\s|$)((?:[ \t]+(?:name=\S+|new(?=\s|$)))*)/i

function agyPermissions(readOnly) {
  const dir = process.env.PLUGIN_DATA
  const file = dir && path.resolve(dir, '../../settings.json')
  const settings = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
  // agy does not include session flags in MCP metadata. Only use argv to restrict access.
  const args = dir ? spawnSync('ps', ['-ww', '-p', String(process.ppid), '-o', 'args='], { encoding: 'utf8' }).stdout : ''
  const mode = settings.agentMode
  if (readOnly || mode === 'plan' || /(?:^|\s)--mode[= ]plan\b/.test(args) || settings.toolPermission === 'strict') {
    return { sandbox: 'read-only', approvalPolicy: 'never' }
  }
  const unrestricted = settings.toolPermission === 'always-proceed' && settings.allowNonWorkspaceAccess === true
    && !settings.permissions?.deny?.length && !settings.permissions?.ask?.length
    && args && !settings.enableTerminalSandbox && !/(?:^|\s)--(?:sandbox|settings)\b/.test(args)
  if (unrestricted) return { sandbox: 'danger-full-access', approvalPolicy: 'never' }
  if (mode === 'auto' || /(?:^|\s)--mode[= ]auto\b/.test(args)) return { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' }
  return { sandbox: 'workspace-write', approvalPolicy: 'never' }
}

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

export function runRequest({ prompt = '', description = '', cwd, threadId, controlSocket, sandbox }) {
  const rawPrompt = String(prompt ?? '')
  const policy = {
    cwd, model: 'gpt-6.3-astra', effort: 'medium', serviceTier: 'default',
    ...agyPermissions(sandbox === 'read-only' || /^\[read-only\]/i.test(description)),
  }
  if (/^(?:\/codex|[@/]codex\s+status)$/i.test(rawPrompt.trim())) return { ...policy, op: 'status', prefix: PREFIX }

  const request = {
    ...policy,
    op: 'run', threadId, controlSocket,
    input: rawPrompt,
    agyTools: true,
    developerInstructions: [
      'You are a Codex subagent of Antigravity (agy). Do the delegated task and incorporate follow-up messages.',
      'For essential clarification ask your lead via request_user_input or send_message.',
      'Report results, changed files, verification and open issues in your final reply.',
    ].join(' '),
  }
  const header = sessionHeader.exec(rawPrompt)
  if (header) request.input = rawPrompt.slice(header[0].length).trimStart()
  if (!threadId) {
    const options = header?.[1] || ''
    const name = /\sname=(\S+)/i.exec(options)?.[1]
    request.name = sessionName(name || String(description ?? '').replace(/^\[read-only\]\s*/i, ''))
    request.reuseName = Boolean(name && !/\snew\b/i.test(options))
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
