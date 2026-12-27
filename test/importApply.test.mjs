import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { applyImport, planImport } from '../src/importSession.mjs'
import { ID, msg, setup } from './helpers.mjs'

const read = (f) => fs.readFileSync(f, 'utf8')
const tree = (dir) => fs.readdirSync(dir, { recursive: true }).sort()

test('copy makes an identical transcript and session folder', async () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi')], { sidecar: { 'subagents/x.meta.json': '{"a":1}', 'tool-results/t.txt': 'out' } })
    const plan = await planImport(ID)
    const { backupDir } = applyImport(plan)
    assert.equal(backupDir, null)
    const dir = path.dirname(plan.destination.file)
    assert.equal(read(plan.destination.file), read(plan.source.file))
    assert.equal(read(path.join(dir, ID, 'subagents/x.meta.json')), '{"a":1}')
    assert.equal(read(path.join(dir, ID, 'tool-results/t.txt')), 'out')
    assert.ok(!tree(s.env.home).some((n) => n.endsWith('.import-tmp')))
  } finally {
    s.env.cleanup()
  }
})

test('update backs up what it replaces and keeps destination-only files', async () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi'), s.rec('b', 'user', 'more')], { sidecar: { 'title.json': 'new' } })
    s.local([s.rec('a', 'user', 'hi')], { sidecar: { 'title.json': 'old', 'mine.txt': 'keep' } })
    const plan = await planImport(ID)
    const oldMain = read(plan.destination.file)
    const { backupDir } = applyImport(plan)
    assert.equal(read(plan.destination.file), read(plan.source.file))
    assert.equal(read(path.join(backupDir, s.project, `${ID}.jsonl`)), oldMain)
    assert.equal(read(path.join(backupDir, s.project, ID, 'title.json')), 'old')
    assert.equal(read(path.join(path.dirname(plan.destination.file), ID, 'mine.txt')), 'keep')
    assert.ok(backupDir.startsWith(path.join(s.env.home, 'session-import-backups')))
  } finally {
    s.env.cleanup()
  }
})

test('the mirror is untouched', async () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi')], { sidecar: { 'x.txt': 'x' } })
    const before = tree(s.env.mirrors).map((n) => [n, fs.statSync(path.join(s.env.mirrors, n)).mtimeMs])
    applyImport(await planImport(ID))
    assert.deepEqual(tree(s.env.mirrors).map((n) => [n, fs.statSync(path.join(s.env.mirrors, n)).mtimeMs]), before)
  } finally {
    s.env.cleanup()
  }
})

test('unchanged plans write nothing', async () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi')])
    s.local([s.rec('a', 'user', 'hi'), s.rec('b', 'user', 'mine')])
    const before = read(path.join(s.env.home, 'projects', s.project, `${ID}.jsonl`))
    assert.deepEqual(applyImport(await planImport(ID)), { backupDir: null })
    assert.equal(read(path.join(s.env.home, 'projects', s.project, `${ID}.jsonl`)), before)
    assert.ok(!fs.existsSync(path.join(s.env.home, 'session-import-backups')))
  } finally {
    s.env.cleanup()
  }
})

test('destination changed after planning', async () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi'), s.rec('b', 'user', 'more')], { sidecar: { 'x.txt': 'x' } })
    s.local([s.rec('a', 'user', 'hi')])
    const plan = await planImport(ID)
    fs.appendFileSync(plan.destination.file, JSON.stringify(msg('c', 'user', 'typed meanwhile')) + '\n')
    const after = read(plan.destination.file)
    assert.throws(() => applyImport(plan), (e) => e.reason === 'changed')
    assert.equal(read(plan.destination.file), after)
    assert.ok(!fs.existsSync(path.join(path.dirname(plan.destination.file), ID, 'x.txt')))
  } finally {
    s.env.cleanup()
  }
})

test('a file appeared after planning', async () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi')])
    const plan = await planImport(ID)
    fs.mkdirSync(path.dirname(plan.destination.file), { recursive: true })
    fs.writeFileSync(plan.destination.file, 'someone else wrote this')
    assert.throws(() => applyImport(plan), (e) => e.reason === 'changed')
    assert.equal(read(plan.destination.file), 'someone else wrote this')
  } finally {
    s.env.cleanup()
  }
})

test('started running after planning', async () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi')])
    const plan = await planImport(ID)
    s.running()
    assert.throws(() => applyImport(plan), (e) => e.reason === 'running')
    assert.ok(!fs.existsSync(plan.destination.file))
  } finally {
    s.env.cleanup()
  }
})

test('a failure midway leaves the transcript intact and a rerun completes', async () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi'), s.rec('b', 'user', 'more')], { sidecar: { 'one.txt': '1', 'two.txt': '2' } })
    s.local([s.rec('a', 'user', 'hi')])
    const plan = await planImport(ID)
    const oldMain = read(plan.destination.file)
    const victim = plan.files.find((f) => f.from.endsWith('two.txt'))
    const content = read(victim.from)
    fs.rmSync(victim.from)
    assert.throws(() => applyImport(plan))
    assert.equal(read(plan.destination.file), oldMain)
    assert.ok(!tree(s.env.home).some((n) => n.endsWith('.import-tmp')))
    fs.writeFileSync(victim.from, content)
    const again = await planImport(ID)
    applyImport(again)
    assert.equal(read(again.destination.file), read(again.source.file))
    assert.equal(read(path.join(path.dirname(again.destination.file), ID, 'two.txt')), '2')
  } finally {
    s.env.cleanup()
  }
})

test('written files get a fresh mtime and mode 600', async () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi')], { sidecar: { 'x.txt': 'x' } })
    const plan = await planImport(ID)
    const old = new Date('2020-01-01T00:00:00Z')
    for (const f of plan.files) {
      fs.chmodSync(f.from, 0o755)
      fs.utimesSync(f.from, old, old)
    }
    applyImport(plan)
    for (const f of plan.files) {
      const st = fs.statSync(f.to)
      assert.equal(st.mode & 0o777, 0o600)
      assert.ok(Math.abs(Date.now() - st.mtimeMs) < 60_000)
    }
  } finally {
    s.env.cleanup()
  }
})
