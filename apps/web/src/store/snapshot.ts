import {
  applySettings,
  defaultSettings,
  isRunOpen,
  lastSession,
  mergeSettings,
  parseSettings,
} from '@basilico/core'
import type { ResetTally, SavedState } from './app'

/** The version written next to the state. */
export const SNAPSHOT_VERSION = 1

type Plain = Record<string, unknown>

const isPlain = (value: unknown): value is Plain =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Whether this version can read a saved text without losing any of it. What it
 * cannot is left where it is: taken for an empty state, it would be written over
 * by the next change.
 */
export function isReadable(text: string): boolean {
  let saved: unknown
  try {
    saved = JSON.parse(text)
  } catch {
    return false
  }
  if (!isPlain(saved) || !isPlain(saved.state)) return false
  if (saved.version !== undefined && saved.version !== SNAPSHOT_VERSION) return false
  const { sessions, tasks } = saved.state
  return [sessions, tasks].every((list) => list === undefined || Array.isArray(list))
}

/** Puts back into `saved` what was done on a page that could not see it. Both are saved texts. */
export function addSnapshot(saved: string, made: string): string {
  const base = JSON.parse(saved) as { state: Partial<SavedState> }
  const extra = JSON.parse(made) as { state: Partial<SavedState> }
  return JSON.stringify({ ...base, state: replay(base.state, extra.state) })
}

/** The leaves of `to` that differ from `from`, in the same shape. */
function changes(from: Plain, to: Plain): Plain {
  const out: Plain = {}
  for (const [key, value] of Object.entries(to)) {
    const before = from[key]
    if (isPlain(before) && isPlain(value)) out[key] = changes(before, value)
    else if (before !== value) out[key] = value
  }
  return out
}

function addResets(saved: ResetTally | undefined, made: ResetTally | undefined) {
  if (!made || made.count === 0) return saved
  if (!saved || saved.day < made.day) return made
  return saved.day === made.day ? { day: made.day, count: saved.count + made.count } : saved
}

/**
 * Puts what was done on the defaults (`made`) on top of the saved state.
 *
 * It happens on a page that has not read the saved state yet, or could not. All
 * it can hold is what was added since the defaults: nothing saved was on screen
 * to be changed or removed, so nothing saved is dropped here.
 */
export function replay(saved: Partial<SavedState>, made: Partial<SavedState>): Partial<SavedState> {
  const savedTasks = saved.tasks ?? []
  const savedSessions = saved.sessions ?? []
  const taskIds = new Set(savedTasks.map((task) => task.id))
  const sessionIds = new Set(savedSessions.map((session) => session.id))
  const lastOrder = savedTasks.reduce((max, task) => Math.max(max, task.order), -1)

  const changed = changes(defaultSettings, parseSettings(made.settings))
  const settings = mergeSettings(parseSettings(saved.settings), changed)

  // A phase already under way keeps going: only one can.
  const free = !saved.timer || saved.timer.status === 'idle'
  const started = free && made.timer !== undefined && made.timer.status !== 'idle'
  let timer = saved.timer
  if (started && made.timer) {
    const focusSinceLongBreak =
      (saved.timer?.focusSinceLongBreak ?? 0) + made.timer.focusSinceLongBreak
    timer = { ...made.timer, focusSinceLongBreak }
  } else if (timer && changed.durations && Object.keys(changed.durations).length > 0) {
    timer = applySettings(timer, settings)
  }

  let { runStartedAt, resetsInRun } = saved
  if (free && typeof made.runStartedAt === 'number') {
    const open = isRunOpen({
      runStartedAt: saved.runStartedAt ?? null,
      idle: true,
      lastEndedAt: lastSession(savedSessions)?.endedAt ?? null,
      now: made.runStartedAt,
    })
    if (!open) runStartedAt = made.runStartedAt
    resetsInRun = (open ? (saved.resetsInRun ?? 0) : 0) + (made.resetsInRun ?? 0)
  }

  return {
    ...saved,
    settings,
    timer,
    sessions: [...savedSessions, ...(made.sessions ?? []).filter((s) => !sessionIds.has(s.id))],
    tasks: [
      ...savedTasks,
      ...(made.tasks ?? [])
        .filter((task) => !taskIds.has(task.id))
        .toSorted((a, b) => a.order - b.order)
        .map((task, index) => ({ ...task, order: lastOrder + 1 + index })),
    ],
    // The first task added on an empty page becomes the active one by itself: it
    // only takes the place of the saved one when a phase was started on it.
    activeTaskId:
      (started ? made.activeTaskId : null) ?? saved.activeTaskId ?? made.activeTaskId ?? null,
    lastEnded: made.lastEnded ?? saved.lastEnded ?? null,
    runStartedAt,
    resetsInRun,
    resetsToday: addResets(saved.resetsToday, made.resetsToday),
  }
}
