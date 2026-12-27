// Projection-cache neutralization: remove ONLY tombstoned subagent entries
// from the parent's cached `subagentCatalog`, leaving every other projection
// row (title, permissions, sessionListMetadata, ...) and every non-deleted
// catalog entry untouched.
//
// The cache file is backed up before writing, replaced atomically, re-read to
// prove the tombstoned entries are gone and nothing else changed, and restored
// from the backup when that proof fails.
import fs from 'node:fs'
import { coreSessionId } from './catalog-filter.js'
import { projectionCacheFiles } from './log-neutralize.js'

function isTombstonedChild(entry, tombstones) {
  const core = coreSessionId(entry?.childId ?? entry?.id)
  return core !== null && tombstones.has(core)
}

/** Filter one chunked-list node (values + previous chain); returns the new node. */
function filterChunk(node, tombstones, acc) {
  if (node === null || typeof node !== 'object') return node
  let changed = false
  let values = node.values
  if (Array.isArray(values)) {
    const kept = values.filter((entry) => {
      const hit = isTombstonedChild(entry, tombstones)
      if (hit) acc.removed += 1
      return !hit
    })
    if (kept.length !== values.length) {
      changed = true
      values = kept
    }
  }
  let previous = node.previous
  if (previous !== null && typeof previous === 'object') {
    const before = acc.removed
    previous = filterChunk(previous, tombstones, acc)
    if (acc.removed !== before) changed = true
  }
  if (!changed) return node
  return { ...node, ...(Array.isArray(node.values) ? { values } : {}), ...(bagHasPrevious(node) ? { previous } : {}) }
}

function bagHasPrevious(node) {
  return Object.prototype.hasOwnProperty.call(node, 'previous')
}

function countChunk(node, tombstones) {
  if (node === null || typeof node !== 'object') return 0
  let count = 0
  if (Array.isArray(node.values)) for (const entry of node.values) if (isTombstonedChild(entry, tombstones)) count += 1
  if (node.previous !== null && typeof node.previous === 'object') count += countChunk(node.previous, tombstones)
  return count
}

/**
 * Return a copy of one cache record whose cached `subagentCatalog` chunk chain
 * no longer lists tombstoned children. `ver`, `seq`, `inheritedEventCount`
 * and every other row are preserved by reference.
 * @returns `{ record, removed }`; `record` is the same object when `removed === 0`.
 */
export function filterCachedCatalogRecord(record, tombstones) {
  const rows = record?.rows
  const row = rows?.subagentCatalog
  const head = row?.val?.head
  if (rows === null || typeof rows !== 'object' || row === null || typeof row !== 'object'
    || head === null || typeof head !== 'object') {
    return { record, removed: 0 }
  }
  const acc = { removed: 0 }
  const nextHead = filterChunk(head, tombstones, acc)
  if (acc.removed === 0) return { record, removed: 0 }
  return {
    record: {
      ...record,
      rows: { ...rows, subagentCatalog: { ...row, val: { ...row.val, head: nextHead } } },
    },
    removed: acc.removed,
  }
}

/** Verify a rewritten cache document kept every non-catalog row and removed all tombstoned entries. */
function verifyCacheFile(file, beforeRecord, tombstones) {
  const reread = JSON.parse(fs.readFileSync(file, 'utf8'))
  const rows = reread?.record?.rows
  if (countChunk(rows?.subagentCatalog?.val?.head, tombstones) !== 0) {
    throw new Error(`cache still lists a tombstoned child: ${file}`)
  }
  for (const [key, value] of Object.entries(beforeRecord.rows)) {
    if (key === 'subagentCatalog') continue
    if (JSON.stringify(rows?.[key]) !== JSON.stringify(value)) {
      throw new Error(`cache row "${key}" changed unexpectedly: ${file}`)
    }
  }
  const before = beforeRecord.rows.subagentCatalog
  const after = rows?.subagentCatalog
  if (JSON.stringify({ ver: after?.ver, seq: after?.seq, inheritedEventCount: after?.val?.inheritedEventCount })
    !== JSON.stringify({ ver: before.ver, seq: before.seq, inheritedEventCount: before.val?.inheritedEventCount })) {
    throw new Error(`cache catalog identity changed unexpectedly: ${file}`)
  }
}

/**
 * Remove tombstoned entries from one cache document's cached
 * `record.rows.subagentCatalog.val.head` chunk chain.
 * @returns `{ file, removed, backup }` for a changed doc, `null` when nothing
 *   matched, or `{ file, skipped | error }` when the document cannot be handled.
 */
export function neutralizeOneCache(file, tombstones) {
  let data
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return { file, skipped: 'unreadable' }
  }
  const before = data?.record
  const filtered = filterCachedCatalogRecord(before, tombstones)
  if (filtered.removed === 0) return null

  const backup = `${file}.bak-${Date.now()}-${process.pid}`
  fs.copyFileSync(file, backup)
  const temp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(temp, JSON.stringify({ ...data, record: filtered.record }))
    fs.renameSync(temp, file)
    verifyCacheFile(file, before, tombstones)
  } catch (error) {
    try { fs.rmSync(temp, { force: true }) } catch { /* already gone */ }
    try { fs.copyFileSync(backup, file) } catch { /* keep the original error */ }
    throw error
  }
  return { file, removed: filtered.removed, backup }
}

/** Neutralize every projection cache document of one parent session (file mode, used by the manual script). */
export function neutralizeProjectionCache(home, id, tombstones) {
  const results = []
  if (!(tombstones instanceof Set) || tombstones.size === 0) return results
  for (const file of projectionCacheFiles(home, id)) {
    if (!file.endsWith('.json')) continue
    try {
      const result = neutralizeOneCache(file, tombstones)
      if (result !== null) results.push(result)
    } catch (error) {
      results.push({ file, error: String(error?.message ?? error) })
    }
  }
  return results
}
