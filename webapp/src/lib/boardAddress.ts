export function newBoardId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('')
}

export function isBoardId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
}

export function boardInviteUrl(id: string): string {
  return location.origin + location.pathname + '#/board?invite=' + id
}

export function boardInviteId(value: string): string | undefined {
  try {
    const url = new URL(value.trim(), location.href)
    if (url.origin !== location.origin || url.pathname !== location.pathname) return
    const [path, query] = url.hash.slice(1).split('?')
    const id =
      path === '/board' ? new URLSearchParams(query).get('invite') : url.searchParams.has('board') ? path : null
    if (isBoardId(id)) return id
  } catch {
    return
  }
}
