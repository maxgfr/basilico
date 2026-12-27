import { useRef, useState } from 'react'
import { dayKey, parseBackup, toCsv, toOpenPomodoro } from '@basilico/core'
import { useApp } from '../../store/app'
import { Button } from '../../ui/Button'
import { Row, Section } from '../../ui/Form'
import { download } from '../../lib/download'
import { storageIsFallback } from '../../platform/storage'
import { sync, wasSetUp } from '../../sync/switch'

const stamp = () => dayKey(Date.now())

export function DataSection({
  synced,
  onErased,
}: {
  /** Whether there is a copy on a storage of the user's own. */
  synced: boolean
  onErased: () => void
}) {
  const sessions = useApp((s) => s.sessions)
  const tasks = useApp((s) => s.tasks)
  const exportBackup = useApp((s) => s.exportBackup)
  const replaceAll = useApp((s) => s.replaceAll)
  const clearEverything = useApp((s) => s.clearEverything)
  const replaced = useApp((s) => s.replaced)
  const undoReplace = useApp((s) => s.undoReplace)

  const fileInput = useRef<HTMLInputElement>(null)
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const [confirmingReset, setConfirmingReset] = useState(false)

  /** What localkeep keeps here of the data goes first: were it left, "erased" would not be true. */
  const eraseAll = async () => {
    setConfirmingReset(false)
    const wasSynced = sync.isSetUp()
    let isLeft = false
    try {
      await sync.forget()
    } catch {
      // The browser opens no database at all: what is here is elsewhere, and can go.
      isLeft = !wasSynced && storageIsFallback()
      if (!isLeft) {
        setMessage({
          tone: 'error',
          text: 'Nothing was erased: the browser would not let go of the copies kept for the sync. Close the other tabs of basilico, then try again.',
        })
        return
      }
    }
    clearEverything()
    onErased()
    setMessage({
      tone: 'ok',
      text: isLeft
        ? 'What this page holds is erased. The browser does not open its database: what it may have saved there before is still there.'
        : wasSynced
          ? 'Data erased here. The copy on your storage and your other devices are as they were.'
          : 'Data erased.',
    })
  }

  const onImport = async (file: File) => {
    const result = parseBackup(await file.text())
    if (!result.ok) {
      setMessage({ tone: 'error', text: result.error })
      return
    }
    replaceAll(result.backup)
    setMessage({
      tone: 'ok',
      text: `Imported ${result.backup.sessions.length} sessions and ${result.backup.tasks.length} tasks.`,
    })
  }

  return (
    <Section
      id="data"
      title="Your data"
      description="Everything lives in this browser. Without a storage of your own, a regular export is the only real backup."
    >
      <Row
        label="Full backup"
        hint="Settings, tasks and history. This is the file you import back."
      >
        <Button
          onClick={() =>
            download(
              `basilico-${stamp()}.json`,
              JSON.stringify(exportBackup(Date.now()), null, 2),
              'application/json',
            )
          }
        >
          Export JSON
        </Button>
      </Row>

      <Row label="Session history" hint="For a spreadsheet: one row per session.">
        <Button
          variant="ghost"
          disabled={sessions.length === 0}
          // The byte-order mark is what makes Excel read the file as UTF-8.
          onClick={() =>
            download(`basilico-sessions-${stamp()}.csv`, `\uFEFF${toCsv(sessions)}`, 'text/csv')
          }
        >
          Export CSV
        </Button>
      </Row>

      <Row
        label="Open Pomodoro Format"
        hint="Interoperable with other tools that speak the format. Completed focus sessions only."
      >
        <Button
          variant="ghost"
          disabled={sessions.length === 0}
          onClick={() =>
            download(
              `basilico-openpomodoro-${stamp()}.json`,
              toOpenPomodoro(sessions, (id) => tasks.find((t) => t.id === id)?.title ?? null),
              'application/json',
            )
          }
        >
          Export
        </Button>
      </Row>

      <Row
        label="Import"
        hint={
          synced
            ? 'Replaces everything currently stored here. At the next sync, what it changes or leaves out changes on your other devices too.'
            : 'Replaces everything currently stored.'
        }
      >
        <>
          <input
            ref={fileInput}
            type="file"
            accept="application/json,.json"
            aria-label="Backup file to import"
            className="sr-only"
            // The button beside it opens it: a second, invisible stop on the
            // way through the page would only lose the keyboard.
            tabIndex={-1}
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) void onImport(file)
              e.target.value = ''
            }}
          />
          <Button onClick={() => fileInput.current?.click()}>Choose a file</Button>
        </>
      </Row>

      {message && (
        <output className={`text-sm ${message.tone === 'error' ? 'text-danger' : 'text-focus'}`}>
          {message.text}
        </output>
      )}

      {replaced && (
        <Row
          label="Changed your mind?"
          hint={`Puts back what was here before: ${replaced.sessions.length} sessions and ${replaced.tasks.length} tasks. Until this page is closed or reloaded.`}
        >
          <Button
            onClick={() => {
              // With a storage, some of what is here may come from another device.
              // Another tab may have set it up, and it may have been disconnected since.
              undoReplace(wasSetUp())
              setMessage({ tone: 'ok', text: 'Put back.' })
            }}
          >
            Undo
          </Button>
        </Row>
      )}

      <Row
        label="Erase everything"
        hint={`${sessions.length} sessions and ${tasks.length} tasks would be deleted for good.`}
        wide={confirmingReset}
      >
        {confirmingReset ? (
          <div className="flex items-center gap-2">
            <Button variant="danger" onClick={() => void eraseAll()}>
              Yes, erase it all
            </Button>
            <Button variant="ghost" onClick={() => setConfirmingReset(false)}>
              Cancel
            </Button>
          </div>
        ) : (
          <Button variant="danger" onClick={() => setConfirmingReset(true)}>
            Erase
          </Button>
        )}
      </Row>
    </Section>
  )
}
