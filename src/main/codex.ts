import { execFile } from 'node:child_process'
import { createReadStream, existsSync, promises as fs, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, win32 } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createZstdDecompress } from 'node:zlib'
import type { AgentDetail, AgentRun, ImageData, McpUse, ProjectSummary, SessionDetail, SessionSummary, SessionVersion, Turn } from '../shared/types'
import { projectKeyOf, readLines, TEMP_PATTERNS } from './sessions'

export const CODEX_HOME = process.env.CODEX_HOME || join(homedir(), '.codex')
/** Codex Desktop's own state: projects, thread assignments and per-thread UI entries keyed by thread id */
export const CODEX_GLOBAL_STATE = join(CODEX_HOME, '.codex-global-state.json')
export const CODEX_GLOBAL_STATE_DB = join(CODEX_HOME, '.codex-global-state.sqlite')

const KEY_PREFIX = 'codex:'
export const isCodexKey = (key: string): boolean => key.startsWith(KEY_PREFIX)
const PROJECTLESS_KEY = KEY_PREFIX + 'projectless'

/** Codex databases carry a schema number in their file name (`state_5.sqlite`); the highest one is current. */
function codexDb(prefix: 'state' | 'thread_history'): string | null {
  let names: string[]
  try {
    names = readdirSync(CODEX_HOME)
  } catch {
    return null
  }
  const pattern = new RegExp(`^${prefix}_(\\d+)\\.sqlite$`)
  const dbs = names
    .map((n) => pattern.exec(n))
    .filter((m): m is RegExpExecArray => !!m)
    .sort((a, b) => Number(b[1]) - Number(a[1]))
  return dbs.length ? join(CODEX_HOME, dbs[0][0]) : null
}

/** Codex records some working folders with the `\\?\` long-path prefix; compare and show them without it. */
export function plainPath(path: string): string {
  return path.startsWith('\\\\?\\UNC\\') ? '\\\\' + path.slice(8) : path.startsWith('\\\\?\\') ? path.slice(4) : path
}

/**
 * Codex Desktop sends attachments ahead of the prompt as "# Files mentioned by the user: … ## My request for
 * Codex:" (older versions: "## My request:"); only the request is the prompt.
 */
export function codexRequest(text: string): string {
  const marker = /^## My request[^:\n]*:[ \t]*/m.exec(text)
  return text.trimStart().startsWith('# Files mentioned by the user') && marker ? text.slice(marker.index + marker[0].length).trim() : text
}

let packagedCli: Promise<string | null> | null = null

/**
 * The CLI inside the installed Desktop package (`<package>\app\resources\codex.exe`), which matches the schema of
 * the databases Desktop writes. The package folder cannot be listed, so Windows is asked where it is.
 */
function packagedCodexCli(): Promise<string | null> {
  packagedCli ??= new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '(Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version | Select-Object -Last 1).InstallLocation'],
      { windowsHide: true, timeout: 30_000 },
      (error, stdout) => {
        const dir = error ? '' : String(stdout).trim()
        const cli = dir && isAbsolute(dir) ? join(dir, 'app', 'resources', 'codex.exe') : ''
        resolve(cli && existsSync(cli) ? cli : null)
      },
    )
  })
  return packagedCli
}

/** The CLI to run `app-server` with: Desktop's own, else the copy under %LOCALAPPDATA%, else `codex` on PATH. */
export async function codexCli(): Promise<string> {
  return (await packagedCodexCli()) ?? codexExecutable()
}

/** Older Desktop versions installed a CLI under %LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\; old hash folders may be empty. */
export function codexExecutable(): string {
  const bin = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'OpenAI', 'Codex', 'bin')
  try {
    const found = readdirSync(bin)
      .map((d) => join(bin, d, 'codex.exe'))
      .filter((p) => existsSync(p))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
    if (found.length) return found[0]
  } catch {
    /* no Desktop install */
  }
  return 'codex'
}

export interface CodexThread {
  id: string
  rolloutPath: string
  /** Epoch ms */
  created: number
  updated: number
  source: string
  cwd: string
  title: string
  archived: boolean
}

interface GlobalState {
  'local-projects'?: Record<string, { id?: string; name?: string; rootPaths?: string[] }>
  'thread-project-assignments'?: Record<string, { projectId?: string; projectKind?: string }>
  'projectless-thread-ids'?: string[]
  'thread-projectless-output-directories'?: Record<string, string>
  'electron-persisted-atom-state'?: Record<string, unknown>
}

const OWNER_VALUE = /^electron-owner-value:(.+):[0-9a-f]{64}$/
const OWNER_ATOMS = /^electron-owner-atoms:[0-9a-f]{64}$/
const ATOMS = 'electron-persisted-atom-state'

/**
 * Desktop keeps some of its state per signed-in owner: `electron-owner-value:<name>:<owner hash>` holds what older
 * versions kept as `<name>`, and `electron-owner-atoms:<owner hash>` holds atoms next to the shared
 * `electron-persisted-atom-state`. Returns the state with every owner's entries merged into the plain names, so
 * readers see one layout; the owner-scoped keys stay as they are.
 */
export function mergeOwnerState(raw: Record<string, unknown>): GlobalState {
  const out: Record<string, unknown> = { ...raw }
  const merge = (name: string, value: unknown): void => {
    const prev = out[name]
    if (Array.isArray(value)) out[name] = [...new Set([...(Array.isArray(prev) ? prev : []), ...value])]
    else if (value && typeof value === 'object') out[name] = { ...(prev && typeof prev === 'object' && !Array.isArray(prev) ? prev : {}), ...value }
    else if (prev === undefined) out[name] = value
  }
  for (const [k, v] of Object.entries(raw)) {
    if (OWNER_ATOMS.test(k)) merge(ATOMS, v)
    else {
      const m = OWNER_VALUE.exec(k)
      if (m) merge(m[1], v)
    }
  }
  return out as GlobalState
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/**
 * Codex Desktop stores its global state in `.codex-global-state.sqlite` (`global` rows hold top-level keys with `{}`
 * placeholders for the atom maps, `atom` holds `electron-persisted-atom-state`, and `electron-owner-atoms:<owner hash>`
 * holds per-owner atoms). Returns `null` when the database is absent so installations with `.codex-global-state.json`
 * alone still work.
 */
function readGlobalStateSqlite(strict = false): Record<string, unknown> | null {
  if (!existsSync(CODEX_GLOBAL_STATE_DB)) return null
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(CODEX_GLOBAL_STATE_DB, { readOnly: true })
    const raw: Record<string, unknown> = {}
    const rows = db.prepare('SELECT scope, key, value FROM settings').all() as { scope: string; key: string; value: string }[]
    for (const { scope, key, value } of rows) {
      const parsed: unknown = JSON.parse(value)
      if (scope === 'global') {
        if ((key === ATOMS || OWNER_ATOMS.test(key)) && isPlainObject(raw[key]) && isPlainObject(parsed)) {
          raw[key] = { ...parsed, ...raw[key] }
        } else {
          raw[key] = parsed
        }
      } else {
        const bucket = scope === 'atom' ? ATOMS : scope
        raw[bucket] = { ...(isPlainObject(raw[bucket]) ? raw[bucket] : {}), [key]: parsed }
      }
    }
    return raw
  } catch (e) {
    if (strict) throw e
    return {}
  } finally {
    db?.close()
  }
}

export async function readGlobalState(strict = false): Promise<GlobalState> {
  const sqlite = readGlobalStateSqlite(strict)
  if (sqlite !== null) return mergeOwnerState(sqlite)
  try {
    return mergeOwnerState(JSON.parse(await fs.readFile(CODEX_GLOBAL_STATE, 'utf8')))
  } catch (e) {
    if (strict && (e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    return {}
  }
}

function openDb(prefix: 'state' | 'thread_history' = 'state'): DatabaseSync | null {
  const path = codexDb(prefix)
  if (!path) return null
  try {
    return new DatabaseSync(path, { readOnly: true })
  } catch {
    return null
  }
}

const THREAD_COLUMNS = 'id, rollout_path, created_at, updated_at, source, cwd, title, first_user_message, archived'

interface ThreadRow {
  id: string
  rollout_path: string
  created_at: number
  updated_at: number
  source: string
  cwd: string
  title: string | null
  first_user_message: string | null
  archived: number
}

function rowToThread(r: ThreadRow): CodexThread {
  return {
    id: r.id,
    rolloutPath: r.rollout_path ?? '',
    created: r.created_at * 1000,
    updated: r.updated_at * 1000,
    source: r.source,
    cwd: plainPath(r.cwd ?? ''),
    title: codexRequest(r.title || r.first_user_message || '').split('\n')[0].trim().slice(0, 120),
    archived: !!r.archived,
  }
}

/** Top-level threads; subagent threads carry a JSON `source` and are listed with their parent. */
function readThreads(db: DatabaseSync): CodexThread[] {
  const rows = db.prepare(`SELECT ${THREAD_COLUMNS} FROM threads WHERE source NOT LIKE '{%'`).all() as unknown as ThreadRow[]
  return rows.map(rowToThread)
}

/** Every subagent thread below the given threads, at any depth. */
export function codexDescendants(ids: string[]): CodexThread[] {
  const db = openDb()
  if (!db) return []
  try {
    const out: CodexThread[] = []
    const seen = new Set(ids)
    let frontier = ids
    const edges = db.prepare('SELECT child_thread_id FROM thread_spawn_edges WHERE parent_thread_id = ?')
    const row = db.prepare(`SELECT ${THREAD_COLUMNS} FROM threads WHERE id = ?`)
    while (frontier.length) {
      const next: string[] = []
      for (const id of frontier) {
        for (const { child_thread_id: child } of edges.all(id) as { child_thread_id: string }[]) {
          if (seen.has(child)) continue
          seen.add(child)
          next.push(child)
          const r = row.get(child) as ThreadRow | undefined
          if (r) out.push(rowToThread(r))
        }
      }
      frontier = next
    }
    return out
  } finally {
    db.close()
  }
}

/** Ids of every indexed thread; null when the index cannot be read. */
export function codexIndexedIds(): Set<string> | null {
  const db = openDb()
  if (!db) return null
  try {
    return new Set((db.prepare('SELECT id FROM threads').all() as { id: string }[]).map((r) => r.id))
  } catch {
    return null
  } finally {
    db.close()
  }
}

export function codexThread(id: string): CodexThread | null {
  const db = openDb()
  if (!db) return null
  try {
    const r = db.prepare(`SELECT ${THREAD_COLUMNS} FROM threads WHERE id = ?`).get(id) as ThreadRow | undefined
    return r ? rowToThread(r) : null
  } finally {
    db.close()
  }
}

/**
 * The id a rollout file's rows are projected under: the second id in `rollout-<time>-<thread>_<history>.jsonl`,
 * else the thread id.
 */
function historyIdOf(threadId: string, rolloutPath: string): string {
  const m = ROLLOUT_FILE.exec(basename(plainPath(rolloutPath)))
  return m && m[1] === threadId && m[2] ? m[2] : threadId
}

interface RolloutMeta {
  /** History this file continues: the id its rows are projected under, and the first ordinal that is not part of it */
  base: { id: string; end: number } | null
  /** Thread a review thread was started for */
  parent: string | null
}

/** `session_meta` of rollout files; their first line does not change once written. */
const rolloutMetas = new Map<string, RolloutMeta>()

/**
 * Where a rollout file continues from. Editing a prompt, rolling back or resuming starts a new rollout file whose
 * first line (`session_meta`) names the history it branches off: `history_base.thread_id` is the id that history
 * is projected under, and only its rows before `end_ordinal_exclusive` belong to this branch. Older files are
 * zstd-compressed; only the first line is decompressed.
 */
async function historyBase(path: string): Promise<{ id: string; end: number } | null> {
  return (await rolloutMeta(path)).base
}

async function rolloutMeta(path: string): Promise<RolloutMeta> {
  const cached = rolloutMetas.get(path)
  if (cached !== undefined) return cached
  const line = await new Promise<string | null>((resolve) => {
    const file = createReadStream(path)
    const stream = path.endsWith('.zst') ? file.pipe(createZstdDecompress()) : file
    const chunks: Buffer[] = []
    let size = 0
    const finish = (value: string | null): void => {
      file.destroy()
      if (stream !== file) stream.destroy()
      resolve(value)
    }
    stream.on('data', (chunk: Buffer) => {
      const nl = chunk.indexOf(0x0a)
      chunks.push(nl < 0 ? chunk : chunk.subarray(0, nl))
      size += chunk.length
      if (nl >= 0) finish(Buffer.concat(chunks).toString('utf8'))
      else if (size > 16 * 1024 * 1024) finish(null)
    })
    stream.on('end', () => finish(Buffer.concat(chunks).toString('utf8')))
    stream.on('error', () => finish(null))
    file.on('error', () => finish(null))
  })
  const meta: RolloutMeta = { base: null, parent: null }
  try {
    const payload = (
      JSON.parse(line ?? '') as { payload?: { parent_thread_id?: unknown; history_base?: { thread_id?: unknown; end_ordinal_exclusive?: unknown } } }
    ).payload
    const b = payload?.history_base
    if (b && typeof b.thread_id === 'string' && typeof b.end_ordinal_exclusive === 'number') meta.base = { id: b.thread_id, end: b.end_ordinal_exclusive }
    if (typeof payload?.parent_thread_id === 'string') meta.parent = payload.parent_thread_id
  } catch {
    /* unreadable first line: treated as the start of the history */
  }
  if (line !== null) rolloutMetas.set(path, meta)
  return meta
}

/**
 * A thread's rollout file as it is on disk now. Codex compresses older files, which adds `.zst` to the path the
 * index recorded.
 */
async function rolloutFileOf(thread: Pick<CodexThread, 'id' | 'rolloutPath'>, files: RolloutFile[]): Promise<string | null> {
  const recorded = thread.rolloutPath ? plainPath(thread.rolloutPath) : ''
  if (recorded && existsSync(recorded)) return recorded
  if (recorded && existsSync(recorded + '.zst')) return recorded + '.zst'
  const history = recorded ? historyIdOf(thread.id, recorded) : thread.id
  return files.find((f) => f.id === thread.id && (f.other ?? f.id) === history)?.path ?? null
}

/**
 * Projection ids and ordinal bounds that make up a thread's current history, oldest first. The thread's rollout
 * path names the newest branch; each branch's `history_base` leads to the one before, which belongs to another
 * thread when this one is a fork. A branch without `history_base` holds the whole history. A branch whose file is
 * gone still contributes its projected rows, but the chain ends there.
 */
async function historySegments(thread: Pick<CodexThread, 'id' | 'rolloutPath'>): Promise<{ id: string; before: number }[]> {
  const segments: { id: string; before: number }[] = []
  let id = thread.rolloutPath ? historyIdOf(thread.id, thread.rolloutPath) : thread.id
  let path: string | null = thread.rolloutPath ? plainPath(thread.rolloutPath) : null
  let before = Number.MAX_SAFE_INTEGER
  let files: RolloutFile[] | null = null
  // A history id is unique across threads; a fork's base is a history of the thread it was forked from.
  const fileOf = async (historyId: string): Promise<string | null> => {
    files ??= await codexRolloutFiles()
    const named = (f: RolloutFile) => (f.other ?? f.id) === historyId
    return (files.find((f) => f.id === thread.id && named(f)) ?? files.find(named))?.path ?? null
  }
  const seen = new Set<string>()
  while (!seen.has(id)) {
    seen.add(id)
    segments.unshift({ id, before })
    if (!path || !existsSync(path)) path = await fileOf(id)
    const base = path ? await historyBase(path) : null
    if (!base) break
    before = Math.min(before, base.end)
    id = base.id
    path = await fileOf(id)
  }
  return segments
}

/** A thread's history rows in order, across the rollout branches that make up its current history. */
async function historyRows<T>(thread: Pick<CodexThread, 'id' | 'rolloutPath'>, columns: string, where = ''): Promise<T[] | null> {
  const segments = await historySegments(thread)
  const db = openDb('thread_history')
  if (!db) return null
  try {
    const query = db.prepare(`SELECT ${columns} FROM thread_items WHERE thread_id = ? AND rollout_ordinal < ? ${where} ORDER BY rollout_ordinal`)
    return segments.flatMap((s) => query.all(s.id, s.before) as unknown as T[])
  } catch {
    return null
  } finally {
    db.close()
  }
}

/** Under a root path, compared case-insensitively as Windows paths are. */
function within(path: string, root: string): boolean {
  const p = projectKeyOf(win32.normalize(plainPath(path)))
  const r = projectKeyOf(win32.normalize(plainPath(root)))
  return p === r || p.startsWith(r + '\\')
}

function deepestProjectForCwd<T extends { rootPaths?: string[] }>(projects: T[], cwd: string): T | undefined {
  let best: T | undefined
  let bestLen = -1
  for (const p of projects) {
    for (const r of p.rootPaths ?? []) {
      if (!within(cwd, r)) continue
      const len = projectKeyOf(win32.normalize(plainPath(r))).length
      if (len > bestLen) {
        bestLen = len
        best = p
      }
    }
  }
  return best
}

/**
 * Threads grouped like Codex Desktop's sidebar: by explicit Desktop assignment, then explicit projectless
 * membership, then the deepest configured project root holding their working directory, else by working directory.
 */
export async function scanCodex(): Promise<ProjectSummary[]> {
  const db = openDb()
  if (!db) return []
  let threads: CodexThread[]
  try {
    threads = readThreads(db)
  } catch {
    return []
  } finally {
    db.close()
  }
  const state = await readGlobalState()
  const names = await threadNames()
  const projects = Object.values(state['local-projects'] ?? {}).filter((p) => p.id && p.rootPaths?.length)
  const assignments = state['thread-project-assignments'] ?? {}
  const projectless = new Set(state['projectless-thread-ids'] ?? [])

  const groups = new Map<string, { path: string; name: string; projectless?: boolean; sessions: SessionSummary[] }>()
  for (const t of threads) {
    const assigned = projects.find((p) => p.id === assignments[t.id]?.projectId)
    const isProjectless = !assigned && projectless.has(t.id)
    const project = assigned ?? (isProjectless ? undefined : deepestProjectForCwd(projects, t.cwd))
    let key: string
    let group: { path: string; name: string; projectless?: boolean }
    if (project) {
      key = KEY_PREFIX + 'project:' + project.id
      group = { path: project.rootPaths![0], name: project.name || basename(project.rootPaths![0]) }
    } else if (isProjectless) {
      key = PROJECTLESS_KEY
      group = { path: '', name: '', projectless: true }
    } else {
      key = KEY_PREFIX + projectKeyOf(t.cwd)
      group = { path: t.cwd, name: basename(t.cwd) || t.cwd }
    }
    let g = groups.get(key)
    if (!g) groups.set(key, (g = { ...group, sessions: [] }))
    const version: SessionVersion = { id: t.id, dir: '', title: names.get(t.id) || t.title, lastActivity: t.updated, promptCount: 0 }
    g.sessions.push({
      ...version,
      projectKey: key,
      familyActivity: t.updated,
      headless: t.source === 'exec',
      versions: [version],
      archived: t.archived,
    })
  }
  const out: ProjectSummary[] = []
  for (const [key, g] of groups) {
    g.sessions.sort((a, b) => b.familyActivity - a.familyActivity)
    out.push({
      source: 'codex',
      key,
      path: g.path,
      name: g.name,
      projectless: g.projectless,
      isTemp: !g.projectless && TEMP_PATTERNS.some((p) => p.test(g.path)),
      lastActivity: g.sessions[0].familyActivity,
      memoryCount: 0,
      sessions: g.sessions,
    })
  }
  return out.sort((a, b) => b.lastActivity - a.lastActivity)
}

/** Thread names as Codex Desktop shows them (`/rename` or generated), latest entry per thread. */
async function threadNames(): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  let text = ''
  try {
    text = await fs.readFile(join(CODEX_HOME, 'session_index.jsonl'), 'utf8')
  } catch {
    return out
  }
  for (const line of text.split('\n')) {
    try {
      const r = JSON.parse(line) as { id?: string; thread_name?: string }
      if (r.id && r.thread_name) out.set(r.id, r.thread_name.trim().slice(0, 120))
    } catch {
      /* partial line */
    }
  }
  return out
}

interface ItemRow {
  turn_id: string
  item_type: string
  item_json: string
  created_at_ms: number
}

interface CodexItem {
  content?: { type?: string; text?: string; path?: string; url?: string }[]
  text?: string
  phase?: string
  server?: string
  tool?: string
  status?: string
  agentThreadId?: string
}

const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }
const MAX_IMAGE_BYTES = 8 * 1024 * 1024

/** A pasted image is a temporary file that may be gone; a data URL carries the image itself. */
function promptImage(c: { type?: string; path?: string; url?: string }): ImageData | null {
  try {
    if (c.type === 'localImage' && c.path && IMAGE_TYPES[extname(c.path).toLowerCase()] && statSync(c.path).size <= MAX_IMAGE_BYTES) {
      return { mediaType: IMAGE_TYPES[extname(c.path).toLowerCase()], data: readFileSync(c.path).toString('base64') }
    }
    const m = c.type === 'image' && c.url ? /^data:([^;]+);base64,(.*)$/s.exec(c.url) : null
    return m ? { mediaType: m[1], data: m[2] } : null
  } catch {
    return null
  }
}

const TOOL_ITEMS = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch'])

/** Subagent threads a thread started directly, keyed by thread id. */
function codexAgentRuns(parentId: string): Map<string, AgentRun> {
  const out = new Map<string, AgentRun>()
  const state = openDb()
  if (!state) return out
  const history = openDb('thread_history')
  try {
    const children = state
      .prepare(
        `SELECT t.id, t.source, t.model, t.rollout_path FROM thread_spawn_edges e JOIN threads t ON t.id = e.child_thread_id
         WHERE e.parent_thread_id = ?`,
      )
      .all(parentId) as { id: string; source: string; model: string | null; rollout_path: string | null }[]
    const lastTurn = history?.prepare('SELECT status FROM thread_turns WHERE thread_id = ? ORDER BY rollout_ordinal DESC LIMIT 1')
    const toolCalls = history?.prepare(
      `SELECT COUNT(*) AS n FROM thread_items WHERE thread_id = ? AND item_type IN (${[...TOOL_ITEMS].map(() => '?').join(', ')})`,
    )
    for (const c of children) {
      let spawn: { agent_path?: string | null; agent_nickname?: string | null; agent_role?: string | null } = {}
      try {
        spawn = JSON.parse(c.source)?.subagent?.thread_spawn ?? {}
      } catch {
        /* not JSON */
      }
      const last = lastTurn?.get(historyIdOf(c.id, c.rollout_path ?? '')) as { status: string } | undefined
      const calls = toolCalls?.get(c.id, ...TOOL_ITEMS) as { n: number } | undefined
      out.set(c.id, {
        id: c.id,
        description: spawn.agent_path?.split('/').pop() || spawn.agent_nickname || '',
        type: spawn.agent_role || spawn.agent_nickname || 'subagent',
        model: c.model ?? undefined,
        state: last?.status === 'completed' ? 'done' : last && last.status !== 'inProgress' ? 'stopped' : 'open',
        toolCalls: calls?.n ?? 0,
      })
    }
  } catch {
    /* schema changed: no subagents shown */
  } finally {
    state.close()
    history?.close()
  }
  return out
}

/**
 * Visible turns of a Codex thread, from Codex's own history projection (`thread_history_<n>.sqlite`): prompts,
 * and per turn the `final_answer` message with the `commentary` messages before it as steps. A turn that starts
 * without a prompt (a subagent reporting back, a queued follow-up) gets a `resume` marker.
 */
async function readCodexTurns(
  thread: CodexThread,
  images = true,
  agents?: Map<string, AgentRun>,
): Promise<{ turns: Turn[]; firstTime: number; lastTime: number } | null> {
  // Only the rows the viewer uses: command output and reasoning rows make up most of a thread's bytes.
  const rows = await historyRows<ItemRow>(
    thread,
    'turn_id, item_type, item_json, created_at_ms',
    "AND item_type IN ('userMessage', 'agentMessage', 'mcpToolCall', 'subAgentActivity', 'contextCompaction')",
  )
  if (!rows) return null
  agents ??= codexAgentRuns(thread.id)
  const turns: Turn[] = []
  let firstTime = 0
  let lastTime = 0
  let assistant: Extract<Turn, { kind: 'assistant' }> | null = null
  let messages: { text: string; final: boolean }[] = []
  let turnId: string | null = null
  let prompted = false
  const seenAgents = new Set<string>()

  const close = (): void => {
    if (assistant) {
      const finals = messages.filter((m) => m.final)
      const final = finals.length ? finals[finals.length - 1] : messages[messages.length - 1]
      assistant.text = final?.text ?? ''
      assistant.steps = messages.filter((m) => m !== final).map((m) => m.text)
    }
    assistant = null
    messages = []
  }
  const open = (ts: number): Extract<Turn, { kind: 'assistant' }> => {
    if (assistant) return assistant
    if (!prompted && turns.length) turns.push({ kind: 'resume', source: 'other', time: ts })
    prompted = true
    assistant = { kind: 'assistant', text: '', steps: [], edits: [], agents: [], mcp: [], time: ts }
    turns.push(assistant)
    return assistant
  }

  for (const row of rows) {
    let item: CodexItem
    try {
      item = JSON.parse(row.item_json) as CodexItem
    } catch {
      continue
    }
    const ts = row.created_at_ms || 0
    if (ts) {
      if (!firstTime || ts < firstTime) firstTime = ts
      if (ts > lastTime) lastTime = ts
    }
    if (row.turn_id !== turnId) {
      close()
      turnId = row.turn_id
      prompted = false
    }
    switch (row.item_type) {
      case 'userMessage': {
        close()
        const parts = item.content ?? []
        const text = codexRequest(parts.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n')).trim()
        const pics = images ? parts.map(promptImage).filter((i): i is ImageData => !!i) : []
        if (text || pics.length) turns.push({ kind: 'user', text, images: pics, time: ts })
        prompted = true
        break
      }
      case 'agentMessage': {
        if (!item.text?.trim()) break
        const turn = open(ts)
        messages.push({ text: item.text.trim(), final: item.phase === 'final_answer' })
        turn.time = ts || turn.time
        break
      }
      case 'mcpToolCall': {
        const turn = open(ts)
        const state: McpUse['state'] = item.status === 'completed' ? 'done' : item.status === 'failed' ? 'error' : 'open'
        const same = turn.mcp.find((m) => m.server === item.server && m.tool === item.tool)
        if (!same) turn.mcp.push({ server: item.server ?? '', tool: item.tool ?? '', count: 1, state })
        else {
          same.count++
          if (state === 'open' || (state === 'error' && same.state === 'done')) same.state = state
        }
        break
      }
      case 'subAgentActivity': {
        const id = item.agentThreadId
        if (!id || seenAgents.has(id)) break
        seenAgents.add(id)
        open(ts).agents.push(agents!.get(id) ?? { id: null, description: '', type: 'subagent', state: 'open', toolCalls: 0 })
        break
      }
      case 'contextCompaction':
        close()
        turns.push({ kind: 'compact', time: ts })
        break
    }
  }
  close()
  return { turns, firstTime, lastTime }
}

export async function loadCodexSession(project: ProjectSummary, family: SessionSummary): Promise<SessionDetail | null> {
  const t = codexThread(family.id)
  const read = t ? await readCodexTurns(t) : null
  if (!t || !read) return null
  return {
    source: 'codex',
    id: t.id,
    familyId: family.id,
    projectKey: project.key,
    versions: family.versions,
    path: t.cwd,
    ...read,
    firstTime: read.firstTime || t.created,
    lastTime: read.lastTime || t.updated,
  }
}

/** A subagent thread anywhere below thread `rootId`; its card comes from the thread that started it. */
export async function loadCodexAgent(rootId: string, agentId: string): Promise<AgentDetail | null> {
  const db = openDb()
  let parent: string | undefined
  try {
    const below = new Set(codexDescendants([rootId]).map((t) => t.id))
    const edge = below.has(agentId)
      ? (db?.prepare('SELECT parent_thread_id FROM thread_spawn_edges WHERE child_thread_id = ?').get(agentId) as { parent_thread_id: string } | undefined)
      : undefined
    parent = edge?.parent_thread_id
  } finally {
    db?.close()
  }
  const run = parent ? codexAgentRuns(parent).get(agentId) : undefined
  const agent = run ? codexThread(agentId) : null
  const read = agent ? await readCodexTurns(agent) : null
  return run && read ? { run, turns: read.turns } : null
}

/**
 * Newest history row per thread, from the branch its rollout path names. Search keys its cached text on this
 * rather than on the rollout file, because the text comes from the history projection, which can lag behind the
 * rollout.
 */
export function codexHistoryMarks(): Map<string, number> {
  const out = new Map<string, number>()
  const state = openDb()
  const db = openDb('thread_history')
  try {
    if (!state || !db) return out
    const marks = new Map<string, number>()
    for (const r of db.prepare('SELECT thread_id, MAX(rollout_ordinal) AS n FROM thread_items GROUP BY thread_id').all() as {
      thread_id: string
      n: number
    }[]) {
      marks.set(r.thread_id, r.n)
    }
    for (const t of state.prepare('SELECT id, rollout_path FROM threads').all() as { id: string; rollout_path: string | null }[]) {
      const mark = marks.get(historyIdOf(t.id, t.rollout_path ?? '')) ?? marks.get(t.id)
      if (mark !== undefined) out.set(t.id, mark)
    }
  } catch {
    /* schema changed */
  } finally {
    state?.close()
    db?.close()
  }
  return out
}

/**
 * Prompts and answer text of a thread, the same text the viewer shows (see readCodexTurns), for content search.
 * Only message rows are read: tool output rows make up most of the bytes, and parsing them all blocked the main
 * process for seconds.
 */
export async function codexSearchText(threadId: string): Promise<string[]> {
  const thread = codexThread(threadId)
  if (!thread) return []
  const rows = await historyRows<Pick<ItemRow, 'item_type' | 'item_json'>>(
    thread,
    'item_type, item_json',
    "AND item_type IN ('userMessage', 'agentMessage')",
  )
  const out: string[] = []
  for (const row of rows ?? []) {
    let item: CodexItem
    try {
      item = JSON.parse(row.item_json) as CodexItem
    } catch {
      continue
    }
    const text =
      row.item_type === 'userMessage'
        ? codexRequest((item.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n')).trim()
        : (item.text?.trim() ?? '')
    if (text) out.push(text)
  }
  return out
}

/**
 * Removes every trace of the given thread ids from Codex Desktop's state: object keys and list items that
 * mention one. Desktop's own markers for threads it deleted stay. Desktop keeps per-thread entries (descriptions, workspace hints, output folders, sidebar order)
 * and does not prune them for threads deleted elsewhere.
 */
export function forgetThreads(value: unknown, ids: string[], name = ''): { value: unknown; removed: number } {
  let removed = 0
  const names = (s: string) => namesThread(s, ids)
  const walk = (v: unknown, key: string): unknown => {
    if (Array.isArray(v)) {
      const kept = v.filter((x) => {
        // An object item goes when one of its own string fields names the thread; deeper mentions are pruned inside it.
        const hit =
          typeof x === 'string'
            ? names(x)
            : !!x && typeof x === 'object' && !Array.isArray(x) && Object.values(x).some((f) => typeof f === 'string' && names(f))
        if (hit) removed++
        return !hit
      })
      return kept.map((x) => walk(x, key))
    }
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {}
      const entries = Object.entries(v)
      // A binding table maps other ids to threads (client id → thread id) and is pruned by value. Anywhere else a
      // string value naming the thread stays: it may be a field of a record, or text the user wrote.
      const bindings = BINDING_TABLES.has(key)
      for (const [k, x] of entries) {
        if ((names(k) && !k.startsWith(DELETED_MARKER)) || (bindings && typeof x === 'string' && names(x))) {
          removed++
          continue
        }
        out[k] = walk(x, k)
      }
      return out
    }
    return v
  }
  return { value: walk(value, name), removed }
}

/** Desktop state entries whose values, not keys, are thread ids */
const BINDING_TABLES = new Set(['client-thread-bindings-v1'])

/**
 * Whether a string identifies one of the threads: the id itself, or a short key built around it
 * (`thread-state:<id>`). Free text that happens to quote an id (a prompt, a draft) does not.
 */
function namesThread(s: string, ids: string[]): boolean {
  return s.length <= 160 && !/\s/.test(s) && ids.some((id) => s.includes(id))
}

export interface SqliteStatePrunePlan {
  deletes: [scope: string, key: string][]
  updates: [value: string, scope: string, key: string][]
}

/** Computes row deletions and JSON updates for `.codex-global-state.sqlite` using the same rules as `forgetThreads`. */
export function planSqliteStatePrune(path: string, ids: string[]): SqliteStatePrunePlan {
  const mentions = (s: string) => namesThread(s, ids)
  const deletes: SqliteStatePrunePlan['deletes'] = []
  const updates: SqliteStatePrunePlan['updates'] = []
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const rows = db.prepare('SELECT scope, key, value FROM settings').all() as { scope: string; key: string; value: string }[]
    for (const { scope, key, value } of rows) {
      if (mentions(key) && !key.startsWith(DELETED_MARKER)) {
        deletes.push([scope, key])
        continue
      }
      const { value: next, removed } = forgetThreads(JSON.parse(value), ids, key)
      if (removed) updates.push([JSON.stringify(next), scope, key])
    }
  } finally {
    db.close()
  }
  return { deletes, updates }
}

export function applySqliteStatePrune(path: string, plan: SqliteStatePrunePlan): void {
  const db = new DatabaseSync(path)
  try {
    db.exec('BEGIN IMMEDIATE')
    const del = db.prepare('DELETE FROM settings WHERE scope = ? AND key = ?')
    const upd = db.prepare('UPDATE settings SET value = ? WHERE scope = ? AND key = ?')
    for (const [scope, key] of plan.deletes) del.run(scope, key)
    for (const [value, scope, key] of plan.updates) upd.run(value, scope, key)
    db.exec('COMMIT')
  } finally {
    db.close()
  }
}

/**
 * Codex Desktop gives each projectless chat its own working folder, `<root>\<date>\<slug>` (default root
 * `Documents\Codex`), with the outputs inside. The roots come from the output folders Desktop records for its projectless chats. `used` tells whether any indexed thread works in or below a folder.
 */
export async function projectlessWorkspaces(state: GlobalState): Promise<{ all: string[]; used: (dir: string) => boolean; contains: (path: string) => string | null }> {
  const db = openDb()
  if (!db) return { all: [], used: () => true, contains: () => null }
  let cwds: string[] = []
  try {
    cwds = (db.prepare('SELECT cwd FROM threads').all() as { cwd: string }[]).map((r) => plainPath(r.cwd ?? ''))
  } finally {
    db.close()
  }
  const roots = new Set<string>()
  for (const out of Object.values(state['thread-projectless-output-directories'] ?? {})) {
    const path = plainPath(out)
    if (!isAbsolute(path) || basename(path).toLowerCase() !== 'outputs' || !/^\d{4}-\d{2}-\d{2}$/.test(basename(dirname(dirname(path))))) continue
    roots.add(dirname(dirname(dirname(path))))
  }
  const projectRoots = Object.values(state['local-projects'] ?? {}).flatMap((p) => p.rootPaths ?? []).map(plainPath)
  const remote = remoteThreadIds(state)
  for (const [id, out] of Object.entries(state['thread-projectless-output-directories'] ?? {})) {
    if (remote.has(id)) projectRoots.push(dirname(plainPath(out)))
  }
  const all: string[] = []
  for (const r of roots) {
    for (const day of await dirNamesOf(r)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
      for (const slug of await dirNamesOf(join(r, day))) {
        const dir = join(r, day, slug)
        if (!projectRoots.some((p) => within(p, dir) || within(dir, p))) all.push(dir)
      }
    }
  }
  const used = (dir: string) => cwds.some((c) => within(c, dir))
  const contains = (path: string) => all.find((dir) => within(path, dir) && within(dir, path)) ?? null
  return { all, used, contains }
}

async function dirNamesOf(path: string): Promise<string[]> {
  try {
    return (await fs.readdir(path, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    return []
  }
}

/** Desktop's key for a thread it deleted itself; its purpose is undocumented, so it is never removed. */
const DELETED_MARKER = 'codex-writing-block-deleted-thread-v1:'

const THREAD_ID = /[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g

function remoteThreadIds(state: GlobalState): Set<string> {
  const remote = new Set<string>()
  for (const [id, assignment] of Object.entries(state['thread-project-assignments'] ?? {})) {
    if (assignment.projectKind && assignment.projectKind !== 'local') remote.add(id)
  }
  // Each signed-in owner keeps its own atoms; the merged view holds only one owner's value per atom name.
  const atomMaps = Object.entries(state as Record<string, unknown>)
    .filter(([k, v]) => (k === ATOMS || OWNER_ATOMS.test(k)) && isPlainObject(v))
    .map(([, v]) => v as Record<string, unknown>)
  for (const atoms of atomMaps) {
    for (const [key, value] of Object.entries(atoms)) {
      if (/^(aeon-|cloud-aeon|orbit-)/.test(key)) {
        for (const id of (key + JSON.stringify(value)).match(THREAD_ID) ?? []) remote.add(id)
      }
    }
  }
  return remote
}
/**
 * `rollout-<time>-<thread>.jsonl[.zst]`. Some files carry a second id (`<thread>_<other>`); they belong to the
 * first thread, and Codex's history projection has rows for the second id.
 */
const ROLLOUT_FILE = /^rollout-.*?-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_([0-9a-f-]{36}))?\.jsonl(\.zst)?$/

/** Leftovers of threads that are no longer in Codex's index, and so not listed. */
export interface CodexResidue {
  /** Rollout files without an index row; Codex's thread/delete still finds them by id */
  rollouts: { id: string; path: string }[]
  /** Indexed review threads whose reviewed thread is gone */
  reviews: { id: string; path: string }[]
  /** Deleted threads still named in Desktop's state file or the name index */
  stateIds: string[]
  /**
   * Working folders of deleted projectless threads, and generated images of deleted threads. `unverified`: a
   * folder shaped like a projectless working folder that no state entry ever tied to a thread
   */
  folders: { path: string; kind: 'output' | 'artifacts' | 'unverified'; ids?: string[] }[]
}

/** A rollout file, the thread it belongs to, and the second id some file names carry */
export interface RolloutFile {
  id: string
  other?: string
  path: string
}

async function walkRollouts(dir: string, out: RolloutFile[]): Promise<void> {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    return
  }
  for (const e of entries) {
    const path = join(dir, e.name)
    if (e.isDirectory()) await walkRollouts(path, out)
    else {
      const m = ROLLOUT_FILE.exec(e.name)
      if (m) out.push({ id: m[1], other: m[2], path })
    }
  }
}

/** Every rollout file with the thread it belongs to. */
export async function codexRolloutFiles(): Promise<RolloutFile[]> {
  const files: RolloutFile[] = []
  await walkRollouts(join(CODEX_HOME, 'sessions'), files)
  await walkRollouts(join(CODEX_HOME, 'archived_sessions'), files)
  return files
}

/**
 * Finds what deleted threads left behind. A thread id in Desktop's state counts as deleted only with evidence that
 * it was a local thread: Desktop marked it deleted, or assigned it to a local project or the projectless group.
 * Ids that Desktop's cloud and automation features (`aeon-`, `cloud-aeon-`, `orbit-` entries) refer to are left
 * alone: those threads may live outside this machine's index.
 */
export async function scanCodexResidue(): Promise<CodexResidue> {
  const db = openDb()
  if (!db) return { rollouts: [], reviews: [], stateIds: [], folders: [] }
  let live: Set<string>
  let edges: { parent_thread_id: string; child_thread_id: string }[] = []
  try {
    live = new Set((db.prepare('SELECT id FROM threads').all() as { id: string }[]).map((r) => r.id))
    try {
      edges = db.prepare('SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges').all() as typeof edges
    } catch {
      /* no subagent table */
    }
  } finally {
    db.close()
  }
  const files = await codexRolloutFiles()
  // Kept whole: a thread whose file carries the id of an indexed thread, and one that indexed subagent threads
  // still hang from (thread/delete removes a thread's subagents with it).
  const protectedIds = new Set([
    ...files.filter((f) => f.other && live.has(f.other)).map((f) => f.id),
    ...edges.filter((e) => live.has(e.child_thread_id)).map((e) => e.parent_thread_id),
  ])

  const state = (await readGlobalState(true)) as Record<string, unknown>
  const states = [state]
  const legacyFiles = existsSync(CODEX_GLOBAL_STATE_DB) ? [CODEX_GLOBAL_STATE, CODEX_GLOBAL_STATE + '.bak'] : [CODEX_GLOBAL_STATE + '.bak']
  for (const file of legacyFiles) {
    try {
      states.push(mergeOwnerState(JSON.parse(await fs.readFile(file, 'utf8'))) as Record<string, unknown>)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
  }
  const remote = new Set(states.flatMap((s) => [...remoteThreadIds(s as GlobalState)]))
  const rollouts = files.filter((f) => !live.has(f.id) && !protectedIds.has(f.id) && !remote.has(f.id))
  const ids = (text: string) => text.match(THREAD_ID) ?? []
  const keysOf = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v) : [])
  const named = new Set<string>()
  const deleted = new Set<string>()
  const local = new Set<string>()
  for (const snapshot of states) {
    for (const [k, v] of Object.entries(snapshot)) if (k.startsWith('thread-')) for (const id of keysOf(v)) named.add(id)
    for (const id of (snapshot['projectless-thread-ids'] as string[] | undefined) ?? []) named.add(id)
    const atoms = (snapshot['electron-persisted-atom-state'] ?? {}) as Record<string, unknown>
    for (const [k, v] of Object.entries(atoms)) {
      if (k.startsWith(DELETED_MARKER)) deleted.add(k.slice(DELETED_MARKER.length))
      else if (/^(aeon-|cloud-aeon|orbit-)/.test(k)) continue
      else if (k.includes('thread')) for (const id of [...ids(k), ...keysOf(v)]) named.add(id)
    }
    const assignments = (snapshot as GlobalState)['thread-project-assignments'] ?? {}
    const projects = (snapshot as GlobalState)['local-projects'] ?? {}
    for (const id of Object.keys(assignments)) {
      if (assignments[id].projectKind === 'local' || projects[assignments[id].projectId ?? '']) local.add(id)
    }
    for (const id of keysOf(snapshot['thread-projectless-output-directories'])) local.add(id)
    for (const id of (snapshot['projectless-thread-ids'] as string[] | undefined) ?? []) local.add(id)
  }
  for (const id of (await threadNames()).keys()) named.add(id)
  try {
    await readLines(join(CODEX_HOME, 'history.jsonl'), 0, (line) => {
      try {
        const row = JSON.parse(line.toString('utf8')) as { session_id?: string }
        if (row.session_id) named.add(row.session_id)
      } catch {
        /* malformed rows are retained */
      }
    })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  const isThreadId = (id: string) => new RegExp(`^${THREAD_ID.source}$`).test(id)
  const stateIds = [...named].filter(
    (id) => isThreadId(id) && !live.has(id) && !remote.has(id) && !protectedIds.has(id) && (deleted.has(id) || local.has(id)),
  )
  // Review threads Codex starts beside a thread are indexed without a subagent edge, and stay when the thread
  // they reviewed is deleted.
  const reviews: CodexResidue['reviews'] = []
  const spared = (id: string) => remote.has(id) || protectedIds.has(id)
  for (const review of await reviewThreads(files)) {
    if (!live.has(review.parent) && isThreadId(review.parent) && !spared(review.parent) && !spared(review.id)) {
      reviews.push({ id: review.id, path: review.path })
    }
  }

  const folders: CodexResidue['folders'] = []
  const workspaces = await projectlessWorkspaces(state as GlobalState)
  const protectedDirs = states.flatMap((s) => [
    ...Object.values((s as GlobalState)['local-projects'] ?? {}).flatMap((p) => p.rootPaths ?? []),
    ...Object.entries((s as GlobalState)['thread-projectless-output-directories'] ?? {}).filter(([id]) => remote.has(id)).map(([, out]) => dirname(plainPath(out))),
  ])
  const recorded = states.flatMap((s) => Object.entries((s as GlobalState)['thread-projectless-output-directories'] ?? {})).map(([id, out]) => ({ id, dir: dirname(plainPath(out)) }))
  for (const dir of workspaces.all) {
    if (workspaces.used(dir) || protectedDirs.some((p) => within(p, dir) || within(dir, p))) continue
    // The threads Desktop recorded this folder for; a folder goes only when none of them is kept.
    const ids = [...new Set(recorded.filter((r) => within(r.dir, dir) && within(dir, r.dir)).map((r) => r.id))]
    if (ids.some((id) => protectedIds.has(id))) continue
    folders.push({ path: dir, kind: ids.length ? 'output' : 'unverified', ids })
  }
  try {
    // Local thread ids only: conversations kept in the cloud use another id form and are not in the local index.
    for (const name of await fs.readdir(join(CODEX_HOME, 'generated_images'))) {
      if (isThreadId(name) && !live.has(name) && !remote.has(name) && !protectedIds.has(name)) {
        folders.push({ path: join(CODEX_HOME, 'generated_images', name), kind: 'artifacts' })
      }
    }
  } catch {
    /* no generated images */
  }
  return { rollouts, reviews, stateIds, folders }
}

/**
 * Review threads (`source` `{"subagent":{"other":"guardian"}}`) with the thread each was started for, which only
 * the first line of its rollout file names. Threads whose file cannot be read are left out.
 */
async function reviewThreads(files?: RolloutFile[]): Promise<{ id: string; parent: string; path: string }[]> {
  const db = openDb()
  if (!db) return []
  let rows: { id: string; rollout_path: string | null }[]
  try {
    rows = (db.prepare(`SELECT id, rollout_path, source FROM threads WHERE source LIKE '{%guardian%'`).all() as { id: string; rollout_path: string | null; source: string }[]).filter(
      (r) => {
        try {
          return (JSON.parse(r.source) as { subagent?: { other?: unknown } }).subagent?.other === 'guardian'
        } catch {
          return false
        }
      },
    )
  } catch {
    return []
  } finally {
    db.close()
  }
  if (!rows.length) return []
  files ??= await codexRolloutFiles()
  const out: { id: string; parent: string; path: string }[] = []
  for (const r of rows) {
    const path = await rolloutFileOf({ id: r.id, rolloutPath: r.rollout_path ?? '' }, files)
    const parent = path ? (await rolloutMeta(path)).parent : null
    if (path && parent) out.push({ id: r.id, parent, path })
  }
  return out
}

/** Review threads started for any of the given threads. */
export async function codexReviewThreads(ids: string[]): Promise<CodexThread[]> {
  const wanted = new Set(ids)
  return (await reviewThreads())
    .filter((r) => wanted.has(r.parent) && !wanted.has(r.id))
    .map((r) => codexThread(r.id))
    .filter((t): t is CodexThread => !!t)
}

/**
 * The order to delete threads in: Codex refuses to delete a thread while a fork still builds on its history, so
 * forks go before the thread they were forked from.
 */
export async function codexDeleteOrder(threads: CodexThread[]): Promise<string[]> {
  const files = await codexRolloutFiles()
  const owner = new Map(files.map((f) => [f.other ?? f.id, f.id]))
  /** thread → threads whose history it continues */
  const bases = new Map<string, Set<string>>()
  for (const t of threads) {
    const seen = new Set<string>()
    let path = await rolloutFileOf(t, files)
    while (path && !seen.has(path)) {
      seen.add(path)
      const base = (await rolloutMeta(path)).base
      if (!base) break
      const from = owner.get(base.id)
      if (from && from !== t.id) bases.set(t.id, (bases.get(t.id) ?? new Set()).add(from))
      path = files.find((f) => (f.other ?? f.id) === base.id)?.path ?? null
    }
  }
  const pending = new Set(threads.map((t) => t.id))
  const out: string[] = []
  while (pending.size) {
    // Next: a thread no pending thread is forked from. A cycle cannot happen; if the data says otherwise, take any.
    const forkedFrom = new Set([...pending].flatMap((id) => [...(bases.get(id) ?? [])]))
    const next = [...pending].find((id) => !forkedFrom.has(id)) ?? [...pending][0]
    pending.delete(next)
    out.push(next)
  }
  return out
}

/** Ids of indexed threads, subagents included, that work in or below a folder. */
export function codexThreadsIn(dir: string): string[] | null {
  const db = openDb()
  if (!db) return null
  try {
    return (db.prepare('SELECT id, cwd FROM threads').all() as { id: string; cwd: string }[])
      .filter((r) => within(plainPath(r.cwd ?? ''), dir))
      .map((r) => r.id)
  } finally {
    db.close()
  }
}
