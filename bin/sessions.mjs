#!/usr/bin/env node
import { execFile } from 'node:child_process'

import { applyImport, ImportStop, planImport } from '../src/importSession.mjs'
import { chooseCopy, groupCopies, inProject } from '../src/copies.mjs'
import { createServer } from '../src/server.mjs'
import { scanAll } from '../src/scan.mjs'
import { readTranscript, searchTranscript } from '../src/transcript.mjs'

const args = process.argv.slice(2)

function flag(name, fallback) {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}

/** Like flag(), but a given flag without a usable value is an error, not ignored. */
function valueFlag(name) {
  if (!args.includes(`--${name}`)) return null
  const value = flag(name, null)
  if (value == null || value.startsWith('--')) {
    console.error(`--${name} needs a value.`)
    process.exit(1)
  }
  return value
}

function countFlag(name, fallback) {
  const value = valueFlag(name)
  if (value == null) return fallback
  if (!/^[1-9]\d*$/.test(value)) {
    console.error(`--${name} needs a whole number above 0, not "${value}".`)
    process.exit(1)
  }
  return Number(value)
}

function openBrowser(url) {
  if (process.platform === 'win32') execFile('cmd', ['/c', 'start', '', url])
  else if (process.platform === 'darwin') execFile('open', [url])
  else execFile('xdg-open', [url], () => {})
}

if (args.includes('--help') || args.includes('-h')) {
  console.log(`sessions — browse, sync and delete Claude Code + Codex sessions

  sessions                    start the GUI and open it in the browser
  sessions --port 18789       use a specific port
  sessions --no-open          start the server without opening a browser
  sessions --list             print a summary to the terminal instead of the GUI
  sessions --json             print the full scan as JSON

  sessions list               print recent conversations as JSON, newest first,
                               without their text
    --project <text>            only those whose folder contains this text
    --host <name>               only those on this host
    --limit <n>                 how many to print (default 20)
  sessions get <id-or-prefix> print one session's transcript as JSON, found by
                               full id or unambiguous prefix, across every
                               location (local, WSL, SSH mirrors, shared).
                               Trimmed by default: boilerplate messages are
                               dropped, and the boilerplate + model fields are
                               omitted entirely to save context.
                               If the conversation exists in several places, the
                               most complete copy is printed and the rest are
                               listed under "otherCopies".
    --last <n>                  only the newest n messages, in time order
    --text-only                 only what user and assistant wrote: no tool calls,
                               tool output or reasoning
    --host <name>               only consider copies on this host
    --project <text>            only consider copies whose folder contains this text
    --full                      disable trimming — include boilerplate + model
    --from-idx <n>               only messages with idx >= n (see printed idx)
    --to-idx <n>                 only messages with idx <= n
    --from-time <iso>            only messages at/after this timestamp
    --to-time <iso>               only messages at/before this timestamp
                               (an idx or time window replaces the default
                               head+tail sampling with the exact slice asked for)
  sessions import <id-or-prefix> [--cwd <folder>]
                               make a conversation from another machine's mirror
                               resumable here. Run it on the machine you are moving
                               TO. Never overwrites work: a copy that is behind is
                               updated (after a backup), one that is the same or
                               ahead is left alone, and if both sides continued it
                               stops and changes nothing.
  sessions search <query>     full-text search across every session; prints
                               compact per-session snippets, not full transcripts
    --host <name>              only search sessions on this host
    --project <text>            only search sessions whose folder contains this text
                               (much faster than searching everything)
    --limit <n>                 max sessions to return, most relevant first (default 20)
`)
  process.exit(0)
}

if (args.includes('--list') || args.includes('--json')) {
  const data = scanAll()
  if (args.includes('--json')) {
    console.log(JSON.stringify(data, null, 2))
  } else {
    console.log(`Locations:`)
    for (const loc of data.locations) console.log(`  ${loc.label}  ${loc.root}`)
    console.log(`\nShared: claude=${data.shared.claude || '(none)'}\n        codex=${data.shared.codex || '(none)'}`)
    const counts = {}
    for (const s of data.sessions) counts[s.status] = (counts[s.status] || 0) + 1
    console.log(`\n${data.sessions.length} sessions: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ')}`)
    if (data.emptySkipped) console.log(`${data.emptySkipped} empty session${data.emptySkipped === 1 ? '' : 's'} hidden (opened, never used)`)
  }
  process.exit(0)
}

/** Small, stable summary of a session — no raw file paths, no every-field dump. */
function sessionSummary(s) {
  return { id: s.id, host: s.host, agent: s.agent, title: s.title, cwd: s.cwd, project: s.project, updatedAt: s.updatedAt, messages: s.messages }
}

/** Every session, narrowed by --host and --project. */
function selectSessions() {
  const host = valueFlag('host')
  const project = valueFlag('project')
  return scanAll().sessions.filter((s) => (!host || s.host === host) && (!project || inProject(s, project)))
}

function cmdList() {
  const limit = countFlag('limit', 20)
  const groups = groupCopies(selectSessions())
  const sessions = groups.slice(0, limit).map((g) => ({ ...sessionSummary(g[0]), ...(g.length > 1 && { copies: g.length }) }))
  console.log(JSON.stringify({ matched: groups.length, sessions, truncated: groups.length > limit }, null, 2))
}

async function cmdGet(needle) {
  if (!needle || needle.startsWith('--')) {
    console.error('Usage: sessions get <id-or-prefix> [--last <n>] [--text-only] [--host <name>] [--project <text>]')
    process.exit(1)
  }
  const last = countFlag('last', undefined)
  const groups = groupCopies(selectSessions().filter((s) => s.id && s.id.startsWith(needle)))
  if (groups.length === 0) {
    console.error(`No session found with id starting "${needle}".`)
    process.exit(1)
  }
  if (groups.length > 1) {
    console.error(`"${needle}" matches ${groups.length} sessions — pass a longer prefix to disambiguate:`)
    console.error(JSON.stringify(groups.map((g) => sessionSummary(g[0])), null, 2))
    process.exit(1)
  }
  try {
    const { chosen: session, others } = await chooseCopy(groups[0])
    const otherCopies = others.map(({ session: o, missingHere }) => ({
      host: o.host,
      project: o.project,
      updatedAt: o.updatedAt,
      messagesNotShownHere: missingHere,
    }))
    const trim = !args.includes('--full')
    const fromIdx = flag('from-idx', null)
    const toIdx = flag('to-idx', null)
    const fromTime = flag('from-time', null)
    const toTime = flag('to-time', null)
    const transcript = await readTranscript(session.file, session.agent, {
      trim,
      fromIdx: fromIdx != null ? Number(fromIdx) : undefined,
      toIdx: toIdx != null ? Number(toIdx) : undefined,
      fromTime: fromTime ?? undefined,
      toTime: toTime ?? undefined,
      textOnly: args.includes('--text-only'),
      last,
    })
    console.log(JSON.stringify({ session: sessionSummary(session), ...(otherCopies.length && { otherCopies }), transcript }, null, 2))
  } catch (err) {
    console.error(`Could not read transcript: ${err.message}`)
    process.exit(1)
  }
}

async function cmdSearch(query) {
  if (!query || query.startsWith('--')) {
    console.error('Usage: sessions search <query> [--host <name>] [--project <text>] [--limit <n>]')
    process.exit(1)
  }
  const needle = query.trim().toLowerCase()
  const limit = countFlag('limit', 20)
  const targets = selectSessions().filter((s) => s.file)

  const found = []
  let next = 0
  const workers = Array.from({ length: 8 }, async () => {
    while (next < targets.length) {
      const session = targets[next++]
      try {
        const result = await searchTranscript(session.file, session.agent, needle)
        if (result.hits) found.push({ ...session, hits: result.hits, snippets: result.snippets.slice(0, 5) })
      } catch {
        /* unreadable transcript is simply not a match */
      }
    }
  })
  await Promise.all(workers)
  const groups = groupCopies(found)
  const results = groups.slice(0, limit).map(([s, ...rest]) => ({
    ...sessionSummary(s),
    ...(rest.length && { copies: rest.length + 1 }),
    hits: s.hits,
    snippets: s.snippets,
  }))
  console.log(JSON.stringify({ query: needle, scanned: targets.length, matched: groups.length, results, truncated: groups.length > limit }, null, 2))
}

const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
const when = (iso) => (iso ? new Date(iso).toLocaleString() : 'unknown time')

function describeSide(label, side) {
  const n = side.count
  return `  ${label}: ${n} new message${n === 1 ? '' : 's'}, last ${when(side.lastAt)}${side.firstPrompt ? `; first: "${side.firstPrompt}"` : ''}`
}

async function cmdImport(needle) {
  if (!needle || needle.startsWith('--')) {
    console.error('Usage: sessions import <id-or-prefix> [--cwd <folder>]')
    process.exit(1)
  }
  try {
    const plan = await planImport(needle, { cwd: flag('cwd', undefined) })
    const { backupDir } = applyImport(plan)
    console.log(`"${plan.title}"  ${plan.source.host} → this machine`)
    console.log(`Folder: ${plan.destination.cwd}`)
    console.log(`Last message in source: ${when(plan.source.lastAt)}`)
    if (plan.action === 'copy') console.log('Copied. No earlier copy here.')
    else if (plan.action === 'update') console.log(`Updated. Backup: ${backupDir}`)
    else if (plan.ahead) console.log(`This copy has ${plan.ahead.count} newer message${plan.ahead.count === 1 ? '' : 's'}. Nothing changed.`)
    else console.log('Already up to date. Nothing changed.')
    console.log(`Continue with:  cd ${quote(plan.destination.cwd)} && claude --resume ${plan.id}`)
  } catch (err) {
    if (!(err instanceof ImportStop)) {
      console.error(`Import failed: ${err.message}`)
      process.exit(1)
    }
    console.error(`Not imported (${err.reason}): ${err.message}`)
    if (err.reason === 'diverged') {
      console.error(describeSide('source (other machine)', err.details.source))
      console.error(describeSide('this machine', err.details.destination))
      console.error('Nothing changed.')
    }
    process.exit(1)
  }
}

if (args[0] === 'import') {
  await cmdImport(args[1])
  process.exit(0)
}

if (args[0] === 'list') {
  cmdList()
  process.exit(0)
}

if (args[0] === 'get') {
  await cmdGet(args[1])
  process.exit(0)
}

if (args[0] === 'search') {
  await cmdSearch(args[1])
  process.exit(0)
}

// Below Windows' dynamic port range (49152-65535, `netsh int ipv4 show
// dynamicport tcp`) — a port inside that range can fall in one of Windows'
// excluded sub-ranges (`netsh int ipv4 show excludedportrange protocol=tcp`,
// often used by Hyper-V/WSL's own NAT), which silently breaks WSL's
// localhost-forwarding for that port while everything else keeps working.
// Also above the kernel's ephemeral range (32768-60999) so an outgoing
// connection can never have taken it first, and clear of the ports dev
// tools reach for by habit.
const DEFAULT_PORT = 18789

const port = Number(flag('port', DEFAULT_PORT))
const server = createServer()

server.listen(port, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${port}/`
  console.log(`Session manager running at ${url}`)
  console.log('Press Ctrl+C to stop.')
  if (!args.includes('--no-open')) openBrowser(url)
})

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') console.error(`Port ${port} is already in use. Try: sessions --port ${port + 1}`)
  else console.error(err.message)
  process.exit(1)
})
