import fs from 'node:fs'
import path from 'node:path'

/** Start time of a process in clock ticks (field 22 of /proc/<pid>/stat), or null when unknown. */
function startTime(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    // The command name sits in parentheses and may contain spaces; fields resume after the last ')'.
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null
  } catch {
    return null
  }
}

function alive({ pid, procStart }) {
  if (!Number.isInteger(pid)) return false
  try {
    process.kill(pid, 0)
  } catch (err) {
    if (err.code !== 'EPERM') return false
  }
  // A recycled pid belongs to a different process than the one that wrote the entry.
  const start = startTime(pid)
  if (start !== null && procStart != null && String(procStart) !== start) return false
  return true
}

/**
 * The pid of a running Claude Code that has this conversation open, or null.
 * Claude registers each live process in `<home>/sessions/<pid>.json`; entries left
 * behind by a crash name a process that is gone or has been replaced.
 */
export function runningPid(home, sessionId) {
  const dir = path.join(home, 'sessions')
  let names = []
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'))
  } catch {
    return null
  }
  for (const name of names) {
    try {
      const entry = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
      if (entry.sessionId === sessionId && alive(entry)) return entry.pid
    } catch {
      /* unreadable entry: not evidence of anything running */
    }
  }
  return null
}
