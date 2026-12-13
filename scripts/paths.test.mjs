import assert from 'node:assert/strict'
import test from 'node:test'
import { buildPathIndex, linkTarget, pathCandidate, resolveRelative, splitPaths } from '../src/renderer/src/lib/paths.ts'

test('reads inline code as a path only when it has the shape of one', () => {
  const abs = (path) => ({ kind: 'absolute', path })
  const rel = (path) => ({ kind: 'relative', path })
  assert.deepEqual(pathCandidate('D:\\Tools\\app\\server.py:804'), abs('D:\\Tools\\app\\server.py'))
  assert.deepEqual(pathCandidate('"C:/Program Files/app/readme.md"'), abs('C:/Program Files/app/readme.md'))
  assert.deepEqual(pathCandidate('~/.claude/CLAUDE.md'), abs('~/.claude/CLAUDE.md'))
  assert.deepEqual(pathCandidate('%LOCALAPPDATA%\\OpenAI\\Codex\\bin\\'), abs('%LOCALAPPDATA%\\OpenAI\\Codex\\bin\\'))
  assert.deepEqual(pathCandidate('src/main/index.ts:12:3'), rel('src/main/index.ts'))
  assert.deepEqual(pathCandidate('hook.py:148-154'), rel('hook.py'))
  assert.deepEqual(pathCandidate('docs/plan.md#L10-L20'), rel('docs/plan.md'))
  assert.deepEqual(pathCandidate('.\\start-all.bat'), rel('start-all.bat'))
  assert.deepEqual(pathCandidate('docs/'), rel('docs'))
  assert.deepEqual(pathCandidate('.gitignore'), rel('.gitignore'))
  for (const text of ['pnpm test', 'thread', '--force', '@scope/pkg', '/tmp/x', '\\\\host\\share\\a.txt', 'src/*.ts', '<id>.jsonl', 'https://example.test/a.md', 'a: b', '..', '~', 'C:']) {
    assert.equal(pathCandidate(text), null, text)
  }
  // A colon after the drive letter: a compiler message, or an NTFS stream that would hide the real extension.
  for (const text of ['C:\\work\\index.ts:42: error: cannot find name', 'C:\\Windows\\System32\\cmd.exe::$DATA', '~/config.yaml: invalid', 'D:name.txt']) {
    assert.equal(pathCandidate(text), null, text)
  }
})

test('reads a Markdown link target as a file path, without its anchor', () => {
  const rel = (path) => ({ kind: 'relative', path })
  assert.deepEqual(linkTarget('docs%20site/plan.md'), rel('docs site/plan.md'))
  assert.deepEqual(linkTarget('README.md#install'), rel('README.md'))
  assert.deepEqual(linkTarget('src/main.ts#L10-L20'), rel('src/main.ts'))
  assert.deepEqual(linkTarget('./LICENSE'), rel('LICENSE'))
  assert.deepEqual(linkTarget('D:/Work/a.md'), { kind: 'absolute', path: 'D:/Work/a.md' })
  for (const href of ['/etc/passwd', '\\\\host\\share\\a.md', 'a.md::$DATA', '%E0%A4%A', '#top', '']) assert.equal(linkTarget(href), null, href)
})

test('matches a relative path against the files the conversation touched', () => {
  const index = buildPathIndex([
    'D:\\Work\\app\\src\\main\\index.ts',
    'D:/Work/app/AGENTS.md',
    'D:\\Work\\other\\AGENTS.md',
    'D:\\Work\\app\\docs\\deep\\AGENTS.md',
    'D:\\Work\\app\\src\\main\\index.ts',
  ])
  const at = (relative, base = 'D:\\Work\\app') => resolveRelative(index, relative, base)
  assert.equal(at('index.ts'), 'D:\\Work\\app\\src\\main\\index.ts')
  assert.equal(at('main/index.ts'), 'D:\\Work\\app\\src\\main\\index.ts')
  assert.equal(at('MAIN\\INDEX.TS'), 'D:\\Work\\app\\src\\main\\index.ts')
  // Several files share the name: the one under the conversation's folder, then the shortest path.
  assert.equal(at('AGENTS.md'), 'D:\\Work\\app\\AGENTS.md')
  assert.equal(at('AGENTS.md', 'D:\\Work\\other'), 'D:\\Work\\other\\AGENTS.md')
  // A folder some touched file lies in.
  assert.equal(at('src/main'), 'D:\\Work\\app\\src\\main')
  assert.equal(at('docs'), 'D:\\Work\\app\\docs')
  // The same folder name higher up the path does not win over the one inside the conversation's folder.
  const nested = buildPathIndex(['D:\\docs\\app\\docs\\plan.md'])
  assert.equal(resolveRelative(nested, 'docs', 'D:\\docs\\app'), 'D:\\docs\\app\\docs')
  // Not a suffix of any touched path: stays plain text.
  assert.equal(at('in/index.ts'), null)
  assert.equal(at('session/load'), null)
  assert.equal(at('Node.js'), null)
})

test('finds drive paths in plain text, quoted ones whole', () => {
  const paths = (text) => splitPaths(text).filter((p) => p.path).map((p) => p.path)
  assert.deepEqual(paths('open "D:\\My Files\\report (1).xls" and C:\\work\\a.txt, then D:/x/y.md:12.'), ['D:\\My Files\\report (1).xls', 'C:\\work\\a.txt', 'D:/x/y.md'])
  assert.deepEqual(paths('放在D:\\Tools\\app，然后看（C:\\work\\b.md）'), ['D:\\Tools\\app', 'C:\\work\\b.md'])
  assert.deepEqual(paths('ratio 3:1, abc:\\x and http://example.test/a'), [])
  const parts = splitPaths('see C:\\a\\b.txt now')
  assert.deepEqual(parts, [{ text: 'see ' }, { text: 'C:\\a\\b.txt', path: 'C:\\a\\b.txt' }, { text: ' now' }])
  assert.equal(parts.map((p) => p.text).join(''), 'see C:\\a\\b.txt now')
})
