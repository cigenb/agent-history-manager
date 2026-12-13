import { app, shell } from 'electron'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type {
  ActionResult,
  ActionError,
  DeleteKind,
  DeleteItem,
  DeletePlan,
  DeleteTarget,
  LiveSessions,
  ProjectSummary,
  SessionVersion,
} from '../shared/types'
import {
  AGY_DESKTOP_HOME,
  AGY_ID,
  agyBrainDir,
  agyConversationDb,
  agyConversationFiles,
  agyStoredIds,
  agyDescendants,
  agyExecutable,
  agyHomeDir,
  agyHomes,
  agyOwnFolder,
  isAgyKey,
  pruneAgyStorage,
  readAgySummaries,
  scanAgyLeftovers,
  type AgyConversation,
} from './antigravity'
import {
  applySqliteStatePrune,
  CODEX_GLOBAL_STATE,
  CODEX_GLOBAL_STATE_DB,
  CODEX_HOME,
  codexCli,
  codexDeleteOrder,
  codexDescendants,
  codexIndexedIds,
  codexReviewThreads,
  codexThread,
  forgetThreads,
  isCodexKey,
  codexRolloutFiles,
  codexThreadsIn,
  planSqliteStatePrune,
  projectlessWorkspaces,
  readGlobalState,
  scanCodexResidue,
  type CodexThread,
} from './codex'
import { GROK_HOME, grokDescendants, grokExecutable, grokSessionDir, isGrokKey, scanGrokResidue } from './grok'
import { classifyUser, findSession, projectMemoryDir, PROJECTS_DIR, readLines, SESSION_ID, type RawRecord } from './sessions'

const CLAUDE_DIR = join(homedir(), '.claude')

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    // EPERM: the process exists but belongs to someone else
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export const LIVE_SESSIONS_DIR = join(CLAUDE_DIR, 'sessions')

/**
 * Sessions open in a running Claude Code process, with whether Claude is working on a turn. Each process
 * writes ~/.claude/sessions/<pid>.json; files left behind by crashed processes are ignored via the pid check.
 * Any status other than "busy" counts as idle.
 */
export async function liveSessions(strict = false): Promise<LiveSessions> {
  const live: LiveSessions = {}
  let names: string[] = []
  try {
    names = await fs.readdir(LIVE_SESSIONS_DIR)
  } catch (e) {
    if (strict && (e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    return live
  }
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue
    try {
      const s = JSON.parse(await fs.readFile(join(LIVE_SESSIONS_DIR, name), 'utf8')) as {
        pid?: number
        sessionId?: string
        status?: string
      }
      if (s.sessionId && s.pid && pidAlive(s.pid)) live[s.sessionId] = s.status === 'busy' ? 'busy' : 'idle'
    } catch (e) {
      if (strict && pidAlive(Number(name.slice(0, -5)))) throw e
    }
  }
  return live
}

export async function liveSessionIds(): Promise<Set<string>> {
  return new Set(Object.keys(await liveSessions(true)))
}

const OPEN_ERROR: ActionError = { code: 'session-open' }

let reportProgress: (done: number, total: number) => void = () => {}

/** Receives how many of the paths of the running deletion have been handled. */
export function onDeleteProgress(cb: (done: number, total: number) => void): void {
  reportProgress = cb
}

/**
 * Moves paths to the Recycle Bin a few at a time (each move takes a fraction of a second, and a leftover check
 * can list hundreds), reporting progress. Folders emptied by it are removed afterwards when `pruneParents` is set;
 * rmdir refuses a folder that still has files. Returns the paths that could not be moved.
 */
async function trashPaths(paths: string[], pruneParents = false): Promise<string[]> {
  const failed: string[] = []
  let next = 0
  let done = 0
  reportProgress(0, paths.length)
  const worker = async () => {
    while (next < paths.length) {
      const path = paths[next++]
      await shell.trashItem(path).catch(() => failed.push(path))
      reportProgress(++done, paths.length)
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, paths.length) }, worker))
  if (pruneParents) for (const dir of new Set(paths.map((p) => dirname(p)))) await removeIfEmpty(dir)
  return failed
}

/** Folders that hold every session's entries; they stay even when empty. */
const SHARED_ROOTS = new Set(
  [CLAUDE_DIR, PROJECTS_DIR, join(tmpdir(), 'claude'), ...['file-history', 'session-env', 'tasks', 'debug', 'paste-cache'].map((n) => join(CLAUDE_DIR, n))].map((p) =>
    p.toLowerCase(),
  ),
)

/**
 * Removes a folder left empty. rmdir refuses a folder that still has files, but it removes a junction or symlink
 * whatever its target holds, so links are left alone.
 */
async function removeIfEmpty(dir: string): Promise<void> {
  if (SHARED_ROOTS.has(dir.toLowerCase())) return
  try {
    const st = await fs.lstat(dir)
    if (st.isDirectory() && !st.isSymbolicLink()) await fs.rmdir(dir)
  } catch {
    /* gone, or not empty */
  }
}

async function sizeOf(path: string): Promise<number | null> {
  let st
  try {
    st = await fs.lstat(path)
  } catch {
    return null
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return st.size
  let total = 0
  const entries = await fs.readdir(path, { withFileTypes: true }).catch(() => [])
  for (const e of entries) {
    total += (await sizeOf(join(path, e.name))) ?? 0
  }
  return total
}

/**
 * Claude Code's temporary folder for a project: `%TEMP%\claude\<hash>`, the hash being the first 16 hex digits of
 * the SHA-256 of the lower-cased projects folder name. Older versions used the folder name itself.
 */
function tempDirNames(dir: string): string[] {
  return [createHash('sha256').update(dir.toLowerCase()).digest('hex').slice(0, 16), dir]
}

/**
 * Everything that belongs to one session file. Project memory is deliberately not included. Folders named after
 * the session are listed only for a session id: a stray file such as `memory.jsonl` in a project folder must not
 * turn `<project>\memory` into something to delete.
 */
function versionPaths(v: SessionVersion): { path: string; kind: DeleteKind }[] {
  if (!/^[\w-]+$/.test(v.id)) return []
  const paths: { path: string; kind: DeleteKind }[] = [{ path: join(PROJECTS_DIR, v.dir, v.id + '.jsonl'), kind: 'sessions' }]
  if (!SESSION_ID.test(v.id)) return paths
  paths.push(
    { path: join(PROJECTS_DIR, v.dir, v.id), kind: 'artifacts' }, // subagents, tool-results, custom-title.json
    { path: join(CLAUDE_DIR, 'file-history', v.id), kind: 'history' }, // pre-edit backups used by /rewind
    { path: join(CLAUDE_DIR, 'session-env', v.id), kind: 'artifacts' },
    { path: join(CLAUDE_DIR, 'tasks', v.id), kind: 'artifacts' }, // task lists
    { path: join(CLAUDE_DIR, 'debug', v.id + '.txt'), kind: 'artifacts' },
    // per-session scratchpad, background task output, pasted images
    ...tempDirNames(v.dir).map((name) => ({ path: join(tmpdir(), 'claude', name, v.id), kind: 'temp' as const })),
  )
  return paths
}

async function existing(paths: { path: string; kind: DeleteKind }[]): Promise<DeleteItem[]> {
  const out: DeleteItem[] = []
  const seen = new Set<string>()
  for (const { path, kind } of paths) {
    if (seen.has(path.toLowerCase())) continue
    seen.add(path.toLowerCase())
    const bytes = await sizeOf(path)
    if (bytes !== null) out.push({ path, bytes, kind })
  }
  return out
}

function targetVersions(projects: ProjectSummary[], target: DeleteTarget): SessionVersion[] {
  if (target.kind === 'session') return findSession(projects, target.projectKey, target.id)?.family.versions ?? []
  return projects.find((p) => p.key === target.projectKey)?.sessions.flatMap((s) => s.versions) ?? []
}

export async function planDelete(projects: ProjectSummary[], target: DeleteTarget): Promise<DeletePlan> {
  if (target.kind === 'residue') {
    if (isGrokKey(target.projectKey)) return (await planGrokResidue(projects)).plan
    if (isAgyKey(target.projectKey)) return (await planAgyResidue()).plan
    return isCodexKey(target.projectKey) ? (await planCodexResidue()).plan : (await planClaudeResidue(projects)).plan
  }
  if (isGrokKey(target.projectKey)) return (await planGrokDelete(projects, target)).plan
  if (isAgyKey(target.projectKey)) return (await planAgyDelete(projects, target)).plan
  if (isCodexKey(target.projectKey)) return (await planCodexDelete(projects, target)).plan
  return (await planClaudeDelete(projects, target)).plan
}

async function planClaudeDelete(projects: ProjectSummary[], target: DeleteTarget) {
  const versions = targetVersions(projects, target)
  const project = projects.find((p) => p.key === target.projectKey)
  // Only the folder Claude Code keys this project's memory on, and only when no other listed project shares it:
  // sessions started in subfolders of one repository use the same memory folder. Copies of a conversation can
  // live in another project's folder, and that folder's memory belongs to the other project.
  const memoryDir: { path: string; kind: DeleteKind }[] =
    target.kind === 'project' && project && !projects.some((p) =>
      p.source === 'claude' && p.key !== project.key && projectMemoryDir(p.path).toLowerCase() === projectMemoryDir(project.path).toLowerCase(),
    ) ? [{ path: projectMemoryDir(project.path), kind: 'memory' }] : []
  const items = await existing([...versions.flatMap(versionPaths), ...memoryDir])
  const live = await liveSessionIds()
  const blocked = versions.some((v) => live.has(v.id)) ? OPEN_ERROR : undefined
  // Prompts Claude Code keeps for recalling earlier input. The file is appended to by every running session, so
  // it is only rewritten while none is open.
  const ids = new Set(versions.map((v) => v.id))
  const prompts = live.size ? null : await planPromptHistory((id) => ids.has(id))
  if (prompts?.lines) items.push({ path: PROMPT_HISTORY, bytes: prompts.bytes, kind: 'cache' }, ...(await existing(prompts.pastes.map((path) => ({ path, kind: 'cache' })))))
  return { plan: { items, blocked } as DeletePlan, ids }
}

/** Paths the user saw in the dialog, lower-cased; null when the caller did not pass any */
type Confirmed = Set<string> | null
const PLAN_CHANGED: ActionResult = { ok: false, error: { code: 'plan-changed' } }

/** Whether the plan about to run names a path of a chosen kind that the user was not shown. */
function planGrew(plan: DeletePlan, kinds: DeleteKind[], confirmed: Confirmed): boolean {
  return !!confirmed && plan.items.some((i) => kinds.includes(i.kind) && !confirmed.has(i.path.toLowerCase()))
}

/**
 * The plan is recomputed here and filtered by kind; paths are never taken from the renderer. `confirmed` holds the
 * paths the user saw when confirming. Each run checks the very plan it is about to execute against them: when
 * that plan names anything else (a version added since, another conversation that joined the project), nothing is
 * deleted and the dialog shows the new plan.
 */
export async function runDelete(
  projects: ProjectSummary[],
  target: DeleteTarget,
  kinds: DeleteKind[],
  confirmed?: string[],
): Promise<ActionResult> {
  const seen: Confirmed = confirmed ? new Set(confirmed.map((p) => p.toLowerCase())) : null
  if (target.kind === 'residue') {
    if (isGrokKey(target.projectKey)) return runGrokResidue(projects, kinds, seen)
    if (isAgyKey(target.projectKey)) return runAgyResidue(kinds, seen)
    return isCodexKey(target.projectKey) ? runCodexResidue(kinds, seen) : runClaudeResidue(projects, kinds, seen)
  }
  if (isGrokKey(target.projectKey)) return runGrokDelete(projects, target, seen)
  if (isAgyKey(target.projectKey)) return runAgyDelete(projects, target, kinds, seen)
  if (isCodexKey(target.projectKey)) return runCodexDelete(projects, target, kinds, seen)
  const { plan, ids } = await planClaudeDelete(projects, target)
  if (plan.blocked) return { ok: false, error: plan.blocked }
  if (planGrew(plan, kinds, seen)) return PLAN_CHANGED
  // The `cache` kind is the prompt history and its pasted text, which are rewritten rather than moved as they are.
  const failed = await trashPaths(plan.items.filter((i) => kinds.includes(i.kind) && i.kind !== 'cache').map((i) => i.path))
  if (kinds.includes('cache')) failed.push(...(await prunePromptHistory((id) => ids.has(id), plan)))
  return failed.length ? { ok: false, error: { code: 'trash-failed', files: failed } } : { ok: true }
}

// ---- Claude Code prompt history ----------------------------------------------

/** One line per prompt typed in any session: the text, its session and project, and references to pasted text. */
const PROMPT_HISTORY = join(CLAUDE_DIR, 'history.jsonl')
const PASTE_CACHE = join(CLAUDE_DIR, 'paste-cache')

interface PromptLine {
  sessionId?: string
  pastedContents?: Record<string, { contentHash?: string } | null>
}

function promptLine(line: string): PromptLine | null {
  try {
    const r: unknown = JSON.parse(line)
    return r && typeof r === 'object' ? (r as PromptLine) : null
  } catch {
    return null
  }
}

const pasteHashes = (line: PromptLine | null): string[] =>
  Object.values(line?.pastedContents ?? {})
    .map((p) => p?.contentHash)
    .filter((h): h is string => !!h && /^[0-9a-f]+$/i.test(h))

/**
 * Lines of the prompt history that belong to sessions `drop` accepts, by their `sessionId` field alone, and the
 * pasted-text files only those lines refer to.
 */
async function planPromptHistory(drop: (id: string) => boolean): Promise<{ lines: number; bytes: number; pastes: string[] } | null> {
  let lines = 0
  let bytes = 0
  const dropped = new Set<string>()
  const kept = new Set<string>()
  try {
    await readLines(PROMPT_HISTORY, 0, (raw) => {
      const line = promptLine(raw.toString('utf8'))
      const gone = !!line?.sessionId && drop(line.sessionId)
      if (gone) {
        lines++
        bytes += raw.length + 1
      }
      for (const h of pasteHashes(line)) (gone ? dropped : kept).add(h)
    })
  } catch {
    return null
  }
  return { lines, bytes, pastes: [...dropped].filter((h) => !kept.has(h)).map((h) => join(PASTE_CACHE, h + '.txt')) }
}

/**
 * Rewrites the prompt history without the lines of the given sessions, after copying it to a backup folder, and
 * moves the pasted-text files of `plan` that no remaining line refers to to the Recycle Bin. Returns what could
 * not be changed.
 */
async function prunePromptHistory(drop: (id: string) => boolean, plan: DeletePlan): Promise<string[]> {
  if (!plan.items.some((i) => i.path === PROMPT_HISTORY)) return []
  try {
    // A session started since the plan appends to this file.
    if ((await liveSessionIds()).size) return [PROMPT_HISTORY]
    const before = await fs.stat(PROMPT_HISTORY)
    const lines = (await fs.readFile(PROMPT_HISTORY, 'utf8')).split('\n')
    const kept = lines.filter((l) => {
      const id = promptLine(l)?.sessionId
      return !(id && drop(id))
    })
    if (kept.length === lines.length) return []
    const backup = join(app.getPath('userData'), 'claude-backups', new Date().toISOString().replace(/[:.]/g, '-'))
    await fs.mkdir(backup, { recursive: true })
    await fs.copyFile(PROMPT_HISTORY, join(backup, basename(PROMPT_HISTORY)))
    const temp = `${PROMPT_HISTORY}.${process.pid}.tmp`
    await fs.writeFile(temp, kept.join('\n'))
    const now = await fs.stat(PROMPT_HISTORY)
    if (now.size !== before.size || now.mtimeMs !== before.mtimeMs) {
      await fs.rm(temp, { force: true })
      return [PROMPT_HISTORY]
    }
    await fs.rename(temp, PROMPT_HISTORY)
    const still = new Set(kept.flatMap((l) => pasteHashes(promptLine(l))))
    const planned = plan.items.filter((i) => i.kind === 'cache' && i.path !== PROMPT_HISTORY).map((i) => i.path)
    return await trashPaths(planned.filter((path) => !still.has(basename(path, '.txt')) && existsSync(path)))
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? [] : [PROMPT_HISTORY]
  }
}

/**
 * Markers a running Claude Code puts on its child processes. They reach this app when it was started from a
 * Claude Code session; a resumed session that inherits them treats itself as that session's child and turns
 * off transcript saving; CLAUDE_EFFORT would also pin the parent's effort level. The messaging socket and
 * token belong to the parent session only. User settings such as CLAUDE_CONFIG_DIR must pass through, so only
 * these names are removed.
 */
const PARENT_SESSION_VARS = [
  'CLAUDECODE',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
]

function withoutParentSession(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const drop = new Set(PARENT_SESSION_VARS)
  // Windows env names are case-insensitive.
  return Object.fromEntries(Object.entries(env).filter(([k]) => !drop.has(k.toUpperCase())))
}

/**
 * Opens a Windows Terminal tab in `cwd` running `command` in PowerShell, which stays open after Claude exits
 * so the tab does not vanish.
 */
async function launchInTerminal(cwd: string, command: string): Promise<ActionResult> {
  if (!existsSync(cwd)) return { ok: false, error: { code: 'directory-missing', path: cwd } }
  // wt.exe splits its whole command line at ';' into separate tabs; '\;' passes a literal semicolon.
  const wtArg = (s: string) => s.replace(/;/g, '\\;')
  const child = spawn('wt.exe', ['-d', wtArg(cwd), 'pwsh', '-NoExit', '-Command', command], {
    env: withoutParentSession(process.env),
    detached: true,
    stdio: 'ignore',
  })
  return await new Promise<ActionResult>((resolve) => {
    child.once('error', (e) => resolve({ ok: false, error: { code: 'terminal-failed', detail: e.message } }))
    child.once('spawn', () => {
      child.unref()
      resolve({ ok: true })
    })
  })
}

/** `claude --resume` for a conversation not already open elsewhere. */
export async function openInTerminal(
  projects: ProjectSummary[],
  projectKey: string,
  id: string,
): Promise<ActionResult> {
  const hit = findSession(projects, projectKey, id)
  // Codex and Antigravity conversations are continued in their own apps.
  if (!hit || isCodexKey(projectKey) || isAgyKey(projectKey)) return { ok: false, error: { code: 'session-missing' } }
  if (isGrokKey(projectKey)) {
    if (await grokSessionBusy(id)) return { ok: false, error: { code: 'grok-session-open' } }
    return launchInTerminal(hit.project.path, `grok --resume ${id}`)
  }
  const live = await liveSessionIds()
  if (hit.family.versions.some((v) => live.has(v.id))) return { ok: false, error: OPEN_ERROR }
  // Resume the primary file: it holds the most complete copy of the conversation.
  return launchInTerminal(hit.project.path, `claude --resume ${hit.family.id}`)
}

/** A new Claude Code conversation in the project directory. */
export async function openProjectInTerminal(projects: ProjectSummary[], projectKey: string): Promise<ActionResult> {
  const project = projects.find((p) => p.key === projectKey)
  if (!project || project.source === 'codex' || project.source === 'antigravity') return { ok: false, error: { code: 'project-missing' } }
  return launchInTerminal(project.path, project.source === 'grok' ? 'grok' : 'claude')
}

/** Mirrors /rename: appends a custom-title record and rewrites <id>/custom-title.json. */
export async function renameSession(
  projects: ProjectSummary[],
  projectKey: string,
  id: string,
  title: string,
): Promise<ActionResult> {
  const name = title.trim()
  if (!name) return { ok: false, error: { code: 'name-empty' } }
  const hit = findSession(projects, projectKey, id)
  if (!hit || hit.project.source !== 'claude') return { ok: false, error: { code: 'session-missing' } }
  // The list shows the primary file's title, so that is the file to rename.
  const v = hit.family.versions.find((x) => x.id === hit.family.id) ?? hit.version
  // A running session re-appends its in-memory title and would undo the rename.
  if ((await liveSessionIds()).has(v.id)) return { ok: false, error: OPEN_ERROR }

  const file = join(PROJECTS_DIR, v.dir, v.id + '.jsonl')
  try {
    const fh = await fs.open(file, 'r')
    let lead = ''
    try {
      const { size } = await fh.stat()
      if (size > 0) {
        const last = Buffer.alloc(1)
        await fh.read(last, 0, 1, size - 1)
        if (last[0] !== 0x0a) lead = '\n'
      }
    } finally {
      await fh.close()
    }
    await fs.appendFile(file, lead + JSON.stringify({ type: 'custom-title', customTitle: name, sessionId: v.id }) + '\n')
    const dir = join(PROJECTS_DIR, v.dir, v.id)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(join(dir, 'custom-title.json'), JSON.stringify({ customTitle: name }))
    return { ok: true }
  } catch (e) {
    return { ok: false, error: { code: 'rename-failed', detail: (e as Error).message } }
  }
}

// ---- Grok sessions ---------------------------------------------------------

/**
 * Whether a Grok process has the session open, from ~/.grok/active_sessions.json. Its row format is not
 * documented, so any row mentioning the id counts, unless the row names a pid that has exited: Grok cannot
 * prune rows of crashed processes on Windows.
 */
async function grokSessionBusy(id: string): Promise<boolean> {
  let data: unknown
  try {
    data = JSON.parse(await fs.readFile(join(GROK_HOME, 'active_sessions.json'), 'utf8'))
  } catch (e) {
    // No file: no session is open. A file Grok is rewriting can't be read: assume the session may be open.
    return (e as NodeJS.ErrnoException).code !== 'ENOENT'
  }
  if (!data || typeof data !== 'object') return true
  const rows: [string, unknown][] = Array.isArray(data)
    ? data.map((v) => ['', v])
    : data && typeof data === 'object'
      ? Object.entries(data)
      : []
  return rows.some(([key, value]) => {
    if (!(key + JSON.stringify(value)).includes(id)) return false
    const pid = (value as { pid?: unknown } | null)?.pid
    return typeof pid !== 'number' || pidAlive(pid)
  })
}

function run(file: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 120_000, env: withoutParentSession(process.env) }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      resolve({ code, stdout: String(stdout), stderr: String(stderr || (error && code ? error.message : '')) })
    })
  })
}

const lastLine = (text: string): string => text.trim().split(/\r?\n/).pop() ?? ''

/** Sessions to delete, each with the child sessions of its subagents at any depth; recomputed for every run. */
async function grokTargets(projects: ProjectSummary[], target: DeleteTarget) {
  const out: { id: string; dir: string; children: { id: string; dir: string }[] }[] = []
  for (const v of targetVersions(projects, target)) {
    const dir = grokSessionDir(v)
    out.push({ id: v.id, dir, children: await grokDescendants(dir) })
  }
  return out
}

/** Grok sessions are deleted permanently with `grok sessions delete`; nothing of them goes to the Recycle Bin first. */
async function planGrokDelete(projects: ProjectSummary[], target: DeleteTarget) {
  const items: DeleteItem[] = []
  const sessions = await grokTargets(projects, target)
  for (const s of sessions) {
    items.push({ path: s.dir, bytes: (await sizeOf(s.dir)) ?? 0, kind: 'sessions' })
    for (const c of s.children) items.push({ path: c.dir, bytes: (await sizeOf(c.dir)) ?? 0, kind: 'artifacts' })
  }
  const plan: DeletePlan = { items, mode: 'grok' }
  for (const s of sessions.flatMap((s) => [s, ...s.children])) {
    if (await grokSessionBusy(s.id)) return { plan: { ...plan, blocked: { code: 'grok-session-open' } as ActionError }, sessions }
  }
  return { plan, sessions }
}

async function runGrokDelete(projects: ProjectSummary[], target: DeleteTarget, confirmed: Confirmed): Promise<ActionResult> {
  const { plan, sessions } = await planGrokDelete(projects, target)
  if (plan.blocked) return { ok: false, error: plan.blocked }
  if (planGrew(plan, ['sessions', 'artifacts'], confirmed)) return PLAN_CHANGED
  const failures: string[] = []
  for (const session of sessions) {
    if (await grokSessionBusy(session.id)) return { ok: false, error: { code: 'grok-session-open' } }
    const r = await run(grokExecutable(), ['sessions', 'delete', session.id])
    if (r.code !== 0 || existsSync(session.dir)) {
      // The parent is still there: keep its subagents' sessions with it.
      failures.push(lastLine(r.stderr || r.stdout) || session.dir)
      continue
    }
    for (const c of session.children) {
      if (await grokSessionBusy(c.id)) return { ok: false, error: { code: 'grok-session-open' } }
      await run(grokExecutable(), ['sessions', 'delete', c.id])
      // The CLI skips the local folders of hidden subagent sessions; those go to the Recycle Bin instead.
      if (existsSync(c.dir)) {
        if (await grokSessionBusy(c.id)) return { ok: false, error: { code: 'grok-session-open' } }
        await shell.trashItem(c.dir).catch(() => failures.push(c.dir))
      }
    }
    for (const dir of new Set([session.dir, ...session.children.map((c) => c.dir)].map(dirname))) await fs.rmdir(dir).catch(() => undefined)
  }
  return failures.length ? { ok: false, error: { code: 'grok-failed', detail: failures.join('\n') } } : { ok: true }
}

// ---- Codex threads ---------------------------------------------------------

/**
 * Codex Desktop (the MSIX app's Codex.exe) keeps its state file in memory and writes it back, which would
 * restore entries removed while it runs. Its bundled CLI is also named codex.exe and sits in the same package
 * (`…\app\resources\codex.exe`); other tools run that one as an app-server while Desktop is closed, so only a
 * Codex.exe outside `resources` counts. When the check itself fails, Desktop counts as running.
 */
function codexDesktopRunning(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process -Filter "Name='Codex.exe'" -ErrorAction Stop | ForEach-Object { if (!$_.ExecutablePath) { throw 'ExecutablePath unavailable' }; $_.ExecutablePath }`,
      ],
      { windowsHide: true, timeout: 30_000 },
      (error, stdout) =>
        resolve(
          !!error ||
            String(stdout)
              .split(/\r?\n/)
              .some((path) => /\\WindowsApps\\OpenAI\.Codex_/i.test(path) && !/\\resources\\[^\\]+$/i.test(path.trim())),
        ),
    )
  })
}

interface RpcMessage {
  id?: number
  method?: string
  error?: { message?: string }
}

/** How long the app-server may take to answer one request before it counts as hung */
const CODEX_RPC_TIMEOUT = 120_000

/**
 * Deletes threads through Codex's own app-server `thread/delete`: the rollout file and the thread's rows in
 * Codex's databases (index, history projection, logs), subagent threads included. Returns the failures.
 */
async function codexDeleteThreads(ids: string[]): Promise<string[]> {
  const cli = await codexCli()
  return new Promise((resolve) => {
    const child = spawn(cli, ['app-server'], {
      env: withoutParentSession(process.env),
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    })
    const waiting = new Map<number, (m: RpcMessage) => void>()
    let dead: string | null = null
    const fail = (reason: string) => {
      dead ??= reason
      for (const done of waiting.values()) done({ error: { message: reason } })
      waiting.clear()
    }
    let buffer = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        let m: RpcMessage
        try {
          m = JSON.parse(line) as RpcMessage
        } catch {
          continue
        }
        if (m.id === undefined) continue
        if (m.method) {
          // A request from the server (approval, input) has no one to answer it here.
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unavailable' } }) + '\n')
          continue
        }
        waiting.get(m.id)?.(m)
        waiting.delete(m.id)
      }
    })
    child.on('error', (e) => fail(e.message))
    child.stdin.on('error', (e) => fail(e.message))
    child.on('exit', () => fail('Codex app-server exited'))
    let seq = 0
    // The limit is per request. One thread/delete takes about a second against a large history database, so a
    // limit on the whole batch would kill the app-server partway through a few hundred threads.
    const call = (method: string, params: unknown) =>
      new Promise<RpcMessage>((done) => {
        if (dead) return done({ error: { message: dead } })
        const id = ++seq
        const timer = setTimeout(() => {
          fail('timed out')
          child.kill()
        }, CODEX_RPC_TIMEOUT)
        waiting.set(id, (m) => {
          clearTimeout(timer)
          done(m)
        })
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })
    void (async () => {
      const failures: string[] = []
      const init = await call('initialize', { clientInfo: { name: 'agent-history-manager', version: app.getVersion() } })
      if (init.error) failures.push(init.error.message || 'initialize failed')
      else {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n')
        reportProgress(0, ids.length)
        for (const [i, id] of ids.entries()) {
          const r = await call('thread/delete', { threadId: id })
          if (r.error) failures.push(`${id}: ${r.error.message ?? 'failed'}`)
          if (dead) break
          reportProgress(i + 1, ids.length)
        }
      }
      child.stdin.end()
      resolve(failures)
    })()
  })
}

/** Images and working folders; a date folder of projectless workspaces emptied by this goes too. */
async function trashFolders(folders: { path: string; kind: DeleteKind }[]): Promise<string[]> {
  return [
    ...(await trashPaths(folders.filter((f) => f.kind !== 'output').map((f) => f.path))),
    ...(await trashPaths(folders.filter((f) => f.kind === 'output').map((f) => f.path), true)),
  ]
}

const backupRoot = () => join(app.getPath('userData'), 'codex-backups', new Date().toISOString().replace(/[:.]/g, '-'))
const codexStatePath = () => (existsSync(CODEX_GLOBAL_STATE_DB) ? CODEX_GLOBAL_STATE_DB : CODEX_GLOBAL_STATE)

/**
 * Removes the threads from Codex Desktop's state (`.codex-global-state.sqlite`, plus any legacy `.json` / `.bak`
 * copies) and from the name and prompt indexes. Each changed file is copied to a backup folder first and replaced
 * atomically.
 */
async function forgetCodexThreads(ids: string[]): Promise<string[]> {
  const failures: string[] = []
  const dir = backupRoot()
  const replace = async (file: string, next: string) => {
    await fs.mkdir(dir, { recursive: true })
    await fs.copyFile(file, join(dir, basename(file)))
    const temp = `${file}.${process.pid}.tmp`
    await fs.writeFile(temp, next)
    await fs.rename(temp, file)
  }
  if (existsSync(CODEX_GLOBAL_STATE_DB)) {
    const temp = `${CODEX_GLOBAL_STATE_DB}.${process.pid}.tmp`
    try {
      if (existsSync(CODEX_GLOBAL_STATE_DB + '-wal') || existsSync(CODEX_GLOBAL_STATE_DB + '-journal')) {
        throw new Error('unclean sqlite journal')
      }
      const plan = planSqliteStatePrune(CODEX_GLOBAL_STATE_DB, ids)
      if (plan.deletes.length || plan.updates.length) {
        await fs.mkdir(dir, { recursive: true })
        await fs.copyFile(CODEX_GLOBAL_STATE_DB, join(dir, basename(CODEX_GLOBAL_STATE_DB)))
        await fs.copyFile(CODEX_GLOBAL_STATE_DB, temp)
        applySqliteStatePrune(temp, plan)
        await fs.rename(temp, CODEX_GLOBAL_STATE_DB)
      }
    } catch {
      await fs.rm(temp, { force: true }).catch(() => undefined)
      failures.push(CODEX_GLOBAL_STATE_DB)
    }
  }
  for (const file of [CODEX_GLOBAL_STATE, CODEX_GLOBAL_STATE + '.bak']) {
    try {
      if (!existsSync(file)) continue
      const { value, removed } = forgetThreads(JSON.parse(await fs.readFile(file, 'utf8')), ids)
      if (removed) await replace(file, JSON.stringify(value))
    } catch {
      failures.push(file)
    }
  }
  for (const name of ['session_index.jsonl', 'history.jsonl']) {
    const file = join(CODEX_HOME, name)
    try {
      if (!existsSync(file)) continue
      const lines = (await fs.readFile(file, 'utf8')).split('\n')
      const deleting = new Set(ids)
      const kept = lines.filter((l) => {
        try {
          const row = JSON.parse(l) as { id?: string; session_id?: string }
          return !deleting.has(name === 'session_index.jsonl' ? row.id ?? '' : row.session_id ?? '')
        } catch {
          return true
        }
      })
      if (kept.length !== lines.length) await replace(file, kept.join('\n'))
    } catch {
      failures.push(file)
    }
  }
  return failures
}

/** A file or folder that goes with threads, removed only once all of them are gone. */
interface CodexFile extends DeleteItem {
  ids: string[]
}

/** Threads to delete with what goes with them; recomputed for every run, never taken from the renderer. */
async function planCodexDelete(projects: ProjectSummary[], target: DeleteTarget) {
  const top = targetVersions(projects, target).map((v) => v.id)
  const topThreads = top.map(codexThread).filter((t): t is CodexThread => !!t)
  const spawned = [...topThreads, ...codexDescendants(top)]
  // Review threads Codex started beside these. thread/delete removes a thread's subagents but not its reviews.
  const reviews = await codexReviewThreads(spawned.map((t) => t.id))
  const threads = [...spawned, ...reviews]
  // A listed thread without an index row still goes to thread/delete, which finds its rollout file by id.
  const unindexed = top.filter((id) => !topThreads.some((t) => t.id === id))
  const all = [...threads.map((t) => t.id), ...unindexed]
  const state = await readGlobalState(true)
  const items: DeleteItem[] = []
  // Listed even when the rollout file is gone: the thread's index rows still need thread/delete.
  for (const t of threads) items.push({ path: t.rolloutPath || t.id, bytes: (t.rolloutPath && (await sizeOf(t.rolloutPath))) || 0, kind: 'sessions' })
  // Further rollout files named after these threads (`<thread>_<other>`); whatever thread/delete leaves of them is
  // moved to the Recycle Bin afterwards.
  const own = new Set(threads.map((t) => t.rolloutPath.toLowerCase()))
  const ids = new Set(all)
  // Keep copies that refer to another thread unless that thread is also being deleted.
  const extra = (await codexRolloutFiles())
    .filter((f) => ids.has(f.id) && !own.has(f.path.toLowerCase()) && !(f.other && !ids.has(f.other) && codexThread(f.other)))
    .map((f) => ({ path: f.path, id: f.id }))
  for (const { path } of extra) items.push({ path, bytes: (await sizeOf(path)) ?? 0, kind: 'sessions' })
  if (forgetThreads(state, all).removed) items.push({ path: codexStatePath(), bytes: 0, kind: 'sessions' })
  const files: CodexFile[] = []
  for (const id of all) {
    const images = join(CODEX_HOME, 'generated_images', id)
    const bytes = await sizeOf(images)
    if (bytes !== null) files.push({ path: images, bytes, kind: 'artifacts', ids: [id] })
  }
  // A chat Desktop keeps outside any project works in a folder Desktop created for it alone. The folder goes with
  // such a chat, never with a thread that has since been filed under a project, and never while another indexed
  // thread works in it.
  const workspaces = await projectlessWorkspaces(state)
  const assignments = state['thread-project-assignments'] ?? {}
  const projectless = new Set(state['projectless-thread-ids'] ?? [])
  const outputs = state['thread-projectless-output-directories'] ?? {}
  for (const t of threads) {
    const dir = workspaces.contains(t.cwd)
    if (!dir || files.some((f) => f.path.toLowerCase() === dir.toLowerCase())) continue
    if (assignments[t.id]?.projectId || !(projectless.has(t.id) || outputs[t.id])) continue
    const occupants = codexThreadsIn(dir)
    if (occupants === null || occupants.some((id) => !ids.has(id))) continue
    const bytes = await sizeOf(dir)
    if (bytes !== null) files.push({ path: dir, bytes, kind: 'output', ids: occupants })
  }
  items.push(...files.map(({ path, bytes, kind }) => ({ path, bytes, kind })))
  // Without the index nothing here can be trusted: which threads exist, their subagents, who works in a folder.
  const blocked: ActionError | undefined = !codexIndexedIds()
    ? { code: 'codex-failed', detail: 'state index unreadable' }
    : (await codexDesktopRunning())
      ? { code: 'codex-running' }
      : undefined
  const order = [...(await codexDeleteOrder(topThreads)), ...unindexed]
  return { plan: { items, blocked, mode: 'codex' } as DeletePlan, order, reviews: reviews.map((t) => t.id), all, files, extra }
}

async function runCodexDelete(projects: ProjectSummary[], target: DeleteTarget, kinds: DeleteKind[], confirmed: Confirmed): Promise<ActionResult> {
  const { plan, order, reviews, all, files, extra } = await planCodexDelete(projects, target)
  if (plan.blocked) return { ok: false, error: plan.blocked }
  if (planGrew(plan, kinds, confirmed)) return PLAN_CHANGED
  const failures: string[] = []
  let gone: Set<string> | null = null
  if (kinds.includes('sessions') && order.length) {
    failures.push(...(await codexDeleteThreads(order)))
    // Review threads go once every thread they were started for is gone.
    if (!failures.length && reviews.length) failures.push(...(await codexDeleteThreads(reviews)))
    // What Codex deleted, read back from its index: a thread it refused keeps its entries, images and folder.
    const indexed = codexIndexedIds()
    gone = new Set(indexed ? all.filter((id) => !indexed.has(id)) : [])
    if (!gone.size) return { ok: false, error: { code: 'codex-failed', detail: failures.join('\n') || 'thread/delete' } }
    // Desktop's entries and the threads' files go only once Codex has deleted the threads themselves.
    if (await codexDesktopRunning()) return { ok: false, error: { code: 'codex-running' } }
    failures.push(...(await forgetCodexThreads([...gone])))
    for (const { path, id } of extra) if (gone.has(id) && existsSync(path)) await shell.trashItem(path).catch(() => failures.push(path))
  }
  const removable = files.filter((f) => kinds.includes(f.kind) && (!gone || f.ids.every((id) => gone.has(id))))
  failures.push(...(await trashFolders(removable)))
  return failures.length ? { ok: false, error: { code: 'codex-failed', detail: failures.join('\n') } } : { ok: true }
}

/**
 * Leftovers of threads that are no longer listed: rollout files Codex has no index row for (deleted through
 * thread/delete, which also removes their history and log rows), review threads of deleted threads, Desktop state
 * entries of deleted threads, and their output folders and generated images (to the Recycle Bin). Each kind can
 * be kept.
 */
async function planCodexResidue() {
  const residue = await scanCodexResidue()
  // A thread being created may be written before Codex indexes it; nothing that belongs to it counts as left over.
  const recentIds = new Set<string>()
  for (const r of [...residue.rollouts, ...residue.reviews]) if (await recentlyUsed(r.path)) recentIds.add(r.id)
  residue.rollouts = residue.rollouts.filter((r) => !recentIds.has(r.id))
  residue.reviews = residue.reviews.filter((r) => !recentIds.has(r.id))
  residue.stateIds = residue.stateIds.filter((id) => !recentIds.has(id))
  const folders: typeof residue.folders = []
  for (const f of residue.folders) {
    // Image folders are named after their thread; working folders have the threads Desktop recorded them for.
    if (recentIds.has(basename(f.path)) || f.ids?.some((id) => recentIds.has(id)) || (await recentlyUsed(f.path))) continue
    folders.push(f)
  }
  residue.folders = folders
  const items: DeleteItem[] = []
  for (const r of [...residue.rollouts, ...residue.reviews]) items.push({ path: r.path, bytes: (await sizeOf(r.path)) ?? 0, kind: 'sessions' })
  if (residue.stateIds.length) items.push({ path: codexStatePath(), bytes: 0, kind: 'cache' })
  for (const f of residue.folders) items.push({ path: f.path, bytes: (await sizeOf(f.path)) ?? 0, kind: f.kind })
  const blocked: ActionError | undefined = (await codexDesktopRunning()) ? { code: 'codex-running' } : undefined
  return { plan: { items, blocked, mode: 'codex', unchecked: ['unverified'] } as DeletePlan, residue }
}

async function runCodexResidue(kinds: DeleteKind[], confirmed: Confirmed): Promise<ActionResult> {
  const { plan, residue } = await planCodexResidue()
  if (plan.blocked) return { ok: false, error: plan.blocked }
  if (planGrew(plan, kinds, confirmed)) return PLAN_CHANGED
  const failures: string[] = []
  const forget = kinds.includes('cache') ? [...residue.stateIds] : []
  const threads = [...residue.rollouts, ...residue.reviews]
  if (kinds.includes('sessions') && threads.length) {
    const failed = await codexDeleteThreads([...new Set(threads.map((r) => r.id))])
    failures.push(...failed)
    if (failures.length) return { ok: false, error: { code: 'codex-failed', detail: failures.join('\n') } }
    if (await codexDesktopRunning()) return { ok: false, error: { code: 'codex-running' } }
    failures.push(...(await trashPaths(residue.rollouts.map((r) => r.path).filter((p) => existsSync(p)))))
    // A deleted rollout's thread may still be named in Desktop's state.
    if (kinds.includes('cache')) forget.push(...threads.map((r) => r.id))
  }
  if (forget.length) failures.push(...(await forgetCodexThreads(forget)))
  failures.push(...(await trashFolders(residue.folders.filter((x) => kinds.includes(x.kind)))))
  return failures.length ? { ok: false, error: { code: 'codex-failed', detail: failures.join('\n') } } : { ok: true }
}

/**
 * Grok session folders the list does not show (see scanGrokResidue). They hold no listed conversation, so they go
 * to the Recycle Bin instead of `grok sessions delete`; sessions open in Grok are left out.
 */
async function planGrokResidue(projects: ProjectSummary[]) {
  const listed = new Set(projects.filter((p) => p.source === 'grok').flatMap((p) => p.sessions.map((s) => s.id)))
  const folders: { id: string; path: string; kind: 'sessions' | 'artifacts' }[] = []
  const seen = new Set<string>()
  for (const f of await scanGrokResidue(listed)) {
    const related = [f, ...(await grokDescendants(f.path)).map((c) => ({ id: c.id, path: c.dir, kind: 'artifacts' as const }))]
    let protectedSession = false
    for (const c of related) {
      if (await grokSessionBusy(c.id) || await recentlyUsed(c.path)) {
        protectedSession = true
        break
      }
    }
    if (protectedSession) continue
    for (const c of related) {
      if (seen.has(c.path.toLowerCase())) continue
      seen.add(c.path.toLowerCase())
      folders.push(c)
    }
  }
  const items: DeleteItem[] = []
  for (const f of folders) items.push({ path: f.path, bytes: (await sizeOf(f.path)) ?? 0, kind: f.kind })
  return { plan: { items } as DeletePlan, folders }
}

async function runGrokResidue(projects: ProjectSummary[], kinds: DeleteKind[], confirmed: Confirmed): Promise<ActionResult> {
  const { plan, folders } = await planGrokResidue(projects)
  if (planGrew(plan, kinds, confirmed)) return PLAN_CHANGED
  for (const f of folders) if (await grokSessionBusy(f.id)) return { ok: false, error: { code: 'grok-session-open' } }
  // The working-folder level under ~/.grok/sessions goes too once its last session is gone.
  const failures = await trashPaths(folders.filter((x) => kinds.includes(x.kind)).map((f) => f.path), true)
  return failures.length ? { ok: false, error: { code: 'trash-failed', files: failures } } : { ok: true }
}

// ---- Claude Code leftovers ---------------------------------------------------

const RECENT_MS = 24 * 3_600_000

async function hasConversation(file: string): Promise<boolean> {
  try {
    let found = false
    const offset = await readLines(file, 0, (line) => {
      if (found) return
      try {
        const r = JSON.parse(line.toString('utf8')) as RawRecord
        found = r.type === 'assistant' || (r.type === 'user' && classifyUser(r)?.kind === 'prompt')
      } catch {
        found = true
      }
    })
    return found || offset < (await fs.stat(file)).size
  } catch {
    return true
  }
}

/** Whether the path, or anything up to two levels inside it, changed within RECENT_MS. */
async function recentlyUsed(path: string, depth = 2): Promise<boolean> {
  try {
    const st = await fs.lstat(path)
    if (Date.now() - st.mtimeMs < RECENT_MS) return true
    if (!st.isDirectory() || depth === 0) return false
    for (const e of await fs.readdir(path)) if (await recentlyUsed(join(path, e), depth - 1)) return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT'
  }
  return false
}

async function dirNames(path: string): Promise<string[]> {
  try {
    return (await fs.readdir(path, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    return []
  }
}

/**
 * Files the list does not account for: session files without a prompt (with everything versionPaths names for
 * them), and per-session folders whose session file is gone: subagent and tool output, /rewind backups,
 * session-env, temporary workspaces. Project folders without any session are listed too; their memory starts
 * unchecked. Sessions open in Claude Code are skipped.
 */
async function planClaudeResidue(projects: ProjectSummary[]) {
  const listed = new Set(projects.filter((p) => p.source === 'claude').flatMap((p) => p.sessions.flatMap((s) => s.versions.map((v) => v.id))))
  const live = await liveSessionIds()
  const known = new Set<string>()
  const copies = new Map<string, number>()
  const empty: SessionVersion[] = []
  const memoryDirs = new Set(projects.filter((p) => p.source === 'claude').map((p) => projectMemoryDir(p.path).toLowerCase()))
  /** Project folders with a session open in Claude Code */
  const liveDirs = new Set<string>()
  const paths: { path: string; kind: DeleteKind }[] = []
  const folders: { dir: string; names: string[]; ids: string[] }[] = []
  for (const dir of await dirNames(PROJECTS_DIR)) {
    const names = await fs.readdir(join(PROJECTS_DIR, dir))
    const ids = names.filter((n) => n.endsWith('.jsonl')).map((n) => n.slice(0, -6))
    folders.push({ dir, names, ids })
    for (const id of ids) {
      known.add(id)
      copies.set(id, (copies.get(id) ?? 0) + 1)
    }
    if ([...ids, ...names].some((id) => live.has(id))) for (const name of tempDirNames(dir)) liveDirs.add(name.toLowerCase())
  }
  const orphan = (id: string) => SESSION_ID.test(id) && !known.has(id) && !live.has(id)
  for (const { dir, names, ids } of folders) {
    if (!ids.length) {
      // A project without sessions: only its memory has value, so that starts unchecked.
      if (liveDirs.has(dir.toLowerCase())) continue
      // Only what Claude Code puts there: per-session folders and the memory folder. Other files are not ours.
      for (const n of names) {
        const path = join(PROJECTS_DIR, dir, n)
        if (n.toLowerCase() === 'memory') {
          if (!memoryDirs.has(path.toLowerCase()) && !(await memoryInUse(path, known))) paths.push({ path, kind: 'memory' })
        } else if (orphan(n)) paths.push({ path, kind: 'artifacts' })
      }
      continue
    }
    for (const id of ids) {
      // Unlisted because no prompt was typed; one Claude answered (a slash command or skill run) is a conversation.
      const file = join(PROJECTS_DIR, dir, id + '.jsonl')
      if (!listed.has(id) && !live.has(id) && !(await recentlyUsed(file)) && !(await hasConversation(file))) {
        empty.push({ id, dir, title: '', lastActivity: 0, promptCount: 0 })
      }
    }
    for (const n of names) {
      if (orphan(n)) paths.push({ path: join(PROJECTS_DIR, dir, n), kind: 'artifacts' })
    }
  }
  const emptyCopies = new Map<string, number>()
  for (const v of empty) emptyCopies.set(v.id, (emptyCopies.get(v.id) ?? 0) + 1)
  for (const v of empty) {
    // Rewind backups and sidecars can still be used by a nonempty copy in another project folder. The temporary
    // folders of a project with an open session stay: that session may be using one under another id.
    const shared = emptyCopies.get(v.id) !== copies.get(v.id)
    const open = liveDirs.has(v.dir.toLowerCase())
    paths.push(...versionPaths(v).filter((p) => p.kind === 'sessions' || !(shared || (open && p.kind === 'temp'))))
  }
  for (const id of (await dirNames(join(CLAUDE_DIR, 'file-history'))).filter(orphan)) paths.push({ path: join(CLAUDE_DIR, 'file-history', id), kind: 'history' })
  for (const id of (await dirNames(join(CLAUDE_DIR, 'session-env'))).filter(orphan)) paths.push({ path: join(CLAUDE_DIR, 'session-env', id), kind: 'artifacts' })
  for (const id of (await dirNames(join(CLAUDE_DIR, 'tasks'))).filter(orphan)) paths.push({ path: join(CLAUDE_DIR, 'tasks', id), kind: 'artifacts' })
  for (const name of await fs.readdir(join(CLAUDE_DIR, 'debug')).catch(() => [] as string[])) {
    if (name.endsWith('.txt') && orphan(name.slice(0, -4))) paths.push({ path: join(CLAUDE_DIR, 'debug', name), kind: 'artifacts' })
  }
  const temp = join(tmpdir(), 'claude')
  for (const dir of await dirNames(temp)) {
    // A running Claude Code keeps its own temporary folder under an id that is not its transcript's after a
    // resume, so nothing in the project folder of an open session counts as left over.
    if (liveDirs.has(dir.toLowerCase())) continue
    for (const id of (await dirNames(join(temp, dir))).filter(orphan)) paths.push({ path: join(temp, dir, id), kind: 'temp' })
  }
  const seen = new Set<string>()
  const unique: typeof paths = []
  for (const p of paths) {
    if (seen.has(p.path.toLowerCase())) continue
    seen.add(p.path.toLowerCase())
    // Anything touched in the last day may belong to a session that is starting or still running.
    if (!(await recentlyUsed(p.path))) unique.push(p)
  }
  const items = await existing(unique)
  // Prompts of sessions whose file is gone; the history is only rewritten while no session is open.
  const gone = (id: string) => SESSION_ID.test(id) && !known.has(id)
  const prompts = live.size ? null : await planPromptHistory(gone)
  if (prompts?.lines) items.push({ path: PROMPT_HISTORY, bytes: prompts.bytes, kind: 'cache' }, ...(await existing(prompts.pastes.map((path) => ({ path, kind: 'cache' })))))
  return { plan: { items, unchecked: ['memory', 'cache'] } as DeletePlan, items, gone }
}

/** Whether a memory folder holds a memory written by a session that still exists. */
async function memoryInUse(dir: string, sessions: Set<string>): Promise<boolean> {
  try {
    for (const name of await fs.readdir(dir)) {
      if (!/\.md$/i.test(name)) continue
      const head = (await fs.readFile(join(dir, name), 'utf8')).slice(0, 4096)
      const origin = /^\s*originSessionId:\s*["']?([0-9a-f-]{36})/m.exec(head)?.[1]
      if (origin && sessions.has(origin)) return true
    }
  } catch {
    return true
  }
  return false
}

async function runClaudeResidue(projects: ProjectSummary[], kinds: DeleteKind[], confirmed: Confirmed): Promise<ActionResult> {
  const { plan, items, gone } = await planClaudeResidue(projects)
  if (planGrew(plan, kinds, confirmed)) return PLAN_CHANGED
  // A project or temp-workspace folder emptied by this goes too.
  const failed = await trashPaths(items.filter((i) => kinds.includes(i.kind) && i.kind !== 'cache').map((i) => i.path), true)
  if (kinds.includes('cache')) failed.push(...(await prunePromptHistory(gone, plan)))
  return failed.length ? { ok: false, error: { code: 'trash-failed', files: failed } } : { ok: true }
}

// ---- Antigravity conversations ----------------------------------------------------

/**
 * Whether Antigravity Desktop is running. Its language server keeps the conversation index in memory and writes
 * it back, and holds conversations open. The server is also started by other products under the same file name,
 * so it counts only when started for Desktop's data folder. When the check itself fails, Desktop counts as
 * running.
 */
function agyDesktopRunning(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process -Filter "Name='Antigravity.exe' OR Name='language_server.exe'" -ErrorAction Stop | ForEach-Object { "$($_.Name)|$($_.ExecutablePath)|$($_.CommandLine)" }`,
      ],
      { windowsHide: true, timeout: 30_000 },
      (error, stdout) =>
        resolve(
          !!error ||
            String(stdout)
              .split(/\r?\n/)
              .some((line) => {
                const [name, path = '', ...rest] = line.trim().split('|')
                if (/^Antigravity\.exe$/i.test(name)) return true
                if (!/^language_server\.exe$/i.test(name)) return false
                const command = rest.join('|')
                return command ? new RegExp(`--app_data_dir[= ]"?${AGY_DESKTOP_HOME}("|\\s|$)`).test(command) : /\\antigravity\\/i.test(path)
              }),
        ),
    )
  })
}

const agyStoragePath = () => join(app.getPath('appData'), 'Antigravity', 'app_storage.json')

async function readAgyStorage(): Promise<Record<string, unknown> | null> {
  try {
    const v: unknown = JSON.parse(await fs.readFile(agyStoragePath(), 'utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** Removes the conversations' entries from Desktop's UI storage, after copying the file to a backup folder. */
async function forgetAgyConversations(drop: (id: string) => boolean): Promise<string[]> {
  const file = agyStoragePath()
  try {
    const before = await fs.stat(file)
    const storage = await readAgyStorage()
    if (!storage) return [file]
    const { value, removed } = pruneAgyStorage(storage, drop)
    if (!removed) return []
    const backup = join(app.getPath('userData'), 'agy-backups', new Date().toISOString().replace(/[:.]/g, '-'))
    await fs.mkdir(backup, { recursive: true })
    await fs.copyFile(file, join(backup, basename(file)))
    const temp = `${file}.${process.pid}.tmp`
    await fs.writeFile(temp, JSON.stringify(value, null, 2))
    const now = await fs.stat(file)
    if (now.size !== before.size || now.mtimeMs !== before.mtimeMs) {
      await fs.rm(temp, { force: true })
      return [file]
    }
    await fs.rename(temp, file)
    return []
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? [] : [file]
  }
}

interface AgyHomeTarget {
  home: string
  /** Conversations named in the request */
  top: string[]
  /** Those and the subagent conversations below them */
  all: string[]
}

/**
 * Conversations to delete per data folder, each with its subagent conversations; recomputed for every run.
 * `agy conversations clean` deletes a conversation's database and index rows with those of its subagents, and
 * leaves the `brain/<id>/` folders (uploads, artifacts, tool output, transcripts), which go to the Recycle Bin
 * once their conversation is gone.
 */
async function planAgyDelete(projects: ProjectSummary[], target: DeleteTarget): Promise<{ plan: DeletePlan; homes: AgyHomeTarget[] }> {
  const byHome = new Map<string, string[]>()
  for (const v of targetVersions(projects, target)) {
    if (AGY_ID.test(v.id)) byHome.set(v.dir, [...(byHome.get(v.dir) ?? []), v.id])
  }
  const items: DeleteItem[] = []
  const homes: AgyHomeTarget[] = []
  let blocked: ActionError | undefined
  const push = async (path: string, kind: DeleteKind) => {
    const bytes = await sizeOf(path)
    if (bytes !== null) items.push({ path, bytes, kind })
  }
  for (const [home, top] of byHome) {
    const rows = readAgySummaries(home)
    // Without the index the subagent conversations are unknown, and their folders would be left behind.
    if (!rows) {
      blocked ??= { code: 'agy-failed', detail: join(agyHomeDir(home), 'conversation_summaries.db') }
      continue
    }
    const children = agyDescendants(rows, top)
    const all = [...top, ...children.map((c) => c.id)]
    homes.push({ home, top, all })
    if (rows.some((c) => all.includes(c.id) && c.running)) blocked ??= { code: 'agy-session-open' }
    const ownBrain = await agyOwnFolder(home, 'brain')
    for (const id of all) {
      for (const path of agyConversationFiles(home, id)) await push(path, 'sessions')
      if (ownBrain) await push(agyBrainDir(home, id), 'artifacts')
    }
  }
  if (homes.some((h) => h.home === AGY_DESKTOP_HOME)) {
    const ids = new Set(homes.filter((h) => h.home === AGY_DESKTOP_HOME).flatMap((h) => h.all))
    const storage = await readAgyStorage()
    if (storage && pruneAgyStorage(storage, (id) => ids.has(id)).removed) items.push({ path: agyStoragePath(), bytes: 0, kind: 'cache' })
    if (await agyDesktopRunning()) blocked = { code: 'agy-running' }
  }
  return { plan: { items, blocked, mode: 'agy' }, homes }
}

/** Runs `agy conversations clean` for the ids, in batches that fit a command line. Returns what it reported as failed. */
async function agyClean(home: string, ids: string[]): Promise<string[]> {
  const failures: string[] = []
  for (let i = 0; i < ids.length; i += 200) {
    const r = await run(agyExecutable(), ['--app_data_dir', home, 'conversations', 'clean', '-y', ...ids.slice(i, i + 200)])
    if (r.code !== 0) failures.push(lastLine(r.stderr || r.stdout) || 'agy conversations clean')
  }
  return failures
}

/** Ids that still have a file in the data folder's `conversations`; null when that cannot be read. */
async function agyStored(home: string): Promise<Set<string> | null> {
  try {
    return await agyStoredIds(home)
  } catch {
    return null
  }
}

/**
 * What goes once conversations are gone: `brain/<id>` to the Recycle Bin, and an empty `worktrees/<id>` removed.
 * Which of `ids` are gone is read back from the data folder; a conversation the CLI kept, in whatever form it is
 * stored, keeps its folders.
 */
async function trashAgyFolders(home: string, ids: string[], brain: boolean): Promise<{ failures: string[]; gone: string[] }> {
  const stored = await agyStored(home)
  if (!stored) return { failures: [join(agyHomeDir(home), 'conversations')], gone: [] }
  const gone = ids.filter((id) => !stored.has(id))
  const failures = brain && (await agyOwnFolder(home, 'brain')) ? await trashPaths(gone.map((id) => agyBrainDir(home, id)).filter((p) => existsSync(p))) : []
  // A worktree folder with files in it is a git worktree of one of the user's repositories; it stays.
  if (await agyOwnFolder(home, 'worktrees')) for (const id of gone) await removeIfEmpty(join(agyHomeDir(home), 'worktrees', id))
  return { failures, gone }
}

async function runAgyDelete(projects: ProjectSummary[], target: DeleteTarget, kinds: DeleteKind[], confirmed: Confirmed): Promise<ActionResult> {
  const { plan, homes } = await planAgyDelete(projects, target)
  if (plan.blocked) return { ok: false, error: plan.blocked }
  if (planGrew(plan, kinds, confirmed)) return PLAN_CHANGED
  // Folders and UI entries belong to conversations that still exist otherwise.
  if (!kinds.includes('sessions')) return { ok: true }
  const failures: string[] = []
  const removed = new Set<string>()
  for (const { home, top, all } of homes) {
    const before = await agyStored(home)
    if (!before) {
      failures.push(join(agyHomeDir(home), 'conversations'))
      continue
    }
    failures.push(...(await agyClean(home, top.filter((id) => before.has(id)))))
    // Subagent conversations the CLI did not take with their parent (it links them in its own way) go next,
    // but only once every conversation they hang from is gone.
    const after = await agyStored(home)
    const left = after ? all.filter((id) => after.has(id)) : []
    if (left.length && !top.some((id) => left.includes(id))) failures.push(...(await agyClean(home, left)))
    const done = await trashAgyFolders(home, all, kinds.includes('artifacts'))
    failures.push(...done.failures)
    for (const id of done.gone) removed.add(id)
    const kept = all.filter((id) => !done.gone.includes(id))
    if (kept.length && !failures.length) failures.push(...kept.map((id) => agyConversationDb(home, id)))
  }
  if (kinds.includes('cache') && removed.size) {
    if (await agyDesktopRunning()) return { ok: false, error: { code: 'agy-running' } }
    failures.push(...(await forgetAgyConversations((id) => removed.has(id))))
  }
  return failures.length ? { ok: false, error: { code: 'agy-failed', detail: failures.join('\n') } } : { ok: true }
}

/**
 * What deleted Antigravity conversations left behind, per data folder: subagent conversations whose parent is
 * gone, `brain/<id>` folders and per-conversation files of conversations that have no file left in
 * `conversations/`, and entries of Desktop's UI storage for conversations that exist in no data folder.
 * Left alone: conversations the index says are being worked on, anything changed in the last day, and a data
 * folder whose index cannot be read (nothing there can be told from a conversation in use).
 */
async function planAgyResidue() {
  const items: DeleteItem[] = []
  const orphans: { home: string; ids: string[]; all: string[] }[] = []
  const names = await agyHomes()
  const homes: { home: string; stored: Set<string>; rows: AgyConversation[] | null }[] = []
  for (const home of names) homes.push({ home, stored: await agyStoredIds(home), rows: readAgySummaries(home) })
  const stored = new Set(homes.flatMap((h) => [...h.stored]))
  const busy = new Set(homes.flatMap((h) => (h.rows ?? []).filter((c) => c.running).map((c) => c.id)))
  const indexed = homes.every((h) => h.rows)
  const recent = async (home: string, id: string): Promise<boolean> => {
    for (const path of [...agyConversationFiles(home, id), agyBrainDir(home, id)]) if (await recentlyUsed(path)) return true
    return false
  }
  for (const { home, stored: here, rows } of homes) {
    if (!rows) continue
    for (const c of rows) {
      if (!c.parentId || !here.has(c.id) || here.has(c.parentId)) continue
      // The orphan and everything below it are judged together: one busy or recent member keeps the group.
      const all = [c.id, ...agyDescendants(rows, [c.id]).map((d) => d.id).filter((id) => here.has(id))]
      let keep = all.some((id) => busy.has(id))
      for (const id of all) keep ||= await recent(home, id)
      if (keep) continue
      orphans.push({ home, ids: [c.id], all })
      const ownBrain = await agyOwnFolder(home, 'brain')
      for (const id of all) {
        for (const path of agyConversationFiles(home, id)) {
          const bytes = await sizeOf(path)
          if (bytes !== null) items.push({ path, bytes, kind: 'sessions' })
        }
        const bytes = ownBrain ? await sizeOf(agyBrainDir(home, id)) : null
        if (bytes !== null) items.push({ path: agyBrainDir(home, id), bytes, kind: 'artifacts' })
      }
    }
    for (const left of await scanAgyLeftovers(home, here)) {
      if (busy.has(basename(left.path).slice(0, 36)) || (await recentlyUsed(left.path))) continue
      items.push({ path: left.path, bytes: (await sizeOf(left.path)) ?? 0, kind: left.kind })
    }
  }
  // Desktop's UI entries are judged against every data folder: Desktop also shows the CLI's conversations.
  // Entries of the orphans above go with them.
  const leaving = new Set(orphans.flatMap((o) => o.all))
  const storage = names.includes(AGY_DESKTOP_HOME) && indexed ? await readAgyStorage() : null
  const staleIds = new Set(storage ? [...pruneAgyStorage(storage, () => false).ids].filter((id) => !busy.has(id) && (!stored.has(id) || leaving.has(id))) : [])
  if (staleIds.size) items.push({ path: agyStoragePath(), bytes: 0, kind: 'cache' })
  const desktopDir = agyHomeDir(AGY_DESKTOP_HOME).toLowerCase() + '\\'
  const desktop = staleIds.size > 0 || items.some((i) => i.path.toLowerCase().startsWith(desktopDir))
  const blocked: ActionError | undefined = desktop && (await agyDesktopRunning()) ? { code: 'agy-running' } : undefined
  return { plan: { items, blocked, mode: 'agy' } as DeletePlan, orphans, staleIds }
}

async function runAgyResidue(kinds: DeleteKind[], confirmed: Confirmed): Promise<ActionResult> {
  const { plan, orphans, staleIds } = await planAgyResidue()
  if (plan.blocked) return { ok: false, error: plan.blocked }
  if (planGrew(plan, kinds, confirmed)) return PLAN_CHANGED
  const failures: string[] = []
  if (kinds.includes('sessions')) {
    for (const { home, ids, all } of orphans) {
      failures.push(...(await agyClean(home, ids)))
      failures.push(...(await trashAgyFolders(home, all, kinds.includes('artifacts'))).failures)
    }
  }
  // The orphans' own folders were handled with them, and only once they were gone.
  const withOrphans = new Set(orphans.flatMap((o) => o.all.map((id) => agyBrainDir(o.home, id).toLowerCase())))
  const loose = plan.items.filter((i) => i.kind !== 'sessions' && i.path !== agyStoragePath() && kinds.includes(i.kind) && !withOrphans.has(i.path.toLowerCase()))
  failures.push(...(await trashPaths(loose.map((i) => i.path).filter((p) => existsSync(p)))))
  if (kinds.includes('cache') && staleIds.size) {
    // The moves above take time: Desktop may have been opened, and a conversation may have been created.
    if (await agyDesktopRunning()) return { ok: false, error: { code: 'agy-running' } }
    const now = new Set<string>()
    try {
      for (const home of await agyHomes()) for (const id of await agyStoredIds(home)) now.add(id)
      failures.push(...(await forgetAgyConversations((id) => staleIds.has(id) && !now.has(id))))
    } catch {
      failures.push(agyStoragePath())
    }
  }
  return failures.length ? { ok: false, error: { code: 'agy-failed', detail: failures.join('\n') } } : { ok: true }
}
