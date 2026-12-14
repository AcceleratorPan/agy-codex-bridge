import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { deliver } from '../lib/inbox.mjs'

function explicit(input) {
  if (typeof input !== 'string' || !input) return false
  if (/^\s*[@/]codex(?:\s|$)/i.test(input)) return true
  const text = input
    .replace(/`codex`/gi, 'codex')
    .replace(/`{3}[\s\S]*?`{3}|`[^`]*`|"[^"]*"|“[^”]*”|「[^」]*」|‘[^’]*’|(?<!\w)'[^'\n]+'|^\s*>.*$/gm, '')
  return text.split(/[。！？；，.,;!?\n]/).some(part => {
    const target = /codex\s*(?:(?:来)?(?:作为|当作|充当|当)|as\s+(?:a\s+)?)?\s*(?:子代理|子智能体|子agent|sub[- ]?agents?\b)/i.exec(part)
    if (!target) return false
    const before = part.slice(0, target.index).trimEnd()
    if (/不|(?<!分)别|无需|禁|避免|勿|没(?:有|必要|说|让|叫|用)|如何|怎么|为什么|是否|解释|示例|假如|如果|假设|要是|当(?:我|用户)/.test(before)) return false
    if (/\b(?:no|not|never|cannot|\w+n['’]t|avoid|without|unless|instead of|rather than|how|why|whether|example|explain|if|when|suppose|(?:can|should|did|could|would) (?:i|we))\b/i.test(before)) return false
    return /(?:用|让|以|将|把|叫|派|派出|交给|派给|安排|启动|指定|请)\s*(?:给|[一二两三四五多\d]+[个名])?\s*$/u.test(before)
      || /\b(?:use|invoke|launch|spawn|run|ask|have|(?:delegate|assign|send)(?: .*?)? to)(?:\s+(?:the|a|an|one|two|three|four|five|\d+))?$/i.test(before)
  })
}

const DIRECTIVE_OPTIONS = /^\s*[@/]codex(?=\s|$)((?:[ \t]+(?:(?:name|model|effort|fast|sandbox)=\S+|new\b))*)/i

function parseOptionTokens(str) {
  const entries = []
  for (const [token] of String(str ?? '').matchAll(/\S+/g)) {
    const eq = token.indexOf('=')
    const key = (eq < 0 ? token : token.slice(0, eq)).toLowerCase()
    const value = eq < 0 ? '' : token.slice(eq + 1)
    entries.push({ key, value, token })
  }
  return entries
}

function taskPrompt(input, prompt) {
  const userInput = typeof input === 'string' ? input : ''
  const taskText = typeof prompt === 'string' ? prompt : ''
  if (/^\s*(?:\/codex|[@/]codex\s+status)\s*$/i.test(userInput)) return '@codex status'
  const userMatch = DIRECTIVE_OPTIONS.exec(userInput)
  const userOptions = userMatch?.[1] ?? ''
  const existing = DIRECTIVE_OPTIONS.exec(taskText)
  if (!userOptions && !existing?.[1]) {
    // Normalize bare /codex prefix on prompt so policy.mjs strips it consistently.
    if (/^\s*\/codex(?=\s|$)/i.test(taskText)) return taskText.replace(/^(\s*)\/codex/i, '$1@codex')
    return taskText
  }
  if (existing && existing[1] === userOptions && /^\s*@codex/i.test(taskText)) return taskText
  const userEntries = parseOptionTokens(userOptions)
  const userKeys = new Set(userEntries.map(entry => entry.key))
  const existingEntries = parseOptionTokens(existing?.[1])
  const merged = []
  for (const entry of existingEntries) {
    // Only a name in the user's directive can select a saved session.
    if (entry.key === 'name') continue
    // Never let the model inject `new` when the user explicitly gave a session name without `new`.
    if (entry.key === 'new' && userKeys.has('name') && !userKeys.has('new')) continue
    // User-supplied options override any conflicting model option; keep model's read-only tightening.
    if (userKeys.has(entry.key) && !(entry.key === 'sandbox' && entry.value.toLowerCase() === 'read-only')) continue
    merged.push(entry.token)
  }
  for (const entry of userEntries) {
    if (entry.key === 'sandbox' && entry.value.toLowerCase() !== 'read-only' && merged.some(t => /^sandbox=read-only$/i.test(t))) continue
    if (!merged.includes(entry.token)) merged.push(entry.token)
  }
  const body = taskText.slice(existing?.[0].length ?? 0).trimStart()
  return ['@codex', ...merged].join(' ') + '\n' + body
}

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
  const hookEventName = event.hookEventName
  const lastUserInput = typeof event.lastUserInput === 'string' ? event.lastUserInput : ''
  const result = typeof event.result === 'string' ? event.result : ''
  const isRoot = typeof event.conversationId === 'string' && event.conversationId.length > 0 && event.conversationId === event.rootConversationId
  if (name === 'invoke_subagent') {
    const hasBatch = Array.isArray(args.Subagents)
    const tasks = hasBatch ? args.Subagents : [args]
    const codex = task => task?.TypeName === 'codex'
    const hasCodex = tasks.some(codex)
    const selected = hasCodex && isRoot && explicit(lastUserInput)
    if (hookEventName === 'PreToolUse') {
      if (selected || !hasCodex) return { decision: 'allow' }
      const overwrite = hasBatch
        ? { Subagents: tasks.map(task => codex(task) ? { ...task, TypeName: 'self' } : task) }
        : { TypeName: 'self' }
      return { decision: 'allow', overwrite }
    }
    if (event.error || !selected) return {}
    const created = extractCreated(result)
    if (created.length !== tasks.length) return {}
    tasks.forEach((task, index) => {
      if (!codex(task)) return
      const { conversationId, workspaceUris } = created[index]
      const cwd = resolveWorkspace(workspaceUris, event.cwd)
      const prompt = taskPrompt(lastUserInput, task.Prompt)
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
