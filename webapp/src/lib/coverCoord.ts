/**
 * Serializes cover writes and deletions by destination path and gives every
 * track a monotonic version, so a late online-lookup result or a wantCover
 * response from before a removal can be discarded. No imports: safe to use
 * from both stores and card-mode modules.
 */
const versions = new Map<string, number>()
const lockQueues = new Map<string, Promise<void>>()

export function coverVersion(path: string): number {
  return versions.get(path) ?? 0
}

export function bumpCoverVersion(path: string): number {
  const next = coverVersion(path) + 1
  versions.set(path, next)
  return next
}

export function bumpCoverVersions(...paths: Array<string | null | undefined>): void {
  for (const path of new Set(paths.filter((value): value is string => Boolean(value)))) bumpCoverVersion(path)
}

/**
 * Runs `task` after earlier cover writes/deletes for the same destination
 * path settle. FAT names are case-insensitive, so the key is folded.
 */
export async function withCoverPathLock<T>(path: string, task: () => Promise<T>): Promise<T> {
  const key = path.toLowerCase()
  const previous = lockQueues.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => current)
  lockQueues.set(key, tail)
  await previous.catch(() => undefined)
  try {
    return await task()
  } finally {
    release()
    if (lockQueues.get(key) === tail) lockQueues.delete(key)
  }
}
