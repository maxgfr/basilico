import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from './App'
import { STORAGE_KEY, useApp } from './store/app'
import { storageIsFallback } from './platform/storage'
import { startSync, sync } from './sync/switch'
import {
  createBackup,
  createTimerState,
  dayKey,
  defaultSettings,
  type SessionRecord,
  type Task,
} from '@basilico/core'

/** Resets the store and storage: tests must not contaminate each other. */
function resetApp() {
  localStorage.clear()
  useApp.setState({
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
    replaced: null,
    replacedBy: null,
    held: null,
  })
}

const taskNamed = (title: string, order: number, patch: Partial<Task> = {}): Task => ({
  id: title,
  title,
  notes: null,
  tag: null,
  estimatedPomodoros: 1,
  completedPomodoros: 0,
  status: 'active',
  order,
  createdAt: 0,
  completedAt: null,
  plannedFor: dayKey(Date.now()),
  ...patch,
})

beforeEach(resetApp)
afterEach(() => {
  window.location.hash = ''
})

describe('main screen', () => {
  it('shows the timer ready to start', () => {
    render(<App />)
    expect(screen.getByRole('timer')).toHaveTextContent('25:00')
    expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument()
  })

  it('says how long ago a session ended, also when the page is opened again later', () => {
    // Noticed twelve minutes late, three hours ago, and saved with the rest.
    const endedAt = Date.now() - 3 * 3_600_000
    const record: SessionRecord = {
      id: 'missed',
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
    }
    useApp.setState({ sessions: [record], lastEnded: { record, lateByMs: 12 * 60_000 } })
    render(<App />)
    expect(screen.getByText('3 hours ago')).toBeInTheDocument()
  })

  it('starts then pauses', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: 'Start' }))
    expect(useApp.getState().timer.status).toBe('running')
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Pause' }))
    expect(useApp.getState().timer.status).toBe('paused')
  })

  it('adds a task, makes it active and attributes the session to it', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.type(screen.getByLabelText('Task title'), 'Write the core')
    await user.click(screen.getByRole('button', { name: 'Add' }))

    const tasks = useApp.getState().tasks
    expect(tasks).toHaveLength(1)
    expect(useApp.getState().activeTaskId).toBe(tasks[0]?.id)

    await user.click(screen.getByRole('button', { name: 'Start' }))
    expect(useApp.getState().timer.taskId).toBe(tasks[0]?.id)
  })

  it('still says what a running focus counts for, once that task is finished', async () => {
    const user = userEvent.setup()
    useApp.setState({ tasks: [taskNamed('Report', 0)], activeTaskId: 'Report' })
    render(<App />)
    await user.click(screen.getByRole('button', { name: 'Start' }))
    act(() => useApp.getState().setStatus('Report', 'done', Date.now()))
    expect(screen.queryByText(/No active task/)).not.toBeInTheDocument()
    expect(screen.getByText('Working on').nextSibling).toHaveTextContent('Report')
  })

  it('persists state under a project-prefixed key', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole('button', { name: 'Start' }))

    const raw = localStorage.getItem(STORAGE_KEY)
    expect(raw).not.toBeNull()
    const saved = JSON.parse(raw ?? '{}') as { state: { timer: { endsAt: number | null } } }
    // The absolute deadline is what gets persisted, never a "remaining time"
    // that would resurrect a stale timer on reload.
    expect(saved.state.timer.endsAt).toBeTypeOf('number')
    expect(JSON.stringify(saved)).not.toContain('remainingMs')
  })
})

describe('tasks', () => {
  it('pulls a #tag out of what you type and offers it back as a chip', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.type(screen.getByLabelText('Task title'), 'Write the core #basilico')
    await user.click(screen.getByRole('button', { name: 'Add' }))

    const task = useApp.getState().tasks[0]
    expect(task?.title).toBe('Write the core')
    expect(task?.tag).toBe('basilico')
    expect(screen.getByRole('button', { name: '#basilico' })).toBeInTheDocument()
  })

  it('edits title, tag and description in one form', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.type(screen.getByLabelText('Task title'), 'Old name')
    await user.click(screen.getByRole('button', { name: 'Add' }))

    await user.click(screen.getByRole('button', { name: 'Actions for Old name' }))
    await user.click(screen.getByRole('button', { name: 'Edit' }))

    const title = screen.getByLabelText('Title of Old name')
    await user.clear(title)
    await user.type(title, 'New name #work')
    await user.type(screen.getByLabelText('Description of Old name'), 'The parser, not the printer')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    const task = useApp.getState().tasks[0]
    expect(task?.title).toBe('New name')
    expect(task?.tag).toBe('work')
    expect(task?.notes).toBe('The parser, not the printer')
  })

  it('saves only what was changed, and keeps what another tab saved meanwhile', async () => {
    const user = userEvent.setup()
    useApp.setState({ tasks: [taskNamed('Shared', 0, { notes: 'Old notes', tag: 'old' })] })
    render(<App />)
    await user.click(screen.getByRole('button', { name: 'Actions for Shared' }))
    await user.click(screen.getByRole('button', { name: 'Edit' }))

    // The other tab saves while this form is open, and this one takes its state.
    const theirs = taskNamed('Shared by both', 0, { id: 'Shared', notes: 'New notes', tag: 'new' })
    act(() => useApp.setState({ tasks: [theirs] }))

    const estimate = screen.getByRole('spinbutton', { name: /^Estimated pomodoros for/ })
    await user.clear(estimate)
    await user.type(estimate, '4')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(useApp.getState().tasks).toEqual([{ ...theirs, estimatedPomodoros: 4 }])
  })

  it('keeps the form open when the task is moved or deleted elsewhere, and can put it back', async () => {
    const user = userEvent.setup()
    const task = taskNamed('Shared', 0, { notes: 'Old notes' })
    useApp.setState({ tasks: [task] })
    render(<App />)
    await user.click(screen.getByRole('button', { name: 'Actions for Shared' }))
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    await user.clear(screen.getByLabelText('Title of Shared'))
    await user.type(screen.getByLabelText('Title of Shared'), 'Half typed')

    // Finished on another device, then deleted there.
    act(() => useApp.setState({ tasks: [{ ...task, status: 'done', completedAt: 1 }] }))
    expect(screen.getByLabelText('Title of Shared')).toHaveValue('Half typed')
    expect(screen.queryByText(/deleted elsewhere/)).not.toBeInTheDocument()
    act(() => useApp.setState({ tasks: [] }))
    expect(screen.getByLabelText('Title of Shared')).toHaveValue('Half typed')
    expect(screen.getByRole('alert')).toHaveTextContent('deleted elsewhere')

    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(useApp.getState().tasks).toEqual([{ ...task, title: 'Half typed' }])
  })

  it('shows the description on the row once it has one', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.type(screen.getByLabelText('Task title'), 'Ship it')
    await user.click(screen.getByRole('button', { name: 'Add' }))

    await user.click(screen.getByRole('button', { name: 'Actions for Ship it' }))
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    await user.type(screen.getByLabelText('Description of Ship it'), 'Behind the flag first')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(screen.getByText('Behind the flag first')).toBeInTheDocument()
  })

  it('keeps an archived task reachable, and restores it to the backlog', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.type(screen.getByLabelText('Task title'), 'Someday')
    await user.click(screen.getByRole('button', { name: 'Add' }))

    await user.click(screen.getByRole('button', { name: 'Actions for Someday' }))
    await user.click(screen.getByRole('button', { name: 'Archive' }))

    // Archiving used to be a one-way trip out of the interface.
    expect(screen.getByText('1 archived')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Restore' }))
    const task = useApp.getState().tasks[0]
    expect(task?.status).toBe('active')
    // Back to the inventory, not to a day that has already gone by.
    expect(task?.plannedFor).toBeNull()
    expect(screen.getByRole('region', { name: 'Backlog' })).toBeInTheDocument()
  })

  it('asks twice before deleting a task', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.type(screen.getByLabelText('Task title'), 'Fragile')
    await user.click(screen.getByRole('button', { name: 'Add' }))

    await user.click(screen.getByRole('button', { name: 'Actions for Fragile' }))
    await user.click(screen.getByRole('button', { name: 'Delete' }))
    // One tap is not enough: this is the only row action nothing can undo.
    expect(useApp.getState().tasks).toHaveLength(1)

    await user.click(screen.getByRole('button', { name: 'Yes, delete it' }))
    expect(useApp.getState().tasks).toHaveLength(0)
  })

  it('carries the active task tag onto the session', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.type(screen.getByLabelText('Task title'), 'Tagged #work')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    await user.click(screen.getByRole('button', { name: 'Start' }))

    // Without this the per-tag stats could never fill up from real usage.
    expect(useApp.getState().timer.tag).toBe('work')
  })
})

describe('session notes', () => {
  it('records an intention before starting', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.type(screen.getByLabelText('Session intention'), 'Ship the parser')
    await user.click(screen.getByRole('button', { name: 'Start' }))

    expect(useApp.getState().timer.intention).toBe('Ship the parser')
  })

  it('annotates the session that just ended, without touching its durations', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: 'Start' }))
    await user.click(screen.getByRole('button', { name: 'Abandon this one' }))

    await user.click(screen.getByRole('radio', { name: '4 out of 5' }))
    await user.type(screen.getByLabelText('Session note'), 'Kept getting pinged')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    const logged = useApp.getState().sessions.at(-1)
    expect(logged?.rating).toBe(4)
    expect(logged?.note).toBe('Kept getting pinged')
    expect(logged?.outcome).toBe('voided')
  })

  it('offers the same note panel after a session ended with Done', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: 'Start' }))
    await user.click(screen.getByRole('button', { name: 'Done — count it' }))

    await user.click(screen.getByRole('radio', { name: '5 out of 5' }))

    const logged = useApp.getState().sessions.at(-1)
    expect(logged?.outcome).toBe('completed')
    expect(logged?.rating).toBe(5)
  })
})

describe('ending a session by hand', () => {
  it('counts the pomodoro and credits the active task', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.type(screen.getByLabelText('Task title'), 'Write the core')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    await user.click(screen.getByRole('button', { name: 'Write the core' }))

    await user.click(screen.getByRole('button', { name: 'Start' }))
    await user.click(screen.getByRole('button', { name: 'Done — count it' }))

    const state = useApp.getState()
    expect(state.sessions.at(-1)?.outcome).toBe('completed')
    expect(state.timer.focusSinceLongBreak).toBe(1)
    expect(state.tasks.at(0)?.completedPomodoros).toBe(1)
  })

  it('credits the task picked during the break, not the one before it', async () => {
    const user = userEvent.setup()
    useApp.setState({
      tasks: [taskNamed('First', 0), taskNamed('Second', 1, { tag: 'two' })],
      activeTaskId: 'First',
    })
    render(<App />)

    await user.click(screen.getByRole('button', { name: 'Start' }))
    await user.click(screen.getByRole('button', { name: 'Done — count it' }))
    await user.click(screen.getByRole('button', { name: 'Second' }))
    await user.click(screen.getByRole('button', { name: 'Skip' }))
    await user.click(screen.getByRole('button', { name: 'Done — count it' }))

    expect(useApp.getState().tasks.map((t) => t.completedPomodoros)).toEqual([1, 1])
    expect(useApp.getState().sessions.at(-1)).toMatchObject({ taskId: 'Second', tag: 'two' })
  })

  it('abandoning records the time without counting a pomodoro', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: 'Start' }))
    await user.click(screen.getByRole('button', { name: 'Abandon this one' }))

    const state = useApp.getState()
    expect(state.sessions.at(-1)?.outcome).toBe('voided')
    expect(state.timer.focusSinceLongBreak).toBe(0)
  })

  // The reported bug: the cycle stopped dead on the second skip.
  it('keeps chaining phases however many times you skip', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: 'Start' }))
    for (let i = 0; i < 5; i++) {
      await user.click(screen.getByRole('button', { name: 'Skip' }))
      expect(useApp.getState().timer.status).toBe('running')
    }
  })
})

const counts = () => screen.getByRole('region', { name: 'Where you are in the cycle' })

describe('where you are in the cycle', () => {
  it('says how far the long break is, without any dots to decode', () => {
    render(<App />)
    expect(counts()).toHaveTextContent('Long break after 4 more focus sessions.')
    // A fresh install has nothing to count, so it says nothing.
    expect(counts()).not.toHaveTextContent('done')
  })

  it('counts a skipped focus, and an abandoned one, on the run', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: 'Start' }))
    await user.click(screen.getByRole('button', { name: 'Skip' }))
    expect(counts()).toHaveTextContent('This run')
    expect(counts()).toHaveTextContent('1 skipped')

    // Skipping hands over a break; skip that too and it must not be counted —
    // every figure on the line is focus-only.
    await user.click(screen.getByRole('button', { name: 'Skip' }))
    expect(counts()).toHaveTextContent('1 skipped')

    await user.click(screen.getByRole('button', { name: 'Abandon this one' }))
    expect(counts()).toHaveTextContent('1 abandoned')
  })

  it('counts a reset, which the log never records', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: 'Start' }))
    await user.click(screen.getByRole('button', { name: 'Reset' }))

    expect(useApp.getState().sessions).toHaveLength(0)
    expect(counts()).toHaveTextContent('1 reset')
  })

  it('no longer ships the pips nobody could read', () => {
    render(<App />)
    expect(screen.queryByLabelText(/focus sessions before the long break/)).toBeNull()
  })
})

describe('stats', () => {
  it('explains what to do while there is no session yet', () => {
    window.location.hash = '#/stats'
    render(<App />)
    expect(screen.getByRole('heading', { name: /Nothing to show/ })).toBeInTheDocument()
  })

  it('counts one pomodoro in the singular', () => {
    const minutes = 60_000
    const session = (id: string): SessionRecord => ({
      id,
      mode: 'focus',
      startedAt: Date.now() - 25 * minutes,
      endedAt: Date.now(),
      plannedMs: 25 * minutes,
      actualMs: 25 * minutes,
      overtimeMs: 0,
      outcome: 'completed',
      taskId: null,
      tag: null,
      interruptions: { internal: 0, external: 0 },
      intention: null,
      note: null,
      rating: null,
    })
    window.location.hash = '#/stats'
    useApp.setState({ sessions: [session('a')] })
    render(<App />)
    expect(screen.getByText('1 pomodoro')).toBeInTheDocument()

    act(() => useApp.setState({ sessions: [session('a'), session('b')] }))
    expect(screen.getByText('2 pomodoros')).toBeInTheDocument()
  })
})

describe('number fields', () => {
  it('lets you clear the field and type a fresh value', async () => {
    const user = userEvent.setup()
    window.location.hash = '#/settings'
    render(<App />)

    const focus = screen.getByLabelText('Focus')
    await user.clear(focus)
    // Clamping on every keystroke used to snap this back to the minimum, which
    // made the next digits append to the old value and hit the maximum: typing
    // "50" landed on 240.
    expect(focus).toHaveValue(null)

    await user.type(focus, '50')
    expect(useApp.getState().settings.durations.focus).toBe(50)
  })

  it('keeps what is being typed when another device changes the same setting', async () => {
    const user = userEvent.setup()
    window.location.hash = '#/settings'
    render(<App />)

    const focus = screen.getByLabelText('Focus')
    await user.clear(focus)
    await user.type(focus, '5')
    const { settings, sessions, tasks, takeSynced } = useApp.getState()
    const durations = { ...settings.durations, focus: 12 }
    act(() => takeSynced({ settings: { ...settings, durations }, sessions, tasks }))
    expect(focus).toHaveValue(5)
    await user.type(focus, '0')
    await user.tab()
    expect(focus).toHaveValue(50)
    expect(useApp.getState().settings.durations.focus).toBe(50)
  })

  it('clamps out-of-range input on blur rather than mid-typing', async () => {
    const user = userEvent.setup()
    window.location.hash = '#/settings'
    render(<App />)

    const focus = screen.getByLabelText('Focus')
    await user.clear(focus)
    await user.type(focus, '999')
    await user.tab()
    expect(useApp.getState().settings.durations.focus).toBe(240)
  })

  it('reverts an unparseable draft instead of guessing', async () => {
    const user = userEvent.setup()
    window.location.hash = '#/settings'
    render(<App />)

    const focus = screen.getByLabelText('Focus')
    await user.clear(focus)
    await user.tab()
    expect(useApp.getState().settings.durations.focus).toBe(25)
  })
})

describe('tasks that must not go missing', () => {
  const visible = (title: string) => screen.queryByRole('button', { name: `Actions for ${title}` })

  it('keeps a backlog task you tick off on the list of what is done today', async () => {
    const user = userEvent.setup()
    useApp.setState({ tasks: [taskNamed('Later', 0, { plannedFor: null })] })
    render(<App />)

    await user.click(screen.getByRole('checkbox', { name: 'Complete Later' }))
    expect(screen.getByText('1 done today')).toBeInTheDocument()
    expect(visible('Later')).toBeInTheDocument()
  })

  it('reopens a done task sent back to the backlog', async () => {
    const user = userEvent.setup()
    useApp.setState({ tasks: [taskNamed('Again', 0, { status: 'done', completedAt: 1 })] })
    render(<App />)

    await user.click(screen.getByRole('button', { name: 'Actions for Again' }))
    await user.click(screen.getByRole('button', { name: 'Move to the backlog' }))
    expect(visible('Again')).toBeInTheDocument()
  })

  it('rolls the plan over when the page stays open past midnight', () => {
    useApp.setState({ tasks: [taskNamed('Unfinished', 0, { plannedFor: '2020-01-01' })] })
    render(<App />)
    act(() => void window.dispatchEvent(new Event('focus')))
    expect(screen.getByRole('region', { name: 'Today' })).toHaveTextContent('Unfinished')
  })

  it('rolls the plan over at midnight on a page that never loses focus', () => {
    vi.useFakeTimers({ now: new Date(2026, 6, 31, 23, 50) })
    try {
      useApp.setState({
        tasks: [
          taskNamed('Unfinished', 0),
          taskNamed('Finished', 1, { status: 'done', completedAt: Date.now() }),
        ],
      })
      render(<App />)
      expect(screen.getByText('1 done today')).toBeInTheDocument()

      // No focus, no click: only the clock moves.
      act(() => void vi.advanceTimersByTime(11 * 60_000))
      expect(useApp.getState().tasks[0]?.plannedFor).toBe('2026-08-01')
      expect(screen.queryByText('1 done today')).toBeNull()
      expect(visible('Unfinished')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the leftovers next to a task added before the page noticed the new day', () => {
    useApp.setState({ tasks: [taskNamed('Unfinished', 0, { plannedFor: '2020-01-01' })] })
    useApp.getState().addTask('New', 1, Date.now())
    const today = dayKey(Date.now())
    expect(useApp.getState().tasks.map((t) => t.plannedFor)).toEqual([today, today])
  })

  it('moves a task past its neighbour, whatever other lists hold in between', async () => {
    const user = userEvent.setup()
    useApp.setState({
      tasks: [
        taskNamed('Waiting', 0, { plannedFor: null }),
        taskNamed('One', 1),
        taskNamed('Two', 2),
      ],
    })
    render(<App />)

    await user.click(screen.getByRole('button', { name: 'Actions for One' }))
    await user.click(screen.getByRole('button', { name: 'Move down' }))
    const names = screen.getAllByRole('button', { name: /^(One|Two)$/ })
    expect(names.map((b) => b.getAttribute('aria-label'))).toEqual(['Two', 'One'])
  })

  it('asks twice before deleting an archived task too', async () => {
    const user = userEvent.setup()
    useApp.setState({ tasks: [taskNamed('Old', 0, { status: 'archived' })] })
    render(<App />)

    await user.click(screen.getByRole('button', { name: 'Delete Old' }))
    expect(useApp.getState().tasks).toHaveLength(1)
    await user.click(screen.getByRole('button', { name: 'Yes, delete it' }))
    expect(useApp.getState().tasks).toHaveLength(0)
  })

  it('removes the tag when it is taken out of the title', async () => {
    const user = userEvent.setup()
    useApp.setState({ tasks: [taskNamed('Tagged', 0, { tag: 'work' })] })
    render(<App />)

    await user.click(screen.getByRole('button', { name: 'Actions for Tagged' }))
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    const title = screen.getByLabelText('Title of Tagged')
    await user.clear(title)
    await user.type(title, 'Tagged')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(useApp.getState().tasks[0]?.tag).toBeNull()
  })

  it('takes the estimate you type after emptying the field', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.type(screen.getByLabelText('Task title'), 'Three')
    const estimate = screen.getByLabelText('Estimated pomodoros')
    await user.clear(estimate)
    await user.type(estimate, '3')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    // It used to snap back to 1, and the 3 made it 13.
    expect(useApp.getState().tasks[0]?.estimatedPomodoros).toBe(3)
  })
})

describe('replacing everything', () => {
  it('can undo an import, and an erase', async () => {
    const user = userEvent.setup()
    useApp.setState({ tasks: [taskNamed('Months of work', 0)] })
    window.location.hash = '#/settings'
    render(<App />)

    const other = createBackup(defaultSettings, [], [taskNamed('Other', 0)], 0)
    await user.upload(
      screen.getByLabelText('Backup file to import'),
      new File([JSON.stringify(other)], 'backup.json', { type: 'application/json' }),
    )
    await screen.findByText(/Imported/)
    expect(useApp.getState().tasks[0]?.title).toBe('Other')
    await user.click(screen.getByRole('button', { name: 'Undo' }))
    expect(useApp.getState().tasks[0]?.title).toBe('Months of work')

    await user.click(screen.getByRole('button', { name: 'Erase' }))
    await user.click(screen.getByRole('button', { name: 'Yes, erase it all' }))
    expect(useApp.getState().tasks).toHaveLength(0)
    await user.click(screen.getByRole('button', { name: 'Undo' }))
    expect(useApp.getState().tasks[0]?.title).toBe('Months of work')
  })
})

describe('undoing an import, once connected from another tab', () => {
  it('leaves what came since', async () => {
    const user = userEvent.setup()
    window.location.hash = '#/settings'
    render(<App />)
    const other = createBackup(defaultSettings, [], [taskNamed('Other', 0)], 0)
    await user.upload(
      screen.getByLabelText('Backup file to import'),
      new File([JSON.stringify(other)], 'backup.json', { type: 'application/json' }),
    )
    await screen.findByText(/Imported/)
    const isSetUp = vi.spyOn(sync, 'isSetUp').mockReturnValue(true)
    useApp.getState().restoreTask(taskNamed('From the phone', 1))
    await user.click(screen.getByRole('button', { name: 'Undo' }))
    expect(useApp.getState().tasks.map(({ title }) => title)).toEqual(['From the phone'])
    isSetUp.mockRestore()
  })
})

describe('undoing an import, once disconnected', () => {
  it('leaves what came while it was connected', async () => {
    const user = userEvent.setup()
    window.location.hash = '#/settings'
    render(<App />)
    const stop = startSync()
    const isSetUp = vi.spyOn(sync, 'isSetUp').mockReturnValue(true)
    const other = createBackup(defaultSettings, [], [taskNamed('Other', 0)], 0)
    await user.upload(
      screen.getByLabelText('Backup file to import'),
      new File([JSON.stringify(other)], 'backup.json', { type: 'application/json' }),
    )
    await screen.findByText(/Imported/)
    const { settings, sessions, tasks, takeSynced } = useApp.getState()
    act(() => takeSynced({ settings, sessions, tasks: [...tasks, taskNamed('Phone', 1)] }))
    isSetUp.mockRestore()
    await user.click(screen.getByRole('button', { name: 'Undo' }))
    expect(useApp.getState().tasks.map(({ title }) => title)).toEqual(['Phone'])
    stop()
  })
})

describe('editing a task that another device changes meanwhile', () => {
  it('says what saving would write over', async () => {
    const user = userEvent.setup()
    useApp.setState({ tasks: [taskNamed('Report', 0)] })
    render(<App />)
    await user.click(screen.getByRole('button', { name: 'Actions for Report' }))
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    await user.type(screen.getByLabelText('Description of Report'), 'Mine')
    // Another field is no matter: both changes are kept.
    act(() => useApp.getState().editTask('Report', { estimatedPomodoros: 4 }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    act(() => useApp.getState().editTask('Report', { notes: 'Theirs' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Theirs')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(useApp.getState().tasks[0]).toMatchObject({ notes: 'Mine', estimatedPomodoros: 4 })
  })
})

describe('erasing, with what the sync keeps in this browser', () => {
  it('erases what it can when the browser gives it no database, and says so', async () => {
    const forget = vi.spyOn(sync, 'forget').mockRejectedValueOnce(new Error('blocked'))
    const user = userEvent.setup()
    window.location.hash = '#/settings'
    useApp.setState({ tasks: [taskNamed('Secret', 0)] })
    render(<App />)
    // As everywhere in these tests: there is no IndexedDB here.
    expect(storageIsFallback()).toBe(true)
    await user.click(screen.getByRole('button', { name: 'Erase' }))
    await user.click(screen.getByRole('button', { name: 'Yes, erase it all' }))
    expect(await screen.findByText(/does not open its database/)).toBeInTheDocument()
    expect(useApp.getState().tasks).toEqual([])
    forget.mockRestore()
  })

  it('erases nothing when that cannot be erased first, and says so', async () => {
    const forget = vi.spyOn(sync, 'forget').mockRejectedValueOnce(new Error('blocked'))
    const user = userEvent.setup()
    useApp.setState({ tasks: [taskNamed('Months of work', 0)] })
    window.location.hash = '#/settings'
    render(<App />)
    const erase = async () => {
      await user.click(screen.getByRole('button', { name: 'Erase' }))
      await user.click(screen.getByRole('button', { name: 'Yes, erase it all' }))
    }
    const isSetUp = vi.spyOn(sync, 'isSetUp').mockReturnValue(true)
    await erase()
    isSetUp.mockRestore()
    expect(await screen.findByText(/Nothing was erased/)).toBeInTheDocument()
    expect(useApp.getState().tasks).toHaveLength(1)

    await erase()
    expect(await screen.findByText('Data erased.')).toBeInTheDocument()
    expect(forget).toHaveBeenCalledTimes(2)
    expect(useApp.getState().tasks).toHaveLength(0)
    forget.mockRestore()
  })
})

describe('a note still being typed', () => {
  it('is saved when its panel goes away with the break', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole('button', { name: 'Start' }))
    await user.click(screen.getByRole('button', { name: 'Done — count it' }))
    await user.type(screen.getByLabelText('Session note'), 'Half a thought')

    await user.click(screen.getByRole('button', { name: 'Skip' }))
    expect(useApp.getState().sessions[0]?.note).toBe('Half a thought')
  })

  it('puts its session back when another device deleted it meanwhile', async () => {
    const isSetUp = vi.spyOn(sync, 'isSetUp').mockReturnValue(true)
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole('button', { name: 'Start' }))
    await user.click(screen.getByRole('button', { name: 'Done — count it' }))
    await user.type(screen.getByLabelText('Session note'), 'Half a thought')
    const { settings, takeSynced } = useApp.getState()
    act(() => takeSynced({ settings, sessions: [], tasks: [] }))
    await user.click(screen.getByRole('button', { name: 'Skip' }))
    const notes = useApp.getState().sessions.map(({ mode, note }) => [mode, note])
    expect(notes).toEqual([
      ['focus', 'Half a thought'],
      ['shortBreak', null],
    ])
    isSetUp.mockRestore()
  })

  it('puts back the rating given after it too', async () => {
    const isSetUp = vi.spyOn(sync, 'isSetUp').mockReturnValue(true)
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole('button', { name: 'Start' }))
    await user.click(screen.getByRole('button', { name: 'Done — count it' }))
    await user.type(screen.getByLabelText('Session note'), 'Half a thought')
    await user.click(screen.getByRole('radio', { name: '4 out of 5' }))
    const { settings, takeSynced } = useApp.getState()
    act(() => takeSynced({ settings, sessions: [], tasks: [] }))
    await user.click(screen.getByRole('button', { name: 'Skip' }))
    expect(useApp.getState().sessions[0]).toMatchObject({ note: 'Half a thought', rating: 4 })
    isSetUp.mockRestore()
  })

  it('is not saved when it is dismissed', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole('button', { name: 'Start' }))
    await user.click(screen.getByRole('button', { name: 'Done — count it' }))
    await user.type(screen.getByLabelText('Session note'), 'Never mind')

    await user.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(useApp.getState().sessions[0]?.note).toBeNull()
  })
})

describe('a saved history that cannot be read', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('is left alone, said out loud, and kept aside when starting over', async () => {
    const user = userEvent.setup()
    const damaged = '{"state":{"sessions":[{"id":"months of work"'
    localStorage.setItem(STORAGE_KEY, damaged)
    await useApp.persist.rehydrate()
    render(<App />)
    expect(screen.getByRole('alert')).toHaveTextContent('could not be read')

    await user.type(screen.getByLabelText('Task title'), 'Written meanwhile')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    expect(localStorage.getItem(STORAGE_KEY)).toBe(damaged)

    const blobs: Blob[] = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    // jsdom has neither of the two.
    Object.assign(URL, {
      createObjectURL: (blob: Blob) => `blob:${blobs.push(blob)}`,
      revokeObjectURL: () => {},
    })
    await user.click(screen.getByRole('button', { name: 'Download it and start over' }))
    await vi.waitFor(() => expect(blobs).toHaveLength(1))

    expect(screen.queryByRole('alert')).toBeNull()
    expect(localStorage.getItem(STORAGE_KEY)).toContain('Written meanwhile')
    expect(Object.values({ ...localStorage })).toContain(damaged)
  })
})

describe('keyboard', () => {
  it('presses the button the keyboard is on with Space', async () => {
    const user = userEvent.setup()
    window.location.hash = '#/settings'
    render(<App />)

    const before = useApp.getState().settings.autoStartBreaks
    while (document.activeElement?.getAttribute('aria-label') !== 'Never stop on its own') {
      await user.tab()
      if (document.activeElement === document.body) throw new Error('switch not reachable')
    }
    await user.keyboard(' ')
    expect(useApp.getState().settings.autoStartBreaks).toBe(!before)
    expect(useApp.getState().timer.status).toBe('idle')
  })

  it('still starts and pauses with Space after a click on another button', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole('button', { name: 'Start' }))
    await user.click(screen.getByRole('button', { name: 'Skip' }))

    await user.keyboard(' ')
    expect(useApp.getState().timer.status).toBe('paused')
    expect(useApp.getState().sessions).toHaveLength(1)
  })
})

describe('while the tab is in the background', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('keeps counting down in the tab title', () => {
    vi.useFakeTimers()
    render(<App />)
    act(() => useApp.getState().startNow(Date.now()))
    expect(document.title).toContain('25:00')

    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    act(() => void document.dispatchEvent(new Event('visibilitychange')))
    act(() => void vi.advanceTimersByTime(60_000))
    expect(document.title).toContain('24:00')
  })
})

describe('the Chrome extension', () => {
  it('is told the deadline, and not what you work on', async () => {
    const post = vi.spyOn(window, 'postMessage').mockImplementation(() => {})
    useApp.setState({ tasks: [taskNamed('Private matter', 0)], activeTaskId: 'Private matter' })
    useApp.getState().startNow(Date.now())
    render(<App />)
    const data = { source: 'basilico-extension', type: 'ready', version: '1.0.0' }
    // From the content script, which posts as the page itself.
    const ready = new MessageEvent('message', { data })
    Object.defineProperty(ready, 'source', { value: window })
    act(() => void window.dispatchEvent(ready))

    const { endsAt } = useApp.getState().timer
    const sent = post.mock.calls.map(([message]) => message as unknown)
    expect(sent).toContainEqual({
      source: 'basilico-app',
      type: 'sync',
      phase: { mode: 'focus', endsAt },
    })
    expect(JSON.stringify(sent)).not.toContain('Private matter')
    post.mockRestore()
  })
})

describe('sound after a reload', () => {
  it('schedules the alarm of a running session at the first click', async () => {
    const starts = vi.fn<(at: number) => void>()
    const node = () => ({
      connect: vi.fn<() => void>(),
      addEventListener: vi.fn<() => void>(),
      frequency: { value: 0 },
      gain: {
        setValueAtTime: vi.fn<() => void>(),
        exponentialRampToValueAtTime: vi.fn<() => void>(),
      },
      start: starts,
      stop: vi.fn<() => void>(),
    })
    vi.stubGlobal(
      'AudioContext',
      class {
        state = 'running'
        currentTime = 0
        createOscillator = node
        createGain = node
      },
    )
    // Already running when the page opens: "Start" is not pressed again.
    useApp.getState().startNow(Date.now())
    const user = userEvent.setup()
    render(<App />)
    expect(starts).not.toHaveBeenCalled()

    await user.click(screen.getByLabelText('Task title'))
    await vi.waitFor(() => expect(starts).toHaveBeenCalled())
    expect(starts.mock.calls[0]?.[0]).toBeGreaterThan(24 * 60)
    vi.unstubAllGlobals()
  })
})
