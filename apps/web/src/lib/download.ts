export function download(filename: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  // Later, not now: Safari has not started reading it yet.
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
