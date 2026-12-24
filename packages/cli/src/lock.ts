import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** A command holds the lock for milliseconds: longer than this, its machine or its process stopped. */
const STALE_MS = 10_000
const RETRY_MS = 15

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code

/** Whether the command that made the lock is gone without taking it away. */
function abandoned(lock: string): boolean {
  try {
    if (Date.now() - statSync(lock).mtimeMs > STALE_MS) return true
    const pid = Number(readFileSync(lock, 'utf8'))
    // Being written: its number comes in a moment.
    if (!Number.isInteger(pid) || pid <= 0) return false
    process.kill(pid, 0)
    return false
  } catch (error) {
    // No such process. A lock given back meanwhile (ENOENT) is simply tried again.
    return errorCode(error) === 'ESRCH'
  }
}

/**
 * Runs one command, from reading the state to writing it back, with no other in between: two at
 * the same time (an agent and a status bar) would each write what they read, and one change
 * would be lost. The lock is a file beside the state.
 */
export function withLock<T>(path: string, command: () => T): T {
  const lock = `${path}.lock`
  const since = Date.now()
  try {
    mkdirSync(dirname(path), { recursive: true })
    for (;;) {
      try {
        writeFileSync(lock, String(process.pid), { flag: 'wx' })
        break
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error
        if (abandoned(lock) || Date.now() - since > STALE_MS) rmSync(lock, { force: true })
        else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_MS)
      }
    }
  } catch {
    // A folder that cannot be written: nothing can be lost there, and `status` still reads.
    return command()
  }
  try {
    return command()
  } finally {
    rmSync(lock, { force: true })
  }
}
