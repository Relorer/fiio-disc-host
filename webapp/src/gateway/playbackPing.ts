/** Playback keep-alive: tells the selected Host that audio is still playing. */
import { gatewayFetch } from './address'

/**
 * POST /api/playback/ping through the existing Host transport (same-origin or
 * the hosted page's selected player, including the USB proxy), with the
 * browser's own address, scheme and credentials. The Host answers 204 with no
 * body; the response is returned untouched, and callers ignore failures.
 */
export function pingPlayback(signal?: AbortSignal): Promise<Response> {
  return gatewayFetch('/api/playback/ping', {
    method: 'POST',
    cache: 'no-store',
    ...(signal ? { signal } : {}),
  })
}
