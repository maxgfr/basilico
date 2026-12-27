/**
 * The sessions and tasks on a storage that belongs to the user (GitHub, GitLab,
 * Codeberg, S3, WebDAV or a folder), with localkeep, which encrypts them end to
 * end.
 *
 * It goes through the store of this page, as every other change does: what the
 * page holds is what is saved, but for the time a write takes.
 */
import { dayKey, type SessionRecord } from '@basilico/core'
import { createKeep, KeepError, type Adapter } from 'localkeep'
import {
  isCurrent,
  landed,
  storageFailed,
  storageIsFallback,
  storageUnreadable,
  subscribeStorage,
} from '../platform/storage'
import { STORAGE_KEY, useApp } from '../store/app'
import { mergeRecord } from './merge'
import {
  ORDER,
  isKnown,
  isReadable,
  isSession,
  isTask,
  isWhole,
  labelOf,
  same,
  toRecords,
  withDefaults,
  withRecords,
  type Records,
} from './records'
import { quietly } from './switch'

export { mountPanel } from 'localkeep/panel'

/** Records of this device that make no sense: neither sent, nor taken for deleted. */
let damaged: ReadonlySet<string> = new Set()
export const countDamaged = (): number => damaged.size

/** What came and this version cannot show. For one sync: the next may bring what it can. */
const refused = new Set<string>()

const isLeftAlone = (key: string): boolean =>
  damaged.has(key) ||
  refused.has(key) ||
  // An order without them would take their place from them.
  (key === ORDER && [...refused, ...damaged].some(isTask))

const today = () => dayKey(Date.now())

/** Resolves once the saved state is on this page, and rejects when it cannot be. */
function hydrated(): Promise<void> {
  return new Promise((resolve, reject) => {
    const stops: (() => void)[] = []
    const check = () => {
      const isIn = useApp.persist.hasHydrated()
      if (!isIn && !storageFailed() && !storageUnreadable()) return
      for (const stop of stops) stop()
      if (isIn) resolve()
      else reject(new KeepError('data', 'the saved state cannot be read'))
    }
    stops.push(useApp.persist.onFinishHydration(check), subscribeStorage(check))
    check()
  })
}

/** Another tab may save while this one reads what it saved: how often to start again. */
const ATTEMPTS = 5

/** Resolves once this page holds what is saved, another tab's last change included. */
async function settled(): Promise<void> {
  for (let i = 0; i < ATTEMPTS; i++) {
    await hydrated()
    if (storageIsFallback()) {
      throw new KeepError('data', 'the database of basilico does not open: reload the page')
    }
    // Only this page has its last change. Sent as it is, it would be undone by a reload.
    if (storageFailed()) {
      useApp.setState({})
      if ((await landed()) === 'failed') throw new KeepError('local-full')
    }
    if (await isCurrent(STORAGE_KEY)) return
    await useApp.persist.rehydrate()
  }
  throw new KeepError('conflict')
}

export const adapter: Adapter = {
  app: 'basilico',
  schema: 1,
  // Compared and changed at once in the store, whose writes give way to another tab's.
  atomic: true,
  owns: (key) => (isLeftAlone(key) ? undefined : isKnown(key)),
  skip: isLeftAlone,
  label: labelOf,
  merge: mergeRecord,

  async read() {
    await settled()
    if (!isWhole(useApp.getState())) {
      throw new KeepError('data', 'a session or a task has no identifier of its own')
    }
    const records = toRecords(useApp.getState(), today())
    damaged = new Set(
      [...records].filter(([key, value]) => !isReadable(key, value)).map(([k]) => k),
    )
    return records
  },

  async apply({ put, remove, expected, signal, wrote }) {
    await settled()
    if (signal?.aborted) throw new KeepError('stopped')

    // Nothing is awaited from here until the store has it.
    const state = useApp.getState()
    const day = today()
    const now = toRecords(state, day)
    if ([...put.keys(), ...remove].some((key) => !same(now.get(key), expected.get(key))))
      return false

    const wanted = new Map(now)
    const taken: Records = new Map()
    for (const key of remove) wanted.delete(key)
    for (const [key, value] of put) {
      if (!isReadable(key, value)) refused.add(key)
      else taken.set(key, isSession(key) ? withDefaults(value as SessionRecord) : value)
    }
    for (const [key, value] of taken) wanted.set(key, value)

    const next = withRecords(state, { put: taken, remove }, day)
    const made = toRecords(next, day)
    quietly(() => state.takeSynced(next))

    const outcome = await landed()
    if (outcome === 'outdated') return false
    if (outcome === 'failed') throw new KeepError('local-full')

    const isAsGiven = [...new Set([...wanted.keys(), ...made.keys()])].every(
      (key) => isLeftAlone(key) || same(made.get(key), wanted.get(key)),
    )
    if (isAsGiven) return true
    // A count raised, a task without a place: the storage gets it back as it is here.
    wrote?.()
    return false
  },
}

export const keep = createKeep({ adapter })

keep.subscribe(({ syncing }) => {
  if (!syncing) refused.clear()
})
