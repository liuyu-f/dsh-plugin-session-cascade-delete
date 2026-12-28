import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  coreSessionId,
  deletedSessionIds,
  filterCatalogEntries,
  installCatalogFilter,
} from '../src/catalog-filter.js'

const ID_A = '11111111-1111-4111-8111-111111111111'
const ID_B = '22222222-2222-4222-8222-222222222222'
const ID_C = '33333333-3333-4333-8333-333333333333'

test('coreSessionId accepts both spellings and rejects junk', () => {
  assert.equal(coreSessionId(ID_A), ID_A)
  assert.equal(coreSessionId(`session-${ID_A}`), ID_A)
  assert.equal(coreSessionId(SESSION_PREFIX_CASE), ID_A.toLowerCase())
  assert.equal(coreSessionId('not-a-session'), null)
  assert.equal(coreSessionId(undefined), null)
})

const SESSION_PREFIX_CASE = `SESSION-${ID_A.toUpperCase()}`

test('filterCatalogEntries drops tombstones and keeps everything else', () => {
  const entries = [{ id: ID_A }, { id: `session-${ID_B}` }, { id: 'external-leaf' }, { id: ID_C }]
  const out = filterCatalogEntries(entries, new Set([ID_A, ID_B]))
  assert.deepEqual(out.map((e) => e.id), ['external-leaf', ID_C])
})

test('filterCatalogEntries is a no-op without tombstones', () => {
  const entries = [{ id: ID_A }]
  assert.equal(filterCatalogEntries(entries, new Set()).length, 1)
  assert.equal(filterCatalogEntries(entries, undefined).length, 1)
})

test('deletedSessionIds re-reads when the file changes and treats a missing file as empty', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cascade-tombstone-'))
  const file = path.join(dir, 'deleted-sessions.json')
  const cache = { key: null, ids: new Set() }

  assert.equal(deletedSessionIds(file, cache).size, 0)

  fs.writeFileSync(file, JSON.stringify({ version: 1, removed: [ID_A] }))
  assert.deepEqual([...deletedSessionIds(file, cache)], [ID_A])

  fs.writeFileSync(file, JSON.stringify({ version: 1, removed: [ID_A, `session-${ID_B}`] }))
  assert.deepEqual([...deletedSessionIds(file, cache)].sort(), [ID_A, ID_B].sort())

  fs.rmSync(dir, { recursive: true, force: true })
})

test('installCatalogFilter wraps the live wire view once and filters reads', () => {
  const entry = { def: { key: 'subagentCatalog', wire: { view: (state) => state } } }
  const projections = { viewCells: new Map([['subagentCatalog', entry]]) }
  const reads = { calls: 0 }
  const readIds = () => {
    reads.calls++
    return new Set([ID_A])
  }

  assert.equal(installCatalogFilter(projections, readIds), true)
  assert.equal(installCatalogFilter(projections, readIds), true)
  assert.equal(reads.calls, 0, 'installation must not read the tombstone file')

  const out = entry.def.wire.view([{ id: ID_A }, { id: ID_B }])
  assert.deepEqual(out.map((e) => e.id), [ID_B])
  assert.equal(reads.calls, 1, 'each read consults the tombstone reader')
})

test('installCatalogFilter declines compositions without the projection table', () => {
  assert.equal(installCatalogFilter(undefined), false)
  assert.equal(installCatalogFilter({}), false)
  assert.equal(installCatalogFilter({ viewCells: new Map() }), false)
  assert.equal(installCatalogFilter({ viewCells: new Map([['other', { def: {} }]]) }), false)
})
