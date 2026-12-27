import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { encodeProjectDir } from '../src/paths.mjs'

let tick = 0

/** A Claude transcript record for a user or assistant message. */
export function msg(uuid, role, text, extra = {}) {
  tick += 1
  const timestamp = extra.timestamp || new Date(Date.UTC(2026, 0, 1, 0, 0, tick)).toISOString()
  const content = role === 'user' ? text : [{ type: 'text', text }]
  const { timestamp: _t, ...rest } = extra
  return { type: role, uuid, timestamp, message: { role, content }, ...rest }
}

export function writeJsonl(file, records, { raw = '' } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n' + raw)
}

/** Temporary Claude home + mirror root, wired in through the environment. */
export function tempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-test-'))
  const home = path.join(dir, 'claude')
  const mirrors = path.join(dir, 'remote')
  fs.mkdirSync(path.join(home, 'projects'), { recursive: true })
  fs.mkdirSync(mirrors, { recursive: true })
  const saved = { c: process.env.CLAUDE_CONFIG_DIR, m: process.env.SESSION_MIRROR_ROOT }
  process.env.CLAUDE_CONFIG_DIR = home
  process.env.SESSION_MIRROR_ROOT = mirrors
  return {
    dir,
    home,
    mirrors,
    cleanup() {
      if (saved.c === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = saved.c
      if (saved.m === undefined) delete process.env.SESSION_MIRROR_ROOT
      else process.env.SESSION_MIRROR_ROOT = saved.m
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

export const ID = '11111111-2222-3333-4444-555555555555'

export function setup() {
  const env = tempEnv()
  const work = path.join(env.dir, 'work', 'p q & r')
  fs.mkdirSync(work, { recursive: true })
  const project = encodeProjectDir(work)
  const rec = (uuid, role, text, extra = {}) => msg(uuid, role, text, { cwd: work, ...extra })
  const put = (root, records, { project: p = project, id = ID, sidecar = {}, raw = '' } = {}) => {
    writeJsonl(path.join(root, p, `${id}.jsonl`), records, { raw })
    for (const [rel, content] of Object.entries(sidecar)) {
      const file = path.join(root, p, id, rel)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content)
    }
  }
  const mirror = (host, records, opts) => put(path.join(env.mirrors, host, 'claude'), records, opts)
  const local = (records, opts) => put(path.join(env.home, 'projects'), records, opts)
  const running = (extra = {}) => {
    fs.mkdirSync(path.join(env.home, 'sessions'), { recursive: true })
    fs.writeFileSync(path.join(env.home, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: ID, ...extra }))
  }
  return { env, work, project, rec, mirror, local, running }
}

