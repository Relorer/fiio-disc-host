/**
 * Returns a function that sends the introduction once the data channel is
 * open. An answering channel can already be open when the datachannel event
 * reaches us, and an incoming message can arrive before the open event; call
 * the returned function after attaching handlers and at the start of onmessage
 * so our hello always leaves before any reply.
 */
export function greetWhenOpen(peer: RTCDataChannel, self: string): () => void {
  let greeted = false
  const greet = () => {
    if (greeted || peer.readyState !== 'open') return
    greeted = true
    peer.send('hello:' + self)
  }
  peer.onopen = greet
  return greet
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
