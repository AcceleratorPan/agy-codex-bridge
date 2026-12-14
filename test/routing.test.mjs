import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { inbox, take } from '../lib/inbox.mjs'
import { runRequest } from '../lib/policy.mjs'

const hook = fileURLToPath(new URL('../bin/hook.mjs', import.meta.url))
const codex = { TypeName: 'codex', Role: 'Check API', Prompt: 'Review auth' }
const native = { TypeName: 'research', Role: 'Read docs', Prompt: 'Check API docs' }
const root = { conversationId: 'main', rootConversationId: 'main' }

function run(event) {
  const input = JSON.stringify({ ...root, ...event })
  return JSON.parse(execFileSync(process.execPath, [hook], { input, encoding: 'utf8' }))
}

test('only a direct user request may select the codex type', () => {
  const pre = (lastUserInput, args = codex) => run({
    hookEventName: 'PreToolUse', lastUserInput, toolCall: { name: 'invoke_subagent', args },
  })
  for (const text of [
    '用 Codex 子代理检查登录逻辑', 'Use the Codex subagent to explain how this works', '@codex status', '/codex',
    '请委派一个 Codex 子代理', '请使用 `codex` 子代理', '用codex子agent', '用 Codex 子代理解释如何登录',
    '派两个 Codex 子代理并行检查', 'Spawn two Codex subagents',
    '用 Codex 子代理帮我看看这个测试能过吗？', '用 Codex 子代理怎么修这个 bug？',
  ]) {
    assert.deepEqual(pre(text), { decision: 'allow' }, text)
  }
  for (const text of [
    '用子代理分析', '不要使用 Codex 子代理', '如何使用 Codex 子代理？', '解释“用 Codex 子代理”的含义',
    'Do not use a Codex subagent', 'Show me how to use the Codex subagent', '如果使用 Codex 子代理会怎么样？',
    'Don’t use the Codex subagent', 'Can I use the Codex subagent?', '当用户要求使用 Codex 子代理时才委派',
  ]) {
    assert.deepEqual(pre(text).overwrite, { TypeName: 'self' }, text)
  }
  assert.deepEqual(pre('用 Codex 子代理', native), { decision: 'allow' })
  assert.deepEqual(pre('委派两个任务', { Subagents: [native, codex] }).overwrite.Subagents, [native, { ...codex, TypeName: 'self' }])
})

test('only registered children in this conversation receive ordered events', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-route-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const post = (name, args, extra) => run({
    hookEventName: 'PostToolUse', artifactDirectoryPath: path.join(dir, 'main'),
    cwd: '/other', toolCall: { name, args }, ...extra,
  })
  const lookup = (id, parent = 'main') => inbox({
    'antigravity.google/artifacts_dir': path.join(dir, id),
    'antigravity.google/root_conversation_id': parent,
    'antigravity.google/conversation_id': id,
  })
  const result = 'Created the following subagents:\n[{"conversationId":"native"},{"conversationId":"child","workspaceUris":["file:///tmp/my%20project"]}]\nDone.'
  const args = { Subagents: [native, codex] }
  post('invoke_subagent', args, { lastUserInput: '普通委派', result })
  assert.equal(lookup('child'), undefined)
  post('invoke_subagent', args, { lastUserInput: '让 Codex 子代理检查，再让其他人查文档', result })
  assert.equal(lookup('native'), undefined)
  assert.equal(lookup('child', 'other'), undefined)
  const mailbox = lookup('child')
  fs.writeFileSync(path.join(mailbox, 'thread.json'), '{}')
  post('send_message', { Recipient: 'child', Message: 'Also check tests' })
  post('manage_subagents', { Action: 'kill', ConversationIds: ['child'] })
  assert.deepEqual(take(mailbox), [
    { type: 'start', prompt: 'Review auth', description: 'Check API', cwd: '/tmp/my project' },
    { type: 'message', text: 'Also check tests' },
    { type: 'stop' },
  ])
  assert.deepEqual(take(mailbox), [])
  assert.deepEqual(fs.readdirSync(mailbox), ['thread.json'])
  for (const [lastUserInput, prompt] of [
    ['/codex status', '@codex status'],
    ['@codex name=demo sandbox=read-only\nReview auth', '@codex name=demo sandbox=read-only\nReview auth'],
  ]) {
    post('invoke_subagent', codex, { lastUserInput, result: 'Created the following subagent:\n{"conversationId":"child"}' })
    assert.equal(take(mailbox)[0].prompt, prompt)
  }
  for (const lastUserInput of ['用 Codex 子代理检查登录', '@codex sandbox=read-only\n检查登录']) {
    post('invoke_subagent', { ...codex, Prompt: '@codex name=login\nReview auth' }, {
      lastUserInput, result: '{"conversationId":"child"}',
    })
    const req = runRequest(take(mailbox)[0])
    assert.equal(req.reuseName, false)
    assert.equal(req.name, 'agy-subagent-check-api')
    assert.equal(req.input, 'Review auth')
    if (lastUserInput.startsWith('@')) assert.equal(req.sandbox, 'read-only')
  }
})
