/**
 * The saved state as records that devices merge one by one: a session each, a
 * task each, the order of the tasks, and the rhythm they are worked at.
 *
 * What only makes sense on one device stays there: the running timer, the
 * active task, the counts of the day, the theme, sounds and alerts.
 */
import {
  defaultSettings,
  isCountedFocus,
  sessionSchema,
  settingsSchema,
  taskSchema,
  type SessionRecord,
  type Settings,
  type Task,
} from '@basilico/core'

export type Records = Map<string, unknown>
export type Changes = { put: Records; remove: readonly string[] }
export type Kept = { settings: Settings; sessions: SessionRecord[]; tasks: Task[] }

/** A task without its place, which `order` has. */
export type SyncedTask = Omit<Task, 'order'>
export type Order = { id: string }[]
export type Rhythm = Pick<
  Settings,
  | 'durations'
  | 'longBreakEvery'
  | 'autoStartBreaks'
  | 'autoStartFocus'
  | 'mode'
  | 'flowtimeBreakRatio'
  | 'dailyGoalMinutes'
>

const SESSION = 'session/'
const TASK = 'task/'
export const ORDER = 'order'
export const RHYTHM = 'rhythm'

export const isTask = (key: string): boolean => key.startsWith(TASK)
export const isSession = (key: string): boolean => key.startsWith(SESSION)
export const isKnown = (key: string): boolean =>
  isTask(key) || isSession(key) || key === ORDER || key === RHYTHM

/**
 * An unfinished task planned for a past day is moved to the current one, every
 * night and on every device. Dated, that would be an edit nobody made, and a
 * task deleted elsewhere would come back for it.
 */
const TODAY = 'today'

const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Equal once saved: whatever the order of the fields, and `undefined` is none. */
export function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => same(item, b[index]))
  }
  if (!isPlain(a) || !isPlain(b)) return false
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) => same(a[key], b[key]))
}

export const rhythmOf = (settings: Settings): Rhythm => ({
  durations: settings.durations,
  longBreakEvery: settings.longBreakEvery,
  autoStartBreaks: settings.autoStartBreaks,
  autoStartFocus: settings.autoStartFocus,
  mode: settings.mode,
  flowtimeBreakRatio: settings.flowtimeBreakRatio,
  dailyGoalMinutes: settings.dailyGoalMinutes,
})

/** What every device starts with: two that share no version yet both come from it. */
export const DEFAULT_RHYTHM = rhythmOf(defaultSettings)

const isDay = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)

/** Whether this version can show a record. One it cannot is left alone, here and on the storage. */
export function isReadable(key: string, value: unknown): boolean {
  if (key === RHYTHM) {
    const read = settingsSchema.safeParse({ ...defaultSettings, ...(value as Rhythm) })
    // A field it does not know would be lost by writing the ones it does.
    return read.success && same(rhythmOf(read.data), value)
  }
  if (key === ORDER) {
    return (
      Array.isArray(value) && value.every((item) => isPlain(item) && typeof item.id === 'string')
    )
  }
  if (!isPlain(value)) return false
  if (isSession(key)) return SESSION + value.id === key && sessionSchema.safeParse(value).success
  if (!isTask(key) || TASK + value.id !== key) return false
  const { plannedFor } = value
  return (
    taskSchema.safeParse({ ...value, order: 0 }).success &&
    (plannedFor === null ||
      isDay(plannedFor) ||
      (plannedFor === TODAY && value.status === 'active'))
  )
}

const hasId = (item: unknown): boolean => isPlain(item) && typeof item.id === 'string'

/**
 * Whether each session and each task has an id that no other has. Without that,
 * one of them would be missing among the records, and pass for deleted.
 */
export const isWhole = ({ sessions, tasks }: Pick<Kept, 'sessions' | 'tasks'>): boolean =>
  [sessions, tasks].every(
    (list) => list.every(hasId) && new Set(list.map(({ id }) => id)).size === list.length,
  )

/** A session with every field, those an earlier version did not save included. */
export function withDefaults(session: SessionRecord): SessionRecord {
  const read = sessionSchema.safeParse(session)
  return read.success ? { ...session, ...read.data } : session
}

function toSynced({ order: _order, ...task }: Task, today: string): SyncedTask {
  const isForToday =
    task.status === 'active' && typeof task.plannedFor === 'string' && task.plannedFor <= today
  return isForToday ? { ...task, plannedFor: TODAY } : task
}

const inOrder = (tasks: readonly Task[]): Task[] => tasks.toSorted((a, b) => a.order - b.order)

export function toRecords({ settings, sessions, tasks }: Kept, today: string): Records {
  const records: Records = new Map()
  for (const session of sessions) {
    if (hasId(session)) records.set(SESSION + session.id, withDefaults(session))
  }
  const order: Order = []
  for (const task of inOrder(tasks)) {
    if (!hasId(task)) continue
    const key = TASK + task.id
    const synced = toSynced(task, today)
    records.set(key, synced)
    // The other devices do not get one that is damaged, nor a place for it.
    if (isReadable(key, synced)) order.push({ id: task.id })
  }
  if (order.length > 0) records.set(ORDER, order)
  records.set(RHYTHM, rhythmOf(settings))
  return records
}

/** The log goes by when sessions ended: the last one is what the app calls the last session. */
function withSessions(log: SessionRecord[], put: Records, gone: ReadonlySet<string>) {
  const kept = log.flatMap((session) => {
    const key = SESSION + session.id
    if (gone.has(key)) return []
    return [(put.get(key) as SessionRecord | undefined) ?? session]
  })
  const had = new Set(log.map(({ id }) => id))
  const added = [...put]
    .filter(([key]) => isSession(key))
    .map(([, value]) => value as SessionRecord)
    .filter(({ id }) => !had.has(id))
    .toSorted((a, b) => a.endedAt - b.endedAt)
  const out: SessionRecord[] = []
  let next = 0
  for (const session of kept) {
    for (; next < added.length && added[next]!.endedAt < session.endedAt; next++) {
      out.push(added[next]!)
    }
    out.push(session)
  }
  return [...out, ...added.slice(next)]
}

function withTasks(tasks: Task[], put: Records, gone: ReadonlySet<string>, today: string): Task[] {
  const toTask = (key: string, order: number): Task | undefined => {
    const synced = put.get(key) as SyncedTask | undefined
    if (!synced) return undefined
    const plannedFor = synced.plannedFor === TODAY ? today : synced.plannedFor
    return { ...synced, order, plannedFor }
  }
  const kept = tasks.flatMap((task) => {
    const key = TASK + task.id
    return gone.has(key) ? [] : [toTask(key, task.order) ?? task]
  })
  const had = new Set(tasks.map(({ id }) => id))
  let last = tasks.reduce((max, { order }) => Math.max(max, order), -1)
  const added = [...put.keys()]
    .filter((key) => isTask(key) && !had.has(key.slice(TASK.length)))
    .map((key) => toTask(key, ++last)!)
  return [...kept, ...added]
}

/** What `order` does not name goes last. Nothing is numbered again for the same sequence. */
function inSequence(tasks: Task[], order: Order): Task[] {
  const rank = new Map(order.map(({ id }, index) => [id, index]))
  const now = inOrder(tasks)
  const rankOf = ({ id }: Task) => rank.get(id) ?? rank.size
  const wanted = now.toSorted((a, b) => rankOf(a) - rankOf(b))
  if (wanted.every((task, index) => task === now[index])) return tasks
  const place = new Map(wanted.map(({ id }, index) => [id, index]))
  return tasks.map((task) => ({ ...task, order: place.get(task.id) ?? task.order }))
}

/**
 * A focus credits its task on the device that ran it. Two devices that both
 * credited one started from the same count: the log tells how many there were.
 */
function withCredits(tasks: Task[], sessions: SessionRecord[], put: Records): Task[] {
  const touched = new Set(
    [...put].map(([key, value]) =>
      isSession(key)
        ? (value as SessionRecord).taskId
        : isTask(key)
          ? key.slice(TASK.length)
          : null,
    ),
  )
  const credits = new Map<string, number>()
  for (const session of sessions) {
    const { taskId } = session
    if (taskId === null || !touched.has(taskId) || !isCountedFocus(session)) continue
    credits.set(taskId, (credits.get(taskId) ?? 0) + 1)
  }
  return tasks.map((task) => {
    const count = credits.get(task.id) ?? 0
    return count > task.completedPomodoros ? { ...task, completedPomodoros: count } : task
  })
}

/** `state` with these records. What is not among them stays as it is. */
export function withRecords(state: Kept, { put, remove }: Changes, today: string): Kept {
  const gone = new Set(remove)
  const touches = (kind: (key: string) => boolean) => [...put.keys(), ...remove].some(kind)
  let { settings, sessions, tasks } = state
  if (touches(isSession)) sessions = withSessions(sessions, put, gone)
  if (touches(isTask)) tasks = withTasks(tasks, put, gone, today)
  if (put.has(ORDER)) tasks = inSequence(tasks, put.get(ORDER) as Order)
  if (touches((key) => isTask(key) || isSession(key))) tasks = withCredits(tasks, sessions, put)
  if (put.has(RHYTHM)) settings = { ...settings, ...(put.get(RHYTHM) as Rhythm) }
  return { settings, sessions, tasks }
}

/** Where a task stands is one thing: done says when, and on which day. */
export type Standing = Pick<SyncedTask, 'status' | 'completedAt' | 'plannedFor'>

export const standing = ({ status, completedAt, plannedFor }: SyncedTask): Standing => ({
  status,
  completedAt,
  plannedFor,
})

/** `now`, with the fields that are still as in `after` put back as in `before`. */
function fieldsBack(before: unknown, after: unknown, now: unknown): unknown {
  if (same(now, after)) return before
  if (!isPlain(before) || !isPlain(after) || !isPlain(now)) return now
  const keys = [...new Set([...Object.keys(now), ...Object.keys(before)])]
  return Object.fromEntries(
    keys.map((key) => [key, fieldsBack(before[key], after[key], now[key])] as const),
  )
}

/** The order as in `before`, with what came since next to what it precedes. One changed since stays. */
function orderBack(before: Order, after: Order, now: Order): Order {
  const has = (order: Order, id: string) => order.some((item) => item.id === id)
  const left = now.filter(({ id }) => has(after, id))
  const wasLeft = after.filter(({ id }) => has(now, id))
  if (!same(left, wasLeft)) return now
  const back = [...before]
  for (const [index, item] of [...now.entries()].toReversed()) {
    if (has(back, item.id)) continue
    const next = back.findIndex(({ id }) => id === now[index + 1]?.id)
    back.splice(next === -1 ? back.length : next, 0, item)
  }
  return back
}

/** The same for a record that was changed since. */
function recordBack(key: string, before: unknown, after: unknown, now: unknown): unknown {
  if (key === ORDER) return orderBack(before as Order, after as Order, now as Order)
  const back = fieldsBack(before, after, now)
  if (!isTask(key)) return back
  const [was, became, is] = [before, after, now].map((task) => standing(task as SyncedTask))
  return { ...(back as SyncedTask), ...(same(became, is) ? was : is) }
}

/**
 * Takes back what led from `before` to `after`, and nothing that came since: a
 * record, or a field, that `now` no longer has as in `after` was changed after that.
 */
export function takeBack(before: Kept, after: Kept, now: Kept, today: string): Kept {
  const [was, became, is] = [before, after, now].map((state) => toRecords(state, today)) as [
    Records,
    Records,
    Records,
  ]
  const put: Records = new Map()
  const remove: string[] = []
  for (const key of new Set([...was.keys(), ...became.keys()])) {
    if (same(is.get(key), became.get(key))) {
      if (was.has(key)) put.set(key, was.get(key))
      else remove.push(key)
    } else if (was.has(key) && became.has(key) && is.has(key)) {
      put.set(key, recordBack(key, was.get(key), became.get(key), is.get(key)))
    }
  }
  const kept = withRecords(now, { put, remove }, today)
  const settings: Settings = { ...kept.settings }
  const takeOne = <K extends keyof Settings>(key: K) => {
    if (same(now.settings[key], after.settings[key])) settings[key] = before.settings[key]
  }
  for (const key of Object.keys(settings) as (keyof Settings)[]) {
    if (!(key in DEFAULT_RHYTHM)) takeOne(key)
  }
  return { ...kept, settings }
}

export function labelOf(key: string, value: unknown): string {
  if (key === ORDER) return 'Order of the tasks'
  if (key === RHYTHM) return 'Timer settings'
  if (isTask(key)) return (value as SyncedTask).title
  const { mode, intention, startedAt } = value as SessionRecord
  const kind = mode === 'focus' ? (intention ?? 'Focus') : 'Break'
  return `${kind}, ${new Date(startedAt).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' })}`
}
