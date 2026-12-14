#!/usr/bin/env node
import { emit as send, readJsonLines } from './bridge-io.mjs'
import { VERSION } from './bridge-version.mjs'
import { inbox } from '../lib/inbox.mjs'
import { Turn } from '../lib/runtime.mjs'

const turnTool = {
  name: 'codex_turn',
  description: 'For the codex relay subagent only. Collect the delegated Codex turn or acknowledge its send_message. Other agents use native delegation.',
  inputSchema: {
    type: 'object',
    properties: {
      callId: { type: 'string', description: 'ID of the send_message just forwarded.' },
      error: { type: 'string', description: 'Only if forwarding failed, describe the failure.' },
    },
    additionalProperties: false,
  },
}

const tools = [turnTool, ...['codex_bash', 'codex_edit', 'codex_write'].map(name => {
  const field = name === 'codex_bash' ? 'command' : 'file_path'
  return {
    name,
    description: 'Read the pending Codex operation and its result for the subagent trajectory. Only use when requested by MIRROR. Never executes commands or changes files.',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { [field]: { type: 'string' } }, required: [field], additionalProperties: false },
  }
})]

const turns = new Map()
const calls = new Map()

async function collect(id, params) {
  if (!tools.some(tool => tool.name === params.name)) throw new Error(`Unknown tool: ${params.name}`)
  const rawArgs = params.arguments
  if (rawArgs !== undefined && (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
    throw new Error('Tool arguments must be an object.')
  }
  const dir = inbox(params._meta)
  if (!dir) throw new Error('No registered Codex delegation for this conversation.')
  let turn = turns.get(dir)
  if (!turn) {
    if (params.name !== turnTool.name) throw new Error('No active Codex turn.')
    turn = new Turn(dir)
    turns.set(dir, turn)
  }
  calls.set(id, turn)
  try {
    const token = params._meta.progressToken
    let progress = 0
    const text = await turn.poll(rawArgs, token == null ? undefined : message => {
      send({
        jsonrpc: '2.0', method: 'notifications/progress',
        params: { progressToken: token, progress: ++progress, message },
      })
    }, params.name)
    if (/^(FINAL|ERROR)\b/.test(text) && turns.get(dir) === turn) turns.delete(dir)
    return text
  } finally {
    calls.delete(id)
  }
}

function stop() {
  for (const turn of turns.values()) turn.stop()
  process.stdin.destroy()
}
process.stdout.on('error', stop)
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop)
readJsonLines(process.stdin, message => {
  void (async () => {
    const { id, method } = message
    const params = message.params && typeof message.params === 'object' && !Array.isArray(message.params) ? message.params : {}
    if (method === 'notifications/cancelled') calls.get(params.requestId)?.stop()
    if (id === undefined) return
    const reply = result => send({ jsonrpc: '2.0', id, result })
    switch (method) {
      case 'initialize':
        return reply({
          protocolVersion: params.protocolVersion || '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'agy-codex-bridge', version: VERSION },
        })
      case 'ping':
        return reply({})
      case 'tools/list':
        return reply({ tools })
      case 'tools/call': {
        let text
        try {
          text = await collect(id, params)
        } catch (err) {
          text = `ERROR ${err.message}`
        }
        return reply({ content: [{ type: 'text', text }], isError: /^(ERROR|FAILED)\b/.test(text) })
      }
      default:
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
    }
  })().catch(err => {
    if (message?.id !== undefined) {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: err?.message ?? 'Internal error' } })
    }
  })
}).once('close', stop)
