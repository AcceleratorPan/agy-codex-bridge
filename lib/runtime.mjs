import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { readJsonLines } from '../bin/bridge-io.mjs'
import { take } from './inbox.mjs'
import { mirrorCommand, mirrorPatch } from './mirror.mjs'
import { formatReport, runRequest } from './policy.mjs'

const helper = fileURLToPath(new URL('../bin/codex-agent.mjs', import.meta.url))
// Renew before the MCP call timeout in mcp_config.json.
const WAIT_MS = 55 * 60_000
const isBridgeAnswer = text => /^\s*@bridge-answer(?:\s|$)/.test(text)

function progressText(event) {
  switch (event.type) {
    case 'command-start': return `$ ${event.command}`
    case 'command': return `[${event.status} ${event.exitCode ?? ''}] ${event.command}\n${event.output}`
    case 'patch': return `Patch (${event.status}) ${event.changes.map(c => c.kind + ' ' + c.path).join(', ')}`
    default: return event.text
  }
}

function statusReport(req, threads) {
  if (!threads) throw new Error('Codex status did not return threads.')
  return [
    `Codex sessions in ${req.cwd}`,
    `model ${req.model} · effort ${req.effort} · tier ${req.serviceTier} · sandbox ${req.sandbox}`,
    'Project sessions (codex resume <name>)',
    ...threads.map(t => `${t.name} ${t.id} ${t.model || ''}`),
    ...(threads.length ? [] : ['(none)']),
  ].join('\n')
}

function post(socketPath, route, data) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: route, method: 'POST' }, async res => {
      try {
        let body = ''
        for await (const chunk of res.setEncoding('utf8')) body += chunk
        if (!body) throw new Error(`${route} returned empty response (HTTP ${res.statusCode})`)
        const result = JSON.parse(body)
        if (!result.ok && res.statusCode !== 409) throw new Error(result.reason || `HTTP ${res.statusCode}`)
        resolve(result)
      } catch (err) {
        reject(err)
      }
    })
    req.setTimeout(10_000, () => req.destroy(new Error(`${route} timed out`)))
    req.on('error', reject)
    req.end(JSON.stringify(data))
  })
}

function saveSession(file, session) {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(session), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

function loadSession(file) {
  try {
    const session = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!session || typeof session !== 'object') throw new Error('invalid metadata')
    return session
  } catch (err) {
    throw new Error(`Saved Codex session metadata is corrupted (${err.message}).`)
  }
}

export class Turn {
  responses = []
  warnings = []

  constructor(dir) {
    this.dir = dir
    this.run().catch(err => this.publish(`ERROR ${err.message}`))
  }

  stop() {
    this.stopped = true
    this.child?.kill()
    this.wake?.()
  }

  publish(text, callId, questionId) {
    this.enqueue({ text, callId, questionId })
  }

  enqueue(response) {
    this.responses.push(response)
    this.wake?.()
  }

  async poll(args, onProgress, tool = 'codex_turn') {
    const { callId, error } = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
    if (this.polling) throw new Error('A codex_turn call is already pending.')
    this.polling = true
    this.onProgress = onProgress
    try {
      const mirror = tool !== 'codex_turn'
      if (mirror && this.responses[0]?.tool !== tool) throw new Error(`No pending ${tool} record.`)
      if (this.awaitingAck && this.child && !this.stopped) {
        try {
          if (callId !== this.awaitingAck) throw new Error(`expected callId=${this.awaitingAck}`)
          await post(this.socket, '/tool-result', { callId, text: error || 'Message sent.', isError: Boolean(error) })
          this.awaitingAck = undefined
        } catch (err) {
          if (this.awaitingAck) {
            this.stop()
            const resume = this.thread?.name ? ` Resume with @codex name=${this.thread.name}.` : ''
            return `ERROR Codex stopped after send_message acknowledgement failed (${err.message}).${resume}`
          }
        }
      }
      // Release a live Bash read if another event needs the relay before the command finishes.
      const waiting = mirror ? !this.responses[0].text && this.responses.length === 1 : !this.responses.length
      if (waiting && !this.stopped) {
        await new Promise(resolve => {
          const timer = setTimeout(resolve, WAIT_MS)
          this.wake = () => { clearTimeout(timer); resolve() }
        })
        this.wake = undefined
      }
      const next = this.responses[0]
      if (!this.stopped && next?.tool && !mirror) {
        return `MIRROR ${next.tool}\n${JSON.stringify(next.input)}`
      }
      const event = this.responses.shift()
      this.awaitingAck = event?.callId
      if (!this.stopped && mirror && !event.text) {
        return `RUNNING Bash\n$ ${event.input.command}\nThe result will follow.`
      }
      const response = this.stopped ? 'FINAL Codex interrupted.' : event?.text || 'RUNNING Call codex_turn again.'
      if (!/^(FINAL|ERROR)\b/.test(response)) return response
      return [response, ...this.warnings, this.logPath && `Execution log: ${this.logPath}`].filter(Boolean).join('\n')
    } finally {
      this.onProgress = undefined
      this.polling = false
    }
  }

  async run() {
    const pending = take(this.dir)
    const stop = pending.findLastIndex(event => event.type === 'stop')
    if (stop >= 0) {
      pending.splice(0, stop + 1)
      if (!pending.length) return this.stop()
    }
    const saved = path.join(this.dir, 'thread.json')
    let task
    if (pending[0]?.type === 'start') {
      task = pending.shift()
    } else if (pending.length && fs.existsSync(saved)) {
      const next = pending.findIndex(event => event.type === 'message' && typeof event.text === 'string')
      if (next < 0) throw new Error('No pending Codex task or follow-up.')
      const [{ text }] = pending.splice(next, 1)
      if (isBridgeAnswer(text)) throw new Error('The question is no longer pending.')
      task = { ...loadSession(saved), prompt: text }
    } else throw new Error('No pending Codex task or follow-up.')

    const reports = []
    while (!this.stopped) {
      // macOS caps Unix socket paths at 103 bytes.
      this.socket = `/tmp/agy-codex-${randomUUID()}/ctl.sock`
      const req = runRequest({ ...task, controlSocket: this.socket })
      const { final, thread, queued, threads } = await this.execute(req, pending)
      if (this.stopped) return
      if (req.op === 'status') {
        const status = statusReport(req, threads)
        if (!task.threadId || !queued.length) return this.publish('FINAL ' + status)
        reports.push(status)
      } else {
        reports.push(formatReport(final, thread))
        if (final.status !== 'completed' || !thread) {
          if (queued.length) reports.push(`${queued.length} queued message(s) not run.`)
          break
        }
        task = { cwd: task.cwd, threadId: thread.threadId, sandbox: req.sandbox }
        saveSession(saved, task)
      }
      if (!queued.length) break
      task.prompt = queued.join('\n\n')
    }
    this.publish(`FINAL\n${reports.join('\n\n---\n\n')}`)
  }

  async execute(req, pending) {
    const child = this.child = spawn(process.execPath, [helper])
    const started = new Map()
    let closed = false
    let stderr = ''
    let ready = false
    let final, error, threads
    this.thread = undefined
    const queued = []
    child.once('error', err => {
      error = err
      if (!child.pid) closed = true
    })
    child.once('close', () => { closed = true })
    child.stdin.on('error', err => { error = err })
    child.stderr.setEncoding('utf8').on('data', text => { stderr = (stderr + text).slice(-2000) })
    readJsonLines(child.stdout, event => {
      switch (event.type) {
        case 'ready': ready = true; break
        case 'threads': threads = event.data; break
        case 'thread': this.thread = event; break
        case 'final': final = event; break
        case 'error': error = new Error(event.message); break
        case 'question':
          this.publish(`QUESTION Forward to the parent, then call codex_turn again.\n${event.text}\nReply via send_message with this first line followed by the JSON answer on a new line:\n@bridge-answer ${event.questionId}`, undefined, event.questionId)
          break
        case 'question-cancelled':
          this.responses = this.responses.filter(item => item.questionId !== event.questionId)
          break
        case 'call':
          this.publish(`SEND_MESSAGE Forward via send_message ("main" means the parent), then call codex_turn with callId=${event.callId} and error only on failure.\n${JSON.stringify(event.arguments)}`, event.callId)
          break
        case 'call-cancelled':
          this.responses = this.responses.filter(item => item.callId !== event.callId)
          if (this.awaitingAck === event.callId) this.awaitingAck = undefined
          break
        case 'command-start': case 'command': case 'patch':
        case 'message': case 'note': case 'steered':
          if (event.type !== 'steered') this.onProgress?.(progressText(event))
          if (event.type === 'command-start') {
            const call = mirrorCommand(event)
            started.set(event.id, call)
            this.enqueue(call)
          } else if (event.type === 'command') {
            const start = started.get(event.id)
            started.delete(event.id)
            const call = mirrorCommand(event)
            if (!start) this.enqueue(call)
            else if (this.responses.includes(start)) {
              start.text = call.text
              if (start === this.responses[0]) this.wake?.()
            } else this.publish(call.text)
          } else if (event.type === 'patch') {
            for (const call of mirrorPatch(event)) this.enqueue(call)
          } else if (event.type === 'steered') {
            this.publish(`RUNNING agy → codex: ${event.text}`)
          } else if (event.text?.trim()) {
            this.publish(event.tool ? `RUNNING ${event.text}` : `PROGRESS\n[Codex] ${event.text.trim()}`)
          }
          if (this.logFailed) break
          try {
            const file = this.logPath ?? path.join(this.dir, 'execution.jsonl')
            fs.appendFileSync(file, JSON.stringify(event) + '\n', { mode: 0o600 })
            this.logPath = file
          } catch (err) {
            this.logFailed = true
            this.warnings.push(`Execution log incomplete: ${err.message}`)
          }
          break
      }
    })
    child.stdin.end(JSON.stringify(req))
    try {
      while (!closed && !this.stopped) {
        await delay(100)
        if (this.stopped) break
        pending.push(...take(this.dir))
        if (pending.some(event => event.type === 'stop')) {
          if (ready && !closed) await post(this.socket, '/interrupt', {}).catch(() => {})
          this.stop()
          break
        }
        if (!ready || final || error) continue
        while (pending.length && !this.stopped) {
          const event = pending.shift()
          if (event?.type !== 'message' || typeof event.text !== 'string') continue
          const { text } = event
          if (isBridgeAnswer(text)) {
            const answer = /^\s*@bridge-answer\s+(\S+)\s*\n([\s\S]*)$/.exec(text)
            if (!answer) {
              this.publish('QUESTION Ask the parent to correct @bridge-answer: put "@bridge-answer <id>" on the first line followed by the JSON answer on a new line.')
              continue
            }
            try {
              await post(this.socket, '/question-answer', { questionId: answer[1], answer: JSON.parse(answer[2]) })
            } catch (err) {
              this.publish(`QUESTION Ask the parent to correct @bridge-answer ${answer[1]}: ${err.message}`)
            }
            continue
          }
          try {
            if (!(await post(this.socket, '/steer', { text })).ok) queued.push(text)
          } catch (err) {
            if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') queued.push(text)
            else this.warnings.push(`Unconfirmed delivery: ${err.message}`)
          }
        }
      }
    } finally {
      if (!closed && !child.killed) child.kill()
      this.child = undefined
      if (closed && this.socket) {
        try { fs.rmSync(path.dirname(this.socket), { recursive: true, force: true }) } catch {}
      }
    }
    if (this.stopped) return {}
    if (error) throw error
    if (!final && req.op !== 'status') throw new Error(stderr || 'Codex helper exited without a report.')
    const leftover = []
    for (const event of pending.splice(0)) {
      if (event?.type !== 'message' || typeof event.text !== 'string') continue
      if (isBridgeAnswer(event.text)) {
        this.warnings.push('Ignored late @bridge-answer after turn ended.')
        continue
      }
      leftover.push(event.text)
    }
    return { final, thread: this.thread, threads, queued: [...(final?.deferredSteers ?? []), ...queued, ...leftover] }
  }
}
