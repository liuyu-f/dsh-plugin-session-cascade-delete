#!/usr/bin/env node
// neutralize-catalog.mjs — offline repair for session-delete tombstones.
//
// A parent's `subagent/catalog` facts live in its own append-only Session log.
// Deleting a child's files leaves those facts in place; the plugin hides them at
// read time, but if the plugin is not loaded the rows reappear. This script
// rewrites the parent log so the facts stop participating in the catalog fold:
// each `subagent/catalog` event keeps its line, seq and time but becomes an
// ignorable `plugin:session-delete/removed-catalog` record.
//
// Run it only after DSH (desktop and any web instance) is fully stopped:
//
//   node scripts/neutralize-catalog.mjs --dsh-home <DSH_HOME> --dry-run
//   node scripts/neutralize-catalog.mjs --dsh-home <DSH_HOME> --apply
//
// Options:
//   --dsh-home <path>   defaults to $DSH_HOME or ~/.dsh
//   --session <id>      only this session directory (default: scan all)
//   --apply             write changes (default is --dry-run)
//   --force             skip the recent-lock/recent-write guard
//   --verbose           list every scanned log
//
// Every write keeps a `.bak-<timestamp>` copy next to the original, uses an
// atomic rename, re-reads the result, and removes only the tombstoned children
// from the parent's cached subagentCatalog (with a cache backup of its own).
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {
  SESSION_FILE_RE,
  countTombstonedCatalog,
  neutralizeLines,
  readLogLines,
  rewriteLog,
  verifyNeutralized,
} from '../src/log-neutralize.js'
import { tombstoneFile, deletedSessionIds } from '../src/catalog-filter.js'
import { neutralizeProjectionCache } from '../src/cache-neutralize.js'

const LOCK_FILE = 'session.lock'
const RECENT_MS = 10 * 60 * 1000

function parseArgs(argv) {
  const out = { home: process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), session: '', apply: false, force: false, verbose: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dsh-home') out.home = argv[++i]
    else if (arg === '--session') out.session = argv[++i]
    else if (arg === '--apply') out.apply = true
    else if (arg === '--dry-run') out.apply = false
    else if (arg === '--force') out.force = true
    else if (arg === '--verbose') out.verbose = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return out
}

function usage() {
  console.log(`usage: node scripts/neutralize-catalog.mjs [--dsh-home <path>] [--session <id>] [--apply] [--force] [--verbose]

Rewrites a Session log's subagent/catalog facts into ignorable plugin records.
Default is a dry run. Stop DSH before --apply. Each changed log keeps a
.bak-<timestamp> copy; the parent's projection cache is removed after a
verified rewrite.`)
}

function listLogs(home, sessionFilter) {
  const root = path.join(home, 'sessions')
  const logs = []
  if (!fs.existsSync(root)) return logs
  for (const project of fs.readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    const projectDir = path.join(root, project.name)
    for (const entry of fs.readdirSync(projectDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      if (sessionFilter && !entry.name.toLowerCase().includes(sessionFilter.toLowerCase())) continue
      const dir = path.join(projectDir, entry.name)
      for (const name of fs.readdirSync(dir)) {
        if (SESSION_FILE_RE.test(name)) logs.push({ id: entry.name, dir, file: path.join(dir, name), compressed: name.endsWith('.zstd') })
      }
    }
  }
  return logs
}

function recentWrite(dir) {
  try {
    const lock = fs.statSync(path.join(dir, LOCK_FILE))
    if (Date.now() - lock.mtimeMs < RECENT_MS) return `session.lock touched ${Math.round((Date.now() - lock.mtimeMs) / 1000)}s ago`
  } catch { /* no lock file: nothing recent */ }
  return null
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    usage()
    return
  }
  const logs = listLogs(args.home, args.session)
  const tombstones = deletedSessionIds(tombstoneFile(args.home))
  const results = []
  for (const log of logs) {
    if (args.verbose) console.log(`scan ${log.file}`)
    let lines
    try {
      lines = readLogLines(log.file, log.compressed)
    } catch (error) {
      results.push({ file: log.file, error: `unreadable: ${String(error?.message ?? error)}` })
      continue
    }
    if (lines.length === 0) continue
    const catalogLines = countTombstonedCatalog(lines, tombstones)
    if (catalogLines === 0) continue
    const result = { file: log.file, tombstonedCatalogEvents: catalogLines, applied: false }
    results.push(result)
    if (!args.apply) {
      result.wouldNeutralize = catalogLines
      continue
    }
    if (!args.force) {
      const recent = recentWrite(log.dir)
      if (recent !== null) {
        result.skipped = `recent write (${recent}); stop DSH or pass --force`
        continue
      }
    }
    try {
      const next = neutralizeLines(lines, tombstones)
      result.backup = rewriteLog(log.file, log.compressed, next)
      verifyNeutralized(log.file, log.compressed, lines, readLogLines(log.file, log.compressed), tombstones)
      const caches = neutralizeProjectionCache(args.home, log.id, tombstones)
      result.applied = true
      result.cacheEntriesRemoved = caches.reduce((sum, item) => sum + (item.removed ?? 0), 0)
      result.cacheBackups = caches.filter((item) => item.backup).map((item) => item.backup)
      if (caches.some((item) => item.error)) result.cacheErrors = caches.filter((item) => item.error).map((item) => item.error)
    } catch (error) {
      result.error = String(error?.message ?? error)
    }
  }
  console.log(JSON.stringify({ home: args.home, mode: args.apply ? 'apply' : 'dry-run', scanned: logs.length, changed: results.filter((r) => r.tombstonedCatalogEvents > 0).length, results }, null, 2))
}

main()


