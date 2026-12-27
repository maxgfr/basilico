import { useId, useState, type ReactNode } from 'react'

export function Section({
  id,
  title,
  description,
  children,
}: {
  id?: string
  title: string
  description?: string
  children: ReactNode
}) {
  return (
    <section
      id={id}
      className="border-ink-800 scroll-mt-24 border-t py-8 first:border-t-0 first:pt-0"
    >
      <div className="grid gap-6 md:grid-cols-[14rem_1fr] md:gap-10">
        <div>
          <h2 className="text-sm font-medium tracking-wide uppercase">{title}</h2>
          {description && <p className="text-ink-600 mt-1.5 text-sm">{description}</p>}
        </div>
        <div className="flex flex-col gap-4">{children}</div>
      </div>
    </section>
  )
}

export function Row({
  label,
  hint,
  children,
  htmlFor,
  wide = false,
}: {
  label: string
  hint?: string
  children: ReactNode
  htmlFor?: string
  /** The control leaves no room for its label on a phone: it goes below it there. */
  wide?: boolean
}) {
  return (
    <div
      className={`flex justify-between ${
        wide ? 'flex-col gap-2 sm:flex-row sm:items-center sm:gap-6' : 'items-center gap-6'
      }`}
    >
      <div className="min-w-0">
        <label htmlFor={htmlFor} className="text-ink-100 block text-sm">
          {label}
        </label>
        {hint && <p className="text-ink-600 mt-0.5 text-xs">{hint}</p>}
      </div>
      <div className="sm:shrink-0">{children}</div>
    </div>
  )
}

export function Toggle({
  checked,
  onChange,
  label,
  hint,
}: {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
  hint?: string
}) {
  const id = useId()
  return (
    <Row label={label} hint={hint} htmlFor={id}>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        onClick={() => onChange(!checked)}
        className={`focus-visible:outline-ink-300 relative h-6 w-11 rounded-full transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 motion-reduce:transition-none ${
          checked ? 'bg-focus' : 'bg-ink-800'
        }`}
      >
        {/*
          `left-0` is load-bearing. Without a horizontal anchor an absolutely
          positioned box falls back to its static position, and a <button>
          centres its content — so the knob started mid-track and the translate
          pushed it clean off the right edge, in both states.

          The knob is white only when on: on the light theme's pale off-track a
          white knob would all but vanish, so it takes a mid grey that reads
          against the track in either theme.
        */}
        <span
          className={`absolute top-1 left-0 size-4 rounded-full transition-transform duration-150 motion-reduce:transition-none ${
            checked ? 'translate-x-6 bg-white' : 'bg-ink-600 translate-x-1'
          }`}
        />
      </button>
    </Row>
  )
}

/**
 * A bounded number input that lets you actually type.
 *
 * Clamping on every keystroke fights the typist: emptying the field snapped it
 * back to the minimum, so the digits you typed next were appended to the old
 * value and slammed straight into the maximum — typing "50" landed on 240.
 *
 * So we show the text as it is typed until the field is left, and only clamp
 * then, where a correction is expected rather than surprising. The value may
 * change under it meanwhile, from another tab or device: the text stays.
 */
export function NumberField({
  value,
  onChange,
  label,
  hint,
  min = 1,
  max = 240,
  suffix,
}: {
  value: number
  onChange: (next: number) => void
  label: string
  hint?: string
  min?: number
  max?: number
  suffix?: string
}) {
  const id = useId()
  const [draft, setDraft] = useState<string | null>(null)

  const clamp = (n: number) => Math.min(max, Math.max(min, Math.round(n)))

  return (
    <Row label={label} hint={hint} htmlFor={id}>
      <div className="flex items-center gap-2">
        <input
          id={id}
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          value={draft ?? String(value)}
          onChange={(e) => {
            const text = e.target.value
            const parsed = Number(text)
            // Commit as soon as the text reads as an in-range number, so the
            // cycle summary keeps updating live.
            setDraft(text)
            if (text.trim() !== '' && Number.isFinite(parsed) && parsed >= min && parsed <= max) {
              onChange(Math.round(parsed))
            }
          }}
          onBlur={() => {
            if (draft === null) return
            const parsed = Number(draft)
            // An unparseable draft reverts rather than guessing at an intent.
            if (draft.trim() !== '' && Number.isFinite(parsed) && clamp(parsed) !== value) {
              onChange(clamp(parsed))
            }
            setDraft(null)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
            if (e.key === 'Escape') setDraft(null)
          }}
          className="border-ink-800 bg-ink-900 tabular focus:border-ink-600 h-9 w-20 rounded-lg border px-3 text-right text-base outline-none"
        />
        {suffix && <span className="text-ink-600 w-12 text-xs">{suffix}</span>}
      </div>
    </Row>
  )
}

export function Choice<T extends string>({
  value,
  options,
  onChange,
  label,
  hint,
}: {
  value: T
  options: { value: T; label: string }[]
  onChange: (next: T) => void
  label: string
  hint?: string
}) {
  return (
    <Row label={label} hint={hint} wide>
      <div role="radiogroup" aria-label={label} className="bg-ink-900 flex w-fit rounded-lg p-1">
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={value === option.value}
            onClick={() => onChange(option.value)}
            className={`rounded-md px-3 py-1.5 text-sm transition-colors duration-150 motion-reduce:transition-none ${
              value === option.value
                ? 'bg-ink-800 text-ink-100'
                : 'text-ink-600 hover:text-ink-300 hover:bg-ink-800/60'
            }`}
          >
            {option.label}
          </button>
        ))}
      </div>
    </Row>
  )
}

/**
 * A choice rendered as cards, each carrying its own explanation.
 *
 * A segmented control paired with a hint that changes on click forces you to
 * select an option to find out what it does. Here all three descriptions are
 * visible at once: you compare before you choose.
 */
export function OptionCards<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T
  options: { value: T; label: string; description: string }[]
  onChange: (next: T) => void
  label: string
}) {
  return (
    <div role="radiogroup" aria-label={label} className="grid gap-2 sm:grid-cols-3">
      {options.map((option) => {
        const selected = value === option.value
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => onChange(option.value)}
            className={`focus-visible:outline-ink-300 rounded-xl border p-3 text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 motion-reduce:transition-none ${
              selected
                ? 'border-focus bg-ink-900'
                : 'border-ink-800 hover:border-ink-600 hover:bg-ink-900/60'
            }`}
          >
            <span className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className={`size-3 shrink-0 rounded-full border ${
                  selected ? 'border-focus bg-focus' : 'border-ink-600'
                }`}
              />
              <span className="text-sm font-medium">{option.label}</span>
            </span>
            <span className="text-ink-600 mt-1.5 block text-xs leading-relaxed">
              {option.description}
            </span>
          </button>
        )
      })}
    </div>
  )
}

type PillTone = 'ok' | 'warn' | 'muted'

const PILL: Record<PillTone, string> = {
  ok: 'bg-focus/15 text-focus',
  warn: 'bg-danger-soft/60 text-danger',
  muted: 'bg-ink-800 text-ink-300',
}

/** State of a permission or capability, at a glance. */
export function StatusPill({ tone, children }: { tone: PillTone; children: ReactNode }) {
  return (
    <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${PILL[tone]}`}>{children}</span>
  )
}
