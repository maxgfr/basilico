import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { withLock } from './lock'

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'basilico-'))
})
afterEach(() => rmSync(dir, { recursive: true }))

/** Another process that adds one to the number in `file`, slowly, under the lock. */
const addOne = (file: string) =>
  new Promise<number | null>((done, fail) => {
    const script = `
      import { readFileSync, writeFileSync } from 'node:fs'
      import { withLock } from ${JSON.stringify(new URL('./lock.ts', import.meta.url).href)}
      withLock(${JSON.stringify(file)}, () => {
        const n = Number(readFileSync(${JSON.stringify(file)}, 'utf8'))
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30)
        writeFileSync(${JSON.stringify(file)}, String(n + 1))
      })`
    const child = spawn(process.execPath, ['--input-type=module', '-e', script])
    child.on('error', fail)
    child.on('close', done)
  })

it('lets commands started together change the state one after the other', async () => {
  const file = join(dir, 'state.json')
  writeFileSync(file, '0')
  expect(await Promise.all([1, 2, 3, 4].map(() => addOne(file)))).toEqual([0, 0, 0, 0])
  expect(readFileSync(file, 'utf8')).toBe('4')
  expect(existsSync(`${file}.lock`)).toBe(false)
}, 20_000)

it('passes over the lock of a command that was killed', () => {
  const file = join(dir, 'state.json')
  // No process has this number.
  writeFileSync(`${file}.lock`, '2147483646')
  expect(withLock(file, () => 'done')).toBe('done')
  expect(existsSync(`${file}.lock`)).toBe(false)
})

it('gives the lock back when the command throws', () => {
  const file = join(dir, 'state.json')
  expect(() =>
    withLock(file, () => {
      throw new Error('no')
    }),
  ).toThrow('no')
  expect(existsSync(`${file}.lock`)).toBe(false)
})
