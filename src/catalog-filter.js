// Catalog filter: hide tombstoned subagent sessions from the parent's
// `subagentCatalog` projection without touching any session log.
//
// The projection's wire view is the single read-side choke point every consumer
// goes through (live reads, cached reads, push frames, list summaries, and
// ctx.subagents.listChildren). Replacing it at runtime — instead of patching the
// installed @deepseek-ai/dsh-subagent file — survives DSH upgrades: the plugin
// re-installs the wrapper every time it loads, and the tombstone file is re-read
// whenever its mtime/size changes.
//
// The wrapper only drops entries whose id is in `deleted-sessions.json`; it never
// adds, renames, or reorders anything, and it never writes a session log.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const TOMBSTONE_PARTS = ['storages', 'session-delete', 'deleted-sessions.json']
const CORE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Normalize any session id spelling (`session-<uuid>` or bare uuid) to the bare uuid. */
export function coreSessionId(sessionId) {
  const core = String(sessionId ?? '').trim().replace(/^session-/i, '').toLowerCase()
  return CORE_ID_RE.test(core) ? core : null
}

/** The tombstone file path for this DSH_HOME. */
export function tombstoneFile(home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')) {
  return path.join(home, ...TOMBSTONE_PARTS)
}

/**
 * Read the tombstoned session ids, re-reading only when the file's mtime/size
 * changes. Unreadable or missing files read as empty, never as a failure.
 */
export function deletedSessionIds(file = tombstoneFile(), cache = { key: null, ids: new Set() }) {
  try {
    const stat = fs.statSync(file)
    const key = `${stat.mtimeMs}:${stat.size}`
    if (cache.key === key) return cache.ids
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.removed) ? parsed.removed : []
    const ids = new Set()
    for (const raw of list) {
      const core = coreSessionId(raw)
      if (core !== null) ids.add(core)
    }
    cache.key = key
    cache.ids = ids
    return ids
  } catch {
    cache.key = null
    cache.ids = new Set()
    return cache.ids
  }
}

/** Drop entries whose id names a tombstoned session; keep everything else as-is. */
export function filterCatalogEntries(entries, tombstones) {
  if (!Array.isArray(entries)) return entries
  if (!(tombstones instanceof Set) || tombstones.size === 0) return entries
  return entries.filter((entry) => {
    const core = coreSessionId(entry?.id)
    return core === null || !tombstones.has(core)
  })
}

/**
 * Install the filter on the live `subagentCatalog` projection.
 * @param projections - `ctx.sessionProjections` (or undefined when absent).
 * @param readIds - tombstone reader; defaults to {@link deletedSessionIds}.
 * @returns true when the wrapper is installed (or was already), false when the
 *   projection table is not reachable in this composition.
 */
export function installCatalogFilter(projections, readIds = deletedSessionIds) {
  const table = projections?.viewCells
  if (!(table instanceof Map)) return false
  const entry = table.get('subagentCatalog')
  const wire = entry?.def?.wire
  if (wire === undefined || typeof wire.view !== 'function') return false
  if (wire.view.__sessionDeleteFiltered === true) return true
  const original = wire.view
  const filtered = (state) => filterCatalogEntries(original(state), readIds())
  filtered.__sessionDeleteFiltered = true
  wire.view = filtered
  return true
}
