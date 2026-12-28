// Offline neutralization of tombstoned subagent catalog facts.
//
// Tombstones hide deleted children at read time; they cannot make the facts
// disappear from the parent's append-only log. This task closes that gap: it
// scans the stored logs for catalog facts naming tombstoned children, and —
// only for a parent that is not live and whose write lock it can actually take
// — rewrites only those catalog events into ignorable `plugin:` records.
//
// The parent's header, messages, tool calls, its catalog facts for children
// that were NOT deleted, and every other line stay byte-identical, and
// seq/time/data are kept. The cached `subagentCatalog` is trimmed the same way
// (only tombstoned entries, other projection rows untouched) through the live
// storage domain when available, with a per-file backup.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { coreSessionId, deletedSessionIds, tombstoneFile } from './catalog-filter.js'
import {
  SESSION_FILE_RE,
  isCatalogEvent,
  neutralizeLines,
  projectionCacheFiles,
  readLogLines,
  rewriteLog,
  verifyNeutralized,
} from './log-neutralize.js'
import { filterCachedCatalogRecord, neutralizeProjectionCache } from './cache-neutralize.js'

const MAX_LOG_BYTES = 64 * 1024 * 1024

function sameId(left, right) {
  const a = coreSessionId(left)
  const b = coreSessionId(right)
  return a !== null && a === b
}

/** Every stored log under <home>/sessions, newest generation per session directory. */
function listStoredLogs(home) {
  const root = path.join(home, 'sessions')
  const logs = []
  if (!fs.existsSync(root)) return logs
  for (const project of fs.readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    const projectDir = path.join(root, project.name)
    for (const entry of fs.readdirSync(projectDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = path.join(projectDir, entry.name)
      const chosen = latestLogFile(dir)
      if (chosen !== null) logs.push({ id: entry.name, dir, ...chosen })
    }
  }
  return logs
}

/** The highest-generation stored log in one session directory, or null. */
export function latestLogFile(dir) {
  let names = []
  try {
    names = fs.readdirSync(dir).filter((name) => SESSION_FILE_RE.test(name))
  } catch {
    return null
  }
  if (names.length === 0) return null
  // `.vN` sorts after the version-zero name; the numeric suffix decides.
  names.sort((a, b) => {
    const version = (name) => {
      const match = /\.v(\d+)\.jsonl(?:\.zstd)?$/.exec(name)
      return match === null ? 0 : Number(match[1])
    }
    return version(a) - version(b)
  })
  const name = names[names.length - 1]
  const file = path.join(dir, name)
  let size = 0
  try {
    size = fs.statSync(file).size
  } catch {
    return null
  }
  return { file, compressed: name.endsWith('.zstd'), size }
}

/** Enumerate the live store like the delete path does: cross-spelling, case-insensitive. */
function isLive(sessions, id) {
  if (typeof sessions?.list === 'function') {
    try {
      for (const session of sessions.list()) {
        if (sameId(session?.id ?? session?.header?.id, id)) return true
      }
    } catch { /* store unavailable */ }
  }
  if (typeof sessions?.get === 'function') {
    const core = coreSessionId(id)
    for (const variant of new Set([id, core, core === null ? null : `session-${core}`].filter(Boolean))) {
      try {
        if (sessions.get(variant) !== undefined) return true
      } catch { /* store unavailable */ }
    }
  }
  return false
}

function hasTargetFact(lines, tombstones) {
  for (let index = 1; index < lines.length; index += 1) {
    if (!isCatalogEvent(lines[index])) continue
    try {
      const event = JSON.parse(lines[index])
      const core = coreSessionId(event?.data?.childId)
      if (core !== null && tombstones.has(core)) return true
    } catch { /* unreadable line */ }
  }
  return false
}

/**
 * Trim tombstoned entries from the parent's cached subagentCatalog.
 * Prefer the live `session_projcache` storage domain: its put updates the
 * in-memory store and its on-disk document together, so a hot plugin unload
 * cannot resurrect stale rows from memory. Fall back to per-file edits when
 * no domain is reachable (e.g. a read-only composition).
 */
async function neutralizeCache(ctx, home, id, tombstones) {
  const domains = ctx.get?.('storageDomain')
  const domain = domains && typeof domains.get === 'function' ? domains.get('session_projcache') : undefined
  const table = domain && typeof domain.table === 'function' ? domain.table('sessions') : undefined
  if (table && typeof table.entries === 'function' && typeof table.put === 'function') {
    try {
      let key
      let record
      for (const [candidate, value] of table.entries()) {
        if (sameId(candidate, id)) { key = candidate; record = value; break }
      }
      if (key !== undefined) {
        const filtered = filterCachedCatalogRecord(record, tombstones)
        if (filtered.removed === 0) return { via: 'domain', removed: 0 }
        const backups = []
        for (const file of projectionCacheFiles(home, id).filter((name) => name.endsWith('.json'))) {
          const backup = `${file}.bak-${Date.now()}-${process.pid}`
          try {
            fs.copyFileSync(file, backup)
            backups.push(backup)
          } catch { /* disk document absent */ }
        }
        await table.put(key, filtered.record)
        const reread = table.get(key)
        if (filterCachedCatalogRecord(reread, tombstones).removed !== 0) {
          throw new Error('cache still lists a tombstoned child after put')
        }
        return { via: 'domain', removed: filtered.removed, backups }
      }
    } catch (error) {
      // The domain put may have partially reached its write-behind queue; do
      // not also edit the file (that would leave memory and disk disagreeing).
      return { via: 'domain', removed: 0, error: String(error?.message ?? error) }
    }
  }
  const results = neutralizeProjectionCache(home, id, tombstones)
  const removed = results.reduce((sum, result) => sum + (result.removed ?? 0), 0)
  const errors = results.filter((result) => result.error !== undefined || result.skipped !== undefined)
  return {
    via: 'files',
    removed,
    results,
    ...(errors.length === 0 ? {} : { error: errors.map((result) => result.error ?? result.skipped).join('; ') }),
  }
}

/**
 * Neutralize catalog facts for tombstoned children in non-live parent logs.
 * @param ctx - Cordis context exposing optional `sessions`, `sessionPersistence`
 *   and `storageDomain`.
 * @param options - `home` (defaults to DSH_HOME), `log` (message sink), and
 *   `only` (limit the scan to these parent session ids).
 * @returns counts plus per-parent outcomes, never throwing.
 */
export async function runOfflineNeutralize(ctx, options = {}) {
  const home = options.home ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
  const log = options.log ?? (() => {})
  const only = options.only instanceof Set ? options.only : null
  const matchesOnly = (id) => {
    if (only === null) return true
    for (const wanted of only) if (sameId(wanted, id)) return true
    return false
  }
  const tombstones = deletedSessionIds(tombstoneFile(home))
  if (tombstones.size === 0) return { scanned: 0, neutralized: 0, skipped: 0, results: [] }

  const sessions = ctx.get?.('sessions')
  const persistence = ctx.get?.('sessionPersistence')
  const results = []
  let scanned = 0
  let neutralized = 0
  let skipped = 0

  for (const entry of listStoredLogs(home)) {
    if (!matchesOnly(entry.id)) continue
    if (entry.size > MAX_LOG_BYTES) {
      skipped += 1
      results.push({ id: entry.id, skipped: 'too-large' })
      continue
    }
    let lines
    try {
      lines = readLogLines(entry.file, entry.compressed)
    } catch {
      skipped += 1
      results.push({ id: entry.id, skipped: 'unreadable' })
      continue
    }
    scanned += 1
    if (!hasTargetFact(lines, tombstones)) continue
    if (isLive(sessions, entry.id)) {
      skipped += 1
      results.push({ id: entry.id, skipped: 'live' })
      continue
    }
    if (typeof persistence?.open !== 'function') {
      skipped += 1
      results.push({ id: entry.id, skipped: 'no persistence' })
      continue
    }
    let handle
    try {
      handle = await persistence.open(entry.id, 'write')
    } catch (error) {
      skipped += 1
      results.push({ id: entry.id, skipped: `locked: ${String(error?.message ?? error)}` })
      continue
    }
    let backup
    let current = entry
    try {
      current = latestLogFile(entry.dir) ?? entry
      const before = current.file === entry.file && current.compressed === entry.compressed
        ? lines
        : readLogLines(current.file, current.compressed)
      backup = rewriteLog(current.file, current.compressed, neutralizeLines(before, tombstones))
      verifyNeutralized(current.file, current.compressed, before, readLogLines(current.file, current.compressed), tombstones)
      const cache = await neutralizeCache(ctx, home, entry.id, tombstones)
      neutralized += 1
      results.push({ id: entry.id, neutralized: true, backup, cache })
      log(`neutralized ${entry.id} (backup ${backup}, cache removed ${cache.removed ?? 0} via ${cache.via})`)
      if (cache.error !== undefined) log(`cache neutralization incomplete for ${entry.id}: ${cache.error}`)
    } catch (error) {
      // A failed rewrite/verification must not leave a damaged log behind.
      if (backup !== undefined) {
        try { fs.copyFileSync(backup, current.file) } catch { /* keep the original error */ }
      }
      skipped += 1
      results.push({ id: entry.id, error: String(error?.message ?? error) })
      log(`neutralize failed for ${entry.id}: ${String(error?.message ?? error)}`)
    } finally {
      try { await handle.close?.() } catch { /* already closed */ }
    }
  }
  return { scanned, neutralized, skipped, results }
}
