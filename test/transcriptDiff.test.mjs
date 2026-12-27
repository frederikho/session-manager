import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'

import { newSide, readMessages, relate } from '../src/transcriptDiff.mjs'
import { msg, tempEnv, writeJsonl } from './helpers.mjs'

const m = (...ids) => new Map(ids.map((id) => [id, { role: 'user', at: null, text: id }]))

test('relate', () => {
  assert.equal(relate(m('a', 'b'), m('a', 'b')), 'same')
  assert.equal(relate(m('a', 'b'), m('a')), 'dest-behind')
  assert.equal(relate(m('a'), m('a', 'b')), 'dest-ahead')
  assert.equal(relate(m('a', 'b'), m('a', 'c')), 'diverged')
})

test('bookkeeping records are not messages', async () => {
  const env = tempEnv()
  try {
    const file = path.join(env.dir, 't.jsonl')
    writeJsonl(file, [msg('a', 'user', 'hi'), { type: 'mode', mode: 'normal' }, { type: 'system', uuid: 's' }, msg('b', 'assistant', 'yo')])
    assert.deepEqual([...(await readMessages(file)).messages.keys()], ['a', 'b'])
    assert.equal((await readMessages(file)).badLine, null)
  } finally {
    env.cleanup()
  }
})

test('a truncated last line is reported', async () => {
  const env = tempEnv()
  try {
    const file = path.join(env.dir, 't.jsonl')
    writeJsonl(file, [msg('a', 'user', 'hi'), msg('b', 'assistant', 'yo')], { raw: '{"type":"user","uu' })
    assert.equal((await readMessages(file)).badLine, 3)
  } finally {
    env.cleanup()
  }
})

test('newSide skips tool results when picking the first prompt', async () => {
  const env = tempEnv()
  try {
    const mine = path.join(env.dir, 'mine.jsonl')
    const other = path.join(env.dir, 'other.jsonl')
    const toolResult = msg('t', 'user', [{ type: 'tool_result', tool_use_id: 'x', content: 'out' }])
    const last = msg('c', 'user', 'carry on', { timestamp: '2026-02-02T00:00:00.000Z' })
    writeJsonl(mine, [msg('a', 'user', 'hi'), toolResult, last])
    writeJsonl(other, [msg('a', 'user', 'hi')])
    const a = (await readMessages(mine)).messages
    const b = (await readMessages(other)).messages
    assert.deepEqual(newSide(a, b), { count: 2, lastAt: '2026-02-02T00:00:00.000Z', firstPrompt: 'carry on' })
  } finally {
    env.cleanup()
  }
})
