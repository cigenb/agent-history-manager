import { createContext, useContext, useMemo, useState, type ReactNode } from 'react'
import type { PathOpenResult } from '../../../shared/types'
import { useT } from '../i18n'
import { buildPathIndex, linkTarget, pathCandidate, resolveRelative, splitPaths, type PathIndex } from '../lib/paths'

/** What relative paths in the shown conversation resolve against. */
interface PathScope {
  /** Folder the conversation works in */
  base: string
  index: PathIndex
}

const Scope = createContext<PathScope | null>(null)

export function PathScopeProvider({ base, files, children }: { base: string; files?: readonly string[]; children: ReactNode }) {
  const scope = useMemo(() => ({ base, index: buildPathIndex(files ?? []) }), [base, files])
  return <Scope.Provider value={scope}>{children}</Scope.Provider>
}

export const usePathScope = (): PathScope | null => useContext(Scope)

/**
 * The path a piece of inline code names, when it can be opened: an absolute path as written, a relative one only
 * when it matches a file the conversation touched.
 */
export function resolvePath(text: string, scope: PathScope | null): string | null {
  const ref = pathCandidate(text)
  if (!ref) return null
  if (ref.kind === 'absolute') return ref.path
  return scope ? resolveRelative(scope.index, ref.path, scope.base) : null
}

/**
 * The file a Markdown link points at. A relative link is a path below the scope's folder (the conversation's, or
 * the previewed document's); a file the conversation touched stands in only when it lies below that folder too.
 * Without a folder to resolve against, a touched file is the only lead.
 */
export function resolveLink(href: string, scope: PathScope): string | null {
  const ref = linkTarget(href)
  if (!ref) return null
  if (ref.kind === 'absolute') return ref.path
  const known = resolveRelative(scope.index, ref.path, scope.base)
  if (!scope.base) return known
  const root = scope.base.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() + '\\'
  return known?.toLowerCase().startsWith(root) ? known : ref.path
}

/**
 * Click behaviour shared by every path link: a click shows the path in File Explorer, Ctrl+click opens the file.
 * Selecting part of the text to copy it does nothing.
 */
export function usePathOpener(path: string) {
  const t = useT()
  const base = useContext(Scope)?.base
  const [result, setResult] = useState<PathOpenResult | null>(null)
  const open = (inApp: boolean): void => {
    void window.api.openFile(path, inApp, base).then(setResult, () => setResult('missing'))
  }
  return {
    className: `path-link${result === 'missing' ? ' missing' : result === 'parent' ? ' moved' : ''}`,
    title: result === 'missing' ? t.pathMissing : result === 'parent' ? t.pathParentOpened : `${path}\n${t.pathOpenHint}`,
    role: 'link' as const,
    tabIndex: 0,
    onClick: (e: React.MouseEvent) => {
      e.preventDefault()
      if (window.getSelection()?.toString()) return
      open(e.ctrlKey || e.metaKey)
    },
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key !== 'Enter') return
      // On a link the browser would follow up with a click, opening the path a second time.
      e.preventDefault()
      open(e.ctrlKey || e.metaKey)
    },
  }
}

export function PathCode({ text, path }: { text: string; path: string }) {
  return <code {...usePathOpener(path)}>{text}</code>
}

function PathSpan({ text, path }: { text: string; path: string }) {
  return <span {...usePathOpener(path)}>{text}</span>
}

/** Plain text with the drive paths in it clickable; everything else is left as typed. */
export function TextWithPaths({ text }: { text: string }) {
  const parts = useMemo(() => splitPaths(text), [text])
  if (parts.length === 1 && !parts[0].path) return <>{text}</>
  return <>{parts.map((p, i) => (p.path ? <PathSpan key={i} text={p.text} path={p.path} /> : p.text))}</>
}
