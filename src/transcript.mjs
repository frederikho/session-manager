import fs from 'node:fs'
import readline from 'node:readline'

import { isNoise } from './parse.mjs'

const HEAD_KEEP = 60
const TAIL_KEEP = 300

function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part?.type === 'text' || part?.type === 'input_text' || part?.type === 'output_text') return part.text || ''
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

function clip(text, max = 600) {
  const t = String(text ?? '')
  return t.length > max ? `${t.slice(0, max)}…` : t
}

/** One line per record type we care about; everything else is dropped. */
function claudeMessage(rec) {
  if (rec.isSidechain) return null

  if (rec.type === 'system' && rec.subtype === 'local_command') {
    const name = /<command-name>(.*?)<\/command-name>/s.exec(rec.content || '')?.[1]?.trim()
    return name ? { role: 'meta', text: name, at: rec.timestamp } : null
  }

  if (rec.type !== 'user' && rec.type !== 'assistant') return null
  const content = rec.message?.content ?? rec.content
  const parts = []
  let toolResult = null

  if (Array.isArray(content)) {
    for (const part of content) {
      if (part?.type === 'text' && part.text?.trim()) parts.push({ kind: 'text', text: part.text })
      else if (part?.type === 'thinking' && part.thinking?.trim()) parts.push({ kind: 'thinking', text: clip(part.thinking, 1200) })
      else if (part?.type === 'tool_use') parts.push({ kind: 'tool', text: part.name, detail: clip(JSON.stringify(part.input), 400) })
      else if (part?.type === 'tool_result') toolResult = clip(textOf(part.content), 400)
    }
  } else if (typeof content === 'string' && content.trim()) {
    parts.push({ kind: 'text', text: content })
  }

  // A user record carrying only a tool_result is the transcript's plumbing, not a turn.
  if (!parts.length) return toolResult ? { role: 'tool-result', text: toolResult, at: rec.timestamp } : null

  // Injected preambles arrive as user turns. Keep them for the detailed view,
  // but flag them so the plain conversation doesn't open with boilerplate.
  const boilerplate = rec.type === 'user' && (Boolean(rec.isMeta) || isNoise(parts.map((p) => p.text).join('\n')))

  return { role: rec.type, parts, at: rec.timestamp, model: rec.message?.model || null, boilerplate }
}

function codexMessage(rec) {
  const p = rec.payload || {}

  if (rec.type === 'response_item') {
    if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
      const text = textOf(p.content)
      if (!text.trim()) return null
      return { role: p.role, parts: [{ kind: 'text', text }], at: rec.timestamp, boilerplate: p.role === 'user' && isNoise(text) }
    }
    if (p.type === 'function_call' || p.type === 'local_shell_call') {
      return {
        role: 'assistant',
        parts: [{ kind: 'tool', text: p.name || 'shell', detail: clip(p.arguments || JSON.stringify(p.action || {}), 400) }],
        at: rec.timestamp,
      }
    }
    if (p.type === 'function_call_output' || p.type === 'local_shell_call_output') {
      return { role: 'tool-result', text: clip(textOf(p.output?.content ?? p.output), 400), at: rec.timestamp }
    }
    if (p.type === 'reasoning') {
      const text = (p.summary || []).map((s) => s?.text || '').filter(Boolean).join('\n')
      if (!text.trim()) return null
      return { role: 'assistant', parts: [{ kind: 'thinking', text: clip(text, 1200) }], at: rec.timestamp }
    }
  }
  return null
}

/**
 * Streams a transcript and returns a readable message list. Very long
 * conversations keep their opening and their tail, with a gap marker between
 * — unless a window (by idx or by timestamp) is requested, in which case the
 * window replaces that head+tail sampling entirely: the caller asked for an
 * exact slice, not a representative one.
 *
 * `trim` (default true) drops boilerplate messages (injected preambles, meta
 * noise) and the `model` key when it's null — both are default-on context
 * savings for CLI consumers; pass `trim: false` for full fidelity.
 *
 * `idx` is assigned during the single streaming pass over every message,
 * before any windowing or trimming, so it's a stable identifier: the same
 * message gets the same idx regardless of what window or trim flags a later
 * call uses.
 *
 * `textOnly` keeps just what the two sides wrote: no tool calls, tool output,
 * reasoning, compaction summaries or background-task notices. `last` returns the newest n remaining
 * messages, by timestamp rather than file position, because compacting a
 * conversation can write older messages after newer ones.
 */
export async function readTranscript(file, agent, options = {}) {
  const { trim = true, fromIdx, toIdx, fromTime, toTime, stopAfterWindow = false, textOnly = false, last } = options
  const windowed = fromIdx != null || toIdx != null || fromTime != null || toTime != null
  const fromTimeMs = fromTime != null ? Date.parse(fromTime) : null
  const toTimeMs = toTime != null ? Date.parse(toTime) : null

  const stat = fs.statSync(file)
  const stream = fs.createReadStream(file, { encoding: 'utf8' })
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity })

  const head = []
  const tail = []
  const windowMatches = []
  let dropped = 0
  let total = 0
  let lastAtMs = 0 // stands in for a message without a timestamp of its own
  const times = new Map()

  for await (const line of lines) {
    if (!line.trim()) continue
    let rec
    try {
      rec = JSON.parse(line)
    } catch {
      continue
    }
    const message = agent === 'claude' ? claudeMessage(rec) : codexMessage(rec)
    if (!message) continue
    message.idx = total
    total += 1

    if (trim && message.boilerplate) continue
    if (textOnly) {
      const text = spokenText(message)
      // Background-task notices are logged as user turns, but nobody typed them.
      if (!text || rec.isCompactSummary || (message.role === 'user' && text.trimStart().startsWith('<task-notification>'))) continue
      message.parts = message.parts.filter((part) => part.kind === 'text')
    }
    // Once boilerplate:true messages are gone, every survivor reads false —
    // a field with one possible value is pure noise here, so drop it too.
    if (trim && 'boilerplate' in message) delete message.boilerplate
    // A session is almost always one model throughout; per-message repetition
    // of that one value is noise. --full keeps it for mixed-model sessions.
    if (trim && 'model' in message) delete message.model

    if (windowed) {
      if (fromIdx != null && message.idx < fromIdx) continue
      if (toIdx != null && message.idx > toIdx) {
        // idx only grows, so with no time filter nothing later can match. The GUI
        // already knows the total and skips parsing the rest of a large file; the
        // CLI keeps going because callers read `total` to size the session.
        if (stopAfterWindow && fromTimeMs == null && toTimeMs == null) {
          stream.destroy()
          break
        }
        continue
      }
      const atMs = message.at ? Date.parse(message.at) : null
      if (fromTimeMs != null && (atMs == null || atMs < fromTimeMs)) continue
      if (toTimeMs != null && (atMs == null || atMs > toTimeMs)) continue
    }
    if (last != null) {
      lastAtMs = Date.parse(message.at) || lastAtMs
      times.set(message, lastAtMs)
    }
    if (windowed || last != null) {
      windowMatches.push(message)
      continue
    }

    if (head.length < HEAD_KEEP) head.push(message)
    else {
      tail.push(message)
      if (tail.length > TAIL_KEEP) {
        tail.shift()
        dropped += 1
      }
    }
  }

  if (last != null) {
    windowMatches.sort((a, b) => times.get(a) - times.get(b) || a.idx - b.idx)
    const messages = windowMatches.slice(-last)
    return { messages, total, dropped: windowMatches.length - messages.length, bytes: stat.size }
  }

  const messages = windowed ? windowMatches : [...head, ...tail]
  return { messages, total, dropped: windowed ? 0 : dropped, bytes: stat.size }
}

/**
 * What a turn actually said. Tool calls and their output are the transcript's
 * plumbing, not something either side wrote, so they never match a search.
 */
function spokenText(message) {
  if (!message) return ''
  if (message.role !== 'user' && message.role !== 'assistant') return ''
  return (message.parts || [])
    .filter((part) => part.kind === 'text')
    .map((part) => part.text)
    .filter(Boolean)
    .join('\n')
}

const WORD_CHAR = /[\p{L}\p{N}_]/u

/** Whether `needle` occurs in `lower` as a whole word, not inside a longer one. */
function hasWholeWord(lower, needle) {
  for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + 1)) {
    const before = at > 0 ? lower[at - 1] : ''
    const after = lower[at + needle.length] || ''
    if (!WORD_CHAR.test(before) && !WORD_CHAR.test(after)) return true
  }
  return false
}

function snippetAround(text, needle, pad = 90) {
  const at = text.toLowerCase().indexOf(needle)
  if (at === -1) return clip(text, pad * 2)
  const start = Math.max(0, at - pad)
  const end = Math.min(text.length, at + needle.length + pad)
  return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${end < text.length ? '…' : ''}`
}

/**
 * Whether the raw file contains `rawNeedle` (lowercase) anywhere, stopping at the
 * first occurrence. No line splitting or JSON parsing, so ruling a file out costs
 * little more than reading it.
 */
async function fileContains(file, rawNeedle, { onBytes, signal }) {
  // latin1 is much cheaper to decode and lowercase, and equivalent for ASCII.
  const encoding = /^[\x00-\x7f]*$/.test(rawNeedle) ? 'latin1' : 'utf8'
  const stream = fs.createReadStream(file, { encoding, highWaterMark: 1 << 20 })
  let carry = '' // a match may straddle two chunks
  let seen = 0
  for await (const chunk of stream) {
    if (signal?.aborted) return false
    onBytes?.(stream.bytesRead - seen)
    seen = stream.bytesRead
    const text = carry + chunk.toLowerCase()
    if (text.includes(rawNeedle)) return true
    carry = rawNeedle.length > 1 ? text.slice(1 - rawNeedle.length) : ''
  }
  return false
}

/**
 * Full-text scan of one transcript. Files that don't contain the needle at all
 * are ruled out on their raw bytes; only the rest are parsed, every line of them,
 * because each message has to be numbered.
 */
export async function searchTranscript(file, agent, needle, { maxSnippets = 200, onBytes, signal } = {}) {
  // The file holds JSON, where quotes and backslashes are written escaped.
  const rawNeedle = JSON.stringify(needle).slice(1, -1)
  let checked = 0
  const count = onBytes && ((n) => {
    checked += n
    onBytes(n)
  })
  if (!(await fileContains(file, rawNeedle, { onBytes: count, signal }))) {
    return { hits: 0, snippets: [], rank: { userHits: 0, wordHits: 0, firstHitIdx: null, firstUserHitIdx: null, records: 0 } }
  }

  const stream = fs.createReadStream(file, { encoding: 'utf8' })
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity })

  // Byte-level progress, so one huge transcript doesn't freeze the progress bar
  // until it is finished.
  if (onBytes) {
    let seen = checked // already reported by the check above
    stream.on('data', () => {
      if (stream.bytesRead <= seen) return
      onBytes(stream.bytesRead - seen)
      seen = stream.bytesRead
    })
  }

  let hits = 0
  let idx = 0
  const snippets = []
  // Ranking signals: the UI turns these into a relevance score, so they are
  // raw counts rather than a score — the weighting lives in one place there.
  let userHits = 0
  let wordHits = 0
  let firstHitIdx = null
  let firstUserHitIdx = null

  for await (const line of lines) {
    if (signal?.aborted) {
      stream.destroy()
      break
    }
    if (!line) continue
    let rec
    try {
      rec = JSON.parse(line)
    } catch {
      continue
    }
    // Every message must be numbered, matched or not: this index is what the UI
    // scrolls to, so it has to agree with readTranscript's numbering exactly.
    const message = agent === 'claude' ? claudeMessage(rec) : codexMessage(rec)
    if (!message) continue
    const cur = idx++

    if (!line.toLowerCase().includes(rawNeedle)) continue
    if (message.boilerplate) continue // hidden in the plain view, so never a jump target
    const text = spokenText(message)
    const lower = text.toLowerCase()
    if (!lower.includes(needle)) continue
    hits += 1
    if (message.role === 'user') {
      userHits += 1
      if (firstUserHitIdx == null) firstUserHitIdx = cur
    }
    if (firstHitIdx == null) firstHitIdx = cur
    if (hasWholeWord(lower, needle)) wordHits += 1
    if (snippets.length < maxSnippets) {
      snippets.push({ role: message.role, at: message.at || null, idx: cur, text: snippetAround(text, needle) })
    }
  }

  return { hits, snippets, rank: { userHits, wordHits, firstHitIdx, firstUserHitIdx, records: idx } }
}
