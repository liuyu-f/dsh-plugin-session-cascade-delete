// Shared log-neutralization primitives.
//
// A parent's `subagent/catalog` facts live in its own append-only Session log.
// Neutralizing one means keeping its line, seq and time but turning it into an
// ignorable `plugin:` record so the catalog fold stops seeing it.
//
// The ONLY rows touched are `subagent/catalog` events whose childId is present
// in the tombstone set (deleted-sessions.json). Every other line — the parent's
// messages, tool calls, its own catalog facts for children that were NOT
// deleted — stays byte-identical.
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { coreSessionId } from './catalog-filter.js'

/** Event type written over a tombstoned `subagent/catalog` event. */
export const NEUTRALIZED_TYPE = 'plugin:session-delete/removed-catalog'
/** One stored Session log file name. */
export const SESSION_FILE_RE = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/

export function readLogLines(file, compressed) {
  const raw = fs.readFileSync(file)
  const text = compressed ? zlib.zstdDecompressSync(raw).toString('utf8') : raw.toString('utf8')
  const lines = text.split('\n')
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

export function isCatalogEvent(line) {
  if (!line.includes('subagent/catalog')) return false
  try {
    return JSON.parse(line).type === 'subagent/catalog'
  } catch {
    return false
  }
}

/** The bare child id of a `subagent/catalog` event line, or null for any other line. */
export function catalogChildOf(line) {
  if (!line.includes('subagent/catalog')) return null
  try {
    const event = JSON.parse(line)
    if (event?.type !== 'subagent/catalog') return null
    return coreSessionId(event?.data?.childId)
  } catch {
    return null
  }
}

export function neutralizeLine(line) {
  const event = JSON.parse(line)
  event.type = NEUTRALIZED_TYPE
  event.ignorable = true
  return JSON.stringify(event)
}

/** Number of catalog events that name a tombstoned child. */
export function countTombstonedCatalog(lines, tombstones) {
  if (!(tombstones instanceof Set) || tombstones.size === 0) return 0
  let count = 0
  for (let index = 1; index < lines.length; index += 1) {
    const child = catalogChildOf(lines[index])
    if (child !== null && tombstones.has(child)) count += 1
  }
  return count
}

/** Rewrite only catalog lines whose childId is tombstoned; all other lines stay byte-identical. */
export function neutralizeLines(lines, tombstones) {
  if (!(tombstones instanceof Set) || tombstones.size === 0) return lines.slice()
  return lines.map((line, index) => {
    if (index === 0) return line
    const child = catalogChildOf(line)
    return child !== null && tombstones.has(child) ? neutralizeLine(line) : line
  })
}

/** Re-read and prove the rewrite kept every other line and neutralized exactly the tombstoned ones. */
export function verifyNeutralized(file, compressed, beforeLines, afterLines, tombstones) {
  if (afterLines.length !== beforeLines.length) throw new Error('line count changed')
  for (let i = 0; i < beforeLines.length; i += 1) {
    const before = beforeLines[i]
    const after = afterLines[i]
    if (i === 0) {
      if (before !== after) throw new Error('header line changed')
      continue
    }
    const child = catalogChildOf(before)
    const expected = child !== null && tombstones instanceof Set && tombstones.has(child)
    if (expected) {
      const original = JSON.parse(before)
      let parsed
      try {
        parsed = JSON.parse(after)
      } catch {
        throw new Error(`line ${i + 1} is not JSON after rewrite`)
      }
      if (parsed.type !== NEUTRALIZED_TYPE || parsed.ignorable !== true) throw new Error(`line ${i + 1} not neutralized`)
      if (parsed.seq !== original.seq || parsed.time !== original.time || JSON.stringify(parsed.data) !== JSON.stringify(original.data)) {
        throw new Error(`line ${i + 1} lost its seq/time/data`)
      }
    } else if (after !== before) {
      throw new Error(`line ${i + 1} changed unexpectedly`)
    }
  }
  const reread = readLogLines(file, compressed)
  if (reread.length !== afterLines.length) throw new Error('re-read line count mismatch')
}

/** Projection-cache documents that belong to one session id (both spellings, main docs only). */
export function projectionCacheFiles(home, id) {
  const dir = path.join(home, 'storages', 'session_projcache', 'sessions')
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  const core = id.replace(/^session-/i, '').toLowerCase()
  return names
    .filter((name) => name === `${id}.json` || name === `${core}.json`
      || name.startsWith(`${id}.json.bak.`) || name.startsWith(`${core}.json.bak.`))
    .map((name) => path.join(dir, name))
}

const ZSTD_OPTIONS = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }

/**
 * Encode a JSONL log as DSH's concatenated-frame container: the header is its
 * own first frame containing exactly one line, the remaining lines follow in
 * one more frame. DSH's reader refuses a log whose first frame is not exactly
 * the header line, so a single-frame whole-file compression is not valid here.
 */
export function encodeZstdLog(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return Buffer.alloc(0)
  const headerFrame = zlib.zstdCompressSync(Buffer.from(`${lines[0]}\n`, 'utf8'), ZSTD_OPTIONS)
  if (lines.length <= 1) return headerFrame
  const restFrame = zlib.zstdCompressSync(Buffer.from(`${lines.slice(1).join('\n')}\n`, 'utf8'), ZSTD_OPTIONS)
  return Buffer.concat([headerFrame, restFrame])
}

/** Atomically rewrite one log; returns the backup path. */
export function rewriteLog(file, compressed, lines) {
  const text = `${lines.join('\n')}\n`
  const temp = `${file}.${process.pid}.tmp`
  const backup = `${file}.bak-${Date.now()}-${process.pid}`
  fs.copyFileSync(file, backup)
  const bytes = compressed ? encodeZstdLog(lines) : Buffer.from(text, 'utf8')
  try {
    fs.writeFileSync(temp, bytes)
    fs.renameSync(temp, file)
  } catch (error) {
    try { fs.rmSync(temp, { force: true }) } catch { /* already gone */ }
    throw error
  }
  return backup
}
