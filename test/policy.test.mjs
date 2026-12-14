import assert from 'node:assert/strict'
import test from 'node:test'
import { formatReport, runRequest } from '../lib/policy.mjs'

test('directives select settings, strip the header and only resume a requested name', () => {
  const named = runRequest({ prompt: '@codex model=gpt-x name=登录-Fix effort=high fast=on sandbox=read-only\nFix it' })
  assert.equal(named.input, 'Fix it')
  assert.equal(named.name, 'agy-subagent-登录-fix')
  assert.equal(named.reuseName, true)
  assert.equal(named.model, 'gpt-x')
  assert.equal(named.effort, 'high')
  assert.equal(named.serviceTier, 'priority')
  assert.equal(named.sandbox, 'read-only')
  assert.equal(runRequest({ prompt: '@codex name=x new\nHi' }).reuseName, false)
  assert.equal(runRequest({ prompt: '@codex name=x\nHi', threadId: 't1' }).name, undefined)
  const plain = runRequest({ prompt: 'Explain @codex', description: 'Some task!' })
  assert.equal(plain.name, 'agy-subagent-some-task')
  assert.equal(plain.reuseName, false)
  assert.equal(plain.input, 'Explain @codex')
  assert.equal(runRequest({ prompt: '@codex 检查登录问题' }).input, '检查登录问题')
  assert.equal(runRequest({ prompt: '@codex status', cwd: '/p' }).prefix, 'agy-subagent-')
})

test('explicit settings apply to new threads, directives win and status uses the same executable', () => {
  const env = process.env
  try {
    process.env = {
      ...env, AGY_CODEX_PATH: '/custom/codex', AGY_CODEX_MODEL: 'default-model',
      AGY_CODEX_EFFORT: 'high', AGY_CODEX_FAST: 'on', AGY_CODEX_APPROVAL: 'auto-review',
    }
    const request = runRequest({ prompt: 'Check' })
    assert.equal(request.codexPath, '/custom/codex')
    assert.equal(runRequest({ prompt: '@codex status' }).codexPath, request.codexPath)
    assert.equal(request.defaultModel, 'default-model')
    assert.equal(request.defaultEffort, 'high')
    assert.equal(request.serviceTier, 'priority')
    assert.equal(request.approvalPolicy, 'on-request')
    assert.equal(request.approvalsReviewer, 'auto_review')
    const custom = runRequest({ prompt: '@codex model=other effort=low fast=off\nCheck' })
    assert.equal(custom.model, 'other')
    assert.equal(custom.effort, 'low')
    assert.equal(custom.serviceTier, 'default')
    const resumed = runRequest({ prompt: 'Next', threadId: 't1' })
    assert.equal(resumed.defaultModel, undefined)
    assert.equal(resumed.defaultEffort, undefined)
  } finally {
    process.env = env
  }
})

test('the directive cannot raise either sandbox ceiling', () => {
  const saved = process.env.AGY_CODEX_SANDBOX
  try {
    delete process.env.AGY_CODEX_SANDBOX
    assert.equal(runRequest({ prompt: '@codex sandbox=danger-full-access\nx' }).sandbox, 'workspace-write')
    process.env.AGY_CODEX_SANDBOX = 'read-only'
    assert.equal(runRequest({ prompt: '@codex sandbox=workspace-write\nx' }).sandbox, 'read-only')
  } finally {
    if (saved === undefined) delete process.env.AGY_CODEX_SANDBOX
    else process.env.AGY_CODEX_SANDBOX = saved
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
