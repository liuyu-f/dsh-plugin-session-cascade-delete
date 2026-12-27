import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { runOfflineNeutralize } from '../src/offline-neutralize.js'
import { readLogLines } from '../src/log-neutralize.js'

const CHILD = '11111111-1111-4111-8111-111111111111'
const CHILD2 = '44444444-4444-4444-8444-444444444444'
const KEPT = '22222222-2222-4222-8222-222222222222'
const PARENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ZSTD_OPTIONS = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }

function zstdLog(lines) {
  const headerFrame = zlib.zstdCompressSync(Buffer.from(`${lines[0]}\n`, 'utf8'), ZSTD_OPTIONS)
  const restFrame = zlib.zstdCompressSync(Buffer.from(`${lines.slice(1).join('\n')}\n`, 'utf8'), ZSTD_OPTIONS)
  return { headerFrame, bytes: Buffer.concat([headerFrame, restFrame]) }
}

function makeHome({ corruptCache = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cascade-offline-'))
  const dir = path.join(home, 'sessions', '--proj--', `session-${PARENT}`)
  fs.mkdirSync(dir, { recursive: true })
  const header = { type: 'session', version: 4, id: `session-${PARENT}`, createdAt: 1, cwd: 'D:\\', isSeeded: false }
  const user = { type: 'user/message', data: { text: 'hi' }, time: 1, seq: 0 }
  const catalog = (childId, seq) => ({
    type: 'subagent/catalog',
    data: { version: 3, childId, childCreatedAt: 2, mode: 'continuable', label: 'kid', name: 'kid' },
    time: 2,
    seq,
  })
  const keptCatalog = catalog(KEPT, 3)
  const lines = [header, user, catalog(CHILD, 1), keptCatalog, catalog(CHILD2, 2)].map((event) => JSON.stringify(event))
  const encoded = zstdLog(lines)
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(file, encoded.bytes)
  fs.mkdirSync(path.join(home, 'storages', 'session-delete'), { recursive: true })
  // Uppercase, session-prefixed tombstone spellings must still match.
  fs.writeFileSync(path.join(home, 'storages', 'session-delete', 'deleted-sessions.json'), JSON.stringify({
    version: 1,
    removed: [`SESSION-${CHILD.toUpperCase()}`, `session-${CHILD2}`],
  }))
  const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions')
  fs.mkdirSync(cacheDir, { recursive: true })
  const cache = path.join(cacheDir, `session-${PARENT}.json`)
  const cacheDoc = {
    version: 1,
    record: {
      identity: {},
      rows: {
        title: { ver: 1, seq: 2, val: 'Parent' },
        subagentTiming: { ver: 3, seq: 2, val: { descriptorSeen: false, settledMs: 0 } },
        subagentCatalog: {
          ver: 6,
          seq: 2,
          val: {
            inheritedEventCount: 0,
            head: { values: [{ childId: CHILD, label: 'deleted kid' }, { childId: KEPT, label: 'kept kid' }], previous: { values: [{ childId: CHILD2 }, { childId: KEPT }] } },
          },
        },
      },
    },
  }
  fs.writeFileSync(cache, corruptCache ? '{not json' : JSON.stringify(cacheDoc, null, 2))
  return { home, dir, file, cache, keptCatalog, headerLine: lines[0], headerFrame: encoded.headerFrame }
}

function fakeCtx({ live = false, openFails = false } = {}) {
  return {
    get(key) {
      if (key === 'sessions') return { get: () => (live ? {} : undefined), list: () => (live ? [{ id: `session-${PARENT}` }] : []) }
      if (key === 'sessionPersistence') {
        return {
          open: async () => {
            if (openFails) throw new Error('locked')
            return { close: async () => {} }
          },
        }
      }
      return undefined
    },
  }
}

function readEvents(file) {
  return readLogLines(file, true).map((line) => JSON.parse(line))
}

test('neutralizes only tombstoned children across chunked cache chunks, keeps other rows, and rewrites a multi-frame log', async () => {
  const { home, file, cache, keptCatalog, headerFrame } = makeHome()
  const cacheBefore = JSON.parse(fs.readFileSync(cache, 'utf8'))
  const out = await runOfflineNeutralize(fakeCtx(), { home })
  assert.equal(out.neutralized, 1)
  assert.equal(out.skipped, 0)

  // DSH's reader requires the first zstd frame to be exactly the header line.
  const bytes = fs.readFileSync(file)
  assert.ok(bytes.subarray(0, headerFrame.length).equals(headerFrame), 'header must be its own first frame')

  const events = readEvents(file)
  assert.equal(events.length, 5)
  assert.deepEqual(events[1], { type: 'user/message', data: { text: 'hi' }, time: 1, seq: 0 })
  assert.equal(events[2].type, 'plugin:session-delete/removed-catalog')
  assert.equal(events[2].ignorable, true)
  assert.equal(events[4].type, 'plugin:session-delete/removed-catalog')
  // The non-deleted child's catalog fact is untouched.
  assert.equal(events[3].type, 'subagent/catalog')
  assert.deepEqual(events[3], keptCatalog)

  const cacheAfter = JSON.parse(fs.readFileSync(cache, 'utf8'))
  const rows = cacheAfter.record.rows
  assert.deepEqual(rows.subagentCatalog.val.head.values, [{ childId: KEPT, label: 'kept kid' }])
  assert.deepEqual(rows.subagentCatalog.val.head.previous.values, [{ childId: KEPT }])
  assert.deepEqual(rows.title, cacheBefore.record.rows.title)
  assert.deepEqual(rows.subagentTiming, cacheBefore.record.rows.subagentTiming)
  assert.equal(rows.subagentCatalog.ver, 6)
  assert.equal(rows.subagentCatalog.seq, 2)
  const cacheBackups = fs.readdirSync(path.dirname(cache)).filter((name) => name.includes('.json.bak-'))
  assert.equal(cacheBackups.length, 1)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(path.dirname(cache), cacheBackups[0]), 'utf8')), cacheBefore)

  const again = await runOfflineNeutralize(fakeCtx(), { home })
  assert.equal(again.neutralized, 0)
  fs.rmSync(home, { recursive: true, force: true })
})

test('an unreadable cache is reported and never blocks the log neutralization', async () => {
  const { home } = makeHome({ corruptCache: true })
  const out = await runOfflineNeutralize(fakeCtx(), { home })
  assert.equal(out.neutralized, 1)
  assert.match(out.results[0].cache.error, /unreadable/)
  assert.equal(fs.readdirSync(path.dirname(out.results[0].cache.results[0].file)).filter((name) => name.includes('.json.bak-')).length, 0)
  fs.rmSync(home, { recursive: true, force: true })
})

test('updates the cached catalog through the live storage domain so memory and disk stay together', async () => {
  const { home, cache } = makeHome()
  const record = JSON.parse(fs.readFileSync(cache, 'utf8')).record
  const store = new Map([[`session-${PARENT}`, record]])
  const table = {
    entries: () => store.entries(),
    get: (key) => store.get(key),
    put: async (key, value) => { store.set(key, value) },
  }
  const base = fakeCtx()
  const ctx = { get: (key) => (key === 'storageDomain' ? { get: (name) => (name === 'session_projcache' ? { table: () => table } : undefined) } : base.get(key)) }
  const out = await runOfflineNeutralize(ctx, { home })
  assert.equal(out.neutralized, 1)
  assert.equal(out.results[0].cache.via, 'domain')
  const row = store.get(`session-${PARENT}`).rows.subagentCatalog.val.head
  assert.deepEqual(row.values.map((entry) => entry.childId), [KEPT])
  assert.deepEqual(row.previous.values.map((entry) => entry.childId), [KEPT])
  const backups = fs.readdirSync(path.dirname(cache)).filter((name) => name.includes('.json.bak-'))
  assert.equal(backups.length, 1)
  fs.rmSync(home, { recursive: true, force: true })
})

test('skips a live parent without touching its log or cache', async () => {
  const { home, file, cache } = makeHome()
  const before = fs.readFileSync(file)
  const cacheBefore = fs.readFileSync(cache)
  const out = await runOfflineNeutralize(fakeCtx({ live: true }), { home })
  assert.equal(out.neutralized, 0)
  assert.equal(out.results[0].skipped, 'live')
  assert.deepEqual(fs.readFileSync(file), before)
  assert.deepEqual(fs.readFileSync(cache), cacheBefore)
  fs.rmSync(home, { recursive: true, force: true })
})

test('skips a parent whose write lock is held', async () => {
  const { home, file, cache } = makeHome()
  const before = fs.readFileSync(file)
  const cacheBefore = fs.readFileSync(cache)
  const out = await runOfflineNeutralize(fakeCtx({ openFails: true }), { home })
  assert.equal(out.neutralized, 0)
  assert.match(out.results[0].skipped, /locked/)
  assert.deepEqual(fs.readFileSync(file), before)
  assert.deepEqual(fs.readFileSync(cache), cacheBefore)
  fs.rmSync(home, { recursive: true, force: true })
})
