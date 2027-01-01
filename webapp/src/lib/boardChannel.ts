// The offerer speaks first. An already-open answering channel does not
// guarantee the offerer can receive messages yet. Wait for its hello before
// replying, then send the snapshot behind our hello on the ordered channel.
export function boardHandshake(peer: RTCDataChannel, self: string, answering: boolean, sync: () => void) {
  let sent = false
  let received = false
  function advance() {
    if (peer.readyState !== 'open' || (answering && !received)) return
    if (!sent) {
      sent = true
      peer.send('hello:' + self)
    }
    if (received) {
      peer.onopen = null
      sync()
    }
  }
  peer.onopen = advance
  advance()
  return () => {
    if (received) return
    received = true
    advance()
  }
}

// Reliable ordered channel. Only replica records use this framing. File
// chunks, cursor updates and signalling can pass between record fragments.
export function boardChannel(peer: RTCDataChannel) {
  const queue: string[] = []
  let offset = 0
  const parts: string[] = []
  peer.bufferedAmountLowThreshold = 128 * 1024
  peer.onbufferedamountlow = flush

  function flush() {
    while (queue.length && peer.readyState === 'open' && peer.bufferedAmount < 512 * 1024) {
      const raw = queue[0]
      if (raw === undefined) break
      // At most 48 KiB of UTF-8. Do not split a surrogate pair between frames.
      let end = Math.min(offset + 16384, raw.length)
      if (end < raw.length && /[\uD800-\uDBFF]/.test(raw.charAt(end - 1))) end--
      const more = end < raw.length
      peer.send((more ? 'part:' : offset ? 'end:' : '') + raw.slice(offset, end))
      if (more) offset = end
      else {
        queue.shift()
        offset = 0
      }
    }
  }

  return {
    send(raw: string) {
      queue.push(raw)
      flush()
    },
    receive(frame: string) {
      if (frame.startsWith('part:')) {
        parts.push(frame.slice(5))
        return
      }
      if (!frame.startsWith('end:')) return frame
      parts.push(frame.slice(4))
      const raw = parts.join('')
      parts.length = 0
      return raw
    },
  }
}
