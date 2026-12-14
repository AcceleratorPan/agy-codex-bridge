import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { deliver } from '../lib/inbox.mjs'

function client(t, scenario) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-test-'))
  const state = path.join(cwd, 'state.json')
  const server = spawn(process.execPath, [fileURLToPath(new URL('../bin/server.mjs', import.meta.url))], {
    cwd,
    env: {
      ...process.env,
      AGY_CODEX_PATH: fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url)),
      AGY_CODEX_MODEL: 'plugin-default',
      FAKE_CODEX_STATE: state, FAKE_CODEX_HOME: cwd, FAKE_CODEX_QUESTIONS: scenario,
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  t.after(async () => {
    server.stdin.end()
    if (server.exitCode === null) await once(server, 'close')
    fs.rmSync(cwd, { recursive: true })
  })
  const output = createInterface({ input: server.stdout })[Symbol.asyncIterator]()
  const _meta = {
    'antigravity.google/artifacts_dir': path.join(cwd, 'child'),
    'antigravity.google/root_conversation_id': 'root',
    'antigravity.google/conversation_id': 'child',
  }
  let id = 0
  return {
    queue(event) {
      deliver({ artifactDirectoryPath: path.join(cwd, 'root'), rootConversationId: 'root' }, ['child'], { cwd, ...event })
    },
    async call(args = {}) {
      const params = { name: 'codex_turn', arguments: args, _meta }
      server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params }) + '\n')
      const response = JSON.parse((await output.next()).value)
      return response.result.content[0].text
    },
    state,
  }
}

test('only registered work runs, steers and resumes with the same sandbox', async t => {
  const { queue, call, state } = client(t)
  assert.match(await call(), /^ERROR No explicit/)
  assert.ok(!fs.existsSync(state))
  queue({ type: 'start', prompt: '@codex name=test sandbox=read-only\nSLOW_TURN' })
  const first = call()
  for (let i = 0; i < 150 && !fs.existsSync(state); i++) await delay(20)
  queue({ type: 'message', text: '@codex 别改 config.ts' })
  const result = await first
  assert.match(result, /^FINAL[\s\S]*Steered: @codex 别改 config\.ts/)
  assert.match(result, /echo slow-start/)
  assert.match(result, /fake-demo.txt/)
  queue({ type: 'message', text: 'follow up' })
  const follow = await call()
  assert.match(follow, /Input: follow up/)
  assert.match(follow, /sandbox read-only/)
  assert.equal(follow.match(/thread (\S+)/)[1], result.match(/thread (\S+)/)[1])
  queue({ type: 'message', text: '@codex status' })
  assert.match(await call(), /^FINAL Codex defaults[\s\S]*model plugin-default[\s\S]*agy-subagent-test/)
  queue({ type: 'message', text: 'WAIT_FOR_INTERRUPT' })
  const running = call()
  await delay(300)
  queue({ type: 'stop' })
  assert.match(await running, /^FINAL Codex interrupted/)
})

test('cancelled send_message calls are pruned and a late acknowledgement leaves the turn running', async t => {
  const { queue, call } = client(t, 'cancel-messages')
  queue({ type: 'start', prompt: 'send progress' })
  assert.match(await call(), /^SEND_MESSAGE .*callId=sent/)
  await delay(200)
  const question = await call({ callId: 'sent' })
  assert.match(question, /^QUESTION /)
  queue({ type: 'message', text: question.match(/@bridge-answer \S+/)[0] + '\n{"detail":"continue"}' })
  assert.match(await call(), /^FINAL[\s\S]*continue/)
})

test('Codex send_message receives the relay acknowledgement', async t => {
  const { queue, call } = client(t, 'message')
  queue({ type: 'start', prompt: 'send progress' })
  assert.match(await call(), /^SEND_MESSAGE .*callId=call-1[\s\S]*Progress/)
  assert.match(await call({ callId: 'call-1' }), /^FINAL[\s\S]*"success":true/)
})

test('a broken send_message relay stops the helper and gives a resume command', async t => {
  const { queue, call } = client(t, 'message')
  queue({ type: 'start', prompt: '@codex name=relay\nsend progress' })
  assert.match(await call(), /^SEND_MESSAGE /)
  assert.match(await call({ callId: 'wrong' }), /^ERROR .*@codex name=agy-subagent-relay/)
  assert.match(await call(), /^ERROR No pending/)
})

test('answers both Codex questions in the live turn', async t => {
  const { queue, call } = client(t, 'answers')
  queue({ type: 'start', prompt: 'ask' })
  for (const answer of [{ format: 'Text', detail: 'all' }, { sections: 'Results' }]) {
    const question = await call()
    assert.match(question, /^QUESTION /)
    queue({ type: 'message', text: question.match(/@bridge-answer \S+/)[0] + '\n' + JSON.stringify(answer) })
  }
  assert.match(await call(), /^FINAL[\s\S]*"Text"[\s\S]*"Results"/)
})
