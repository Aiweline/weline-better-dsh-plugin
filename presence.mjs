/**
 * Cross-session presence, blackboard and mail for weline-better-dsh.
 *
 * Pure logic module: no cordis, no agent objects, no process state. Everything
 * the plugin wires to DSH events lives in index.mjs; everything that decides
 * WHAT is shared — relevance, formats, budgets, store-and-forward semantics —
 * lives here so it can be tested without a harness.
 *
 * Layout under the store root (default ~/.dsh/better-dsh-shared):
 *   presence/<sessionId>.json   one record per session, owner-written, no contention
 *   events.jsonl                append-only architecture-change events (all projects)
 *   mail/<sessionId>.jsonl      append-only messages addressed to one session
 *   mail-read/<sessionId>.json  recipient-written read cursor { through: number }
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, appendFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'

/** Canonicalize a path the same way the lock table does: absolute, dots resolved, no trailing slash. */
export function canon(path) {
  if (typeof path !== 'string' || path.length === 0) return path
  const out = resolve(path)
  return out.length > 1 && out.endsWith(sep) ? out.slice(0, -1) : out
}

/**
 * Relevance boundary: same or nested cwd. `/a/bc` is NOT inside `/a/b` — the
 * separator check is the whole point. Missing cwd means unknown, and unknown
 * must not notify: better silent than noisy.
 */
export function sameProject(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left.length === 0 || right.length === 0) return false
  const a = canon(left)
  const b = canon(right)
  return a === b || a.startsWith(b + sep) || b.startsWith(a + sep)
}

/** `session-<uuid>` -> first uuid segment; bare uuid -> same. Stable display key for humans. */
export function shortId(sessionId) {
  if (typeof sessionId !== 'string') return '?'
  const bare = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId
  return bare.split('-')[0] || bare.slice(0, 8)
}

/** Hard cap with a single ellipsis, never exceeding max. */
export function truncate(text, max) {
  if (typeof text !== 'string') return ''
  if (text.length <= max) return text
  return text.slice(0, max - 1) + '…'
}

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** Atomic write: temp file + rename, same pattern the plugin uses elsewhere. */
function writeJsonAtomic(path, value) {
  mkdirSync(join(path, '..'), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, 'utf8')
  renameSync(temporary, path)
}

function readJsonl(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => {
      try {
        return JSON.parse(line)
      } catch {
        return undefined
      }
    })
    .filter(entry => entry !== undefined)
}

/**
 * Create the shared-store facade bound to one root directory. Tests pass a
 * temp root; the plugin passes the default. No silent fallback: callers that
 * need a store must say where it lives.
 */
export function createSharedStore({ root }) {
  if (typeof root !== 'string' || root.length === 0) {
    throw new Error('createSharedStore: root directory is required — no default is guessed here')
  }
  const presenceDir = join(root, 'presence')
  const eventsFile = join(root, 'events.jsonl')
  const mailDir = join(root, 'mail')
  const mailReadDir = join(root, 'mail-read')

  function writePresence(record) {
    if (typeof record?.sessionId !== 'string' || record.sessionId.length === 0) {
      throw new Error('writePresence: record.sessionId is required')
    }
    writeJsonAtomic(join(presenceDir, `${record.sessionId}.json`), record)
  }

  function readPresenceAll() {
    if (!existsSync(presenceDir)) return []
    return readdirSync(presenceDir)
      .filter(name => name.endsWith('.json'))
      .map(name => readJsonFile(join(presenceDir, name)))
      .filter(record => record !== undefined && typeof record.sessionId === 'string')
  }

  function removePresence(sessionId) {
    const path = join(presenceDir, `${sessionId}.json`)
    if (existsSync(path)) unlinkSync(path)
  }

  function appendEvent(event) {
    mkdirSync(root, { recursive: true })
    appendFileSync(eventsFile, `${JSON.stringify(event)}\n`, 'utf8')
  }

  function readEvents({ project, limit = 20 }) {
    const relevant = readJsonl(eventsFile).filter(event => sameProject(event.project, project))
    return relevant.slice(-limit)
  }

  function appendMail(toSessionId, message) {
    mkdirSync(mailDir, { recursive: true })
    appendFileSync(join(mailDir, `${toSessionId}.jsonl`), `${JSON.stringify(message)}\n`, 'utf8')
  }

  function readCursor(sessionId) {
    const cursor = readJsonFile(join(mailReadDir, `${sessionId}.json`))
    return typeof cursor?.through === 'number' ? cursor.through : 0
  }

  /** Unread messages for a session, oldest first. */
  function readMail(sessionId) {
    const all = readJsonl(join(mailDir, `${sessionId}.jsonl`))
    return all.slice(readCursor(sessionId))
  }

  /** Move the read cursor past everything currently in the box. */
  function markMailRead(sessionId) {
    const total = readJsonl(join(mailDir, `${sessionId}.jsonl`)).length
    writeJsonAtomic(join(mailReadDir, `${sessionId}.json`), { through: total })
  }

  return {
    root, writePresence, readPresenceAll, removePresence,
    appendEvent, readEvents, appendMail, readMail, markMailRead,
  }
}

/**
 * Compose the one compact awareness block injected before a step.
 * Returns null when there is nothing worth saying — silence is the zero-cost
 * default, so a session alone in its project never pays a token.
 *
 * Budget is hard: the block is trimmed line by line and finally hard-truncated,
 * never exceeding maxChars.
 */
export function formatAwareness({ records, events, selfId, selfCwd, maxChars = 600 }) {
  const peers = (records ?? []).filter(record =>
    record.sessionId !== selfId && sameProject(record.cwd, selfCwd))
  const relevantEvents = (events ?? []).filter(event => sameProject(event.project, selfCwd))
  if (peers.length === 0 && relevantEvents.length === 0) return null

  const lines = []
  for (const peer of peers.slice(0, 5)) {
    const locks = Array.isArray(peer.locks) && peer.locks.length > 0 ? ` 锁${peer.locks.length}` : ''
    lines.push(`· ${shortId(peer.sessionId)} 在做「${truncate(peer.task ?? '', 60)}」${locks}`)
  }
  const extra = peers.length - 5
  if (extra > 0) lines.push(`· …另有 ${extra} 个同项目会话`)
  const last = relevantEvents[relevantEvents.length - 1]
  if (last !== undefined) {
    lines.push(`· 架构改动@${shortId(last.sessionId)}：${truncate(last.task ?? '', 60)}`)
  }

  let text = `同项目在场 ${peers.length} 个会话：\n${lines.join('\n')}`
  if (text.length > maxChars) text = truncate(text, maxChars)
  return text
}
