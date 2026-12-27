import type { StateStorage } from 'zustand/middleware'
import { addSnapshot, isReadable } from '../store/snapshot'

/**
 * Where the app's state lives: IndexedDB, in a database named after the app.
 *
 * localStorage belongs to the origin: about five million characters, which at
 * the old address, `maxgfr.github.io`, every Pages project on the account
 * shared. The session log only ever grows, so it does not belong there — once
 * the quota is full, every write here would fail.
 *
 * The rules the store relies on:
 * - state found under the same name in localStorage is moved here, then removed
 *   (the key is this app's own): an earlier version kept it there, and so does a
 *   page that could not open IndexedDB. What is already here stays, and only what
 *   it lacks is added;
 * - a copy is removed only once the write that replaces it has landed;
 * - a saved state that cannot be read is never written over: nothing is saved
 *   until the person asks to start over, and `setAside` keeps it even then;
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

let unreadable = false

function setUnreadable(value: boolean): void {
  if (unreadable === value) return
  unreadable = value
  for (const listener of listeners) listener()
}

/** Whether there is a saved state this app cannot read. It is left alone, and nothing is saved. */
export function storageUnreadable(): boolean {
  return unreadable
}

/** Stops every write: what is saved makes no sense here, and it must not be replaced. */
export function refuseSaved(): void {
  ready = false
  setUnreadable(true)
}

/** Whether IndexedDB would not open: what this page holds may not be all there is. */
export function storageIsFallback(): boolean {
  return mode === 'local'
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

/** `outdated`: another tab had saved first, nothing was written, and its state is being read. */
export type Outcome = 'saved' | 'outdated' | 'failed'
/** What becomes of the last snapshot given to save. */
let lastWrite: Promise<Outcome> = Promise.resolve('saved')

/** Resolves once the last change made on this page is saved, or known not to be. */
export const landed = (): Promise<Outcome> => lastWrite

/**
 * Whether this page holds what is saved: its writes are over, and no other tab
 * has saved since. That tab says so, but a moment later.
 */
export async function isCurrent(name: string): Promise<boolean> {
  await queue
  if (mode !== 'idb') return true
  let found: unknown
  await run('readonly', (store) => {
    const counter = store.get(revisionKey(name))
    counter.addEventListener('success', () => (found = counter.result))
  })
  return found === undefined || found === revision
}
/** The snapshot not yet committed to IndexedDB, if any, and the revision it is to become. */
let inFlight: { name: string; value: string; revision: number } | null = null

const journalKey = (name: string) => `${name}:unsaved`
const journalRevisionKey = (name: string) => `${journalKey(name)}:revision`

/** What a page closed mid-write left, unless the state has been saved since. */
function readJournal(name: string): string | null {
  const due = readLocal(journalRevisionKey(name))
  return due === null || revision < Number(due) ? readLocal(journalKey(name)) : null
}

/** What this page last put in the journal. */
let journaled: string | null = null

function writeJournal(): void {
  if (!inFlight) return
  journaled = inFlight.value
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

/** Drops the journal once `value` is saved, unless it holds a later change. */
function settleJournal(name: string, value: string): void {
  const due = readLocal(journalRevisionKey(name))
  const older = due === null || Number(due) <= revision
  if (older || readLocal(journalKey(name)) === value) dropJournal(name)
}

/**
 * The save that was to become `refused` gave way to another tab's. A later one
 * this page left in the journal is built on it: it must not count as newer than
 * what that tab saved.
 */
function demoteJournal(name: string, refused: number): void {
  const due = Number(readLocal(journalRevisionKey(name)))
  if (due <= refused || readLocal(journalKey(name)) !== journaled) return
  try {
    localStorage.setItem(journalRevisionKey(name), String(refused))
  } catch {
    /* nothing we can do */
  }
}

const asideKey = (key: string) => `${key}:unreadable:${Date.now()}`

/** Renames a localStorage entry. The copy comes first: without room for it, nothing moves. */
function setLocalAside(key: string, text: string): void {
  localStorage.setItem(asideKey(key), text)
  localStorage.removeItem(key)
}

/** What a page closed mid-write left, if it can still be used. */
function usableJournal(name: string): string | null {
  const journal = readJournal(name)
  if (journal === null || isReadable(journal)) return journal
  try {
    setLocalAside(journalKey(name), journal)
  } catch {
    /* it stays where it is until a later save takes its place */
  }
  return null
}

/** Another tab may save between a read and the write that follows: how often to start again. */
const ATTEMPTS = 5

/** Reads the saved state and, on the first read, puts back what was left in localStorage. */
async function load(name: string): Promise<string | null> {
  let stored: string | null = null
  for (let i = 0; i < ATTEMPTS; i++) {
    stored = await read(name)
    if (stored !== null && !isReadable(stored)) return refuse()
    if (ready) return stored

    // The last change of a page closed mid-write is newer than anything here.
    const journal = usableJournal(name)
    const base = journal ?? stored
    const found = readLocal(name)
    // Damaged, and all there is. Next to a good state it is just left alone.
    if (found !== null && !isReadable(found) && base === null) return refuse()
    const copy = found !== null && isReadable(found) ? found : null
    if (journal === null && copy === null) {
      if (readJournal(name) === null) dropJournal(name)
      return stored
    }

    const whole = copy === null ? base : base === null ? copy : addSnapshot(base, copy)
    if (whole === null || !(await write(name, whole))) continue
    settleJournal(name, journal ?? whole)
    try {
      // Unless a page without IndexedDB has saved there since.
      if (copy !== null && readLocal(name) === copy) localStorage.removeItem(name)
    } catch {
      /* moved anyway; adding it again changes nothing */
    }
    return whole
  }
  // Still being saved elsewhere: what is left in localStorage waits for the next load.
  return stored
}

function refuse(): never {
  refuseSaved()
  throw new Error('The saved state cannot be read')
}

/**
 * Puts the state that cannot be read under a name of its own, so that the app
 * can start over, and returns it. The next read finds nothing saved.
 */
export async function setAside(name: string): Promise<string | null> {
  let value: unknown
  if (mode === 'idb') {
    await run('readwrite', (store) => {
      const state = store.get(name)
      state.addEventListener('success', () => {
        value = state.result
        if (typeof value !== 'string') return
        store.put(value, asideKey(name))
        store.delete(name)
      })
    })
  }
  if (typeof value === 'string') return value
  const text = readLocal(name)
  if (text !== null) setLocalAside(name, text)
  return text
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
      const text = readLocal(name)
      if (text !== null && !isReadable(text)) return refuse()
      ready = true
      setUnreadable(false)
      return text
    }
    try {
      // Read again after another tab saved: let this page's own writes settle.
      await queue
      const state = await load(name)
      if (!ready) setFailed(false)
      ready = true
      setUnreadable(false)
      return state
    } catch (error) {
      // The store stays on what it has in memory and writes nothing, rather
      // than replacing data it could not see. That must not be silent.
      if (!unreadable) setFailed(true)
      throw error
    }
  },

  setItem(name, value) {
    if (!ready) return
    if (mode === 'local') {
      try {
        localStorage.setItem(name, value)
        setFailed(false)
        lastWrite = Promise.resolve('saved')
      } catch {
        setFailed(true)
        lastWrite = Promise.resolve('failed')
      }
      return
    }
    // Same as what is saved (a tick, a dismissed alert): nothing to write, and
    // nothing to tell the other tabs.
    if (value === saved && inFlight === null) {
      lastWrite = Promise.resolve('saved')
      return
    }
    const snapshot = { name, value, revision: (inFlight?.revision ?? revision) + 1 }
    inFlight = snapshot
    lastWrite = queue
      .then(() => write(name, value))
      .then(
        (written) => {
          if (written) settleJournal(name, value)
          else demoteJournal(name, snapshot.revision)
          if (inFlight === snapshot) inFlight = null
          setFailed(false)
          if (!written) notifyOutside()
          return written ? 'saved' : 'outdated'
        },
        () => {
          setFailed(true)
          return 'failed'
        },
      )
    queue = lastWrite.then(() => undefined)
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
  unreadable = false
  queue = Promise.resolve()
  lastWrite = Promise.resolve('saved')
  inFlight = null
  journaled = null
  revision = 0
  saved = null
}
