import { useT, translateError } from '../i18n'
import { useCallback, useEffect, useState } from 'react'
import type { DeleteItem, DeleteKind, DeletePlan, DeleteTarget } from '../../../shared/types'
import GraphCanvas from './GraphCanvas'
import { ChevronRight, FileText, Folder } from '../components/Icons'

export interface DeleteRequest {
  target: DeleteTarget
  /** Conversation title or project name */
  name: string
  /** Project path, or how many versions the conversation has */
  detail?: string
  /** Project deletes: titles of the conversations that go with it */
  sessionTitles?: string[]
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`
  return `${(n / 1024 ** 3).toFixed(2)} GB`
}

const sum = (xs: DeleteItem[]) => xs.reduce((n, x) => n + x.bytes, 0)

/**
 * Kinds that cannot be deselected. Grok's CLI deletes everything at once. An Antigravity conversation's folder
 * and UI entries cannot go while the conversation itself stays.
 */
const kindLocked = (plan: DeletePlan, kind: DeleteKind, residue: boolean): boolean =>
  plan.mode === 'grok' || (plan.mode === 'agy' && !residue && kind === 'sessions')


const shortPath = (p: string) => p.replace(/^[a-z]:\\Users\\[^\\]+/i, '~')

/** Files open their containing folder; folders open themselves. */
const folderOf = (p: string) => (/\.[a-z0-9-]+$/i.test(p) ? p.replace(/[\\/][^\\/]+$/, '') : p)

export default function DeleteDialog({
  request,
  onCancel,
  onConfirm,
}: {
  request: DeleteRequest
  onCancel: () => void
  /** Resolves to false when nothing was deleted because the plan changed; the dialog then shows the new plan */
  onConfirm: (target: DeleteTarget, kinds: DeleteKind[], confirmed: string[]) => Promise<boolean>
}) {
  const t = useT()
  const [plan, setPlan] = useState<DeletePlan | null>(null)
  // The sources store different things under the same kinds.
  const key = request.target.projectKey
  const source = key.startsWith('codex:') ? 'codex' : key.startsWith('agy:') ? 'agy' : key.startsWith('grok:') ? 'grok' : 'claude'
  const KINDS: { kind: DeleteKind; label: string }[] = [
    { kind: 'sessions', label: source === 'codex' ? t.kindCodexThreads : source === 'agy' ? t.kindAgyConversations : t.kindSessions },
    {
      kind: 'artifacts',
      label: source === 'codex' ? t.kindCodexImages : source === 'grok' ? t.kindGrokSubagents : source === 'agy' ? t.kindAgyBrain : t.kindArtifacts,
    },
    { kind: 'history', label: t.kindHistory },
    { kind: 'temp', label: t.kindTemp },
    { kind: 'memory', label: t.kindMemory },
    { kind: 'output', label: t.kindOutput },
    { kind: 'unverified', label: t.kindUnverified },
    { kind: 'cache', label: source === 'codex' ? t.kindCodexCache : source === 'agy' ? t.kindAgyCache : t.kindClaudeHistory },
  ]
  const [chosen, setChosen] = useState<Set<DeleteKind>>(new Set())
  /** Kind whose exact paths are shown as a third column */
  const [opened, setOpened] = useState<DeleteKind | null>(null)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  useEffect(() => window.api.onDeleteProgress((done, total) => setProgress({ done, total })), [])
  const [error, setError] = useState<string | null>(null)
  const isProject = request.target.kind === 'project'
  const isResidue = request.target.kind === 'residue'

  /**
   * `prev`: the plan being replaced and what was checked in it. A kind that was already listed keeps the user's
   * choice; a kind that is new follows the plan's default; a kind that cannot be deselected is always on.
   */
  const loadPlan = useCallback(
    (prev?: { listed: Set<DeleteKind>; chosen: Set<DeleteKind> }) =>
      window.api
        .planDelete(request.target)
        .then((p) => {
          const kinds = [...new Set(p.items.map((i) => i.kind))]
          setPlan(p)
          setChosen(new Set(kinds.filter((k) => kindLocked(p, k, isResidue) || (prev?.listed.has(k) ? prev.chosen.has(k) : !p.unchecked?.includes(k)))))
        })
        .catch(() => {
          // Nothing to confirm against: the old plan must not stay on screen.
          setPlan(null)
          setError(t.requestFailed)
        }),
    [request, t, isResidue],
  )
  useEffect(() => {
    void loadPlan()
  }, [loadPlan])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !busy && onCancel()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onCancel])

  const groups = plan
    ? KINDS.map((k) => ({ ...k, items: plan.items.filter((i) => i.kind === k.kind) })).filter((g) => g.items.length)
    : []
  const total = plan ? sum(plan.items.filter((i) => chosen.has(i.kind))) : 0

  const flip = (s: Set<DeleteKind>, kind: DeleteKind) => {
    const next = new Set(s)
    if (next.has(kind)) next.delete(kind)
    else next.add(kind)
    return next
  }
  const toggle = (kind: DeleteKind) => setChosen((s) => flip(s, kind))
  const openedItems = groups.find((g) => g.kind === opened)?.items ?? []

  return (
    <div className="modal-backdrop" onMouseDown={() => !busy && onCancel()}>
      <div className="mem-del" onMouseDown={(e) => e.stopPropagation()}>
        <h2>{isResidue ? request.name : isProject ? t.deleteProject : t.deleteSession}</h2>
        {!plan && !error && <p className="modal-hint">{t.countingFiles}</p>}
        {error && <p className="modal-error">{error}</p>}
        {plan && isResidue && !plan.items.length && <p className="modal-hint">{t.noResidue}</p>}
        {plan && !!plan.items.length && (
          <>
            <GraphCanvas
              target={
                <>
                  <div className="mem-target-label">
                    {isProject ? <Folder width={15} height={15} /> : <FileText width={15} height={15} />}
                    {request.name}
                  </div>
                  {request.detail && <p>{request.detail}</p>}
                </>
              }
              branch={
                opened && openedItems.length
                  ? {
                      from: opened,
                      // Exactly what gets removed: each session's own file or folder, never a parent folder.
                      children: openedItems.map((it) => (
                        <button
                          key={it.path}
                          className="leaf-card"
                          data-leaf
                          title={t.openExplorer}
                          onClick={() => void window.api.openPath(folderOf(it.path))}
                        >
                          <span className="leaf-path">{shortPath(it.path)}</span>
                          <span className="leaf-size">{formatBytes(it.bytes)}</span>
                        </button>
                      )),
                    }
                  : undefined
              }
            >
              {groups.map((g) => {
                const on = chosen.has(g.kind)
                const listed = opened === g.kind
                return (
                  <div
                    key={g.kind}
                    className={`mem-card del-card${on ? '' : ' off'}${listed ? ' expanded' : ''}`}
                    data-card
                    data-card-key={g.kind}
                    data-muted={on ? '0' : '1'}
                    title={listed ? t.collapse : t.expandDeleteItems}
                    // Clicking the card only expands it; selection is the checkbox alone, so the two never mix.
                    onClick={() => setOpened((k) => (k === g.kind ? null : g.kind))}
                  >
                    <div className="mem-card-head">
                      <input
                        type="checkbox"
                        checked={on}
                        disabled={kindLocked(plan, g.kind, isResidue)}
                        title={on ? t.deselectKind : t.selectKind}
                        onChange={() => toggle(g.kind)}
                        onClick={(e) => e.stopPropagation()}
                      />
                      <span className="del-card-title">{g.label}</span>
                      <span className="mem-card-size">
                        {t.items(g.items.length)} · {formatBytes(sum(g.items))}
                      </span>
                      <ChevronRight width={13} height={13} className={`chevron${listed ? ' open' : ''}`} />
                    </div>
                    {g.kind === 'sessions' && request.sessionTitles && (
                      <div className="del-titles">
                        {request.sessionTitles.map((t, i) => (
                          <div key={i}>{t}</div>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })}
            </GraphCanvas>
            {plan.blocked ? (
              <p className="modal-error">{translateError(t, plan.blocked)}</p>
            ) : plan.mode ? (
              <p className="mem-del-note">
                {(plan.mode === 'grok' ? t.grokDeleteNote : plan.mode === 'agy' ? t.agyDeleteNote : t.codexDeleteNote)(formatBytes(total))}
              </p>
            ) : (
              <p className="mem-del-note">
                {t.recycleBefore(formatBytes(total))}
                <button className="link-btn" onClick={() => void window.api.openRecycleBin()}>
                  {t.recycleBin}
                </button>
                {t.recycleAfter}
              </p>
            )}
          </>
        )}
        <div className="modal-actions">
          <button className="btn" onClick={onCancel} disabled={busy}>
            {t.cancel}
          </button>
          <button
            className="btn danger"
            disabled={!plan || !!plan.blocked || chosen.size === 0 || busy}
            onClick={async () => {
              setBusy(true)
              const shown = plan?.items.filter((i) => chosen.has(i.kind)).map((i) => i.path) ?? []
              if (await onConfirm(request.target, [...chosen], shown)) return
              setError(t.planChanged)
              await loadPlan({ listed: new Set(plan?.items.map((i) => i.kind)), chosen })
              setBusy(false)
            }}
          >
            {busy ? (progress?.total ? t.deletingProgress(progress.done, progress.total) : t.deleting) : plan?.mode ? t.deletePermanently : t.moveToRecycleBin}
          </button>
        </div>
      </div>
    </div>
  )
}
