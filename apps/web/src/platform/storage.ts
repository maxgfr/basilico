import type { StateStorage } from 'zustand/middleware'

/**
 * Where the app's state lives: IndexedDB, in a database named after the app.
 *
 * `maxgfr.github.io` is one origin for every Pages project on the account, and
 * localStorage belongs to the origin: about five million characters shared by
 * all of them. The session log only ever grows, so it does not belong there —
 * once another site has filled the quota, every write here would fail.
 *
 * The rules the store relies on:
 * - state written by an earlier version under the same name in localStorage is
 *   moved here once, then removed (the key is this app's own);
 * - nothing is written before the stored state has been read, so a default
 *   state rendered during the read can never overwrite real data;
 * - a read or a write that fails never throws into the UI: it raises
 *   `storageFailed`, which the interface turns into a visible warning;
 * - several tabs share this state, and each write is a full snapshot: a tab
 *   that has not seen the latest one must not write over it. A counter saved
 *   next to the state tells, and the tab left behind reads the state again;
 * - IndexedDB is asynchronous, and a tab closed right after a change can take
 *   the write down with it. A write still in flight when the page is hidden is
 *   copied, synchronously, to a localStorage journal that the next load reads
 *   first and then removes.
 *
 * Without IndexedDB (some private modes, jsdom) it falls back to localStorage,
 * guarded the same way.
 */

export const DB_NAME = 'basilico-store'
const STORE = 'kv'

let mode: 'idb' | 'local' | null = null
let connection: Promise<IDBDatabase> | null = null
/** Set once the stored state has been read: writes before that are dropped. */
let ready = false
let failed = false
const listeners = new Set<() => void>()

function setFailed(value: boolean): void {
  if (failed === value) return
  failed = value
  for (const listener of listeners) listener()
}

/** Whether the last write was refused: what is on screen will not survive a reload. */
export function storageFailed(): boolean {
  return failed
}

const outside = new Set<() => void>()
const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(DB_NAME)

function notifyOutside(): void {
  if (!ready) return
  for (const listener of outside) listener()
}

channel?.addEventListener('message', notifyOutside)

/** Called when another tab has saved: what this one holds is out of date. */
export function subscribeOutside(listener: () => void): () => void {
  outside.add(listener)
  return () => outside.delete(listener)
}

export function subscribeStorage(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function open(): Promise<IDBDatabase> {
  connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.addEventListener('upgradeneeded', () => request.result.createObjectStore(STORE))
    request.addEventListener('success', () => {
      const db = request.result
      // Let a deletion from another tab (or the browser's site settings) proceed.
      db.addEventListener('versionchange', () => {
        db.close()
        connection = null
      })
      resolve(db)
    })
    request.addEventListener('error', () => reject(request.error))
  }).catch((error: unknown) => {
    connection = null
    throw error
  })
  return connection
}

/** Runs `action` in one transaction and resolves once it is committed. */
async function run(
  txMode: IDBTransactionMode,
  action: (store: IDBObjectStore) => void,
): Promise<void> {
  const db = await open()
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, txMode)
    tx.addEventListener('complete', () => resolve())
    tx.addEventListener('error', () => reject(tx.error))
    tx.addEventListener('abort', () => reject(tx.error))
    action(tx.objectStore(STORE))
  })
}

/** How many times the state has been saved, by any tab. */
const revisionKey = (name: string) => `${name}:revision`

/** The revision and the value this page last read or wrote. */
let revision = 0
let saved: string | null = null

async function read(name: string): Promise<string | null> {
  let value: unknown
  let found: unknown
  await run('readonly', (store) => {
    const state = store.get(name)
    const counter = store.get(revisionKey(name))
    state.addEventListener('success', () => (value = state.result))
    counter.addEventListener('success', () => (found = counter.result))
  })
  revision = typeof found === 'number' ? found : 0
  saved = typeof value === 'string' ? value : null
  return saved
}

/** Saves `value`, unless another tab has saved since: `false` then, and nothing is written. */
async function write(name: string, value: string): Promise<boolean> {
  let next: number | null = null
  await run('readwrite', (store) => {
    const counter = store.get(revisionKey(name))
    counter.addEventListener('success', () => {
      // No counter: an earlier version's data, or site data wiped under this tab.
      if (typeof counter.result === 'number' && counter.result !== revision) return
      next = revision + 1
      store.put(value, name)
      store.put(next, revisionKey(name))
    })
  })
  if (next === null) return false
  revision = next
  saved = value
  channel?.postMessage('saved')
  return true
}

function readLocal(name: string): string | null {
  try {
    return localStorage.getItem(name)
  } catch {
    return null
  }
}

async function pickMode(): Promise<'idb' | 'local'> {
  if (mode) return mode
  try {
    if (typeof indexedDB === 'undefined') throw new Error('no IndexedDB')
    await open()
    mode = 'idb'
  } catch {
    mode = 'local'
  }
  return mode
}

/** Writes go one after the other: each is a full snapshot, and the last one must win. */
let queue: Promise<void> = Promise.resolve()
/** The snapshot not yet committed to IndexedDB, if any, and the revision it is to become. */
let inFlight: { name: string; value: string; revision: number } | null = null

const journalKey = (name: string) => `${name}:unsaved`
const journalRevisionKey = (name: string) => `${journalKey(name)}:revision`

/** What a page closed mid-write left, unless the state has been saved since. */
function readJournal(name: string): string | null {
  const due = readLocal(journalRevisionKey(name))
  return due === null || revision < Number(due) ? readLocal(journalKey(name)) : null
}

function writeJournal(): void {
  if (!inFlight) return
  try {
    localStorage.setItem(journalKey(inFlight.name), inFlight.value)
    localStorage.setItem(journalRevisionKey(inFlight.name), String(inFlight.revision))
  } catch {
    /* best effort: the IndexedDB write may still land */
  }
}

function dropJournal(name: string): void {
  try {
    localStorage.removeItem(journalKey(name))
    localStorage.removeItem(journalRevisionKey(name))
  } catch {
    /* nothing we can do */
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', writeJournal)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') writeJournal()
  })
  window.addEventListener('storage', (event) => {
    if (mode === 'local' && event.key?.startsWith('basilico:')) notifyOutside()
  })
}

export const appStorage: StateStorage = {
  async getItem(name) {
    if ((await pickMode()) === 'local') {
      ready = true
      return readLocal(name)
    }
    try {
      // Read again after another tab saved: let this page's own writes settle.
      await queue
      const stored = await read(name)
      // The last change of a page closed mid-write is newer than anything here.
      const journal = ready ? null : readJournal(name)
      const newer = journal ?? (stored === null ? readLocal(name) : null)
      if (newer !== null) {
        await write(name, newer)
        try {
          localStorage.removeItem(name)
        } catch {
          /* moved anyway; the old copy is ignored from now on */
        }
      }
      if (!ready) {
        dropJournal(name)
        setFailed(false)
      }
      ready = true
      return newer ?? stored
    } catch (error) {
      // The store stays on what it has in memory and writes nothing, rather
      // than replacing data it could not see. That must not be silent.
      setFailed(true)
      throw error
    }
  },

  setItem(name, value) {
    if (!ready) return
    if (mode === 'local') {
      try {
        localStorage.setItem(name, value)
        setFailed(false)
      } catch {
        setFailed(true)
      }
      return
    }
    // Same as what is saved (a tick, a dismissed alert): nothing to write, and
    // nothing to tell the other tabs.
    if (value === saved && inFlight === null) return
    const snapshot = { name, value, revision: (inFlight?.revision ?? revision) + 1 }
    inFlight = snapshot
    queue = queue
      .then(() => write(name, value))
      .then(
        (written) => {
          // Whichever tab left a journal, this save is newer than it.
          if (written) dropJournal(name)
          if (inFlight === snapshot) inFlight = null
          setFailed(false)
          if (!written) notifyOutside()
        },
        () => setFailed(true),
      )
    return queue
  },

  removeItem(name) {
    saved = null
    if (mode === 'local') {
      try {
        localStorage.removeItem(name)
      } catch {
        /* nothing to remove, or nothing we can do */
      }
      return
    }
    queue = queue
      .then(() => run('readwrite', (store) => store.delete(name)))
      .then(
        () => undefined,
        () => undefined,
      )
    return queue
  },
}

/** Test seam: forget the connection and the read, as a fresh page load would. */
export function resetStorageForTests(): void {
  mode = null
  connection = null
  ready = false
  failed = false
  queue = Promise.resolve()
  inFlight = null
  revision = 0
  saved = null
}
