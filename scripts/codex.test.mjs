import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

// The main process imports siblings without extensions (the bundler resolves them); Node needs `.ts`.
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context)
    } catch (e) {
      if (e.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw e
      return next(specifier + '.ts', context)
    }
  },
})

const home = await mkdtemp(join(tmpdir(), 'codex-history-'))
process.env.CODEX_HOME = home
const { codexDescendants, forgetThreads, loadCodexAgent, loadCodexSession, scanCodex, scanCodexResidue } = await import('../src/main/codex.ts')

const db = new DatabaseSync(join(home, 'state_5.sqlite'))
db.exec(`CREATE TABLE threads (id TEXT, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, cwd TEXT,
  title TEXT, first_user_message TEXT, archived INTEGER, model TEXT);
  CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT, status TEXT);`)
const add = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
add.run('assigned', 'r1', 100, 200, 'vscode', 'C:\\work\\app\\src', 'Assigned thread', null, 0, 'm')
add.run('by-root', 'r2', 100, 300, 'vscode', 'c:\\WORK\\app\\docs', '', 'First line\nmore', 1, 'm')
add.run('long-path', 'r7', 100, 350, 'vscode', '\\\\?\\C:\\work\\app', '# Files mentioned by the user:\n\n## a.png: C:\\a.png\n\n## My request for Codex:\nFix it', null, 0, 'm')
add.run('loose', 'r3', 100, 400, 'vscode', 'C:\\Users\\me\\Documents\\Codex\\x', 'Loose', null, 0, 'm')
add.run('script', 'r4', 100, 500, 'exec', 'C:\\elsewhere', 'Script', null, 0, 'm')
add.run('child', 'r5', 100, 600, '{"subagent":{"thread_spawn":{"agent_path":"/root/audit_docs","agent_nickname":"Ada"}}}', 'C:\\work\\app', 'Child', null, 0, 'sub-model')
add.run('grandchild', 'r6', 100, 700, '{"subagent":{}}', 'C:\\work\\app', 'Grandchild', null, 0, 'm')
db.prepare('INSERT INTO thread_spawn_edges VALUES (?, ?, ?)').run('assigned', 'child', 'open')
db.prepare('INSERT INTO thread_spawn_edges VALUES (?, ?, ?)').run('child', 'grandchild', 'open')
db.close()

const history = new DatabaseSync(join(home, 'thread_history_1.sqlite'))
history.exec(`CREATE TABLE thread_items (thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER,
  item_json TEXT, item_type TEXT); CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER, status TEXT);`)
let ordinal = 0
const item = (thread, turn, type, body) =>
  history.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(thread, turn, String(ordinal), ++ordinal, 1000 + ordinal, JSON.stringify({ type, ...body }), type)
const text = (t) => ({ content: [{ type: 'text', text: t }] })
item('assigned', 't1', 'userMessage', text('# Files mentioned by the user:\n\n## x.png: C:\\x.png\n\n## My request:\nCheck the build'))
item('assigned', 't1', 'agentMessage', { text: 'Looking around.', phase: 'commentary' })
item('assigned', 't1', 'commandExecution', { command: 'ls' })
item('assigned', 't1', 'subAgentActivity', { agentThreadId: 'child', kind: 'spawn' })
item('assigned', 't1', 'mcpToolCall', { server: 'docs', tool: 'search', status: 'completed' })
item('assigned', 't1', 'reasoning', { summary: ['hidden thinking'] })
item('assigned', 't1', 'agentMessage', { text: 'Build is fine.', phase: 'final_answer' })
item('assigned', 't2', 'agentMessage', { text: 'Subagent reported back.', phase: 'final_answer' })
item('assigned', 't3', 'contextCompaction', {})
item('assigned', 't3', 'userMessage', text('Next'))
item('child', 'c1', 'userMessage', text('Audit docs'))
item('child', 'c1', 'fileChange', {})
item('child', 'c1', 'agentMessage', { text: 'Docs ok', phase: 'final_answer' })
history.prepare('INSERT INTO thread_turns VALUES (?, ?, ?, ?)').run('child', 'c1', 1, 'completed')
history.close()

const state = {
  'local-projects': { p1: { id: 'p1', name: 'App', rootPaths: ['C:\\work\\app'] } },
  'thread-project-assignments': { assigned: { projectKind: 'local', projectId: 'p1' } },
  'projectless-thread-ids': ['loose'],
  'thread-projectless-output-directories': { loose: 'C:\\Users\\me\\Documents\\Codex\\x' },
}
await writeFile(join(home, '.codex-global-state.json'), JSON.stringify(state))
await writeFile(join(home, 'session_index.jsonl'), [{ id: 'loose', thread_name: 'Old name' }, { id: 'loose', thread_name: 'Renamed' }].map((r) => JSON.stringify(r)).join('\n'))

test.after(() => rm(home, { recursive: true, force: true }))

test('groups top-level threads like Codex Desktop and hides subagents', async () => {
  const projects = await scanCodex()
  const byKey = Object.fromEntries(projects.map((p) => [p.key, p]))
  assert.deepEqual(Object.keys(byKey).sort(), ['codex:c:\\elsewhere', 'codex:project:p1', 'codex:projectless'])
  const app = byKey['codex:project:p1']
  assert.equal(app.name, 'App')
  // A long-path (\\?\) working folder belongs to the same project as the plain path.
  assert.deepEqual(app.sessions.map((s) => s.id), ['long-path', 'by-root', 'assigned'])
  assert.equal(app.sessions[0].title, 'Fix it')
  assert.equal(app.sessions[1].title, 'First line')
  assert.equal(app.sessions[1].archived, true)
  assert.equal(byKey['codex:projectless'].projectless, true)
  assert.equal(byKey['codex:projectless'].sessions[0].title, 'Renamed')
  assert.equal(byKey['codex:c:\\elsewhere'].sessions[0].headless, true)
})

test('builds prompts, final answers, steps, subagents and MCP calls from Codex history items', async () => {
  assert.deepEqual(codexDescendants(['assigned']).map((t) => t.id), ['child', 'grandchild'])
  const [project] = (await scanCodex()).filter((p) => p.key === 'codex:project:p1')
  const { turns } = await loadCodexSession(project, project.sessions.find((s) => s.id === 'assigned'))
  assert.deepEqual(turns.map((t) => t.kind), ['user', 'assistant', 'resume', 'assistant', 'compact', 'user'])
  assert.equal(turns[0].text, 'Check the build')
  assert.equal(turns[1].text, 'Build is fine.')
  assert.deepEqual(turns[1].steps, ['Looking around.'])
  assert.deepEqual(turns[1].agents, [{ id: 'child', description: 'audit_docs', type: 'Ada', model: 'sub-model', state: 'done', toolCalls: 1 }])
  assert.deepEqual(turns[1].mcp, [{ server: 'docs', tool: 'search', count: 1, state: 'done' }])
  assert.equal(turns[3].text, 'Subagent reported back.')
  assert.ok(!JSON.stringify(turns).includes('hidden thinking'))
  const agent = await loadCodexAgent('assigned', 'child')
  assert.equal(agent.turns.at(-1).text, 'Docs ok')
  assert.equal((await loadCodexAgent('assigned', 'grandchild')).run.id, 'grandchild')
  assert.equal(await loadCodexAgent('by-root', 'child'), null)
})

test('forgets every key and list item that mentions a deleted thread', () => {
  const input = {
    'projectless-thread-ids': ['loose', 'keep'],
    'thread-projectless-output-directories': { loose: 'C:\\x', keep: 'C:\\y' },
    'electron-persisted-atom-state': { 'thread-workspace-state-v1:loose': {}, other: 1 },
    orders: { p: [{ id: 'loose' }, { id: 'keep' }] },
  }
  const { value, removed } = forgetThreads(input, ['loose'])
  assert.equal(removed, 4)
  assert.deepEqual(value, {
    'projectless-thread-ids': ['keep'],
    'thread-projectless-output-directories': { keep: 'C:\\y' },
    'electron-persisted-atom-state': { other: 1 },
    orders: { p: [{ id: 'keep' }] },
  })
})

test('finds leftovers of threads that are no longer indexed, with evidence, and leaves live ones alone', async () => {
  const { mkdir } = await import('node:fs/promises')
  const day = join(home, 'sessions', '2026', '01', '02')
  await mkdir(day, { recursive: true })
  const orphan = '01a00000-0000-7000-8000-000000000001'
  const live = 'assigned'
  await writeFile(join(day, `rollout-2026-01-02T00-00-00-${orphan}.jsonl.zst`), 'x')
  await writeFile(join(day, `rollout-2026-01-02T00-00-00-${orphan}_01a00000-0000-7000-8000-0000000000aa.jsonl`), 'x')
  const deleted = '01a00000-0000-7000-8000-000000000002'
  const cloud = '01a00000-0000-7000-8000-000000000003'
  const unknown = '01a00000-0000-7000-8000-000000000004'
  const ws = join(home, 'ws', '2026-01-02')
  const out = join(ws, 'old', 'outputs')
  const cloudOut = join(ws, 'cloud', 'outputs')
  await mkdir(out, { recursive: true })
  await mkdir(cloudOut, { recursive: true })
  await mkdir(join(ws, 'busy'), { recursive: true })
  const rw = new DatabaseSync(join(home, 'state_5.sqlite'))
  rw.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('busy-thread', 'r9', 1, 1, 'vscode', '\\\\?\\' + join(ws, 'busy'), 'Busy', null, 0, 'm')
  rw.close()
  await mkdir(join(home, 'generated_images', deleted), { recursive: true })
  await writeFile(
    join(home, '.codex-global-state.json'),
    JSON.stringify({
      ...state,
      'thread-projectless-output-directories': { ...state['thread-projectless-output-directories'], [deleted]: out, [cloud]: cloudOut },
      'thread-workspace-root-hints': { [deleted]: 'x', [cloud]: 'x', [unknown]: 'x' },
      'electron-persisted-atom-state': {
        [`codex-writing-block-deleted-thread-v1:${deleted}`]: true,
        [`codex-writing-block-deleted-thread-v1:${cloud}`]: true,
        'aeon-last-activity-v1': { [cloud]: 1 },
      },
    }),
  )
  const r = await scanCodexResidue()
  assert.deepEqual(r.rollouts.map((x) => x.id), [orphan, orphan])
  assert.deepEqual(r.stateIds, [deleted])
  // Working folders: the deleted chat's is listed, the one an indexed thread still uses is not.
  assert.deepEqual(r.folders.map((f) => [f.kind, f.path]).sort(), [['artifacts', join(home, 'generated_images', deleted)], ['output', join(ws, 'old')]])
  assert.ok(!JSON.stringify(r).includes(live))
  // Desktop's own deleted markers survive the cleanup of their thread.
  const { value } = forgetThreads({ [`codex-writing-block-deleted-thread-v1:${deleted}`]: true, [deleted]: 1 }, [deleted])
  assert.deepEqual(value, { [`codex-writing-block-deleted-thread-v1:${deleted}`]: true })
})

test('Codex keeps indexed threads visible even with no prompt, title or messages', async () => {
  const rw = new DatabaseSync(join(home, 'state_5.sqlite'))
  const insert = rw.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  insert.run('answer-only', 'answer-rollout', 100, 900, 'vscode', 'C:\\work\\app', null, null, 0, 'm')
  insert.run('empty-thread', 'empty-rollout', 100, 800, 'vscode', 'C:\\work\\app', null, null, 0, 'm')
  rw.close()
  const h = new DatabaseSync(join(home, 'thread_history_1.sqlite'))
  h.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'answer-only', 'a1', 'report', ++ordinal, 9000,
    JSON.stringify({ type: 'agentMessage', text: 'Standalone report', phase: 'final_answer' }), 'agentMessage',
  )
  h.close()
  const projects = await scanCodex()
  const project = projects.find((p) => p.key === 'codex:project:p1')
  const answer = project.sessions.find((s) => s.id === 'answer-only')
  const empty = project.sessions.find((s) => s.id === 'empty-thread')
  assert.ok(answer && empty)
  assert.equal(answer.headless, false)
  assert.equal(empty.headless, false)
  assert.deepEqual((await loadCodexSession(project, answer)).turns.map((t) => [t.kind, t.text]), [['assistant', 'Standalone report']])
  assert.deepEqual((await loadCodexSession(project, empty)).turns, [])
})

test('reads Desktop state that is kept per signed-in owner', async () => {
  const owner = 'a'.repeat(64)
  const deleted = '01a00000-0000-7000-8000-000000000002'
  const cloud = '01a00000-0000-7000-8000-000000000003'
  const ws = join(home, 'ws', '2026-01-02')
  await writeFile(
    join(home, '.codex-global-state.json'),
    JSON.stringify({
      'local-projects': state['local-projects'],
      'thread-project-assignments': state['thread-project-assignments'],
      'projectless-thread-ids': ['loose'],
      [`electron-owner-value:thread-projectless-output-directories:${owner}`]: {
        loose: 'C:\\Users\\me\\Documents\\Codex\\x',
        [deleted]: join(ws, 'old', 'outputs'),
        [cloud]: join(ws, 'cloud', 'outputs'),
      },
      [`electron-owner-atoms:${owner}`]: {
        [`codex-writing-block-deleted-thread-v1:${deleted}`]: true,
        [`codex-writing-block-deleted-thread-v1:${cloud}`]: true,
        'aeon-last-activity-v1': { [cloud]: 1 },
      },
    }),
  )
  const r = await scanCodexResidue()
  assert.deepEqual(r.stateIds, [deleted])
  assert.deepEqual(r.folders.filter((f) => f.kind === 'output').map((f) => f.path), [join(ws, 'old')])
})

test('stitches a thread history from the rollout branches it continues', async () => {
  const { mkdir } = await import('node:fs/promises')
  const { zstdCompressSync } = await import('node:zlib')
  const { codexSearchText } = await import('../src/main/codex.ts')
  const thread = '01a00000-0000-7000-8000-0000000000f0'
  const second = '01a00000-0000-7000-8000-0000000000f2'
  const third = '01a00000-0000-7000-8000-0000000000f3'
  const day = join(home, 'sessions', '2026', '01', '03')
  await mkdir(day, { recursive: true })
  const meta = (base) => JSON.stringify({ type: 'session_meta', payload: { id: thread, ...(base && { history_base: base }) } }) + '\n{"type":"event_msg"}\n'
  await writeFile(join(day, `rollout-2026-01-03T00-00-00-${thread}.jsonl.zst`), zstdCompressSync(Buffer.from(meta())))
  await writeFile(
    join(day, `rollout-2026-01-03T01-00-00-${thread}_${second}.jsonl.zst`),
    zstdCompressSync(Buffer.from(meta({ thread_id: thread, end_ordinal_exclusive: 3 }))),
  )
  const current = join(day, `rollout-2026-01-03T02-00-00-${thread}_${third}.jsonl`)
  await writeFile(current, meta({ thread_id: second, end_ordinal_exclusive: 6 }))
  const rw = new DatabaseSync(join(home, 'state_5.sqlite'))
  rw.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(thread, '\\\\?\\' + current, 100, 9999, 'vscode', 'C:\\work\\app', 'Forked', null, 0, 'm')
  rw.close()
  const h = new DatabaseSync(join(home, 'thread_history_1.sqlite'))
  const put = h.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)')
  const rows = [
    [thread, 'a', 1, 'userMessage', text('First question')],
    [thread, 'a', 2, 'agentMessage', { text: 'First answer', phase: 'final_answer' }],
    // Replaced by the second branch (an edited prompt).
    [thread, 'b', 3, 'userMessage', text('Edited away')],
    [thread, 'b', 4, 'agentMessage', { text: 'Abandoned answer', phase: 'final_answer' }],
    [second, 'c', 4, 'userMessage', text('Second question')],
    [second, 'c', 5, 'agentMessage', { text: 'Second answer', phase: 'final_answer' }],
    [second, 'd', 6, 'userMessage', text('Rolled back')],
    [third, 'e', 7, 'userMessage', text('Third question')],
    [third, 'e', 8, 'agentMessage', { text: 'Third answer', phase: 'final_answer' }],
  ]
  for (const [id, turn, n, type, body] of rows) put.run(id, turn, `${id}-${n}`, n, 5000 + n, JSON.stringify({ type, ...body }), type)
  h.close()
  const project = (await scanCodex()).find((p) => p.key === 'codex:project:p1')
  const { turns } = await loadCodexSession(project, project.sessions.find((s) => s.id === thread))
  const expected = ['First question', 'First answer', 'Second question', 'Second answer', 'Third question', 'Third answer']
  assert.deepEqual(turns.map((t) => t.text), expected)
  assert.deepEqual(await codexSearchText(thread), expected)
})

test('reads .codex-global-state.sqlite over a stale JSON file and picks the deepest matching project root', async () => {
  const owner = 'b'.repeat(64)
  const rw = new DatabaseSync(join(home, 'state_5.sqlite'))
  const insert = rw.prepare('INSERT INTO threads VALUES (?, ?, 100, 1000, ?, ?, ?, NULL, 0, ?)')
  insert.run('nested-unassigned', 'rn1', 'vscode', 'C:\\work\\app\\sub', 'Nested', 'm')
  insert.run('projectless-under-parent', 'rn2', 'vscode', 'C:\\work\\scratch', 'Projectless under parent', 'm')
  insert.run('sqlite-projectless', 'rn3', 'vscode', 'C:\\Users\\me\\Documents\\Codex\\2026-11-25\\co', 'Compare tools', 'm')
  rw.close()

  // Stale JSON omits the new projectless threads and keeps a deleted project.
  await writeFile(
    join(home, '.codex-global-state.json'),
    JSON.stringify({
      'local-projects': {
        parent: { id: 'parent', name: 'Work', rootPaths: ['C:\\work'] },
        gone: { id: 'gone', name: 'Gone', rootPaths: ['C:\\elsewhere'] },
      },
      'thread-project-assignments': { script: { projectKind: 'local', projectId: 'gone' } },
      'projectless-thread-ids': [],
    }),
  )

  const sdb = new DatabaseSync(join(home, '.codex-global-state.sqlite'))
  sdb.exec('CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key)) WITHOUT ROWID;')
  const put = sdb.prepare('INSERT INTO settings VALUES (?, ?, ?)')
  put.run('atom', 'shared-atom', JSON.stringify(1))
  put.run(`electron-owner-atoms:${owner}`, 'aeon-last-activity-v1', JSON.stringify({ '01a00000-0000-7000-8000-000000000099': 1 }))
  put.run('global', 'electron-persisted-atom-state', '{}')
  put.run('global', `electron-owner-atoms:${owner}`, '{}')
  put.run(
    'global',
    'local-projects',
    JSON.stringify({
      parent: { id: 'parent', name: 'Work', rootPaths: ['C:\\work'] },
      p1: { id: 'p1', name: 'App', rootPaths: ['C:\\work\\app'] },
    }),
  )
  put.run('global', 'thread-project-assignments', JSON.stringify({ assigned: { projectKind: 'local', projectId: 'p1' } }))
  put.run('global', 'projectless-thread-ids', JSON.stringify(['loose', 'projectless-under-parent', 'sqlite-projectless', 'script']))
  put.run(
    'global',
    `electron-owner-value:thread-projectless-output-directories:${owner}`,
    JSON.stringify({ 'sqlite-projectless': 'C:\\Users\\me\\Documents\\Codex\\2026-11-25\\co\\outputs' }),
  )
  sdb.close()

  try {
    const projects = await scanCodex()
    const byKey = Object.fromEntries(projects.map((p) => [p.key, p]))
    assert.equal(byKey['codex:project:gone'], undefined)
    assert.equal(byKey['codex:c:\\users\\me\\documents\\codex\\2026-11-25\\co'], undefined)
    // `C:\work\app\sub` matches `C:\work\app` rather than the shallower `C:\work` listed first.
    assert.ok(byKey['codex:project:p1'].sessions.some((s) => s.id === 'nested-unassigned'))
    assert.equal(byKey['codex:project:parent'], undefined)
    const projectlessIds = new Set(byKey['codex:projectless'].sessions.map((s) => s.id))
    assert.ok(projectlessIds.has('sqlite-projectless'))
    assert.ok(projectlessIds.has('projectless-under-parent'))
    assert.ok(projectlessIds.has('script'))
  } finally {
    await rm(join(home, '.codex-global-state.sqlite'), { force: true })
  }
})

test('forgets a thread by keys and bindings that name it, not by text that quotes its id', () => {
  const gone = '01a00000-0000-7000-8000-000000000001'
  const kept = '01a00000-0000-7000-8000-000000000002'
  const state = {
    'client-thread-bindings-v1': { 'client-a': gone, 'client-b': kept },
    'prompt-history': [{ threadId: kept, text: `compare with ${gone} please` }, { threadId: gone, text: 'mine' }],
    drafts: { [kept]: `see thread ${gone} for the earlier attempt`, [`draft:${gone}`]: 'unsent' },
    'thread-notes': { [kept]: { forkedFrom: gone, title: 'kept' } },
    order: [gone, kept, `local:${gone}`],
  }
  const { value, removed } = forgetThreads(state, [gone])
  assert.deepEqual(value, {
    'client-thread-bindings-v1': { 'client-b': kept },
    'prompt-history': [{ threadId: kept, text: `compare with ${gone} please` }],
    drafts: { [kept]: `see thread ${gone} for the earlier attempt` },
    'thread-notes': { [kept]: { forkedFrom: gone, title: 'kept' } },
    order: [kept],
  })
  assert.equal(removed, 5)
})
