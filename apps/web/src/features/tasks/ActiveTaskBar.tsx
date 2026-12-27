import { useApp } from '../../store/app'
import { Pomodoros } from './Pomodoros'

/**
 * A reminder of what the running session is attributed to. Without it, per-task
 * stats fill up with sessions pinned to the wrong thing.
 */
export function ActiveTaskBar() {
  // Finished meanwhile, here or on another device, the task a focus was started
  // on still gets it.
  const task = useApp((s) => {
    const { status, mode, taskId } = s.timer
    const started = status !== 'idle' && mode === 'focus' ? taskId : null
    return s.tasks.find((t) => t.id === (s.activeTaskId ?? started)) ?? null
  })

  if (!task) {
    return (
      <p className="text-ink-600 px-4 text-center text-sm">
        No active task — this session won’t be attributed to anything.
      </p>
    )
  }

  return (
    <div className="text-ink-300 flex max-w-full flex-wrap items-center justify-center gap-x-3 gap-y-1 px-4 text-center text-sm">
      <span className="text-ink-600">Working on</span>
      <span className="text-ink-100 max-w-full truncate font-medium">{task.title}</span>
      <Pomodoros done={task.completedPomodoros} estimated={task.estimatedPomodoros} />
    </div>
  )
}
