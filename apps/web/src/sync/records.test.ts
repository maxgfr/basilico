import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  carryOver,
  defaultSettings,
  parseSettings,
  type SessionRecord,
  type Task,
} from '@basilico/core'
import { mergeRecord } from './merge'
import {
  DEFAULT_RHYTHM,
  isReadable,
  labelOf,
  same,
  takeBack,
  toRecords,
  withRecords,
  type Kept,
  type Records,
} from './records'

const TODAY = '2026-12-28'

const task = (id: string, order: number, patch: Partial<Task> = {}): Task => ({
  id,
  title: id,
  notes: null,
  tag: null,
  estimatedPomodoros: 1,
  completedPomodoros: 0,
  status: 'active',
  order,
  createdAt: 0,
  completedAt: null,
  plannedFor: TODAY,
  ...patch,
})

const focus = (id: string, endedAt: number, patch: Partial<SessionRecord> = {}): SessionRecord => ({
  id,
  mode: 'focus',
  startedAt: endedAt - 1_500_000,
  endedAt,
  plannedMs: 1_500_000,
  actualMs: 1_500_000,
  overtimeMs: 0,
  outcome: 'completed',
  taskId: null,
  tag: null,
  interruptions: { internal: 0, external: 0 },
  intention: null,
  note: null,
  rating: null,
  ...patch,
})

const state = (patch: Partial<Kept> = {}): Kept => ({
  settings: defaultSettings,
  sessions: [],
  tasks: [],
  ...patch,
})

/** What two devices end up with, as localkeep merges: from the version both had. */
function merged(base: Kept | undefined, mine: Kept, theirs: Kept): Kept {
  const [from, here, there] = [base ?? state(), mine, theirs].map((one) => toRecords(one, TODAY))
  const put: Records = new Map()
  const remove: string[] = []
  for (const key of new Set([...here!.keys(), ...there!.keys()])) {
    const [b, h, t] = [from!.get(key), here!.get(key), there!.get(key)]
    if (same(h, t) || same(b, t)) continue
    if (t === undefined) {
      if (same(b, h)) remove.push(key)
    } else if (h === undefined || same(b, h)) put.set(key, t)
    else put.set(key, mergeRecord(key, b, h, t) ?? h)
  }
  return withRecords(mine, { put, remove }, TODAY)
}

const orderOf = ({ tasks }: Kept) => tasks.toSorted((a, b) => a.order - b.order).map(({ id }) => id)

describe('the saved state as records', () => {
  it('gives back what the version before saved, byte for byte', () => {
    const text = (
      JSON.parse(readFileSync('e2e/fixtures/storage-before-sync.json', 'utf8')) as Record<
        string,
        string
      >
    )['basilico:v1:app']!
    const saved = (JSON.parse(text) as { state: Kept }).state
    const records = toRecords(saved, TODAY)
    expect([...records].filter(([key, value]) => !isReadable(key, value))).toEqual([])
    expect([...records.keys()].map((key) => key.split('/')[0])).toEqual([
      'session',
      'session',
      'task',
      'task',
      'task',
      'task',
      'order',
      'rhythm',
    ])
    // On a device that has nothing, but for its own theme.
    const other = withRecords(state(), { put: records, remove: [] }, TODAY)
    expect(JSON.stringify(other.sessions)).toBe(JSON.stringify(saved.sessions))
    expect(other.tasks).toEqual(saved.tasks)
    expect(other.settings).toEqual({ ...saved.settings, theme: 'system' })
    // And nothing changes on the one that sent them.
    expect(withRecords(saved, { put: records, remove: [] }, TODAY)).toEqual({
      settings: saved.settings,
      sessions: saved.sessions,
      tasks: saved.tasks,
    })
  })

  it('keeps what belongs to this device out of it', () => {
    const settings = parseSettings({
      ...defaultSettings,
      theme: 'light',
      display: 'hidden',
      wakeLock: true,
      sound: { ...defaultSettings.sound, volume: 0.1 },
    })
    expect(toRecords(state({ settings }), TODAY)).toEqual(new Map([['rhythm', DEFAULT_RHYTHM]]))
  })

  it('does not take the plan moved to the next day for a change', () => {
    const before = [task('a', 0), task('done', 1, { status: 'done', completedAt: 5 })]
    const after = carryOver(before, '2026-12-29')
    expect(after[0]?.plannedFor).toBe('2026-12-29')
    expect(toRecords(state({ tasks: after }), '2026-12-29')).toEqual(
      toRecords(state({ tasks: before }), TODAY),
    )
  })

  it('tells a record it cannot show', () => {
    const synced = toRecords(state({ tasks: [task('a', 0)] }), TODAY).get('task/a') as object
    expect(isReadable('task/a', synced)).toBe(true)
    expect(isReadable('task/b', synced)).toBe(false)
    expect(isReadable('task/a', { ...synced, status: 'snoozed' })).toBe(false)
    expect(isReadable('task/a', { ...synced, plannedFor: 'next week' })).toBe(false)
    expect(isReadable('session/s', { ...focus('s', 1), mode: 'nap' })).toBe(false)
    expect(isReadable('rhythm', { mode: 'classic', naps: true })).toBe(false)
    expect(isReadable('order', 'a,b')).toBe(false)
  })

  it('gives a damaged task no place in the order', () => {
    const tasks = [task('a', 0), task('b', 1, { estimatedPomodoros: null as unknown as number })]
    const records = toRecords(state({ tasks }), TODAY)
    expect(records.has('task/b')).toBe(true)
    expect(records.get('order')).toEqual([{ id: 'a' }])
  })

  it('puts what comes in the log by the time it ended', () => {
    const now = state({ sessions: [focus('a', 10), focus('c', 30)] })
    const put = new Map([focus('d', 40), focus('b', 20)].map((one) => [`session/${one.id}`, one]))
    const { sessions } = withRecords(now, { put, remove: [] }, TODAY)
    expect(sessions.map(({ id }) => id)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('names records as the user would', () => {
    expect(labelOf('task/a', task('Call the garage', 0))).toBe('Call the garage')
    expect(labelOf('session/a', focus('a', 0, { intention: 'Draft' }))).toMatch(/^Draft, /)
  })
})

const edit = (from: Kept, id: string, patch: Partial<Task>): Kept => ({
  ...from,
  tasks: from.tasks.map((one) => (one.id === id ? { ...one, ...patch } : one)),
})
const one = (kept: Kept, id: string) => kept.tasks.find((t) => t.id === id)

const set = (patch: Partial<Kept['settings']>) =>
  state({ settings: { ...defaultSettings, ...patch } })

describe('two devices', () => {
  const base = state({ tasks: [task('a', 0), task('b', 1), task('c', 2)] })
  it('that change other fields of a task keep both changes', () => {
    const mine = edit(base, 'a', { title: 'New title' })
    const theirs = edit(base, 'a', { notes: 'With notes', estimatedPomodoros: 4 })
    const both = { title: 'New title', notes: 'With notes', estimatedPomodoros: 4 }
    expect(one(merged(base, mine, theirs), 'a')).toMatchObject(both)
    expect(one(merged(base, theirs, mine), 'a')).toMatchObject(both)
  })

  it('that change the same field leave it to localkeep, which sets one aside', () => {
    const [b, m, t] = [base, edit(base, 'a', { title: 'x' }), edit(base, 'a', { title: 'y' })].map(
      (kept) => toRecords(kept, TODAY).get('task/a'),
    )
    expect(mergeRecord('task/a', b, m, t)).toBeUndefined()
  })

  it('finish a task as a whole: when, and on which day', () => {
    const mine = edit(base, 'a', { status: 'done', completedAt: 10 })
    const theirs = edit(base, 'a', { plannedFor: null })
    for (const both of [merged(base, mine, theirs), merged(base, theirs, mine)])
      expect(one(both, 'a')).toMatchObject({
        status: 'done',
        completedAt: 10,
        plannedFor: TODAY,
      })
    const later = edit(base, 'a', { status: 'done', completedAt: 20 })
    expect(one(merged(base, mine, later), 'a')?.completedAt).toBe(20)
    expect(one(merged(base, later, mine), 'a')?.completedAt).toBe(20)
  })

  it('that both credit a task count every session', () => {
    const credit = (id: string, at: number) => ({
      ...edit(base, 'a', { completedPomodoros: 1 }),
      sessions: [focus(id, at, { taskId: 'a' })],
    })
    // Both counts say 1: only the log tells that there were two.
    const both = merged(base, credit('here', 10), credit('there', 20))
    expect(one(both, 'a')?.completedPomodoros).toBe(2)
    expect(both.sessions).toHaveLength(2)
  })

  it('that move and add tasks lose none of them', () => {
    const mine = state({ tasks: [task('c', 0), task('a', 1), task('b', 2)] })
    const theirs = state({ tasks: [...base.tasks, task('d', 3)] })
    expect(orderOf(merged(base, mine, theirs)).toSorted()).toEqual(['a', 'b', 'c', 'd'])
    expect(orderOf(merged(base, mine, theirs)).slice(0, 2)).toEqual(['c', 'a'])
    expect(orderOf(merged(base, mine, theirs))).toEqual(orderOf(merged(base, theirs, mine)))
  })

  it('that meet for the first time have the tasks of both', () => {
    const phone = state({ tasks: [task('x', 0), task('y', 1)] })
    expect(orderOf(merged(undefined, phone, base))).toEqual(['a', 'b', 'c', 'x', 'y'])
  })

  it('that rate and annotate one session keep both', () => {
    const [was, rated, noted] = [{}, { rating: 4 as const }, { note: 'Good' }].map((patch) =>
      state({ sessions: [focus('s', 1, patch)] }),
    ) as [Kept, Kept, Kept]
    const both = { rating: 4, note: 'Good' }
    expect(merged(was, rated, noted).sessions[0]).toMatchObject(both)
    // An import of one file on both: they share no version, but every session starts bare.
    expect(merged(undefined, rated, noted).sessions[0]).toMatchObject(both)
  })

  it('that change other settings keep both, and the defaults are nobody’s choice', () => {
    const goal = set({ dailyGoalMinutes: 60 })
    const mode = set({ mode: 'overtime' })
    const both = { dailyGoalMinutes: 60, mode: 'overtime' }
    expect(merged(undefined, goal, mode).settings).toMatchObject(both)
    expect(merged(undefined, set({}), mode).settings.mode).toBe('overtime')
    expect(merged(mode, mode, set({})).settings).toEqual(defaultSettings)
    // Back to a default on one side, another setting changed on the other.
    const [classic, busy] = [set({}), set({ mode: 'overtime', dailyGoalMinutes: 60 })]
    const wanted = { mode: 'classic', dailyGoalMinutes: 60 }
    expect(merged(mode, classic, busy).settings).toMatchObject(wanted)
    expect(merged(mode, busy, classic).settings).toMatchObject(wanted)
  })

  it('never make one session of two that only share an id', () => {
    const [math, drawing] = [
      focus('1', 1, { intention: 'Math' }),
      focus('1', 9, { intention: 'Drawing', note: 'Used ink' }),
    ]
    expect(mergeRecord('session/1', undefined, math, drawing)).toBeUndefined()
  })

  it('count what one did apart from what an import took back on the other', () => {
    const one0 = focus('s', 1, { taskId: 'a' })
    const credited = { ...edit(base, 'a', { completedPomodoros: 1 }), sessions: [one0] }
    const again = {
      ...edit(base, 'a', { completedPomodoros: 2 }),
      sessions: [one0, focus('t', 9, { taskId: 'a' })],
    }
    for (const both of [merged(credited, base, again), merged(credited, again, base)]) {
      expect(both.sessions.map(({ id }) => id)).toEqual(['t'])
      expect(one(both, 'a')?.completedPomodoros).toBe(1)
    }
    // Taken back on both
    const [three, two, none] = [3, 2, 0].map((count) =>
      edit(base, 'a', { completedPomodoros: count }),
    ) as [Kept, Kept, Kept]
    expect(one(merged(three, two, none), 'a')?.completedPomodoros).toBe(0)
    expect(one(merged(three, two, two), 'a')?.completedPomodoros).toBe(2)
  })

  it('follow an import that takes pomodoros back', () => {
    const credited = {
      ...edit(base, 'a', { completedPomodoros: 1 }),
      sessions: [focus('s', 1, { taskId: 'a' })],
    }
    const renamed = { ...edit(credited, 'a', { title: 'x' }), sessions: credited.sessions }
    for (const both of [merged(credited, base, renamed), merged(credited, renamed, base)]) {
      expect(both.sessions).toEqual([])
      expect(one(both, 'a')).toMatchObject({ title: 'x', completedPomodoros: 0 })
    }
  })
})

describe('taking back an import', () => {
  it('leaves what came since', () => {
    const before = state({ tasks: [task('work', 0)], sessions: [focus('s', 1)] })
    const after = state({ tasks: [task('imported', 0), task('kept', 1)] })
    const now = state({
      tasks: [task('imported', 0), task('kept', 1, { notes: 'mine' }), task('new', 2)],
      sessions: [focus('since', 9)],
    })
    const undone = takeBack(before, after, now, TODAY)
    expect(undone.tasks.map(({ id }) => id).toSorted()).toEqual(['kept', 'new', 'work'])
    expect(undone.sessions.map(({ id }) => id)).toEqual(['s', 'since'])
    // Without anything since, it is the state before.
    expect(toRecords(takeBack(before, after, after, TODAY), TODAY)).toEqual(
      toRecords(before, TODAY),
    )
  })

  it('leaves the fields that were changed since, and takes the others back', () => {
    const settings = (focus: number, goal: number) => ({
      ...defaultSettings,
      durations: { ...defaultSettings.durations, focus },
      dailyGoalMinutes: goal,
    })
    const before = state({
      tasks: [task('a', 0, { title: 'Original' })],
      settings: settings(20, 0),
    })
    const done = { title: 'Imported', status: 'done' as const, completedAt: 5 }
    const after = state({ tasks: [task('a', 0, done)], settings: settings(50, 0) })
    const now = state({
      tasks: [task('a', 0, { ...done, notes: 'since' })],
      settings: settings(50, 60),
    })
    const undone = takeBack(before, after, now, TODAY)
    expect(undone.tasks).toEqual([task('a', 0, { title: 'Original', notes: 'since' })])
    expect(undone.settings).toMatchObject(settings(20, 60))
  })

  it('puts the order of the tasks back, and those that came since keep a place', () => {
    const list = (...ids: string[]) => state({ tasks: ids.map((id, index) => task(id, index)) })
    const undo = (...now: string[]) =>
      orderOf(takeBack(list('b', 'a'), list('a', 'b'), list(...now), TODAY))
    expect(undo('a', 'b', 'c')).toEqual(['b', 'a', 'c'])
    expect(undo('c', 'a', 'b')).toEqual(['b', 'c', 'a'])
    // Moved again since, by the user
    expect(
      orderOf(takeBack(list('b', 'a', 'd'), list('a', 'b', 'd'), list('d', 'a', 'b'), TODAY)),
    ).toEqual(['d', 'a', 'b'])
  })

  it('gives this device its own settings back', () => {
    const before = state({ settings: { ...defaultSettings, theme: 'dark' } })
    const after = state({ settings: { ...defaultSettings, theme: 'light', pip: true } })
    const now = state({ settings: { ...after.settings, pip: false } })
    expect(takeBack(before, after, now, TODAY).settings).toMatchObject({
      theme: 'dark',
      pip: false,
    })
  })
})
