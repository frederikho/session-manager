import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

import { parseClaudeSession } from './parse.mjs'
import { claudeHome, discoverLocations, encodeProjectDir } from './paths.mjs'
import { runningPid } from './running.mjs'
import { newSide, readMessages, relate } from './transcriptDiff.mjs'

/** The same drive as seen from WSL and from Ubuntu. */
const DRIVES = [
  ['/mnt/d', '/mnt/data1'],
  ['/mnt/data1', '/mnt/d'],
]
const MAX_PROJECT_NAME = 200

/** Why an import was refused. Nothing has been written when this is thrown. */
export class ImportStop extends Error {
  constructor(reason, message, details = {}) {
    super(message)
    this.name = 'ImportStop'
    this.reason = reason
    this.details = details
  }
}

/** Swap the WSL and Ubuntu spellings of the shared drive, on whole path segments only. */
export function mapCwd(cwd) {
  for (const [from, to] of DRIVES) {
    if (cwd === from || cwd.startsWith(`${from}/`)) return to + cwd.slice(from.length)
  }
  return cwd
}

/** The recorded working directory whose project-folder name matches `project`. */
async function projectCwd(file, project) {
  const lines = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      const at = line.indexOf('"cwd":"')
      if (at < 0) continue
      try {
        const cwd = JSON.parse(line).cwd
        if (cwd && encodeProjectDir(cwd) === project) return cwd
      } catch {
        /* a bad line is reported by readMessages */
      }
    }
  } finally {
    lines.close()
  }
  return null
}

function subdirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    return []
  }
}

/** Every regular file below `dir`, as paths relative to it. */
function walk(dir, prefix = '') {
  const out = []
  let entries = []
  try {
    entries = fs.readdirSync(path.join(dir, prefix), { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const rel = path.join(prefix, e.name)
    if (e.isDirectory()) out.push(...walk(dir, rel))
    else if (e.isFile()) out.push(rel)
  }
  return out
}

function statOrNull(file) {
  try {
    return fs.statSync(file)
  } catch {
    return null
  }
}

const expectOf = (st) => (st ? { size: st.size, mtimeMs: st.mtimeMs } : null)

async function load(file) {
  const read = await readMessages(file)
  if (read.badLine) throw new ImportStop('unreadable', `${file} has an unreadable line (${read.badLine}); it may be cut off.`, { file, line: read.badLine })
  return read.messages
}

/** Mirror copies of the conversation: every `<project>/<id>.jsonl` whose id starts with the prefix. */
function findSources(prefix) {
  const found = []
  for (const loc of discoverLocations()) {
    if (loc.agent !== 'claude' || !loc.readOnly) continue
    for (const project of subdirs(loc.root)) {
      let names = []
      try {
        names = fs.readdirSync(path.join(loc.root, project))
      } catch {
        continue
      }
      for (const name of names) {
        if (!name.endsWith('.jsonl') || name.startsWith('agent-') || !name.startsWith(prefix)) continue
        found.push({ id: name.slice(0, -6), host: loc.host, project, file: path.join(loc.root, project, name) })
      }
    }
  }
  return found
}

function findLocal(id) {
  const root = path.join(claudeHome(), 'projects')
  return subdirs(root)
    .map((project) => ({ project, file: path.join(root, project, `${id}.jsonl`) }))
    .filter((c) => statOrNull(c.file))
}

/**
 * Decide, without writing anything, what importing this conversation would do.
 * Throws ImportStop when it must not proceed.
 */
export async function planImport(idOrPrefix, { cwd: cwdOption } = {}) {
  if (process.platform === 'win32') throw new ImportStop('unsupported-platform', 'Import is not supported on native Windows.')

  const candidates = findSources(idOrPrefix)
  const ids = [...new Set(candidates.map((c) => c.id))]
  if (ids.length === 0) throw new ImportStop('not-found', `No mirrored conversation starts with "${idOrPrefix}".`)
  if (ids.length > 1) throw new ImportStop('ambiguous', `"${idOrPrefix}" matches ${ids.length} conversations; use a longer prefix.`, { ids })
  const id = ids[0]

  for (const c of candidates) c.messages = await load(c.file)
  if (candidates.every((c) => c.messages.size === 0)) throw new ImportStop('empty', 'The mirrored conversation has no messages.')

  // The copy that contains every other copy's messages is the one to use.
  const complete = candidates.filter((c) =>
    candidates.every((o) => o === c || ['same', 'dest-behind'].includes(relate(c.messages, o.messages))),
  )
  if (complete.length === 0) throw new ImportStop('mirrors-diverged', 'The mirrors hold different continuations of this conversation; none contains the others.')

  const locals = findLocal(id)
  if (locals.length > 1) throw new ImportStop('several-local', 'This machine already has several copies of the conversation.', { files: locals.map((l) => l.file) })
  const local = locals[0] || null

  let source = null
  let destCwd = null
  let destFile = null
  let missing = null
  for (const c of complete) {
    const recorded = await projectCwd(c.file, c.project)
    if (local) {
      source = c
      destFile = local.file
      destCwd = (await projectCwd(local.file, local.project)) || (recorded && mapCwd(recorded))
      if (cwdOption && encodeProjectDir(cwdOption) !== local.project) {
        throw new ImportStop('cwd-conflict', `The conversation already lives in ${local.project}; --cwd cannot move it.`, { file: local.file })
      }
      break
    }
    const target = cwdOption || (recorded && mapCwd(recorded))
    const usable = target && encodeProjectDir(target).length <= MAX_PROJECT_NAME && statOrNull(target)?.isDirectory()
    if (usable) {
      source = c
      destCwd = target
      destFile = path.join(claudeHome(), 'projects', encodeProjectDir(target), `${id}.jsonl`)
      break
    }
    missing ??= target
  }
  if (!source) {
    throw new ImportStop('no-folder', `The project folder ${missing ?? '(unknown)'} does not exist here; pass --cwd <folder>.`, { cwd: missing ?? null })
  }

  const pid = runningPid(claudeHome(), id)
  if (pid) throw new ImportStop('running', `This conversation is open in a running Claude Code (pid ${pid}).`, { pid })

  const destStat = statOrNull(destFile)
  const destMessages = destStat ? await load(destFile) : null
  const relation = destMessages ? relate(source.messages, destMessages) : 'none'
  if (relation === 'diverged') {
    throw new ImportStop('diverged', 'Both sides have new messages.', {
      source: newSide(source.messages, destMessages),
      destination: newSide(destMessages, source.messages),
    })
  }

  const lastAt = [...source.messages.values()].reverse().find((m) => m.at)?.at || null
  const plan = {
    id,
    title: parseClaudeSession(source.file, fs.statSync(source.file)).title,
    source: { host: source.host, file: source.file, lastAt },
    destination: { file: destFile, cwd: destCwd },
    action: relation === 'none' ? 'copy' : relation === 'dest-behind' ? 'update' : 'unchanged',
    relation,
    ahead: relation === 'dest-ahead' ? newSide(destMessages, source.messages) : null,
    files: [],
  }
  if (plan.action === 'unchanged') return plan

  const srcDir = path.join(path.dirname(source.file), id)
  const dstDir = path.join(path.dirname(destFile), id)
  for (const rel of walk(srcDir)) {
    const from = path.join(srcDir, rel)
    const to = path.join(dstDir, rel)
    const st = statOrNull(to)
    if (!st) {
      plan.files.push({ from, to, expect: null })
      continue
    }
    if (rel.endsWith('.jsonl')) {
      const s = await load(from)
      const d = await load(to)
      if (s.size || d.size) {
        const r = relate(s, d)
        if (r === 'diverged') {
          throw new ImportStop('diverged', `Both sides have new messages in ${rel}.`, { file: rel, source: newSide(s, d), destination: newSide(d, s) })
        }
        if (r === 'dest-behind') plan.files.push({ from, to, expect: expectOf(st) })
        continue
      }
    }
    if (!fs.readFileSync(from).equals(fs.readFileSync(to))) plan.files.push({ from, to, expect: expectOf(st) })
  }
  plan.files.push({ from: source.file, to: destFile, expect: expectOf(destStat) })
  return plan
}

/** Refuse if anything the plan was based on has moved on, or the conversation is now open. */
function assertUnchanged(plan, files) {
  for (const f of files) {
    const st = statOrNull(f.to)
    const same = f.expect === null ? !st : st && st.size === f.expect.size && st.mtimeMs === f.expect.mtimeMs
    if (!same) throw new ImportStop('changed', `${f.to} changed after the import was planned; nothing was written.`, { file: f.to })
  }
  const pid = runningPid(claudeHome(), plan.id)
  if (pid) throw new ImportStop('running', `This conversation is open in a running Claude Code (pid ${pid}); nothing was written.`, { pid })
}

/**
 * Carry out a plan. Every file goes through a temporary file and a rename, and the
 * main transcript goes last, so an interrupted import never leaves a half-written
 * transcript and can simply be run again. Replaced files are backed up first.
 */
export function applyImport(plan) {
  if (plan.action === 'unchanged') return { backupDir: null }
  const home = claudeHome()
  const projects = path.join(home, 'projects')
  const main = plan.files.at(-1)
  assertUnchanged(plan, plan.files)

  let backupDir = null
  const temps = []
  try {
    for (const f of plan.files) {
      if (f === main) assertUnchanged(plan, [main])
      if (f.expect) {
        backupDir ??= path.join(home, 'session-import-backups', `${new Date().toISOString().replace(/[:.]/g, '-')}-${plan.id}`)
        const saved = path.join(backupDir, path.relative(projects, f.to))
        fs.mkdirSync(path.dirname(saved), { recursive: true })
        fs.copyFileSync(f.to, saved)
      }
      const tmp = `${f.to}.import-tmp`
      temps.push(tmp)
      fs.mkdirSync(path.dirname(f.to), { recursive: true })
      fs.copyFileSync(f.from, tmp)
      // Mirrors are NTFS (everything executable, old mtimes). Claude Code expires old
      // transcripts by modification time, so the copy must look freshly written.
      fs.chmodSync(tmp, 0o600)
      const now = new Date()
      fs.utimesSync(tmp, now, now)
      fs.renameSync(tmp, f.to)
    }
  } finally {
    for (const tmp of temps) fs.rmSync(tmp, { force: true })
  }
  return { backupDir }
}
