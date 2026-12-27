import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { searchTranscript } from '../src/transcript.mjs'
import { ID, setup, writeJsonl } from './helpers.mjs'

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'sessions.mjs')

/** Runs the CLI with a throwaway HOME, so neither real sessions nor the real cache are touched. */
function withCli(fn) {
  return async () => {
    const s = setup()
    const env = { ...process.env, HOME: s.env.dir, CODEX_HOME: path.join(s.env.dir, 'codex') }
    env.CLAUDE_SESSION_SYNC_ROOT = env.CODEX_SESSION_SYNC_ROOT = path.join(s.env.dir, 'none')
    const run = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env })
    const json = (...args) => {
      const r = run(...args)
      assert.equal(r.status, 0, r.stderr)
      return JSON.parse(r.stdout)
    }
    try {
      await fn({ ...s, run, json })
    } finally {
      s.env.cleanup()
    }
  }
}

const texts = (out) => out.transcript.messages.map((m) => m.parts.map((p) => p.text).join('|'))
const at = (minute) => ({ timestamp: new Date(Date.UTC(2026, 0, 2, 0, minute)).toISOString() })
const OTHER = '11111111-9999-3333-4444-555555555555'

test('get opens the copy that contains the others', withCli(({ mirror, rec, json }) => {
  const a = rec('a', 'user', 'first', at(1))
  mirror('ubuntu', [a], { project: 'old-name' })
  mirror('ubuntu', [a, rec('b', 'assistant', 'second', at(2))], { project: 'new-name' })
  for (const needle of [ID, ID.slice(0, 8)]) {
    const out = json('get', needle)
    assert.equal(out.session.project, 'new-name')
    assert.deepEqual(texts(out), ['first', 'second'])
    assert.deepEqual(out.otherCopies.map((c) => [c.project, c.messagesNotShownHere]), [['old-name', 0]])
  }
}))

test('get reports diverged copies and can open the other one', withCli(({ mirror, rec, json }) => {
  const a = rec('a', 'user', 'first', at(1))
  mirror('one', [a, rec('b', 'user', 'older branch', at(2))])
  mirror('two', [a, rec('c', 'user', 'newer branch', at(3))])
  const out = json('get', ID)
  assert.equal(out.session.host, 'two')
  assert.equal(out.otherCopies[0].messagesNotShownHere, 1)
  assert.deepEqual(texts(json('get', ID, '--host', 'one')), ['first', 'older branch'])
}))

test('get still refuses a prefix shared by different conversations', withCli(({ mirror, rec, run, json }) => {
  mirror('one', [rec('a', 'user', 'x')])
  mirror('one', [rec('b', 'user', 'y')], { id: OTHER })
  const r = run('get', '11111111')
  assert.equal(r.status, 1)
  assert.match(r.stderr, /matches 2 sessions/)
  assert.equal(json('get', OTHER).otherCopies, undefined)
}))

test('--last goes by time, --text-only drops tools, compaction summaries and task notices', withCli(({ mirror, rec, run, json }) => {
  const mixed = rec('c', 'assistant', 'three', at(3))
  mixed.message.content.push({ type: 'tool_use', name: 'Bash', input: {} })
  const tool = rec('d', 'assistant', '', at(4))
  tool.message.content = [{ type: 'tool_use', name: 'Bash', input: {} }]
  mirror('one', [
    rec('b', 'user', 'two', at(2)),
    mixed,
    tool,
    rec('e', 'user', 'summary', { ...at(5), isCompactSummary: true }),
    rec('f', 'user', '<task-notification>\n<task-id>1</task-id>', at(6)),
    rec('a', 'user', 'one', at(1)), // re-written after newer ones
  ])
  const out = json('get', ID, '--last', '2', '--text-only')
  assert.deepEqual(texts(out), ['two', 'three'])
  assert.deepEqual(out.transcript.messages.map((m) => m.idx), [0, 1])
  assert.equal(out.transcript.dropped, 1)
  assert.deepEqual(texts(json('get', ID, '--text-only')), ['two', 'three', 'one'])
  assert.deepEqual(texts(json('get', ID, '--last', '1', '--to-idx', '1')), ['three|Bash'])

  for (const bad of [['--last'], ['--last', '0'], ['--last', '--text-only']]) assert.equal(run('get', ID, ...bad).status, 1)
}))

test('list filters by project and shows each conversation once', withCli(({ mirror, rec, json }) => {
  mirror('one', [rec('a', 'user', 'x', { ...at(1), cwd: '/code/alpha' })], { project: '-code-alpha' })
  mirror('one', [rec('a', 'user', 'x', { ...at(1), cwd: '/code/alpha' })], { project: '-code-alpha-renamed' })
  mirror('two', [rec('b', 'user', 'y', { ...at(2), cwd: '/code/beta_x' })], { id: OTHER, project: '-code-beta-x' })
  assert.deepEqual(json('list').sessions.map((s) => [s.id, s.copies]), [[OTHER, undefined], [ID, 2]])
  assert.deepEqual(json('list', '--project', 'Alpha').sessions.map((s) => s.id), [ID])
  assert.deepEqual(json('list', '--project', 'beta_x').sessions.map((s) => s.id), [OTHER])
  const one = json('list', '--limit', '1')
  assert.deepEqual([one.matched, one.sessions.length, one.truncated], [2, 1, true])
}))

test('search merges copies and honours --project', withCli(({ mirror, rec, json }) => {
  const a = rec('a', 'user', 'find the Needle', at(1))
  mirror('one', [a], { project: 'old' })
  mirror('one', [a, rec('b', 'user', 'needle again', at(2))], { project: 'new' })
  const out = json('search', 'needle')
  assert.deepEqual(out.results.map((r) => [r.project, r.hits, r.copies]), [['new', 2, 2]])
  assert.equal(json('search', 'needle', '--project', 'old').results[0].hits, 1)
}))

test('search finds quotes, umlauts and matches across read chunks', async () => {
  const s = setup()
  try {
    const file = path.join(s.env.dir, 'x.jsonl')
    const prefix = JSON.stringify(s.rec('a', 'user', '')).indexOf('"content":"') + '"content":"'.length
    // Puts "straddle" on either side of the 1 MiB read boundary.
    const pad = 'x'.repeat((1 << 20) - prefix - 4)
    writeJsonl(file, [s.rec('a', 'user', `${pad}straddle`), s.rec('b', 'user', 'say "Hallo Ärger" now')])
    for (const needle of ['straddle', '"hallo', 'ärger']) {
      let bytes = 0
      const r = await searchTranscript(file, 'claude', needle, { onBytes: (n) => (bytes += n) })
      assert.equal(r.hits, 1, needle)
      assert.ok(bytes > 1 << 20)
    }
    const miss = await searchTranscript(file, 'claude', 'absent')
    assert.equal(miss.hits, 0)
  } finally {
    s.env.cleanup()
  }
})
