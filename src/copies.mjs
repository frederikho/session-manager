import { encodeProjectDir } from './paths.mjs'
import { readMessages, relate } from './transcriptDiff.mjs'

/** Most recently continued first; on a tie the longer file, then the one on this machine. */
function newestFirst(a, b) {
  return (
    String(b.updatedAt).localeCompare(String(a.updatedAt)) ||
    (b.size || 0) - (a.size || 0) ||
    Number(Boolean(a.readOnly)) - Number(Boolean(b.readOnly))
  )
}

/**
 * One conversation can exist as several files: renaming a project leaves the old
 * folder's copy behind, and mirrors repeat what another machine has. Groups them
 * by conversation, each group newest first, the groups themselves newest first.
 */
export function groupCopies(sessions) {
  const groups = new Map()
  for (const s of sessions) {
    const key = `${s.agent}:${s.id}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(s)
  }
  return [...groups.values()].map((g) => g.sort(newestFirst)).sort((a, b) => newestFirst(a[0], b[0]))
}

/**
 * The copy to show for one conversation: the newest one that contains every other
 * copy's messages. If the copies diverged none does, and the newest is used.
 * `others` says per remaining copy how many of its messages the chosen one lacks
 * (null when that can't be compared: Codex messages have no ids).
 */
export async function chooseCopy(copies) {
  if (copies.length === 1) return { chosen: copies[0], others: [] }
  const loaded = []
  for (const session of copies) {
    let messages = null
    if (session.agent === 'claude') {
      try {
        messages = (await readMessages(session.file)).messages
      } catch {
        /* unreadable copy: never preferred, reported as not comparable */
      }
    }
    loaded.push({ session, messages })
  }
  const readable = loaded.filter((c) => c.messages)
  const complete = readable.find((c) => readable.every((o) => o === c || ['same', 'dest-behind'].includes(relate(c.messages, o.messages))))
  const chosen = complete || readable[0] || loaded[0]
  const others = loaded
    .filter((c) => c !== chosen)
    .map((c) => ({
      session: c.session,
      missingHere: c.messages && chosen.messages ? [...c.messages.keys()].filter((id) => !chosen.messages.has(id)).length : null,
    }))
  return { chosen: chosen.session, others }
}

/** Whether a session belongs to `project`: part of its working directory or project-folder name. */
export function inProject(session, project) {
  const wanted = project.toLowerCase()
  const folder = (session.project || '').toLowerCase()
  return (session.cwd || '').toLowerCase().includes(wanted) || folder.includes(wanted) || folder.includes(encodeProjectDir(wanted))
}
