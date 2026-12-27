import { afterEach, expect, it, vi } from 'vitest'
import { createTask, defaultSettings } from '@basilico/core'

afterEach(() => {
  vi.doUnmock('../platform/storage')
  vi.resetModules()
})

it('keeps what is done on the page before the saved state has been read', async () => {
  let finishReading: (text: string) => void = () => {}
  const reading = new Promise<string>((resolve) => (finishReading = resolve))
  let written = ''
  vi.resetModules()
  vi.doMock('../platform/storage', () => ({
    appStorage: {
      getItem: () => reading,
      setItem: (_: string, value: string) => void (written = value),
      removeItem: () => {},
    },
    landed: () => Promise.resolve('saved'),
    refuseSaved: () => {},
    setAside: () => Promise.resolve(null),
    storageUnreadable: () => false,
    subscribeOutside: () => () => {},
  }))
  const { useApp } = await import('./app')
  const now = Date.now()

  // The page shows up after two seconds, on the defaults, and it can be used.
  useApp.getState().addTask('Early', 1, now)
  useApp.getState().updateSettings({ theme: 'light' })
  useApp.getState().startNow(now)

  const before = createTask([], { title: 'Months of work' }, now, 'before')
  const settings = { ...defaultSettings, dailyGoalMinutes: 300 }
  finishReading(JSON.stringify({ state: { tasks: [before], settings }, version: 1 }))
  await vi.waitFor(() => expect(useApp.getState().hydrated).toBe(true))

  const state = useApp.getState()
  expect(state.tasks.map((t) => t.title)).toEqual(['Months of work', 'Early'])
  expect(state.settings).toMatchObject({ theme: 'light', dailyGoalMinutes: 300 })
  expect(state.timer).toMatchObject({ status: 'running', startedAt: now })
  // And it is saved, not only shown.
  expect(written).toContain('Early')
  expect(written).toContain('Months of work')
})
