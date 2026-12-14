import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { inbox, take } from '../lib/inbox.mjs'

const hook = fileURLToPath(new URL('../bin/hook.mjs', import.meta.url))
const codex = { TypeName: 'codex', Role: 'Check API', Prompt: 'Review auth' }
const native = { TypeName: 'research', Role: 'Read docs', Prompt: 'Check API docs' }
const root = { conversationId: 'main', rootConversationId: 'main' }

function run(event) {
  const input = JSON.stringify({ ...root, ...event })
  return JSON.parse(execFileSync(process.execPath, [hook], { input, encoding: 'utf8' }))
}

test('the plugin never rewrites the selected agent', () => {
  const hooks = JSON.parse(fs.readFileSync(new URL('../hooks.json', import.meta.url)))
  assert.equal(hooks['agy-codex-bridge'].PreToolUse, undefined)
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
  post('invoke_subagent', args, { lastUserInput: "使用codex优化'/Users/mac/Desktop/bubble-wrap.html'", result })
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
  for (const Prompt of ['@codex status', '@codex name=demo new\nReview auth']) {
    post('invoke_subagent', { ...codex, Prompt }, { result: '{"conversationId":"child"}' })
    assert.equal(take(mailbox)[0].prompt, Prompt)
  }
})
