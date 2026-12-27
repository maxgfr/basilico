/**
 * Whether the sessions and tasks are also kept on a storage of the user's own.
 *
 * Everything else about it (`sync.ts`, and localkeep behind it) is loaded once it
 * is set up, or when its panel is opened. While it is off, basilico starts and
 * works as if none of it existed.
 */
import { syncSwitch } from 'localkeep/switch'
import { useApp } from '../store/app'

export const sync = syncSwitch('basilico', () => import('./sync'))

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

/** To call once, when the app starts. */
export function startSync(): void {
  useApp.subscribe((state, before) => {
    // The saved state being read is no change of anybody's.
    if (quiet || !before.hydrated) return
    if (
      state.tasks !== before.tasks ||
      state.sessions !== before.sessions ||
      state.settings !== before.settings
    ) {
      sync.changed()
    }
  })
  // What fails here is said by the panel, and tried again at the next change.
  if (sync.isSetUp()) sync.load().catch(() => undefined)
}
