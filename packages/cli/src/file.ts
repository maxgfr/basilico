import { readFileSync } from 'node:fs'

const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reads the state file. No file yet, or an empty one, is a fresh start.
 *
 * Anything else that cannot be read throws. Every command may write the
 * state back, `status` included: taken for an empty state, a damaged log would be
 * replaced by the defaults on the spot.
 */
export function readStateFile(path: string): unknown {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  if (text.trim() === '') return {}

  const state = JSON.parse(text) as unknown
  if (!isPlain(state)) throw new Error('not a state')
  for (const list of ['sessions', 'tasks']) {
    if (state[list] !== undefined && !Array.isArray(state[list])) {
      throw new Error(`"${list}" is not a list`)
    }
  }
  return state
}
