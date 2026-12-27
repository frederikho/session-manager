import fs from 'node:fs'
import readline from 'node:readline'

import { isNoise, textOf } from './parse.mjs'

/**
 * The user and assistant messages of a Claude transcript, keyed by uuid in file order.
 * Bookkeeping records (mode, titles, snapshots...) are ignored on purpose: opening a
 * conversation appends some, and they are not work worth protecting.
 * `badLine` is the 1-based number of the first non-blank line that is not JSON.
 */
export async function readMessages(file) {
  const messages = new Map()
  let badLine = null
  let n = 0
  const lines = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })
  for await (const line of lines) {
    n += 1
    if (!line.trim()) continue
    let rec
    try {
      rec = JSON.parse(line)
    } catch {
      badLine ??= n
      continue
    }
    if ((rec.type !== 'user' && rec.type !== 'assistant') || !rec.uuid) continue
    const text = textOf(rec.message?.content ?? rec.content).replace(/\s+/g, ' ').trim().slice(0, 160)
    messages.set(rec.uuid, { role: rec.type, at: rec.timestamp || null, text })
  }
  return { messages, badLine }
}

/** How the destination's messages relate to the source's. */
export function relate(source, destination) {
  const destOnly = [...destination.keys()].some((id) => !source.has(id))
  const sourceOnly = [...source.keys()].some((id) => !destination.has(id))
  if (destOnly && sourceOnly) return 'diverged'
  if (sourceOnly) return 'dest-behind'
  if (destOnly) return 'dest-ahead'
  return 'same'
}

/** What `mine` has that `other` lacks: how many messages, when, and the first real prompt. */
export function newSide(mine, other) {
  let count = 0
  let lastAt = null
  let firstPrompt = null
  for (const [id, message] of mine) {
    if (other.has(id)) continue
    count += 1
    lastAt = message.at || lastAt
    if (!firstPrompt && message.role === 'user' && !isNoise(message.text)) firstPrompt = message.text
  }
  return { count, lastAt, firstPrompt }
}
