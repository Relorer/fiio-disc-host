type Node = { kind: 'dir' } | { kind: 'file'; content: Buffer; etag: string; mtime: number }

function parentOf(path: string): string {
  if (path === '/') return '/'
  const slash = path.lastIndexOf('/')
  return slash <= 0 ? '/' : path.slice(0, slash)
}

function baseName(path: string): string {
  return path === '/' ? '/' : path.slice(path.lastIndexOf('/') + 1)
}

export function decodeUrlPath(url: URL): string {
  const raw = url.pathname.replace(/^\/files\/?/, '')
  const parts = raw
    .split('/')
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part)
      } catch {
        return part
      }
    })
  return parts.length ? `/${parts.join('/')}` : '/'
}

function hash(value: string): string {
  let h = 2166136261
  for (let i = 0; i < value.length; ++i) {
    h ^= value.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36)
}

export interface MockFileReply {
  status: number
  headers?: Record<string, string>
  body?: string | Buffer
}

/** Fictional in-memory card shared by the dev server and browser tests. */
export class MockHost {
  readonly nodes = new Map<string, Node>()
  version = 0

  constructor(image: Buffer) {
    this.mkdir('/Notes')
    this.mkdir('/Archive')
    this.mkdir('/Archive/Inner')
    this.mkdir('/Conflicts')
    this.mkdir('/Empty')
    this.mkdir('/Photos')
    this.writeFile('/Notes/readme.txt', 'Hello from the card\n', '"readme-v1"')
    this.writeFile('/Notes/plan.md', '# Plan\n')
    this.writeFile('/Archive/Inner/old.txt', 'old\n')
    this.writeFile('/Conflicts/plan.md', 'conflict\n')
    this.writeFile('/Photos/picture.png', image)
  }

  mkdir(path: string): void {
    if (path === '/') {
      this.nodes.set('/', { kind: 'dir' })
      return
    }
    const parent = parentOf(path)
    if (!this.nodes.has(parent)) this.mkdir(parent)
    this.nodes.set(path, { kind: 'dir' })
  }

  writeFile(path: string, content: string | Buffer, etag?: string): void {
    const parent = parentOf(path)
    if (!this.nodes.has(parent)) this.mkdir(parent)
    const buffer = Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(content, 'utf8')
    this.version++
    this.nodes.set(path, {
      kind: 'file',
      content: buffer,
      etag: etag ?? `"f${this.version}"`,
      mtime: 1_700_000_000 + this.version,
    })
  }

  removeTree(path: string): void {
    for (const key of [...this.nodes.keys()]) {
      if (key === path || key.startsWith(`${path}/`)) this.nodes.delete(key)
    }
  }

  treeKeys(path: string): [string, Node][] {
    return [...this.nodes.entries()].filter(([key]) => key === path || key.startsWith(`${path}/`))
  }

  children(dir: string): { name: string; path: string; is_dir: number; size: number; mtime: number }[] {
    const entries: { name: string; path: string; is_dir: number; size: number; mtime: number }[] = []
    for (const [path, node] of this.nodes) {
      if (path === dir || path === '/' || parentOf(path) !== dir) continue
      entries.push({
        name: baseName(path),
        path,
        is_dir: node.kind === 'dir' ? 1 : 0,
        size: node.kind === 'file' ? node.content.length : 0,
        mtime: node.kind === 'file' ? node.mtime : 1_700_000_000,
      })
    }
    return entries
  }

  manifestEntries() {
    const entries: { name: string; path: string; is_dir: number; size: number; mtime: number }[] = []
    for (const [path, node] of this.nodes) {
      if (path === '/') continue
      entries.push({
        name: baseName(path),
        path,
        is_dir: node.kind === 'dir' ? 1 : 0,
        size: node.kind === 'file' ? node.content.length : 0,
        mtime: node.kind === 'file' ? node.mtime : 1_700_000_000,
      })
    }
    return entries
  }

  etagFor(dir: string): string {
    return `"d${hash(JSON.stringify(this.children(dir)))}"`
  }

  contentType(path: string): string {
    if (/\.png$/i.test(path)) return 'image/png'
    if (/\.txt$/i.test(path)) return 'text/plain; charset=utf-8'
    if (/\.md$/i.test(path)) return 'text/markdown; charset=utf-8'
    const types: Record<string, string> = {
      svg: 'image/svg+xml',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      webp: 'image/webp',
      gif: 'image/gif',
      wav: 'audio/wav',
      mp3: 'audio/mpeg',
      flac: 'audio/flac',
      ogg: 'audio/ogg',
      mp4: 'video/mp4',
      webm: 'video/webm',
    }
    return types[path.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream'
  }

  handle(method: string, url: URL, headers: Record<string, string | undefined>, data?: Buffer | null): MockFileReply {
    const path = decodeUrlPath(url)
    if (path === '/' && method !== 'GET' && method !== 'HEAD') return { status: 403 }
    if (method === 'GET' && url.searchParams.get('list') === '1') {
      const node = this.nodes.get(path)
      if (!node || node.kind !== 'dir') return { status: 404, body: 'Missing folder' }
      const etag = this.etagFor(path)
      if (headers['if-none-match'] === etag) return { status: 304, headers: { ETag: etag } }
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: etag },
        body: JSON.stringify({ entries: this.children(path) }),
      }
    }

    if (method === 'GET' || method === 'HEAD') {
      const node = this.nodes.get(path)
      if (!node || node.kind !== 'file') return { status: 404, body: 'Missing file' }
      return {
        status: 200,
        headers: { 'Content-Type': this.contentType(path), ETag: node.etag, 'Cache-Control': 'no-store' },
        body: node.content,
      }
    }

    if (method === 'MKCOL') {
      if (this.nodes.has(path)) return { status: 409, body: 'Exists' }
      if (this.nodes.get(parentOf(path))?.kind !== 'dir') return { status: 409, body: 'Missing parent' }
      this.mkdir(path)
      this.version++
      return { status: 201 }
    }

    if (method === 'PUT') {
      const body = data ?? Buffer.alloc(0)
      const existing = this.nodes.get(path)
      const ifNoneMatch = headers['if-none-match']
      const ifMatch = headers['if-match']
      if (ifNoneMatch === '*' && existing) return { status: 412, body: 'Exists' }
      if (ifMatch) {
        if (!existing || existing.kind !== 'file' || existing.etag !== ifMatch) {
          return { status: 412, body: 'Version conflict' }
        }
        this.writeFile(path, body)
        const node = this.nodes.get(path)
        return { status: 204, headers: { ETag: node?.kind === 'file' ? node.etag : '"f0"' } }
      }
      if (existing?.kind === 'dir') return { status: 409, body: 'Directory' }
      if (this.nodes.get(parentOf(path))?.kind !== 'dir') return { status: 409, body: 'Missing parent' }
      this.writeFile(path, body)
      return { status: ifNoneMatch === '*' ? 201 : 204 }
    }

    if (method === 'MOVE' || method === 'COPY') {
      const destinationHeader = headers.destination
      if (!destinationHeader) return { status: 400, body: 'Missing Destination' }
      const destination = decodeUrlPath(new URL(destinationHeader, url))
      const sourceNode = this.nodes.get(path)
      if (!sourceNode || path === '/') return { status: 404, body: 'Missing source' }
      if (destination === path || destination.startsWith(`${path}/`)) {
        return { status: 403, body: 'Destination inside source' }
      }
      if (this.nodes.has(destination)) return { status: 412, body: 'Destination exists' }
      if (this.nodes.get(parentOf(destination))?.kind !== 'dir')
        return { status: 409, body: 'Missing destination parent' }
      const tree = this.treeKeys(path)
      if (method === 'COPY') {
        for (const [key, node] of tree) {
          const target = destination + key.slice(path.length)
          if (node.kind === 'dir') {
            this.mkdir(target)
          } else {
            this.writeFile(target, node.content)
          }
        }
      } else {
        for (const [key] of tree) {
          this.nodes.delete(key)
        }
        for (const [key, node] of tree) {
          const target = destination + key.slice(path.length)
          if (node.kind === 'dir') {
            this.mkdir(target)
          } else {
            this.nodes.set(target, { ...node, content: Buffer.from(node.content) })
          }
        }
        this.version++
      }
      return { status: 201 }
    }

    if (method === 'DELETE') {
      if (path === '/') return { status: 403, body: 'Root' }
      const node = this.nodes.get(path)
      if (!node) return { status: 404, body: 'Missing' }
      if (node.kind === 'dir' && this.children(path).length > 0 && headers.depth !== 'infinity') {
        return { status: 409, body: 'Folder is not empty' }
      }
      this.removeTree(path)
      this.version++
      return { status: 204 }
    }

    return { status: 405, body: 'Method not allowed' }
  }
}
