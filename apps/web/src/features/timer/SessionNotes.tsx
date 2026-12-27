import { useEffect, useRef, useState } from 'react'
import type { SessionRecord } from '@basilico/core'
import { useApp } from '../../store/app'
import { Button } from '../../ui/Button'
import { sync } from '../../sync/switch'

/**
 * One line, before the session: what is this focus for?
 *
 * Only offered while the timer is idle and on a focus phase — asking mid-session
 * would interrupt exactly what the tool exists to protect.
 */
export function IntentionField() {
  const timer = useApp((s) => s.timer)
  const setIntention = useApp((s) => s.setIntention)

  if (timer.status !== 'idle' || timer.mode !== 'focus') return null

  return (
    <input
      value={timer.intention ?? ''}
      onChange={(e) => setIntention(e.target.value === '' ? null : e.target.value)}
      placeholder="What is this session for? (optional)"
      aria-label="Session intention"
      className="border-ink-800 bg-ink-900/60 placeholder:text-ink-600 focus:border-ink-600 h-10 w-full max-w-sm rounded-lg border px-3 text-center text-base outline-none"
    />
  )
}

const RATINGS = [1, 2, 3, 4, 5] as const

/**
 * After a focus session: how did it go, and anything worth remembering.
 *
 * This is the only write the append-only log accepts, and it is deliberately
 * dismissible: a prompt you cannot skip becomes a toll on every single session.
 */
export function SessionLog() {
  const lastEnded = useApp((s) => s.lastEnded)
  const annotate = useApp((s) => s.annotateLast)
  const annotateById = useApp((s) => s.annotate)
  const dismiss = useApp((s) => s.dismissEnded)
  const [note, setNote] = useState('')

  const record = lastEnded?.record
  const id = record?.id
  const isGone = useApp((s) => id !== undefined && !s.sessions.some((one) => one.id === id))

  // A fresh session means a fresh note field, otherwise the previous one's text
  // would be sitting there waiting to be attributed to the wrong session. Reset
  // while rendering, not in an effect, so the stale text is never shown.
  const [noteFor, setNoteFor] = useState(id)
  if (noteFor !== id) {
    setNoteFor(id)
    setNote('')
  }

  // The panel goes away on its own when the break ends, or when you look at the
  // stats: what was typed by then is saved, not thrown away with it.
  const draft = useRef<{ text: string; of: SessionRecord } | null>(null)
  useEffect(() => {
    if (!id) return
    return () => {
      const typed = draft.current
      draft.current = null
      const text = typed?.text.trim()
      if (!typed || !text) return
      // A sync may have deleted the session under it: the note puts it back.
      annotateById(id, { note: text }, sync.isSetUp() ? typed.of : undefined)
    }
  }, [id, annotateById])

  // Put back later, the session has what was said of it since: its rating, for one.
  useEffect(() => {
    if (draft.current && record?.id === draft.current.of.id) draft.current.of = record
  }, [record])

  if (!record || record.mode !== 'focus' || record.outcome === 'skipped') return null

  return (
    <div className="border-ink-800 bg-ink-900/40 flex w-full max-w-md flex-col gap-3 rounded-xl border p-4">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm font-medium">How did that session go?</span>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            draft.current = null
            dismiss()
          }}
        >
          Dismiss
        </Button>
      </div>

      {isGone && (
        <p role="status" className="text-ink-600 text-xs">
          This session was deleted on another device. A rating or a note puts it back.
        </p>
      )}

      {record.intention && (
        <p className="text-ink-600 text-xs">
          Intention: <span className="text-ink-300">{record.intention}</span>
        </p>
      )}

      <div role="radiogroup" aria-label="Session rating" className="flex items-center gap-1.5">
        {RATINGS.map((value) => {
          const selected = record.rating === value
          return (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={`${value} out of 5`}
              onClick={() => annotate({ rating: selected ? null : value })}
              className={`tabular focus-visible:outline-ink-300 h-8 w-8 rounded-lg border text-sm transition-colors duration-150 focus-visible:outline-2 motion-reduce:transition-none ${
                selected
                  ? 'border-focus bg-focus/15 text-focus'
                  : 'border-ink-800 text-ink-600 hover:border-ink-600 hover:text-ink-300'
              }`}
            >
              {value}
            </button>
          )
        })}
      </div>

      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          annotate({ note: note.trim() === '' ? null : note.trim() })
          setNote('')
          draft.current = null
        }}
      >
        <input
          value={note}
          onChange={(e) => {
            setNote(e.target.value)
            draft.current = { text: e.target.value, of: record }
          }}
          placeholder={record.note ?? 'Anything worth remembering?'}
          aria-label="Session note"
          className="border-ink-800 bg-ink-950 placeholder:text-ink-600 focus:border-ink-600 h-9 min-w-0 flex-1 rounded-lg border px-3 text-base outline-none"
        />
        <Button type="submit" size="sm" disabled={note.trim() === ''}>
          Save
        </Button>
      </form>

      {record.note && note === '' && <p className="text-focus text-xs">Saved: {record.note}</p>}
    </div>
  )
}
