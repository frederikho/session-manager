import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ImportStop, mapCwd, planImport } from '../src/importSession.mjs'
import { encodeProjectDir } from '../src/paths.mjs'
import { runningPid } from '../src/running.mjs'
import { ID, msg, setup } from './helpers.mjs'

const stops = (promise, reason) => assert.rejects(promise, (e) => e instanceof ImportStop && e.reason === reason)

test('no local copy', async () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi'), s.rec('b', 'assistant', 'yo')], { sidecar: { 'subagents/x.meta.json': '{}' } })
    const plan = await planImport(ID.slice(0, 8))
    assert.equal(plan.action, 'copy')
    assert.equal(plan.relation, 'none')
    assert.equal(plan.id, ID)
    assert.equal(plan.source.host, 'wsl')
    assert.equal(plan.destination.cwd, s.work)
    assert.equal(plan.destination.file, path.join(s.env.home, 'projects', s.project, `${ID}.jsonl`))
    assert.ok(plan.files.every((f) => f.expect === null))
    assert.equal(plan.files.at(-1).to, plan.destination.file)
    assert.equal(plan.files.length, 2)
  } finally {
    s.env.cleanup()
  }
})

test('local behind', async () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi'), s.rec('b', 'assistant', 'yo')])
    s.local([s.rec('a', 'user', 'hi')])
    const plan = await planImport(ID)
    assert.equal(plan.action, 'update')
    assert.equal(plan.relation, 'dest-behind')
    const main = plan.files.at(-1)
    const st = fs.statSync(plan.destination.file)
    assert.deepEqual(main.expect, { size: st.size, mtimeMs: st.mtimeMs })
  } finally {
    s.env.cleanup()
  }
})

test('local equal', async () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi')])
    s.local([s.rec('a', 'user', 'hi'), { type: 'mode', mode: 'normal' }])
    const plan = await planImport(ID)
    assert.equal(plan.action, 'unchanged')
    assert.equal(plan.relation, 'same')
    assert.deepEqual(plan.files, [])
  } finally {
    s.env.cleanup()
  }
})

test('local ahead', async () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi')])
    s.local([s.rec('a', 'user', 'hi'), s.rec('b', 'user', 'more work')])
    const plan = await planImport(ID)
    assert.equal(plan.action, 'unchanged')
    assert.equal(plan.relation, 'dest-ahead')
    assert.equal(plan.ahead.count, 1)
    assert.deepEqual(plan.files, [])
  } finally {
    s.env.cleanup()
  }
})

test('both continued', async () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi'), s.rec('b', 'user', 'wsl prompt')])
    s.local([s.rec('a', 'user', 'hi'), s.rec('c', 'user', 'ubuntu prompt'), s.rec('d', 'assistant', 'ok')])
    await assert.rejects(planImport(ID), (e) => {
      assert.equal(e.reason, 'diverged')
      assert.equal(e.details.source.count, 1)
      assert.equal(e.details.source.firstPrompt, 'wsl prompt')
      assert.equal(e.details.destination.count, 2)
      assert.equal(e.details.destination.firstPrompt, 'ubuntu prompt')
      return true
    })
  } finally {
    s.env.cleanup()
  }
})

test('an existing local copy in another folder is the destination', async () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi'), s.rec('b', 'user', 'more')])
    const other = path.join(s.env.dir, 'work', 'other')
    fs.mkdirSync(other)
    s.local([msg('a', 'user', 'hi', { cwd: other })], { project: encodeProjectDir(other) })
    const plan = await planImport(ID)
    assert.equal(plan.destination.file, path.join(s.env.home, 'projects', encodeProjectDir(other), `${ID}.jsonl`))
    assert.equal(plan.destination.cwd, other)
    await stops(planImport(ID, { cwd: s.work }), 'cwd-conflict')
  } finally {
    s.env.cleanup()
  }
})

test('stops', async () => {
  const s = setup()
  try {
    await stops(planImport('99999999'), 'not-found')

    s.mirror('wsl', [s.rec('a', 'user', 'hi')], { id: 'aaaa1111-0000-0000-0000-000000000000' })
    s.mirror('wsl', [s.rec('a', 'user', 'hi')], { id: 'aaaa2222-0000-0000-0000-000000000000' })
    await assert.rejects(planImport('aaaa'), (e) => e.reason === 'ambiguous' && e.details.ids.length === 2)

    s.mirror('one', [s.rec('a', 'user', 'x'), s.rec('b', 'user', 'y')])
    s.mirror('two', [s.rec('a', 'user', 'x'), s.rec('c', 'user', 'z')])
    await stops(planImport(ID), 'mirrors-diverged')
    fs.rmSync(path.join(s.env.mirrors, 'two'), { recursive: true })

    s.mirror('one', [s.rec('a', 'user', 'x')], { raw: '{"type":"user","uu' })
    await stops(planImport(ID), 'unreadable')

    s.mirror('one', [{ type: 'mode', mode: 'normal' }])
    await stops(planImport(ID), 'empty')

    s.mirror('one', [s.rec('a', 'user', 'x')])
    s.local([s.rec('a', 'user', 'x')], { raw: '{broken' })
    await stops(planImport(ID), 'unreadable')
    s.local([s.rec('a', 'user', 'x')])
    s.local([s.rec('a', 'user', 'x')], { project: 'somewhere-else' })
    await stops(planImport(ID), 'several-local')
    fs.rmSync(path.join(s.env.home, 'projects'), { recursive: true })
    fs.mkdirSync(path.join(s.env.home, 'projects'))

    fs.rmSync(path.join(s.env.mirrors, 'one'), { recursive: true })
    const gone = path.join(s.env.dir, 'no-such-folder')
    s.mirror('one', [msg('a', 'user', 'x', { cwd: gone })], { project: encodeProjectDir(gone) })
    await assert.rejects(planImport(ID), (e) => e.reason === 'no-folder' && e.details.cwd === gone)
  } finally {
    s.env.cleanup()
  }
})

test('a running conversation stops even when nothing would change', async () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi')])
    s.local([s.rec('a', 'user', 'hi')])
    s.running()
    await assert.rejects(planImport(ID), (e) => e.reason === 'running' && e.details.pid === process.pid)
  } finally {
    s.env.cleanup()
  }
})

test('a leftover entry from a crashed Claude does not block', async () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi')])
    s.running({ procStart: '1' }) // alive pid, but a different process started under it
    assert.equal((await planImport(ID)).action, 'copy')
    const dead = spawnSync('true').pid
    fs.writeFileSync(path.join(s.env.home, 'sessions', 'dead.json'), JSON.stringify({ pid: dead, sessionId: ID }))
    assert.equal(runningPid(s.env.home, ID), null)
  } finally {
    s.env.cleanup()
  }
})

test('session folder', async () => {
  const s = setup()
  try {
    const sub = (n) => ({ 'subagents/a.jsonl': JSON.stringify(msg('s1', 'user', 'sub')) + (n > 1 ? '\n' + JSON.stringify(msg('s2', 'assistant', 'more')) : '') + '\n' })
    s.mirror('wsl', [s.rec('a', 'user', 'hi'), s.rec('b', 'user', 'more')], {
      sidecar: { ...sub(2), 'same.txt': 'x', 'title.json': 'new', 'fresh.txt': 'f' },
    })
    s.local([s.rec('a', 'user', 'hi')], { sidecar: { ...sub(1), 'same.txt': 'x', 'title.json': 'old' } })
    const plan = await planImport(ID)
    const rel = plan.files.map((f) => path.relative(path.join(path.dirname(plan.source.file), ID), f.from))
    assert.deepEqual(rel.slice(0, -1).sort(), ['fresh.txt', 'subagents/a.jsonl', 'title.json'])
    assert.equal(plan.files.find((f) => f.from.endsWith('fresh.txt')).expect, null)
    assert.notEqual(plan.files.find((f) => f.from.endsWith('title.json')).expect, null)

    // a subagent transcript that is ahead at the destination is kept, not replaced
    s.local([s.rec('a', 'user', 'hi')], { sidecar: { ...sub(3), 'subagents/a.jsonl': sub(2)['subagents/a.jsonl'] + JSON.stringify(msg('s3', 'user', 'dest only')) + '\n' } })
    const plan2 = await planImport(ID)
    assert.ok(!plan2.files.some((f) => f.from.endsWith('a.jsonl') && f.from.includes('subagents')))

    // both sides continued the subagent
    s.local([s.rec('a', 'user', 'hi')], { sidecar: { 'subagents/a.jsonl': JSON.stringify(msg('s1', 'user', 'sub')) + '\n' + JSON.stringify(msg('sX', 'user', 'other')) + '\n' } })
    await stops(planImport(ID), 'diverged')
  } finally {
    s.env.cleanup()
  }
})

test('the mirror copy holding the most wins', async () => {
  const s = setup()
  try {
    s.mirror('A', [s.rec('a', 'user', 'hi')])
    s.mirror('B', [s.rec('a', 'user', 'hi'), s.rec('b', 'user', 'more')])
    assert.equal((await planImport(ID)).source.host, 'B')
  } finally {
    s.env.cleanup()
  }
})

test('mapCwd', () => {
  assert.equal(mapCwd('/mnt/d/A & B/Solar peer effects'), '/mnt/data1/A & B/Solar peer effects')
  assert.equal(mapCwd('/mnt/data1/Code'), '/mnt/d/Code')
  assert.equal(mapCwd('/mnt/d'), '/mnt/data1')
  assert.equal(mapCwd('/mnt/data10/x'), '/mnt/data10/x')
  assert.equal(mapCwd('/mnt/downloads'), '/mnt/downloads')
  assert.equal(mapCwd('/home/u'), '/home/u')
})

test('a round-tripped transcript uses the working directory matching its folder', async () => {
  const s = setup()
  try {
    // seen on WSL first, then continued on Ubuntu; the mirror folder is the Ubuntu one
    const records = [
      msg('a', 'user', 'hi', { cwd: '/mnt/d/p q' }),
      msg('b', 'user', 'later', { cwd: '/mnt/data1/p q' }),
    ]
    s.mirror('ubuntu', records, { project: encodeProjectDir('/mnt/data1/p q') })
    await assert.rejects(planImport(ID), (e) => e.reason === 'no-folder' && e.details.cwd === '/mnt/d/p q')
  } finally {
    s.env.cleanup()
  }
})
