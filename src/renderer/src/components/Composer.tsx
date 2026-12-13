import { useT } from '../i18n'
import { useLayoutEffect, useRef, useState } from 'react'
import { ArrowUp } from './Icons'

const MAX_HEIGHT = 200

/** Kept outside the component so the draft survives the chat view unmounting it while a session loads. */
let draft = ''

/**
 * Message box that never sends anything: "send" copies the text to the clipboard, to be pasted into the CLI.
 * The app itself never talks to Claude or the other agents.
 */
export default function Composer() {
  const t = useT()
  const [text, setText] = useState(draft)
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const ref = useRef<HTMLTextAreaElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`
  }, [text])

  const update = (v: string) => {
    draft = v
    setText(v)
  }

  const flash = (s: 'copied' | 'failed') => {
    setStatus(s)
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => setStatus('idle'), 2000)
  }

  const copy = () => {
    const value = text.trim()
    if (!value) return
    navigator.clipboard.writeText(value).then(
      () => {
        update('')
        flash('copied')
      },
      () => flash('failed'),
    )
  }

  return (
    <div className="composer">
      <div className="composer-box">
        <textarea
          ref={ref}
          rows={1}
          value={text}
          placeholder={t.composerPlaceholder}
          onChange={(e) => update(e.target.value)}
          onKeyDown={(e) => {
            // Enter while an IME is composing confirms the candidate, it must not copy.
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return
            e.preventDefault()
            copy()
          }}
        />
        <button className="composer-send" title={t.composerCopy} disabled={!text.trim()} onClick={copy}>
          <ArrowUp width={16} height={16} />
        </button>
      </div>
      <div className={`composer-note${status !== 'idle' ? ` ${status}` : ''}`}>
        {status === 'copied' ? t.composerCopied : status === 'failed' ? t.composerFailed : t.composerNote}
      </div>
    </div>
  )
}
