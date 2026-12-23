import 'fake-indexeddb/auto'
import { IDBDatabase as FakeDatabase, IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  appStorage,
  DB_NAME,
  resetStorageForTests,
  setAside,
  storageFailed,
  storageUnreadable,
} from './storage'

const NAME = 'basilico:v1:app'

async function readIdb(name: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => request.result.createObjectStore('kv')
    request.onsuccess = () => {
      const get = request.result.transaction('kv').objectStore('kv').get(name)
      get.onsuccess = () => {
        request.result.close()
        resolve(get.result)
      }
      get.onerror = () => reject(get.error)
    }
    request.onerror = () => reject(request.error)
  })
}

const saved = (state: Record<string, unknown>) => JSON.stringify({ state, version: 1 })

const idsIn = (text: string | null, list: 'sessions' | 'tasks'): string[] => {
  const { state } = JSON.parse(text ?? '') as { state: Record<string, { id: string }[]> }
  return (state[list] ?? []).map(({ id }) => id)
}

/** A page load during which IndexedDB cannot be opened. */
async function loadWithoutIdb(): Promise<string | null> {
  resetStorageForTests()
  const open = vi.spyOn(IDBFactory.prototype, 'open').mockImplementation(() => {
    throw new DOMException('try again later', 'UnknownError')
  })
  try {
    return await appStorage.getItem(NAME)
  } finally {
    open.mockRestore()
  }
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory()
  localStorage.clear()
  resetStorageForTests()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('app storage on a shared origin', () => {
  it('moves state saved in localStorage by an earlier version into IndexedDB, then drops it', async () => {
    localStorage.setItem(NAME, '{"state":{"sessions":[1]},"version":1}')

    expect(await appStorage.getItem(NAME)).toBe('{"state":{"sessions":[1]},"version":1}')
    expect(await readIdb(NAME)).toBe('{"state":{"sessions":[1]},"version":1}')
    expect(localStorage.getItem(NAME)).toBeNull()

    // Idempotent: the next load reads IndexedDB and finds nothing left to move.
    resetStorageForTests()
    expect(await appStorage.getItem(NAME)).toBe('{"state":{"sessions":[1]},"version":1}')
  })

  it('leaves keys it does not own alone', async () => {
    localStorage.setItem('theme', 'dark')
    await appStorage.getItem(NAME)
    expect(localStorage.getItem('theme')).toBe('dark')
  })

  it('writes nothing before the saved state has been read', async () => {
    await appStorage.setItem(NAME, '{"state":{"sessions":[]}}')
    expect(await readIdb(NAME)).toBeUndefined()

    await appStorage.getItem(NAME)
    await appStorage.setItem(NAME, '{"state":{"sessions":[2]}}')
    expect(await readIdb(NAME)).toBe('{"state":{"sessions":[2]}}')
  })

  it('keeps a change still in flight when the page goes away, and reads it back first', async () => {
    await appStorage.getItem(NAME)
    await appStorage.setItem(NAME, '{"state":{"sessions":[1]}}')
    // Not awaited: the tab is closed while this one is still being written.
    void appStorage.setItem(NAME, '{"state":{"sessions":[1,2]}}')
    window.dispatchEvent(new Event('pagehide'))
    expect(localStorage.getItem(`${NAME}:unsaved`)).toBe('{"state":{"sessions":[1,2]}}')

    resetStorageForTests()
    expect(await appStorage.getItem(NAME)).toBe('{"state":{"sessions":[1,2]}}')
    expect(await readIdb(NAME)).toBe('{"state":{"sessions":[1,2]}}')
    expect(localStorage.getItem(`${NAME}:unsaved`)).toBeNull()
  })

  it('keeps the journal of the last change when an earlier one lands', async () => {
    await appStorage.getItem(NAME)
    const first = appStorage.setItem(NAME, saved({ sessions: [{ id: 'a' }] }))
    const second = appStorage.setItem(NAME, saved({ sessions: [{ id: 'a' }, { id: 'b' }] }))
    window.dispatchEvent(new Event('pagehide'))

    // The page can be gone here: only the journal knows about session b.
    await first
    expect(idsIn(localStorage.getItem(`${NAME}:unsaved`), 'sessions')).toEqual(['a', 'b'])

    await second
    expect(localStorage.getItem(`${NAME}:unsaved`)).toBeNull()
  })

  it('drops the journal once the write it covered has landed', async () => {
    await appStorage.getItem(NAME)
    const write = appStorage.setItem(NAME, '{"state":{}}')
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('pagehide'))
    await write
    expect(localStorage.getItem(`${NAME}:unsaved`)).toBeNull()
  })

  it('says so when the browser refuses a write, instead of throwing', async () => {
    await appStorage.getItem(NAME)
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })

    await expect(appStorage.setItem(NAME, '{}')).resolves.toBeUndefined()
    expect(storageFailed()).toBe(true)

    vi.restoreAllMocks()
    await appStorage.setItem(NAME, '{}')
    expect(storageFailed()).toBe(false)
  })

  it('says so when the saved state cannot be read, and leaves it alone', async () => {
    await appStorage.getItem(NAME)
    await appStorage.setItem(NAME, '{"state":{"sessions":[1]}}')
    resetStorageForTests()
    vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(() => {
      throw new DOMException('damaged', 'UnknownError')
    })

    await expect(appStorage.getItem(NAME)).rejects.toThrow('damaged')
    expect(storageFailed()).toBe(true)
    await appStorage.setItem(NAME, '{"state":{"sessions":[]}}')

    vi.restoreAllMocks()
    expect(await readIdb(NAME)).toBe('{"state":{"sessions":[1]}}')
  })

  it.each([
    ['cut short', '{"state":{"sessions":[{"id":"a"'],
    ['not a state', '[]'],
    ['without a readable log', saved({ sessions: 'lost' })],
    ['from a newer version', '{"state":{"sessions":[]},"version":2}'],
  ])('never writes over a saved state it cannot read: %s', async (_, damaged) => {
    await appStorage.getItem(NAME)
    await appStorage.setItem(NAME, damaged)

    resetStorageForTests()
    await expect(appStorage.getItem(NAME)).rejects.toThrow('cannot be read')
    expect(storageUnreadable()).toBe(true)
    await appStorage.setItem(NAME, saved({ sessions: [] }))
    expect(await readIdb(NAME)).toBe(damaged)

    // The same where localStorage is all there is.
    localStorage.setItem(NAME, damaged)
    await expect(loadWithoutIdb()).rejects.toThrow('cannot be read')
    await appStorage.setItem(NAME, saved({ sessions: [] }))
    expect(localStorage.getItem(NAME)).toBe(damaged)
  })

  it('keeps an unreadable state under a name of its own when the person starts over', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(42)
    await appStorage.getItem(NAME)
    await appStorage.setItem(NAME, '{"state":')
    resetStorageForTests()
    await expect(appStorage.getItem(NAME)).rejects.toThrow('cannot be read')

    expect(await setAside(NAME)).toBe('{"state":')
    expect(await readIdb(`${NAME}:unreadable:42`)).toBe('{"state":')
    expect(await appStorage.getItem(NAME)).toBeNull()
    expect(storageUnreadable()).toBe(false)
    await appStorage.setItem(NAME, saved({ sessions: [] }))
    expect(await readIdb(NAME)).toBe(saved({ sessions: [] }))
  })

  it('does not let a damaged journal replace a good state', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(42)
    await appStorage.getItem(NAME)
    await appStorage.setItem(NAME, saved({ sessions: [{ id: 'a' }] }))
    localStorage.setItem(`${NAME}:unsaved`, '{"state":{"sess')

    resetStorageForTests()
    expect(idsIn(await appStorage.getItem(NAME), 'sessions')).toEqual(['a'])
    expect(await readIdb(NAME)).toBe(saved({ sessions: [{ id: 'a' }] }))
    expect(localStorage.getItem(`${NAME}:unsaved:unreadable:42`)).toBe('{"state":{"sess')
  })

  it('brings back what was done while IndexedDB would not open', async () => {
    await appStorage.getItem(NAME)
    await appStorage.setItem(
      NAME,
      saved({ sessions: [{ id: 'a' }], tasks: [{ id: 't', order: 4 }] }),
    )

    expect(await loadWithoutIdb()).toBeNull()
    await appStorage.setItem(
      NAME,
      saved({ sessions: [{ id: 'b' }], tasks: [{ id: 'u', order: 0 }] }),
    )

    resetStorageForTests()
    const state = await appStorage.getItem(NAME)
    expect(idsIn(state, 'sessions')).toEqual(['a', 'b'])
    expect(idsIn(state, 'tasks')).toEqual(['t', 'u'])
    expect(await readIdb(NAME)).toBe(state)
    expect(localStorage.getItem(NAME)).toBeNull()
  })

  it('removes the copy in localStorage only once its own write has landed', async () => {
    localStorage.setItem(NAME, saved({ sessions: [{ id: 'old' }] }))
    // Another tab saves between this page's read and its write, which is refused.
    const begin = FakeDatabase.prototype.transaction
    let other = false
    vi.spyOn(FakeDatabase.prototype, 'transaction').mockImplementation(function (
      this: IDBDatabase,
      ...args
    ) {
      if (args[1] === 'readwrite' && !other) {
        other = true
        const store = begin.call(this, 'kv', 'readwrite').objectStore('kv')
        store.put(saved({ sessions: [{ id: 'new' }] }), NAME)
        store.put(1, `${NAME}:revision`)
      }
      return begin.apply(this, args)
    })

    expect(idsIn(await appStorage.getItem(NAME), 'sessions')).toEqual(['new', 'old'])
    expect(idsIn((await readIdb(NAME)) as string, 'sessions')).toEqual(['new', 'old'])
    expect(localStorage.getItem(NAME)).toBeNull()
  })

  it('falls back to localStorage without IndexedDB, guarded the same way', async () => {
    // @ts-expect-error - a browser without IndexedDB
    delete globalThis.indexedDB
    await appStorage.getItem(NAME)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })

    expect(() => appStorage.setItem(NAME, '{}')).not.toThrow()
    expect(storageFailed()).toBe(true)
  })
})

describe('several tabs on the same state', () => {
  /** The same module, loaded a second time: another tab on the same database. */
  async function openTab(): Promise<typeof import('./storage')> {
    vi.resetModules()
    const tab = await import('./storage')
    await tab.appStorage.getItem(NAME)
    return tab
  }

  it('does not write an older copy over what another tab saved', async () => {
    const first = await openTab()
    await first.appStorage.setItem(NAME, '{"state":{"sessions":[1]}}')
    const second = await openTab()
    await second.appStorage.setItem(NAME, '{"state":{"sessions":[1,2]}}')

    // The first tab never saw session 2: its snapshot would erase it.
    await first.appStorage.setItem(NAME, '{"state":{"sessions":[1],"tasks":[]}}')
    expect(await readIdb(NAME)).toBe('{"state":{"sessions":[1,2]}}')

    // Once it has read the state again, it saves like any other.
    expect(await first.appStorage.getItem(NAME)).toBe('{"state":{"sessions":[1,2]}}')
    await first.appStorage.setItem(NAME, '{"state":{"sessions":[1,2,3]}}')
    expect(await readIdb(NAME)).toBe('{"state":{"sessions":[1,2,3]}}')
  })

  it('tells the other tabs once a change is saved', async () => {
    const first = await openTab()
    const second = await openTab()
    const changed = vi.fn<() => void>()
    first.subscribeOutside(changed)

    await second.appStorage.setItem(NAME, '{"state":{"tasks":[1]}}')
    await vi.waitFor(() => expect(changed).toHaveBeenCalled())
  })

  it('does not let what a closed tab left undo what another tab saved since', async () => {
    const closing = await openTab()
    const other = await openTab()
    // Both start from the same state; the tab being closed has not saved yet.
    void closing.appStorage.setItem(NAME, '{"state":{"sessions":["closing"]}}')
    window.dispatchEvent(new Event('pagehide'))
    const left = Object.entries(localStorage)
    await vi.waitFor(async () => expect(await readIdb(NAME)).toContain('closing'))
    await other.appStorage.getItem(NAME)
    await other.appStorage.setItem(NAME, '{"state":{"sessions":["closing","other"]}}')
    // The closed tab never got to clear its copy.
    for (const [key, value] of left) localStorage.setItem(key, value)

    const next = await openTab()
    const state = await next.appStorage.getItem(NAME)
    expect(state).toBe('{"state":{"sessions":["closing","other"]}}')
  })

  it('does not let two changes left by a closed tab undo what another tab saved before them', async () => {
    const closing = await openTab()
    const other = await openTab()
    await other.appStorage.setItem(NAME, '{"state":{"sessions":["other"]}}')
    // Both are refused: this tab had not seen that save.
    const first = closing.appStorage.setItem(NAME, '{"state":{"sessions":["a"]}}')
    const second = closing.appStorage.setItem(NAME, '{"state":{"sessions":["a","b"]}}')
    window.dispatchEvent(new Event('pagehide'))
    await Promise.all([first, second])

    const next = await openTab()
    expect(await next.appStorage.getItem(NAME)).toBe('{"state":{"sessions":["other"]}}')
  })

  it('does not bring back an old journal after another tab has saved since', async () => {
    const tab = await openTab()
    localStorage.setItem(`${NAME}:unsaved`, '{"state":{"sessions":["yesterday"]}}')
    await tab.appStorage.setItem(NAME, '{"state":{"sessions":["yesterday","today"]}}')

    const next = await openTab()
    expect(await next.appStorage.getItem(NAME)).toBe('{"state":{"sessions":["yesterday","today"]}}')
  })
})
