import { create } from 'zustand'
import { createJSONStorage, persist, type PersistStorage } from 'zustand/middleware'
import {
  appStorage,
  landed,
  refuseSaved,
  setAside,
  storageUnreadable,
  subscribeOutside,
} from '../platform/storage'
import { replay, SNAPSHOT_VERSION } from './snapshot'
import { same, takeBack, type Kept } from '../sync/records'
import {
  addInterruption,
  advance,
  annotateSession,
  appendSession,
  applySettings,
  createBackup,
  createTask,
  createTimerState,
  creditPomodoro,
  defaultSettings,
  finish,
  isCountedFocus,
  isRunOpen,
  lastSession,
  pause,
  parseSettings,
  carryOver,
  dayKey,
  normalizeTask,
  parseTaskInput,
  planTask as planTaskCore,
  removeTask as removeTaskCore,
  reorderTasks,
  resume,
  reset as resetCore,
  setTaskStatus,
  startPhase,
  updateTask as updateTaskCore,
  type Backup,
  type InterruptionKind,
  type SessionAnnotation,
  type SessionRecord,
  type Settings,
  type Task,
  type TaskStatus,
  type TimerEvent,
  type TimerState,
} from '@basilico/core'

/**
 * The old address, `maxgfr.github.io`, is shared by every Pages project on the
 * account: each key is prefixed so it cannot collide with another one. The state
 * itself is kept in IndexedDB (see platform/storage), under this name.
 */
export const STORAGE_KEY = 'basilico:v1:app'

export type EndedSession = { record: SessionRecord; lateByMs: number }

/**
 * Resets recorded by day, so the count rolls over at midnight like every other
 * "today" figure. A reset writes nothing to the log — that is deliberate, and
 * it is why this has to be carried separately.
 */
export type ResetTally = { day: string; count: number }

type AppState = {
  settings: Settings
  timer: TimerState
  sessions: SessionRecord[]
  tasks: Task[]
  activeTaskId: string | null
  /** Last closed session, for the catch-up banner. */
  lastEnded: EndedSession | null
  /**
   * Start of the current run — one contiguous stretch at the desk, which is
   * what people mean by "this session" and which the flat log cannot express.
   * `null` until the first start. See `isRunOpen` for what closes it.
   */
  runStartedAt: number | null
  /** Resets in the current run, and today. Neither is derivable from the log. */
  resetsInRun: number
  resetsToday: ResetTally
  /** Queue of side effects (sound, notification) drained by the runtime. */
  pending: TimerEvent[]
  hydrated: boolean
  /** The local day last seen, so that what shows "today" is drawn again when it changes. */
  today: string
  /** What an import or an erase replaced, kept in memory so it can be undone. */
  replaced: SavedState | null
  /** What it was replaced with: tells what changed since. */
  replacedBy: SavedState | null
  /**
   * The timer behaviour the phase that started then keeps until it ends, when a
   * sync brings another one: stopped dead in the middle of its overtime, a focus
   * would lose what was worked past zero.
   */
  held: { startedAt: number; mode: Settings['mode'] } | null

  tick: (now: number) => void
  toggle: (now: number) => void
  startNow: (now: number) => void
  setIntention: (intention: string | null) => void
  resetPhase: (now: number) => void
  skipPhase: (now: number) => void
  donePhase: (now: number) => void
  voidPhase: (now: number) => void
  interrupt: (kind: InterruptionKind) => void
  dismissEnded: () => void
  drainEvents: () => TimerEvent[]

  updateSettings: (patch: Partial<Settings>) => void
  addTask: (raw: string, estimatedPomodoros: number, now: number) => void
  planTask: (id: string, day: string | null) => void
  annotateLast: (patch: SessionAnnotation) => void
  /** `deleted`: the session, to put it back when it is no longer there. */
  annotate: (id: string, patch: SessionAnnotation, deleted?: SessionRecord) => void
  editTask: (id: string, patch: Partial<Task>) => void
  /** Puts back a task that was deleted on another device while it was being edited here. */
  restoreTask: (task: Task) => void
  setStatus: (id: string, status: TaskStatus, now: number) => void
  dropTask: (id: string) => void
  /** Puts a task in the place of its neighbour in the list it is shown in. */
  moveTask: (id: string, neighbourId: string) => void
  setActiveTask: (id: string | null) => void

  exportBackup: (now: number) => Backup
  replaceAll: (backup: Backup) => void
  clearEverything: () => void
  /** `keepSince`: what came after the import or the erase stays, from here or from a sync. */
  undoReplace: (keepSince?: boolean) => void
  /** Takes what a sync brings. The phase under way goes on as it is. */
  takeSynced: (next: Kept) => void
}

/**
 * What is saved. `pending` and `hydrated` are ephemeral: persisting them would
 * replay a sound on reload and lie about the hydration state.
 *
 * `lastEnded`, on the other hand, is persisted on purpose: it is the "your
 * session ended X ago" message. Without it, someone who closes the tab mid-focus
 * and comes back later would never see the very information the catch-up exists
 * for.
 */
const savedState = (state: AppState): SavedState => ({
  settings: state.settings,
  timer: state.timer,
  sessions: state.sessions,
  tasks: state.tasks,
  activeTaskId: state.activeTaskId,
  lastEnded: state.lastEnded,
  // Closing the tab in the middle of a run must not wipe its count.
  runStartedAt: state.runStartedAt,
  resetsInRun: state.resetsInRun,
  resetsToday: state.resetsToday,
  // Reloaded, or in another tab, the phase still goes on as it started. Saved for
  // that time only: an earlier version does without.
  ...(isHeld(state) ? { held: state.held } : {}),
})

const isHeld = ({ held, timer }: Pick<AppState, 'held' | 'timer'>): boolean =>
  !!held && timer.status !== 'idle' && held.startedAt === timer.startedAt

export type SavedState = { held?: AppState['held'] } & Pick<
  AppState,
  | 'settings'
  | 'timer'
  | 'sessions'
  | 'tasks'
  | 'activeTaskId'
  | 'lastEnded'
  | 'runStartedAt'
  | 'resetsInRun'
  | 'resetsToday'
>

const uid = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

/** What was last saved or read here: what this page has changed since is told from it. */
let agreed: SavedState | null = null

const json = createJSONStorage<SavedState>(() => appStorage)!
const storage: PersistStorage<SavedState> = {
  ...json,
  setItem(name, value) {
    const written = json.setItem(name, value)
    void landed().then((outcome) => {
      if (outcome === 'saved') agreed = value.state
    })
    return written
  },
}

/**
 * `theirs`, which another tab has saved, with what was changed on this page
 * (`mine`) since `base`: it had not heard of that tab yet, and could not save.
 * `imported`: the sessions an import put here, which this page did not time.
 */
function redo(
  base: SavedState,
  mine: SavedState,
  theirs: SavedState,
  imported: readonly SessionRecord[] = [],
): SavedState {
  if (same(base, mine)) return theirs
  // One timer runs in every tab: a phase that ended here has ended there too.
  const isTheirs = !same(base.timer, theirs.timer)
  const known = new Set([...base.sessions, ...imported].map(({ id }) => id))
  const since = isTheirs ? (base.timer.startedAt ?? Infinity) : Infinity
  const twice = mine.sessions.filter(({ id, startedAt }) => startedAt >= since && !known.has(id))
  const creditsOf = (taskId: string) =>
    twice.filter((session) => session.taskId === taskId && isCountedFocus(session)).length
  const made = {
    ...mine,
    sessions: mine.sessions.filter((session) => !twice.includes(session)),
    tasks: mine.tasks.map((task) => ({
      ...task,
      completedPomodoros: Math.max(0, task.completedPomodoros - creditsOf(task.id)),
    })),
  }
  const kept = takeBack(made, base, theirs, dayKey(Date.now()))
  const { activeTaskId } = base.activeTaskId === theirs.activeTaskId ? mine : theirs
  const own = isTheirs ? theirs : mine
  return {
    ...own,
    ...kept,
    timer: applySettings(own.timer, kept.settings),
    activeTaskId: kept.tasks.some(({ id }) => id === activeTaskId) ? activeTaskId : null,
  }
}

/**
 * What `held` is to be once the settings say `mode`: the phase under way keeps the
 * behaviour it started with.
 */
function holding(
  { timer, settings, held }: Pick<SavedState, 'timer' | 'settings' | 'held'>,
  mode: Settings['mode'],
): AppState['held'] {
  const { startedAt } = timer
  const own = held?.startedAt === startedAt ? (held ?? null) : null
  if (timer.status === 'idle' || startedAt === null || mode === settings.mode) return own
  return own ?? { startedAt, mode: settings.mode }
}

/** The same but for the planned duration, which an idle timer takes from the settings. */
const isSamePhase = (a: TimerState, b: TimerState): boolean =>
  same({ ...a, plannedMs: 0 }, { ...b, plannedMs: 0 })

/** Whether the saved state has been read: until then, this page only has the defaults. */
let loaded = false

/** A saved state that parses but makes no sense must not be replaced by the next change. */
function refusing<T>(build: () => T): T {
  try {
    return build()
  } catch (error) {
    refuseSaved()
    throw error
  }
}

export const useApp = create<AppState>()(
  persist(
    (set, get) => {
      const ctx = (now: number) => {
        const { settings, tasks, activeTaskId, timer, held } = get()
        const mode =
          timer.mode === 'focus' && held?.startedAt === timer.startedAt ? held?.mode : null
        return {
          now,
          settings: mode ? { ...settings, mode } : settings,
          uid,
          task: tasks.find((t) => t.id === activeTaskId) ?? null,
        }
      }

      /** Swapped rather than dropped: an undo pressed by mistake is undone too. */
      const replace = (next: Partial<SavedState>) => {
        const replaced = savedState(get())
        set({ ...next, replaced, replacedBy: { ...replaced, ...next } })
      }

      /** Applies the core's events: log, counters, side-effect queue. */
      const commit = (result: { state: TimerState; events: TimerEvent[] }) => {
        if (result.events.length === 0) {
          set({ timer: result.state })
          return
        }

        const state = get()
        let sessions = state.sessions
        let tasks = state.tasks
        let lastEnded = state.lastEnded

        for (const event of result.events) {
          if (event.type !== 'session-ended') continue
          sessions = appendSession(sessions, event.record)
          if (event.record.mode === 'focus' && event.record.outcome === 'completed') {
            tasks = creditPomodoro(tasks, event.record.taskId)
          }
          lastEnded = { record: event.record, lateByMs: event.lateByMs }
        }

        set({
          timer: result.state,
          sessions,
          tasks,
          lastEnded,
          pending: [...state.pending, ...result.events],
        })
      }

      return {
        settings: defaultSettings,
        timer: createTimerState(defaultSettings),
        sessions: [],
        tasks: [],
        activeTaskId: null,
        lastEnded: null,
        runStartedAt: null,
        resetsInRun: 0,
        resetsToday: { day: '', count: 0 },
        pending: [],
        hydrated: false,
        today: dayKey(Date.now()),
        replaced: null,
        replacedBy: null,
        held: null,

        tick: (now) => {
          const { timer, tasks } = get()
          // A page left open over midnight: without this, yesterday's plan
          // drops out of today's list until the next reload.
          const today = dayKey(now)
          const rolled = carryOver(tasks, today)
          if (rolled.some((task, i) => task !== tasks[i])) set({ tasks: rolled, today })
          else if (today !== get().today) set({ today })

          const result = advance(timer, ctx(now))
          if (result.state !== timer) commit(result)
        },

        startNow: (now) => {
          const state = get()
          const task = state.tasks.find((t) => t.id === state.activeTaskId) ?? null
          // Starting is the only moment a run can begin, and the only place
          // that needs to ask whether the previous one is still going.
          const open = isRunOpen({
            runStartedAt: state.runStartedAt,
            idle: true,
            lastEndedAt: lastSession(state.sessions)?.endedAt ?? null,
            now,
          })
          set({
            runStartedAt: open ? state.runStartedAt : now,
            resetsInRun: open ? state.resetsInRun : 0,
            // The tag travels with the session so the per-tag stats can exist at
            // all: reading it back from the task later would rewrite history
            // whenever a task is retagged.
            timer: startPhase(state.timer, ctx(now), {
              taskId: state.activeTaskId,
              tag: task?.tag ?? null,
            }),
            lastEnded: null,
            pending: [...state.pending, { type: 'phase-started', mode: state.timer.mode }],
          })
        },

        toggle: (now) => {
          const { timer, startNow } = get()
          if (timer.status === 'idle') return startNow(now)
          if (timer.status === 'paused') return set({ timer: resume(timer, ctx(now)) })
          // Past the deadline the button reads "Stop", and it has to actually
          // stop: pausing an overtime session leaves it open with no way to
          // close it as done, which is the state flowtime lives in permanently.
          if (timer.status === 'overtime') return commit(finish(timer, ctx(now), 'completed'))
          set({ timer: pause(timer, ctx(now)) })
        },

        /**
         * Reset records nothing in the log — that is the whole point of it —
         * so the only way to report "you bailed out three times this
         * afternoon" is to count it here. It does **not** close the run: a
         * count of the resets in a run a reset had just ended would always
         * read zero.
         */
        resetPhase: (now) => {
          const state = get()
          const day = dayKey(now)
          set({
            timer: resetCore(state.timer, ctx(now)),
            lastEnded: null,
            resetsInRun: state.resetsInRun + 1,
            resetsToday:
              state.resetsToday.day === day
                ? { day, count: state.resetsToday.count + 1 }
                : { day, count: 1 },
          })
        },
        skipPhase: (now) => commit(finish(get().timer, ctx(now), 'skipped')),
        donePhase: (now) => commit(finish(get().timer, ctx(now), 'completed')),
        voidPhase: (now) => commit(finish(get().timer, ctx(now), 'voided')),

        interrupt: (kind) => set({ timer: addInterruption(get().timer, kind) }),
        setIntention: (intention) => set({ timer: { ...get().timer, intention } }),
        dismissEnded: () => set({ lastEnded: null }),
        drainEvents: () => {
          const { pending } = get()
          if (pending.length > 0) set({ pending: [] })
          return pending
        },

        updateSettings: (patch) => {
          const settings = { ...get().settings, ...patch }
          // New durations only apply while idle: we never stretch a phase that
          // is already running out from under the user.
          const held = settings.mode === get().settings.mode ? get().held : null
          set({ settings, timer: applySettings(get().timer, settings), held })
        },

        addTask: (raw, estimatedPomodoros, now) => {
          const { activeTaskId } = get()
          // The first thing done after the machine slept through midnight: the
          // new task must not make yesterday's leftovers disappear.
          const tasks = carryOver(get().tasks, dayKey(now))
          const { title, tag } = parseTaskInput(raw)
          if (title === '') return
          const task = createTask(tasks, { title, tag, estimatedPomodoros }, now, uid())
          set({
            tasks: [...tasks, task],
            activeTaskId: activeTaskId ?? task.id,
          })
        },

        planTask: (id, day) => {
          let { tasks } = get()
          // The backlog only holds open tasks: a done one sent there as it is
          // would be in no list at all.
          if (day === null && tasks.find((t) => t.id === id)?.status === 'done') {
            tasks = setTaskStatus(tasks, id, 'active', 0)
          }
          set({ tasks: planTaskCore(tasks, id, day) })
        },

        /**
         * Annotates the session that just ended. The only write the append-only
         * log accepts, and it never touches durations or outcome.
         */
        annotateLast: (patch) => {
          const { lastEnded, sessions } = get()
          if (!lastEnded) return
          const { record } = lastEnded
          // Deleted on another device, it is put back by what is said of it here.
          const log = sessions.some((s) => s.id === record.id)
            ? sessions
            : appendSession(sessions, record)
          set({
            sessions: annotateSession(log, record.id, patch),
            lastEnded: { ...lastEnded, record: { ...record, ...patch } },
          })
        },

        annotate: (id, patch, deleted) => {
          if (get().lastEnded?.record.id === id) return get().annotateLast(patch)
          let { sessions } = get()
          if (deleted && !sessions.some((s) => s.id === id)) {
            const next = sessions.findIndex((s) => s.endedAt > deleted.endedAt)
            sessions = sessions.toSpliced(next === -1 ? sessions.length : next, 0, deleted)
          }
          set({ sessions: annotateSession(sessions, id, patch) })
        },

        editTask: (id, patch) => set({ tasks: updateTaskCore(get().tasks, id, patch) }),
        restoreTask: (task) => {
          const { tasks } = get()
          if (tasks.some((t) => t.id === task.id)) return
          set({ tasks: carryOver([...tasks, task], dayKey(Date.now())) })
        },

        setStatus: (id, status, now) => {
          let tasks = setTaskStatus(get().tasks, id, status, now)
          // Ticked off straight from the backlog: it was done today, and without
          // a day it would leave every list, with no way to reopen it.
          if (status === 'done' && tasks.find((t) => t.id === id)?.plannedFor === null) {
            tasks = planTaskCore(tasks, id, dayKey(now))
          }
          const activeTaskId =
            status === 'active' || get().activeTaskId !== id ? get().activeTaskId : null
          set({ tasks, activeTaskId })
        },

        dropTask: (id) =>
          set({
            tasks: removeTaskCore(get().tasks, id),
            activeTaskId: get().activeTaskId === id ? null : get().activeTaskId,
          }),

        // The order is shared by every list, so a position within one of them
        // says nothing: the place to take is the neighbour's.
        moveTask: (id, neighbourId) => {
          const { tasks } = get()
          const to = tasks
            .toSorted((a, b) => a.order - b.order)
            .findIndex((t) => t.id === neighbourId)
          if (to !== -1) set({ tasks: reorderTasks(tasks, id, to) })
        },
        setActiveTask: (id) => set({ activeTaskId: id }),

        exportBackup: (now) => {
          const { settings, sessions, tasks } = get()
          return createBackup(settings, sessions, tasks, now)
        },

        replaceAll: (backup) =>
          replace({
            settings: backup.settings,
            sessions: backup.sessions,
            tasks: backup.tasks,
            timer: createTimerState(backup.settings),
            activeTaskId: null,
            lastEnded: null,
            runStartedAt: null,
            resetsInRun: 0,
            resetsToday: { day: '', count: 0 },
          }),

        clearEverything: () =>
          replace({
            sessions: [],
            tasks: [],
            activeTaskId: null,
            lastEnded: null,
            timer: createTimerState(get().settings),
            runStartedAt: null,
            resetsInRun: 0,
            resetsToday: { day: '', count: 0 },
          }),

        undoReplace: (keepSince = false) => {
          const { replaced, replacedBy } = get()
          if (!replaced) return
          if (keepSince && replacedBy) {
            const now = savedState(get())
            const kept = takeBack(replaced, replacedBy, now, dayKey(Date.now()))
            // A phase started since goes on.
            const own = isSamePhase(now.timer, replacedBy.timer) ? replaced : now
            replace({
              ...own,
              ...kept,
              timer: same(kept.settings.durations, own.settings.durations)
                ? own.timer
                : applySettings(own.timer, kept.settings),
              held: holding(own, kept.settings.mode),
            })
          } else replace(replaced)
          get().tick(Date.now())
        },

        takeSynced: ({ settings, sessions, tasks }) => {
          const { timer, lastEnded, activeTaskId, ...state } = get()
          const record = sessions.find((s) => s.id === lastEnded?.record.id)
          const active = tasks.find((t) => t.id === activeTaskId)
          const wasActive = state.tasks.find((t) => t.id === activeTaskId)?.status === 'active'
          set({
            settings,
            sessions,
            tasks,
            timer: same(settings.durations, state.settings.durations)
              ? timer
              : applySettings(timer, settings),
            held: holding({ ...state, timer }, settings.mode),
            // Finished, archived or deleted elsewhere: as when it is done here.
            activeTaskId: active && (active.status === 'active' || !wasActive) ? active.id : null,
            lastEnded: lastEnded && record ? { ...lastEnded, record } : lastEnded,
          })
          // Not this page's own: when another tab saves first, it is asked for again.
          agreed = savedState(get())
        },
      }
    },
    {
      name: STORAGE_KEY,
      version: SNAPSHOT_VERSION,
      storage,
      partialize: savedState,
      merge: (persisted, current) =>
        refusing(() => {
          const stored = (persisted ?? {}) as Partial<SavedState>
          // The page shows up without waiting forever for the saved state. What was
          // done on it meanwhile is added to that state, not lost to it.
          const saved = loaded ? stored : replay(stored, savedState(current))
          const settings = parseSettings(saved.settings)
          const theirs: SavedState = {
            activeTaskId: saved.activeTaskId ?? null,
            lastEnded: saved.lastEnded ?? null,
            settings,
            timer: saved.timer ?? createTimerState(settings),
            sessions: saved.sessions ?? [],
            // Normalised then rolled forward on load: a task planned for a past day
            // is a leftover, and left dated it would silently drop out of today.
            tasks: carryOver((saved.tasks ?? []).map(normalizeTask), dayKey(Date.now())),
            // Written by a version that did not have them, or by a corrupted
            // save: the defaults are the honest answer, not a crash.
            runStartedAt: saved.runStartedAt ?? null,
            resetsInRun: saved.resetsInRun ?? 0,
            resetsToday:
              typeof saved.resetsToday?.day === 'string' &&
              typeof saved.resetsToday.count === 'number'
                ? saved.resetsToday
                : { day: '', count: 0 },
            ...(saved.held ? { held: saved.held } : {}),
          }
          const base = loaded ? agreed : null
          agreed = theirs
          const state = base
            ? redo(base, savedState(current), theirs, current.replacedBy?.sessions)
            : theirs
          return { ...current, ...state, held: state.held ?? null, pending: [] }
        }),
      // Called on failure too (without a state): the interface must still
      // appear, on the defaults, and storage writes stay off until a read works.
      onRehydrateStorage: () => (state) => {
        if (state) loaded = true
        // What this page holds is then all there is: starting over keeps it.
        else if (storageUnreadable()) loaded = false
        state?.tick(Date.now())
        useApp.setState({ hydrated: true })
      },
    },
  ),
)

/**
 * The way out when the saved state cannot be read. It moves aside, under a name
 * nothing writes to, and the app saves again from what is on screen. Returns
 * what was moved, for the person to keep.
 */
export async function startOver(): Promise<string | null> {
  const text = await setAside(STORAGE_KEY)
  await useApp.persist.rehydrate()
  return text
}

// Another tab saved: take its state before touching anything, or the next click
// here would write this tab's older copy over it.
subscribeOutside(() => void useApp.persist.rehydrate())
