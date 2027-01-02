/**
 * Why the automatic cover lookup failed for the track playing in this browser
 * on a Host media server. Shown as a quiet status next to the track with the
 * reason-specific hint; the retry itself stays in the track menu. Cleared on
 * success, removal, a track change and when a newer lookup starts a new result.
 */
import { computed, shallowRef } from 'vue'
import type { MessageKey } from '../i18n'

export type TrackCoverFailureReason =
  'no-mirrors' | 'search-failed' | 'no-results' | 'no-match' | 'thumbnails-failed' | 'timeout' | 'unknown' | 'error'

export interface TrackCoverFailure {
  path: string
  reason: TrackCoverFailureReason
}

const FAILURE_REASONS: readonly TrackCoverFailureReason[] = [
  'no-mirrors',
  'search-failed',
  'no-results',
  'no-match',
  'thumbnails-failed',
  'timeout',
  'unknown',
  'error',
]

const state = shallowRef<TrackCoverFailure | null>(null)

/** The automatic cover failure of the current track, if any. */
export const trackCoverFailure = computed(() => state.value)

export function isTrackCoverFailureReason(value: unknown): value is TrackCoverFailureReason {
  return typeof value === 'string' && (FAILURE_REASONS as readonly string[]).includes(value)
}

/** Remember the failure reason for a track; non-failure reasons are ignored. */
export function setTrackCoverFailure(path: string | null | undefined, reason: unknown): void {
  if (!path || !isTrackCoverFailureReason(reason)) return
  state.value = { path, reason }
}

/** Clear the status, or only when it belongs to the given track. */
export function clearTrackCoverFailure(path?: string | null): void {
  if (!state.value) return
  if (path && state.value.path !== path) return
  state.value = null
}

export function trackCoverFailureHintKey(reason: TrackCoverFailureReason): MessageKey {
  switch (reason) {
    case 'no-mirrors':
      return 'cover_status_no_mirrors'
    case 'search-failed':
      return 'cover_status_search_failed'
    case 'timeout':
      return 'cover_status_timeout'
    case 'no-results':
      return 'cover_status_no_results'
    case 'no-match':
      return 'cover_status_no_match'
    case 'thumbnails-failed':
      return 'cover_status_thumbnails_failed'
    case 'unknown':
      return 'cover_status_unknown'
    case 'error':
      return 'cover_status_error'
  }
}

/** Hints that point to the Invidious mirror settings offer that link too. */
export function trackCoverFailureOffersSettings(reason: TrackCoverFailureReason): boolean {
  return reason === 'no-mirrors' || reason === 'search-failed' || reason === 'timeout' || reason === 'error'
}
