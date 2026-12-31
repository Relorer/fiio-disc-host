/**
 * Host card file mutations and bounded text reads (docs/host-files.md):
 * selected WebDAV methods on /files plus conditional PUT. Plain transport; no
 * Vue, state or UI. Each call is one request and never retried.
 */
import { encodeCardPath } from '../cardmode/scan'
import { decodeHostText, TEXT_PREVIEW_LIMIT } from '../domain/hostFiles'

export type HostHttpFailure = 'conflict' | 'missing' | 'unsupported' | 'failed' | 'network' | 'incomplete' | 'validator'

export interface HostHttpResult {
  ok: boolean
  status: number | null
  failure?: HostHttpFailure
  etag?: string | null
}

export type HostTextRead =
  | { ok: true; text: string; etag: string | null; status: number }
  | {
      ok: false
      reason: Exclude<HostHttpFailure, 'validator' | 'incomplete' | 'unsupported'> | 'too-large' | 'not-text'
      status: number | null
    }

export function hostFileUrl(path: string): string {
  return `/files${encodeCardPath(path)}`
}

function etagOf(response: Response): string | null {
  const value = response.headers.get('etag')
  return value && value.trim() ? value.trim() : null
}

function failureForStatus(status: number): HostHttpFailure {
  if (status === 409 || status === 412 || status === 423) return 'conflict'
  if (status === 404) return 'missing'
  if (status === 405 || status === 501) return 'unsupported'
  if (status === 207) return 'incomplete'
  return 'failed'
}

function readFailureForStatus(status: number): 'missing' | 'failed' {
  return status === 404 ? 'missing' : 'failed'
}

async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // The body was already consumed or empty.
  }
}

async function mutate(
  url: string,
  init: RequestInit,
  successConflictStatuses: readonly number[] = [],
): Promise<HostHttpResult> {
  try {
    const response = await fetch(url, { ...init, cache: 'no-store' })
    if (response.ok && response.status !== 207) {
      const etag = etagOf(response)
      await discard(response)
      return { ok: true, status: response.status, etag }
    }
    const status = response.status
    await discard(response)
    const failure = successConflictStatuses.includes(status) ? 'conflict' : failureForStatus(status)
    return { ok: false, status, failure }
  } catch {
    return { ok: false, status: null, failure: 'network' }
  }
}

export function createFolderHttp(path: string): Promise<HostHttpResult> {
  return mutate(hostFileUrl(path), { method: 'MKCOL' }, [409, 412, 405])
}

export function createFileHttp(path: string, content = ''): Promise<HostHttpResult> {
  return mutate(hostFileUrl(path), {
    method: 'PUT',
    headers: { 'If-None-Match': '*', 'Content-Type': 'text/plain; charset=utf-8' },
    body: content,
  })
}

export function moveEntryHttp(from: string, to: string): Promise<HostHttpResult> {
  return mutate(hostFileUrl(from), {
    method: 'MOVE',
    headers: { Destination: hostFileUrl(to), Overwrite: 'F' },
  })
}

export function copyEntryHttp(from: string, to: string): Promise<HostHttpResult> {
  return mutate(hostFileUrl(from), {
    method: 'COPY',
    headers: { Destination: hostFileUrl(to), Overwrite: 'F' },
  })
}

export function deleteEntryHttp(path: string, recursive: boolean): Promise<HostHttpResult> {
  return mutate(hostFileUrl(path), {
    method: 'DELETE',
    headers: recursive ? { Depth: 'infinity' } : {},
  })
}

export async function readTextHttp(path: string, limit = TEXT_PREVIEW_LIMIT): Promise<HostTextRead> {
  try {
    const response = await fetch(hostFileUrl(path), { cache: 'no-store', headers: { Accept: 'text/plain' } })
    if (!response.ok) {
      const reason = response.status === 404 ? 'missing' : 'failed'
      const status = response.status
      await discard(response)
      return { ok: false, reason, status }
    }
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > limit) {
      await discard(response)
      return { ok: false, reason: 'too-large', status: response.status }
    }
    let bytes: Uint8Array
    const body = response.body
    if (body && typeof body.getReader === 'function') {
      const reader = body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          total += value.byteLength
          if (total > limit) {
            await reader.cancel()
            return { ok: false, reason: 'too-large', status: response.status }
          }
          chunks.push(value)
        }
      } finally {
        try {
          reader.releaseLock()
        } catch {
          // Already released by cancel.
        }
      }
      bytes = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        bytes.set(chunk, offset)
        offset += chunk.byteLength
      }
    } else {
      const buffer = await response.arrayBuffer()
      if (buffer.byteLength > limit) return { ok: false, reason: 'too-large', status: response.status }
      bytes = new Uint8Array(buffer)
    }
    const decoded = decodeHostText(bytes, limit)
    if (!decoded.ok) {
      return { ok: false, reason: decoded.problem, status: response.status }
    }
    return { ok: true, text: decoded.text, etag: etagOf(response), status: response.status }
  } catch {
    return { ok: false, reason: 'network', status: null }
  }
}

export function writeTextHttp(path: string, text: string, etag: string): Promise<HostHttpResult> {
  if (!etag) return Promise.resolve({ ok: false, status: null, failure: 'validator' })
  return mutate(hostFileUrl(path), {
    method: 'PUT',
    headers: { 'If-Match': etag, 'Content-Type': 'text/plain; charset=utf-8' },
    body: text,
  })
}

export { readFailureForStatus }
