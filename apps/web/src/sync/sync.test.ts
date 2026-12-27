import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBackup, createTask, defaultSettings, type SessionRecord } from '@basilico/core'

const KEY = 'basilico:v1:app'

/** A page that has just loaded, on the database the others left. */
async function openTab() {
  vi.resetModules()
  const { useApp } = await import('../store/app')
  const { adapter, countDamaged } = await import('./sync')
  const storage = await import('../platform/storage')
  await vi.waitFor(() => expect(useApp.getState().hydrated).toBe(true))
  return { useApp, app: useApp.getState, adapter, countDamaged, storage }
}
type Tab = Awaited<ReturnType<typeof openTab>>

async function stored(): Promise<{ tasks: { title: string }[]; sessions: SessionRecord[] }> {
  const text = await new Promise<string>((resolve, reject) => {
    const request = indexedDB.open('basilico-store')
    request.addEventListener('error', () => reject(request.error))
    request.addEventListener('success', () => {
      const get = request.result.transaction('kv').objectStore('kv').get(KEY)
      get.addEventListener('success', () => {
        request.result.close()
        resolve(get.result as string)
      })
    })
  })
  return (JSON.parse(text) as { state: Awaited<ReturnType<typeof stored>> }).state
}

const given = (
  expected: Map<string, unknown>,
  put: [string, unknown][],
  remove: string[] = [],
  more: { signal?: AbortSignal } = {},
) => {
  const wrote = vi.fn<() => void>()
  return { put: new Map(put), remove, expected, wrote, ...more }
}

const add = (tab: Tab, title: string) => tab.app().addTask(title, 1, Date.now())
const keyOf = (tab: Tab, title: string) =>
  `task/${tab.app().tasks.find((task) => task.title === title)!.id}`

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory()
  localStorage.clear()
})
afterEach(() => {
  vi.restoreAllMocks()
})

/** The browser has no room left, until it is called. */
function full() {
  const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
    throw new DOMException('full', 'QuotaExceededError')
  })
  return () => put.mockRestore()
}

describe('what localkeep is given and gives', () => {
  it('is saved when it says so', async () => {
    const tab = await openTab()
    add(tab, 'Report')
    const now = await tab.adapter.read()
    const key = keyOf(tab, 'Report')
    const renamed = { ...(now.get(key) as object), title: 'Final report' }
    expect(await tab.adapter.apply(given(now, [[key, renamed]]))).toBe(true)
    expect((await stored()).tasks.map(({ title }) => title)).toEqual(['Final report'])
  })

  it('writes nothing over what changed since it was read, nor once stopped', async () => {
    const tab = await openTab()
    add(tab, 'Report')
    const now = await tab.adapter.read()
    const key = keyOf(tab, 'Report')
    tab.app().editTask(key.slice(5), { title: 'Typed meanwhile' })
    expect(await tab.adapter.apply(given(now, [], [key, 'order']))).toBe(false)
    const again = await tab.adapter.read()
    const stopped = given(again, [], [key, 'order'], { signal: AbortSignal.abort() })
    await expect(Promise.resolve(tab.adapter.apply(stopped))).rejects.toMatchObject({
      code: 'stopped',
    })
    expect(tab.app().tasks[0]?.title).toBe('Typed meanwhile')
  })

  it('has what another tab saved a moment ago, not the older state of this one', async () => {
    const tab = await openTab()
    const other = await openTab()
    // This tab was not told yet.
    vi.spyOn(BroadcastChannel.prototype, 'postMessage').mockImplementation(() => {})
    add(other, 'From the other tab')
    await other.storage.landed()
    const records = await tab.adapter.read()
    expect(records.has(keyOf(other, 'From the other tab'))).toBe(true)
    vi.restoreAllMocks()
  })

  it('gives way to another tab that saves first, and says that nothing was written', async () => {
    const tab = await openTab()
    add(tab, 'Report')
    await tab.storage.landed()
    const other = await openTab()
    const now = await tab.adapter.read()
    const key = keyOf(tab, 'Report')
    // Just before this page saves what came.
    const stop = tab.useApp.subscribe(() => {
      stop()
      add(other, 'Meanwhile')
    })
    const changes = given(now, [[key, { ...(now.get(key) as object), title: 'Renamed' }]])
    expect(await tab.adapter.apply(changes)).toBe(false)
    expect(changes.wrote).not.toHaveBeenCalled()
    expect((await stored()).tasks.map(({ title }) => title)).toEqual(['Report', 'Meanwhile'])
    // And this page has that too, by the next reading.
    expect([...(await tab.adapter.read()).values()]).toContainEqual(
      expect.objectContaining({ title: 'Meanwhile' }),
    )
    expect(tab.app().tasks.map(({ title }) => title)).toEqual(['Report', 'Meanwhile'])
  })

  it('says when the browser has no room for it', async () => {
    const tab = await openTab()
    add(tab, 'Report')
    const now = await tab.adapter.read()
    const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    const key = keyOf(tab, 'Report')
    const changes = given(now, [[key, { ...(now.get(key) as object), title: 'x' }]])
    await expect(Promise.resolve(tab.adapter.apply(changes))).rejects.toMatchObject({
      code: 'local-full',
    })
    put.mockRestore()
  })

  it('gives nothing that is only on the page: it is saved first, or not given at all', async () => {
    const tab = await openTab()
    add(tab, 'Report')
    const now = await tab.adapter.read()
    const key = keyOf(tab, 'Report')
    const makeRoom = full()
    const renamed = { ...(now.get(key) as object), title: 'Renamed' }
    await expect(
      Promise.resolve(tab.adapter.apply(given(now, [[key, renamed]]))),
    ).rejects.toMatchObject({ code: 'local-full' })
    await expect(Promise.resolve(tab.adapter.read())).rejects.toMatchObject({ code: 'local-full' })
    makeRoom()
    expect((await tab.adapter.read()).get(key)).toMatchObject({ title: 'Renamed' })
    expect((await stored()).tasks.map(({ title }) => title)).toEqual(['Renamed'])
  })

  it('gives nothing when the database would not open: what is in it would pass for deleted', async () => {
    const before = await openTab()
    add(before, 'Months of work')
    await before.storage.landed()
    const open = vi.spyOn(IDBFactory.prototype, 'open').mockImplementation(() => {
      throw new DOMException('try again later', 'UnknownError')
    })
    const tab = await openTab()
    open.mockRestore()
    add(tab, 'Made meanwhile')
    await expect(Promise.resolve(tab.adapter.read())).rejects.toMatchObject({ code: 'data' })
  })

  it('gives nothing when a session has no id, or two share one', async () => {
    const session = { mode: 'focus', startedAt: 1, endedAt: 2, plannedMs: 1, actualMs: 1 }
    const good = { ...session, id: 's', outcome: 'completed' }
    for (const sessions of [
      [good, session],
      [good, good],
    ]) {
      globalThis.indexedDB = new IDBFactory()
      localStorage.setItem(KEY, JSON.stringify({ state: { sessions }, version: 1 }))
      const tab = await openTab()
      await expect(Promise.resolve(tab.adapter.read())).rejects.toMatchObject({ code: 'data' })
    }
  })

  it('gives and takes a session whole, whatever an old one lacks', async () => {
    const old = { mode: 'focus', startedAt: 1, endedAt: 2, plannedMs: 1, actualMs: 1 }
    const sessions = [{ ...old, id: 's', outcome: 'completed' }]
    localStorage.setItem(KEY, JSON.stringify({ state: { sessions }, version: 1 }))
    const tab = await openTab()
    const now = await tab.adapter.read()
    const interruptions = { internal: 0, external: 0 }
    expect(now.get('session/s')).toMatchObject({ interruptions, note: null })
    const other = { ...sessions[0], id: 'other', endedAt: 3 }
    await tab.adapter.apply(given(now, [['session/other', other]]))
    expect(tab.app().sessions[1]).toMatchObject({ id: 'other', interruptions })
  })

  it('leaves the order alone while a task is damaged: it has no place in it', async () => {
    const tab = await openTab()
    for (const title of ['A', 'B']) add(tab, title)
    tab.app().editTask(tab.app().tasks[0]!.id, { estimatedPomodoros: null as unknown as number })
    await tab.adapter.read()
    expect(tab.adapter.skip?.('order')).toBe(true)
  })

  it('cannot be read while the saved state cannot: nothing would pass for deleted', async () => {
    localStorage.setItem(KEY, '{"damaged')
    const tab = await openTab()
    await expect(Promise.resolve(tab.adapter.read())).rejects.toMatchObject({ code: 'data' })
  })

  it('leaves alone what this version cannot show, and asks again at the next sync', async () => {
    const tab = await openTab()
    add(tab, 'Report')
    const now = await tab.adapter.read()
    const key = keyOf(tab, 'Report')
    const later = { ...(now.get(key) as object), status: 'snoozed' }
    expect(tab.adapter.owns?.('film/x')).toBe(false)
    expect(await tab.adapter.apply(given(now, [[key, later]]))).toBe(true)
    expect(tab.app().tasks[0]?.status).toBe('active')
    expect(tab.adapter.skip?.(key)).toBe(true)
    expect(tab.adapter.skip?.('order')).toBe(true)
    expect(tab.adapter.owns?.(key)).toBeUndefined()
  })

  it('keeps a damaged session here, neither sent nor taken for deleted', async () => {
    const session = { id: 's', mode: 'focus', startedAt: 'yesterday' }
    localStorage.setItem(KEY, JSON.stringify({ state: { sessions: [session] }, version: 1 }))
    const tab = await openTab()
    expect((await tab.adapter.read()).has('session/s')).toBe(true)
    expect(tab.adapter.skip?.('session/s')).toBe(true)
    expect(tab.countDamaged()).toBe(1)
  })
})

describe('two tabs', () => {
  it('keep what both did when one had not heard of the other', async () => {
    const tab = await openTab()
    add(tab, 'Report')
    tab.app().updateSettings({ dailyGoalMinutes: 30 })
    await tab.storage.landed()
    const other = await openTab()
    vi.spyOn(BroadcastChannel.prototype, 'postMessage').mockImplementation(() => {})
    const id = tab.app().tasks[0]!.id
    tab.app().editTask(id, { title: 'Renamed' })
    tab.app().updateSettings({ mode: 'overtime' })
    await tab.storage.landed()

    add(other, 'Added here')
    other.app().editTask(id, { notes: 'With notes' })
    other.app().updateSettings({ dailyGoalMinutes: 60 })
    other.app().startNow(Date.now())
    const { timer } = other.app()
    await vi.waitFor(async () => {
      await other.storage.landed()
      expect((await stored()).tasks.map(({ title }) => title)).toEqual(['Renamed', 'Added here'])
    })
    expect(other.app().tasks[0]).toMatchObject({ title: 'Renamed', notes: 'With notes' })
    expect(other.app().settings).toMatchObject({ mode: 'overtime', dailyGoalMinutes: 60 })
    expect(other.app().timer).toEqual(timer)
  })

  it('log once the phase that both saw end', async () => {
    const tab = await openTab()
    add(tab, 'Report')
    const start = Date.now()
    tab.app().startNow(start)
    await tab.storage.landed()
    const other = await openTab()
    vi.spyOn(BroadcastChannel.prototype, 'postMessage').mockImplementation(() => {})
    const end = start + 26 * 60_000
    tab.app().tick(end)
    other.app().tick(end)
    await tab.storage.landed()
    await other.storage.landed()
    await vi.waitFor(() => expect(other.app().sessions).toEqual(tab.app().sessions))
    expect(other.app().sessions).toHaveLength(1)
    expect(other.app().tasks[0]?.completedPomodoros).toBe(1)
  })
})

describe('an import that the browser has no room for', () => {
  const focus = (id: string, endedAt: number): SessionRecord => ({
    id,
    mode: 'focus',
    startedAt: endedAt - 1_500_000,
    endedAt,
    plannedMs: 1_500_000,
    actualMs: 1_500_000,
    overtimeMs: 0,
    outcome: 'completed',
    taskId: 'imported',
    tag: null,
    interruptions: { internal: 0, external: 0 },
    intention: null,
    note: null,
    rating: null,
  })

  it.each(['idle', 'running'])(
    'is never half of it on top of what another tab saves (%s)',
    async (status) => {
      const tab = await openTab()
      const start = Date.now()
      add(tab, 'Report')
      tab.app().startNow(start - 60_000)
      tab.app().donePhase(start)
      tab.app().resetPhase(start)
      if (status === 'running') tab.app().startNow(start)
      await tab.storage.landed()
      const [own] = tab.app().sessions
      const other = await openTab()

      const room = full()
      const task = createTask([], { title: 'Imported' }, 0, 'imported')
      const sessions = Array.from({ length: 10 }, (_, index) =>
        focus(`i${index}`, start + (index - 8) * 1_500_000),
      )
      const imported = { ...task, completedPomodoros: 10 }
      tab.app().replaceAll(createBackup(defaultSettings, sessions, [imported], 0))
      expect(await tab.storage.landed()).toBe('failed')
      room()

      other.app().setIntention('Something else')
      await other.storage.landed()
      await vi.waitFor(() => expect(tab.app().timer.intention).toBe('Something else'))
      await tab.storage.landed()
      const saved = await stored()
      // The import whole, or what was there: never the one without the other.
      const isIn = saved.tasks.some(({ title }) => title === 'Imported')
      expect(saved.sessions).toEqual(isIn ? tab.app().sessions : [own])
      expect(tab.app().sessions).toHaveLength(10)
      expect(tab.app().tasks).toMatchObject([{ title: 'Imported', completedPomodoros: 10 }])
    },
  )
})

describe('undoing an import', () => {
  const backup = (settings = {}) => createBackup({ ...defaultSettings, ...settings }, [], [], 0)

  it('gives the focus it interrupted back, whatever durations came meanwhile', async () => {
    const tab = await openTab()
    const start = Date.now() - 10 * 60_000
    tab.app().startNow(start)
    const { timer } = tab.app()
    tab.app().replaceAll(backup())
    const durations = { focus: 50, shortBreak: 10, longBreak: 30 }
    expect(await tab.adapter.apply(await rhythm(tab, { durations }))).toBe(true)
    tab.app().undoReplace(true)
    expect(tab.app().timer).toEqual(timer)
  })

  it('does not end the overtime of a focus started since', async () => {
    const tab = await openTab()
    tab.app().replaceAll(backup({ mode: 'overtime' }))
    const start = Date.now() - 35 * 60_000
    tab.app().startNow(start)
    tab.app().tick(Date.now())
    expect(tab.app().timer.status).toBe('overtime')
    tab.app().undoReplace(true)
    expect(tab.app().settings.mode).toBe('classic')
    expect(tab.app().timer.status).toBe('overtime')
    tab.app().donePhase(start + 36 * 60_000)
    expect(tab.app().sessions[0]?.overtimeMs).toBe(11 * 60_000)
  })
})

const rhythm = async (tab: Tab, patch: object) => {
  const { DEFAULT_RHYTHM } = await import('./records')
  const now = await tab.adapter.read()
  return given(now, [['rhythm', { ...DEFAULT_RHYTHM, ...patch }]])
}

describe('what comes while the timer runs', () => {
  it('does not end the overtime of a focus, nor stretch it', async () => {
    let tab = await openTab()
    tab.app().updateSettings({ mode: 'overtime' })
    const start = Date.now()
    tab.app().startNow(start)
    tab.app().tick(start + 26 * 60_000)
    expect(tab.app().timer.status).toBe('overtime')
    const { timer } = tab.app()

    const durations = { focus: 50, shortBreak: 10, longBreak: 30 }
    expect(await tab.adapter.apply(await rhythm(tab, { mode: 'classic', durations }))).toBe(true)
    tab.app().tick(start + 30 * 60_000)
    expect(tab.app().timer).toEqual(timer)
    expect(tab.app().settings).toMatchObject({ mode: 'classic', durations })

    // Loaded again, it still goes on.
    await tab.storage.landed()
    tab = await openTab()
    tab.app().tick(start + 35 * 60_000)
    expect(tab.app().timer).toEqual(timer)

    tab.app().donePhase(start + 40 * 60_000)
    expect(tab.app().sessions[0]?.overtimeMs).toBe(15 * 60_000)
    // From the next phase on, the new settings.
    expect(tab.app().timer.plannedMs).toBe(10 * 60_000)
  })

  it('leaves the active task when it is finished elsewhere, and the phase goes on', async () => {
    const tab = await openTab()
    add(tab, 'Report')
    const start = Date.now()
    tab.app().startNow(start)
    const now = await tab.adapter.read()
    const key = keyOf(tab, 'Report')
    const plannedFor = tab.app().today
    const done = { ...(now.get(key) as object), status: 'done', completedAt: 1, plannedFor }
    expect(await tab.adapter.apply(given(now, [[key, done]]))).toBe(true)
    expect(tab.app().activeTaskId).toBeNull()
    expect(tab.app().timer.status).toBe('running')
  })
})

describe('the session that just ended', () => {
  it('follows what another device says of it, and is put back by a note when deleted there', async () => {
    const tab = await openTab()
    const start = Date.now()
    tab.app().startNow(start)
    tab.app().donePhase(start + 60_000)
    const now = await tab.adapter.read()
    const [key, session] = [...now].find(([name]) => name.startsWith('session/'))!
    await tab.adapter.apply(given(now, [[key, { ...(session as object), rating: 5 }]]))
    expect(tab.app().lastEnded?.record.rating).toBe(5)

    expect(await tab.adapter.apply(given(await tab.adapter.read(), [], [key]))).toBe(true)
    expect(tab.app().sessions).toHaveLength(0)
    tab.app().annotateLast({ note: 'Worth it' })
    expect(tab.app().sessions).toMatchObject([{ note: 'Worth it', rating: 5 }])
  })
})
