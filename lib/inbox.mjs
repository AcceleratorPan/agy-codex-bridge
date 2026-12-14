import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const validId = id => typeof id === 'string' && /^[\w-]+$/.test(id)
const validDir = dir => typeof dir === 'string' && path.isAbsolute(dir)
const isDir = dir => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false
let seq = 0

function base(artifacts, root) {
  return path.join(path.dirname(artifacts), root, '.system_generated', 'agy-codex')
}

export function inbox(meta) {
  const artifacts = meta?.['antigravity.google/artifacts_dir']
  const root = meta?.['antigravity.google/root_conversation_id']
  const id = meta?.['antigravity.google/conversation_id']
  if (!validDir(artifacts) || !validId(root) || !validId(id) || root === id) return
  const dir = path.join(base(artifacts, root), id)
  if (isDir(dir)) return dir
}

export function deliver({ artifactDirectoryPath, rootConversationId }, ids, event) {
  if (!validDir(artifactDirectoryPath) || !validId(rootConversationId)) return
  const parent = base(artifactDirectoryPath, rootConversationId)
  if (event.type !== 'start' && !isDir(parent)) return
  const targets = ids === null ? fs.readdirSync(parent) : Array.isArray(ids) ? ids : []
  for (const id of targets) {
    if (!validId(id) || id === rootConversationId) continue
    const dir = path.join(parent, id)
    if (event.type === 'start') fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    else if (!isDir(dir)) continue
    const stamp = process.hrtime.bigint().toString().padStart(20, '0')
    const unique = `${stamp}-${process.pid}-${String(++seq).padStart(4, '0')}-${randomBytes(4).toString('hex')}`
    const name = path.join(dir, unique)
    fs.writeFileSync(name, JSON.stringify(event), { mode: 0o600 })
    fs.renameSync(name, name + '.event')
  }
}

export function take(dir) {
  if (!isDir(dir)) return []
  const events = []
  for (const name of fs.readdirSync(dir).filter(name => name.endsWith('.event')).sort()) {
    const file = path.join(dir, name)
    let raw
    try {
      raw = fs.readFileSync(file, 'utf8')
    } catch (err) {
      if (err.code === 'ENOENT') continue
      throw err
    }
    try {
      fs.unlinkSync(file)
    } catch (err) {
      if (err.code === 'ENOENT') continue
      throw err
    }
    try {
      const event = JSON.parse(raw)
      if (event && typeof event === 'object') events.push(event)
    } catch {}
  }
  return events
}
