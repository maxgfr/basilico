import { describe, expect, it } from 'vitest'
import {
  createTask,
  createTimerState,
  defaultSettings,
  startPhase,
  type SessionRecord,
} from '@basilico/core'
import type { SavedState } from './app'
import { isReadable, replay } from './snapshot'

const NOW = Date.UTC(2026, 6, 31, 9, 0, 0)
const ctx = { now: NOW, settings: defaultSettings, uid: () => 'id' }

const session = (id: string, endedAt: number): SessionRecord => ({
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
})

const state = (patch: Partial<SavedState> = {}): SavedState => ({
  settings: defaultSettings,
  timer: createTimerState(defaultSettings),
  sessions: [],
  tasks: [],
  activeTaskId: null,
  lastEnded: null,
  runStartedAt: null,
  resetsInRun: 0,
  resetsToday: { day: '', count: 0 },
  ...patch,
})

const task = (id: string) => createTask([], { title: id }, NOW, id)

const saved = state({
  settings: {
    ...defaultSettings,
    durations: { focus: 50, shortBreak: 10, longBreak: 30 },
    sound: { ...defaultSettings.sound, alarm: 'bell' },
  },
  timer: { ...createTimerState(defaultSettings), focusSinceLongBreak: 2 },
  sessions: [session('a', NOW - 60_000)],
  tasks: [task('saved')],
  activeTaskId: 'saved',
  runStartedAt: NOW - 3_000_000,
  resetsInRun: 1,
  resetsToday: { day: '2026-07-31', count: 1 },
})

describe('putting back what was done before the saved state was read', () => {
  it('changes nothing when nothing was done', () => {
    expect(replay(saved, state())).toEqual(saved)
  })

  it('adds the tasks and the sessions, and drops none of the saved ones', () => {
    const made = state({ tasks: [task('early')], sessions: [session('a', 0), session('b', NOW)] })
    const out = replay(saved, made)
    expect(out.tasks?.map((t) => [t.id, t.order])).toEqual([
      ['saved', 0],
      ['early', 1],
    ])
    expect(out.sessions?.map((s) => [s.id, s.endedAt])).toEqual([
      ['a', NOW - 60_000],
      ['b', NOW],
    ])
    expect(out.activeTaskId).toBe('saved')
  })

  it('takes only the settings that were changed', () => {
    const made = state({
      settings: {
        ...defaultSettings,
        theme: 'light',
        sound: { ...defaultSettings.sound, volume: 0.1 },
      },
    })
    expect(replay(saved, made).settings).toEqual({
      ...saved.settings,
      theme: 'light',
      sound: { ...saved.settings.sound, volume: 0.1 },
    })
  })

  it('keeps a phase started meanwhile, in the cycle and the run it belongs to', () => {
    const made = state({
      timer: startPhase(createTimerState(defaultSettings), ctx, { taskId: 'early' }),
      tasks: [task('early')],
      activeTaskId: 'early',
      runStartedAt: NOW,
    })
    const out = replay(saved, made)
    expect(out.timer).toMatchObject({ status: 'running', startedAt: NOW, focusSinceLongBreak: 2 })
    expect(out.activeTaskId).toBe('early')
    expect(out.runStartedAt).toBe(saved.runStartedAt)
    expect(out.resetsInRun).toBe(1)
  })

  it('does not stop a saved phase still under way', () => {
    const timer = startPhase(saved.timer, { ...ctx, now: NOW - 60_000 })
    const made = state({ timer: startPhase(createTimerState(defaultSettings), ctx) })
    expect(replay({ ...saved, timer }, made).timer).toEqual(timer)
  })
})

describe('what counts as readable', () => {
  it('takes what the app writes, and what an earlier version wrote', () => {
    expect(isReadable(JSON.stringify({ state: saved, version: 1 }))).toBe(true)
    expect(isReadable('{"state":{}}')).toBe(true)
  })

  it.each(['', 'null', '{}', '{"state":[]}', '{"state":{"tasks":{}}}', '{"state":{},"version":2}'])(
    'refuses %s',
    (text) => expect(isReadable(text)).toBe(false),
  )
})
