#!/usr/bin/env node
// patch-dsh-subagent-catalog.mjs — make the DSH subagent catalog wire view omit
// permanently deleted children (tombstones written by this plugin).
//
// Why a runtime patch: a parent's `subagent/catalog` facts live in its own
// append-only Session log, and DSH has no removal event for them. Deleting a
// child's files leaves the fact behind, so the parent keeps listing it. The
// catalog projection's `wire.view` is the single choke point every reader goes
// through (live getProjections, cache reads, publishView push frames, list
// summary hints, and ctx.subagents.listChildren), so the omission belongs there.
//
//   node scripts/patch-dsh-subagent-catalog.mjs --app-root <DSH app dir>
//   node scripts/patch-dsh-subagent-catalog.mjs --check   --app-root <dir>
//   node scripts/patch-dsh-subagent-catalog.mjs --revert  --app-root <dir>
//
// The patch is idempotent, keeps a `.ghostfix.bak` of the pre-patch bytes and
// refuses to write when an anchor no longer matches exactly once. Restart DSH
// after applying or reverting; a running process keeps the old module loaded.
import fs from 'node:fs'
import path from 'node:path'

const MARK = '// >>> session-delete ghost fix'
const END_MARK = '// <<< session-delete ghost fix'

const OLD_IMPORT = 'import { accessSync, constants, statSync } from "node:fs";'
const NEW_IMPORT = 'import { accessSync, constants, readFileSync, statSync } from "node:fs";'

const OLD_FN = [
  'function subagentCatalogEntries(state) {',
  '\tconst entries = [];',
  '\tfor (const data of iterateChunkedList(state.head)) {',
  '\t\tconst { version: _version, childId, childCreatedAt, ...descriptor } = data;',
  '\t\tentries.push({',
  '\t\t\tid: childId,',
  '\t\t\tcreatedAt: childCreatedAt,',
  '\t\t\t...descriptor',
  '\t\t});',
  '\t}',
  '\treturn entries;',
  '}',
].join('\n')

const NEW_FN = [
  MARK,
  '// Tombstones are recorded by the session-delete plugin after every clean purge:',
  '// <DSH_HOME>/storages/session-delete/deleted-sessions.json. Omission sits in',
  '// wire.view so append-only parent logs stay untouched and valid for readers that',
  '// know nothing about this plugin.',
  'const DELETED_SESSIONS_FILE = resolve(process.env.DSH_HOME || resolve(process.env.USERPROFILE || process.env.HOME || ".", ".dsh"), "storages", "session-delete", "deleted-sessions.json");',
  'const DELETED_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;',
  'let deletedSessionsCache = { key: null, ids: /* @__PURE__ */ new Set() };',
  'function deletedSessionIds() {',
  '\ttry {',
  '\t\tconst stat = statSync(DELETED_SESSIONS_FILE);',
  '\t\tconst key = stat.mtimeMs + ":" + stat.size;',
  '\t\tif (deletedSessionsCache.key === key) return deletedSessionsCache.ids;',
  '\t\tconst parsed = JSON.parse(readFileSync(DELETED_SESSIONS_FILE, "utf8"));',
  '\t\tconst list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.removed) ? parsed.removed : [];',
  '\t\tconst ids = /* @__PURE__ */ new Set();',
  '\t\tfor (const raw of list) {',
  '\t\t\tif (typeof raw !== "string") continue;',
  '\t\t\tconst core = raw.trim().replace(/^session-/, "").toLowerCase();',
  '\t\t\tif (DELETED_SESSION_ID_RE.test(core)) ids.add(core);',
  '\t\t}',
  '\t\tdeletedSessionsCache = { key, ids };',
  '\t\treturn ids;',
  '\t} catch {',
  '\t\tdeletedSessionsCache = { key: null, ids: /* @__PURE__ */ new Set() };',
  '\t\treturn deletedSessionsCache.ids;',
  '\t}',
  '}',
  'function dropDeletedCatalogEntries(entries) {',
  '\tconst gone = deletedSessionIds();',
  '\tif (gone.size === 0) return entries;',
  '\treturn entries.filter((entry) => !gone.has(String(entry.id).replace(/^session-/, "").toLowerCase()));',
  '}',
  END_MARK,
  'function subagentCatalogEntries(state) {',
  '\tconst entries = [];',
  '\tfor (const data of iterateChunkedList(state.head)) {',
  '\t\tconst { version: _version, childId, childCreatedAt, ...descriptor } = data;',
  '\t\tentries.push({',
  '\t\t\tid: childId,',
  '\t\t\tcreatedAt: childCreatedAt,',
  '\t\t\t...descriptor',
  '\t\t});',
  '\t}',
  '\treturn dropDeletedCatalogEntries(entries);',
  '}',
].join('\n')

const args = process.argv.slice(2)
const mode = args.includes('--check') ? 'check' : args.includes('--revert') ? 'revert' : 'apply'
const rootIndex = args.indexOf('--app-root')
const appRoot = process.env.DSH_APP_ROOT || (rootIndex >= 0 ? args[rootIndex + 1] : undefined)

if (!appRoot) {
  console.error('missing --app-root <DSH app directory> (or DSH_APP_ROOT); it must contain node_modules/@deepseek-ai/dsh-subagent')
  process.exit(2)
}

const file = path.join(appRoot, 'node_modules', '@deepseek-ai', 'dsh-subagent', 'lib', 'index.js')
const backup = file + '.ghostfix.bak'
const source = fs.readFileSync(file, 'utf8')
const patched = source.includes(MARK)

if (mode === 'check') {
  console.log(JSON.stringify({ file, patched, backup: fs.existsSync(backup) }, null, 2))
  process.exit(0)
}
if (mode === 'revert') {
  if (!fs.existsSync(backup)) {
    console.error('nothing to revert: no backup at ' + backup)
    process.exit(1)
  }
  fs.copyFileSync(backup, file)
  fs.rmSync(backup)
  console.log('reverted ' + file)
  process.exit(0)
}
if (patched) {
  console.log('already patched: ' + file)
  process.exit(0)
}
for (const [label, needle] of [['import', OLD_IMPORT], ['subagentCatalogEntries', OLD_FN]]) {
  const count = source.split(needle).length - 1
  if (count !== 1) {
    console.error('anchor "' + label + '" matched ' + count + ' times; refusing to patch ' + file)
    process.exit(1)
  }
}
const next = source.replace(OLD_IMPORT, NEW_IMPORT).replace(OLD_FN, NEW_FN)
fs.copyFileSync(file, backup)
const temp = file + '.' + process.pid + '.tmp'
fs.writeFileSync(temp, next, 'utf8')
fs.renameSync(temp, file)
console.log('patched ' + file + ' (backup: ' + backup + ')')
