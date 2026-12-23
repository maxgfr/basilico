import { useEffect, useState } from 'react'
import { addDays, dayKey, startOfDay } from '@basilico/core'
import { useApp } from '../../store/app'

/** Slack after the deadline: a background `setTimeout` can fire ~1 s late. */
const DEADLINE_SLACK_MS = 60

/**
 * Longest wait before looking at the clock again. A timer does not run while the
 * machine sleeps, so one armed hours ahead for midnight would be hours late.
 */
const DAY_CHECK_MS = 60_000

/**
 * Display clock. Only runs while the page is visible and the timer is active: a
 * hidden tab burning CPU is exactly what gets it frozen by Chrome's Energy
 * Saver, and repainting off-screen is worth nothing anyway. The floating window
 * is the exception (`whileHidden`): it is there to be read from another tab.
 */
export function useNow(active: boolean, intervalMs = 250, whileHidden = false): number {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!active) return
    let id: ReturnType<typeof setInterval> | undefined

    const start = () => {
      if (id !== undefined || (!whileHidden && document.visibilityState !== 'visible')) return
      setNow(Date.now())
      id = setInterval(() => setNow(Date.now()), intervalMs)
    }
    const stop = () => {
      if (id === undefined) return
      clearInterval(id)
      id = undefined
    }
    const onVisibility = () =>
      whileHidden || document.visibilityState === 'visible' ? start() : stop()

    start()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [active, intervalMs, whileHidden])

  return now
}

/** The local day, for what is dated "today": the component is drawn again when it changes. */
export function useToday(): string {
  useApp((s) => s.today)
  return dayKey(Date.now())
}

/**
 * Drives the timer forward. Four complementary triggers:
 *
 * 1. a single `setTimeout` armed on the deadline — un-nested, so it escapes
 *    Chrome's intensive throttling and fires at worst a second late;
 * 2. visibility coming back, `pageshow` (bfcache) and window `focus`, which
 *    cover the case where the tab was frozen or the machine slept;
 * 3. midnight, on a page that stays in front the whole time;
 * 4. the display tick, as a net for when everything else failed.
 */
export function useTimerRuntime(): void {
  const tick = useApp((s) => s.tick)
  const status = useApp((s) => s.timer.status)
  const endsAt = useApp((s) => s.timer.endsAt)
  const running = status === 'running' || status === 'overtime'

  useEffect(() => {
    if (!running || endsAt === null) return
    const delay = Math.max(0, endsAt - Date.now()) + DEADLINE_SLACK_MS
    const id = setTimeout(() => tick(Date.now()), delay)
    return () => clearTimeout(id)
  }, [running, endsAt, tick])

  useEffect(() => {
    let id: ReturnType<typeof setTimeout>
    const arm = () => {
      const now = Date.now()
      const untilMidnight = addDays(startOfDay(now), 1) - now + DEADLINE_SLACK_MS
      id = setTimeout(
        () => {
          tick(Date.now())
          arm()
        },
        Math.min(untilMidnight, DAY_CHECK_MS),
      )
    }
    arm()
    return () => clearTimeout(id)
  }, [tick])

  useEffect(() => {
    const reconcile = () => tick(Date.now())
    const onVisibility = () => {
      if (document.visibilityState === 'visible') reconcile()
    }

    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pageshow', reconcile)
    window.addEventListener('focus', reconcile)
    reconcile()

    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pageshow', reconcile)
      window.removeEventListener('focus', reconcile)
    }
  }, [tick])
}
