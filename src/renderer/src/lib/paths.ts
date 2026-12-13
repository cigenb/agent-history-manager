/** A trailing position: `:12`, `:12:3`, `:12-20`, `:41,54`, `#L10`, `#L10-L20`. */
const LOCATION = /(?::\d+(?:[:,-]\d+)*|#L\d+(?:-L?\d+)?)$/

/** Where a path written in a conversation leads; a relative one still has to be matched to a real file. */
export interface PathRef {
  kind: 'absolute' | 'relative'
  path: string
}

/**
 * A piece of inline code read as a path, after dropping wrapping quotes and a trailing position. Absolute: a
 * drive path, `~\…`, or `%VAR%\…`. Relative: a name with a folder separator or a file extension, without spaces.
 * Wildcards, `<placeholders>`, command-line flags, URLs and UNC paths are not paths that can be opened.
 */
export function pathCandidate(text: string): PathRef | null {
  const p = text
    .trim()
    .replace(/^(["'])(.*)\1$/, '$2')
    .replace(LOCATION, '')
  if (!p || p.length > 400 || /[<>"|?*\n]/.test(p)) return null
  // A colon beyond the drive letter is not part of a path: `C:\a.ts:42: error …`, or an NTFS stream name.
  if (/^[A-Za-z]:[\\/]/.test(p)) return p.includes(':', 2) ? null : { kind: 'absolute', path: p }
  if (p.includes(':')) return null
  if (/^~[\\/]/.test(p) || /^%[A-Za-z_][\w()]*%[\\/]/.test(p)) return { kind: 'absolute', path: p }
  if (/\s/.test(p) || /^[\\/@-]/.test(p)) return null
  if (!/[\\/]/.test(p) && !/(?:^|[^.])\.[A-Za-z0-9_-]{1,12}$/.test(p)) return null
  return relativeRef(p)
}

function relativeRef(p: string): PathRef | null {
  const relative = p.replace(/^(?:\.[\\/])+/, '').replace(/[\\/]+$/, '')
  return relative && !/^\.+$/.test(relative) ? { kind: 'relative', path: relative } : null
}

/**
 * The target of a Markdown link read as a file path. A link is explicit, so unlike inline code it may contain
 * spaces and need no extension; a `#heading` or `?query` after the file is dropped.
 */
export function linkTarget(href: string): PathRef | null {
  let p: string
  try {
    p = decodeURIComponent(href)
  } catch {
    return null
  }
  p = p.replace(LOCATION, '').replace(/[#?].*$/, '').trim()
  if (!p || p.length > 400 || /[<>"|*\n]/.test(p) || /^[\\/]/.test(p)) return null
  if (/^[A-Za-z]:[\\/]/.test(p)) return p.includes(':', 2) ? null : { kind: 'absolute', path: p }
  return p.includes(':') ? null : relativeRef(p)
}

/** Files a conversation's tool calls touched, by lower-cased file name. */
export type PathIndex = Map<string, string[]>

const slashes = (p: string): string => p.replace(/\//g, '\\')

export function buildPathIndex(files: readonly string[]): PathIndex {
  const index: PathIndex = new Map()
  for (const file of new Set(files.map(slashes))) {
    const name = file.slice(file.lastIndexOf('\\') + 1).toLowerCase()
    const same = index.get(name)
    if (same) same.push(file)
    else index.set(name, [file])
  }
  return index
}

/**
 * The file or folder a relative path names, judged by the files the conversation touched: a file whose path ends
 * with it, or a folder some touched file lies in. Among several, one under `base` wins, then the shortest.
 * Null when nothing matches; a word that merely looks like a path then stays plain text.
 */
export function resolveRelative(index: PathIndex, relative: string, base: string): string | null {
  const wanted = slashes(relative).toLowerCase()
  const root = slashes(base).replace(/\\+$/, '').toLowerCase() + '\\'
  const best = (found: string[]): string | null =>
    found.sort((a, b) => Number(b.toLowerCase().startsWith(root)) - Number(a.toLowerCase().startsWith(root)) || a.length - b.length)[0] ?? null
  const name = wanted.slice(wanted.lastIndexOf('\\') + 1)
  const files = (index.get(name) ?? []).filter((f) => {
    const lower = f.toLowerCase()
    return lower === wanted || lower.endsWith('\\' + wanted)
  })
  if (files.length) return best(files)
  // Every place the folder name occurs in a path: `docs` in `D:\docs\app\docs\plan.md` is two folders.
  const folders = new Set<string>()
  const segment = '\\' + wanted + '\\'
  for (const group of index.values()) {
    for (const f of group) {
      const lower = f.toLowerCase()
      for (let at = lower.indexOf(segment); at !== -1; at = lower.indexOf(segment, at + 1)) folders.add(f.slice(0, at + 1 + wanted.length))
    }
  }
  return best([...folders])
}

const CLOSERS = '\\s"<>|?*，。；：、！？（）【】《》“”‘’'
const DRIVE_PATH = new RegExp(`"([A-Za-z]:[\\\\/][^"<>|?*\\n]*)"|(?<![A-Za-z0-9])[A-Za-z]:[\\\\/][^${CLOSERS}]*`, 'g')

/**
 * Splits plain text at the drive paths in it: quoted ones whole, bare ones up to the next space, quote or
 * full-width punctuation mark, without sentence punctuation at the end.
 */
export function splitPaths(text: string): { text: string; path?: string }[] {
  const out: { text: string; path?: string }[] = []
  let last = 0
  for (const m of text.matchAll(DRIVE_PATH)) {
    const quoted = m[1] !== undefined
    const raw = quoted ? m[1] : m[0].replace(/[.,;:!?)\]}'`]+$/, '')
    const start = m.index + (quoted ? 1 : 0)
    if (raw.length < 4) continue
    if (start > last) out.push({ text: text.slice(last, start) })
    out.push({ text: raw, path: raw.replace(LOCATION, '') })
    last = start + raw.length
  }
  if (last < text.length) out.push({ text: text.slice(last) })
  return out
}
