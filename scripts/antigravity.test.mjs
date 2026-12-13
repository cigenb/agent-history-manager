import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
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

// Antigravity's data lives under the user profile; os.homedir() follows these variables.
const home = await mkdtemp(join(tmpdir(), 'agy-history-'))
process.env.USERPROFILE = home
process.env.HOME = home
const { agySearchText, loadAgyAgent, loadAgySession, pruneAgyStorage, scanAgy, scanAgyLeftovers, agyStoredIds, agyRunning } = await import(
  '../src/main/antigravity.ts'
)
test.after(() => rm(home, { recursive: true, force: true }))

// ---- protobuf fixtures --------------------------------------------------------

function varint(n) {
  const out = []
  while (n > 127) {
    out.push((n % 128) | 0x80)
    n = Math.floor(n / 128)
  }
  out.push(n)
  return Buffer.from(out)
}
/** One field: a number is written as a varint, anything else as a length-delimited value. */
function f(num, value) {
  if (typeof value === 'number') return Buffer.concat([varint(num * 8), varint(value)])
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value)
  return Buffer.concat([varint(num * 8 + 2), varint(bytes.length), bytes])
}
const m = (...fields) => Buffer.concat(fields)
const meta = (seconds, tool) => m(f(1, m(f(1, seconds))), ...(tool ? [f(4, m(f(1, 'call'), f(2, tool.name), f(3, JSON.stringify(tool.args))))] : []))

const USER = 14
const PLANNER = 15
const CHECKPOINT = 23
const MESSAGE = 101
const TOOL = 132
const user = (text, extra = []) => [USER, 3, m(f(19, m(f(2, text), ...extra)))]
const planner = (text, tools = false) => [PLANNER, 3, m(f(20, m(...(text ? [f(1, text)] : []), ...(tools ? [f(7, m(f(2, 'x')))] : []))))]
const tool = (name, args, status = 3) => [TOOL, status, m(f(140, 'tool output that the viewer never reads')), { name, args }]
const message = (sender, text) => [MESSAGE, 3, m(f(114, m(f(1, text), f(4, m(f(3, sender), f(4, text))))))]

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const dir = (name, ...rest) => join(home, '.gemini', name, ...rest)

async function conversation(homeName, cid, steps) {
  await mkdir(dir(homeName, 'conversations'), { recursive: true })
  const db = new DatabaseSync(dir(homeName, 'conversations', cid + '.db'))
  db.exec(`CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, status integer, has_subtrajectory numeric, metadata blob, step_payload blob)`)
  const add = db.prepare('INSERT INTO steps VALUES (?, ?, ?, 0, ?, ?)')
  steps.forEach(([type, status, payload, call], i) => add.run(i, type, status, meta(1_700_000_000 + i * 60, call), payload))
  db.close()
}

function summaries(homeName, rows, parents = []) {
  const db = new DatabaseSync(dir(homeName, 'conversation_summaries.db'))
  db.exec(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, step_count integer, last_modified_time datetime,
    workspace_uris text, status text, project_id text, agent_name text, parent_conversation_id text, killed numeric, not_fully_idle numeric);
    CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL)`)
  const add = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  for (const r of rows) {
    add.run(r.id, r.title ?? '', 1, r.time ?? '2026-01-02 03:04:05.1234567+00:00', JSON.stringify(r.uris ?? []), r.status ?? 'CASCADE_RUN_STATUS_IDLE', r.project ?? '',
      r.agent ?? '', r.parent ?? '', r.killed ? 1 : 0, r.busy ? 1 : 0)
  }
  for (const [child, parent] of parents) db.prepare('INSERT INTO conversation_parents VALUES (?, ?)').run(child, parent)
  db.close()
}

const PROJECT = '11111111-1111-4111-8111-111111111111'

test.before(async () => {
  await mkdir(dir('config', 'projects'), { recursive: true })
  await writeFile(
    dir('config', 'projects', PROJECT + '.json'),
    JSON.stringify({ id: PROJECT, name: 'Docs', projectResources: { resources: [{ gitFolder: { folderUri: 'file:///c%3A/work/docs%20site' } }] } }),
  )
  // Desktop: a project conversation with a subagent, a conversation outside projects, a side question, and a
  // row mirrored from nowhere (no database).
  await conversation('antigravity', id(1), [
    user('Fix the docs at "C:\\work\\docs site\\plan.md"'),
    planner('', true),
    tool('edit_file', { Path: 'C:\\work\\docs site\\plan.md', Target: 'old', Replacement: 'new' }),
    tool('call_mcp_tool', { ServerName: 'srv', ToolName: 'lookup', Arguments: {} }, 7),
    planner('Editing the plan.', true),
    tool('invoke_subagent', { Role: 'Checker', Prompt: 'Check it' }),
    tool('write_file', { Path: 'C:\\work\\docs site\\notes.txt', Content: 'not markdown' }),
    tool('edit_file', { Path: 'C:\\work\\docs site\\skipped.md', Target: 'a', Replacement: 'b' }, 7),
    planner('Waiting for the checker.'),
    message(id(2), 'Looks fine'),
    planner('The checker is done.'),
    [CHECKPOINT, 3, m(f(30, m(f(5, 'summary'))))],
    user('Thanks'),
    planner('You are welcome.'),
  ])
  await conversation('antigravity', id(2), [message(id(1), 'Check it'), planner('', true), tool('read_file', { Path: 'C:\\work\\docs site\\plan.md' }), tool('send_message', { Message: 'Looks fine', Recipient: id(1) })])
  await conversation('antigravity', id(3), [user('Loose question'), planner('Loose answer')])
  await conversation('antigravity', id(4), [user('Side question'), planner('Side answer')])
  summaries(
    'antigravity',
    [
      { id: id(1), title: 'Fix docs', project: PROJECT, uris: ['file:///c%3A/work/docs%20site'] },
      { id: id(2), parent: id(1), agent: 'self', project: PROJECT },
      { id: id(3), title: 'Loose', project: 'outside-of-project' },
      { id: id(4), title: 'Side' },
      { id: id(9), title: 'Mirrored from another data folder', project: PROJECT },
    ],
    [[id(4), id(1)]],
  )
  await mkdir(dir('antigravity', 'brain', id(1), '.system_generated', 'subagents'), { recursive: true })
  await writeFile(
    dir('antigravity', 'brain', id(1), '.system_generated', 'subagents', id(2) + '.json'),
    JSON.stringify({ conversationId: id(2), subagentDescriptor: { typeName: 'self', role: 'Checker' }, spawnStepIndex: 5 }),
  )
  // A wrapper's own data folder: its conversations are scripted, and one is being worked on.
  await conversation('wrapper', id(5), [user('Scripted'), planner('Scripted answer')])
  summaries('wrapper', [
    { id: id(5), title: 'Scripted', project: 'default-cli-project', uris: ['file:///D:/Repo/App', 'file:///D:/Other'], busy: true, status: 'CASCADE_RUN_STATUS_RUNNING' },
    { id: id(1), title: 'Mirror of a Desktop conversation', project: PROJECT },
  ])
})

test('groups conversations like Desktop, hides subagents and mirrored rows, and marks wrapper folders as scripted', async () => {
  const projects = await scanAgy()
  const shape = projects.map((p) => [p.key, p.name, p.path, !!p.projectless, p.sessions.map((s) => [s.id, s.title, s.headless])])
  assert.deepEqual(
    shape.sort((a, b) => a[0].localeCompare(b[0])),
    [
      [`agy:antigravity:project:${PROJECT}`, 'Docs', 'C:\\work\\docs site', false, [[id(1), 'Fix docs', false]]],
      ['agy:antigravity:projectless', '', '', true, [[id(3), 'Loose', false]]],
      ['agy:wrapper:d:\\repo\\app', 'App', 'D:\\Repo\\App', false, [[id(5), 'Scripted', true]]],
    ],
  )
  assert.equal(projects[0].sessions[0].lastActivity, Date.parse('2026-01-02T03:04:05.123Z'))
  assert.deepEqual([...(await agyRunning())], [id(5)])
})

test('reading a conversation leaves no SQLite side files beside its database', async () => {
  await scanAgy()
  const [project] = (await scanAgy()).filter((p) => p.key.endsWith(PROJECT))
  await loadAgySession(project, project.sessions[0])
  assert.deepEqual((await readdir(dir('antigravity', 'conversations'))).filter((n) => !n.endsWith('.db')), [])
  assert.ok(!existsSync(dir('antigravity', 'conversation_summaries.db-shm')))
})

test('builds prompts, final answers, steps, Markdown edits, MCP calls, subagents and resumes from steps', async () => {
  const [project] = (await scanAgy()).filter((p) => p.key.endsWith(PROJECT))
  const detail = await loadAgySession(project, project.sessions[0])
  assert.equal(detail.source, 'antigravity')
  assert.equal(detail.path, 'C:\\work\\docs site')
  assert.deepEqual(detail.files, ['C:\\work\\docs site\\plan.md', 'C:\\work\\docs site\\notes.txt', 'C:\\work\\docs site\\skipped.md'])
  const brief = detail.turns.map((t) =>
    t.kind === 'user' ? ['user', t.text] : t.kind === 'assistant' ? ['assistant', t.text, t.steps, t.edits.length, t.mcp.length, t.agents.length] : [t.kind, t.source, t.agent],
  )
  assert.deepEqual(brief, [
    ['user', 'Fix the docs at "C:\\work\\docs site\\plan.md"'],
    ['assistant', 'Waiting for the checker.', ['Editing the plan.'], 1, 1, 1],
    ['resume', 'agent', 'Checker'],
    ['assistant', 'The checker is done.', [], 0, 0, 0],
    ['compact', undefined, undefined],
    ['user', 'Thanks'],
    ['assistant', 'You are welcome.', [], 0, 0, 1],
  ])
  const first = detail.turns[1]
  assert.deepEqual(first.edits, [{ path: 'C:\\work\\docs site\\plan.md', kind: 'edit', hunks: [{ old: 'old', new: 'new' }] }])
  assert.deepEqual(first.mcp, [{ server: 'srv', tool: 'lookup', count: 1, state: 'error' }])
  assert.deepEqual(first.agents, [{ id: id(2), description: 'Checker', type: 'self', state: 'done', toolCalls: 2 }])
  // The side question is a conversation of its own that hangs from this one; no step records where it started.
  assert.deepEqual(detail.turns[6].agents.map((a) => a.id), [id(4)])
  assert.equal(detail.firstTime, 1_700_000_000_000)
})

test('a subagent conversation shows the message that started it as its prompt and its report as the answer', async () => {
  const [project] = (await scanAgy()).filter((p) => p.key.endsWith(PROJECT))
  const agent = await loadAgyAgent(project.sessions[0].versions[0], id(2))
  assert.equal(agent.run.description, 'Checker')
  assert.deepEqual(agent.turns.map((t) => [t.kind, t.text]), [['user', 'Check it'], ['assistant', 'Looks fine']])
  assert.equal(await loadAgyAgent(project.sessions[0].versions[0], id(3)), null)
})

test('search text holds prompts and answers only', () => {
  assert.deepEqual(agySearchText('antigravity', id(3)), ['Loose question', 'Loose answer'])
  // An unreadable conversation is an error, so the search index keeps what it had instead of caching nothing.
  assert.throws(() => agySearchText('antigravity', '..'))
  assert.throws(() => agySearchText('antigravity', id(99)))
})

test('leftover scan lists per-conversation files without a database and leaves shared folders alone', async () => {
  await mkdir(dir('antigravity', 'brain', id(7), 'scratch'), { recursive: true })
  await mkdir(dir('antigravity', 'brain', 'tempmediaStorage'), { recursive: true })
  await mkdir(dir('antigravity', 'annotations'), { recursive: true })
  await mkdir(dir('antigravity', 'presence'), { recursive: true })
  await writeFile(dir('antigravity', 'annotations', id(7) + '.pbtxt'), 'title:"x"')
  await writeFile(dir('antigravity', 'annotations', id(1) + '.pbtxt'), 'title:"kept"')
  await writeFile(dir('antigravity', 'presence', id(8) + '.lock'), '')
  // A conversation kept under another extension still exists: its folder is not a leftover.
  await writeFile(dir('antigravity', 'conversations', id(6) + '.pb'), '')
  await mkdir(dir('antigravity', 'brain', id(6)), { recursive: true })
  const found = await scanAgyLeftovers('antigravity', await agyStoredIds('antigravity'))
  assert.deepEqual(
    found.map((x) => [x.path.slice(dir('antigravity').length + 1), x.kind]).sort(),
    [[`annotations\\${id(7)}.pbtxt`, 'cache'], [`brain\\${id(7)}`, 'artifacts'], [`presence\\${id(8)}.lock`, 'cache']],
  )
})

test('prunes only entries of the given conversations from Desktop UI storage', () => {
  const storage = {
    zoomLevel: '0',
    [`antigravity-multi-conversation-layout-v3-${id(1)}`]: JSON.stringify({ rootNode: { cascadeId: id(1) } }),
    [`antigravity-multi-conversation-layout-v3-${id(1)}+_new`]: '{}',
    [`antigravity-multi-conversation-layout-v3-${id(3)}`]: JSON.stringify({ rootNode: { cascadeId: id(1) } }),
    'antigravity-multi-conversation-layout-v3-index': '[]',
    'aux-pane-session': JSON.stringify({ conversationPanes: { [id(1)]: { tabs: [] }, [id(3)]: { tabs: [] } } }),
    comments: JSON.stringify({ files: {}, artifacts: { [`file:///c%3A/Users/me/.gemini/antigravity/brain/${id(1)}/plan.md`]: { comments: [] }, 'file:///c%3A/other.md': {} } }),
    'jetski.browser.history': JSON.stringify([{ url: `https://example.test/${id(1)}` }]),
  }
  const { value, removed, ids } = pruneAgyStorage(storage, (x) => x === id(1))
  assert.equal(removed, 4)
  assert.deepEqual([...ids].sort(), [id(1), id(3)])
  assert.deepEqual(Object.keys(value), ['zoomLevel', `antigravity-multi-conversation-layout-v3-${id(3)}`, 'antigravity-multi-conversation-layout-v3-index', 'aux-pane-session', 'comments', 'jetski.browser.history'])
  assert.deepEqual(JSON.parse(value['aux-pane-session']), { conversationPanes: { [id(3)]: { tabs: [] } } })
  assert.deepEqual(Object.keys(JSON.parse(value.comments).artifacts), ['file:///c%3A/other.md'])
  assert.equal(value['jetski.browser.history'], storage['jetski.browser.history'])
  assert.equal(pruneAgyStorage(storage, () => false).removed, 0)
})

test('a conversations folder that cannot be read is an error, never an empty list of conversations', async () => {
  await assert.rejects(agyStoredIds('missing-home'))
})
