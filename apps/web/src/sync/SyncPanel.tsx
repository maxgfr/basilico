import { useEffect, useRef, useState } from 'react'
import type { Settings } from '@basilico/core'
import { Button } from '../ui/Button'
import { sync } from './switch'

/**
 * A copy on a storage of the user's own: localkeep's panel, in the app's colours
 * (`index.css`). None of it runs before it is asked for.
 */
export function SyncPanel({
  theme,
  onChange,
}: {
  theme: Settings['theme']
  /** Whether a storage is set up, at each change of that. */
  onChange: (synced: boolean) => void
}) {
  const [open, setOpen] = useState(sync.isSetUp)
  const [failed, setFailed] = useState(false)
  /** What makes no sense on this device, and that the storage does not get. */
  const [leftOut, setLeftOut] = useState(0)
  const parent = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    let active = true
    let stop = () => {}
    sync.load().then(
      ({ countDamaged, keep, mountPanel }) => {
        if (!active || !parent.current) return
        const unmount = mountPanel(parent.current, keep, {
          lang: 'en',
          heading: 3,
          // basilico has its own export, just below.
          files: false,
          ...(theme === 'system' ? {} : { theme }),
        })
        const show = ({ ready, syncing, target }: typeof keep.state) => {
          if (ready) onChange(target !== undefined)
          if (!syncing) setLeftOut(target ? countDamaged() : 0)
        }
        show(keep.state)
        const leave = keep.subscribe(show)
        stop = () => {
          unmount()
          leave()
        }
      },
      () => {
        if (!active) return
        setFailed(true)
        setOpen(false)
      },
    )
    return () => {
      active = false
      stop()
    }
  }, [open, theme, onChange])

  return (
    <div className="flex flex-col items-start gap-3 text-sm">
      <p className="text-ink-300">
        Nothing leaves this device unless you set up a storage of your own: GitHub, GitLab,
        Codeberg, S3, WebDAV, or a folder of yours, synced by Google Drive or iCloud for example.
        Your sessions, tasks and timer settings are then encrypted first, and your other devices can
        share them. The running timer, the theme, sounds and alerts stay on each device.
      </p>
      {!open && (
        <Button
          onClick={() => {
            setFailed(false)
            setOpen(true)
          }}
        >
          Set up your storage
        </Button>
      )}
      {failed && (
        <p role="alert" className="text-danger">
          This part of basilico could not be loaded. Check the connection, or reload the page.
        </p>
      )}
      {leftOut > 0 && (
        <p role="status" className="text-danger">
          {leftOut} damaged session(s) or task(s) of this device are left out of the sync.
        </p>
      )}
      <div ref={parent} className="w-full empty:hidden" />
    </div>
  )
}
