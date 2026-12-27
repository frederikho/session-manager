import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { ID, setup } from './helpers.mjs'

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'sessions.mjs')
const run = (...args) => spawnSync(process.execPath, [bin, 'import', ...args], { encoding: 'utf8', env: process.env })

test('import copies and prints the resume command', () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hello there')])
    const r = run(ID.slice(0, 8))
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /Copied\. No earlier copy here\./)
    assert.match(r.stdout, /wsl → this machine/)
    assert.ok(r.stdout.includes(`Continue with:  cd '${s.work}' && claude --resume ${ID}`))
  } finally {
    s.env.cleanup()
  }
})

test('a second run changes nothing', () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi')])
    assert.equal(run(ID).status, 0)
    const r = run(ID)
    assert.equal(r.status, 0)
    assert.match(r.stdout, /Already up to date\. Nothing changed\./)
  } finally {
    s.env.cleanup()
  }
})

test('a local copy that is ahead is reported and kept', () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi')])
    s.local([s.rec('a', 'user', 'hi'), s.rec('b', 'user', 'mine')])
    const r = run(ID)
    assert.equal(r.status, 0)
    assert.match(r.stdout, /This copy has 1 newer message\. Nothing changed\./)
  } finally {
    s.env.cleanup()
  }
})

test('diverged exits 1 and reports both sides', () => {
  const s = setup()
  try {
    s.mirror('wsl', [s.rec('a', 'user', 'hi'), s.rec('b', 'user', 'wsl prompt')])
    s.local([s.rec('a', 'user', 'hi'), s.rec('c', 'user', 'ubuntu prompt')])
    const r = run(ID)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /wsl prompt/)
    assert.match(r.stderr, /ubuntu prompt/)
    assert.match(r.stderr, /Nothing changed\./)
  } finally {
    s.env.cleanup()
  }
})

test('missing id', () => {
  const r = run()
  assert.equal(r.status, 1)
  assert.match(r.stderr, /^Usage: sessions import/)
})
