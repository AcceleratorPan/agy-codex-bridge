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
import { collect } from './fixtures/relay.mjs'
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
  async function step(name = 'codex_turn', args = {}, onProgress) {
    const params = { name, arguments: args, _meta }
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
    step,
    call: args => collect(step, args),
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

test('a live command is visible before completion and progress reaches the relay during the command', async t => {
  const { queue, step } = client(t)
  queue({ type: 'start', prompt: 'SLOW_TURN' })
  const messages = []
  const first = await step('codex_turn', {}, ({ progressToken, progress, message }) => {
    assert.equal(progressToken, 0)
    assert.equal(progress, messages.push(message))
  })
  assert.deepEqual(messages, ['$ echo slow-start'])
  assert.equal(first, 'MIRROR codex_bash\n{"command":"echo slow-start"}')
  const bash = step('codex_bash', { command: 'echo slow-start' })
  queue({ type: 'message', text: 'continue' })
  assert.match(await bash, /^RUNNING Bash/)
  assert.equal(await step(), 'PROGRESS\n[Codex] Ack steer: continue')
  assert.equal(await step(), 'RUNNING agy → codex: continue')
  assert.equal(await step(), 'RESULT Bash\n$ echo slow-start\nslow-start\n')
  const edit = await step()
  assert.match(edit, /^MIRROR codex_edit\n.*fake-demo\.txt/)
  assert.match(await step('codex_edit', JSON.parse(edit.split('\n')[1])), /^RESULT Edit[\s\S]*-old\n\+new/)
  assert.match(await step(), /^FINAL[\s\S]*Steered: continue/)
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

test('a fast turn retains all text between polls, keeping tools separate from parent updates', async t => {
  const { queue, step } = client(t)
  queue({ type: 'start', prompt: 'TRAJECTORY' })
  assert.equal(await step(), 'PROGRESS\n[Codex] Checking')
  await delay(200)
  assert.equal(await step(), 'RUNNING Called MCP tool demo.lookup (completed).')
  assert.equal(await step(), 'PROGRESS\n[Codex] Plan:\n→ Review')
  assert.equal(await step(), 'PROGRESS\n[Codex] ' + '正文'.repeat(600))
  assert.equal(await step(), 'MIRROR codex_bash\n{"command":"false"}')
  assert.equal(await step('codex_bash', { command: 'false' }), 'FAILED Exit code 1\n$ false\nfailure')
  const final = await step()
  assert.match(final, /^FINAL\nDone/)
  assert.doesNotMatch(final, /正文|Checking|false|lookup/)
})

test('patch records show writes, each edit hunk, moves and deletions without replaying them', async () => {
  const { mirrorPatch } = await import('../lib/mirror.mjs')
  const changes = [
    { kind: 'add', path: 'new', diff: 'hello\n' },
    { kind: 'update', path: 'src', diff: '@@ -1 +1 @@\n-a\n+b\n@@ -7,1 +7,2 @@\n x\n+y\n', movePath: 'new name' },
    { kind: 'delete', path: '-old' },
  ]
  const calls = [...mirrorPatch({ changes, status: 'completed' })]
  assert.deepEqual(calls.map(c => c.tool), ['codex_write', 'codex_edit', 'codex_edit', 'codex_bash', 'codex_bash'])
  assert.equal(calls[0].text, 'RESULT Write\nnew\nhello\n')
  assert.equal(calls[1].text, 'RESULT Edit\nsrc\n@@ -1 +1 @@\n-a\n+b\n')
  assert.equal(calls[3].input.command, 'mv "src" "new name"')
  assert.equal(calls[4].input.command, 'rm "./-old"')
  for (const call of mirrorPatch({ changes, status: 'declined' })) assert.match(call.text, /^FAILED codex's patch declined/)
})
