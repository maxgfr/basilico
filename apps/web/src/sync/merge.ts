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
  type Order,
  type SyncedTask,
} from './records'

/** Where a task stands is one thing: done says when, and on which day. */
type Standing = Pick<SyncedTask, 'status' | 'completedAt' | 'plannedFor'>

const standing = ({ status, completedAt, plannedFor }: SyncedTask): Standing => ({
  status,
  completedAt,
  plannedFor,
})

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
  // Every session either side credited it with: see `withCredits`.
  const completedPomodoros = Math.max(mine.completedPomodoros, theirs.completedPomodoros)
  return { ...what, ...where, completedPomodoros }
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
  if (isSession(key)) return mergeJson(base ?? asRecorded(mine as SessionRecord), mine, theirs)
  return mergeTask(base as SyncedTask | undefined, mine as SyncedTask, theirs as SyncedTask)
}
