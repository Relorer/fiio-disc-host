/**
 * Web Worker entry for off-main-thread audio tag parsing.
 * Keeps scrolling and UI interaction smooth while indexing large TF cards.
 */
import { parseAudioTags, type AudioFormat, type AudioTags, type ParseOptions } from './tags'

interface ParseRequest {
  id: number
  format: AudioFormat
  head: Uint8Array
  tail: Uint8Array | null
  options?: ParseOptions
}

interface ParseResponse {
  id: number
  tags: AudioTags
}

self.onmessage = (event: MessageEvent<ParseRequest>) => {
  const { id, format, head, tail, options } = event.data
  const tags = parseAudioTags(format, head, tail, options)
  const response: ParseResponse = { id, tags }
  self.postMessage(response)
}
