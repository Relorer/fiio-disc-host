/** Browser-local preferences. Storage can be unavailable (private windows,
 * blocked site data); every access tolerates that and the app still works.
 *
 * Sync hooks let the Host mirror `disc-player.*` preferences via /api/host/state
 * so switching between http:// and https:// keeps the user's browser settings. */
const SYNC_PREFIX = 'disc-player.'
const SYNC_EXCLUDED = new Set(['disc-player.gateway'])

const writeListeners = new Set<(key: string, value: string | null) => void>()
const syncListeners = new Set<() => void>()

export function isSyncablePreference(key: string): boolean {
  return key.startsWith(SYNC_PREFIX) && !SYNC_EXCLUDED.has(key)
}

export function onPreferenceWrite(listener: (key: string, value: string | null) => void): () => void {
  writeListeners.add(listener)
  return () => writeListeners.delete(listener)
}

export function onPreferencesSynced(listener: () => void): () => void {
  syncListeners.add(listener)
  return () => syncListeners.delete(listener)
}

export function collectLocalPreferences(): Record<string, string> {
  const out: Record<string, string> = {}
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key || !isSyncablePreference(key)) continue
      const val = localStorage.getItem(key)
      if (val !== null) out[key] = val
    }
  } catch {
    // Ignore storage errors.
  }
  return out
}

export function applySyncedPreferences(prefs: Record<string, string>): boolean {
  let changed = false
  try {
    for (const key of Object.keys(collectLocalPreferences())) {
      if (!(key in prefs)) {
        localStorage.removeItem(key)
        changed = true
      }
    }
    for (const [key, value] of Object.entries(prefs)) {
      if (!isSyncablePreference(key) || typeof value !== 'string') continue
      if (localStorage.getItem(key) !== value) {
        localStorage.setItem(key, value)
        changed = true
      }
    }
  } catch {
    // Ignore storage errors.
  }
  if (changed) {
    for (const listener of syncListeners) listener()
  }
  return changed
}

export function readPreference(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export function writePreference(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch {
    // Preference not persisted; the in-memory value still applies.
  }
  if (isSyncablePreference(key)) {
    for (const listener of writeListeners) listener(key, value)
  }
}

/** Per-tab state that survives a reload of the same tab only (sessionStorage). */
export function readTabState(key: string): string | null {
  try {
    return sessionStorage.getItem(key)
  } catch {
    return null
  }
}

export function writeTabState(key: string, value: string | null): void {
  try {
    if (value === null) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key, value)
  } catch {
    // Not kept: a reload then waits for an explicit Connect.
  }
}
