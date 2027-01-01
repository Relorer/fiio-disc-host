import { encodeCardPath, type ManifestEntry } from '../cardmode/scan'
import { boardFolders } from '../lib/boardFolder'
import { readHostFolder } from '../lib/hostFolderRead'
import type { PickedFile } from '../lib/dropFiles'
import { parentHostPath, type HostSelectionItem } from '../domain/hostFiles'

/** Reuse the board's POSIX archive writer. Response blobs remain browser-backed
 * instead of accumulating file bytes in JS. Fetch one file at a time so this
 * works over the paired USB stream as well as over Wi-Fi. */
export async function collectHostArchive(
  selection: readonly HostSelectionItem[],
  signal: AbortSignal,
  progress: (name: string) => void,
): Promise<File> {
  const first = selection[0]
  if (!first) throw Error('Empty selection')
  const parent = parentHostPath(first.path)
  const selected = new Set(selection.map((item) => item.path))
  const files: PickedFile[] = []
  const directories: string[] = []
  const singleFolder = selection.length === 1 && first.isDir
  const root = singleFolder ? first.name : 'Card'
  async function visit(folder: string, prefix: string, top = false) {
    signal.throwIfAborted()
    const listing = await readHostFolder(folder)
    if (listing.legacy) throw Error('Folder listings unavailable')
    for (const entry of listing.entries) {
      if (top && !selected.delete(entry.path)) continue
      signal.throwIfAborted()
      progress(entry.name)
      const path = top && singleFolder ? root : prefix + '/' + entry.name
      if (entry.is_dir) {
        directories.push(path)
        await visit(entry.path, path)
      } else {
        files.push({ path, file: await readFile(entry, signal) })
      }
    }
  }
  await visit(parent, root, true)
  signal.throwIfAborted()
  if (selected.size) throw Error('Selection changed')
  const [archive] = boardFolders(files, directories)
  if (!archive) throw Error('Empty archive')
  return archive
}

async function readFile(entry: ManifestEntry, signal: AbortSignal) {
  const response = await fetch('/files' + encodeCardPath(entry.path), { cache: 'no-store', signal })
  if (!response.ok) throw Error(String(response.status))
  const blob = await response.blob()
  if (blob.size !== entry.size) throw Error('File changed during download')
  return new File([blob], entry.name, { lastModified: entry.mtime * 1000 })
}

export async function downloadHostArchive(
  selection: readonly HostSelectionItem[],
  signal: AbortSignal,
  progress: (name: string) => void,
) {
  const archive = await collectHostArchive(selection, signal, progress)
  const link = document.createElement('a')
  link.download = archive.name
  link.href = URL.createObjectURL(archive)
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 60000)
}
