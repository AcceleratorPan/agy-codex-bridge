import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { formatReport, runRequest } from '../lib/policy.mjs'

test('session headers only resume a requested name', () => {
  const named = runRequest({ prompt: '@codex name=登录-Fix\nFix it' })
  assert.equal(named.input, 'Fix it')
  assert.equal(named.name, 'agy-subagent-登录-fix')
  assert.equal(named.reuseName, true)
  assert.equal(runRequest({ prompt: '@codex name=x new\nHi' }).reuseName, false)
  assert.equal(runRequest({ prompt: '@codex name=x\nHi', threadId: 't1' }).name, undefined)
  const plain = runRequest({ prompt: 'Explain @codex', description: 'Some task!' })
  assert.equal(plain.name, 'agy-subagent-some-task')
  assert.equal(plain.reuseName, false)
  assert.equal(plain.input, 'Explain @codex')
  assert.equal(runRequest({ prompt: '@codex 检查登录问题' }).input, '检查登录问题')
  assert.equal(runRequest({ prompt: '@codex status', cwd: '/p' }).prefix, 'agy-subagent-')
})

test('fixed model, effort and normal service on start, resume and status', () => {
  for (const task of [{ prompt: '@codex model=other effort=low fast=on\nCheck' }, { threadId: 't' }, { prompt: '@codex status' }]) {
    const req = runRequest(task)
    assert.equal(req.model, 'gpt-6.3-astra')
    assert.equal(req.effort, 'medium')
    assert.equal(req.serviceTier, 'default')
  }
})

test('agy permissions map to Codex on each request and cannot override read-only work', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-permissions-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const env = process.env
  try {
    process.env = { ...env, PLUGIN_DATA: path.join(dir, 'plugin_data', 'agy-codex-bridge') }
    const set = settings => fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings))
    set({ agentMode: 'accept-edits' })
    assert.equal(runRequest({}).sandbox, 'workspace-write')
    set({ agentMode: 'auto' })
    assert.equal(runRequest({}).approvalsReviewer, 'auto_review')
    const open = { toolPermission: 'always-proceed', allowNonWorkspaceAccess: true }
    set(open)
    assert.equal(runRequest({}).sandbox, 'danger-full-access')
    assert.equal(runRequest({ description: '[read-only] Audit' }).sandbox, 'read-only')
    set({ ...open, enableTerminalSandbox: true })
    assert.equal(runRequest({}).sandbox, 'workspace-write')
    set({ ...open, agentMode: 'plan' })
    assert.equal(runRequest({ threadId: 't' }).sandbox, 'read-only')
    set({ toolPermission: 'strict' })
    assert.equal(runRequest({}).sandbox, 'read-only')
  } finally {
    process.env = env
  }
})

test('reports include usage and the thread, and retain failure details', () => {
  const report = formatReport({
    status: 'completed', text: 'Done', usage: { inputTokens: 1200, cachedInputTokens: 200, outputTokens: 80 },
  }, { name: 'agy-subagent-task', threadId: 'abc', model: 'gpt-x', effort: 'high', sandbox: 'read-only', path: '/rollout' })
  assert.match(report, /^Done\n\n\[agy-codex-bridge\] codex session agy-subagent-task · thread abc · gpt-x\/high · sandbox read-only · session tokens 1.2k in \(200 cached\) \/ 80 out · rollout \/rollout$/)
  assert.match(formatReport({ status: 'failed', error: 'rate limited' }), /failed: rate limited/)
  assert.match(formatReport({ status: 'interrupted', text: 'partial' }), /interrupted[\s\S]*partial/)
})
