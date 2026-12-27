/**
 * The sessions and tasks on the user's own storage (localkeep, on a GitHub repository in memory). What must hold:
 * nothing is ever lost, and nothing is asked of the network nor loaded while the sync is off.
 */
import { readFileSync } from 'node:fs'
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'
import {
  connectGithub,
  copySetupCode,
  dumpStorage,
  enterSetupCode,
  eraseBrowserData,
  expectConnected,
  fakeGithub,
  panel,
  requestsOutside,
  serveGithub,
  syncNow,
  type FakeGithub,
} from './fake-github'

// A service worker hides the requests from the fake.
test.use({
  serviceWorkers: 'block',
  viewport: { width: 390, height: 844 },
  timezoneId: 'Europe/Paris',
})

const FILE = 'localkeep/basilico.lk'
const NAME = 'basilico:v1:app'
/** The day the fixture was made: its plan is today's. */
const NOW = new Date('2026-12-28T10:00:00+01:00')

type Task = {
  id: string
  title: string
  notes: string | null
  tag: string | null
  estimatedPomodoros: number
  completedPomodoros: number
  status: string
  order: number
  plannedFor: string | null
}
type State = {
  settings: { durations: { focus: number }; mode: string; dailyGoalMinutes: number; theme: string }
  timer: { status: string; plannedMs: number; startedAt: number | null }
  sessions: { id: string; note: string | null; rating: number | null; taskId: string | null }[]
  tasks: Task[]
  activeTaskId: string | null
}

/** What the version on `main` stored: written by its own code. */
const saved = JSON.parse(
  readFileSync(new URL('./fixtures/storage-before-sync.json', import.meta.url), 'utf8'),
) as Record<string, unknown>
const savedState = (JSON.parse(saved[NAME] as string) as { state: State }).state

/** Everything in the app's own database, as it is stored. */
const kept = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const request = indexedDB.open('basilico-store')
        request.addEventListener('error', () => reject(request.error))
        request.addEventListener('success', () => {
          const store = request.result.transaction('kv').objectStore('kv')
          const [keys, values] = [store.getAllKeys(), store.getAll()]
          values.addEventListener('success', () => {
            request.result.close()
            resolve(
              Object.fromEntries(
                keys.result.map((key, index) => [String(key), values.result[index]]),
              ),
            )
          })
        })
      }),
  )

const stateOf = async (page: Page) =>
  (JSON.parse((await kept(page))[NAME] as string) as { state: State }).state
const task = async (page: Page, title: string) =>
  (await stateOf(page)).tasks.find((one) => one.title === title)
const titles = async (page: Page) =>
  (await stateOf(page)).tasks.toSorted((a, b) => a.order - b.order).map(({ title }) => title)

/** The page of someone who used the version before. */
async function openOldState(page: Page, state: Record<string, unknown> = saved) {
  // A page of the origin that is not the app.
  await page.goto('/robots.txt')
  await page.evaluate(
    (rows) =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('basilico-store', 1)
        request.addEventListener('error', () => reject(request.error))
        request.addEventListener('upgradeneeded', () => {
          const store = request.result.createObjectStore('kv')
          for (const [key, value] of Object.entries(rows)) store.put(value, key)
        })
        request.addEventListener('success', () => {
          request.result.close()
          resolve()
        })
      }),
    state,
  )
  await page.goto('/')
  await expect(page.getByRole('timer')).toBeVisible()
}

async function go(page: Page, name: 'Timer' | 'Stats' | 'Settings') {
  await page
    .getByRole('navigation', { name: 'Sections', exact: true })
    .getByRole('link', { name })
    .click()
}

async function openPanel(page: Page) {
  await go(page, 'Settings')
  const open = page.getByRole('button', { name: 'Set up your storage' })
  await expect(open.or(panel(page))).toBeVisible()
  if (await open.isVisible()) await open.click()
  await expect(panel(page)).toBeVisible()
}

async function sync(page: Page) {
  await openPanel(page)
  await syncNow(page)
  await expect(panel(page).getByRole('alert')).toBeEmpty()
  await go(page, 'Timer')
}

async function connect(page: Page) {
  await openPanel(page)
  await connectGithub(page)
  await expectConnected(page)
}

async function useCode(page: Page, code: string) {
  await openPanel(page)
  await enterSetupCode(page, code)
  await expectConnected(page)
  await go(page, 'Timer')
}

/** Another device, with what `page` has. */
async function secondDevice(browser: Browser, page: Page) {
  await openPanel(page)
  const code = await copySetupCode(page)
  await go(page, 'Timer')
  const context = await browser.newContext({
    baseURL: test.info().project.use.baseURL!,
    viewport: { width: 390, height: 844 },
    timezoneId: 'Europe/Paris',
    serviceWorkers: 'block',
  })
  await prepare(context)
  const phone = await context.newPage()
  await phone.goto('/')
  await useCode(phone, code)
  return phone
}

const act = async (page: Page, title: string, action: string) => {
  await page.getByRole('button', { name: `Actions for ${title}` }).click()
  await page.getByRole('button', { name: action }).first().click()
}

/** Changes one field in the form of a task. */
async function edit(page: Page, title: string, field: RegExp, value: string) {
  await act(page, title, 'Edit')
  await page.getByLabel(field).fill(value)
  await page.getByRole('button', { name: 'Save' }).click()
}

const TITLE = /^Title of/
const NOTES = /^Description of/

/** A focus on `title`, whole. */
async function focusOn(page: Page, title: string) {
  await page.getByRole('button', { name: title, exact: true }).click()
  await page.getByRole('button', { name: 'Start', exact: true }).click()
  await page.clock.fastForward('50:01')
  await expect(page.getByText('How did that session go?')).toBeVisible()
  await page.getByRole('button', { name: 'Reset' }).first().click()
}

/** Answers the question that a sync which would delete a lot asks. */
async function agree(page: Page) {
  await panel(page).getByRole('button', { name: 'Delete them' }).click()
  await expect(panel(page).getByText(/This sync would delete/)).toBeHidden()
  await expect(panel(page).getByRole('status')).not.toContainText('Syncing')
}

let github: FakeGithub
async function prepare(context: BrowserContext) {
  await context.clock.install({ time: NOW })
  await serveGithub(context, github)
}
test.beforeEach(async ({ context }) => {
  github = fakeGithub()
  await prepare(context)
})

test('off, nothing is asked of the network nor loaded, Settings and its panel included', async ({
  page,
  context,
  baseURL,
}) => {
  const outside = requestsOutside(context, baseURL!)
  const loaded: string[] = []
  context.on('request', (request) => loaded.push(request.url()))
  await openOldState(page)
  await focusOn(page, 'Write the report')
  await go(page, 'Stats')
  await page.reload()
  await go(page, 'Settings')
  await expect(page.getByRole('button', { name: 'Set up your storage' })).toBeVisible()
  expect(loaded.filter((url) => /localkeep|\/(sync|engine|remote|disk|pqbox)-/.test(url))).toEqual(
    [],
  )
  const databases = await page.evaluate(async () =>
    (await indexedDB.databases()).map(({ name }) => name),
  )
  expect(databases).toEqual(['basilico-store'])
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual([])

  await page.getByRole('button', { name: 'Set up your storage' }).click()
  await expect(panel(page).getByText(/^Off\./)).toBeVisible()
  await go(page, 'Timer')
  await edit(page, 'Write the report', TITLE, 'Write the summary')
  await page.clock.fastForward('02:00')
  await page.waitForTimeout(300)
  expect(outside).toEqual([])
})

test.describe('with the service worker', () => {
  test.use({ serviceWorkers: 'allow' })

  test('off, the app keeps the code for later and runs none of it', async ({
    page,
    context,
    baseURL,
  }) => {
    const outside = requestsOutside(context, baseURL!)
    // The page's own, not those of the worker.
    const run: string[] = []
    page.on('request', (request) => run.push(request.url()))
    await page.goto('/')
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready
    })
    await page.reload()
    await go(page, 'Settings')
    await expect(page.getByRole('button', { name: 'Set up your storage' })).toBeVisible()
    expect(run.length).toBeGreaterThan(0)
    expect(run.filter((url) => /\/(sync|engine|remote|disk|pqbox)-/.test(url))).toEqual([])
    expect(outside).toEqual([])
  })
})

test('the state saved by the version before opens, and not a byte of it changes', async ({
  page,
}) => {
  await openOldState(page)
  await expect(page.getByRole('button', { name: 'Write the report', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Sort the photos', exact: true })).toBeVisible()
  await go(page, 'Stats')
  await expect(page.getByText('Good start').first()).toBeVisible()
  await go(page, 'Settings')
  await page.reload()
  await go(page, 'Timer')
  await expect(page.getByRole('timer')).toContainText('50:00')
  expect(await kept(page)).toEqual(saved)
})

test('erased with the browser’s data, everything comes back with the setup code, and goes on by itself', async ({
  page,
}) => {
  await openOldState(page)
  await connect(page)
  const code = await copySetupCode(page)
  // Connecting changed nothing here.
  expect(await kept(page)).toEqual(saved)
  expect(github.files.get(FILE)!.bytes.toString('latin1')).not.toMatch(/report|garage|Good start/)

  await page.goto('/robots.txt')
  await eraseBrowserData(page)
  await page.goto('/')
  await expect(page.getByText('Nothing planned for today.')).toBeVisible()
  await useCode(page, code)
  await expect(page.getByRole('button', { name: 'Write the report', exact: true })).toBeVisible()
  const state = await stateOf(page)
  expect(state.sessions).toEqual(savedState.sessions)
  expect(state.tasks).toEqual(savedState.tasks)
  // The theme is this device's own.
  expect(state.settings).toEqual({ ...savedState.settings, theme: 'system' })

  // After a reload, Settings never opened.
  await page.reload()
  const { sha } = github.files.get(FILE)!
  await edit(page, 'Write the report', NOTES, 'Two pages')
  await page.clock.fastForward('02:00')
  await expect.poll(() => github.files.get(FILE)!.sha).not.toBe(sha)
})

test('two devices that change one task keep both changes, or set one aside', async ({
  page,
  browser,
}) => {
  await openOldState(page)
  await connect(page)
  const phone = await secondDevice(browser, page)

  await edit(page, 'Write the report', TITLE, 'Write the summary #work')
  await edit(phone, 'Write the report', NOTES, 'Two pages')
  // Both work on it as well: each count says 2, and there were three sessions.
  await focusOn(page, 'Write the summary')
  await focusOn(phone, 'Write the report')
  for (const one of [page, phone, page]) await sync(one)
  for (const one of [page, phone]) {
    expect(await task(one, 'Write the summary')).toMatchObject({
      notes: 'Two pages',
      tag: 'work',
      completedPomodoros: 3,
    })
    expect((await stateOf(one)).sessions.filter(({ taskId }) => taskId !== null)).toHaveLength(4)
  }

  // The same field: one shows on both, the other can be put back.
  await edit(page, 'Write the summary', TITLE, 'From the computer')
  await edit(phone, 'Write the summary', TITLE, 'From the phone')
  for (const one of [page, phone, page]) await sync(one)
  const shown = (await titles(page)).find((title) => title.startsWith('From'))
  expect(await titles(phone)).toContain(shown)
  const other = shown === 'From the phone' ? 'From the computer' : 'From the phone'
  await openPanel(page)
  await panel(page)
    .getByRole('button', { name: new RegExp(`^Put back ${other}`) })
    .first()
    .click()
  await expect(panel(page).getByRole('status')).toContainText('Put back')
  await expect.poll(() => titles(page)).toContain(other)
  await sync(page)
  await sync(phone)
  expect(await titles(phone)).toContain(other)
  await phone.context().close()
})

test('tasks moved here and added there are all there, in one order', async ({ page, browser }) => {
  await openOldState(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  await page.getByLabel('Task title').fill('Water the plants')
  await page.getByRole('button', { name: 'Add' }).click()
  await act(page, 'Water the plants', 'Move up')
  await phone.getByLabel('Task title').fill('Buy bread')
  await phone.getByRole('button', { name: 'Add' }).click()
  for (const one of [page, phone, page]) await sync(one)
  const order = await titles(page)
  expect(await titles(phone)).toEqual(order)
  expect(order).toHaveLength(6)
  expect(order.indexOf('Water the plants')).toBeLessThan(order.indexOf('Write the report'))
  await phone.context().close()
})

test('a task deleted here is not brought back by the night that passed there', async ({
  page,
  browser,
}) => {
  await openOldState(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  await page.getByRole('button', { name: 'Actions for Write the report' }).click()
  await page.getByRole('button', { name: 'Delete' }).click()
  await page.getByRole('button', { name: 'Yes, delete it' }).click()
  await sync(page)

  // The phone rolls the plan over at midnight, before it hears of it.
  await phone.context().setOffline(true)
  await phone.clock.fastForward('20:00:00')
  await expect
    .poll(async () => (await task(phone, 'Write the report'))?.plannedFor)
    .toBe('2026-12-29')
  await phone.context().setOffline(false)
  await sync(phone)
  await sync(page)
  for (const one of [page, phone]) expect(await titles(one)).not.toContain('Write the report')
  await expect(phone.getByRole('button', { name: 'Write the report', exact: true })).toHaveCount(0)
  await phone.context().close()
})

test('a form that is open keeps what was typed when its task changes or goes elsewhere', async ({
  page,
  browser,
}) => {
  await openOldState(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  // Another tab of the computer syncs while the form is open in this one.
  const other = await page.context().newPage()
  await other.goto('/')
  await act(page, 'Write the report', 'Edit')
  await page.getByLabel(NOTES).fill('Half a thou')

  await edit(phone, 'Write the report', TITLE, 'Write the summary')
  await phone.getByRole('checkbox', { name: 'Complete Write the summary' }).click()
  await sync(phone)
  await sync(other)
  await expect.poll(() => task(page, 'Write the summary')).toMatchObject({ status: 'done' })
  await expect(page.getByLabel(NOTES)).toHaveValue('Half a thou')
  await page.getByLabel(NOTES).pressSequentially('ght')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect
    .poll(() => task(page, 'Write the summary'))
    .toMatchObject({ status: 'done', notes: 'Half a thought', tag: null })

  // Deleted there while it is edited here: said, and put back by saving.
  await act(page, 'Sort the photos', 'Edit')
  await page.getByLabel(NOTES).fill('Those of 2019')
  await sync(phone)
  await phone.getByRole('button', { name: 'Actions for Sort the photos' }).click()
  await phone.getByRole('button', { name: 'Delete' }).click()
  await phone.getByRole('button', { name: 'Yes, delete it' }).click()
  await sync(phone)
  await sync(other)
  await expect(page.getByText(/deleted elsewhere/)).toBeVisible()
  await page.getByRole('button', { name: 'Save' }).click()
  await sync(other)
  await sync(phone)
  expect(await task(phone, 'Sort the photos')).toMatchObject({ notes: 'Those of 2019' })
  await phone.context().close()
})

test('a file imported while connected replaces the data after a question, and its undo keeps what came since', async ({
  page,
  browser,
}) => {
  await openOldState(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  const backup = {
    app: 'basilico',
    version: 1,
    exportedAt: 0,
    settings: savedState.settings,
    sessions: [],
    tasks: [{ ...savedState.tasks[0]!, id: 'imported', title: 'From a file' }],
  }
  await openPanel(page)
  await expect(page.getByText(/changes on your other devices too/)).toBeVisible()
  await page.locator('input[type="file"]').setInputFiles({
    name: 'backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(backup)),
  })
  await expect(page.getByText(/Imported 0 sessions and 1 tasks/)).toBeVisible()
  await syncNow(page)
  // Nothing is deleted on the other devices before the answer.
  await expect(panel(page).getByText(/This sync would delete/)).toBeVisible()
  await sync(phone)
  expect(await titles(phone)).toContain('Write the report')

  await agree(page)
  // The other device asks as well, before most of what it has goes.
  await openPanel(phone)
  await syncNow(phone)
  await agree(phone)
  await go(phone, 'Timer')
  expect(await titles(phone)).toEqual(['From a file'])

  // What came since, from another device: the undo is not about it.
  await phone.getByLabel('Task title').fill('Buy bread')
  await phone.getByRole('button', { name: 'Add' }).click()
  await sync(phone)
  await syncNow(page)
  expect(await titles(page)).toEqual(['From a file', 'Buy bread'])
  await page.getByRole('button', { name: 'Undo' }).click()
  await expect
    .poll(async () => (await titles(page)).toSorted())
    .toEqual(['Buy bread', ...savedState.tasks.map(({ title }) => title)].toSorted())
  expect((await stateOf(page)).sessions).toEqual(savedState.sessions)
  await syncNow(page)
  await sync(phone)
  expect(await titles(phone)).toEqual(await titles(page))
  await phone.context().close()
})

test('erasing everything forgets the storage first, and leaves the copy there', async ({
  page,
}) => {
  await openOldState(page)
  await connect(page)
  const code = await copySetupCode(page)
  await page.getByRole('button', { name: 'Erase', exact: true }).click()
  await page.getByRole('button', { name: 'Yes, erase it all' }).click()
  await expect(page.getByText(/^Data erased here\. The copy on your storage/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Set up your storage' })).toBeVisible()
  const calls = github.calls.length
  await page.reload()
  await go(page, 'Timer')
  await expect(page.getByText('Nothing planned for today.')).toBeVisible()
  await page.clock.fastForward('02:00')
  await page.waitForTimeout(300)
  expect(github.calls).toHaveLength(calls)
  expect(await dumpStorage(page)).not.toMatch(/Write the report|me\/data/)
  await useCode(page, code)
  expect((await titles(page)).toSorted()).toEqual(
    savedState.tasks.map(({ title }) => title).toSorted(),
  )
})

test('a phase that runs keeps its length and its behaviour when other settings come', async ({
  page,
  browser,
}) => {
  await openOldState(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  await phone.getByRole('button', { name: 'Start', exact: true }).click()
  await go(page, 'Settings')
  await page.getByRole('radio', { name: /25 \/ 5/ }).click()
  await page.getByRole('radio', { name: /^Flowtime/ }).click()
  await sync(page)
  await sync(phone)
  const { settings, timer } = await stateOf(phone)
  expect(settings).toMatchObject({ mode: 'flowtime', durations: { focus: 25 } })
  expect(timer).toMatchObject({ status: 'running', plannedMs: 50 * 60_000 })
  await expect(phone.getByRole('timer')).toContainText('49:')
  // It ends at zero, as it was started to.
  await phone.clock.fastForward('50:01')
  await expect(phone.getByText('How did that session go?')).toBeVisible()
  expect((await stateOf(phone)).sessions).toHaveLength(3)
  await phone.context().close()
})

test('two tabs and a sync at the same time lose nothing', async ({ page, browser }) => {
  await openOldState(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  await go(page, 'Timer')
  const other = await page.context().newPage()
  await other.goto('/')
  await openPanel(other)
  const added: string[] = []
  for (let round = 0; round < 4; round++) {
    await phone.getByLabel('Task title').fill(`phone ${round}`)
    await phone.getByRole('button', { name: 'Add' }).click()
    added.push(`phone ${round}`, `tab ${round}`)
    await sync(phone)
    await panel(other).getByRole('button', { name: 'Sync now' }).click()
    await page.getByLabel('Task title').fill(`tab ${round}`)
    await page.getByRole('button', { name: 'Add' }).click()
    await syncNow(other)
  }
  await sync(phone)
  for (const one of [page, other, phone]) {
    expect((await titles(one)).toSorted()).toEqual(
      [...added, ...savedState.tasks.map(({ title }) => title)].toSorted(),
    )
  }
  await expect(page.getByRole('button', { name: 'phone 3', exact: true })).toBeVisible()
  await phone.context().close()
})

test('a session that is damaged here never replaces nor deletes the good copy', async ({
  page,
  browser,
}) => {
  await openOldState(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  await phone.goto('/robots.txt')
  await phone.evaluate(
    (name) =>
      new Promise<void>((resolve) => {
        const request = indexedDB.open('basilico-store')
        request.addEventListener('success', () => {
          const change = request.result.transaction('kv', 'readwrite')
          const store = change.objectStore('kv')
          const read = store.get(name)
          read.addEventListener('success', () => {
            const saving = JSON.parse(String(read.result)) as {
              state: { sessions: { outcome: string }[] }
            }
            saving.state.sessions[1]!.outcome = 'half'
            store.put(JSON.stringify(saving), name)
          })
          change.addEventListener('complete', () => {
            request.result.close()
            resolve()
          })
        })
      }),
    NAME,
  )
  await phone.goto('/')
  await openPanel(phone)
  await syncNow(phone)
  const warning = phone.getByText(/^1 damaged session\(s\) or task\(s\)/)
  await expect(warning).toBeVisible()
  await go(phone, 'Timer')
  await go(phone, 'Settings')
  await expect(warning).toBeVisible()
  await sync(page)
  expect((await stateOf(page)).sessions).toEqual(savedState.sessions)
  await phone.context().close()
})
