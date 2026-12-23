import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { readStateFile } from './file'
import { run, type Io } from './run'

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'basilico-'))
})
afterEach(() => rmSync(dir, { recursive: true }))

const io = (path: string): Io => ({
  now: Date.UTC(2026, 6, 31, 9, 0, 0),
  uid: () => 'id',
  readState: () => readStateFile(path),
  writeState: (data) => writeFileSync(path, JSON.stringify(data)),
  readFile: (p) => readFileSync(p, 'utf8'),
})

it('starts from nothing when there is no file yet, or an empty one', () => {
  const path = join(dir, 'state.json')
  expect(run(['status'], io(path)).code).toBe(0)

  writeFileSync(path, '')
  expect(run(['status'], io(path)).code).toBe(0)
  expect(readStateFile(path)).toMatchObject({ sessions: [] })
})

it.each([
  ['cut short', '{"sessions":[{"id":"months of work"'],
  ['not a state', '[]'],
  ['without a readable log', '{"sessions":{"0":{"id":"a"}}}'],
  ['with a task that is not one', '{"sessions":[],"tasks":[null]}'],
])('leaves a state file it cannot read as it is: %s', (_, damaged) => {
  const path = join(dir, 'state.json')
  writeFileSync(path, damaged)

  for (const argv of [['status'], ['start'], ['tasks', 'add', 'Something']]) {
    const out = run(argv, io(path))
    expect(out.code).toBe(1)
    expect(out.stdout).toBe('')
    expect(out.stderr).toMatch(/cannot be read/)
    expect(readFileSync(path, 'utf8')).toBe(damaged)
  }
  expect(run(['help'], io(path)).code).toBe(0)
})

it('does not take a file it may not open for a missing one', () => {
  // A directory: there is something there, and it is not readable as a file.
  expect(() => readStateFile(dir)).toThrow(/EISDIR/)
})
