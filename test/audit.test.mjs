import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { listenControl } from '../bin/bridge-io.mjs'
import { deliver, inbox, take } from '../lib/inbox.mjs'
import { formatReport, runRequest } from '../lib/policy.mjs'
import { Turn } from '../lib/runtime.mjs'

const hook = fileURLToPath(new URL('../bin/hook.mjs', import.meta.url))
const serverScript = fileURLToPath(new URL('../bin/server.mjs', import.meta.url))
const helperScript = fileURLToPath(new URL('../bin/codex-agent.mjs', import.meta.url))
const fakeCodex = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))

function runHook(event) {
  const input = typeof event === 'string' ? event : JSON.stringify(event)
  return JSON.parse(execFileSync(process.execPath, [hook], { input, encoding: 'utf8' }))
}

function spawnServer(t, extraEnv = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-audit-'))
  const state = path.join(cwd, 'state.json')
  const server = spawn(process.execPath, [serverScript], {
    cwd,
    env: {
      ...process.env,
      AGY_CODEX_PATH: fakeCodex,
      AGY_CODEX_MODEL: 'plugin-default',
      FAKE_CODEX_STATE: state,
      FAKE_CODEX_HOME: cwd,
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  t.after(async () => {
    server.stdin.end()
    if (server.exitCode === null) await once(server, 'close')
    fs.rmSync(cwd, { recursive: true, force: true })
  })
  const output = createInterface({ input: server.stdout })[Symbol.asyncIterator]()
  const _meta = {
    'antigravity.google/artifacts_dir': path.join(cwd, 'child'),
    'antigravity.google/root_conversation_id': 'root',
    'antigravity.google/conversation_id': 'child',
  }
  let id = 0
  const rpc = async (method, params) => {
    const reqId = ++id
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: reqId, method, params }) + '\n')
    return JSON.parse((await output.next()).value)
  }
  return {
    cwd,
    state,
    _meta,
    queue(event, target = ['child']) {
      deliver({ artifactDirectoryPath: path.join(cwd, 'root'), rootConversationId: 'root' }, target, { cwd, ...event })
    },
    sendRaw(msg) {
      server.stdin.write(JSON.stringify(msg) + '\n')
    },
    rpc,
    async call(args = {}, meta = _meta) {
      const res = await rpc('tools/call', { name: 'codex_turn', arguments: args, _meta: meta })
      return res.result.content[0].text
    },
    nextResponse: async () => JSON.parse((await output.next()).value),
  }
}

test('hook enforces root identity and blocks cross-subagent kill_all or missing IDs', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-auth-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const codexArgs = { TypeName: 'codex', Role: 'Audit', Prompt: 'Check code' }

  // Missing both conversationId and rootConversationId must NOT pass undefined === undefined.
  const missingIds = runHook({
    hookEventName: 'PreToolUse',
    lastUserInput: '@codex check auth',
    toolCall: { name: 'invoke_subagent', args: codexArgs },
  })
  assert.deepEqual(missingIds.overwrite, { TypeName: 'self' })

  // Register a real Codex child under root 'main'.
  runHook({
    hookEventName: 'PostToolUse',
    conversationId: 'main',
    rootConversationId: 'main',
    artifactDirectoryPath: path.join(dir, 'main'),
    cwd: dir,
    lastUserInput: '@codex check auth',
    toolCall: { name: 'invoke_subagent', args: codexArgs },
    result: 'Created:\n{"conversationId":"child-1"}',
  })
  const mailbox = inbox({
    'antigravity.google/artifacts_dir': path.join(dir, 'child-1'),
    'antigravity.google/root_conversation_id': 'main',
    'antigravity.google/conversation_id': 'child-1',
  })
  assert.ok(mailbox)
  assert.equal(take(mailbox).length, 1)

  // Non-root subagent calling manage_subagents kill_all or kill must NOT stop root's Codex child.
  runHook({
    hookEventName: 'PostToolUse',
    conversationId: 'other-subagent',
    rootConversationId: 'main',
    artifactDirectoryPath: path.join(dir, 'other-subagent'),
    toolCall: { name: 'manage_subagents', args: { Action: 'kill_all' } },
  })
  runHook({
    hookEventName: 'PostToolUse',
    conversationId: 'other-subagent',
    rootConversationId: 'main',
    artifactDirectoryPath: path.join(dir, 'other-subagent'),
    toolCall: { name: 'manage_subagents', args: { Action: 'kill', ConversationIds: ['child-1'] } },
  })
  assert.deepEqual(take(mailbox), [])

  // Self-send via send_message must NOT steer the sender itself.
  runHook({
    hookEventName: 'PostToolUse',
    conversationId: 'child-1',
    rootConversationId: 'main',
    artifactDirectoryPath: path.join(dir, 'child-1'),
    toolCall: { name: 'send_message', args: { Recipient: 'child-1', Message: 'loop' } },
  })
  assert.deepEqual(take(mailbox), [])

  // Non-array ConversationIds on kill must not throw or iterate characters.
  runHook({
    hookEventName: 'PostToolUse',
    conversationId: 'main',
    rootConversationId: 'main',
    artifactDirectoryPath: path.join(dir, 'main'),
    toolCall: { name: 'manage_subagents', args: { Action: 'kill', ConversationIds: 'child-1' } },
  })
  assert.deepEqual(take(mailbox), [])

  // A stray regular file in the parent agy-codex directory must not break root kill_all.
  fs.writeFileSync(path.join(path.dirname(mailbox), 'stray_file'), 'ignore me')
  runHook({
    hookEventName: 'PostToolUse',
    conversationId: 'main',
    rootConversationId: 'main',
    artifactDirectoryPath: path.join(dir, 'main'),
    toolCall: { name: 'manage_subagents', args: { Action: 'kill_all' } },
  })
  assert.deepEqual(take(mailbox), [{ type: 'stop' }])
})

test('hook rejects negations/hypotheticals, tolerates malformed events and parses nested JSON results', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-parse-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const codexArgs = { TypeName: 'codex', Role: 'Audit', Prompt: 'Check code' }

  for (const denied of [
    'Cannot use the Codex subagent here',
    'Should we use a Codex subagent?',
    'Could I use a Codex subagent?',
    'Rather than use a Codex subagent, do it directly',
    'Instead of delegating to a Codex subagent, inspect locally',
    'Suppose we use a Codex subagent',
    '没必要用 Codex 子代理',
    '没有让 Codex 子代理处理',
    '假设用 Codex 子代理会怎么样',
    '要是用 Codex 子代理的话',
  ]) {
    const res = runHook({
      hookEventName: 'PreToolUse',
      conversationId: 'main',
      rootConversationId: 'main',
      lastUserInput: denied,
      toolCall: { name: 'invoke_subagent', args: codexArgs },
    })
    assert.deepEqual(res.overwrite, { TypeName: 'self' }, denied)
  }

  // Malformed / null inputs must not crash hook.mjs.
  assert.deepEqual(runHook('not-json'), {})
  assert.deepEqual(runHook({ hookEventName: 'PreToolUse', lastUserInput: null, toolCall: null }), {})

  // Nested objects, braces in workspace URI, and malformed brace text before real result.
  const nestedResult = [
    'Note {not valid "conversationId": oops}',
    JSON.stringify({
      conversationId: 'nested-child',
      meta: { nested: { ok: true } },
      workspaceUris: ['file:///tmp/my%7Bproj%7D'],
    }),
  ].join('\n')
  runHook({
    hookEventName: 'PostToolUse',
    conversationId: 'main',
    rootConversationId: 'main',
    artifactDirectoryPath: path.join(dir, 'main'),
    cwd: '/fallback',
    lastUserInput: '@codex name=demo\nReview auth',
    toolCall: { name: 'invoke_subagent', args: { ...codexArgs, Prompt: '@codex name=other new sandbox=read-only\nReview auth' } },
    result: nestedResult,
  })
  const mailbox = inbox({
    'antigravity.google/artifacts_dir': path.join(dir, 'nested-child'),
    'antigravity.google/root_conversation_id': 'main',
    'antigravity.google/conversation_id': 'nested-child',
  })
  assert.ok(mailbox)
  const [startEvent] = take(mailbox)
  assert.equal(startEvent.cwd, '/tmp/my{proj}')
  // User's name=demo must override model's name=other, model's injected `new` must be dropped,
  // and model's sandbox=read-only tightening must be preserved!
  const req = runRequest({ prompt: startEvent.prompt, cwd: startEvent.cwd })
  assert.equal(req.name, 'agy-subagent-demo')
  assert.equal(req.reuseName, true)
  assert.equal(req.sandbox, 'read-only')
  assert.equal(req.input, 'Review auth')

  // Non-file workspaceUris must fall back cleanly to event.cwd instead of throwing ERR_INVALID_URL.
  runHook({
    hookEventName: 'PostToolUse',
    conversationId: 'main',
    rootConversationId: 'main',
    artifactDirectoryPath: path.join(dir, 'main'),
    cwd: '/fallback-cwd',
    lastUserInput: '/codex NODE_ENV=test fails',
    toolCall: { name: 'invoke_subagent', args: { ...codexArgs, Prompt: '/codex NODE_ENV=test fails' } },
    result: JSON.stringify({ conversationId: 'uri-child', workspaceUris: ['untitled:workspace'] }),
  })
  const uriBox = inbox({
    'antigravity.google/artifacts_dir': path.join(dir, 'uri-child'),
    'antigravity.google/root_conversation_id': 'main',
    'antigravity.google/conversation_id': 'uri-child',
  })
  const [uriEvent] = take(uriBox)
  assert.equal(uriEvent.cwd, '/fallback-cwd')
  const uriReq = runRequest({ prompt: uriEvent.prompt, cwd: uriEvent.cwd })
  assert.equal(uriReq.input, 'NODE_ENV=test fails')
})

test('inbox rejects traversal/relative paths, survives corrupt files and keeps burst events ordered', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inbox-audit-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  assert.equal(inbox({
    'antigravity.google/artifacts_dir': 'relative/path',
    'antigravity.google/root_conversation_id': 'root',
    'antigravity.google/conversation_id': 'child',
  }), undefined)
  assert.equal(inbox({
    'antigravity.google/artifacts_dir': path.join(dir, 'child'),
    'antigravity.google/root_conversation_id': '../escape',
    'antigravity.google/conversation_id': 'child',
  }), undefined)

  const ctx = { artifactDirectoryPath: path.join(dir, 'root'), rootConversationId: 'root' }
  deliver(ctx, ['child'], { type: 'start', prompt: 'p0', cwd: dir })
  for (let i = 1; i <= 20; i++) deliver(ctx, ['child'], { type: 'message', text: `m${i}` })
  const box = inbox({
    'antigravity.google/artifacts_dir': path.join(dir, 'child'),
    'antigravity.google/root_conversation_id': 'root',
    'antigravity.google/conversation_id': 'child',
  })
  assert.ok(box)
  // Corrupt event file must be unlinked and skipped without blocking valid events.
  fs.writeFileSync(path.join(box, '99999999999999999999-corrupt.event'), '{bad json')
  const events = take(box)
  assert.equal(events.length, 21)
  assert.equal(events[0].prompt, 'p0')
  assert.equal(events[20].text, 'm20')
  assert.deepEqual(take(box), [])
  assert.deepEqual(take(path.join(dir, 'nonexistent')), [])
})

test('policy preserves unknown key=value task text, handles /codex, case-insensitive values and partial usage', () => {
  const envTask = runRequest({ prompt: '@codex NODE_ENV=test fails on CI' })
  assert.equal(envTask.input, 'NODE_ENV=test fails on CI')

  const slashTask = runRequest({ prompt: '/codex effort=HIGH fast=ON sandbox=READ-ONLY\nAudit' })
  assert.equal(slashTask.effort, 'high')
  assert.equal(slashTask.serviceTier, 'priority')
  assert.equal(slashTask.sandbox, 'read-only')
  assert.equal(slashTask.input, 'Audit')

  assert.equal(runRequest({ prompt: '/codex', cwd: '/p' }).op, 'status')
  assert.equal(runRequest({ prompt: '/codex status', cwd: '/p' }).op, 'status')

  const prefixed = runRequest({ prompt: '@codex name=AGY-SUBAGENT-Login\nHi' })
  assert.equal(prefixed.name, 'agy-subagent-login')
  assert.equal(runRequest({ prompt: 'Hi', description: null }).name, 'agy-subagent-agent')

  const report = formatReport({ status: 'completed', text: 'OK', usage: { inputTokens: 500 } }, { name: 'n', threadId: 't' })
  assert.doesNotMatch(report, /undefined|NaN/)
  assert.match(report, /500 in \(0 cached\) \/ 0 out/)
})

test('a globally occupied name resumes its project thread and ignores forced copies', async t => {
  const { queue, call, cwd } = spawnServer(t)
  const index = path.join(cwd, 'session_index.jsonl')
  const record = (id, name) => fs.appendFileSync(index, JSON.stringify({ id, thread_name: name }) + '\n')
  const base = 'agy-subagent-login'
  record('another-project', base)
  const start = async (prompt, dir = cwd) => {
    queue({ type: 'start', prompt, cwd: dir })
    const result = await call()
    assert.match(result, /^FINAL/)
    const [, name, id] = result.match(/codex session (\S+) · thread (\S+)/)
    record(id, name)
    return { id, name }
  }
  const first = await start('@codex name=login\nfirst')
  assert.equal(first.name, base + '-2')
  const fresh = await start('@codex name=login new\nindependent')
  assert.notEqual(fresh.id, first.id)
  const other = path.join(cwd, 'other')
  fs.mkdirSync(other)
  assert.notEqual((await start('@codex name=login\nother project', other)).id, first.id)
  assert.deepEqual(await start('@codex name=login\nresume'), first)
})

test('a mailbox read error terminates the running helper', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-helper-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  fs.writeFileSync(path.join(cwd, '1.event'), JSON.stringify({ type: 'start', prompt: 'WAIT_FOR_INTERRUPT', cwd }))
  const env = process.env
  let turn
  try {
    process.env = { ...env, AGY_CODEX_PATH: fakeCodex, FAKE_CODEX_HOME: cwd, FAKE_CODEX_STATE: path.join(cwd, 'state') }
    turn = new Turn(cwd)
  } finally {
    process.env = env
  }
  const child = turn.child
  const closed = once(child, 'close')
  t.after(() => child.kill())
  fs.mkdirSync(path.join(cwd, '2.event'))
  assert.match(await turn.poll(), /^ERROR .*EISDIR/)
  assert.equal(child.killed, true)
  await closed
})

test('runtime rejects malformed @bridge-answer without steering and recovers on corrected answer', async t => {
  const { queue, call } = spawnServer(t, { FAKE_CODEX_QUESTIONS: 'answers' })
  queue({ type: 'start', prompt: 'ask' })
  const q1 = await call()
  assert.match(q1, /^QUESTION /)
  const q2 = await call()
  assert.match(q2, /^QUESTION /)
  const id1 = q1.match(/@bridge-answer (\S+)/)[1]
  const id2 = q2.match(/@bridge-answer (\S+)/)[1]

  // Send single-line @bridge-answer (missing newline) — must NOT be sent as /steer!
  queue({ type: 'message', text: `@bridge-answer ${id1} {"format":"Text","detail":"wrong-format"}` })
  const correction = await call()
  assert.match(correction, /^QUESTION Ask the parent to correct @bridge-answer/)

  // Now send valid multiline @bridge-answer for both questions — turn must complete.
  queue({ type: 'message', text: `@bridge-answer ${id1}\n{"format":"Text","detail":"fixed"}` })
  queue({ type: 'message', text: `@bridge-answer ${id2}\n{"sections":"Results"}` })
  const final = await call()
  assert.match(final, /^FINAL[\s\S]*"Text"[\s\S]*fixed[\s\S]*"Results"/)
})

test('runtime prunes cancelled questions from pending queue when resolved before poll', async t => {
  const { queue, call } = spawnServer(t, { FAKE_CODEX_QUESTIONS: 'resolve' })
  queue({ type: 'start', prompt: 'ask' })
  // Poll until we see the live question; if q-expired was pruned before poll, the first call returns q-1 directly.
  let question = await call()
  if (!question.includes('Can you continue?')) question = await call()
  assert.match(question, /Can you continue\?/)
  const id = question.match(/@bridge-answer (\S+)/)[1]
  queue({ type: 'message', text: `@bridge-answer ${id}\n{"detail":"yes"}` })
  const final = await call()
  assert.match(final, /^FINAL[\s\S]*yes/)
})

test('runtime ignores late @bridge-answer and does not drop follow-up queued behind @codex status', async t => {
  const { queue, call } = spawnServer(t)
  queue({ type: 'start', prompt: '@codex name=seq\nfirst' })
  const first = await call()
  assert.match(first, /^FINAL[\s\S]*Input: first/)

  // Late @bridge-answer arriving after turn finished must error instead of starting a Codex turn.
  queue({ type: 'message', text: '  @bridge-answer stale-id\n{"detail":"late"}' })
  assert.match(await call(), /^ERROR The question is no longer pending\./)

  queue({ type: 'message', text: 'discard me' })
  queue({ type: 'stop' })
  queue({ type: 'message', text: 'after stop' })
  const resumed = await call()
  assert.match(resumed, /Input: after stop/)
  assert.doesNotMatch(resumed, /discard me/)

  // @codex status queued together with a real follow-up must execute both without dropping follow-up.
  queue({ type: 'message', text: '@codex status' })
  queue({ type: 'message', text: 'second follow up' })
  const combined = await call()
  assert.match(combined, /^FINAL[\s\S]*Codex defaults[\s\S]*Input: second follow up/)
})

test('MCP server validates malformed RPC params, rejects concurrent poll without killing turn, and handles cancellation', async t => {
  const { queue, rpc, call, sendRaw, nextResponse, cwd } = spawnServer(t)

  // Protocol endpoints and malformed params: null must not crash the server.
  const init = await rpc('initialize', null)
  assert.equal(init.result.serverInfo.name, 'agy-codex-bridge')
  assert.deepEqual((await rpc('ping', null)).result, {})
  assert.equal((await rpc('tools/list', null)).result.tools[0].name, 'codex_turn')
  assert.equal((await rpc('unknown/method', null)).error.code, -32601)

  // Invalid arguments (null / array) must error cleanly without spawning a turn.
  const badArgs = await rpc('tools/call', { name: 'codex_turn', arguments: null, _meta: {
    'antigravity.google/artifacts_dir': path.join(cwd, 'child'),
    'antigravity.google/root_conversation_id': 'root',
    'antigravity.google/conversation_id': 'child',
  } })
  assert.equal(badArgs.result.isError, true)
  assert.match(badArgs.result.content[0].text, /^ERROR Tool arguments must be an object\./)

  // Corrupt thread.json must return a clear ERROR without crashing the server.
  queue({ type: 'start', prompt: 'init' })
  assert.match(await call(), /^FINAL/)
  const box = inbox({
    'antigravity.google/artifacts_dir': path.join(cwd, 'child'),
    'antigravity.google/root_conversation_id': 'root',
    'antigravity.google/conversation_id': 'child',
  })
  fs.writeFileSync(path.join(box, 'thread.json'), '{corrupt')
  queue({ type: 'message', text: 'next' })
  assert.match(await call(), /^ERROR Saved Codex session metadata is corrupted/)
  fs.unlinkSync(path.join(box, 'thread.json'))

  // Start a slow turn, verify concurrent call fails without killing active turn, then cancel active turn.
  queue({ type: 'start', prompt: 'WAIT_FOR_INTERRUPT' })
  sendRaw({ jsonrpc: '2.0', id: 100, method: 'tools/call', params: { name: 'codex_turn', arguments: {}, _meta: {
    'antigravity.google/artifacts_dir': path.join(cwd, 'child'),
    'antigravity.google/root_conversation_id': 'root',
    'antigravity.google/conversation_id': 'child',
  } } })
  await delay(150)
  sendRaw({ jsonrpc: '2.0', id: 101, method: 'tools/call', params: { name: 'codex_turn', arguments: {}, _meta: {
    'antigravity.google/artifacts_dir': path.join(cwd, 'child'),
    'antigravity.google/root_conversation_id': 'root',
    'antigravity.google/conversation_id': 'child',
  } } })
  const concurrent = await nextResponse()
  assert.equal(concurrent.id, 101)
  assert.match(concurrent.result.content[0].text, /^ERROR A codex_turn call is already pending\./)

  // Cancel request 100 via notifications/cancelled.
  sendRaw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 100 } })
  const cancelled = await nextResponse()
  assert.equal(cancelled.id, 100)
  assert.match(cancelled.result.content[0].text, /^FINAL Codex interrupted\./)
  queue({ type: 'start', prompt: 'new task' })
  await delay(150)
  assert.match(await call(), /Input: new task/)
})

test('codex-agent and listenControl handle invalid JSON and non-object payloads cleanly', async t => {
  // Invalid JSON to codex-agent stdin should emit an error event and exit with code 2.
  const child = spawn(process.execPath, [helperScript], { stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = ''
  child.stdout.setEncoding('utf8').on('data', d => { stdout += d })
  child.stdin.end('{not json')
  const [code] = await once(child, 'close')
  assert.equal(code, 2)
  assert.equal(JSON.parse(stdout.trim()).type, 'error')

  // listenControl should return 400 on invalid JSON and non-object JSON payloads.
  const sockDir = path.join('/tmp', `agy-ctl-test-${process.pid}-${Date.now()}`)
  const sock = path.join(sockDir, 'ctl.sock')
  const ctl = listenControl(sock, async (_route, _data, reply) => {
    reply(200, { ok: true })
    // Second reply or post-reply throw must not crash server with ERR_HTTP_HEADERS_SENT.
    throw new Error('after reply')
  })
  t.after(async () => {
    await ctl.close(async () => {})
  })
  await ctl.ready

  const sendBody = raw => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: sock, path: '/test', method: 'POST' }, async res => {
      let body = ''
      for await (const c of res.setEncoding('utf8')) body += c
      resolve({ status: res.statusCode, body: JSON.parse(body) })
    })
    req.on('error', reject)
    req.end(raw)
  })

  assert.equal((await sendBody('{bad')).status, 400)
  assert.equal((await sendBody('null')).status, 400)
  assert.equal((await sendBody('[]')).status, 400)
  assert.equal((await sendBody('{}')).status, 200)
})
