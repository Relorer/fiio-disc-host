import type { PickedFile } from './dropFiles'

const utf8 = new TextEncoder()
const pad = (size: number) => new Uint8Array((512 - (size % 512)) % 512)

// POSIX tar: headers and alignment bytes are small. File parts remain backed
// by the selected files, including when a peer requests a slice across entries.
function header(path: string, size: number, type: '0' | '5' | 'x', mtime: number) {
  const out = new Uint8Array(512)
  function put(at: number, text: string) {
    out.set(utf8.encode(text), at)
  }
  function octal(at: number, n: number, width: number) {
    put(at, n.toString(8).padStart(width - 1, '0'))
  }
  put(0, path)
  octal(100, type === '5' ? 0o755 : 0o644, 8)
  octal(108, 0, 8)
  octal(116, 0, 8)
  octal(124, size, 12)
  octal(136, mtime, 12)
  out.fill(32, 148, 156)
  put(156, type)
  put(257, 'ustar\x0000')
  octal(
    148,
    out.reduce((sum, n) => sum + n, 0),
    7,
  )
  out[154] = 0
  return out
}

function pax(key: string, value: string) {
  const body = ' ' + key + '=' + value + '\n'
  const bytes = utf8.encode(body).length
  let n = bytes + 1
  while (n !== bytes + String(n).length) n = bytes + String(n).length
  return String(n) + body
}

export function boardFolders(files: PickedFile[], empty: string[] = []) {
  const groups = new Map<string, BlobPart[]>()
  const result: File[] = []
  const seen = new Set<string>()
  function add(path: string, file?: File) {
    const parts = path.split('/')
    const root = parts[0]
    if (
      !root ||
      parts.some((part) => !part || part === '.' || part === '..' || /[\\:]/.test(part) || part.includes('\0')) ||
      seen.has(path)
    )
      throw Error('Invalid folder path')
    seen.add(path)
    const archive = groups.get(root) ?? []
    groups.set(root, archive)
    const size = file?.size ?? 0
    const time = Math.max(0, Math.floor((file?.lastModified ?? Date.now()) / 1000))
    const full = file ? path : path + '/'
    const extended = full.length > 99 || /[^ -~]/.test(full)
    const large = size >= 8 ** 11
    if (extended || large) {
      const attrs = utf8.encode((extended ? pax('path', full) : '') + (large ? pax('size', String(size)) : ''))
      archive.push(header('PaxHeader', attrs.length, 'x', time), attrs, pad(attrs.length))
    }
    archive.push(header(extended ? 'entry-' + String(seen.size) : full, large ? 0 : size, file ? '0' : '5', time))
    if (file) archive.push(file, pad(size))
  }
  for (const { path, file } of files) {
    if (path.includes('/')) add(path, file)
    else result.push(file)
  }
  for (const path of empty) add(path)
  for (const [name, parts] of groups) {
    parts.push(new Uint8Array(1024))
    result.push(new File(parts, name + '.tar', { type: 'application/x-tar' }))
  }
  return result
}
