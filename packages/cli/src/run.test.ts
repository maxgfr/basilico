import { describe, expect, it } from 'vitest'
import { run, type Io, type Outcome } from './run'
import { emptyData, type AppData } from './state'
import { defaultSettings } from '@basilico/core'

const T0 = Date.UTC(2026, 6, 31, 9, 0, 0)
const MIN = 60_000

/**
 * A whole CLI on a fake disk and a fake clock. Nothing here touches the real
 * home directory or `Date.now()` — the same discipline the core follows, and
 * the reason a timer can be tested at all.
 */
function harness(initial: AppData = emptyData()) {
  const files = new Map<string, string>()
  let stored: AppData = initial
  let seq = 0
  let writes = 0
  let now = T0

  const io = (): Io => ({
    now,
    uid: () => `id-${++seq}`,
    readState: () => JSON.parse(JSON.stringify(stored)) as unknown,
    writeState: (data) => {
      writes++
      // Round-tripped through JSON on purpose: anything the real file cannot
      // carry must break here rather than in someone's terminal.
      stored = JSON.parse(JSON.stringify(data)) as AppData
    },
    readFile: (path) => {
      const found = files.get(path)
      if (found === undefined) throw new Error('missing')
      return found
    },
  })

  return {
    files,
    at: (ms: number) => {
      now = ms
    },
    state: () => stored,
    writes: () => writes,
    run: (...argv: string[]): Outcome => run(argv, io()),
    json: (...argv: string[]): Record<string, unknown> => {
      const out = run([...argv, '--json'], io())
      expect(out.stderr).toBe('')
      return JSON.parse(out.stdout) as Record<string, unknown>
    },
  }
}

describe('driving a phase', () => {
  it('starts, reports where you are, and ends counting the pomodoro', () => {
    const cli = harness()

    expect(cli.run('start').code).toBe(0)
    expect(cli.state().timer.status).toBe('running')

    cli.at(T0 + 10 * MIN)
    const view = cli.json('status')
    expect(view.phase).toMatchObject({ mode: 'focus', status: 'running', remainingMs: 15 * MIN })
    expect(view.cycle).toMatchObject({ untilLongBreak: 4 })

    // Before the deadline: past it, reconciliation would have closed the phase
    // already and `done` would land on the break it handed over.
    cli.at(T0 + 20 * MIN)
    const done = cli.json('done')
    expect(cli.state().sessions.at(-1)?.outcome).toBe('completed')
    expect(done.today).toMatchObject({ done: 1 })
    // Ending by hand hands over the next phase running, whatever the settings.
    expect(cli.state().timer.mode).toBe('shortBreak')
    expect(cli.state().timer.status).toBe('running')
  })

  it('refuses to start twice rather than closing the wrong phase', () => {
    const cli = harness()
    cli.run('start')
    const second = cli.run('start')
    expect(second.code).toBe(1)
    expect(second.stderr).toMatch(/already under way/)
  })

  it('counts a skipped focus but not a skipped break', () => {
    const cli = harness()
    cli.run('start')
    cli.at(T0 + MIN)
    cli.run('skip') // focus
    cli.at(T0 + 2 * MIN)
    cli.run('skip') // the break it handed over

    const view = cli.json('status')
    expect(view.today).toMatchObject({ skipped: 1, done: 0 })
  })

  it('will not abandon a break, which costs no pomodoro', () => {
    const cli = harness()
    cli.run('start')
    cli.run('skip')
    const out = cli.run('abandon')
    expect(out.code).toBe(1)
    expect(out.stderr).toMatch(/Only a focus session/)
  })

  it('counts a reset the log deliberately does not record', () => {
    const cli = harness()
    cli.run('start')
    cli.at(T0 + 3 * MIN)
    expect(cli.run('reset').code).toBe(0)

    expect(cli.state().sessions).toHaveLength(0)
    expect(cli.json('status').today).toMatchObject({ resets: 1, done: 0 })
  })
})

describe('reconciling with the clock', () => {
  it('closes a phase that expired while nobody was looking, at its real end', () => {
    const cli = harness()
    cli.run('start')

    // Away for two hours. The focus was over at T0 + 25 min, not now.
    cli.at(T0 + 120 * MIN)
    const view = cli.json('status')

    const session = cli.state().sessions.at(-1)
    expect(session?.outcome).toBe('completed')
    expect(session?.endedAt).toBe(T0 + 25 * MIN)
    expect(view.catchUp).toMatch(/ended/)
    // Endless by default: it picked the cycle back up rather than sitting idle.
    expect(cli.state().timer.status).toBe('running')
  })

  it('says how long ago the phase ended, not how late it was noticed', () => {
    const settings = { ...defaultSettings, autoStartBreaks: false, autoStartFocus: false }
    const cli = harness(emptyData(settings))
    cli.run('start')

    cli.at(T0 + 37 * MIN)
    expect(cli.json('status').catchUp).toMatch(/ended 12 minutes ago/)
    cli.at(T0 + 205 * MIN)
    expect(cli.json('status').catchUp).toMatch(/ended 3 hours ago/)
  })

  it('never back-dates the phase it resumes', () => {
    const cli = harness()
    cli.run('start')
    cli.at(T0 + 120 * MIN)
    cli.run('status')

    // Dating the new phase back would hand over an already-expired one, and the
    // next call would close that too, and the one after it.
    expect(cli.state().timer.startedAt).toBe(T0 + 120 * MIN)
  })

  it('reconciles before it acts, so `done` cannot close a phase that is over', () => {
    const cli = harness()
    cli.run('start')
    cli.at(T0 + 120 * MIN)
    cli.run('done')

    const [first, second] = cli.state().sessions
    expect(first?.mode).toBe('focus')
    expect(first?.endedAt).toBe(T0 + 25 * MIN)
    // The `done` landed on the break that was actually running, not on the
    // focus session that had long since closed itself.
    expect(second?.mode).toBe('shortBreak')
  })
})

describe('the run, as opposed to the day', () => {
  it('opens on the first start and survives a reset', () => {
    const cli = harness()
    cli.run('start')
    cli.at(T0 + MIN)
    cli.run('reset')

    const view = cli.json('status')
    expect(view.run).toMatchObject({ resets: 1 })
  })

  it('closes after an hour away, while today keeps counting', () => {
    const cli = harness()
    cli.run('start')
    cli.at(T0 + 25 * MIN)
    cli.run('done')
    cli.at(T0 + 26 * MIN)
    cli.run('reset') // back to idle, nothing running

    cli.at(T0 + 26 * MIN + 61 * MIN)
    const view = cli.json('status')
    expect(view.run).toBeNull()
    expect(view.today).toMatchObject({ done: 1 })
  })
})

describe('annotating a session', () => {
  it('changes only what is given: a new note keeps the rating, a rating keeps the note', () => {
    const cli = harness()
    cli.run('start')
    cli.at(T0 + 20 * MIN)
    cli.run('done')

    cli.run('note', 'Original', '--rating', '5')
    cli.run('note', 'Edited')
    expect(cli.state().sessions[0]).toMatchObject({ note: 'Edited', rating: 5 })
    cli.run('note', '--rating', '4')
    expect(cli.state().sessions[0]).toMatchObject({ note: 'Edited', rating: 4 })
    // An empty note is still the way to remove it.
    cli.run('note', '')
    expect(cli.state().sessions[0]).toMatchObject({ note: null, rating: 4 })
  })
})

describe('tasks', () => {
  it('adds a task, attributes the session to it and credits it', () => {
    const cli = harness()
    cli.run('tasks', 'add', 'Write', 'the', 'core', '--est', '3')
    cli.run('start', '--task', 'core')

    expect(cli.state().timer.taskId).not.toBeNull()

    cli.at(T0 + 25 * MIN)
    cli.run('done')
    expect(cli.state().tasks[0]?.completedPomodoros).toBe(1)
  })

  it('reads every word of a note or a title, quoted or not', () => {
    const cli = harness()
    cli.run('tasks', 'add', 'Write the core')
    cli.run('tasks', 'add', 'Send the report')

    // Only the first word was read: this ticked off the other task.
    expect(cli.run('tasks', 'done', 'write', 'the', 'report').code).toBe(1)
    expect(cli.state().tasks.map((t) => t.status)).toEqual(['active', 'active'])
    expect(cli.run('tasks', 'done', 'send', 'the', 'report').code).toBe(0)
    expect(cli.state().tasks.map((t) => t.status)).toEqual(['active', 'done'])

    cli.run('start')
    cli.at(T0 + 20 * MIN)
    cli.run('done')
    cli.run('note', 'went', 'well', '--rating', '4')
    expect(cli.state().sessions[0]).toMatchObject({ note: 'went well', rating: 4 })
  })

  it('refuses to guess between two tasks', () => {
    const cli = harness()
    cli.run('tasks', 'add', 'Write the core')
    cli.run('tasks', 'add', 'Write the docs')

    const out = cli.run('start', '--task', 'Write')
    expect(out.code).toBe(1)
    expect(out.stderr).toMatch(/matches 2 tasks/)
  })

  it('credits the task picked during the break, not the one before it', () => {
    const cli = harness()
    cli.run('tasks', 'add', 'First')
    cli.run('tasks', 'add', 'Second')
    cli.run('start', '--task', 'First')
    cli.at(T0 + 20 * MIN)
    cli.run('done')

    cli.run('tasks', 'start', 'Second')
    cli.run('skip') // the break
    cli.at(T0 + 40 * MIN)
    cli.run('done')
    expect(cli.state().tasks.map((t) => t.completedPomodoros)).toEqual([1, 1])
  })

  it('restores an archived task by its title', () => {
    const cli = harness()
    cli.run('tasks', 'add', 'Write the core')
    cli.run('tasks', 'archive', 'core')
    // The same words for a task still open: the archived one is the one to restore.
    cli.run('tasks', 'add', 'Review the core')

    // Days later: planned for a day gone by, it comes back on today's plan.
    cli.at(T0 + 3 * 24 * 60 * MIN)
    const out = cli.json('tasks', 'restore', 'core')
    expect(out.archived).toEqual([])
    expect(out.today).toMatchObject([{ title: 'Write the core' }, { title: 'Review the core' }])
    // Again changes nothing, and is no error.
    expect(cli.run('tasks', 'restore', 'write').code).toBe(0)
    expect(cli.run('tasks', 'restore', 'nothing').code).toBe(1)
  })

  it('keeps in a list a task ticked off from the backlog, or sent there once done', () => {
    const cli = harness()
    cli.run('tasks', 'add', 'Write the core')
    cli.run('tasks', 'plan', 'core', '--backlog')

    expect(cli.json('tasks', 'done', 'core').today).toMatchObject([{ status: 'done' }])
    expect(cli.json('tasks', 'plan', 'core', '--backlog').backlog).toMatchObject([
      { status: 'active' },
    ])
  })

  it('picks the tag out of the title', () => {
    const cli = harness()
    cli.run('tasks', 'add', 'Write', 'the', 'core', '#basilico')
    expect(cli.state().tasks[0]).toMatchObject({ title: 'Write the core', tag: 'basilico' })
  })
})

describe('the bridge to the web app', () => {
  it('exports a backup that imports back unchanged', () => {
    const cli = harness()
    cli.run('tasks', 'add', 'Write the core')
    cli.run('start')
    cli.at(T0 + 20 * MIN)
    cli.run('done')

    const exported = cli.run('export')
    expect(exported.code).toBe(0)
    const backup = JSON.parse(exported.stdout) as { app: string; sessions: unknown[] }
    expect(backup.app).toBe('basilico')
    expect(backup.sessions).toHaveLength(1)

    cli.files.set('/tmp/backup.json', exported.stdout)
    const imported = cli.run('import', '/tmp/backup.json')
    expect(imported.stdout).toMatch(/Imported 1 sessions and 1 tasks/)
    expect(cli.state().sessions).toHaveLength(1)
    expect(cli.state().tasks).toHaveLength(1)
  })

  it.each(['--dry-run', '--task', '-n'])(
    'imports nothing with an option it does not know: %s',
    (option) => {
      const cli = harness()
      cli.files.set('/tmp/empty.json', cli.run('export').stdout)
      cli.run('start')
      cli.at(T0 + 20 * MIN)
      cli.run('done')

      const written = cli.writes()
      const out = cli.run('import', '/tmp/empty.json', option)
      expect(out.code).toBe(1)
      expect(out.stderr).toContain(`"${option}"`)
      expect(cli.writes()).toBe(written)
      expect(cli.state().sessions).toHaveLength(1)

      expect(cli.run('import', '/tmp/empty.json', '--json').code).toBe(0)
      expect(cli.state().sessions).toHaveLength(0)
    },
  )

  it('explains a file it cannot read instead of wiping the log', () => {
    const cli = harness()
    cli.run('start')
    cli.at(T0 + 20 * MIN)
    cli.run('done')

    cli.files.set('/tmp/junk.json', 'not json at all')
    const out = cli.run('import', '/tmp/junk.json')
    expect(out.code).toBe(1)
    expect(cli.state().sessions).toHaveLength(1)
  })
})

describe('the state file', () => {
  it('is only written by a command that changes something', () => {
    const cli = harness()
    cli.run('tasks', 'add', 'Write the core')
    cli.run('start')
    cli.at(T0 + 20 * MIN)
    cli.run('pause')

    // A status bar asks every second. Written back, what it read would erase
    // what a command run at the same moment has just recorded.
    const written = cli.writes()
    for (const argv of [['status', '--line'], ['tasks'], ['stats'], ['export']]) {
      expect(cli.run(...argv).code).toBe(0)
    }
    expect(cli.writes()).toBe(written)

    // Closing a phase that is over is a change, whoever notices it.
    cli.run('resume')
    cli.at(T0 + 60 * MIN)
    cli.run('status')
    expect(cli.writes()).toBe(written + 2)
    expect(cli.state().sessions).toHaveLength(1)
  })
})

describe('output', () => {
  it('renders a status bar line short enough to live in one', () => {
    const cli = harness()
    cli.run('start')
    cli.at(T0 + 10 * MIN)
    const line = cli.run('status', '--line')
    expect(line.stdout).toBe('Focus 15:00 · 0 today')
    expect(line.stdout).not.toContain('\n')
  })

  it('says what to do rather than failing silently on an unknown command', () => {
    const out = harness().run('frobnicate')
    expect(out.code).toBe(1)
    expect(out.stderr).toMatch(/basilico help/)
  })

  it('keeps the state readable across a settings change', () => {
    const cli = harness({ ...emptyData(), settings: { ...defaultSettings, longBreakEvery: 2 } })
    expect(cli.json('status').cycle).toMatchObject({ untilLongBreak: 2, longBreakEvery: 2 })
  })
})
