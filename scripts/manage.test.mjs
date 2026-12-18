import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough, Writable } from 'node:stream'
import test from 'node:test'

const home = await mkdtemp(join(tmpdir(), 'history-delete-'))
process.env.CODEX_HOME = join(home, '.codex')
process.env.GROK_HOME = join(home, '.grok')
const trashed = []
const cliCalls = []
let rpcFailure = null
let rpcFailureAt = 'initialize'
let grokFailure = null
let stdinFailure = false
let failTrash = null
let afterGrokDelete = null
let desktopRunning = false
let startDesktopOnDelete = false
let onThreadDelete = null
let agyDesktopRunning = false
let agyFailure = null
const agyCalls = []
const assertInside = (path) => {
  const rel = relative(home, resolve(path))
  assert.ok(rel && !rel.startsWith('..') && !resolve(path).includes('\\..\\'), path)
}

globalThis.deleteTest = {
  home,
  app: { getVersion: () => 'test', getPath: () => join(home, 'appdata') },
  shell: {
    async trashItem(path) {
      assertInside(path)
      if (path === failTrash) throw new Error('locked')
      trashed.push(path)
      await rm(path, { recursive: true, force: true })
    },
  },
  execFile(file, args, _options, cb) {
    if (file === 'powershell.exe') {
      if (args.at(-1).includes('Antigravity.exe')) return cb(null, agyDesktopRunning ? 'Antigravity.exe|C:\\Apps\\antigravity\\Antigravity.exe|' : '', '')
      if (args.at(-1).includes('Get-AppxPackage')) return cb(null, '', '')
      return cb(null, desktopRunning ? 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_test\\Codex.exe' : '', '')
    }
    if (/agy(\.exe)?$/i.test(file)) {
      // `agy --app_data_dir <home> conversations clean -y <id>…`: removes each conversation's database, files and
      // index rows together with its subagents', and leaves the brain folders.
      const [, agyHome, , , , ...ids] = args
      agyCalls.push([agyHome, ...ids])
      if (agyFailure) return cb({ code: 1 }, '', agyFailure)
      void (async () => {
        const base = join(home, '.gemini', agyHome)
        const index = new DatabaseSync(join(base, 'conversation_summaries.db'))
        for (const cid of ids) {
          for (const r of index.prepare('SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = ?').all(cid)) ids.push(r.conversation_id)
          index.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run(cid)
          for (const path of [join(base, 'conversations', cid + '.db'), join(base, 'annotations', cid + '.pbtxt')]) {
            assertInside(path)
            await rm(path, { force: true })
          }
        }
        index.close()
        cb(null, `Deleted ${ids.length} conversation(s)`, '')
      })()
      return
    }
    const id = args.at(-1)
    cliCalls.push(id)
    if (id === grokFailure) return cb({ code: 1 }, '', 'delete failed')
    void (async () => {
      for (const cwd of await (await import('node:fs/promises')).readdir(join(home, '.grok', 'sessions'))) {
        const path = join(home, '.grok', 'sessions', cwd, id)
        assertInside(path)
        await rm(path, { recursive: true, force: true })
      }
      await afterGrokDelete?.(id)
      cb(null, '', '')
    })()
  },
  spawn() {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stdin = new Writable({
      write(chunk, _encoding, done) {
        const m = JSON.parse(String(chunk))
        if (stdinFailure) return done(new Error('broken pipe'))
        if (!m.id) return done()
        if (m.method === 'thread/delete') {
          cliCalls.push(m.params.threadId)
          onThreadDelete?.()
          if (startDesktopOnDelete) desktopRunning = true
          if (!rpcFailure) {
            const gone = [m.params.threadId]
            for (const id of gone) {
              for (const r of db.prepare('SELECT child_thread_id FROM thread_spawn_edges WHERE parent_thread_id = ?').all(id)) gone.push(r.child_thread_id)
              db.prepare('DELETE FROM threads WHERE id = ?').run(id)
            }
          }
        }
        queueMicrotask(() => {
          child.stdout.write(JSON.stringify({ id: m.id, ...(rpcFailure && m.method === rpcFailureAt ? { error: { message: rpcFailure } } : { result: {} }) }) + '\n')
        })
        done()
      },
    })
    child.kill = () => child.emit('exit', 1)
    return child
  },
}

const stub = (name) => `delete-test:${name}`
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'electron' || specifier === 'node:child_process' || specifier === 'node:os') return { url: stub(specifier), shortCircuit: true }
    try { return next(specifier, context) } catch (e) {
      if (e.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw e
      return next(specifier + '.ts', context)
    }
  },
  load(url, context, next) {
    if (url === stub('electron')) return { format: 'module', shortCircuit: true, source: 'export const { app, shell } = globalThis.deleteTest' }
    if (url === stub('node:child_process')) return { format: 'module', shortCircuit: true, source: 'export const { execFile, spawn } = globalThis.deleteTest' }
    if (url === stub('node:os')) return { format: 'module', shortCircuit: true, source: 'export const homedir = () => globalThis.deleteTest.home; export const tmpdir = homedir' }
    return next(url, context)
  },
})

const { planDelete, runDelete } = await import('../src/main/manage.ts')
const { loadSession, memoryRoot, projectMemoryDir, PROJECTS_DIR, SessionIndex } = await import('../src/main/sessions.ts')
const { SearchIndex } = await import('../src/main/search.ts')
const { findGrokSessionDir, GrokIndex, loadGrokSession, scanGrokResidue } = await import('../src/main/grok.ts')
const { CODEX_GLOBAL_STATE, CODEX_GLOBAL_STATE_DB, codexThreadsIn, loadCodexSession, scanCodex, scanCodexResidue } = await import('../src/main/codex.ts')
const id = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`
const version = (id, dir) => ({ id, dir, title: id, lastActivity: 0, promptCount: 1 })
function project(source, path, versions) {
  const key = `${source === 'claude' ? '' : source + ':'}${path.toLowerCase()}`
  return { source, key, path, name: 'Fixture', sessions: versions.map((v) => ({ ...v, projectKey: key, versions: [v] })) }
}
async function put(path, content = 'fixture') {
  assertInside(path)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
}
async function age(path) {
  const { readdir } = await import('node:fs/promises')
  for (const e of await readdir(path, { withFileTypes: true })) {
    const p = join(path, e.name)
    if (e.isDirectory()) await age(p)
    else await utimes(p, 1, 1)
  }
  await utimes(path, 1, 1)
}
async function grokSession(sid, kind, messages = [], dir = 'cwd') {
  const path = join(home, '.grok', 'sessions', dir, sid)
  await put(join(path, 'summary.json'), JSON.stringify({ session_kind: kind }))
  await put(join(path, 'updates.jsonl'), messages.map((sessionUpdate) => JSON.stringify({ params: { update: { sessionUpdate } } })).join('\n') + '\n')
  return path
}
let db
test.beforeEach(async () => {
  for (const name of ['.claude', '.grok', '.codex', '.gemini', 'claude', 'workspaces', 'appdata']) {
    const path = join(home, name)
    assertInside(path)
    await rm(path, { recursive: true, force: true })
    await mkdir(path, { recursive: true })
  }
  trashed.length = cliCalls.length = 0
  rpcFailure = grokFailure = failTrash = null
  afterGrokDelete = onThreadDelete = null
  desktopRunning = startDesktopOnDelete = agyDesktopRunning = false
  agyFailure = null
  agyCalls.length = 0
  rpcFailureAt = 'initialize'
  stdinFailure = false
  db = new DatabaseSync(join(home, '.codex', 'state_5.sqlite'))
  db.exec(`CREATE TABLE threads (id TEXT, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, cwd TEXT,
    title TEXT, first_user_message TEXT, archived INTEGER);
    CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT, status TEXT);`)
})
test.afterEach(() => db.close())
test.after(() => rm(home, { recursive: true, force: true }))

test('Grok residue routes to the scanner and Recycle Bin, with selectable kinds', async () => {
  const path = await grokSession(id(1), null)
  await age(join(home, '.grok'))
  const target = { kind: 'residue', projectKey: 'grok:residue' }
  const plan = await planDelete([], target)
  assert.deepEqual(plan.items.map((x) => [x.path, x.kind]), [[path, 'sessions']])
  assert.equal(plan.mode, undefined)
  await runDelete([], target, ['artifacts'])
  assert.deepEqual(trashed, [])
  await runDelete([], target, ['sessions'])
  assert.deepEqual(trashed, [path])
  assert.deepEqual(cliCalls, [])
})

test('Grok preserves unlisted user prompts, spaced JSON answers and unreadable logs', async () => {
  await grokSession(id(1), null, ['user_message_chunk'])
  const answer = await grokSession(id(2), null)
  await put(join(answer, 'updates.jsonl'), '{"params": {"update": {"sessionUpdate": "agent_message_chunk"}}}\n')
  const unreadable = await grokSession(id(3), null)
  await rm(join(unreadable, 'updates.jsonl'))
  await mkdir(join(unreadable, 'updates.jsonl'))
  assert.deepEqual(await scanGrokResidue(new Set()), [])
})

test('Grok child references use metadata ids and never delete an unrelated top-level session', async () => {
  const parent = await grokSession(id(1), null, ['user_message_chunk'])
  const child = await grokSession(id(2), 'subagent', ['agent_message_chunk'])
  const unrelated = await grokSession(id(3), null, ['user_message_chunk'])
  await put(join(parent, 'subagents', 'agent-label', 'meta.json'), JSON.stringify({ child_session_id: id(2) }))
  await put(join(parent, 'subagents', id(3), 'meta.json'), JSON.stringify({ child_session_id: id(3) }))
  assert.ok(!(await scanGrokResidue(new Set([id(1), id(3)]))).some((f) => f.path === child))
  const p = project('grok', 'cwd', [version(id(1), 'cwd')])
  const target = { kind: 'session', projectKey: p.key, id: id(1) }
  await runDelete([p], target, ['sessions', 'artifacts'])
  assert.ok(existsSync(unrelated))
  assert.ok(!existsSync(child))
})

test('Grok refuses a project deletion when a descendant is active', async () => {
  const parent = await grokSession(id(1), null, ['user_message_chunk'])
  await grokSession(id(2), 'subagent', ['agent_message_chunk'], 'elsewhere')
  await put(join(parent, 'subagents', id(2), 'meta.json'), '{}')
  await put(join(home, '.grok', 'active_sessions.json'), JSON.stringify([{ session_id: id(2), pid: process.pid }]))
  const p = project('grok', 'cwd', [version(id(1), 'cwd')])
  const target = { kind: 'project', projectKey: p.key }
  assert.equal((await planDelete([p], target)).blocked?.code, 'grok-session-open')
  assert.equal((await runDelete([p], target, ['sessions'])).error?.code, 'grok-session-open')
  assert.deepEqual(cliCalls, [])
})

test('Grok keeps descendants when the parent CLI deletion fails', async () => {
  const parent = await grokSession(id(1), null, ['user_message_chunk'])
  const child = await grokSession(id(2), 'subagent')
  await put(join(parent, 'subagents', id(2), 'meta.json'), '{}')
  grokFailure = id(1)
  const p = project('grok', 'cwd', [version(id(1), 'cwd')])
  assert.equal((await runDelete([p], { kind: 'project', projectKey: p.key }, ['sessions'])).ok, false)
  assert.ok(existsSync(child))
  assert.deepEqual(cliCalls, [id(1)])
})

test('Claude residue protects globally known ids, live artifacts and stale-index prompts', async () => {
  await put(join(PROJECTS_DIR, 'a', id(1) + '.jsonl'), '{"type": "assistant"}\n')
  await put(join(PROJECTS_DIR, 'b', id(1), 'tool.txt'))
  await put(join(PROJECTS_DIR, 'c', id(2) + '.jsonl'), '{"type":"user","origin":{"kind":"human"},"message":{"content":"Unsaved index"}}\n')
  await put(join(PROJECTS_DIR, 'd', id(3), 'tool.txt'))
  await put(join(home, '.claude', 'sessions', process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: id(3) }))
  await age(PROJECTS_DIR)
  const plan = await planDelete([], { kind: 'residue', projectKey: 'residue' })
  assert.deepEqual(plan.items, [])
})

test('Claude deletion selects categories, keeps other project memory and reports locked paths', async () => {
  const p = project('claude', 'C:\\example\\one', [version(id(1), 'copied-folder')])
  const memory = projectMemoryDir(p.path)
  const otherMemory = join(PROJECTS_DIR, 'copied-folder', 'memory', 'MEMORY.md')
  await put(join(memory, 'MEMORY.md'))
  await put(otherMemory)
  const transcript = join(PROJECTS_DIR, 'copied-folder', id(1) + '.jsonl')
  await put(transcript)
  await put(join(PROJECTS_DIR, 'copied-folder', id(1), 'tool.txt'))
  failTrash = transcript
  const r = await runDelete([p], { kind: 'project', projectKey: p.key }, ['sessions', 'memory'])
  assert.equal(r.ok, false)
  assert.deepEqual(r.error.files, [transcript])
  assert.ok(existsSync(otherMemory))
  assert.ok(existsSync(join(PROJECTS_DIR, 'copied-folder', id(1), 'tool.txt')))
  assert.ok(!existsSync(memory))
})

test('Claude preserves memory shared by colliding project folder names', async () => {
  const a = project('claude', 'C:\\example\\a-b', [version(id(1), 'a')])
  const b = project('claude', 'C:\\example\\a_b', [version(id(2), 'b')])
  assert.equal(projectMemoryDir(a.path), projectMemoryDir(b.path))
  await put(join(projectMemoryDir(a.path), 'MEMORY.md'))
  const plan = await planDelete([a, b], { kind: 'project', projectKey: a.key })
  assert.ok(!plan.items.some((x) => x.kind === 'memory'))
})

test('Claude refuses deletion while a live status file cannot be parsed', async () => {
  const p = project('claude', 'C:\\example', [version(id(1), 'a')])
  await put(join(PROJECTS_DIR, 'a', id(1) + '.jsonl'))
  await put(join(home, '.claude', 'sessions', process.pid + '.json'), '{')
  await assert.rejects(() => runDelete([p], { kind: 'project', projectKey: p.key }, ['sessions']))
  assert.deepEqual(trashed, [])
})

async function codexResidueFixture() {
  const rollout = join(home, '.codex', 'sessions', `rollout-2026-01-01-${id(1)}.jsonl`)
  await put(rollout)
  await put(join(home, '.codex', 'generated_images', id(1), 'a.png'))
  await put(CODEX_GLOBAL_STATE, JSON.stringify({ 'projectless-thread-ids': [id(1)] }))
  await age(join(home, '.codex'))
  return rollout
}

test('Codex initialization failure preserves residue caches, images and outputs', async () => {
  await codexResidueFixture()
  const before = await readFile(CODEX_GLOBAL_STATE, 'utf8')
  rpcFailure = 'initialize failed'
  const r = await runDelete([], { kind: 'residue', projectKey: 'codex:residue' }, ['sessions', 'cache', 'artifacts', 'output'])
  assert.equal(r.ok, false)
  assert.equal(await readFile(CODEX_GLOBAL_STATE, 'utf8'), before)
  assert.deepEqual(trashed, [])
})

test('Codex residue deletes each id once and recycles any remaining rollout copies', async () => {
  const first = await codexResidueFixture()
  const second = first.replace('.jsonl', `_${id(2)}.jsonl`)
  await put(second)
  await age(join(home, '.codex'))
  const r = await runDelete([], { kind: 'residue', projectKey: 'codex:residue' }, ['sessions'])
  assert.equal(r.ok, true)
  assert.deepEqual(cliCalls, [id(1)])
  assert.deepEqual(new Set(trashed), new Set([first, second]))
})

test('Codex residue protects rollouts whose second id is still indexed', async () => {
  const rollout = await codexResidueFixture()
  await put(rollout.replace('.jsonl', `_${id(2)}.jsonl`))
  db.prepare('INSERT INTO threads VALUES (?, ?, 1, 1, ?, ?, ?, NULL, 0)').run(id(2), 'other', 'vscode', home, 'Keep')
  assert.deepEqual((await scanCodexResidue()).rollouts, [])
})

test('Codex cache cleanup keeps another thread whose title or prompt mentions a deleted id', async () => {
  await codexResidueFixture()
  const index = join(home, '.codex', 'session_index.jsonl')
  const history = join(home, '.codex', 'history.jsonl')
  const keepIndex = JSON.stringify({ id: id(2), thread_name: `Discuss ${id(1)}` })
  const keepPrompt = JSON.stringify({ session_id: id(2), text: `Inspect ${id(1)}` })
  await put(index, JSON.stringify({ id: id(1), thread_name: 'Delete' }) + '\n' + keepIndex + '\n')
  await put(history, JSON.stringify({ session_id: id(1), text: 'Delete' }) + '\n' + keepPrompt + '\n')
  assert.equal((await runDelete([], { kind: 'residue', projectKey: 'codex:residue' }, ['cache'])).ok, true)
  assert.equal(await readFile(index, 'utf8'), keepIndex + '\n')
  assert.equal(await readFile(history, 'utf8'), keepPrompt + '\n')
})

test('Codex workspace cleanup preserves configured projects even without threads', async () => {
  const ws = join(home, 'workspaces', '2026-01-01', 'keep')
  await put(join(ws, 'outputs', 'a.txt'))
  await put(CODEX_GLOBAL_STATE, JSON.stringify({
    'thread-projectless-output-directories': { [id(1)]: join(ws, 'outputs') },
    'local-projects': { project: { id: 'project', rootPaths: [ws] } },
  }))
  assert.deepEqual((await scanCodexResidue()).folders, [])
})

test('Claude session deletion covers every version and category, leaving project memory intact', async () => {
  const v1 = version(id(1), 'a')
  const v2 = version(id(2), 'b')
  const p = project('claude', 'C:\\example', [v1])
  p.sessions[0].versions.push(v2)
  const expected = []
  for (const v of [v1, v2]) {
    for (const file of [
      join(PROJECTS_DIR, v.dir, v.id + '.jsonl'),
      join(PROJECTS_DIR, v.dir, v.id, 'tool.txt'),
      join(home, '.claude', 'file-history', v.id, 'backup'),
      join(home, '.claude', 'session-env', v.id, 'env'),
      join(home, 'claude', v.dir, v.id, 'scratch'),
    ]) {
      await put(file)
      expected.push(file.endsWith('.jsonl') ? file : dirname(file))
    }
  }
  const memory = join(projectMemoryDir(p.path), 'MEMORY.md')
  await put(memory)
  const r = await runDelete([p], { kind: 'session', projectKey: p.key, id: id(2) }, ['sessions', 'artifacts', 'history', 'temp', 'memory'])
  assert.equal(r.ok, true)
  assert.deepEqual(new Set(trashed), new Set(expected))
  assert.ok(existsSync(memory))
})

test('Claude project deletion refuses a running alternate version', async () => {
  const p = project('claude', 'C:\\example', [version(id(1), 'a')])
  p.sessions[0].versions.push(version(id(2), 'b'))
  await put(join(home, '.claude', 'sessions', process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: id(2) }))
  assert.equal((await runDelete([p], { kind: 'project', projectKey: p.key }, ['sessions'])).error.code, 'session-open')
  assert.deepEqual(trashed, [])
})

test('Claude residue keeps recent files, active project scratch ids, incomplete logs and memory by default', async () => {
  const p = project('claude', 'C:\\example', [version(id(1), 'a')])
  await put(join(PROJECTS_DIR, 'a', id(1) + '.jsonl'))
  await put(join(home, '.claude', 'sessions', process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: id(1) }))
  await put(join(home, 'claude', 'a', id(2), 'scratch'))
  await age(join(home, 'claude'))
  await put(join(PROJECTS_DIR, 'recent', id(3) + '.jsonl'), '{}\n')
  await put(join(PROJECTS_DIR, 'incomplete', id(4) + '.jsonl'), '{"type":"user"')
  await age(join(PROJECTS_DIR, 'incomplete'))
  const memory = join(PROJECTS_DIR, 'orphan', 'memory')
  await put(join(memory, 'MEMORY.md'))
  await age(join(PROJECTS_DIR, 'orphan'))
  const plan = await planDelete([p], { kind: 'residue', projectKey: 'residue' })
  assert.deepEqual(plan.items.map((x) => [x.path, x.kind]), [[memory, 'memory']])
  assert.deepEqual(plan.unchecked, ['memory', 'cache'])
})

test('Grok deletes multilevel children across working folders and handles cyclic metadata', async () => {
  const parent = await grokSession(id(1), null, ['user_message_chunk'])
  const child = await grokSession(id(2), 'subagent', [], 'child-cwd')
  await grokSession(id(3), 'subagent_fork', [], 'grandchild-cwd')
  await put(join(parent, 'subagents', id(2), 'meta.json'), '{}')
  await put(join(child, 'subagents', id(3), 'meta.json'), '{}')
  await put(join(child, 'subagents', id(1), 'meta.json'), '{}')
  const p = project('grok', 'cwd', [version(id(1), 'cwd')])
  assert.equal((await runDelete([p], { kind: 'project', projectKey: p.key }, ['sessions'])).ok, true)
  assert.deepEqual(cliCalls, [id(1), id(2), id(3)])
  assert.ok(!existsSync(dirname(child)))
})

test('Grok unreadable active-session state blocks regular and residue deletion', async () => {
  await grokSession(id(1), null)
  await age(join(home, '.grok'))
  await put(join(home, '.grok', 'active_sessions.json'), '{')
  const p = project('grok', 'cwd', [version(id(1), 'cwd')])
  assert.equal((await runDelete([p], { kind: 'project', projectKey: p.key }, ['sessions'])).error.code, 'grok-session-open')
  assert.deepEqual((await planDelete([], { kind: 'residue', projectKey: 'grok:residue' })).items, [])
  assert.deepEqual(cliCalls, [])
  assert.deepEqual(trashed, [])
})

test('Codex thread/delete and stdin failures stop cleanup immediately', async () => {
  await codexResidueFixture()
  rpcFailure = 'delete failed'
  rpcFailureAt = 'thread/delete'
  assert.equal((await runDelete([], { kind: 'residue', projectKey: 'codex:residue' }, ['sessions', 'cache', 'artifacts'])).ok, false)
  assert.deepEqual(trashed, [])
  stdinFailure = true
  const started = Date.now()
  assert.equal((await runDelete([], { kind: 'residue', projectKey: 'codex:residue' }, ['sessions'])).ok, false)
  assert.ok(Date.now() - started < 2000)
})

test('Codex thread/delete is timed per request, so a long batch is not cut off', async (t) => {
  const ids = [1, 2, 3, 4].map(id)
  for (const thread of ids) await put(join(home, '.codex', 'sessions', `rollout-2026-01-01-${thread}.jsonl`))
  await age(join(home, '.codex'))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  onThreadDelete = () => t.mock.timers.tick(50_000)
  assert.equal((await runDelete([], { kind: 'residue', projectKey: 'codex:residue' }, ['sessions'])).ok, true)
  assert.deepEqual([...cliCalls].sort(), ids)
})

test('Codex workspace ownership compares slash variants and ignores malformed output mappings', async () => {
  const ws = join(home, 'workspaces', '2026-01-01', 'keep')
  await put(join(ws, 'outputs', 'a.txt'))
  db.prepare('INSERT INTO threads VALUES (?, ?, 1, 1, ?, ?, ?, NULL, 0)').run(id(2), 'other', 'vscode', ws.replaceAll('\\', '/'), 'Keep')
  await put(CODEX_GLOBAL_STATE, JSON.stringify({ 'thread-projectless-output-directories': { [id(1)]: join(ws, 'outputs') } }))
  assert.deepEqual((await scanCodexResidue()).folders, [])
  await put(CODEX_GLOBAL_STATE, JSON.stringify({ 'thread-projectless-output-directories': { [id(1)]: join(ws, 'unexpected') } }))
  assert.deepEqual((await scanCodexResidue()).folders, [])
})

test('Codex residue preserves remote assignments and their local image and output caches', async () => {
  const ws = join(home, 'workspaces', '2026-01-01', 'remote')
  await put(join(ws, 'outputs', 'a.txt'))
  await put(join(home, '.codex', 'generated_images', id(1), 'a.png'))
  await put(CODEX_GLOBAL_STATE, JSON.stringify({
    'thread-project-assignments': { [id(1)]: { projectKind: 'remote', projectId: 'remote' }, [id(2)]: { projectKind: 'remote', projectId: 'remote' } },
    'thread-projectless-output-directories': { [id(1)]: join(ws, 'outputs') },
    'electron-persisted-atom-state': { 'aeon-activity': { [id(1)]: 1 } },
  }))
  const r = await scanCodexResidue()
  assert.deepEqual(r.stateIds, [])
  assert.deepEqual(r.folders, [])
})

test('Grok residue includes orphan descendants in one cleanup and protects active descendants', async () => {
  const parent = await grokSession(id(1), null)
  const child = await grokSession(id(2), 'subagent', ['agent_message_chunk'], 'child-cwd')
  await put(join(parent, 'subagents', id(2), 'meta.json'), '{}')
  await age(join(home, '.grok'))
  const target = { kind: 'residue', projectKey: 'grok:residue' }
  await put(join(home, '.grok', 'active_sessions.json'), JSON.stringify([{ session_id: id(2), pid: process.pid }]))
  assert.deepEqual((await planDelete([], target)).items, [])
  await put(join(home, '.grok', 'active_sessions.json'), '[]')
  const plan = await planDelete([], target)
  assert.deepEqual(new Set(plan.items.map((x) => x.path)), new Set([parent, child]))
  assert.equal((await runDelete([], target, ['sessions', 'artifacts'])).ok, true)
  assert.ok(!existsSync(parent) && !existsSync(child))
})

test('Claude residue never discards shared history while another copy contains a conversation', async () => {
  await put(join(PROJECTS_DIR, 'a', id(1) + '.jsonl'), '{}\n')
  await put(join(PROJECTS_DIR, 'b', id(1) + '.jsonl'), '{"type":"assistant"}\n')
  const history = join(home, '.claude', 'file-history', id(1), 'backup')
  await put(history)
  await age(join(home, '.claude'))
  assert.equal((await runDelete([], { kind: 'residue', projectKey: 'residue' }, ['sessions', 'artifacts', 'history', 'temp'])).ok, true)
  assert.ok(existsSync(history))
  assert.deepEqual(trashed, [join(PROJECTS_DIR, 'a', id(1) + '.jsonl')])
})

test('Claude residue preserves memory still used by a listed project with transcripts in another folder', async () => {
  const p = project('claude', 'C:\\example', [version(id(1), 'copied')])
  await put(join(PROJECTS_DIR, 'copied', id(1) + '.jsonl'), '{"type":"assistant"}\n')
  await put(join(projectMemoryDir(p.path), 'MEMORY.md'))
  await age(PROJECTS_DIR)
  assert.deepEqual((await planDelete([p], { kind: 'residue', projectKey: 'residue' })).items, [])
})

test('Codex invalid Desktop state blocks cleanup instead of classifying remote data as orphaned', async () => {
  await codexResidueFixture()
  await put(CODEX_GLOBAL_STATE, '{')
  await assert.rejects(() => runDelete([], { kind: 'residue', projectKey: 'codex:residue' }, ['sessions', 'cache', 'artifacts']))
  assert.deepEqual(trashed, [])
  assert.deepEqual(cliCalls, [])
})

test('Claude duplicate version ids do not delete shared paths twice', async () => {
  const p = project('claude', 'C:\\example', [version(id(1), 'a')])
  p.sessions[0].versions.push(version(id(1), 'b'))
  await put(join(PROJECTS_DIR, 'a', id(1) + '.jsonl'))
  await put(join(PROJECTS_DIR, 'b', id(1) + '.jsonl'))
  const history = join(home, '.claude', 'file-history', id(1))
  await put(join(history, 'backup'))
  const r = await runDelete([p], { kind: 'project', projectKey: p.key }, ['sessions', 'history'])
  assert.equal(r.ok, true)
  assert.equal(trashed.filter((p) => p === history).length, 1)
})

test('Claude attachment sizing and deletion never follow a junction into another folder', async () => {
  const p = project('claude', 'C:\\example', [version(id(1), 'a')])
  const external = join(home, 'external-package')
  await put(join(external, 'keep.bin'), Buffer.alloc(1024 * 1024))
  const artifacts = join(PROJECTS_DIR, 'a', id(1))
  await mkdir(artifacts, { recursive: true })
  await symlink(external, join(artifacts, 'node_modules'), 'junction')
  const target = { kind: 'project', projectKey: p.key }
  const plan = await planDelete([p], target)
  assert.ok(plan.items.find((x) => x.path === artifacts).bytes < 1024 * 1024)
  assert.equal((await runDelete([p], target, ['artifacts'])).ok, true)
  assert.equal((await readFile(join(external, 'keep.bin'))).length, 1024 * 1024)
  await rm(external, { recursive: true })
})

test('Codex project deletion covers descendants, keeps shared workspaces and backs up edited indexes', async () => {
  const workspace = join(home, 'workspaces', '2026-01-01', 'shared')
  await put(join(workspace, 'outputs', 'keep.txt'))
  for (const n of [1, 2, 3]) {
    const rollout = join(home, '.codex', 'sessions', `rollout-2026-01-01-${id(n)}.jsonl`)
    await put(rollout)
    db.prepare('INSERT INTO threads VALUES (?, ?, 1, 1, ?, ?, ?, NULL, 0)').run(id(n), rollout, n === 2 ? '{"subagent":{}}' : 'vscode', workspace, 'Fixture')
    await put(join(home, '.codex', 'generated_images', id(n), 'image.png'))
  }
  db.prepare('INSERT INTO thread_spawn_edges VALUES (?, ?, ?)').run(id(1), id(2), 'done')
  const state = JSON.stringify({ 'projectless-thread-ids': [id(1), id(2), id(3)], 'thread-projectless-output-directories': { [id(1)]: join(workspace, 'outputs') } })
  await put(CODEX_GLOBAL_STATE, state)
  await put(CODEX_GLOBAL_STATE + '.bak', state)
  const p = project('codex', 'fixture', [version(id(1), '')])
  const target = { kind: 'project', projectKey: p.key }
  assert.ok(!(await planDelete([p], target)).items.some((x) => x.kind === 'output'))
  assert.equal((await runDelete([p], target, ['sessions', 'artifacts', 'output'])).ok, true)
  assert.deepEqual(cliCalls, [id(1)])
  assert.deepEqual(JSON.parse(await readFile(CODEX_GLOBAL_STATE, 'utf8'))['projectless-thread-ids'], [id(3)])
  assert.deepEqual(JSON.parse(await readFile(CODEX_GLOBAL_STATE + '.bak', 'utf8'))['projectless-thread-ids'], [id(3)])
  assert.ok(existsSync(workspace))
  assert.ok(existsSync(join(home, '.codex', 'generated_images', id(3))))
  const { readdir } = await import('node:fs/promises')
  const backups = await readdir(join(home, 'appdata', 'codex-backups'))
  assert.equal(await readFile(join(home, 'appdata', 'codex-backups', backups[0], '.codex-global-state.json'), 'utf8'), state)
})

test('Codex regular deletion failures preserve caches and files; deselecting sessions keeps the indexes', async () => {
  const rollout = await codexResidueFixture()
  db.prepare('INSERT INTO threads VALUES (?, ?, 1, 1, ?, ?, ?, NULL, 0)').run(id(1), rollout, 'vscode', home, 'Fixture')
  const p = project('codex', 'fixture', [version(id(1), '')])
  const target = { kind: 'session', projectKey: p.key, id: id(1) }
  const state = await readFile(CODEX_GLOBAL_STATE, 'utf8')
  rpcFailure = 'delete failed'
  rpcFailureAt = 'thread/delete'
  assert.equal((await runDelete([p], target, ['sessions', 'artifacts'])).ok, false)
  assert.equal(await readFile(CODEX_GLOBAL_STATE, 'utf8'), state)
  assert.deepEqual(trashed, [])
  cliCalls.length = 0
  assert.equal((await runDelete([p], target, ['artifacts'])).ok, true)
  assert.deepEqual(cliCalls, [])
  assert.equal(await readFile(CODEX_GLOBAL_STATE, 'utf8'), state)
  assert.ok(existsSync(rollout))
})

test('Codex residue preserves every rollout of an id when any copy changed recently', async () => {
  const old = await codexResidueFixture()
  await put(old.replace('.jsonl', `_${id(2)}.jsonl`))
  const plan = await planDelete([], { kind: 'residue', projectKey: 'codex:residue' })
  assert.ok(!plan.items.some((x) => x.kind === 'sessions'))
})

test('Codex residue finds deleted-thread entries left only in the backup state and prompt history', async () => {
  await put(CODEX_GLOBAL_STATE, '{}')
  const backup = JSON.stringify({ 'projectless-thread-ids': [id(1)] })
  await put(CODEX_GLOBAL_STATE + '.bak', backup)
  await put(join(home, '.codex', 'history.jsonl'), JSON.stringify({ session_id: id(1), text: 'Old prompt' }) + '\n')
  const target = { kind: 'residue', projectKey: 'codex:residue' }
  assert.ok((await planDelete([], target)).items.some((x) => x.kind === 'cache'))
  assert.equal((await runDelete([], target, ['cache'])).ok, true)
  assert.equal(await readFile(join(home, '.codex', 'history.jsonl'), 'utf8'), '')
  assert.deepEqual(JSON.parse(await readFile(CODEX_GLOBAL_STATE + '.bak', 'utf8'))['projectless-thread-ids'], [])
})

test('Grok metadata cannot escape a session folder through dot segments or Windows path aliases', async () => {
  await grokSession(id(1), null)
  await put(join(home, '.grok', 'sessions', 'updates.jsonl'), '\n')
  for (const unsafe of ['.', '..', '.. ', 'child.', 'C:', 'x/y', 'x\\y']) {
    assert.equal(await findGrokSessionDir(unsafe), null, unsafe)
  }
})

test('Codex backup ownership protects workspaces when remote or project entries are absent from current state', async () => {
  const ws = join(home, 'workspaces', '2026-01-01', 'keep')
  await put(join(ws, 'outputs', 'keep.txt'))
  await put(CODEX_GLOBAL_STATE, JSON.stringify({ 'thread-projectless-output-directories': { [id(1)]: join(ws, 'outputs') } }))
  await put(CODEX_GLOBAL_STATE + '.bak', JSON.stringify({
    'thread-projectless-output-directories': { [id(1)]: join(ws, 'outputs') },
    'electron-persisted-atom-state': { 'aeon-activity': { [id(1)]: 1 } },
  }))
  assert.deepEqual((await scanCodexResidue()).folders, [])
  await put(CODEX_GLOBAL_STATE + '.bak', JSON.stringify({ 'local-projects': { p: { id: 'p', rootPaths: [ws] } } }))
  assert.deepEqual((await scanCodexResidue()).folders, [])
})

const claudeRow = (type, body = {}) => ({ type, cwd: 'C:\\example', timestamp: '2026-01-01T00:00:00Z', ...body })
const claudeAnswer = (text) => claudeRow('assistant', { message: { id: 'answer', content: [{ type: 'text', text }], stop_reason: 'end_turn' } })
const claudeCommand = (text) => claudeRow('system', { subtype: 'local_command', content: `<command-name>${text}</command-name>` })
async function claudeSession(n, rows) {
  const path = join(PROJECTS_DIR, 'project', id(n) + '.jsonl')
  await put(path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  return path
}

test('Claude lists command-only and answer-only sessions in the secondary view, leaving empty logs unlisted', async () => {
  await claudeSession(1, [claudeCommand('/doctor'), claudeAnswer('Configuration checked')])
  await claudeSession(2, [claudeAnswer('Background report')])
  await claudeSession(3, [claudeCommand('/model')])
  await claudeSession(4, [])
  await claudeSession(5, [claudeRow('assistant', { message: { content: [{ type: 'thinking', thinking: 'hidden' }] } })])
  await claudeSession(6, [claudeRow('user', { origin: { kind: 'human' }, message: { content: 'A normal prompt' } })])
  const [p] = await new SessionIndex(join(home, 'appdata', 'claude-cache.json')).scan()
  const byId = Object.fromEntries(p.sessions.map((s) => [s.id, s]))
  assert.deepEqual(Object.keys(byId).sort(), [id(1), id(2), id(3), id(6)])
  assert.equal(p.path, 'C:\\example')
  assert.equal(byId[id(1)].title, '/doctor')
  assert.equal(byId[id(2)].title, 'Background report')
  assert.equal(byId[id(3)].title, '/model')
  for (const n of [1, 2, 3]) assert.equal(byId[id(n)].headless, true)
  assert.equal(byId[id(6)].headless, false)
  assert.equal(byId[id(6)].promptCount, 1)
  await age(PROJECTS_DIR)
  const residue = await planDelete([p], { kind: 'residue', projectKey: 'residue' })
  assert.deepEqual(residue.items.map((x) => x.path), [join(PROJECTS_DIR, 'project', id(4) + '.jsonl')])
})

test('Claude lists a /branch fork apart from its parent, and deleting either leaves the other', async () => {
  const prompt = (uuid, content, body = {}) => claudeRow('user', { uuid, origin: { kind: 'human' }, message: { content }, ...body })
  const forked = { forkedFrom: { sessionId: id(1), messageUuid: 'p1' } }
  const parent = await claudeSession(1, [prompt('p1', 'Opening question about storage'), claudeAnswer('First answer'), prompt('p2', 'Second question')])
  // A Claude Desktop copy keeps the uuids unmarked and stays a version of the parent.
  await claudeSession(3, [prompt('p1', 'Opening question about storage')])
  const fork = await claudeSession(2, [
    prompt('p1', 'Opening question about storage', forked),
    claudeAnswer('First answer'),
    prompt('p2', 'Second question', forked),
    prompt('p3', 'Question asked only in the branch'),
  ])
  for (const n of [1, 2, 3]) await put(join(home, '.claude', 'file-history', id(n), 'backup'))
  const scan = () => new SessionIndex(join(home, 'appdata', 'claude-cache.json')).scan()
  const families = (ps) => ps[0].sessions.map((s) => s.versions.map((v) => v.id).sort()).sort()
  const projects = await scan()
  assert.deepEqual(families(projects), [[id(1), id(3)], [id(2)]])
  const p = projects[0]

  assert.equal((await runDelete(projects, { kind: 'session', projectKey: p.key, id: id(2) }, ['sessions', 'artifacts', 'history'])).ok, true)
  assert.ok(!existsSync(fork))
  assert.ok(existsSync(parent))
  assert.ok(existsSync(join(home, '.claude', 'file-history', id(1), 'backup')))

  await claudeSession(2, [prompt('p1', 'Opening question about storage', forked), prompt('p3', 'Question asked only in the branch')])
  const again = await scan()
  assert.equal((await runDelete(again, { kind: 'session', projectKey: p.key, id: id(1) }, ['sessions', 'artifacts', 'history'])).ok, true)
  assert.ok(!existsSync(parent))
  assert.ok(existsSync(fork))
  assert.deepEqual(families(await scan()), [[id(2)]])
})

test('Claude keeps a fork apart when it copied only commands and repeats the next prompt', async () => {
  const forked = { forkedFrom: { sessionId: id(1), messageUuid: 'c1' } }
  const next = (uuid) => claudeRow('user', { uuid, origin: { kind: 'human' }, message: { content: 'The same follow-up question' } })
  await claudeSession(1, [claudeCommand('/model'), next('q1')])
  await claudeSession(2, [{ ...claudeCommand('/model'), ...forked }, next('q2')])
  // A resubmission whose tool input happens to hold the same key is not a fork.
  await claudeSession(3, [next('q3'), claudeRow('assistant', { message: { content: [{ type: 'tool_use', name: 'mcp__x__y', input: forked }] } })])
  const [p] = await new SessionIndex(join(home, 'appdata', 'claude-cache.json')).scan()
  assert.deepEqual(p.sessions.map((s) => s.versions.map((v) => v.id).sort()).sort(), [[id(1), id(3)], [id(2)]])

  // One fork stored in two project folders, only one copy with a prompt of its own, is still one conversation.
  const inherited = { ...next('q1'), ...forked }
  await claudeSession(4, [inherited])
  await put(join(PROJECTS_DIR, 'other', id(4) + '.jsonl'), [inherited, next('q4')].map((r) => JSON.stringify(r)).join('\n') + '\n')
  const [again] = await new SessionIndex(join(home, 'appdata', 'claude-cache.json')).scan()
  const fork = again.sessions.filter((s) => s.versions.some((v) => v.id === id(4)))
  assert.deepEqual(fork.map((s) => s.versions.map((v) => v.dir).sort()), [['other', 'project']])
})

test('Claude command sessions can be loaded, searched and deleted through the existing APIs', async () => {
  const file = await claudeSession(1, [claudeCommand('/doctor'), claudeAnswer('Configuration checked')])
  const projects = await new SessionIndex(join(home, 'appdata', 'claude-cache.json')).scan()
  const p = projects[0]
  assert.ok(p)
  const s = p.sessions.find((s) => s.id === id(1))
  const detail = await loadSession(p, s, s.versions[0])
  assert.deepEqual(detail.turns.map((t) => t.kind), ['command', 'assistant'])
  assert.equal(detail.turns[1].text, 'Configuration checked')
  const search = new SearchIndex()
  assert.equal((await search.search(projects, 'Configuration checked', false, 'claude')).results.length, 0)
  assert.equal((await search.search(projects, 'Configuration checked', true, 'claude')).results[0].id, id(1))
  assert.equal((await search.search(projects, '/doctor', true, 'claude')).results[0].id, id(1))
  assert.equal((await runDelete(projects, { kind: 'session', projectKey: p.key, id: id(1) }, ['sessions'])).ok, true)
  assert.ok(!existsSync(file))
})

test('Claude classification survives cache reload and switches back when a real prompt is appended', async () => {
  const file = await claudeSession(1, [claudeCommand('/model'), claudeAnswer('Model selected')])
  const cache = join(home, 'appdata', 'claude-cache.json')
  const st = await stat(file)
  await put(cache, JSON.stringify({ version: 5, files: {
    [file]: { size: st.size, mtimeMs: st.mtimeMs, offset: st.size, firstCwd: 'C:\\example', promptCount: 0, promptUuids: [], lastTs: 0 },
  } }))
  const index = new SessionIndex(cache)
  const initial = (await index.scan())[0]?.sessions[0]
  assert.ok(initial)
  assert.equal(initial.headless, true)
  assert.equal(initial.title, '/model')
  const reloaded = (await new SessionIndex(cache).scan())[0].sessions[0]
  assert.equal(reloaded.headless, true)
  assert.equal(reloaded.title, '/model')
  await appendFile(file, JSON.stringify(claudeRow('user', { origin: { kind: 'human' }, message: { content: 'Continue with a normal prompt' } })) + '\n')
  const updated = (await index.scan())[0].sessions[0]
  assert.equal(updated.headless, false)
  assert.equal(updated.promptCount, 1)
  assert.equal(updated.title, 'Continue with a normal prompt')
})

test('Grok answer-only sessions can be loaded, searched and deleted through the existing APIs', async () => {
  const dir = await grokSession(id(1), null)
  await put(join(dir, 'updates.jsonl'), JSON.stringify({ params: { update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Standalone Grok report' },
  } } }) + '\n')
  const projects = await new GrokIndex(join(home, 'appdata', 'grok-cache.json')).scan()
  const p = projects[0]
  assert.ok(p)
  const s = p.sessions.find((s) => s.id === id(1))
  assert.equal(s.headless, true)
  const detail = await loadGrokSession(p, s, s.versions[0])
  assert.deepEqual(detail.turns.map((t) => [t.kind, t.text]), [['assistant', 'Standalone Grok report']])
  const search = new SearchIndex()
  assert.equal((await search.search(projects, 'Standalone Grok report', false, 'grok')).results.length, 0)
  assert.equal((await search.search(projects, 'Standalone Grok report', true, 'grok')).results[0].id, id(1))
  assert.equal((await runDelete(projects, { kind: 'session', projectKey: p.key, id: id(1) }, ['sessions'])).ok, true)
  assert.ok(!existsSync(dir))
  assert.deepEqual(cliCalls, [id(1)])
})

test('Codex answer-only and empty indexed threads have search and deletion entries', async () => {
  for (const n of [1, 2]) {
    const rollout = join(home, '.codex', 'sessions', `rollout-2026-01-01-${id(n)}.jsonl`)
    await put(rollout)
    db.prepare('INSERT INTO threads VALUES (?, ?, 1, 1, ?, ?, NULL, NULL, 0)').run(id(n), rollout, 'vscode', 'C:\\example')
  }
  const history = new DatabaseSync(join(home, '.codex', 'thread_history_1.sqlite'))
  history.exec(`CREATE TABLE thread_items (thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER,
    created_at_ms INTEGER, item_json TEXT, item_type TEXT);`)
  history.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    id(1), 't1', 'answer', 1, 1000,
    JSON.stringify({ type: 'agentMessage', text: 'Standalone Codex report', phase: 'final_answer' }), 'agentMessage',
  )
  history.close()
  const projects = await scanCodex()
  const p = projects[0]
  assert.equal(p.sessions.length, 2)
  const s = p.sessions.find((s) => s.id === id(1))
  assert.equal(s.headless, false)
  assert.equal((await loadCodexSession(p, s)).turns[0].text, 'Standalone Codex report')
  const search = new SearchIndex()
  assert.equal((await search.search(projects, 'Standalone Codex report', false, 'codex')).results[0].id, id(1))
  for (const n of [1, 2]) {
    const target = { kind: 'session', projectKey: p.key, id: id(n) }
    assert.ok((await planDelete(projects, target)).items.some((x) => x.kind === 'sessions'))
    assert.equal((await runDelete(projects, target, ['sessions'])).ok, true)
  }
  assert.deepEqual(cliCalls, [id(1), id(2)])
})

test('Grok rejects malformed active-state shapes instead of treating them as no active sessions', async () => {
  await grokSession(id(1), null, ['user_message_chunk'])
  await put(join(home, '.grok', 'active_sessions.json'), 'null')
  const p = project('grok', 'cwd', [version(id(1), 'cwd')])
  assert.equal((await runDelete([p], { kind: 'project', projectKey: p.key }, ['sessions'])).error?.code, 'grok-session-open')
  assert.deepEqual(cliCalls, [])
})

test('Grok keeps a descendant that becomes active while its parent is being deleted', async () => {
  const parent = await grokSession(id(1), null, ['user_message_chunk'])
  const child = await grokSession(id(2), 'subagent')
  await put(join(parent, 'subagents', id(2), 'meta.json'), '{}')
  afterGrokDelete = async (sid) => {
    if (sid === id(1)) await put(join(home, '.grok', 'active_sessions.json'), JSON.stringify([{ session_id: id(2), pid: process.pid }]))
  }
  const p = project('grok', 'cwd', [version(id(1), 'cwd')])
  assert.equal((await runDelete([p], { kind: 'project', projectKey: p.key }, ['sessions'])).error?.code, 'grok-session-open')
  assert.ok(existsSync(child))
  assert.deepEqual(cliCalls, [id(1)])
})

test('Codex relative output mappings cannot turn the current directory into a cleanup root', async () => {
  await put(join(home, 'workspaces', '2026-01-01', 'keep', 'outputs', 'file.txt'))
  await put(CODEX_GLOBAL_STATE, JSON.stringify({ 'thread-projectless-output-directories': { [id(1)]: 'workspaces\\2026-01-01\\keep\\outputs' } }))
  const cwd = process.cwd()
  try {
    process.chdir(home)
    assert.deepEqual((await scanCodexResidue()).folders, [])
  } finally {
    process.chdir(cwd)
  }
})

test('Codex unavailable thread indexes are distinct from an unused workspace', async () => {
  const path = join(home, '.codex', 'state_5.sqlite')
  const moved = path + '.unavailable'
  db.close()
  await (await import('node:fs/promises')).rename(path, moved)
  try {
    assert.equal(codexThreadsIn('C:\\example'), null)
  } finally {
    await (await import('node:fs/promises')).rename(moved, path)
    db = new DatabaseSync(path)
  }
})

test('Codex deletes leftover rollout copies when both ids in the filename are selected', async () => {
  const rollouts = [1, 2].map((n) => join(home, '.codex', 'sessions', `rollout-2026-01-01-${id(n)}.jsonl`))
  for (const [i, path] of rollouts.entries()) {
    await put(path)
    db.prepare('INSERT INTO threads VALUES (?, ?, 1, 1, ?, ?, NULL, NULL, 0)').run(id(i + 1), path, i === 0 ? 'vscode' : '{"subagent":{}}', 'C:\\example')
  }
  db.prepare('INSERT INTO thread_spawn_edges VALUES (?, ?, ?)').run(id(1), id(2), 'done')
  const extra = rollouts[0].replace('.jsonl', `_${id(2)}.jsonl`)
  await put(extra)
  const p = project('codex', 'fixture', [version(id(1), '')])
  assert.equal((await runDelete([p], { kind: 'project', projectKey: p.key }, ['sessions'])).ok, true)
  assert.ok(!existsSync(extra))
  assert.deepEqual(trashed, [extra])
})

for (const residue of [false, true]) test(`Codex ${residue ? 'residue' : 'session'} cleanup keeps caches when Desktop opens during thread/delete`, async () => {
  const rollout = await codexResidueFixture()
  const projects = []
  let target = { kind: 'residue', projectKey: 'codex:residue' }
  if (!residue) {
    db.prepare('INSERT INTO threads VALUES (?, ?, 1, 1, ?, ?, NULL, NULL, 0)').run(id(1), rollout, 'vscode', 'C:\\example')
    const p = project('codex', 'fixture', [version(id(1), '')])
    projects.push(p)
    target = { kind: 'session', projectKey: p.key, id: id(1) }
  }
  const before = await readFile(CODEX_GLOBAL_STATE, 'utf8')
  startDesktopOnDelete = true
  assert.equal((await runDelete(projects, target, ['sessions', 'cache', 'artifacts', 'output'])).error?.code, 'codex-running')
  assert.equal(await readFile(CODEX_GLOBAL_STATE, 'utf8'), before)
  assert.deepEqual(trashed, [])
})

test('Codex residue and deletion prune .codex-global-state.sqlite atomically while keeping deleted markers', async () => {
  const owner = 'c'.repeat(64)
  const deleted = id(1)
  const keep = id(2)
  const ws = join(home, 'workspaces', '2026-01-02', 'co')
  await put(join(ws, 'outputs', 'out.txt'))
  await age(join(home, 'workspaces'))
  db.prepare('INSERT INTO threads VALUES (?, ?, 1, 1, ?, ?, ?, NULL, 0)').run(keep, 'rk', 'vscode', home, 'Keep')

  const sdb = new DatabaseSync(CODEX_GLOBAL_STATE_DB)
  sdb.exec('CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key)) WITHOUT ROWID;')
  const ins = sdb.prepare('INSERT INTO settings VALUES (?, ?, ?)')
  ins.run('global', 'projectless-thread-ids', JSON.stringify([deleted, keep]))
  ins.run('global', `electron-owner-value:thread-projectless-output-directories:${owner}`, JSON.stringify({ [deleted]: join(ws, 'outputs') }))
  ins.run('atom', 'prompt-history', JSON.stringify({ [deleted]: ['old'], [keep]: ['cur'] }))
  ins.run(`electron-owner-atoms:${owner}`, `codex-writing-block-deleted-thread-v1:${deleted}`, 'true')
  ins.run(`electron-owner-atoms:${owner}`, `thread-reference-capability:${deleted}`, '"v1"')
  sdb.close()

  const target = { kind: 'residue', projectKey: 'codex:residue' }
  const plan = await planDelete([], target)
  assert.deepEqual(plan.items.map((x) => [x.path, x.kind]), [
    [CODEX_GLOBAL_STATE_DB, 'cache'],
    [ws, 'output'],
  ])
  assert.equal((await runDelete([], target, ['cache', 'output'])).ok, true)
  assert.deepEqual(trashed, [ws])

  const check = new DatabaseSync(CODEX_GLOBAL_STATE_DB, { readOnly: true })
  let rows
  try {
    rows = Object.fromEntries(check.prepare("SELECT scope || ':' || key AS k, value FROM settings").all().map((r) => [r.k, JSON.parse(r.value)]))
  } finally {
    check.close()
  }
  assert.deepEqual(rows['global:projectless-thread-ids'], [keep])
  assert.deepEqual(rows[`global:electron-owner-value:thread-projectless-output-directories:${owner}`], {})
  assert.deepEqual(rows['atom:prompt-history'], { [keep]: ['cur'] })
  assert.equal(rows[`electron-owner-atoms:${owner}:codex-writing-block-deleted-thread-v1:${deleted}`], true)
  assert.equal(rows[`electron-owner-atoms:${owner}:thread-reference-capability:${deleted}`], undefined)
  assert.deepEqual((await scanCodexResidue()).stateIds, [])

  const { readdir } = await import('node:fs/promises')
  const backups = await readdir(join(home, 'appdata', 'codex-backups'))
  assert.ok(existsSync(join(home, 'appdata', 'codex-backups', backups[0], '.codex-global-state.sqlite')))
})

// ---- Antigravity ----------------------------------------------------------------

const agyDir = (...rest) => join(home, '.gemini', ...rest)
const agyStorage = () => join(home, 'appdata', 'Antigravity', 'app_storage.json')
const layoutKey = (cid) => `antigravity-multi-conversation-layout-v3-${cid}`
/** Conversations of one data folder: `[id, parent id, running]`, each with a database, a brain folder and an index row. */
async function agyHome(name, rows) {
  await mkdir(agyDir(name), { recursive: true })
  const index = new DatabaseSync(agyDir(name, 'conversation_summaries.db'))
  index.exec(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, step_count integer, last_modified_time datetime,
    workspace_uris text, status text, project_id text, agent_name text, parent_conversation_id text, killed numeric, not_fully_idle numeric)`)
  for (const [cid, parent = '', running = false, stored = true] of rows) {
    index.prepare(`INSERT INTO conversation_summaries VALUES (?, 'Fixture', 1, '2026-01-02 03:04:05+00:00', '[]', 'CASCADE_RUN_STATUS_IDLE', '', '', ?, 0, ?)`).run(cid, parent, running ? 1 : 0)
    if (!stored) continue
    await put(agyDir(name, 'conversations', cid + '.db'))
    await put(agyDir(name, 'brain', cid, 'scratch', 'notes.md'))
  }
  index.close()
}
const agyProject = (name, ids) => {
  const p = project('agy', `${name}:fixture`, ids.map((cid) => version(cid, name)))
  p.source = 'antigravity'
  return p
}

test('Antigravity deletion runs the CLI for the conversation, then recycles the folders of what it removed', async () => {
  await agyHome('antigravity', [[id(1)], [id(2), id(1)], [id(3)]])
  await put(agyDir('antigravity', 'annotations', id(1) + '.pbtxt'))
  await mkdir(agyDir('antigravity', 'worktrees', id(1)), { recursive: true })
  await put(agyDir('antigravity', 'worktrees', id(2), 'repo', 'file.txt'))
  await put(agyStorage(), JSON.stringify({ [layoutKey(id(1))]: '{}', [layoutKey(id(3))]: '{}', zoomLevel: '0' }))
  const p = agyProject('antigravity', [id(1), id(3)])
  const target = { kind: 'session', projectKey: p.key, id: id(1) }
  const plan = await planDelete([p], target)
  assert.equal(plan.mode, 'agy')
  assert.equal(plan.blocked, undefined)
  assert.deepEqual(
    plan.items.map((x) => [x.path, x.kind]),
    [
      [agyDir('antigravity', 'conversations', id(1) + '.db'), 'sessions'],
      [agyDir('antigravity', 'annotations', id(1) + '.pbtxt'), 'sessions'],
      [agyDir('antigravity', 'brain', id(1)), 'artifacts'],
      [agyDir('antigravity', 'conversations', id(2) + '.db'), 'sessions'],
      [agyDir('antigravity', 'brain', id(2)), 'artifacts'],
      [agyStorage(), 'cache'],
    ],
  )
  const before = await readFile(agyStorage(), 'utf8')
  assert.equal((await runDelete([p], target, ['sessions', 'artifacts', 'cache'], plan.items.map((x) => x.path))).ok, true)
  assert.deepEqual(agyCalls, [['antigravity', id(1)]])
  assert.deepEqual(new Set(trashed), new Set([agyDir('antigravity', 'brain', id(1)), agyDir('antigravity', 'brain', id(2))]))
  assert.ok(existsSync(agyDir('antigravity', 'brain', id(3))))
  assert.ok(existsSync(agyDir('antigravity', 'conversations', id(3) + '.db')))
  assert.deepEqual(Object.keys(JSON.parse(await readFile(agyStorage(), 'utf8'))), [layoutKey(id(3)), 'zoomLevel'])
  const [backup] = await readdir(join(home, 'appdata', 'agy-backups'))
  assert.equal(await readFile(join(home, 'appdata', 'agy-backups', backup, 'app_storage.json'), 'utf8'), before)
  // An emptied worktree folder goes; one with files is a git worktree of the user's repository and stays.
  assert.ok(!existsSync(agyDir('antigravity', 'worktrees', id(1))))
  assert.ok(existsSync(agyDir('antigravity', 'worktrees', id(2), 'repo', 'file.txt')))
})

test('Antigravity refuses deletion while Desktop runs or the agent works on a subagent conversation', async () => {
  await agyHome('antigravity', [[id(1)], [id(2), id(1), true]])
  await agyHome('wrapper', [[id(5)]])
  const desktop = agyProject('antigravity', [id(1)])
  const wrapper = agyProject('wrapper', [id(5)])
  assert.equal((await runDelete([desktop], { kind: 'project', projectKey: desktop.key }, ['sessions', 'artifacts'])).error.code, 'agy-session-open')
  agyDesktopRunning = true
  assert.equal((await planDelete([desktop], { kind: 'project', projectKey: desktop.key })).blocked.code, 'agy-running')
  // Desktop does not hold another data folder's conversations.
  assert.equal((await runDelete([wrapper], { kind: 'project', projectKey: wrapper.key }, ['sessions', 'artifacts'])).ok, true)
  assert.deepEqual(agyCalls, [['wrapper', id(5)]])
  assert.deepEqual(trashed, [agyDir('wrapper', 'brain', id(5))])
})

test('Antigravity keeps every folder when the CLI fails, and the artifact folder when it is deselected', async () => {
  await agyHome('antigravity', [[id(1)], [id(2)]])
  const p = agyProject('antigravity', [id(1), id(2)])
  agyFailure = 'presence lock held'
  const failed = await runDelete([p], { kind: 'session', projectKey: p.key, id: id(1) }, ['sessions', 'artifacts'])
  assert.deepEqual(failed.error, { code: 'agy-failed', detail: 'presence lock held' })
  assert.deepEqual(trashed, [])
  agyFailure = null
  // Without the conversation records nothing is removed: the folder belongs to a conversation that stays.
  assert.equal((await runDelete([p], { kind: 'session', projectKey: p.key, id: id(1) }, ['artifacts'])).ok, true)
  assert.equal(agyCalls.length, 1)
  assert.equal((await runDelete([p], { kind: 'session', projectKey: p.key, id: id(2) }, ['sessions'])).ok, true)
  assert.deepEqual(trashed, [])
  assert.ok(existsSync(agyDir('antigravity', 'brain', id(2))))
  assert.ok(!existsSync(agyDir('antigravity', 'conversations', id(2) + '.db')))
})

test('Antigravity residue finds orphan subagents, folders without a conversation and stale UI entries, and skips recent ones', async () => {
  // id(2) lost its parent id(1); id(3) is listed; id(7) and id(8) only left folders behind.
  await agyHome('antigravity', [[id(1), '', false, false], [id(2), id(1)], [id(3)]])
  await put(agyDir('antigravity', 'brain', id(7), 'old.md'))
  await put(agyDir('antigravity', 'annotations', id(7) + '.pbtxt'))
  await put(agyDir('antigravity', 'brain', 'tempmediaStorage', 'shared.bin'))
  await age(agyDir('antigravity'))
  await put(agyDir('antigravity', 'brain', id(8), 'recent.md'))
  await put(agyStorage(), JSON.stringify({ [layoutKey(id(3))]: '{}', [layoutKey(id(9))]: '{}' }))
  const target = { kind: 'residue', projectKey: 'agy:residue' }
  const plan = await planDelete([], target)
  assert.deepEqual(
    plan.items.map((x) => [x.path, x.kind]).sort(),
    [
      [agyDir('antigravity', 'annotations', id(7) + '.pbtxt'), 'cache'],
      [agyDir('antigravity', 'brain', id(2)), 'artifacts'],
      [agyDir('antigravity', 'brain', id(7)), 'artifacts'],
      [agyDir('antigravity', 'conversations', id(2) + '.db'), 'sessions'],
      [agyStorage(), 'cache'],
    ].sort(),
  )
  assert.equal((await runDelete([], target, ['sessions', 'artifacts', 'cache'])).ok, true)
  assert.deepEqual(agyCalls, [['antigravity', id(2)]])
  assert.deepEqual(
    new Set(trashed),
    new Set([agyDir('antigravity', 'brain', id(2)), agyDir('antigravity', 'brain', id(7)), agyDir('antigravity', 'annotations', id(7) + '.pbtxt')]),
  )
  assert.deepEqual(Object.keys(JSON.parse(await readFile(agyStorage(), 'utf8'))), [layoutKey(id(3))])
  assert.ok(existsSync(agyDir('antigravity', 'brain', id(8), 'recent.md')))
  assert.ok(existsSync(agyDir('antigravity', 'brain', 'tempmediaStorage', 'shared.bin')))
  assert.deepEqual((await planDelete([], target)).items, [])
})

// ---- Claude Code: paths that must and must not go --------------------------------------

const tempHash = (dir) => createHash('sha256').update(dir.toLowerCase()).digest('hex').slice(0, 16)

test('Claude deletion finds the hashed temporary workspace, and residue leaves an open project alone under its hash', async () => {
  const v = version(id(1), 'D--Work-App')
  const p = project('claude', 'D:\\Work\\App', [v])
  const hashed = join(home, 'claude', tempHash(v.dir))
  await put(join(PROJECTS_DIR, v.dir, v.id + '.jsonl'))
  await put(join(hashed, v.id, 'scratchpad', 'notes.txt'))
  await put(join(home, '.claude', 'tasks', v.id, '1.json'))
  const plan = await planDelete([p], { kind: 'session', projectKey: p.key, id: v.id })
  assert.deepEqual(plan.items.filter((x) => x.kind === 'temp').map((x) => x.path), [join(hashed, v.id)])
  assert.ok(plan.items.some((x) => x.path === join(home, '.claude', 'tasks', v.id)))

  // A session of this project is open; its temporary folder may use another id than its transcript.
  await put(join(hashed, id(2), 'tasks', 'out.txt'))
  await age(hashed)
  await put(join(home, '.claude', 'sessions', process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: v.id }))
  assert.deepEqual((await planDelete([p], { kind: 'residue', projectKey: 'residue' })).items, [])
})

test('Claude never derives folders from a session file that is not named after a session id', async () => {
  const dir = 'D--Work-App'
  await put(join(PROJECTS_DIR, dir, 'memory.jsonl'))
  await put(join(PROJECTS_DIR, dir, 'memory', 'MEMORY.md'))
  const odd = project('claude', 'D:\\Work\\App', [version('memory', dir), version('.', dir), version('..', dir)])
  const plan = await planDelete([odd], { kind: 'project', projectKey: odd.key })
  assert.deepEqual(plan.items.filter((x) => x.kind !== 'memory').map((x) => x.path), [join(PROJECTS_DIR, dir, 'memory.jsonl')])
})

test('Claude residue lists only what Claude Code puts in a project folder, and keeps memory a live session wrote', async () => {
  const dir = join(PROJECTS_DIR, 'orphan')
  await put(join(dir, id(5) + '.jsonl.pre-import'))
  await put(join(dir, 'notes.txt'))
  await put(join(dir, id(6), 'subagents', 'agent-1.jsonl'))
  await put(join(dir, 'memory', 'fact.md'), `---\nname: fact\nmetadata:\n  originSessionId: ${id(1)}\n---\nbody`)
  await put(join(PROJECTS_DIR, 'elsewhere', id(1) + '.jsonl'), '{"type":"assistant"}\n')
  await age(PROJECTS_DIR)
  const p = project('claude', 'C:\\elsewhere', [version(id(1), 'elsewhere')])
  const plan = await planDelete([p], { kind: 'residue', projectKey: 'residue' })
  assert.deepEqual(plan.items.map((x) => [x.path, x.kind]), [[join(dir, id(6)), 'artifacts']])
})

test('Claude residue cleanup keeps shared folders and never removes a junction it emptied', async () => {
  const real = join(home, 'workspaces', 'real-history')
  await put(join(real, id(7), 'backup'))
  await mkdir(join(home, '.claude'), { recursive: true })
  await symlink(real, join(home, '.claude', 'file-history'), 'junction')
  await put(join(home, '.claude', 'session-env', id(8), 'env'))
  await age(real)
  await age(join(home, '.claude', 'session-env'))
  assert.equal((await runDelete([], { kind: 'residue', projectKey: 'residue' }, ['history', 'artifacts'])).ok, true)
  assert.equal(trashed.length, 2)
  assert.ok(existsSync(join(home, '.claude', 'file-history')))
  assert.ok(existsSync(join(home, '.claude', 'session-env')))
})

test('a deletion whose plan grew since it was confirmed is refused', async () => {
  const v1 = version(id(1), 'a')
  const p = project('claude', 'C:\\example', [v1])
  await put(join(PROJECTS_DIR, 'a', id(1) + '.jsonl'))
  const target = { kind: 'session', projectKey: p.key, id: id(1) }
  const confirmed = (await planDelete([p], target)).items.map((x) => x.path)
  // The conversation gained a version after the dialog was shown.
  p.sessions[0].versions.push(version(id(2), 'a'))
  await put(join(PROJECTS_DIR, 'a', id(2) + '.jsonl'))
  assert.deepEqual((await runDelete([p], target, ['sessions'], confirmed)).error, { code: 'plan-changed' })
  assert.deepEqual(trashed, [])
  assert.equal((await runDelete([p], target, ['sessions'], [...confirmed, join(PROJECTS_DIR, 'a', id(2) + '.jsonl')])).ok, true)
  assert.equal(trashed.length, 2)
})

test('Claude prompt history loses the deleted session by its id field, with a backup, while no session is open', async () => {
  const history = join(home, '.claude', 'history.jsonl')
  const line = (sessionId, display, hash) => JSON.stringify({ display, sessionId, project: 'C:\\example', pastedContents: hash ? { 1: { contentHash: hash } } : {} })
  const keep = line(id(2), `mentions ${id(1)}`, 'bbbb')
  const original = [line(id(1), 'first', 'aaaa'), keep, line(id(1), 'again', 'bbbb'), ''].join('\n')
  await put(history, original)
  await put(join(home, '.claude', 'paste-cache', 'aaaa.txt'))
  await put(join(home, '.claude', 'paste-cache', 'bbbb.txt'))
  await put(join(PROJECTS_DIR, 'a', id(1) + '.jsonl'))
  const p = project('claude', 'C:\\example', [version(id(1), 'a')])
  const target = { kind: 'session', projectKey: p.key, id: id(1) }

  // Another session is open: it appends to the history, so the file is not touched.
  await put(join(home, '.claude', 'sessions', process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: id(9) }))
  assert.ok(!(await planDelete([p], target)).items.some((x) => x.kind === 'cache'))
  await rm(join(home, '.claude', 'sessions'), { recursive: true })

  // The pasted text only the deleted prompts refer to is part of what the dialog shows.
  assert.deepEqual((await planDelete([p], target)).items.filter((x) => x.kind === 'cache').map((x) => x.path), [history, join(home, '.claude', 'paste-cache', 'aaaa.txt')])
  assert.equal((await runDelete([p], target, ['sessions', 'cache'])).ok, true)
  assert.equal(await readFile(history, 'utf8'), keep + '\n')
  const [backup] = await readdir(join(home, 'appdata', 'claude-backups'))
  assert.equal(await readFile(join(home, 'appdata', 'claude-backups', backup, 'history.jsonl'), 'utf8'), original)
  // Pasted text still referenced by a remaining prompt stays.
  assert.ok(trashed.includes(join(home, '.claude', 'paste-cache', 'aaaa.txt')))
  assert.ok(existsSync(join(home, '.claude', 'paste-cache', 'bbbb.txt')))
})

// ---- Codex: threads the index links in other ways ----------------------------------------

test('Codex keeps the working folder of a thread that was filed under a project', async () => {
  const workspace = join(home, 'workspaces', '2026-01-01', 'filed')
  await put(join(workspace, 'outputs', 'result.txt'))
  const rollout = join(home, '.codex', 'sessions', `rollout-2026-01-01-${id(1)}.jsonl`)
  await put(rollout)
  db.prepare('INSERT INTO threads VALUES (?, ?, 1, 1, ?, ?, ?, NULL, 0)').run(id(1), rollout, 'vscode', workspace, 'Fixture')
  await put(CODEX_GLOBAL_STATE, JSON.stringify({
    'thread-projectless-output-directories': { [id(1)]: join(workspace, 'outputs') },
    'thread-project-assignments': { [id(1)]: { projectId: 'project', projectKind: 'local' } },
    'local-projects': { project: { id: 'project', rootPaths: [join(home, 'workspaces', 'elsewhere')] } },
  }))
  const p = project('codex', 'fixture', [version(id(1), '')])
  const plan = await planDelete([p], { kind: 'project', projectKey: p.key })
  assert.ok(!plan.items.some((x) => x.kind === 'output'))
  assert.equal((await runDelete([p], { kind: 'project', projectKey: p.key }, ['sessions', 'artifacts', 'output'])).ok, true)
  assert.ok(existsSync(join(workspace, 'outputs', 'result.txt')))
})

test('Codex deletes a thread with its review threads, forks before the thread they continue, and lists orphaned reviews as residue', async () => {
  const sessions = join(home, '.codex', 'sessions')
  const meta = (payload) => JSON.stringify({ type: 'session_meta', payload }) + '\n'
  // Rollout metadata is cached by path, so these files have names no other test uses.
  const rollout = async (tid, payload = {}) => {
    const path = join(sessions, `rollout-2026-03-03-${tid}.jsonl`)
    await put(path, meta(payload))
    return path
  }
  const add = (tid, path, source = 'vscode') => db.prepare('INSERT INTO threads VALUES (?, ?, 1, 1, ?, ?, ?, NULL, 0)').run(tid, path, source, home, 'Fixture')
  const guardian = '{"subagent":{"other":"guardian"}}'
  add(id(1), await rollout(id(1)))
  // A fork of thread 1, and reviews of thread 1 and of a thread that no longer exists.
  add(id(2), await rollout(id(2), { history_base: { thread_id: id(1), end_ordinal_exclusive: 5 } }))
  add(id(3), await rollout(id(3), { parent_thread_id: id(1) }), guardian)
  add(id(4), await rollout(id(4), { parent_thread_id: id(9) }), guardian)
  add(id(5), await rollout(id(5)))
  await age(sessions)

  const residue = await planDelete([], { kind: 'residue', projectKey: 'codex:residue' })
  assert.deepEqual(residue.items.map((x) => x.path), [join(sessions, `rollout-2026-03-03-${id(4)}.jsonl`)])

  const p = project('codex', 'fixture', [version(id(1), ''), version(id(2), ''), version(id(5), '')])
  assert.equal((await runDelete([p], { kind: 'project', projectKey: p.key }, ['sessions'])).ok, true)
  // The fork goes first; the review of thread 1 follows once the threads are gone; the other review stays.
  assert.deepEqual(cliCalls, [id(2), id(1), id(5), id(3)])
  assert.deepEqual(db.prepare('SELECT id FROM threads').all().map((r) => r.id), [id(4)])
})

test('Claude memory belongs to the repository: sessions started in its subfolders share it, and deleting one of them keeps it', async () => {
  const repo = join(home, 'workspaces', 'repo')
  const sub = join(repo, 'packages', 'app')
  await put(join(repo, '.git', 'HEAD'))
  await put(join(sub, 'index.js'))
  // A worktree's `.git` is a file that points into the main repository.
  const worktree = join(home, 'workspaces', 'wt')
  await put(join(worktree, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'wt')}\n`)
  await put(join(home, 'workspaces', 'plain', 'a.txt'))
  assert.equal(memoryRoot(sub), repo)
  assert.equal(memoryRoot(worktree), repo)
  assert.equal(memoryRoot(join(home, 'workspaces', 'plain')), join(home, 'workspaces', 'plain'))
  // A folder that no longer exists is not looked up in whatever repository now surrounds its path.
  assert.equal(memoryRoot(join(repo, 'removed', 'deep')), join(repo, 'removed', 'deep'))
  assert.equal(projectMemoryDir(sub), projectMemoryDir(repo))

  const root = project('claude', repo, [version(id(1), 'root')])
  const child = project('claude', sub, [version(id(2), 'child')])
  await put(join(PROJECTS_DIR, 'root', id(1) + '.jsonl'))
  await put(join(PROJECTS_DIR, 'child', id(2) + '.jsonl'))
  await put(join(projectMemoryDir(repo), 'MEMORY.md'))
  for (const p of [root, child]) {
    assert.ok(!(await planDelete([root, child], { kind: 'project', projectKey: p.key })).items.some((x) => x.kind === 'memory'), p.path)
  }
  assert.deepEqual((await planDelete([root], { kind: 'project', projectKey: root.key })).items.filter((x) => x.kind === 'memory').map((x) => x.path), [projectMemoryDir(repo)])
})

test('Antigravity keeps the folder of a conversation the CLI did not delete, however it is stored', async () => {
  // An orphan subagent that `agy conversations compact` keeps under another extension.
  await agyHome('antigravity', [[id(1), '', false, false], [id(2), id(1)]])
  await rm(agyDir('antigravity', 'conversations', id(2) + '.db'))
  await put(agyDir('antigravity', 'conversations', id(2) + '.db.zst'))
  await age(agyDir('antigravity'))
  agyFailure = 'cannot open compacted conversation'
  const r = await runDelete([], { kind: 'residue', projectKey: 'agy:residue' }, ['sessions', 'artifacts', 'cache'])
  assert.equal(r.error.code, 'agy-failed')
  assert.deepEqual(trashed, [])
  assert.ok(existsSync(agyDir('antigravity', 'brain', id(2))))
})

test('Antigravity residue leaves a recently written conversation, a running one and a linked folder alone', async () => {
  // id(2): orphan with a fresh write-ahead log. id(4): no file, but the index says it is being worked on.
  await agyHome('antigravity', [[id(1), '', false, false], [id(2), id(1)], [id(4), '', true, false]])
  await put(agyDir('antigravity', 'brain', id(4), 'old.md'))
  await put(agyDir('antigravity', 'brain', id(7), 'old.md'))
  await age(agyDir('antigravity'))
  await put(agyDir('antigravity', 'conversations', id(2) + '.db-wal'))
  // Another data folder whose `brain` is a junction into Desktop's.
  await agyHome('wrapper', [])
  await symlink(agyDir('antigravity', 'brain'), agyDir('wrapper', 'brain'), 'junction')
  const plan = await planDelete([], { kind: 'residue', projectKey: 'agy:residue' })
  assert.deepEqual(plan.items.map((x) => x.path), [agyDir('antigravity', 'brain', id(7))])
})

test('Claude residue keeps the hashed temporary folder of an empty transcript while its project has a session open', async () => {
  const dir = 'D--Work-App'
  await put(join(PROJECTS_DIR, dir, id(1) + '.jsonl'), '{"type":"assistant"}\n')
  await put(join(PROJECTS_DIR, dir, id(2) + '.jsonl'), '')
  await put(join(home, 'claude', tempHash(dir), id(2), 'tasks', 'out.txt'))
  await age(join(PROJECTS_DIR, dir))
  await age(join(home, 'claude'))
  await put(join(home, '.claude', 'sessions', process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: id(1) }))
  const p = project('claude', 'D:\\Work\\App', [version(id(1), dir)])
  const plan = await planDelete([p], { kind: 'residue', projectKey: 'residue' })
  assert.deepEqual(plan.items.map((x) => [x.path, x.kind]), [[join(PROJECTS_DIR, dir, id(2) + '.jsonl'), 'sessions']])
})

test('Codex keeps an orphaned review thread that an indexed thread still hangs from, and fails when the index is unreadable', async () => {
  const sessions = join(home, '.codex', 'sessions')
  const path = join(sessions, `rollout-2026-04-04-${id(4)}.jsonl`)
  await put(path, JSON.stringify({ type: 'session_meta', payload: { parent_thread_id: id(9) } }) + '\n')
  db.prepare('INSERT INTO threads VALUES (?, ?, 1, 1, ?, ?, ?, NULL, 0)').run(id(4), path, '{"subagent":{"other":"guardian"}}', home, 'Review')
  db.prepare('INSERT INTO threads VALUES (?, ?, 1, 1, ?, ?, ?, NULL, 0)').run(id(5), 'r5', '{"subagent":{}}', home, 'Child')
  db.prepare('INSERT INTO thread_spawn_edges VALUES (?, ?, ?)').run(id(4), id(5), 'done')
  await age(sessions)
  assert.deepEqual((await scanCodexResidue()).reviews, [])

  // The index goes away between listing and deleting: nothing is assumed deleted.
  const p = project('codex', 'fixture', [version(id(4), '')])
  db.close()
  await rm(join(home, '.codex', 'state_5.sqlite'))
  const r = await runDelete([p], { kind: 'session', projectKey: p.key, id: id(4) }, ['sessions'])
  assert.equal(r.error.code, 'codex-failed')
  assert.deepEqual(cliCalls, [])
  db = new DatabaseSync(join(home, '.codex', 'state_5.sqlite'))
})
