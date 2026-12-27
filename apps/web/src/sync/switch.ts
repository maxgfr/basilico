/**
 * Whether the sessions and tasks are also kept on a storage of the user's own.
 *
 * Everything else about it (`sync.ts`, and localkeep behind it) runs once it is
 * set up, or when its panel is opened. While it is off, basilico starts and
 * works as if none of it existed.
 */
import { syncSwitch } from 'localkeep/switch'
import { useApp } from '../store/app'

export const sync = syncSwitch('basilico', () => import('./sync'))

let used = false

/** Whether it was set up at some change of this page: what the page holds may come from elsewhere. */
export const wasSetUp = (): boolean => used || sync.isSetUp()

let quiet = false

/** Runs `change`, which comes from the storage: it is not to be sent back there. */
export function quietly(change: () => void): void {
  quiet = true
  try {
    change()
  } finally {
    quiet = false
  }
}

/** To call once, when the app starts. Returns what stops it. */
export function startSync(): () => void {
  const stop = useApp.subscribe((state, before) => {
    if (
      state.tasks === before.tasks &&
      state.sessions === before.sessions &&
      state.settings === before.settings
    ) {
      return
    }
    used = wasSetUp()
    // The saved state being read is no change of anybody's.
    if (!quiet && before.hydrated) sync.changed()
  })
  // What fails here is said by the panel, and tried again at the next change.
  if (sync.isSetUp()) sync.load().catch(() => undefined)
  return stop
}
