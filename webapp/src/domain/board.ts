// Lamport clock per replica. Keep tombstones in snapshots so stale copies
// cannot resurrect objects. IDs are never reused, including after deletion.
export function boardReplica(
  author: string,
  apply: (raw: string) => boolean,
  save?: (id: string, raw: string, deleted: boolean) => void,
) {
  const versions = new Map<string, { time: number; by: string; deleted: boolean; raw: string }>()
  let clock = 0
  function merge(raw: string) {
    if (raw.length > 32000) return false
    try {
      const { time, by, value } = JSON.parse(raw) as { time: number; by: string; value: string }
      if (
        !Number.isSafeInteger(time) ||
        time <= 0 ||
        time >= Number.MAX_SAFE_INTEGER ||
        typeof by !== 'string' ||
        !/^[a-f0-9]{32}$/.test(by) ||
        typeof value !== 'string'
      )
        return false
      const { id, remove } = JSON.parse(value) as { id: string; remove?: boolean }
      if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) return false
      const deleted = remove === true
      if (remove !== undefined && !deleted) return false
      const old = versions.get(id)
      if (old) {
        if (old.deleted && !deleted) return false
        if (old.deleted === deleted && (old.time > time || (old.time === time && old.by >= by))) return false
      }
      if (!apply(value)) return false
      versions.set(id, { time, by, deleted, raw })
      save?.(id, raw, deleted)
      clock = Math.max(clock, time)
      return true
    } catch {
      return false
    }
  }
  return {
    merge,
    change(value: string) {
      const raw = JSON.stringify({ time: clock + 1, by: author, value })
      return merge(raw) ? raw : undefined
    },
    snapshot: () => Array.from(versions.values(), (v) => v.raw),
  }
}
