import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { spawnSync } from 'node:child_process'

const SCRIPT = path.join(import.meta.dirname, '..', 'scripts', 'neutralize-catalog.mjs')
const CHILD = '11111111-1111-4111-8111-111111111111'
const KEPT = '22222222-2222-4222-8222-222222222222'
const PARENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ZSTD_OPTIONS = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }

function zstdLog(lines) {
  const headerFrame = zlib.zstdCompressSync(Buffer.from(`${lines[0]}\n`, 'utf8'), ZSTD_OPTIONS)
  const restFrame = zlib.zstdCompressSync(Buffer.from(`${lines.slice(1).join('\n')}\n`, 'utf8'), ZSTD_OPTIONS)
  return { headerFrame, bytes: Buffer.concat([headerFrame, restFrame]) }
}

function run(home, ...extra) {
  const result = spawnSync(process.execPath, [SCRIPT, '--dsh-home', home, ...extra], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

function makeHome({ lock = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cascade-neutralize-'))
  const dir = path.join(home, 'sessions', '--proj--', PARENT)
  fs.mkdirSync(dir, { recursive: true })
  const header = { type: 'session', version: 4, id: PARENT, createdAt: 1, cwd: 'D:\\', isSeeded: false }
  const user = { type: 'user/message', data: { text: 'hi' }, time: 1, seq: 0 }
  const catalog = (childId) => ({
    type: 'subagent/catalog',
    data: { version: 3, childId, childCreatedAt: 2, mode: 'continuable', label: 'kid', name: 'kid' },
    time: 2,
    seq: 1,
  })
  const lines = [header, user, catalog(CHILD), catalog(KEPT)].map((event) => JSON.stringify(event))
  const encoded = zstdLog(lines)
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(file, encoded.bytes)
  fs.mkdirSync(path.join(home, 'storages', 'session-delete'), { recursive: true })
  fs.writeFileSync(path.join(home, 'storages', 'session-delete', 'deleted-sessions.json'), JSON.stringify({ version: 1, removed: [CHILD] }))
  const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions')
  fs.mkdirSync(cacheDir, { recursive: true })
  const cache = path.join(cacheDir, `${PARENT}.json`)
  fs.writeFileSync(cache, JSON.stringify({
    version: 1,
    record: {
      identity: {},
      rows: {
        title: { ver: 1, seq: 2, val: 'Parent' },
        subagentCatalog: {
          ver: 6,
          seq: 2,
          val: { inheritedEventCount: 0, head: { values: [{ childId: CHILD }, { childId: KEPT }] } },
        },
      },
    },
  }, null, 2))
  if (lock) fs.writeFileSync(path.join(dir, 'session.lock'), '')
  return { home, dir, file, cache, headerFrame: encoded.headerFrame }
}

function readEvents(file) {
  const text = zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8')
  return text.trim().split('\n').map((line) => JSON.parse(line))
}

test('dry run counts only tombstoned catalog facts and writes nothing', () => {
  const { home, file, cache } = makeHome()
  const before = fs.readFileSync(file)
  const cacheBefore = fs.readFileSync(cache)
  const out = run(home, '--dry-run')
  assert.equal(out.mode, 'dry-run')
  assert.equal(out.changed, 1)
  assert.equal(out.results[0].wouldNeutralize, 1)
  assert.deepEqual(fs.readFileSync(file), before)
  assert.deepEqual(fs.readFileSync(cache), cacheBefore)

  const events = readEvents(file)
  assert.equal(events[2].type, 'subagent/catalog')
  assert.equal(events[3].type, 'subagent/catalog')
  fs.rmSync(home, { recursive: true, force: true })
})

test('apply neutralizes only the tombstoned child, keeps the other catalog fact and removes only its cached entry', () => {
  const { home, file, cache, headerFrame } = makeHome()
  const cacheBefore = JSON.parse(fs.readFileSync(cache, 'utf8'))
  const out = run(home, '--apply')
  assert.equal(out.mode, 'apply')
  assert.equal(out.results[0].applied, true)
  assert.ok(out.results[0].backup)
  assert.ok(fs.existsSync(out.results[0].backup))
  assert.equal(out.results[0].cacheEntriesRemoved, 1)
  assert.equal(out.results[0].cacheBackups.length, 1)
  assert.ok(fs.existsSync(out.results[0].cacheBackups[0]))

  // DSH's reader requires the first zstd frame to be exactly the header line.
  const bytes = fs.readFileSync(file)
  assert.ok(bytes.subarray(0, headerFrame.length).equals(headerFrame), 'header must be its own first frame')

  const events = readEvents(file)
  assert.equal(events.length, 4)
  assert.equal(events[0].type, 'session')
  assert.deepEqual(events[1], { type: 'user/message', data: { text: 'hi' }, time: 1, seq: 0 })
  assert.equal(events[2].type, 'plugin:session-delete/removed-catalog')
  assert.equal(events[2].ignorable, true)
  assert.equal(events[3].type, 'subagent/catalog')
  assert.equal(events[3].data.childId, KEPT)

  const cacheAfter = JSON.parse(fs.readFileSync(cache, 'utf8'))
  assert.deepEqual(cacheAfter.record.rows.subagentCatalog.val.head.values, [{ childId: KEPT }])
  assert.deepEqual(cacheAfter.record.rows.title, cacheBefore.record.rows.title)

  const again = run(home, '--apply')
  assert.equal(again.changed, 0)
  fs.rmSync(home, { recursive: true, force: true })
})

test('recent session.lock is refused unless --force is passed', () => {
  const { home, file, cache } = makeHome({ lock: true })
  const cacheBefore = fs.readFileSync(cache)
  const refused = run(home, '--apply')
  assert.equal(refused.results[0].applied, false)
  assert.match(refused.results[0].skipped, /recent write/)
  assert.equal(readEvents(file)[2].type, 'subagent/catalog')
  assert.deepEqual(fs.readFileSync(cache), cacheBefore)

  const forced = run(home, '--apply', '--force')
  assert.equal(forced.results[0].applied, true)
  assert.equal(readEvents(file)[2].type, 'plugin:session-delete/removed-catalog')
  assert.equal(readEvents(file)[3].type, 'subagent/catalog')
  fs.rmSync(home, { recursive: true, force: true })
})
