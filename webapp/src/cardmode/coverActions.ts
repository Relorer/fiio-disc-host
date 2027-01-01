/**
 * Removing a track's cover after the listener confirmed it.
 *
 * The source is resolved fresh twice: once for the plan shown in the
 * confirmation and again under the destination-path lock, so a changed
 * source or sidecar path cancels instead of deleting the wrong file. Only a
 * private `<stem>.jpg/.jpeg/.png/.webp` sidecar is deleted, exactly one active
 * file; a shared folder/album cover stays on the card and is hidden for this
 * track in this browser. A cached copy without a card file deletes only the
 * copy, and embedded art stays readable. A failed DELETE leaves the shown
 * cover and lookup status untouched.
 */
import type { HostListing } from '../lib/hostFolderRead'
import { bumpCoverVersions, withCoverPathLock } from '../lib/coverCoord'
import { markCoverRemoved } from '../lib/mediaLookup'
import { coverCacheInfo, forgetCover } from '../stores/enrichment'
import { deleteCardFile } from '../stores/hostState'
import { forgetCardCover, resolveCardCover, whenCardIndexIdle } from './client'
import { basename, fileStem } from './scan'

export interface CoverTrack {
  path: string
  album?: string | null
  artist?: string | null
}

export type CoverRemovalAction = 'delete' | 'hide' | 'forget' | 'embedded' | 'unavailable'
export type CoverRemovalSource = 'embedded' | 'sidecar' | 'album' | 'cached' | 'absent' | 'unknown'

export interface CoverRemovalPlan {
  /** What removing will do: delete a private file, hide a shared cover, or drop only the cached copy. */
  action: CoverRemovalAction
  /** Where the shown cover comes from. */
  source: CoverRemovalSource
  /** The sidecar file involved (the delete target or the shared file kept), else null. */
  path: string | null
  /** True when the sidecar belongs to the folder or several tracks and must not be deleted. */
  shared: boolean
  /** Cached member path when the track inherits an album picture from another track. */
  memberPath: string | null
}

export interface CoverRemovalOptions {
  /** Resolve options forwarded to the fresh cover check. */
  fetchImpl?: typeof fetch
  readFolder?: (path: string) => Promise<HostListing>
  signal?: AbortSignal
  /** The plan the listener confirmed; a changed source or path cancels the removal. */
  expected?: CoverRemovalPlan | null
  /** Test seam; defaults to the host store's DELETE helper. */
  deleteFile?: (path: string) => Promise<boolean>
}

export type RemoveCoverOutcome =
  'deleted' | 'hidden' | 'forgotten' | 'embedded' | 'cancelled' | 'unavailable' | 'failed'

export interface RemoveCoverResult {
  outcome: RemoveCoverOutcome
  /** The fresh plan the outcome was decided from. */
  plan: CoverRemovalPlan
}

function isPrivateStemCover(trackPath: string, sidecarPath: string): boolean {
  const dir = trackPath.slice(0, trackPath.lastIndexOf('/') + 1).toLowerCase()
  const sidecarDir = sidecarPath.slice(0, sidecarPath.lastIndexOf('/') + 1).toLowerCase()
  if (dir !== sidecarDir) return false
  const stem = fileStem(basename(trackPath)).toLowerCase()
  const name = basename(sidecarPath).toLowerCase()
  return name === `${stem}.jpg` || name === `${stem}.jpeg` || name === `${stem}.png` || name === `${stem}.webp`
}

function samePlan(a: CoverRemovalPlan, b: CoverRemovalPlan): boolean {
  return (
    a.action === b.action &&
    a.source === b.source &&
    a.path === b.path &&
    a.shared === b.shared &&
    a.memberPath === b.memberPath
  )
}

/** Resolves what removing this track's cover would touch, for the confirmation. */
export async function planCoverRemoval(
  track: CoverTrack,
  options: Pick<CoverRemovalOptions, 'fetchImpl' | 'readFolder' | 'signal'> = {},
): Promise<CoverRemovalPlan> {
  const resolved = await resolveCardCover(track.path, {
    fresh: true,
    fetchImpl: options.fetchImpl,
    readFolder: options.readFolder,
    signal: options.signal,
  })
  if (resolved.source === 'embedded') {
    return { action: 'embedded', source: 'embedded', path: null, shared: false, memberPath: null }
  }
  if (resolved.source === 'unknown') {
    return { action: 'unavailable', source: 'unknown', path: null, shared: false, memberPath: null }
  }
  if (resolved.source === 'sidecar') {
    if (!resolved.shared && isPrivateStemCover(track.path, resolved.path)) {
      return { action: 'delete', source: 'sidecar', path: resolved.path, shared: false, memberPath: null }
    }
    return { action: 'hide', source: 'sidecar', path: resolved.path, shared: true, memberPath: null }
  }
  const cached = coverCacheInfo({ path: track.path, album: track.album ?? null, artist: track.artist ?? null })
  if (cached.own) return { action: 'forget', source: 'cached', path: null, shared: false, memberPath: null }
  if (cached.member) {
    return { action: 'hide', source: 'album', path: null, shared: false, memberPath: cached.member }
  }
  return { action: 'hide', source: 'absent', path: null, shared: false, memberPath: null }
}

/**
 * Removes a track's cover. Pass the confirmed `expected` plan to have the
 * source and path re-checked after confirmation; any change cancels.
 */
export async function removeTrackCover(
  track: CoverTrack,
  options: CoverRemovalOptions = {},
): Promise<RemoveCoverResult> {
  const initial = await planCoverRemoval(track, options)
  if (options.expected && !samePlan(options.expected, initial)) return { outcome: 'cancelled', plan: initial }
  if (initial.action === 'embedded') return { outcome: 'embedded', plan: initial }
  if (initial.action === 'unavailable') return { outcome: 'unavailable', plan: initial }

  const lockPath = initial.path ?? track.path
  return withCoverPathLock(lockPath, async () => {
    const fresh = await planCoverRemoval(track, options)
    if (!samePlan(initial, fresh)) return { outcome: 'cancelled', plan: fresh }
    if (options.expected && !samePlan(options.expected, fresh)) return { outcome: 'cancelled', plan: fresh }
    if (fresh.action === 'embedded') return { outcome: 'embedded', plan: fresh }
    if (fresh.action === 'unavailable') return { outcome: 'unavailable', plan: fresh }

    if (fresh.action === 'delete') {
      const filePath = fresh.path
      if (!filePath) return { outcome: 'unavailable', plan: fresh }
      const deleted = await (options.deleteFile ?? deleteCardFile)(filePath)
      if (!deleted) return { outcome: 'failed', plan: fresh }
      markCoverRemoved(track.path)
      bumpCoverVersions(track.path, filePath)
      await forgetCover(track.path)
      forgetCardCover(track.path)
      forgetCardCover(filePath)
      // Let the existing incremental index update drop the sidecar from the
      // snapshot, cardPaths and the library rows before reporting completion.
      await whenCardIndexIdle()
      return { outcome: 'deleted', plan: fresh }
    }

    if (fresh.action === 'forget') {
      markCoverRemoved(track.path)
      bumpCoverVersions(track.path)
      await forgetCover(track.path)
      forgetCardCover(track.path)
      return { outcome: 'forgotten', plan: fresh }
    }

    // Shared sidecar, inherited album picture or a cached fallback without a
    // card file: hide it in this browser only; the file and neighbours stay.
    markCoverRemoved(track.path)
    bumpCoverVersions(track.path)
    forgetCardCover(track.path)
    return { outcome: 'hidden', plan: fresh }
  })
}
