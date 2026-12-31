/**
 * Host card file mutations wired to the shared refresh path. Each batch makes
 * one refreshCardAfterChange call with every successfully changed absolute path
 * (both endpoints of moves, directories and non-audio files) and old → new
 * paths for successful MOVE operations including rename. Uncertain responses
 * refresh affected parents too and are never replayed.
 */
import {
  copyEntryHttp,
  createFileHttp,
  createFolderHttp,
  deleteEntryHttp,
  moveEntryHttp,
  readTextHttp,
  writeTextHttp,
  type HostHttpFailure,
  type HostHttpResult,
  type HostTextRead,
} from '../gateway/hostFileActions'
import {
  destinationProblem,
  hostBaseName,
  hostNameProblem,
  joinHostPath,
  parentHostPath,
  TEXT_PREVIEW_LIMIT,
} from '../domain/hostFiles'
import { refreshCardAfterChange } from './hostState'

export type HostOpFailure = HostHttpFailure | 'invalid' | 'same'

export interface HostFailureItem {
  path: string
  name: string
  failure: HostOpFailure
  status: number | null
}

export interface HostBatchResult {
  /** Source paths whose operation succeeded (removed from selection for move/delete). */
  completed: string[]
  /** Destination paths created/moved/copied by this batch. */
  destinations: string[]
  /** Old → new paths for successful MOVE operations (including rename). */
  moved: Map<string, string>
  failed: HostFailureItem[]
  changed: Set<string>
  refreshed: boolean
}

export interface HostCreateResult {
  ok: boolean
  path: string
  status: number | null
  failure?: HostOpFailure
  refreshed: boolean
}

export interface HostTextSaveResult {
  ok: boolean
  status: number | null
  failure?: HostOpFailure
  etag?: string | null
  refreshed: boolean
}

function isUncertain(failure: HostHttpFailure | undefined, status: number | null): boolean {
  if (!failure) return false
  if (failure === 'network' || failure === 'incomplete') return true
  if (failure === 'failed' && (status === null || status >= 500)) return true
  return false
}

async function refreshOnce(changed: Set<string>, moves: Map<string, string>, removed?: string[]): Promise<boolean> {
  if (!changed.size) return false
  try {
    if (removed?.length) await refreshCardAfterChange(changed, moves, { removed: new Set(removed) })
    else await refreshCardAfterChange(changed, moves)
    return true
  } catch {
    return false
  }
}

function emptyBatch(): HostBatchResult {
  return { completed: [], destinations: [], moved: new Map(), failed: [], changed: new Set(), refreshed: false }
}

export async function transferHostEntries(
  paths: readonly string[],
  destinationFolder: string,
  mode: 'move' | 'copy',
): Promise<HostBatchResult> {
  const result = emptyBatch()
  const destination = destinationFolder.startsWith('/') ? destinationFolder : `/${destinationFolder}`
  const unique = [...new Set(paths)].filter(Boolean)
  const changed = new Set<string>()
  const moves = new Map<string, string>()

  for (const source of unique) {
    const name = hostBaseName(source)
    if (source === '/' || !source.startsWith('/')) {
      result.failed.push({ path: source, name, failure: 'invalid', status: null })
      continue
    }
    const target = joinHostPath(destination, name)
    const problem = destinationProblem([source], destination)
    if (problem === 'inside') {
      result.failed.push({ path: source, name, failure: 'invalid', status: null })
      continue
    }
    if (problem === 'same' || target === source) {
      result.failed.push({ path: source, name, failure: mode === 'move' ? 'same' : 'conflict', status: null })
      continue
    }
    const outcome: HostHttpResult =
      mode === 'move' ? await moveEntryHttp(source, target) : await copyEntryHttp(source, target)
    if (outcome.ok) {
      result.completed.push(source)
      result.destinations.push(target)
      changed.add(target)
      if (mode === 'move') {
        changed.add(source)
        moves.set(source, target)
      }
      continue
    }
    const failure = outcome.failure ?? 'failed'
    result.failed.push({ path: source, name, failure, status: outcome.status })
    if (isUncertain(failure, outcome.status)) {
      if (mode === 'move') {
        changed.add(source)
        changed.add(target)
      } else {
        changed.add(target)
      }
    }
  }

  result.changed = changed
  if (changed.size) {
    await refreshOnce(changed, moves)
    result.refreshed = true
  }
  result.moved = moves
  return result
}

export async function renameHostEntry(path: string, newName: string): Promise<HostBatchResult> {
  const result = emptyBatch()
  const parent = parentHostPath(path)
  const problem = hostNameProblem(newName, parent)
  if (problem) {
    result.failed.push({ path, name: hostBaseName(path), failure: 'invalid', status: null })
    return result
  }
  if (newName === hostBaseName(path)) return result
  const target = joinHostPath(parent, newName)
  const outcome = await moveEntryHttp(path, target)
  const changed = new Set<string>()
  const moves = new Map<string, string>()
  if (outcome.ok) {
    result.completed.push(path)
    result.destinations.push(target)
    changed.add(path)
    changed.add(target)
    moves.set(path, target)
    result.refreshed = true
  } else {
    const failure = outcome.failure ?? 'failed'
    result.failed.push({ path, name: hostBaseName(path), failure, status: outcome.status })
    if (isUncertain(failure, outcome.status)) {
      changed.add(path)
      changed.add(target)
    }
  }
  result.changed = changed
  if (changed.size) await refreshOnce(changed, moves)
  result.moved = moves
  return result
}

export async function deleteHostEntries(
  targets: readonly { path: string; isDirectory: boolean }[],
): Promise<HostBatchResult> {
  const result = emptyBatch()
  const changed = new Set<string>()
  const moves = new Map<string, string>()
  const seen = new Set<string>()
  for (const target of targets) {
    if (seen.has(target.path)) continue
    seen.add(target.path)
    const name = hostBaseName(target.path)
    if (!target.path.startsWith('/') || target.path === '/') {
      result.failed.push({ path: target.path, name, failure: 'invalid', status: null })
      continue
    }
    const outcome = await deleteEntryHttp(target.path, target.isDirectory)
    if (outcome.ok) {
      result.completed.push(target.path)
      changed.add(target.path)
      continue
    }
    const failure = outcome.failure ?? 'failed'
    result.failed.push({ path: target.path, name, failure, status: outcome.status })
    if (isUncertain(failure, outcome.status)) changed.add(target.path)
  }
  result.changed = changed
  if (changed.size) {
    await refreshOnce(changed, moves, result.completed)
    result.refreshed = true
  }
  return result
}

export async function createFolderAt(parent: string, name: string): Promise<HostCreateResult> {
  const problem = hostNameProblem(name, parent)
  const path = joinHostPath(parent, name)
  if (problem) return { ok: false, path, status: null, failure: 'invalid', refreshed: false }
  const outcome = await createFolderHttp(path)
  if (outcome.ok) {
    const refreshed = await refreshOnce(new Set([path]), new Map())
    return { ok: true, path, status: outcome.status, refreshed }
  }
  const failure = outcome.failure ?? 'failed'
  let refreshed = false
  if (isUncertain(failure, outcome.status)) {
    refreshed = await refreshOnce(new Set([path]), new Map())
  }
  return { ok: false, path, status: outcome.status, failure, refreshed }
}

export async function createFileAt(parent: string, name: string): Promise<HostCreateResult> {
  const problem = hostNameProblem(name, parent)
  const path = joinHostPath(parent, name)
  if (problem) return { ok: false, path, status: null, failure: 'invalid', refreshed: false }
  const outcome = await createFileHttp(path, '')
  if (outcome.ok) {
    const refreshed = await refreshOnce(new Set([path]), new Map())
    return { ok: true, path, status: outcome.status, refreshed }
  }
  const failure = outcome.failure ?? 'failed'
  let refreshed = false
  if (isUncertain(failure, outcome.status)) {
    refreshed = await refreshOnce(new Set([path]), new Map())
  }
  return { ok: false, path, status: outcome.status, failure, refreshed }
}

export async function saveHostText(path: string, text: string, etag: string): Promise<HostTextSaveResult> {
  if (!etag) return { ok: false, status: null, failure: 'validator', refreshed: false }
  const outcome = await writeTextHttp(path, text, etag)
  if (outcome.ok) {
    const refreshed = await refreshOnce(new Set([path]), new Map())
    return { ok: true, status: outcome.status, etag: outcome.etag ?? null, refreshed }
  }
  const failure = outcome.failure ?? 'failed'
  let refreshed = false
  if (isUncertain(failure, outcome.status)) {
    refreshed = await refreshOnce(new Set([path]), new Map())
  }
  return { ok: false, status: outcome.status, failure, refreshed }
}

export function readHostText(path: string, limit = TEXT_PREVIEW_LIMIT): Promise<HostTextRead> {
  return readTextHttp(path, limit)
}

export type { HostTextRead }
