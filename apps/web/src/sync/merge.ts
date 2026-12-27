/**
 * One record changed on two devices, by what each changed since the version both
 * started from. `undefined` when both changed the same thing: one version shows,
 * and the other is set aside whole.
 */
import { mergeJson } from 'localkeep'
import type { SessionRecord } from '@basilico/core'
import {
  DEFAULT_RHYTHM,
  ORDER,
  RHYTHM,
  isReadable,
  isSession,
  same,
  standing,
  type Order,
  type Standing,
  type SyncedTask,
} from './records'

const rest = ({
  status: _status,
  completedAt: _completedAt,
  plannedFor: _plannedFor,
  completedPomodoros: _completed,
  ...task
}: SyncedTask) => task

function mergeStanding(
  base: Standing | undefined,
  mine: Standing,
  theirs: Standing,
): Standing | undefined {
  if (same(mine, theirs)) return mine
  if (mine.status === 'done' && theirs.status === 'done') {
    return (mine.completedAt ?? 0) > (theirs.completedAt ?? 0) ? mine : theirs
  }
  if (!base) return undefined
  if (same(base, mine)) return theirs
  if (same(base, theirs)) return mine
  // Done or archived on one side, only planned for another day on the other.
  if (base.status === mine.status) return theirs
  if (base.status === theirs.status) return mine
  return undefined
}

function mergeTask(
  base: SyncedTask | undefined,
  mine: SyncedTask,
  theirs: SyncedTask,
): SyncedTask | undefined {
  const where = mergeStanding(base && standing(base), standing(mine), standing(theirs))
  const what = same(rest(mine), rest(theirs))
    ? rest(mine)
    : base &&
      (mergeJson(rest(base), rest(mine), rest(theirs)) as ReturnType<typeof rest> | undefined)
  if (!where || !what) return undefined
  const completedPomodoros = mergeCount(
    base?.completedPomodoros,
    mine.completedPomodoros,
    theirs.completedPomodoros,
  )
  return { ...what, ...where, completedPomodoros }
}

/** Raised on both sides, `withCredits` counts the sessions of both. An import may lower it on one, or on both. */
function mergeCount(base: number | undefined, mine: number, theirs: number): number {
  if (mine === base) return theirs
  if (theirs === base) return mine
  const [low, high] = [Math.min(mine, theirs), Math.max(mine, theirs)]
  if (base === undefined || low > base) return high
  return high < base ? low : low + high - base
}

/** Moved on both sides, tasks have no order that is the right one: never a reason to set one aside. */
function mergeOrder(base: Order | undefined, mine: Order, theirs: Order): Order {
  const merged = base && (mergeJson(base, mine, theirs) as Order | undefined)
  if (merged) return merged
  const ids = new Set(theirs.map(({ id }) => id))
  return [...theirs, ...mine.filter(({ id }) => !ids.has(id))]
}

/** A session is recorded without a note nor a rating: those were given since. */
const asRecorded = (session: SessionRecord): SessionRecord => ({
  ...session,
  note: null,
  rating: null,
})

export function mergeRecord(key: string, base: unknown, mine: unknown, theirs: unknown): unknown {
  if (!isReadable(key, theirs)) return undefined
  if (key === ORDER) return mergeOrder(base as Order | undefined, mine as Order, theirs as Order)
  if (key === RHYTHM) return mergeJson(base ?? DEFAULT_RHYTHM, mine, theirs)
  if (isSession(key)) {
    const [recorded, other] = [mine, theirs].map((one) => asRecorded(one as SessionRecord))
    // Two sessions that only share an id: neither is a version of the other.
    if (!base && !same(recorded, other)) return undefined
    return mergeJson(base ?? recorded, mine, theirs)
  }
  return mergeTask(base as SyncedTask | undefined, mine as SyncedTask, theirs as SyncedTask)
}
