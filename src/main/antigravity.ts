import { existsSync, promises as fs, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type {
  AgentDetail,
  AgentRun,
  DocEdit,
  ImageData,
  McpUse,
  ProjectSummary,
  SessionDetail,
  SessionSummary,
  SessionVersion,
  Turn,
} from '../shared/types'
import { projectKeyOf, SAFE_SEGMENT, TEMP_PATTERNS } from './sessions'

type AssistantTurn = Extract<Turn, { kind: 'assistant' }>

/**
 * Antigravity keeps one data folder ("home") per app under ~/.gemini: `antigravity` for Desktop, `antigravity-cli`
 * for the `agy` CLI, and any other name a wrapper passes to the CLI. Projects are shared by all homes.
 */
export const GEMINI_DIR = join(homedir(), '.gemini')
export const AGY_DESKTOP_HOME = 'antigravity'
const AGY_CLI_HOME = 'antigravity-cli'
const PROJECTS_CONFIG_DIR = join(GEMINI_DIR, 'config', 'projects')
/** `project_id` of conversations Desktop lists outside any project */
const OUTSIDE_PROJECT = 'outside-of-project'

const KEY_PREFIX = 'agy:'
export const isAgyKey = (key: string): boolean => key.startsWith(KEY_PREFIX)

export const AGY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export const agyHomeDir = (home: string): string => join(GEMINI_DIR, home)
export const agySummariesDb = (home: string): string => join(GEMINI_DIR, home, 'conversation_summaries.db')
export const agyConversationDb = (home: string, id: string): string => join(GEMINI_DIR, home, 'conversations', id + '.db')
export const agyBrainDir = (home: string, id: string): string => join(GEMINI_DIR, home, 'brain', id)

const validRef = (home: string, id: string): boolean => SAFE_SEGMENT.test(home) && AGY_ID.test(id)

/** Data folders under ~/.gemini that hold conversations. */
export async function agyHomes(): Promise<string[]> {
  let entries
  try {
    entries = await fs.readdir(GEMINI_DIR, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((e) => e.isDirectory() && existsSync(agySummariesDb(e.name)) && existsSync(join(GEMINI_DIR, e.name, 'conversations')))
    .map((e) => e.name)
}

/**
 * Antigravity's databases are in WAL mode, and an ordinary read-only connection creates `-shm` and `-wal` files
 * beside a database that has none. While nothing is waiting in a write-ahead log the file is opened as immutable
 * instead, which reads it without locks or extra files.
 */
export function openAgyDb(path: string): DatabaseSync | null {
  try {
    let pending = 0
    try {
      pending = statSync(path + '-wal').size
    } catch {
      /* no write-ahead log */
    }
    if (pending > 0) return new DatabaseSync(path, { readOnly: true })
    const url = pathToFileURL(path)
    url.searchParams.set('immutable', '1')
    return new DatabaseSync(url, { readOnly: true })
  } catch {
    return null
  }
}

// ---- protobuf ---------------------------------------------------------------

type PbValue = number | Buffer

/** Fields of one protobuf message, read without a schema. Fixed-width fields are skipped. */
function pbFields(buf: Buffer): [number, PbValue][] {
  const out: [number, PbValue][] = []
  let i = 0
  const varint = (): number => {
    let value = 0
    let scale = 1
    for (let n = 0; n < 10; n++) {
      if (i >= buf.length) throw new RangeError('truncated varint')
      const b = buf[i++]
      value += (b & 0x7f) * scale
      if (b < 0x80) return value
      scale *= 128
    }
    throw new RangeError('varint too long')
  }
  while (i < buf.length) {
    const tag = varint()
    const field = Math.floor(tag / 8)
    const wire = tag % 8
    if (wire === 0) out.push([field, varint()])
    else if (wire === 1) i += 8
    else if (wire === 5) i += 4
    else if (wire === 2) {
      const length = varint()
      if (i + length > buf.length) throw new RangeError('truncated field')
      out.push([field, buf.subarray(i, i + length)])
      i += length
    } else throw new RangeError('unsupported wire type')
    if (i > buf.length) throw new RangeError('truncated field')
  }
  return out
}

/** A protobuf message addressed by field number. Unreadable input reads as an empty message. */
class Pb {
  private readonly fields: [number, PbValue][]

  private constructor(fields: [number, PbValue][]) {
    this.fields = fields
  }

  static of(data: Uint8Array | null | undefined): Pb {
    if (!data?.length) return new Pb([])
    try {
      return new Pb(pbFields(Buffer.from(data.buffer, data.byteOffset, data.byteLength)))
    } catch {
      return new Pb([])
    }
  }

  bytes(field: number): Buffer | undefined {
    for (const [f, v] of this.fields) if (f === field && typeof v !== 'number') return v
    return undefined
  }

  str(field: number): string {
    return this.bytes(field)?.toString('utf8') ?? ''
  }

  num(field: number): number | undefined {
    for (const [f, v] of this.fields) if (f === field && typeof v === 'number') return v
    return undefined
  }

  msg(field: number): Pb {
    return Pb.of(this.bytes(field))
  }

  msgs(field: number): Pb[] {
    return this.fields.filter(([f, v]) => f === field && typeof v !== 'number').map(([, v]) => Pb.of(v as Buffer))
  }

  has(field: number): boolean {
    return this.fields.some(([f]) => f === field)
  }
}

// ---- index ------------------------------------------------------------------

export interface AgyConversation {
  id: string
  home: string
  title: string
  /** Epoch ms */
  updated: number
  steps: number
  /** Working folders, as paths */
  workspaces: string[]
  projectId: string
  /** Conversation that started this one as a subagent; empty for a top-level conversation */
  parentId: string
  agentName: string
  /** The agent is working on it right now, according to the index */
  running: boolean
  killed: boolean
}

/** `2026-11-25 03:01:27.3851432+00:00`, as Go writes times into SQLite. */
function parseTime(value: unknown): number {
  if (typeof value !== 'string') return 0
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d{1,3})?\d*\s*(Z|[+-]\d{2}:\d{2})?/.exec(value)
  if (!m) return 0
  const t = Date.parse(`${m[1]}T${m[2]}${m[3] ?? ''}${m[4] ?? 'Z'}`)
  return Number.isNaN(t) || t < 0 ? 0 : t
}

/**
 * `file:///d%3A/folder` → `D:\folder`; empty for anything that is not a file on a local drive. A `file://host/…`
 * URI would become a network path, and opening one makes Windows authenticate to that host.
 */
export function agyUriPath(uri: string): string {
  try {
    const path = uri.startsWith('file:') ? fileURLToPath(uri) : ''
    if (/^[A-Za-z]:\\/.test(path)) return path.replace(/^[a-z]:/, (c) => c.toUpperCase())
  } catch {
    /* not a valid file URI */
  }
  return ''
}

function workspacesOf(value: unknown): string[] {
  try {
    const uris: unknown = JSON.parse(String(value || '[]'))
    return Array.isArray(uris) ? uris.map((u) => (typeof u === 'string' ? agyUriPath(u) : '')).filter(Boolean) : []
  } catch {
    return []
  }
}

/**
 * Every row of a home's conversation index, subagent conversations included. A CLI home also mirrors rows of
 * other homes' conversations; whether a conversation lives in this home is decided by its `conversations/<id>.db`.
 * Null when the index cannot be read.
 */
export function readAgySummaries(home: string): AgyConversation[] | null {
  const db = openAgyDb(agySummariesDb(home))
  if (!db) return null
  try {
    const rows = db.prepare('SELECT * FROM conversation_summaries').all() as Record<string, unknown>[]
    const out: AgyConversation[] = []
    for (const r of rows) {
      const id = String(r.conversation_id ?? '')
      if (!AGY_ID.test(id)) continue
      const status = String(r.status ?? '')
      out.push({
        id,
        home,
        title: String(r.title || r.preview || '').split('\n')[0].trim().slice(0, 120),
        updated: parseTime(r.last_modified_time),
        steps: Number(r.step_count) || 0,
        workspaces: workspacesOf(r.workspace_uris),
        projectId: String(r.project_id ?? ''),
        parentId: String(r.parent_conversation_id ?? ''),
        agentName: String(r.agent_name ?? ''),
        running: !!r.not_fully_idle || /RUNNING/.test(status),
        killed: !!r.killed,
      })
    }
    // Side questions asked from a conversation are conversations of their own, linked only through this table.
    try {
      const parents = new Map(
        (db.prepare('SELECT conversation_id, parent_id FROM conversation_parents').all() as { conversation_id: string; parent_id: string }[]).map(
          (r) => [r.conversation_id, r.parent_id],
        ),
      )
      for (const c of out) if (!c.parentId) c.parentId = parents.get(c.id) ?? ''
    } catch {
      /* CLI homes have no such table */
    }
    return out
  } catch {
    return null
  } finally {
    db.close()
  }
}

/** Ids of the conversation databases in a home. */
export async function agyConversationIds(home: string): Promise<Set<string>> {
  const out = new Set<string>()
  try {
    for (const name of await fs.readdir(join(GEMINI_DIR, home, 'conversations'))) {
      if (name.endsWith('.db') && AGY_ID.test(name.slice(0, -3))) out.add(name.slice(0, -3))
    }
  } catch {
    /* no conversations folder */
  }
  return out
}

/**
 * Ids that have any file in a home's `conversations` folder: a database, or what other versions and
 * `agy conversations compact` keep under other extensions. This is what decides that a conversation is gone,
 * so a folder that cannot be read is an error, not an empty set.
 */
export async function agyStoredIds(home: string): Promise<Set<string>> {
  const out = new Set<string>()
  for (const name of await fs.readdir(join(GEMINI_DIR, home, 'conversations'))) {
    const id = name.slice(0, 36)
    if (name[36] === '.' && AGY_ID.test(id)) out.add(id)
  }
  return out
}

interface AgyProject {
  name: string
  /** First folder of the project; empty for a project without one */
  path: string
}

function firstFolderUri(value: unknown): string {
  if (!value || typeof value !== 'object') return ''
  for (const [k, v] of Object.entries(value)) {
    if (k === 'folderUri' && typeof v === 'string') return v
    const nested = firstFolderUri(v)
    if (nested) return nested
  }
  return ''
}

/** Projects as Desktop lists them, from `~/.gemini/config/projects/<id>.json`. */
export async function readAgyProjects(): Promise<Map<string, AgyProject>> {
  const out = new Map<string, AgyProject>()
  let names: string[]
  try {
    names = await fs.readdir(PROJECTS_CONFIG_DIR)
  } catch {
    return out
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const p = JSON.parse(await fs.readFile(join(PROJECTS_CONFIG_DIR, name), 'utf8')) as { id?: string; name?: string; projectResources?: unknown }
      if (p.id) out.set(p.id, { name: p.name || '', path: agyUriPath(firstFolderUri(p.projectResources)) })
    } catch {
      /* unreadable project file */
    }
  }
  return out
}

/**
 * Conversations grouped like Desktop's sidebar: by project, with the conversations outside any project in one
 * group. Conversations of the CLI's shared project are grouped by working folder. Subagent conversations are
 * shown with the conversation that started them. A home other than Desktop's and the CLI's own belongs to a
 * wrapper that scripts the CLI, so its conversations count as scripted.
 */
export async function scanAgy(): Promise<ProjectSummary[]> {
  const projects = await readAgyProjects()
  const groups = new Map<string, { path: string; name: string; projectless?: boolean; sessions: SessionSummary[] }>()
  for (const home of await agyHomes()) {
    const rows = readAgySummaries(home)
    if (!rows) continue
    const stored = await agyConversationIds(home)
    for (const c of rows) {
      if (c.parentId || !stored.has(c.id)) continue
      const project = projects.get(c.projectId)
      let key: string
      let group: { path: string; name: string; projectless?: boolean }
      if (project && (project.path || !c.workspaces.length)) {
        key = `${KEY_PREFIX}${home}:project:${c.projectId}`
        group = { path: project.path, name: project.name || basename(project.path) }
      } else if (c.projectId === OUTSIDE_PROJECT || !c.workspaces.length) {
        key = `${KEY_PREFIX}${home}:projectless`
        group = { path: '', name: '', projectless: true }
      } else {
        key = `${KEY_PREFIX}${home}:${projectKeyOf(c.workspaces[0])}`
        group = { path: c.workspaces[0], name: basename(c.workspaces[0]) || c.workspaces[0] }
      }
      let g = groups.get(key)
      if (!g) groups.set(key, (g = { ...group, sessions: [] }))
      const version: SessionVersion = { id: c.id, dir: home, title: c.title, lastActivity: c.updated, promptCount: 0 }
      g.sessions.push({
        ...version,
        projectKey: key,
        familyActivity: c.updated,
        headless: home !== AGY_DESKTOP_HOME && home !== AGY_CLI_HOME,
        versions: [version],
      })
    }
  }
  const out: ProjectSummary[] = []
  for (const [key, g] of groups) {
    g.sessions.sort((a, b) => b.familyActivity - a.familyActivity)
    out.push({
      source: 'antigravity',
      key,
      path: g.path,
      name: g.name,
      projectless: g.projectless,
      isTemp: !!g.path && TEMP_PATTERNS.some((p) => p.test(g.path)),
      lastActivity: g.sessions[0].familyActivity,
      memoryCount: 0,
      sessions: g.sessions,
    })
  }
  return out.sort((a, b) => b.lastActivity - a.lastActivity)
}

/** Conversations the agent is working on right now, in any home. */
export async function agyRunning(): Promise<Set<string>> {
  const out = new Set<string>()
  for (const home of await agyHomes()) {
    const db = openAgyDb(agySummariesDb(home))
    try {
      const rows = db?.prepare("SELECT conversation_id FROM conversation_summaries WHERE (not_fully_idle OR status LIKE '%RUNNING%') AND NOT killed").all()
      if (!rows?.length) continue
      // A CLI home mirrors rows of other homes and does not keep them current; only its own conversations count.
      const stored = await agyConversationIds(home)
      for (const r of rows as { conversation_id: string }[]) if (stored.has(r.conversation_id)) out.add(r.conversation_id)
    } catch {
      /* unreadable index */
    } finally {
      db?.close()
    }
  }
  return out
}

/** Subagent conversations below the given ones, at any depth, from the home's index. */
export function agyDescendants(rows: AgyConversation[], ids: string[]): AgyConversation[] {
  const out: AgyConversation[] = []
  const seen = new Set(ids)
  let frontier = ids
  while (frontier.length) {
    const next: string[] = []
    for (const c of rows) {
      if (!c.parentId || seen.has(c.id) || !frontier.includes(c.parentId)) continue
      seen.add(c.id)
      next.push(c.id)
      out.push(c)
    }
    frontier = next
  }
  return out
}

// ---- conversation -----------------------------------------------------------

/** `steps.step_type`; the step's own data is the payload field of the same number plus 5 (19, 20, …) */
const STEP_USER = 14
const STEP_PLANNER = 15
const STEP_CHECKPOINT = 23
const STEP_MESSAGE = 101
const STEP_TOOL = 132

/** `steps.status`: 3 done, 5 done and since dropped from the model's context; 4 invalid, 6 canceled, 7 error */
const STATUS_FINISHED = new Set([3, 5])
const STATUS_FAILED = new Set([4, 6, 7])

const MARKDOWN_EXT = new Set(['.md', '.mdx', '.markdown'])
const FILE_TOOLS = new Set(['read_file', 'edit_file', 'write_file'])
/** Cap on SessionDetail.files */
const MAX_SESSION_FILES = 2000
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const MAX_IMAGE_BYTES = 8 * 1024 * 1024

interface StepRow {
  idx: number
  step_type: number
  status: number
  metadata: Uint8Array | null
  payload: Uint8Array | null
}

/** Rows of a conversation in order. Tool steps come without their payload: it holds the tool's whole output. */
function readSteps(home: string, id: string, types?: number[]): StepRow[] | null {
  if (!validRef(home, id)) return null
  const db = openAgyDb(agyConversationDb(home, id))
  if (!db) return null
  try {
    const where = types ? `WHERE step_type IN (${types.map(Number).join(', ')})` : ''
    return db
      .prepare(
        `SELECT idx, step_type, status, metadata, CASE WHEN step_type = ${STEP_TOOL} THEN NULL ELSE step_payload END AS payload
         FROM steps ${where} ORDER BY idx`,
      )
      .all() as unknown as StepRow[]
  } catch {
    return null
  } finally {
    db.close()
  }
}

/** A pasted image is kept in the conversation's upload folder; the step also carries a small JPEG preview. */
function promptImage(home: string, id: string, media: Pb): ImageData | null {
  const type = media.str(1)
  if (!type.startsWith('image/')) return null
  try {
    const root = join(agyBrainDir(home, id), '.user_uploaded')
    const file = resolve(media.str(5))
    if (IMAGE_TYPES.has(type) && file.toLowerCase().startsWith(root.toLowerCase() + sep) && statSync(file).size <= MAX_IMAGE_BYTES) {
      return { mediaType: type, data: readFileSync(file).toString('base64') }
    }
  } catch {
    /* the upload is gone */
  }
  const preview = media.bytes(6)
  return preview?.length ? { mediaType: 'image/jpeg', data: preview.toString('base64') } : null
}

/** What the user typed, then other attached files by path, then comments left on a document with the text they quote. */
function promptOf(home: string, id: string, input: Pb, loadImages = true): { text: string; images: ImageData[] } {
  const parts = [input.str(2) || input.msgs(3).map((item) => item.str(1)).join('')]
  const images: ImageData[] = []
  for (const media of input.msgs(9)) {
    // Search and subagent views need the text only; reading every pasted image would stall the main process.
    if (media.str(1).startsWith('image/')) {
      const image = loadImages ? promptImage(home, id, media) : null
      if (image) images.push(image)
    } else if (media.str(5)) parts.push(media.str(5).replace(/\//g, '\\'))
  }
  for (const doc of input.msgs(11)) {
    const notes = doc.msgs(2).map((note) => {
      const quoted = note.msg(2).str(1).trim()
      return (quoted ? `> ${quoted.replace(/\n/g, '\n> ')}\n` : '') + note.str(1)
    })
    if (notes.length) parts.push([agyUriPath(doc.str(1)), ...notes].filter(Boolean).join('\n'))
  }
  return { text: parts.map((p) => p.trim()).filter(Boolean).join('\n\n'), images }
}

function parseArgs(json: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(json)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** A Markdown file changed through `edit_file` or `write_file`. */
function docEdit(tool: string, args: Record<string, unknown>): DocEdit | null {
  const path = typeof args.Path === 'string' ? args.Path : ''
  if (!MARKDOWN_EXT.has(extname(path).toLowerCase())) return null
  if (tool === 'write_file') {
    return typeof args.Content === 'string' ? { path, kind: 'write', hunks: [{ old: '', new: args.Content }] } : null
  }
  const edits = Array.isArray(args.Edits) ? (args.Edits as Record<string, unknown>[]) : [args]
  const hunks = edits
    .filter((e) => e && typeof e.Target === 'string' && typeof e.Replacement === 'string')
    .map((e) => ({ old: e.Target as string, new: e.Replacement as string }))
  return hunks.length ? { path, kind: 'edit', hunks } : null
}

interface SubagentFile {
  conversationId?: string
  subagentDescriptor?: { typeName?: string; role?: string }
  spawnStepIndex?: number
}

/** Subagent conversations a conversation started directly, with the step that started each. */
async function agyAgentRuns(home: string, id: string, rows: AgyConversation[]): Promise<{ id: string; run: AgentRun; step: number }[]> {
  const spawned = new Map<string, SubagentFile>()
  const dir = join(agyBrainDir(home, id), '.system_generated', 'subagents')
  try {
    for (const name of await fs.readdir(dir)) {
      if (!name.endsWith('.json')) continue
      try {
        const s = JSON.parse(await fs.readFile(join(dir, name), 'utf8')) as SubagentFile
        spawned.set(s.conversationId || name.slice(0, -5), s)
      } catch {
        /* unreadable record: the index row still lists the subagent */
      }
    }
  } catch {
    /* no subagents started through invoke_subagent */
  }
  const out: { id: string; run: AgentRun; step: number }[] = []
  for (const c of rows) {
    if (c.parentId !== id) continue
    const s = spawned.get(c.id)
    let toolCalls = 0
    const db = existsSync(agyConversationDb(home, c.id)) ? openAgyDb(agyConversationDb(home, c.id)) : null
    try {
      toolCalls = (db?.prepare(`SELECT COUNT(*) AS n FROM steps WHERE step_type = ${STEP_TOOL}`).get() as { n: number } | undefined)?.n ?? 0
    } catch {
      /* unreadable conversation */
    } finally {
      db?.close()
    }
    out.push({
      id: c.id,
      run: {
        id: db ? c.id : null,
        description: s?.subagentDescriptor?.role || c.agentName || c.title,
        type: s?.subagentDescriptor?.typeName || c.agentName || 'subagent',
        state: c.killed ? 'stopped' : c.running ? 'open' : 'done',
        toolCalls,
      },
      step: typeof s?.spawnStepIndex === 'number' ? s.spawnStepIndex : Number.MAX_SAFE_INTEGER,
    })
  }
  return out.sort((a, b) => a.step - b.step)
}

/**
 * Visible turns of a conversation. A planner step holds either text or tool calls; text that is not followed by
 * tool calls ends the agent's turn. What the agent writes after that without a new prompt (a message from a
 * subagent or the system woke it) starts a new turn behind a `resume` marker. Inside a subagent conversation the
 * prompt is a message from the conversation that started it, and its reports are `send_message` calls.
 */
async function readAgyTurns(
  home: string,
  id: string,
  rows: AgyConversation[],
  images = true,
): Promise<{ turns: Turn[]; firstTime: number; lastTime: number; files: string[] } | null> {
  const steps = readSteps(home, id)
  if (!steps) return null
  /** Files named in tool calls */
  const files = new Set<string>()
  const parentId = rows.find((c) => c.id === id)?.parentId ?? ''
  const agents = await agyAgentRuns(home, id, rows)
  const agentNames = new Map(agents.map((a) => [a.id, a.run.description]))
  const turns: Turn[] = []
  let firstTime = 0
  let lastTime = 0
  /** Text of the open answer, one string per stretch between tool calls */
  let segments: string[] | null = null
  let toolSinceText = false
  let ended = false
  /** What arrived since the agent ended its turn */
  let woke: Extract<Turn, { kind: 'resume' }> | null = null
  let nextAgent = 0

  const current = (): AssistantTurn | null => {
    const last = turns[turns.length - 1]
    return segments && last?.kind === 'assistant' ? last : null
  }
  const close = (): void => {
    const turn = current()
    if (turn) {
      const parts = segments!.map((s) => s.trim()).filter(Boolean)
      turn.text = parts.pop() ?? ''
      turn.steps = parts
    }
    segments = null
    toolSinceText = false
  }
  const open = (ts: number): AssistantTurn => {
    const existing = current()
    if (existing) return existing
    if (ended && turns.length) turns.push(woke ? { ...woke, time: ts } : { kind: 'resume', source: 'other', time: ts })
    ended = false
    woke = null
    segments = []
    toolSinceText = false
    const turn: AssistantTurn = { kind: 'assistant', text: '', steps: [], edits: [], agents: [], mcp: [], time: ts }
    turns.push(turn)
    return turn
  }
  const say = (ts: number, text: string): void => {
    const turn = open(ts)
    if (toolSinceText || !segments!.length) segments!.push(text)
    else segments![segments!.length - 1] += '\n\n' + text
    toolSinceText = false
    turn.time = ts || turn.time
  }
  const prompt = (ts: number, text: string, pics: ImageData[]): void => {
    close()
    ended = false
    woke = null
    if (text || pics.length) turns.push({ kind: 'user', text, images: pics, time: ts })
  }

  for (const row of steps) {
    const meta = Pb.of(row.metadata)
    const created = meta.msg(1)
    const ts = Math.round((created.num(1) ?? 0) * 1000 + (created.num(2) ?? 0) / 1e6)
    if (ts) {
      if (!firstTime || ts < firstTime) firstTime = ts
      if (ts > lastTime) lastTime = ts
    }
    while (nextAgent < agents.length && agents[nextAgent].step <= row.idx) open(ts).agents.push(agents[nextAgent++].run)

    if (row.step_type === STEP_USER) {
      const input = promptOf(home, id, Pb.of(row.payload).msg(19), images)
      prompt(ts, input.text, input.images)
    } else if (row.step_type === STEP_PLANNER) {
      const response = Pb.of(row.payload).msg(20)
      const text = response.str(1).trim()
      const calls = response.has(7)
      if (text) say(ts, text)
      if (calls) {
        if (segments) toolSinceText = true
      } else if (text) {
        close()
        ended = true
      }
    } else if (row.step_type === STEP_TOOL) {
      const call = meta.msg(4)
      const tool = call.str(2)
      if (segments) toolSinceText = true
      if (FILE_TOOLS.has(tool) && files.size < MAX_SESSION_FILES) {
        const path = parseArgs(call.str(3)).Path
        if (typeof path === 'string' && path) files.add(path)
      }
      if (tool === 'call_mcp_tool') {
        const args = parseArgs(call.str(3))
        const server = String(args.ServerName ?? '')
        const name = String(args.ToolName ?? '')
        const state: McpUse['state'] = STATUS_FINISHED.has(row.status) ? 'done' : STATUS_FAILED.has(row.status) ? 'error' : 'open'
        const turn = open(ts)
        const same = turn.mcp.find((m) => m.server === server && m.tool === name)
        if (!same) turn.mcp.push({ server, tool: name, count: 1, state })
        else {
          same.count++
          if (state === 'open' || (state === 'error' && same.state === 'done')) same.state = state
        }
      } else if ((tool === 'edit_file' || tool === 'write_file') && STATUS_FINISHED.has(row.status)) {
        const edit = docEdit(tool, parseArgs(call.str(3)))
        if (edit) open(ts).edits.push(edit)
      } else if (tool === 'send_message' && parentId && STATUS_FINISHED.has(row.status)) {
        // A message to the conversation that started this one is its report; one to its own subagent is not.
        const { Message: message, Recipient: recipient } = parseArgs(call.str(3))
        if (recipient === parentId && typeof message === 'string' && message.trim()) say(ts, message.trim())
      }
    } else if (row.step_type === STEP_MESSAGE) {
      const message = Pb.of(row.payload).msg(114).msg(4)
      const sender = message.str(3)
      if (parentId && sender === parentId) prompt(ts, message.str(4).trim(), [])
      else if (ended && !woke) {
        const agent = agentNames.get(sender)
        woke = agent !== undefined ? { kind: 'resume', source: 'agent', agent, time: ts } : { kind: 'resume', source: AGY_ID.test(sender) ? 'message' : 'notification', time: ts }
      }
    } else if (row.step_type === STEP_CHECKPOINT) {
      close()
      turns.push({ kind: 'compact', time: ts })
    }
  }
  close()
  if (nextAgent < agents.length) {
    // Started without a recorded step (a side question, a swarm member): listed with the last answer.
    let last = turns.findLast((t): t is AssistantTurn => t.kind === 'assistant')
    if (!last) turns.push((last = { kind: 'assistant', text: '', steps: [], edits: [], agents: [], mcp: [], time: lastTime }))
    last.agents.push(...agents.slice(nextAgent).map((a) => a.run))
  }
  return {
    turns: turns.filter((t) => t.kind !== 'assistant' || t.text || t.steps.length || t.edits.length || t.agents.length || t.mcp.length),
    firstTime,
    lastTime,
    files: [...files],
  }
}

export async function loadAgySession(project: ProjectSummary, family: SessionSummary): Promise<SessionDetail | null> {
  const home = family.dir
  if (!validRef(home, family.id)) return null
  const rows = readAgySummaries(home) ?? []
  const read = await readAgyTurns(home, family.id, rows)
  if (!read) return null
  return {
    source: 'antigravity',
    id: family.id,
    familyId: family.id,
    projectKey: project.key,
    versions: family.versions,
    path: rows.find((c) => c.id === family.id)?.workspaces[0] || project.path,
    ...read,
    firstTime: read.firstTime || family.lastActivity,
    lastTime: read.lastTime || family.lastActivity,
  }
}

/** A subagent conversation anywhere below conversation `v`; its card comes from the conversation that started it. */
export async function loadAgyAgent(v: SessionVersion, agentId: string): Promise<AgentDetail | null> {
  const home = v.dir
  if (!validRef(home, v.id) || !AGY_ID.test(agentId)) return null
  const rows = readAgySummaries(home) ?? []
  const agent = agyDescendants(rows, [v.id]).find((c) => c.id === agentId)
  if (!agent) return null
  const run = (await agyAgentRuns(home, agent.parentId, rows)).find((a) => a.run.id === agentId)?.run
  const read = run ? await readAgyTurns(home, agentId, rows) : null
  return run && read ? { run, turns: read.turns } : null
}

/**
 * Prompts and answer text of a conversation, the same text the viewer shows, for content search. Only prompt and
 * planner rows are read; tool rows make up most of a conversation's bytes.
 */
export function agySearchText(home: string, id: string): string[] {
  const out: string[] = []
  const rows = readSteps(home, id, [STEP_USER, STEP_PLANNER])
  // An unreadable database is not a conversation without text: the caller keeps what it had and tries again.
  if (!rows) throw new Error('conversation unreadable')
  for (const row of rows) {
    const payload = Pb.of(row.payload)
    const text = row.step_type === STEP_USER ? promptOf(home, id, payload.msg(19), false).text : payload.msg(20).str(1).trim()
    if (text) out.push(text)
  }
  return out
}

// ---- deletion support --------------------------------------------------------

/** The `agy` CLI as its installer places it; Desktop does not bundle one. */
export function agyExecutable(): string {
  const installed = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
  return existsSync(installed) ? installed : 'agy'
}

/**
 * What a conversation keeps on disk besides its `brain/<id>/` folder. `agy conversations clean` removes these
 * files and the conversation's index rows, and leaves the folder.
 */
export function agyConversationFiles(home: string, id: string): string[] {
  const dir = agyHomeDir(home)
  const db = agyConversationDb(home, id)
  return [db, db + '-wal', db + '-shm', join(dir, 'annotations', id + '.pbtxt'), join(dir, 'chapter_titles', id + '.pb'), join(dir, 'presence', id + '.lock')]
}

/**
 * Whether a subfolder of a data folder is a folder of its own. A junction or symlink there leads into another
 * folder's data, which is not this data folder's to clean.
 */
export async function agyOwnFolder(home: string, folder: string): Promise<boolean> {
  try {
    const st = await fs.lstat(join(agyHomeDir(home), folder))
    return st.isDirectory() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

/** Per-conversation files and folders of a home whose conversation no longer exists. */
export async function scanAgyLeftovers(home: string, stored: Set<string>): Promise<{ path: string; kind: 'artifacts' | 'cache' }[]> {
  const out: { path: string; kind: 'artifacts' | 'cache' }[] = []
  const dir = agyHomeDir(home)
  const orphans = async (folder: string, suffix: string): Promise<string[]> => {
    if (!(await agyOwnFolder(home, folder))) return []
    try {
      return (await fs.readdir(join(dir, folder), { withFileTypes: true }))
        .filter((e) => (suffix ? e.isFile() : e.isDirectory()) && e.name.endsWith(suffix))
        .filter((e) => {
          const id = suffix ? e.name.slice(0, -suffix.length) : e.name
          // Other names in these folders are shared, e.g. `brain/tempmediaStorage`.
          return AGY_ID.test(id) && !stored.has(id)
        })
        .map((e) => join(dir, folder, e.name))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      return []
    }
  }
  for (const path of await orphans('brain', '')) out.push({ path, kind: 'artifacts' })
  for (const [folder, suffix] of [['annotations', '.pbtxt'], ['chapter_titles', '.pb'], ['presence', '.lock']]) {
    for (const path of await orphans(folder, suffix)) out.push({ path, kind: 'cache' })
  }
  return out
}

const LAYOUT_KEY = /^antigravity-multi-conversation-layout-v3-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\+.*)?$/
const PANE_KEYS = ['aux-pane-v2-session', 'aux-pane-session']
const BRAIN_URI = /\/brain\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i

function jsonObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string') return null
  try {
    const v: unknown = JSON.parse(value)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const mapOf = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

/**
 * Per-conversation entries of Desktop's UI storage (`app_storage.json`, a map of JSON-encoded strings): the pane
 * layout saved under a key named after the conversation, the side-pane state per conversation, and comment
 * threads on files in a conversation's folder. `drop` decides per conversation id; entries of any other shape
 * stay. Returns the storage without the dropped entries, and the ids found.
 */
export function pruneAgyStorage(
  storage: Record<string, unknown>,
  drop: (id: string) => boolean,
): { value: Record<string, unknown>; removed: number; ids: Set<string> } {
  const value: Record<string, unknown> = {}
  const ids = new Set<string>()
  let removed = 0
  const filter = (map: Record<string, unknown>, idOf: (key: string) => string | undefined): { next: Record<string, unknown>; changed: boolean } => {
    const next: Record<string, unknown> = {}
    let changed = false
    for (const [k, v] of Object.entries(map)) {
      const id = idOf(k)
      if (id) ids.add(id)
      if (id && drop(id)) {
        removed++
        changed = true
      } else next[k] = v
    }
    return { next, changed }
  }
  for (const [key, raw] of Object.entries(storage)) {
    const layout = LAYOUT_KEY.exec(key)
    if (layout) {
      ids.add(layout[1])
      if (drop(layout[1])) removed++
      else value[key] = raw
      continue
    }
    value[key] = raw
    const parsed = PANE_KEYS.includes(key) || key === 'comments' ? jsonObject(raw) : null
    if (!parsed) continue
    const field = key === 'comments' ? 'artifacts' : 'conversationPanes'
    const { next, changed } = filter(mapOf(parsed[field]), (k) => (key === 'comments' ? BRAIN_URI.exec(k)?.[1].toLowerCase() : AGY_ID.test(k) ? k : undefined))
    if (changed) value[key] = JSON.stringify({ ...parsed, [field]: next })
  }
  return { value, removed, ids }
}
