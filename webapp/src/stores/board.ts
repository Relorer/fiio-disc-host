import { boardStorage, type CardInfo } from '../lib/boardStorage'
import { ref, shallowReactive } from 'vue'
import { boardChannel } from '../lib/boardChannel'
import { boardReplica } from '../domain/board'
import { useBoardFiles } from './boardFiles'

export function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('')
}
const valid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
type Bridge = { via: RTCDataChannel; target: string; offer?: string }

export function useBoard(receive: (message: string, time: number, by: string) => boolean) {
  const self = newId()
  const first =
    'Alex Ari Robin Mia Sam Sasha Max Kim Eli Kai Nik Vera Nina Leo Ira Remy Lina Alisa Mark Luca Ada Felix Nora Lena Dani Yuki Tim Eva Yan Zoe Maya Alexei'.split(
      ' ',
    )
  const last =
    'Lake Reed Hill Park Fox Wells Day Stone Moss Snow Lee Finch Rowan Quinn Rose West Bell Green Vale Wood Shore Brooks Lane Gray Winter Sun Lin Wolf Ford Hart Young Cole'.split(
      ' ',
    )
  const name = [
    first[parseInt(self.slice(6, 8), 16) % first.length],
    last[parseInt(self.slice(8, 10), 16) % last.length],
  ].join(' ')
  const people = shallowReactive(new Map<string, { name: string; x?: number; y?: number }>())
  let lastMove = 0
  function presence(x?: number, y?: number) {
    if (!peers.size) return
    const now = performance.now()
    if (x !== undefined && now - lastMove < 55) return
    lastMove = now
    const message = 'pointer:' + JSON.stringify({ name, x, y })
    for (const peer of peers) if (peer.bufferedAmount < 64000) send(peer, message)
  }
  // Never publish an unrelated local board when following a link.
  const key = new URLSearchParams(location.search).get('board')
  const board = location.hash ? newId() : valid(key) ? key : 'local'
  const storage = boardStorage(board)
  const ready = ref(false)
  const replica = boardReplica(self, receive, (id, raw, deleted) => {
    if (!ready.value) return
    storage.write('object', id, raw, deleted)
  })
  const peers = new Set<RTCDataChannel>()
  const channels = new Map<RTCDataChannel, ReturnType<typeof boardChannel>>()
  const links = new Map<string, RTCDataChannel>()
  const pending = new Map<string, (sdp: string) => void>()
  const sessions = new Set<() => void>()
  const attachments = useBoardFiles(peers, newId, storage)
  const count = ref(0),
    invite = ref(''),
    busy = ref(false)
  let discoveryTimer: number | undefined
  let paused = false
  let pendingLobbyOffer = ''
  function isLeader() {
    for (const id of links.keys()) if (id < self) return false
    return true
  }
  async function checkLobby(signal?: AbortSignal) {
    try {
      const r = await fetch('/api/board?lobby=' + self, {
        headers: { 'X-Disc-Board': '1' },
        signal,
        cache: 'no-store',
      })
      if (r.status !== 200) return null
      const offerId = (await r.text()).trim()
      const otherPeer = r.headers.get('X-Disc-Board-Peer')?.trim() ?? ''
      if (!valid(offerId) || !valid(otherPeer) || otherPeer === self || links.has(otherPeer)) return null
      return { offerId, otherPeer }
    } catch {
      return null
    }
  }
  function send(peer: RTCDataChannel, data: string) {
    if (peer.readyState === 'open') peer.send(data)
  }
  function broadcast(data: string, except?: RTCDataChannel) {
    for (const [peer, channel] of channels) if (peer !== except) channel.send(data)
  }
  function submit(value: string) {
    const data = replica.change(value)
    if (data) broadcast(data)
  }
  // Only introductions travel through an existing peer. Each pair negotiates
  // its own channel, with the smaller replica ID making the offer.
  function mesh(peer: RTCDataChannel, from: string, raw: string) {
    const { op, target, sdp } = JSON.parse(raw) as Record<string, unknown>
    if (!valid(target) || target === self || target === from) return
    if (op === 'meet') {
      if (self < target && !links.has(target) && !pending.has(target)) void connect('', { via: peer, target })
      return
    }
    if (typeof sdp !== 'string' || sdp.length > 8192) return
    if (op === 'forwardOffer' || op === 'forwardAnswer') {
      const dest = links.get(target)
      if (dest)
        send(dest, 'mesh:' + JSON.stringify({ op: op === 'forwardOffer' ? 'offer' : 'answer', target: from, sdp }))
    } else if (op === 'offer' && target < self && !links.has(target) && !pending.has(target)) {
      void connect('', { via: peer, target, offer: sdp })
    } else if (op === 'answer') pending.get(target)?.(sdp)
  }
  async function connect(key = '', bridge?: Bridge) {
    if (!bridge) {
      if (busy.value) return
      busy.value = true
    }
    const answering = !!key || !!bridge?.offer
    const abort = new AbortController()
    let pc: RTCPeerConnection | undefined
    let channel: RTCDataChannel | undefined
    let remote = ''
    let stopped = false
    let established = false
    function finish() {
      clearTimeout(timer)
      abort.abort()
      if (bridge) pending.delete(bridge.target)
      else {
        busy.value = false
        invite.value = ''
      }
    }
    function close() {
      if (stopped) return
      stopped = true
      sessions.delete(close)
      if (!established) finish()
      if (channel) {
        send(channel, 'bye')
        channels.delete(channel)
        peers.delete(channel)
        if (links.get(remote) === channel) {
          links.delete(remote)
          people.delete(remote)
        }
        count.value = peers.size
        attachments.disconnect(channel)
        channel.close()
      }
      pc?.close()
    }
    function fail() {
      if (stopped) return
      close()
    }
    const timer = setTimeout(fail, bridge ? 20000 : 100000)
    sessions.add(close)
    try {
      const id = key || newId()
      if (!valid(id)) throw Error()
      const rtc = (pc = new RTCPeerConnection({ iceServers: [] }))
      const signal = async (type: 'offer' | 'answer', body?: string) => {
        const headers: Record<string, string> = { 'X-Disc-Board': '1' }
        if (type === 'offer' && body) headers['X-Disc-Board-Peer'] = self
        const r = await fetch('/api/board?' + type + '=' + id, {
          method: body ? 'POST' : 'GET',
          headers,
          body,
          signal: abort.signal,
          cache: 'no-store',
        })
        if (!r.ok) throw Error()
        return r.text()
      }
      function attach(link: RTCDataChannel) {
        if (channel || stopped) {
          link.close()
          return
        }
        channel = link
        const records = boardChannel(link)
        link.binaryType = 'arraybuffer'
        link.onopen = () => send(link, 'hello:' + self)
        link.onclose = fail
        link.onmessage = ({ data }: MessageEvent<unknown>) => {
          if (stopped) return
          if (data === 'bye') {
            close()
            return
          }
          if (!established) {
            if (typeof data !== 'string' || !data.startsWith('hello:')) return
            remote = data.slice(6)
            if (!valid(remote) || remote === self || (bridge && remote !== bridge.target)) {
              fail()
              return
            }
            const old = links.get(remote)
            if (old && old.label <= link.label) {
              close()
              return
            }
            old?.close()
            established = true
            finish()
            for (const [other, existing] of links) {
              if (other === remote) continue
              send(link, 'mesh:' + JSON.stringify({ op: 'meet', target: other }))
              send(existing, 'mesh:' + JSON.stringify({ op: 'meet', target: remote }))
            }
            peers.add(link)
            links.set(remote, link)
            send(link, 'pointer:' + JSON.stringify({ name }))
            count.value = peers.size
            attachments.sync(link)
            channels.set(link, records)
            for (const raw of replica.snapshot()) records.send(raw)
            return
          }
          if (attachments.message(link, data) || typeof data !== 'string' || data.length > 32000) return
          if (data.startsWith('pointer:')) {
            try {
              const p = JSON.parse(data.slice(8)) as { name: string; x?: number; y?: number }
              if (typeof p.name === 'string' && p.name.length <= 40) {
                people.set(remote, Number.isFinite(p.x) && Number.isFinite(p.y) ? p : { name: p.name })
              }
            } catch {
              return
            }
          } else if (data.startsWith('mesh:')) {
            try {
              mesh(link, remote, data.slice(5))
            } catch {
              return
            }
          } else {
            const raw = records.receive(data)
            if (raw && replica.merge(raw)) broadcast(raw, link)
          }
        }
      }
      rtc.onconnectionstatechange = () => {
        if (rtc.connectionState === 'failed') fail()
      }
      let answer: Promise<string> | undefined
      if (bridge) answer = new Promise((resolve) => pending.set(bridge.target, resolve))
      if (answering) {
        rtc.ondatachannel = (e) => attach(e.channel)
        await rtc.setRemoteDescription({ type: 'offer', sdp: bridge?.offer ?? (await signal('offer')) })
      } else attach(rtc.createDataChannel(id))
      await rtc.setLocalDescription(answering ? await rtc.createAnswer() : await rtc.createOffer())
      if (rtc.iceGatheringState !== 'complete') {
        await new Promise<void>((resolve) => {
          rtc.onicegatheringstatechange = () => {
            if (rtc.iceGatheringState === 'complete') resolve()
          }
          abort.signal.addEventListener('abort', () => resolve(), { once: true })
        })
      }
      const sdp = rtc.localDescription?.sdp
      if (!sdp) throw Error()
      abort.signal.throwIfAborted()
      if (bridge && answer) {
        send(
          bridge.via,
          'mesh:' + JSON.stringify({ op: answering ? 'forwardAnswer' : 'forwardOffer', target: bridge.target, sdp }),
        )
        if (!answering) await rtc.setRemoteDescription({ type: 'answer', sdp: await answer })
        return
      }
      await signal(answering ? 'answer' : 'offer', sdp)
      if (!answering) {
        invite.value = location.origin + location.pathname + '?board#' + id
        while (!abort.signal.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 2000))
          const waiting = await checkLobby(abort.signal)
          if (waiting && waiting.otherPeer < self && !paused) {
            close()
            pendingLobbyOffer = waiting.offerId
            void connect(waiting.offerId)
            break
          }
          const reply = await signal('answer')
          if (reply) {
            invite.value = ''
            await rtc.setRemoteDescription({ type: 'answer', sdp: reply })
            break
          }
        }
      }
    } catch {
      fail()
    }
  }
  function stopDiscovery() {
    if (discoveryTimer !== undefined) {
      window.clearTimeout(discoveryTimer)
      discoveryTimer = undefined
    }
  }
  // A disconnect can happen while awaiting the lobby response.
  const discoveryStopped = () => paused
  async function discover() {
    if (paused) return
    if (!busy.value && (!peers.size || isLeader())) {
      const waiting = await checkLobby()
      if (discoveryStopped()) return
      if (waiting && waiting.offerId !== pendingLobbyOffer) {
        pendingLobbyOffer = waiting.offerId
        void connect(waiting.offerId)
      } else if (!peers.size) {
        void connect()
      }
    }
    discoveryTimer = window.setTimeout(() => void discover(), peers.size ? 4000 : 2500)
  }
  function disconnect() {
    paused = true
    stopDiscovery()
    for (const close of sessions) close()
  }
  function join(url: string) {
    const key = url.trim().split('#')[1]
    if (valid(key)) {
      paused = false
      void connect(key)
    }
  }
  window.addEventListener('pagehide', disconnect)
  void storage.load().then((records) => {
    for (const { kind, id, value } of records) if (kind === 'card') attachments.restore(id, value as CardInfo)
    for (const { kind, id, value } of records)
      if (kind === 'handle' && value && typeof value === 'object' && 'getFile' in value)
        void attachments.restoreHandle(id, value as FileSystemFileHandle)
    for (const { kind, value } of records) if (kind === 'object' && typeof value === 'string') replica.merge(value)
    ready.value = true
    if (location.hash) {
      join(location.hash)
      history.replaceState(null, '', location.pathname + '?board=' + board)
    } else {
      void discover()
    }
  })
  return {
    ready,
    storageFailed: storage.failed,
    count,
    invite,
    busy,
    connect,
    submit,
    attachments,
    join,
    disconnect,
    name,
    self,
    people,
    presence,
  }
}
