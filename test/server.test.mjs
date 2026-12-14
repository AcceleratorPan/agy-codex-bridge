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
  fs.symlinkSync(new URL('./fixtures/fake-codex.mjs', import.meta.url), path.join(cwd, 'codex'))
  const server = spawn(process.execPath, [fileURLToPath(new URL('../bin/server.mjs', import.meta.url))], {
    cwd,
    env: {
      ...process.env,
      PATH: cwd + path.delimiter + process.env.PATH,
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
  async function call(args = {}, onProgress) {
    const params = { name: 'codex_turn', arguments: args, _meta }
    if (onProgress) params._meta = { ..._meta, progressToken: 0 }
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params }) + '\n')
    while (true) {
      const response = JSON.parse((await output.next()).value)
      if (response.method !== 'notifications/progress') return response.result.content[0].text
      onProgress(response.params)
    }
  }
  return {
    queue(event) {
      deliver({ artifactDirectoryPath: path.join(cwd, 'root'), rootConversationId: 'root' }, ['child'], { cwd, ...event })
    },
    call,
    state,
  }
}

test('only registered work runs, steers and resumes with the same sandbox', async t => {
  const { queue, call, state } = client(t)
  assert.match(await call(), /^ERROR No registered/)
  assert.ok(!fs.existsSync(state))
  queue({ type: 'start', description: '[read-only] test', prompt: '@codex name=test\nSLOW_TURN' })
  const first = call()
  for (let i = 0; i < 150 && !fs.existsSync(state); i++) await delay(20)
  queue({ type: 'message', text: '@codex 别改 config.ts' })
  const result = await first
  assert.match(result, /^FINAL[\s\S]*Steered: @codex 别改 config\.ts/)
  assert.doesNotMatch(result, /echo slow-start|fake-demo\.txt/)
  const log = fs.readFileSync(result.match(/^Execution log: (.+)$/m)[1], 'utf8')
  assert.match(log, /echo slow-start/)
  assert.match(log, /fake-demo\.txt/)
  queue({ type: 'message', text: 'follow up' })
  const follow = await call()
  assert.match(follow, /Input: follow up/)
  assert.match(follow, /sandbox read-only/)
  assert.equal(follow.match(/thread (\S+)/)[1], result.match(/thread (\S+)/)[1])
  queue({ type: 'message', text: '@codex status' })
  assert.match(await call(), /^FINAL Codex sessions[\s\S]*model gpt-6\.3-astra · effort medium · tier default[\s\S]*agy-subagent-test/)
  queue({ type: 'message', text: 'WAIT_FOR_INTERRUPT' })
  const running = call()
  await delay(300)
  queue({ type: 'stop' })
  assert.match(await running, /^FINAL Codex interrupted/)
})

test('MCP notifications and steering do not end the pending call or require a display turn', async t => {
  const { queue, call } = client(t)
  queue({ type: 'start', prompt: 'SLOW_TURN' })
  const messages = []
  const result = await call({}, ({ progressToken, progress, message }) => {
    assert.equal(progressToken, 0)
    assert.equal(progress, messages.push(message))
    if (message === '$ echo slow-start') queue({ type: 'message', text: 'continue' })
  })
  assert.match(result, /^FINAL[\s\S]*Steered: continue/)
  assert.ok(messages.some(text => text.includes('fake-demo.txt')))
  assert.doesNotMatch(result, /Ack steer|echo slow-start|fake-demo/)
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

test('a quiet turn waits past 20 seconds and wakes on a message', async t => {
  const { Turn } = await import('../lib/runtime.mjs')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const turn = Object.assign(Object.create(Turn.prototype), { responses: [] })
  const pending = turn.poll()
  t.mock.timers.tick(30_000)
  await Promise.resolve()
  turn.publish('SEND_MESSAGE progress')
  assert.equal(await pending, 'SEND_MESSAGE progress')
})

test('commentary, plans and tools stay in the execution log without extra calls', async t => {
  const { queue, call } = client(t)
  queue({ type: 'start', prompt: 'TRAJECTORY' })
  const final = await call()
  assert.match(final, /^FINAL\nDone/)
  assert.doesNotMatch(final, /正文|Checking|false|lookup|Review/)
  const log = fs.readFileSync(final.match(/^Execution log: (.+)$/m)[1], 'utf8')
  assert.match(log, /Checking[\s\S]*lookup[\s\S]*Review[\s\S]*正文[\s\S]*failure/)
})
