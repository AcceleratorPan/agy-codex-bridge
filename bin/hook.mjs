import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { deliver } from '../lib/inbox.mjs'

function extractCreated(result) {
  if (typeof result !== 'string' || !result) return []
  const created = []
  let depth = 0
  let start = -1
  let quoted = false
  for (let i = 0; i < result.length; i++) {
    const c = result[i]
    if (quoted) {
      if (c === '\\') i++
      else if (c === '"') quoted = false
    } else if (c === '"') quoted = depth > 0
    else if (c === '{' && depth++ === 0) start = i
    else if (c === '}' && depth > 0 && --depth === 0) {
      try {
        const obj = JSON.parse(result.slice(start, i + 1))
        if (obj && typeof obj === 'object' && typeof obj.conversationId === 'string') created.push(obj)
      } catch {}
    }
  }
  return created
}

function resolveWorkspace(workspaceUris, fallbackCwd) {
  const uri = Array.isArray(workspaceUris) ? workspaceUris[0] : undefined
  if (typeof uri === 'string' && uri.startsWith('file:')) {
    try {
      return fileURLToPath(uri)
    } catch {}
  }
  return fallbackCwd
}

function route(event) {
  if (!event || typeof event !== 'object') return {}
  const toolCall = event.toolCall && typeof event.toolCall === 'object' ? event.toolCall : {}
  const name = toolCall.name
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {}
  const result = typeof event.result === 'string' ? event.result : ''
  const isRoot = typeof event.conversationId === 'string' && event.conversationId.length > 0 && event.conversationId === event.rootConversationId
  if (name === 'invoke_subagent') {
    if (event.error || !isRoot) return {}
    const tasks = Array.isArray(args.Subagents) ? args.Subagents : [args]
    const created = extractCreated(result)
    if (created.length !== tasks.length) return {}
    tasks.forEach((task, index) => {
      if (task?.TypeName !== 'codex') return
      const { conversationId, workspaceUris } = created[index]
      const cwd = resolveWorkspace(workspaceUris, event.cwd)
      const prompt = typeof task.Prompt === 'string' ? task.Prompt : ''
      deliver(event, [conversationId], { type: 'start', prompt, description: typeof task.Role === 'string' ? task.Role : '', cwd })
    })
  } else if (!event.error && name === 'send_message') {
    if (typeof args.Message === 'string' && args.Recipient !== event.conversationId) {
      deliver(event, [args.Recipient], { type: 'message', text: args.Message })
    }
  } else if (!event.error && name === 'manage_subagents' && isRoot) {
    if (args.Action === 'kill' && Array.isArray(args.ConversationIds)) deliver(event, args.ConversationIds, { type: 'stop' })
    if (args.Action === 'kill_all') deliver(event, null, { type: 'stop' })
  }
  return {}
}

let inputEvent
try {
  inputEvent = JSON.parse(fs.readFileSync(0, 'utf8') || '{}')
} catch {
  inputEvent = {}
}
console.log(JSON.stringify(route(inputEvent)))
