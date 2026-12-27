// session-delete: delete-session capability (Host half).
//
//   POST /__chameleon/session/delete  - HTTP endpoint for the client dialog
//   session_delete                    - model tool for agents
//
// Deleting a session is out-of-band maintenance in the current Harness: the
// session-persistence seam deliberately ships NO deletion API ("Nothing deletes
// session files"; "pruning stored sessions is out-of-band backend
// maintenance"), so this plugin performs the whole chain and keeps the LIVE
// storage services in step with the filesystem. The order is the load-bearing
// part:
//
//   1. stop a live agent that still owns the session (cancel + bounded wait);
//   2. flush the live session, then detach its live entry from the session
//      store and its agent entry from the agent registry. Detaching emits
//      `session/disposed`, which drains and closes the persistence write
//      handle and makes the projection cache publish its final row; removing
//      the registry entry keeps the session out of every live list;
//   3. resolve the artifact through sessionPersistence.locate() and remove the
//      session directory, every id spelling, and the project directory once it
//      is empty;
//   4. sweep until the detached write path has released the directory, and
//      refuse to continue while anything survives;
//   5. only once the log is confirmed gone, drop the projection-cache row —
//      live domain row AND its on-disk document — and the workspace accounting
//      (`sessionIds`, plus archive/pin membership through the registry's own
//      methods when it exposes them);
//   6. announce `api-session/removed` for both id spellings. The detached
//      session already makes the controller announce the canonical one; this
//      covers the other spelling and a composition that missed the detach.
//
// A session may OWN subagent sessions (`ctx.subagents.listDescendants`). They
// are deleted FIRST, deepest-first, because a removed parent leaves them on
// disk with a `parentSession` that no longer resolves: still listed, unreachable
// through their lineage, and impossible to reach as a group again. Callers that
// want to inspect them instead pass `keepDescendants` / `keepSubagents`.
//
// ESM module format (cordis bundle rule): named exports apply/inject/name.
// Every registration belongs to the plugin fiber (ctx.effect).
//
// The package deliberately imports NOTHING: a profile-installed bundle links
// into the profile directory, whose node_modules holds only profile-installed
// packages, so a Harness package import would fail to resolve. Tool definitions
// are therefore written as the registry's own plain `ToolDefinition` shape
// (name/description/parameters/output/execute) instead of `defineTool`.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import readline from 'node:readline'
import zlib from 'node:zlib'
import { installCatalogFilter } from './catalog-filter.js'
import { runOfflineNeutralize } from './offline-neutralize.js'

const name = 'session-delete'

// Only `tools` is a hard dependency. Every other service is optional so the
// plugin stays valid in a terminal-only, storage-less, or persistence-less
// profile instead of hanging on a service that will never appear.
const inject = ['tools']

const SESSION_ID_RE = /^(session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const TOOL_NAME = 'session_delete'
const ROUTE_PATH = '/__chameleon/session/delete'

class DeleteError extends Error {
  constructor(message, status) {
    super(message)
    this.name = 'DeleteError'
    this.status = status
  }
}

// --- configuration ----------------------------------------------------------

// No `Config` export, deliberately.
//
// The Cordis loader validates a row's raw `config` through `Config['~standard']`,
// and the Harness Config surface only projects a *native* schemastery schema
// (`Config[Symbol.for('schemastery')] === true` with `type` and `meta`). Both
// shapes require importing a schema package, and a profile-installed bundle is
// linked into the profile directory, whose node_modules holds only
// profile-installed packages — so a Harness or schema import fails to resolve.
//
// Shipping a half-real schema would be worse than shipping none: the Config
// surface would report the row as `unsupported` and show no form. The one
// tunable value is therefore read defensively from the row's raw `config`,
// which reaches `apply()` unvalidated. Without it the profile's session root
// is used.

// `sessionPersistence.locate()` is the primary path source; this root is only
// the fallback sweep for a backend that cannot name its own artifacts.
function configuredRoot(config) {
  const configured = typeof config?.sessionsRoot === 'string' ? config.sessionsRoot.trim() : ''
  if (configured) return configured
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'sessions')
}

// --- id and path helpers ----------------------------------------------------

// A session id names one store slot but appears in more than one spelling:
// the header id is `session-<uuid>` on the current backend, while older
// workspace records and caches stored the raw uuid. Clean every spelling.
function sessionIdVariants(sessionId) {
  const variants = new Set([sessionId])
  const tail = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId
  if (!sessionId.startsWith('session-') && SESSION_ID_RE.test(sessionId)) variants.add(`session-${sessionId}`)
  if (tail && SESSION_ID_RE.test(tail)) {
    variants.add(tail)
    variants.add(`session-${tail}`)
  }
  return [...variants]
}

function projectDirs(root) {
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, entry.name))
  } catch {
    return []
  }
}

function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory()
  } catch {
    return false
  }
}

// Every on-disk session directory for `sessionId` under `root`, for both id
// spellings. The backend encodes the id to one safe path segment; scanning the
// project directories keeps this independent of that encoding without ever
// re-deriving a workspace slug.
function findSessionDirs(root, sessionId) {
  const variants = sessionIdVariants(sessionId)
  const found = []
  for (const project of projectDirs(root)) {
    for (const variant of variants) {
      const candidate = path.join(project, variant)
      if (isDirectory(candidate) && !found.includes(candidate)) found.push(candidate)
    }
  }
  return found
}

function removeSessionDirs(root, sessionId) {
  const dirs = findSessionDirs(root, sessionId)
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* the verification sweep below reports what survived */
    }
  }
  // A project directory is named after the workspace and exists for as long as
  // the workspace has sessions; once the last session is gone it is an empty
  // husk that only shows up in a listing. Prune it, never the root itself.
  // Sweeping the project directories themselves — not just the parents of the
  // session directories found above — is what makes this fire on the LAST
  // session of a workspace, the only case where the project actually empties.
  for (const project of projectDirs(root)) {
    try {
      if (fs.readdirSync(project).length === 0) fs.rmSync(project, { recursive: true, force: true })
    } catch {
      /* already gone */
    }
  }
  return dirs.length > 0
}

// The exact artifact directory: the log's own parent. `locate` is the
// persistence backend's refusal-diagnostics hook and touches no filesystem, so
// it is safe on a session that is still live.
function dirsFromPersistence(persistence, meta) {
  if (!persistence || typeof persistence.locate !== 'function' || !meta || meta.id === undefined) return []
  try {
    const location = persistence.locate(meta)
    if (location && typeof location.path === 'string' && location.path) return [path.dirname(location.path)]
  } catch {
    /* unsupported backend: the root sweep still applies */
  }
  return []
}

// --- live session helpers ---------------------------------------------------

// Resolve the stored header for a session: a live session first, then the cold
// query corpus. The header is what `locate` needs and what identifies the
// lifecycle (and hence the artifact) to remove.
//
// ⚠️ Match ACROSS BOTH ID SPELLINGS, never with raw string equality. The two
// spellings are in live use for the same session: `process.env.DSH_SESSION_ID`
// (and therefore the tool's `callerId`) is the RAW uuid, while the persisted
// header id is the `session-<uuid>` form — and individual backends have been
// seen on either side. An exact comparison therefore finds nothing, which
// silently disables everything downstream of it: `locate()` returns no path,
// the cascade decides the session owns no subagents, and `discoverTree` reports
// a root that is not known to the profile.
async function resolveHeader(ctx, sessionId, signal) {
  const sessions = ctx.get('sessions')
  const live = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
  if (live !== undefined) return live.header
  const query = ctx.get('sessionQuery')
  if (query && typeof query.listSessions === 'function') {
    try {
      const records = await query.listSessions(signal)
      const match = records.find((record) => typeof record?.header?.id === 'string' && idsReferToSameSession(record.header.id, sessionId))
      if (match !== undefined) return match.header
      // A live session can also be found by trying the other spelling.
      const alt = sessionIdVariants(sessionId).find((variant) => variant !== sessionId)
      if (alt !== undefined && sessions && typeof sessions.get === 'function') {
        const other = sessions.get(alt)
        if (other !== undefined) return other.header
      }
    } catch {
      /* a failed cold read is not fatal: the root sweep still applies */
    }
  }
  return undefined
}

// Stop a live agent before its session disappears. `cancel` is synchronous and
// the wait is time-boxed, so a wedged driver never blocks the deletion.
//
// ⚠️ Look the agent up by ENUMERATING live agents, not with `agents.get(id)`.
// Same reason as `liveSessionFor`: `agents.get` is an exact-key lookup keyed by
// the canonical spelling, so a caller holding the other spelling gets a silent
// miss — and skipping the stop is exactly what lets a live session's in-flight
// writes land on the log AFTER the removal and re-create it.
function liveAgentFor(ctx, sessionId) {
  const agents = ctx.get('agents')
  if (!agents || typeof agents.list !== 'function') return undefined
  let all
  try {
    all = agents.list()
  } catch {
    return undefined
  }
  for (const agent of Array.isArray(all) ? all : []) {
    if (!agent || typeof agent !== 'object') continue
    const candidates = [agent.id, agent.session && agent.session.id]
    if (candidates.some((candidate) => typeof candidate === 'string' && idsReferToSameSession(candidate, sessionId))) return agent
  }
  return undefined
}

async function stopAgentIfRunning(ctx, sessionId) {
  const agent = liveAgentFor(ctx, sessionId)
  if (agent === undefined) return false
  try {
    if (typeof agent.cancel === 'function') agent.cancel({ kind: 'user' })
  } catch {
    /* already settling */
  }
  if (typeof agent.whenIdle !== 'function') return true
  let timer
  try {
    return await Promise.race([
      Promise.resolve(agent.whenIdle()).then(() => true, () => false),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), 15000)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

// Ask the store for a durability checkpoint on a session that is still live.
//
// The boolean is "did at least one `session/flush` durability listener
// participate" (`dsh-session`'s `flush(session)`), so `false` is NOT a failure:
// it means this composition registered no listener. A throw is caught here
// because the deletion proceeds either way — the removal is what matters.
async function flushLiveSession(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (!sessions || typeof sessions.get !== 'function' || typeof sessions.flush !== 'function') return false
  const session = liveSessionFor(ctx, sessionId)
  if (session === undefined) return false
  try {
    await sessions.flush(session)
    return true
  } catch {
    /* deletion proceeds and removes the log anyway */
  }
  return false
}

// A live session and a live agent are entries in their owning service's `store`
// map, and each entry carries the teardown the owning lifecycle would run:
// `SessionStore.enter()` installs `entry.detach()`, `AgentRegistry.enter()`
// installs the registry removal (`detachEntered`). Removing both entries is
// what stops them from outliving their deleted log: `session/disposed` drains
// and closes the persistence write handle, the projection cache commits its
// final row (which this plugin then deletes), and the session controller tells
// the UI to drop the row.
//
// Stopping the turn alone is not enough: a cancelled but still-registered
// agent keeps the session in `sessions.list()` and can publish one more cache
// row after the filesystem sweep.
function storeEntry(service, sessionId) {
  const store = service && service.store
  if (!(store instanceof Map)) return undefined
  for (const [key, entry] of store) {
    const id = entry && typeof entry.id === 'string' ? entry.id : key
    if (typeof id === 'string' && idsReferToSameSession(id, sessionId)) return entry
  }
  return undefined
}

function detachSessionEntry(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  const entry = storeEntry(sessions, sessionId)
  if (entry === undefined) return false
  try {
    if (typeof entry.detach === 'function') {
      entry.detach()
      return true
    }
    if (typeof sessions.detachEntered === 'function') {
      sessions.detachEntered(entry)
      return true
    }
  } catch {
    /* the report states whether the entry left the live store */
  }
  return false
}

function detachAgentEntry(ctx, sessionId) {
  const agents = ctx.get('agents')
  const entry = storeEntry(agents, sessionId)
  if (entry === undefined) return false
  try {
    if (typeof agents.detachEntered === 'function') {
      agents.detachEntered(entry)
      return true
    }
    if (typeof entry.detach === 'function') {
      entry.detach()
      return true
    }
  } catch {
    /* best effort: the session detach already removed it from every list */
  }
  return false
}

/**
 * The session this tool call is running in, or null.
 *
 * `currentInitiator()` is the documented optional form: it answers undefined
 * outside an initiator boundary, which is why this is not `requireInitiator()`.
 */
function callingSessionId(ctx) {
  try {
    const agents = ctx.get('agents')
    if (agents === undefined || typeof agents.currentInitiator !== 'function') return null
    const agent = agents.currentInitiator()
    const id = agent === undefined || agent === null ? undefined : agent.id
    return typeof id === 'string' && id.length > 0 ? id : null
  } catch {
    return null
  }
}

/** Whether two ids name the same session, across both spellings. */
function idsReferToSameSession(left, right) {
  const leftVariants = new Set(sessionIdVariants(left))
  return sessionIdVariants(right).some((variant) => leftVariants.has(variant))
}

function warn(ctx, message) {
  try {
    if (ctx.logger && typeof ctx.logger.warn === 'function') ctx.logger.warn(`session-delete: ${message}`)
  } catch {
    /* diagnostics must never break the operation */
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// --- derived-state cleanup --------------------------------------------------

// The projection cache keeps one document per session on disk; clearing only
// the live domain would leave that document behind, and a later cache read
// could serve a deleted session's rows.
function projectionDirectory() {
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'storages', 'session_projcache', 'sessions')
}

function projectionFileNames(sessionId) {
  let names = []
  try {
    names = fs.readdirSync(projectionDirectory())
  } catch {
    return []
  }
  const variants = sessionIdVariants(sessionId)
  return names.filter((entry) => variants.some((variant) => entry === `${variant}.json` || entry.startsWith(`${variant}.json.bak.`)))
}

function removeProjectionFiles(sessionId) {
  const dir = projectionDirectory()
  let removed = 0
  for (const entry of projectionFileNames(sessionId)) {
    try {
      fs.rmSync(path.join(dir, entry), { force: true })
      removed++
    } catch {
      /* held open or already gone */
    }
  }
  return removed
}

function projectionFilesPresent(sessionId) {
  return projectionFileNames(sessionId).length > 0
}

function safeGlobalRead(registry) {
  try {
    const state = registry.global.get()
    return state && typeof state === 'object' ? state : undefined
  } catch {
    return undefined
  }
}

// Drop the session's derived rows through the opened domain facilities (the
// authoritative in-memory state), so a later flush cannot republish a stale
// row. Every id spelling is cleaned because cache and workspace records may
// use either spelling.
//
// Archive and pin membership go through `workspaceRegistry`'s public methods
// when it exposes them, so the registry's own cache and the durable global
// state stay in step; the direct global write is the fallback for a profile
// without that service. Workspace membership has no public removal API at all,
// so that one write goes to the live table and is reported as degraded when it
// throws instead of failing silently.
async function stripStorageDomains(ctx, sessionId) {
  const result = { projection: false, workspace: false, archive: false, pin: false, degraded: [] }
  const domains = ctx.get('storageDomain')
  if (!domains || typeof domains.get !== 'function') return result
  const variants = sessionIdVariants(sessionId)
  const held = (list) => Array.isArray(list) && variants.some((variant) => list.includes(variant))

  const cache = domains.get('session_projcache')
  if (cache && typeof cache.table === 'function') {
    try {
      const sessions = cache.table('sessions')
      for (const variant of variants) {
        if (sessions.get(variant) !== undefined) {
          await sessions.delete(variant)
          result.projection = true
        }
      }
    } catch (error) {
      result.degraded.push({ step: 'projection-row', detail: String(error?.message ?? error) })
    }
  }

  const registry = domains.get('workspace')
  if (!registry || typeof registry.table !== 'function') {
    return result
  }

  const global = registry.global && typeof registry.global.get === 'function' ? safeGlobalRead(registry) : undefined
  const wasArchived = global !== undefined && held(global.archivedSessionIds)
  const wasPinned = global !== undefined && held(global.pinnedSessionIds)

  try {
    const workspaces = registry.table('workspaces')
    for (const [workspaceId, record] of workspaces.entries()) {
      if (!record || !held(record.sessionIds)) continue
      const kept = record.sessionIds.filter((id) => !variants.includes(id))
      if (kept.length === record.sessionIds.length) continue
      await workspaces.put(workspaceId, { ...record, sessionIds: kept })
      result.workspace = true
    }
  } catch (error) {
    const detail = String(error?.message ?? error)
    warn(ctx, `could not remove workspace membership: ${detail}`)
    result.degraded.push({ step: 'workspace-membership', detail })
  }

  const workspaceRegistry = ctx.get('workspaceRegistry')
  const canUnarchive = workspaceRegistry !== undefined && typeof workspaceRegistry.unarchiveSession === 'function'
  const canUnpin = workspaceRegistry !== undefined && typeof workspaceRegistry.unpinSession === 'function'

  for (const variant of variants) {
    if (wasArchived && canUnarchive) {
      try {
        await workspaceRegistry.unarchiveSession(variant)
        result.archive = true
      } catch (error) {
        result.degraded.push({ step: 'archive-membership', detail: String(error?.message ?? error) })
      }
    }
    if (wasPinned && canUnpin) {
      try {
        await workspaceRegistry.unpinSession(variant)
        result.pin = true
      } catch (error) {
        result.degraded.push({ step: 'pin-membership', detail: String(error?.message ?? error) })
      }
    }
  }

  // Direct global writes only for what the registry could not own, so a stale
  // id can never survive as an archived or pinned ghost.
  const needsArchive = wasArchived && !result.archive
  const needsPin = wasPinned && !result.pin
  if ((needsArchive || needsPin) && registry.global && typeof registry.global.set === 'function' && global !== undefined) {
    try {
      const next = { ...global }
      if (needsArchive) {
        next.archivedSessionIds = global.archivedSessionIds.filter((id) => !variants.includes(id))
        result.archive = true
      }
      if (needsPin) {
        next.pinnedSessionIds = global.pinnedSessionIds.filter((id) => !variants.includes(id))
        result.pin = true
      }
      await registry.global.set(next)
    } catch (error) {
      const detail = String(error?.message ?? error)
      warn(ctx, `could not clean archive/pin sets: ${detail}`)
      if (needsArchive) result.degraded.push({ step: 'archive-membership', detail })
      if (needsPin) result.degraded.push({ step: 'pin-membership', detail })
    }
  }

  return result
}

// Tell every connected Client that this session is gone.
//
// The Host does exactly this from `session/disposed`; deleting files never
// disposes a session, so a plugin that removes state itself must emit it.
// Without the event a running UI keeps the row: the client list only re-reads
// on a rebuilt connection and preserves unchanged rows across a re-read, so the
// removed row has to be learned explicitly.
function publishRemoved(ctx, sessionId) {
  if (typeof ctx.emit !== 'function') return
  for (const variant of sessionIdVariants(sessionId)) {
    try {
      ctx.emit.call(ctx, 'api-session/removed', variant)
    } catch (error) {
      warn(ctx, `could not announce the removal of ${variant}: ${String(error?.message ?? error)}`)
    }
  }
}

// >>> session-delete ghost fix (host)
// --- durable catalog tombstones ---------------------------------------------
//
// A parent's subagent catalog is an append-only fold over the parent's own
// log, and the Host has no removal event for it: purging a child's files
// leaves its `subagent/catalog` fact in the parent, so the parent's UI keeps
// listing the deleted child. This plugin does not rewrite that log. Every
// clean purge records the id here instead; the installed
// `@deepseek-ai/dsh-subagent` catalog wire view is patched to omit
// tombstoned ids on every read (live, cached, pushed or listed).
const TOMBSTONE_PARTS = ['storages', 'session-delete', 'deleted-sessions.json']

function tombstoneFile() {
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), ...TOMBSTONE_PARTS)
}

function coreSessionId(sessionId) {
  const core = String(sessionId ?? '').trim().replace(/^session-/, '').toLowerCase()
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(core) ? core : null
}

// Merge ids into the tombstone file (atomic replace). Returns { ok, file, reason? }.
function recordTombstones(ctx, ids) {
  const file = tombstoneFile()
  const wanted = new Set()
  for (const id of ids) {
    const core = coreSessionId(id)
    if (core !== null) wanted.add(core)
  }
  try {
    if (fs.existsSync(file)) {
      const existing = JSON.parse(fs.readFileSync(file, 'utf8'))
      const removed = Array.isArray(existing) ? existing : Array.isArray(existing?.removed) ? existing.removed : []
      for (const id of removed) {
        const core = coreSessionId(id)
        if (core !== null) wanted.add(core)
      }
    }
  } catch (error) {
    warn(ctx, `tombstone file unreadable, rewriting it: ${String(error?.message ?? error)}`)
  }
  if (wanted.size === 0) return { ok: false, file, reason: 'no valid session ids to record' }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(temp, JSON.stringify({ version: 1, removed: [...wanted].sort() }, null, 2), 'utf8')
    fs.renameSync(temp, file)
    return { ok: true, file }
  } catch (error) {
    return { ok: false, file, reason: String(error?.message ?? error) }
  }
}
// <<< session-delete ghost fix (host)

// --- one-time migration ------------------------------------------------------
//
// Tombstones only cover deletions that happen after this version is installed.
// A user who deleted subagents earlier still has parent logs naming children
// whose own logs are gone, and no tombstone for them, so the parent keeps
// listing them. This scan runs once per DSH_HOME, after activation: it reads
// `subagent/catalog` facts, tombstones the children that no longer exist, and
// never touches a session log. `backfillOnStart: false` opts out.
const BACKFILL_MARKER_PARTS = ['storages', 'session-delete', 'backfill.json']
const BACKFILL_LOCK_PARTS = ['storages', 'session-delete', 'backfill.lock']
const BACKFILL_VERSION = 1
const BACKFILL_DELAY_MS = 5000
const BACKFILL_LOCK_STALE_MS = 10 * 60 * 1000

function backfillFile(parts) {
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), ...parts)
}

// Read one log's catalog child ids; undefined when the payload cannot be read.
async function catalogChildIds(logFile) {
  const file = fs.createReadStream(logFile)
  let input = file
  if (logFile.endsWith('.zstd')) {
    if (typeof zlib.createZstdDecompress !== 'function') {
      file.destroy()
      return undefined
    }
    input = file.pipe(zlib.createZstdDecompress())
  }
  const ids = []
  const lines = readline.createInterface({ input, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      if (!line.includes('subagent/catalog')) continue
      let event
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      if (event?.type !== 'subagent/catalog') continue
      const id = coreSessionId(event.data?.childId)
      if (id !== null) ids.push(id)
    }
  } finally {
    lines.close()
    input.destroy()
  }
  return ids
}

// Session ids that still exist under the sessions root, plus every log to read.
function scanSessions(root) {
  const present = new Set()
  const logs = []
  for (const project of fs.readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    const projectDir = path.join(root, project.name)
    for (const entry of fs.readdirSync(projectDir, { withFileTypes: true })) {
      const id = coreSessionId(entry.name)
      if (id !== null) present.add(id)
      if (!entry.isDirectory()) continue
      const sessionDir = path.join(projectDir, entry.name)
      for (const name of fs.readdirSync(sessionDir)) {
        if (/\.jsonl(\.zstd)?$/.test(name)) logs.push(path.join(sessionDir, name))
      }
    }
  }
  return { present, logs }
}

async function runBackfillOnce(ctx) {
  const marker = backfillFile(BACKFILL_MARKER_PARTS)
  try {
    if (JSON.parse(fs.readFileSync(marker, 'utf8'))?.version === BACKFILL_VERSION) return
  } catch {
    /* no marker yet, or unreadable: run and rewrite it */
  }
  const root = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'sessions')
  if (!fs.existsSync(root)) return

  const lock = backfillFile(BACKFILL_LOCK_PARTS)
  let locked = false
  try {
    fs.mkdirSync(path.dirname(lock), { recursive: true })
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' })
      locked = true
    } catch {
      // A stale lock means the previous run died; a fresh one means another
      // process is scanning right now.
      const age = Date.now() - fs.statSync(lock).mtimeMs
      if (age < BACKFILL_LOCK_STALE_MS) return
      fs.writeFileSync(lock, String(process.pid))
      locked = true
    }

    const { present, logs } = scanSessions(root)
    const children = new Set()
    let unreadable = 0
    for (const log of logs) {
      let ids
      try {
        ids = await catalogChildIds(log)
      } catch {
        // A truncated or foreign payload is unreadable, not fatal: the rest of
        // the corpus still migrates and the run is recorded.
        unreadable++
        continue
      }
      if (ids === undefined) {
        unreadable++
        continue
      }
      for (const id of ids) children.add(id)
    }
    const missing = [...children].filter((id) => !present.has(id))
    if (missing.length > 0) {
      const recorded = recordTombstones(ctx, missing)
      if (!recorded.ok) throw new Error(recorded.reason)
    }
    fs.writeFileSync(marker, JSON.stringify({
      version: BACKFILL_VERSION,
      completedAt: new Date().toISOString(),
      scannedLogs: logs.length,
      catalogChildren: children.size,
      tombstones: missing.length,
      ...(unreadable === 0 ? {} : { unreadableLogs: unreadable }),
    }, null, 2))
    if (missing.length > 0) warn(ctx, `catalog backfill tombstoned ${missing.length} deleted subagent(s)`)
  } finally {
    if (locked) {
      try {
        fs.rmSync(lock, { force: true })
      } catch {
        /* a surviving lock only delays the next attempt */
      }
    }
  }
}

// --- session discovery (id ⇄ title) -----------------------------------------

// Every session that REALLY EXISTS, with its authoritative title and live agent
// state, read from the projection cache (the same rows a cold session list
// serves). The UI addresses a session by id; a model may only know its title.
//
// ⚠️ EXISTENCE IS CHECKED, NOT ASSUMED. The projection cache is a derived store
// and it is NOT swept when a log disappears out of band, so it can hold rows for
// sessions whose log directory is gone. Listing those makes a deleted session
// look alive ("I deleted it and it is still in the list"), and — far worse —
// lets a title/id resolve onto a row that has no log at all. The authority for
// existence is the persistence corpus (`sessionQuery.listSessions`), with live
// in-process sessions unioned in because a live session may not be persisted
// yet.
async function listSessions(ctx) {
  const out = []
  const seen = new Set()
  const agents = ctx.get('agents')

  // 1. Existing sessions, from the persistence corpus (the cold list) …
  const existing = new Set()
  const query = ctx.get('sessionQuery')
  if (query && typeof query.listSessions === 'function') {
    try {
      for (const record of await query.listSessions()) {
        const id = record?.header?.id
        if (typeof id === 'string' && id.length > 0) existing.add(id)
      }
    } catch {
      /* a failed cold read leaves `existing` empty; live sessions still count */
    }
  }
  // … plus every in-process session, which is authoritative by definition.
  const sessions = ctx.get('sessions')
  if (sessions && typeof sessions.list === 'function') {
    try {
      for (const session of sessions.list()) {
        if (session && typeof session.id === 'string' && session.id.length > 0) existing.add(session.id)
      }
    } catch {
      /* store unavailable */
    }
  }
  // The corpus is authoritative when it answered; an empty set means the service
  // is absent (not "no sessions exist"), so the cache rows are kept then.
  const known = (id) => existing.size === 0 || [...existing].some((candidate) => idsReferToSameSession(candidate, id))

  const push = (id, title) => {
    if (typeof id !== 'string' || id.length === 0 || seen.has(id)) return
    seen.add(id)
    out.push({ sessionId: id, title, running: !!(agents && typeof agents.get === 'function' && agents.get(id)) })
  }

  const domains = ctx.get('storageDomain')
  const cache = domains && typeof domains.get === 'function' ? domains.get('session_projcache') : undefined
  if (cache && typeof cache.table === 'function') {
    try {
      for (const [id, record] of cache.table('sessions').entries()) {
        if (!record || typeof record !== 'object') continue
        if (!known(id)) continue
        const rows = record.rows && typeof record.rows === 'object' ? record.rows : {}
        push(id, rows.title && typeof rows.title.val === 'string' ? rows.title.val : null)
      }
    } catch {
      /* unit closed or table absent */
    }
  }

  // Sessions live in memory but not yet checkpointed are invisible to the
  // projection cache, and a child can be exactly that. Union them in so the
  // header sweep and the tree preview see the same set the cascade would.
  if (sessions && typeof sessions.list === 'function') {
    try {
      for (const session of sessions.list()) {
        const id = session && session.id
        const title = session && session.header && typeof session.header.title === 'string' ? session.header.title : null
        push(typeof id === 'string' ? id : undefined, title)
      }
    } catch {
      /* store unavailable */
    }
  }
  return out
}

// Resolve a caller-supplied title to exactly ONE session.
// Deliberately strict: an exact normalized match wins, a fork-suffixed match
// (`Title (1)`) is accepted next, and anything ambiguous reports its candidates
// instead of guessing — deleting the wrong session cannot be undone.
async function resolveSessionByTitle(ctx, title) {
  const wanted = String(title ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
  if (wanted.length === 0) return { error: 'a session title or id is required', candidates: [] }
  const base = wanted.replace(/\s*\(\d+\)\s*$/, '')
  const all = await listSessions(ctx)
  const normalized = (entry) => (entry.title === null ? null : entry.title.trim().replace(/\s+/g, ' ').toLowerCase())
  const exact = all.filter((entry) => normalized(entry) === wanted)
  if (exact.length === 1) return { sessionId: exact[0].sessionId }
  const forked = all.filter((entry) => {
    const value = normalized(entry)
    return value !== null && value.replace(/\s*\(\d+\)\s*$/, '') === base
  })
  if (forked.length === 1) return { sessionId: forked[0].sessionId }
  const matched = (exact.length > 1 ? exact : forked).map((entry) => ({ sessionId: entry.sessionId, title: entry.title }))
  return {
    error: matched.length === 0
      ? `no session matches the title ${JSON.stringify(title)}; set discover to list sessions, then pass an exact sessionId`
      : `${matched.length} sessions match that title; pass an exact sessionId instead`,
    candidates: matched,
  }
}

// --- subagent tree ----------------------------------------------------------

// The sessions a session owns through the subagent catalog, deepest-first.
//
// `subagents.listDescendants(root)` walks ONLY that root's reachable parent
// catalogs, in pre-order, without loading or resuming an Agent; each row carries
// its catalog `parentId` and `depth`. It is therefore scoped to ONE session's
// subagent tree — never the profile's whole session list.
//
// Diagnostic rows (a corrupt, unsupported or unavailable child catalog) are not
// sessions — they are returned separately so the caller can report what could
// not be discovered.
//
// Ancestors are deliberately NOT returned: a child may never be deleted through
// its parent's tree.
async function collectDescendants(ctx, rootSessionId, signal) {
  const subagents = ctx.get('subagents')
  if (!subagents || typeof subagents.listDescendants !== 'function') {
    return { ok: false, reason: 'ctx.subagents.listDescendants is unavailable in this composition', list: [], diagnostics: [] }
  }
  let rows
  try {
    rows = await subagents.listDescendants(rootSessionId, signal)
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error), list: [], diagnostics: [] }
  }
  const list = []
  const diagnostics = []
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue
    if (row.kind === 'diagnostic') {
      diagnostics.push({ id: String(row.id ?? ''), reason: String(row.reason ?? 'unknown') })
      continue
    }
    if (row.kind !== 'child' || typeof row.id !== 'string' || row.id.length === 0) continue
    list.push({ sessionId: row.id, depth: Number.isFinite(row.depth) ? row.depth : 0, parentId: typeof row.parentId === 'string' ? row.parentId : null })
  }
  list.sort((a, b) => b.depth - a.depth)
  return { ok: true, reason: null, list, diagnostics }
}

// WHY THERE IS NO "header names a parent" SWEEP ANY MORE.
//
// Earlier revisions tried to catch a child the catalog had dropped by scanning
// every known session for one whose header `parentSession` pointed at the
// target. That heuristic is wrong, and it cost real data:
//
//   * THREE KINDS OF SESSION LOOK ALIKE IN A HEADER. A real **subagent**
//     (`origin: 'subagent'`, owned by the parent, unreachable once the parent is
//     gone); a **fork branch** (`isSeeded: true`, no `origin` — an INDEPENDENT
//     user-facing session created by "branch from here", whose header names the
//     source session); and a session that merely records a resume or re-parent.
//     Deleting one branch therefore deleted its siblings as well.
//   * THE SPELLINGS DO NOT EVEN LINE UP. A header id may be `session-<uuid>`
//     while the `parentSession` it is compared against is the bare uuid (or the
//     other way round), so a raw-string comparison never matches — the sweep
//     was both unreliable and, when spellings did line up, over-broad.
//
// The subagent catalog (`ctx.subagents.listDescendants`, see
// `collectDescendants`) is the authority for what a session owns. Answering
// "what does this session own?" any other way means GUESSING about a
// destructive operation. A child the catalog cannot name is left on disk as an
// orphan row the operator can delete by id — strictly better than deleting a
// session that was never a child.

// Is this session still held by this process (and therefore the one the user
// may be looking at right now)?
//
// ⚠️ DO NOT LOOK IT UP WITH `sessions.get(id)`. The store is keyed by the
// canonical spelling, which is NOT the spelling the caller holds and not even
// consistently the spelling on disk: the header id of a root/branch session is
// `session-<uuid>` while a subagent's is a bare uuid, and a persisted directory
// can carry the other form. Enumerating `sessions.list()` and comparing across
// spellings is the only lookup that answers for every case; an exact-key `get`
// silently reports "not live" for a session that IS live, which would skip both
// the stop and the checkpoint.
function liveSessionFor(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (!sessions || typeof sessions.list !== 'function') return undefined
  let all
  try {
    all = sessions.list()
  } catch {
    return undefined
  }
  for (const session of Array.isArray(all) ? all : []) {
    if (!session || typeof session !== 'object') continue
    const candidates = [session.id, session.header && session.header.id]
    if (candidates.some((candidate) => typeof candidate === 'string' && idsReferToSameSession(candidate, sessionId))) return session
  }
  return undefined
}

// --- core delete ------------------------------------------------------------

// Delete ONE session's artifacts and accounting, leaving the grouping
// accounting last. Returns a report; throws only for an invalid id, a partial
// filesystem removal, or a session that does not exist.
async function purgeOne(ctx, raw, { config, signal } = {}) {
  const root = configuredRoot(config)
  const persistence = ctx.get('sessionPersistence')

  // Resolve the artifact BEFORE stopping anything: a live session's header is
  // the only reliable source, and the cold corpus is cheapest while the log
  // still exists.
  const header = await resolveHeader(ctx, raw, signal)
  const exactDirs = new Set(dirsFromPersistence(persistence, header))

  // Stop the turn, checkpoint it, then release both live entries. The release
  // is what closes the persistence write handle (through `session/disposed`)
  // and empties the live session list; deleting files while the entries stayed
  // registered is what let a stopped session keep publishing a cache row.
  const wasLive = liveSessionFor(ctx, raw) !== undefined || liveAgentFor(ctx, raw) !== undefined
  const stopped = await stopAgentIfRunning(ctx, raw)
  const flushed = await flushLiveSession(ctx, raw)
  const sessionDetached = detachSessionEntry(ctx, raw)
  const agentDetached = detachAgentEntry(ctx, raw)

  // `session/disposed` listeners are asynchronous: the persistence backend
  // drains and closes its writer, and the projection cache writes its final
  // row. Give both a turn before removing what they touch.
  if (sessionDetached) {
    for (let attempt = 0; attempt < 40 && liveSessionFor(ctx, raw) !== undefined; attempt++) await sleep(25)
    await sleep(150)
  }

  const removeAll = () => {
    let removed = false
    for (const dir of exactDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
        removed = true
      } catch {
        /* the verification below reports what survived */
      }
    }
    return removeSessionDirs(root, raw) || removed
  }

  // The detach path may still be draining, so retry until the directory is
  // gone; a write handle that has not closed yet keeps the file locked on
  // Windows for a few turns.
  let dirRemoved = false
  for (let attempt = 0; attempt < 20; attempt++) {
    dirRemoved = removeAll() || dirRemoved
    const survivors = [...exactDirs].filter(isDirectory)
    if (survivors.length === 0 && findSessionDirs(root, raw).length === 0) break
    await sleep(150)
  }

  const leftovers = [...new Set([...[...exactDirs].filter(isDirectory), ...findSessionDirs(root, raw)])]
  if (leftovers.length > 0) {
    throw new DeleteError(`session files could not be fully removed: ${leftovers.join(', ')}`, 500)
  }

  // The projection row is not the grouping authority; only now, with the log
  // confirmed gone, does the session leave its grouping accounting.
  const cleanup = await stripStorageDomains(ctx, raw)
  let cacheFilesRemoved = removeProjectionFiles(raw)
  const projectionRemoved = cleanup.projection || cacheFilesRemoved > 0

  // The detached session's final cache write is asynchronous; remove anything
  // that landed between the domain delete and that write.
  if (sessionDetached) {
    for (let attempt = 0; attempt < 10 && projectionFilesPresent(raw); attempt++) {
      await sleep(100)
      cacheFilesRemoved += removeProjectionFiles(raw)
    }
    if (projectionFilesPresent(raw)) {
      cleanup.degraded.push({ step: 'projection-file', detail: 'a projection cache document survived the removal attempts' })
    }
  }

  // Idempotent delete. A session whose files are already gone — a row an earlier
  // delete left behind, or a ghost the parent catalog still lists — still
  // converges here: the tombstone and the removal broadcast are what take the
  // row out of the UI. Refusing it with 404 did neither, so the row could never
  // be cleared: the click only reported "session not found", no tombstone was
  // written, no removal was announced, and the Client's post-delete refresh
  // never ran.
  const alreadyGone = !dirRemoved && !projectionRemoved && !cleanup.workspace && !sessionDetached && !agentDetached

  return {
    sessionId: raw,
    alreadyGone,
    wasLive,
    stopped,
    flushed,
    sessionDetached,
    agentDetached,
    dirRemoved,
    projectionRemoved,
    cacheFilesRemoved,
    workspaceRemoved: cleanup.workspace,
    archiveRemoved: cleanup.archive,
    pinRemoved: cleanup.pin,
    located: exactDirs.size > 0,
    degraded: cleanup.degraded,
  }
}

// Delete a session, and by default the subagent sessions it owns.
//
// Descendants go FIRST, deepest-first. A deleted parent would otherwise leave
// its children alive on disk with a `parentSession` header that no longer
// resolves — they stay listed, cannot be opened through their lineage, and can
// never be reached through the tree again.
//
// Cascading is the default because the tree is the only way back: once the
// parent is gone, nothing lists those children as a group. An operator who
// wants to keep them for inspection passes `keepDescendants` (row
// `config.deleteSubagents: false`, or `keepSubagents` in a tool call / route body).
async function deleteSessionCore(ctx, sessionId, { config, signal, keepDescendants = false } = {}) {
  const raw = String(sessionId ?? '').trim()
  if (!SESSION_ID_RE.test(raw)) throw new DeleteError(`invalid session id: ${raw}`, 400)

  const degraded = []
  let descendants = []
  let descendantsDiscovered = keepDescendants

  if (!keepDescendants) {
    const found = await collectDescendants(ctx, raw, signal)
    if (!found.ok) {
      // The catalog could not be enumerated, so the cascade does not run.
      // Reported out loud rather than silently orphaning the tree.
      descendantsDiscovered = false
      degraded.push({ step: 'subagent-descendants', detail: found.reason })
    } else {
      descendantsDiscovered = true
      descendants = found.list
      for (const diagnostic of found.diagnostics) {
        degraded.push({ step: 'subagent-catalog', detail: `${diagnostic.id || '(unknown id)'}: ${diagnostic.reason}` })
      }
      // The catalog is the ONLY source. There is deliberately no header-scan
      // fallback: it cannot tell a subagent from a fork branch, and guessing
      // about a destructive operation is what deleted unrelated branches before
      // (see the long note above `liveSessionFor`). A child the catalog cannot
      // name stays on disk as an orphan row, deletable by id.
      descendants.sort((a, b) => b.depth - a.depth)
    }
  }

  const removedDescendants = []
  for (const entry of descendants) {
    try {
      const report = await purgeOne(ctx, entry.sessionId, { config, signal })
      removedDescendants.push({ sessionId: entry.sessionId, depth: entry.depth, stopped: report.stopped })
    } catch (error) {
      degraded.push({ step: 'subagent-delete', detail: `${entry.sessionId}: ${String(error?.message ?? error)}` })
    }
  }

  const report = await purgeOne(ctx, raw, { config, signal })

  // Record what is now gone before anyone is told: the patched catalog view reads this file.
  const tombstoned = recordTombstones(ctx, [raw, ...removedDescendants.map((entry) => entry.sessionId)])
  if (!tombstoned.ok) degraded.push({ step: 'catalog-tombstone', detail: tombstoned.reason + ' (' + tombstoned.file + ')' })

  // Announced only after a clean delete, so a refused one never makes the row
  // vanish from a connected UI. Each descendant gets its own announcement: a
  // client learns about a removed row only through this event.
  publishRemoved(ctx, raw)
  for (const entry of removedDescendants) publishRemoved(ctx, entry.sessionId)

  return {
    ...report,
    tombstoned: tombstoned.ok,
    descendants: removedDescendants.map((entry) => entry.sessionId),
    removedDescendants,
    descendantsDiscovered,
    degraded: [...report.degraded, ...degraded],
  }
}

// --- http helpers -----------------------------------------------------------

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
      if (data.length > 1e6) req.destroy()
    })
    req.on('end', () => resolve(data))
    req.on('error', reject)
    req.on('aborted', () => reject(new Error('aborted')))
  })
}

// The webserver's own contract is "No server-wide TLS, authentication, or origin
// policy — route owners enforce their own request policy", and an exact route
// takes precedence over the SPA fallback that would otherwise answer 401. So
// this route asks the Connection service for its Host/Origin fence and browser
// authentication itself, and FAILS CLOSED: without that service this would be
// an unauthenticated endpoint that deletes sessions, which is the one outcome
// worth refusing. The trade is that a web composition without Connection loses
// the UI delete path; the agent tool is unaffected.
//
// DSH 0.2.2-rc.2 replaced `Connection.requestRejection` with
// `admit(request): PeerAdmission`, which answers `{ peer }` or `{ rejection }`.
// Checking only for the old member therefore refused every delete on 0.3.x with
// 401 "unauthenticated request"; both shapes are supported here.
//
// `admit()` also resolves `connection:authentication` from the calling fiber, and
// Cordis guards that access: called from this plugin's own context it throws
// "cannot get property \"connection:authentication\" without inject". The check
// therefore runs through a checker built in a scope that declared
// `connection:authentication`; while that scope does not exist the request is
// refused, so the fail-closed rule is unchanged.
//
// DSH 0.3 also moved admission in front of the handler: a named route resolves
// its `auth` policy (default `required`) and an admitted request reaches the
// handler with its Peer as the third argument. On such a server the credential
// is already verified, so the handler consumes that Peer and skips the
// in-handler pass; only a server that passes no Peer falls back to the checker
// above. 0.3.0-rc.5 is the version this was verified on.
function rejectUnauthenticated(ctx, check, req) {
  if (typeof check !== 'function') {
    warn(ctx, 'no connection scope; refused an unauthenticated delete request')
    return 401
  }
  try {
    const rejection = check(req)
    return rejection === 401 || rejection === 403 || rejection === 503 ? rejection : undefined
  } catch (error) {
    warn(ctx, `connection trust check failed (${String(error?.message ?? error)}); refused the delete request`)
    return 403
  }
}

// --- plugin -----------------------------------------------------------------

function apply(ctx, config) {
  // Row config (read defensively, since no Config schema is exported): setting
  // `deleteSubagents: false` makes the default delete leave subagent sessions
  // on disk. An explicit per-call argument still wins.
  const cascadeByDefault = config?.deleteSubagents !== false

  // One-time migration for deletions that predate tombstones. Off the activation
  // path: the scan runs once the plugin is live, writes only tombstones, and
  // records completion so later starts skip it.
  if (config?.backfillOnStart !== false) {
    const timer = setTimeout(() => {
      void runBackfillOnce(ctx).catch((error) => warn(ctx, `catalog backfill failed: ${String(error?.message ?? error)}`))
    }, BACKFILL_DELAY_MS)
    if (typeof timer.unref === 'function') timer.unref()
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => { clearTimeout(timer) }, 'session-delete: catalog backfill timer')
    }
  }

  // Request authentication checker. Outer scope injects `connection` so older
  // DSH versions (which lack `connection:authentication`) can still run
  // `requestRejection()`. Newer versions with `admit()` require the inner
  // `connection:authentication` scope; without it the route stays fail-closed (401).
  let admitRequest = null
  ctx.inject(['connection'], (connCtx) => {
    let authCtx = null
    connCtx.inject(['connection:authentication'], (sub) => {
      authCtx = sub
      sub.effect(() => () => { authCtx = null }, 'session-delete: connection:authentication scope')
    })

    admitRequest = (req) => {
      const scope = authCtx ?? connCtx
      const connection = scope.get('connection')
      if (connection === undefined || connection === null) return 401
      if (typeof connection.admit === 'function') {
        if (!authCtx) return 401
        return connection.admit({
          headers: req.headers,
          method: req.method,
          socket: req.socket,
          url: req.url,
        })?.rejection
      }
      if (typeof connection.requestRejection === 'function') {
        return connection.requestRejection({ headers: req.headers })
      }
      return 401
    }
    connCtx.effect(() => () => { admitRequest = null }, 'session-delete: connection scope')
  })

  // One registration path, not two. `ctx.inject` runs its callback immediately
  // when the service already exists and again if it is ever replaced, and it
  // hands back the child context that owns the service — so the route's
  // lifetime follows the web surface instead of outliving a replaced one.
  ctx.inject(['webServer'], (sub) => {
    const webServer = sub.webServer
    sub.effect(() => webServer.register({
      kind: 'exact',
      path: ROUTE_PATH,
      // `required` is DSH 0.3's default policy for a named route, so declaring it
      // changes no decision — it states the contract, and an older WebServer
      // ignores a route field it does not know. Those older servers also pass no
      // Peer, which is why the fallback below stays.
      auth: 'required',
      handler: async (req, res, peer) => {
        const rejection = peer === undefined ? rejectUnauthenticated(ctx, admitRequest, req) : undefined
        if (rejection !== undefined) {
          sendJson(res, rejection, { ok: false, error: `unauthenticated request (${rejection})` })
          return
        }
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        let args = {}
        try {
          const body = await readBody(req)
          if (body) args = JSON.parse(body)
        } catch {
          sendJson(res, 400, { ok: false, error: 'bad json body' })
          return
        }
        const sessionId = typeof args?.sessionId === 'string' ? args.sessionId.trim() : ''
        if (!sessionId) {
          sendJson(res, 400, { ok: false, error: 'sessionId required' })
          return
        }
        // `keepSubagents: true` deletes only this session and leaves the
        // subagent sessions it owns on disk (they become orphaned rows).
        const keepDescendants = args?.keepSubagents === true ? true : !cascadeByDefault
        // The dialog deletes the session the user is looking at, so the tool's
        // calling-session refusal must NOT apply here: the Host does the work
        // and the client repairs its own view.
        try {
          const report = await deleteSessionCore(ctx, sessionId, { config, keepDescendants })
          sendJson(res, 200, { ok: true, ...report })
        } catch (error) {
          const status = error instanceof DeleteError && error.status ? error.status : 500
          warn(ctx, `delete failed for ${sessionId}: ${String(error?.message ?? error)}`)
          sendJson(res, status, { ok: false, error: String(error?.message ?? error) })
        }
      },
    }), 'session-delete: delete route')
  })

  // The agent tool is the second caller of the same operation; it registers
  // unconditionally so the plugin is useful in a headless profile too.
  ctx.tools.register({
    name: TOOL_NAME,
    description: [
      'Permanently delete one session: stops its agent if running, then removes its log directory,',
      'projection-cache row and workspace accounting. Pass discover: true with no other arguments to',
      'list the sessions this profile knows instead. Never touches sessions forked from it. By default',
      'the SUBAGENT sessions it owns are deleted too, deepest-first (keepSubagents: true keeps them).',
      'There is no undo, so pass an exact sessionId; title is only a fallback and is refused unless',
      'unique. discoverTree shows one session\'s subagent tree. The session this call runs in is',
      'refused — delete that one from its row menu in the UI.',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: {
          type: 'string',
          description: 'The session id to delete (the `session-<uuid>` form shown by the session list, or its raw uuid). Preferred over title.',
        },
        title: {
          type: 'string',
          description: 'Session title, used only when sessionId is unknown. Refused unless it resolves to exactly one session.',
        },
        discover: {
          type: 'boolean',
          description: 'List the sessions this profile knows (id, title, running, and whether it is the session you are running in) and delete nothing. Pass this alone — with no sessionId, no title, no discoverTree. Defaults to false.',
        },
        discoverTree: {
          type: 'string',
          description: 'Session id: show ONLY the subagent tree that one session owns (id, depth, parent, and which one you are running in) and delete nothing. Not needed before deleting — a delete cascades on its own and its result reports what was removed. Use it only when the caller asks what a cascade would remove.',
        },
        keepSubagents: {
          type: 'boolean',
          description: 'Delete only this session and leave the SUBAGENT sessions it owns on disk. Defaults to false (its subagent sessions are deleted too, deepest-first). Sessions forked from this one are never subagents and are never deleted by a cascade.',
        },
      },
    },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: String(value) }]
      },
    },
    async execute(args, exec) {
      const callerId = callingSessionId(ctx)

      // Tree discovery: mechanical, read-only. It calls the SAME
      // `collectDescendants` the cascade calls — one source (the subagent
      // catalog), so the preview and the delete can never disagree.
      const treeRoot = typeof args?.discoverTree === 'string' ? args.discoverTree.trim() : ''
      if (treeRoot.length > 0) {
        if (!SESSION_ID_RE.test(treeRoot)) throw new TypeError(`invalid arguments: "discoverTree" must be a session id, got ${JSON.stringify(treeRoot)}`)
        const found = await collectDescendants(ctx, treeRoot, exec?.signal)
        const knownList = await listSessions(ctx)
        const known = new Set(knownList.map((entry) => entry.sessionId))
        const lines = [`tree root: ${treeRoot}${known.has(treeRoot) ? '' : '  NOT known to this profile'}`]
        lines.push(`root parent (an ancestor, never deleted through this tree): ${(await resolveHeader(ctx, treeRoot))?.parentSession ?? '(none)'}`)
        if (!found.ok) {
          lines.push(`cascade unavailable: ${found.reason}`)
          lines.push('subagent sessions this session owns: unknown (the cascade would not run)')
          return lines.join('\n')
        }
        const all = [...found.list].sort((a, b) => b.depth - a.depth)
        lines.push(`subagent sessions this session owns: ${all.length}`)
        for (const entry of all) {
          lines.push(`  ${entry.sessionId === callerId ? '>' : ' '} depth ${entry.depth}  ${entry.sessionId}  (parent ${entry.parentId ?? 'unknown'})${known.has(entry.sessionId) ? '' : '  NOT known to this profile'}`)
        }
        // Fork branches name their source session in their header exactly like a
        // subagent child does, and they are NEVER part of this tree. Say so, so
        // a reader does not read a small count as "my branches are safe because
        // they are not listed" without knowing why.
        lines.push('note: branches forked from this session are NOT descendants — a cascade never deletes them.')
        for (const diagnostic of found.diagnostics) lines.push(`  ! catalog diagnostic ${diagnostic.id}: ${diagnostic.reason}`)
        return lines.join('\n')
      }

      if (args?.discover === true) {
        const sessions = await listSessions(ctx)
        if (sessions.length === 0) return 'no sessions are known to this profile'
        // The current Session is marked after the TITLE, not as a leading column:
        // the title is what a reader matches on, and a leading marker is easy to
        // misread across a table.
        const lines = sessions.map((entry) => {
          const title = entry.title ?? '(untitled)'
          return `${entry.sessionId}  running=${entry.running}  ${title}${entry.sessionId === callerId ? ' > (当前会话)' : ''}`
        })
        return lines.join('\n')
      }

      let sessionId = typeof args?.sessionId === 'string' ? args.sessionId.trim() : ''
      if (sessionId.length === 0) {
        const resolved = await resolveSessionByTitle(ctx, args?.title)
        if (resolved.sessionId === undefined) {
          const candidates = (resolved.candidates ?? []).map((entry) => `${entry.sessionId}  ${entry.title ?? '(untitled)'}${entry.sessionId === callerId ? ' > (当前会话)' : ''}`).join('\n')
          return [`delete failed: ${resolved.error}`, candidates].filter((line) => line.length > 0).join('\n')
        }
        sessionId = resolved.sessionId
      }

      // Refuse to delete the session this call runs in: `tool/result` is
      // appended by the agent loop AFTER execution, so removing that log here
      // either loses the result or lets the append path recreate the file. The
      // UI path has no such contradiction, so point the caller there.
      if (callerId !== null && idsReferToSameSession(sessionId, callerId)) {
        return [
          `refused: ${sessionId} is the session THIS call is running in.`,
          '',
          'Deleting it from inside itself cannot work: this tool result has to be recorded in that very log,',
          'and the session write path would then recreate or truncate it unpredictably.',
          '',
          'To delete the session you are currently in, use that session row\'s "..." menu in the UI instead.',
        ].join('\n')
      }

      // The caller's own ancestors are never deleted through this call, but a
      // cascade must never reach the running session either.
      const keepSubagents = args?.keepSubagents === true
      if (!keepSubagents && callerId !== null) {
        // The catalog is the only source, exactly as in the cascade itself, so
        // the guard covers the same set the delete will walk. A fork branch is
        // never in it and therefore never blocks a delete.
        const found = await collectDescendants(ctx, sessionId, exec?.signal)
        const reached = found.ok ? found.list.map((entry) => entry.sessionId) : []
        if (reached.some((id) => idsReferToSameSession(id, callerId))) {
          return [
            `refused: ${sessionId} owns the session THIS call is running in (${callerId}).`,
            '',
            'A cascade would delete the log this tool result must be written into.',
            'Delete that subagent session from its own row menu first, or pass keepSubagents to delete only this session.',
          ].join('\n')
        }
      }

      try {
        const report = await deleteSessionCore(ctx, sessionId, { config, signal: exec?.signal, keepDescendants: keepSubagents })
        const descendantLines = report.removedDescendants.length === 0
          ? [report.descendantsDiscovered
              ? 'subagent sessions removed: none (this session owns none)'
              : 'subagent sessions removed: none (the cascade could not be enumerated, see below)']
          : [`subagent sessions removed: ${report.removedDescendants.length}`, ...report.removedDescendants.map((entry) => `  - depth ${entry.depth}: ${entry.sessionId}${entry.stopped ? ' (was running, stopped)' : ''}`)]
        return [
          `deleted session ${report.sessionId}`,
          `was live at delete time: ${report.wasLive}`,
          `agent stopped: ${report.stopped}`,
          `live session released: ${report.sessionDetached}`,
          `live agent unregistered: ${report.agentDetached}`,
          // NOT a failure when false: `sessions.flush` returns "did at least one
          // durability listener participate", so false means this composition
          // registered none — not that the checkpoint failed.
          `durability checkpoint participated: ${report.flushed}`,
          `log directory removed: ${report.dirRemoved}`,
          `projection row removed: ${report.projectionRemoved} (cache documents: ${report.cacheFilesRemoved})`,
          `workspace accounting removed: ${report.workspaceRemoved}`,
          `archive membership removed: ${report.archiveRemoved}`,
          `pin membership removed: ${report.pinRemoved}`,
          ...descendantLines,
          ...(report.degraded.length === 0
            ? []
            : [
                '',
                `INCOMPLETE: ${report.degraded.length} cleanup step(s) could not run — the log is gone, but the`,
                'accounting below may still name this session:',
                ...report.degraded.map((entry) => `  - ${entry.step}: ${entry.detail}`),
              ]),
        ].join('\n')
      } catch (error) {
        if (error instanceof DeleteError && error.status === 400) throw error
        return `delete failed: ${String(error?.message ?? error)}`
      }
    },
  })

  // --- online catalog filter --------------------------------------------------
  // Hide tombstoned children from the parent's `subagentCatalog` projection by
  // wrapping its wire view at runtime. This replaces the old file patch: it
  // survives DSH upgrades, never touches a session log, and re-reads the
  // tombstone file whenever it changes. A composition that exposes no such
  // projection logs a warning and keeps the old behavior (rows may reappear).
  let catalogFilterDisposed = false
  let catalogFilterInstalled = false
  let catalogFilterWarned = false
  const tryInstallCatalogFilter = () => {
    if (catalogFilterDisposed || catalogFilterInstalled) return catalogFilterInstalled
    if (installCatalogFilter(ctx.get('sessionProjections'))) {
      catalogFilterInstalled = true
      return true
    }
    return false
  }
  tryInstallCatalogFilter()
  if (typeof ctx.inject === 'function') {
    ctx.inject(['sessionProjections'], () => {
      if (catalogFilterDisposed) return
      // Always re-run install (it is idempotent via __sessionDeleteFiltered):
      // the service may have been replaced and its new wire.view is unfiltered.
      if (installCatalogFilter(ctx.get('sessionProjections'))) catalogFilterInstalled = true
    })
  }
  if (typeof ctx.on === 'function') {
    ctx.effect(() => ctx.on('session/created', () => {
      if (!tryInstallCatalogFilter() && !catalogFilterWarned) {
        catalogFilterWarned = true
        warn(ctx, 'subagentCatalog projection is not reachable; tombstoned children may reappear in the parent catalog')
      }
    }), 'session-delete: catalog filter on session created')
    ctx.effect(() => ctx.on('session/event', () => { tryInstallCatalogFilter() }),
      'session-delete: catalog filter on session event')
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => { catalogFilterDisposed = true }, 'session-delete: catalog filter lifecycle')
  }

  if (config?.offlineNeutralize !== false) {
  // --- offline neutralization (event-driven) ---------------------------------
  // Tombstones hide deleted children at read time; this clears the catalog
  // facts from the parent log itself, so an uninstalled or failed plugin no
  // longer brings them back. Only catalog event lines change; the parent's
  // header and every other line stay byte-identical. Only non-live parents
  // whose write lock is free are rewritten; everything else stays pending and
  // is retried on the next Session event (never on a clock).
  const offlineLog = (message) => {
    try { ctx.logger?.info?.(`session-delete: ${message}`) } catch { /* logging must not throw */ }
  }
  const pendingParents = new Set()
  const runOffline = async (only) => {
    const out = await runOfflineNeutralize(ctx, { only, log: offlineLog })
    // Keep only parents that are still live/locked; every other outcome
    // (done, gone, too large, unreadable, no persistence) converges the set.
    const keep = new Set()
    for (const result of out.results) {
      if (result.skipped === 'live' || String(result.skipped ?? '').startsWith('locked')) keep.add(result.id)
    }
    if (only) {
      for (const id of [...pendingParents]) {
        if ([...only].some((candidate) => coreSessionId(candidate) === coreSessionId(id))) pendingParents.delete(id)
      }
    } else {
      pendingParents.clear()
    }
    for (const id of keep) pendingParents.add(id)
    return out
  }
  let offlineScheduled = false
  const scheduleOffline = () => {
    if (offlineScheduled) return
    offlineScheduled = true
    queueMicrotask(() => {
      offlineScheduled = false
      const only = pendingParents.size > 0 ? new Set(pendingParents) : undefined
      void runOffline(only).catch((error) => warn(ctx, `offline neutralize failed: ${String(error?.message ?? error)}`))
    })
  }
  // Activation is the startup condition; no delay is involved.
  scheduleOffline()
  if (typeof ctx.on === 'function') {
    ctx.effect(() => ctx.on('session/disposed', (session) => {
      const id = session?.id
      if (typeof id !== 'string') return
      // The Session just left the store: its write handle is closing now.
      pendingParents.add(id)
      scheduleOffline()
    }), 'session-delete: offline neutralize on dispose')
    ctx.effect(() => ctx.on('session/created', () => {
      if (pendingParents.size > 0) scheduleOffline()
    }), 'session-delete: offline neutralize on create')
    ctx.effect(() => ctx.on('agent/disposed', () => {
      if (pendingParents.size > 0) scheduleOffline()
    }), 'session-delete: offline neutralize on agent dispose')
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      // Best effort on shutdown: the process may exit before it settles.
      if (pendingParents.size > 0) {
        void runOffline(new Set(pendingParents)).catch(() => { /* shutting down */ })
      }
    }, 'session-delete: offline neutralize shutdown')
  }
  }
}

export { apply, inject, name }
