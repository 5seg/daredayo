// darekato.pengu.info 用のブラウザレス・クライアント。
//
// 仕組み（サイトの app.js / peer.js を読んで判明した仕様）:
//   1. 仲介サーバー(wss://darekato.pengu.info/api/chat-vN)に WebSocket で入室する。
//      入室時に join を送り、相手が見つかると {type:"matched", room, initiator, ...} が来る。
//   2. 会話そのものは WebRTC データチャネル上で P2P。仲介サーバーは
//      {type:"signal", kind:"offer"|"answer", sdp, round} を中継するだけ。
//   3. データチャネルは negotiated:true / id:0(名前 "chat")。メッセージは
//      {type:"message", id, text, reply?} を JSON で流す。
//
// 依存: ws, node-datachannel (WebRTC 実装。ブラウザ不要)

import { EventEmitter } from 'node:events'
import https from 'node:https'
import WebSocket from 'ws'
import { SocksProxyAgent } from 'socks-proxy-agent'
import { RTCPeerConnection } from 'node-datachannel/polyfill'

export const WS_ORIGIN = 'https://darekato.pengu.info'
export const OVERFLOW_ORIGIN = 'https://darekato-overflow.pengu.info'
const OVERFLOW_BROKER = 12
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const ICE_SERVERS = [{ urls: 'stun:stun.cloudflare.com:3478' }]
const HEARTBEAT_MS = 45_000
const GATHER_TIMEOUT_MS = 5_000
const CONNECT_TIMEOUT_MS = 20_000
const MAX_TEXT = 500

const versionedPath = broker => (broker >= 9 && broker <= 11) || (broker >= 13 && broker <= 21)

/** サイトの monitorConsentVersion 表（app.js:1552）と同じ。 */
export function monitorConsentFor(broker) {
  if (broker >= 17) return 6
  if (broker === 16) return 4
  if (broker === 15) return 3
  if (broker === 14) return 2
  return 1
}

function apiPath(broker, name) {
  if (broker === OVERFLOW_BROKER) return `${OVERFLOW_ORIGIN}/api/${name}`
  return `${WS_ORIGIN}/api/${name}${versionedPath(broker) ? `-v${broker}` : ''}`
}

const browserHeaders = {
  Origin: WS_ORIGIN,
  Referer: `${WS_ORIGIN}/`,
  'User-Agent': USER_AGENT,
  'Accept-Language': 'ja,en;q=0.9',
  'Sec-Fetch-Site': 'same-origin',
}

// ---- プロキシ -------------------------------------------------------------

/**
 * "vl-proxy:1080" / "socks5h://user:pass@host:1080" のような指定を解釈する。
 * スキームを省いたら socks5h（名前解決はプロキシ側。curl --socks5-hostname と同じ）とみなす。
 */
export function parseProxy(input) {
  if (!input) return null
  let url = String(input).trim()
  if (!/^[a-z0-9+.-]+:\/\//i.test(url)) url = `socks5h://${url}`
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`プロキシの指定が読めません: ${input}`)
  }
  const socks = /^socks/i.test(parsed.protocol)
  if (!socks) {
    throw new Error(`未対応のプロキシ種別です: ${parsed.protocol} (socks5:// のみ)`)
  }
  return {
    url: parsed.toString(),
    host: parsed.hostname,
    port: Number(parsed.port || 1080),
    username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
  }
}

/** WebSocket と HTTP 用のエージェント。SOCKS5 は接続先の名前解決もプロキシ側で行う。 */
export function proxyAgent(proxy) {
  if (!proxy) return undefined
  return new SocksProxyAgent(proxy.url)
}

/** node-datachannel に渡す proxy 設定。libdatachannel は TURN(TCP/TLS) しか通さない。 */
function rtcProxy(proxy) {
  if (!proxy) return undefined
  return { type: 'Socks5', ip: proxy.host, port: proxy.port, username: proxy.username, password: proxy.password }
}

function requestJson(url, { method = 'GET', headers = {}, agent, timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, headers, agent }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        if (!res.statusCode || res.statusCode < 200 || res.statusCode > 299) {
          return reject(new Error(`${method} ${url} -> ${res.statusCode}`))
        }
        try {
          resolve(JSON.parse(body))
        } catch {
          resolve(body)
        }
      })
    })
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end()
  })
}

/**
 * ロビーの人数を取る。ブラウザの refreshPresence と同じ POST。
 * @param {string|object|null} [proxy] "vl-proxy:1080" 等
 */
export async function fetchPresence(broker, visitor, proxy = null) {
  const url = `${apiPath(broker, 'presence')}?broker=${broker}&visitor=${visitor}`
  const agent = proxyAgent(typeof proxy === 'string' ? parseProxy(proxy) : proxy)
  if (!agent) {
    const res = await fetch(url, {
      method: 'POST',
      headers: browserHeaders,
      signal: AbortSignal.timeout(6000),
    })
    if (!res.ok) throw new Error(`presence ${res.status}`)
    return res.json()
  }
  return requestJson(url, { method: 'POST', headers: browserHeaders, agent, timeout: 8000 })
}

export class DarekatoClient extends EventEmitter {
  /**
   * @param {object} opts
   * @param {number} [opts.broker=10]        仲介サーバーの版。サイト設定は 10（fallback 6）、HTML は 21（現在 21 は 502）。
   * @param {object} [opts.profile]          {nickname, age, ageRange, gender}
   * @param {boolean}[opts.autoNext=false]   相手が去ったら自動で次の相手を探す
   * @param {string} [opts.proxy]            "vl-proxy:1080" 等の SOCKS5 プロキシ（シグナリングのみ）
   */
  constructor({ broker = 10, profile = { nickname: 'AI', ageRange: '20代' }, autoNext = false, proxy = null } = {}) {
    super()
    this.broker = broker
    this.profile = profile
    this.autoNext = autoNext
    this.proxy = parseProxy(proxy)
    this.visitor = crypto.randomUUID()
    this.state = 'idle'
    this.room = null
    this.round = 0
    this.ws = null
    this.pc = null
    this.channel = null
    this.initiator = false
    this.outbox = []
    this.closedByUser = false
    this.heartbeat = null
  }

  setState(state, detail) {
    if (this.state === state) return
    this.state = state
    this.emit('state', { state, ...detail })
  }

  // ---- 仲介サーバー(WebSocket) -------------------------------------------

  connect() {
    this.closedByUser = false
    this.setState('connecting')
    const url = new URL(`${apiPath(this.broker, 'chat')}`)
    url.protocol = 'wss:'
    url.searchParams.set('transport', 'p2p')
    url.searchParams.set('broker', String(this.broker))
    url.searchParams.set('visitor', this.visitor)
    url.searchParams.set('recovery', '1')
    url.searchParams.set('park', '1')
    url.searchParams.set('profile', '1')

    const ws = new WebSocket(url, {
      headers: browserHeaders,
      ...(this.proxy && { agent: proxyAgent(this.proxy) }),
      handshakeTimeout: CONNECT_TIMEOUT_MS,
    })
    this.ws = ws
    ws.on('open', () => {
      const profile = this.constructor.joinProfile(this.profile, this.broker)
      this.send({
        type: 'join',
        profile,
        monitorConsent: monitorConsentFor(this.broker),
        ...(this.broker === 21 && { archiveConsent: 1 }),
        iceRestart: true,
      })
      this.heartbeat = setInterval(() => this.sendRaw('ping'), HEARTBEAT_MS)
    })
    ws.on('message', data => this.onBrokerMessage(String(data)))
    ws.on('error', err => this.emit('warn', `ws: ${err.message}`))
    ws.on('unexpected-response', (_req, res) => {
      this.emit('error', new Error(`broker HTTP ${res.statusCode} (broker=${this.broker})`))
      res.resume()
      this.setState('closed')
    })
    ws.on('close', (code, reason) => {
      this.stopHeartbeat()
      this.destroyPeer()
      if (this.closedByUser) return this.setState('closed')
      const text = `${code} ${String(reason || '')}`.trim()
      if (code === 4005) this.emit('error', new Error(`監視同意が必要です (${text})`))
      else if (code === 4003) this.emit('error', new Error(`アクセス拒否 (${text})`))
      else if (code === 4002) this.emit('error', new Error(`絞り込み条件で接続できません (${text})`))
      this.ws = null
      this.setState('closed', { reason: text })
    })
  }

  /** 入室前にプロフィールを差し替える（エージェントが自分で名前を決める用）。 */
  setProfile(profile) {
    this.profile = { ...this.profile, ...profile }
    return this.profile
  }

  /** app.js の join と同じ形に整える。nickname は broker>=10 で送られる。 */
  static joinProfile(profile, broker) {
    const out = {}
    if (Number.isInteger(profile.age) && profile.age >= 1 && profile.age <= 130) {
      out.age = profile.age
      out.ageRange = ''
      const decades = ['10代以下', '20代', '30代', '40代', '50代', '60代', '70代以上']
      out.ageRange = decades[Math.max(0, Math.min(Math.floor(profile.age / 10) - 1, decades.length - 1))]
    } else if (typeof profile.ageRange === 'string' && profile.ageRange) {
      out.age = null
      out.ageRange = profile.ageRange
    }
    out.gender = profile.gender || ''
    const nickname = typeof profile.nickname === 'string' ? profile.nickname.slice(0, 24) : ''
    if (nickname && nickname !== '匿名') {
      out.named = true
      if (broker >= 10) out.nickname = nickname
    }
    return out
  }

  send(payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false
    return this.sendRaw(JSON.stringify({ ...payload, room: this.room }))
  }

  sendRaw(data) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false
    try {
      this.ws.send(data)
      return true
    } catch {
      return false
    }
  }

  onBrokerMessage(data) {
    if (data === 'pong') return
    let event
    try {
      event = JSON.parse(data)
    } catch {
      return
    }
    switch (event.type) {
      case 'waiting':
        this.setState('waiting')
        break
      case 'matched':
        this.room = event.room
        this.round = 0
        this.initiator = event.initiator === true
        this.emit('matched', { room: event.room, initiator: this.initiator, active: event.active })
        this.setState('negotiating')
        this.startPeer(event)
        break
      case 'signal':
        if (event.room === this.room && (event.round ?? 0) === this.round) {
          void this.receiveSignal(event.kind, event.sdp)
        }
        break
      case 'recovering':
        if (event.room === this.room) this.emit('warn', 'サーバーが再接続を要求しています')
        break
      case 'ended':
        // next() で離れた旧 room の ended が遅れて届くことがある。
        // 現在の room のものでなければ無視する（探索中の waiting を ended に戻さない）。
        if (event.room && event.room !== this.room) break
        this.endRoom(event.reason)
        break
      case 'park-allowed':
        // ブラウザはここで WS を切り離す（parking）が、常駐エージェントは繋いだままでよい。
        break
      case 'monitor':
        this.emit('monitor', { on: event.on === true })
        break
      default:
        this.emit('broker-event', event)
    }
  }

  // ---- P2P (WebRTC) ------------------------------------------------------

  startPeer(event) {
    this.destroyPeer()
    const pc = new RTCPeerConnection({
      iceServers: ICE_SERVERS,
      ...(this.proxy && { proxyServer: rtcProxy(this.proxy) }),
    })
    this.pc = pc
    const channel = pc.createDataChannel('chat', { negotiated: true, id: 0 })
    this.channel = channel

    const timer = setTimeout(() => {
      if (this.state === 'negotiating') {
        this.emit(
          'error',
          new Error(
            this.proxy
              ? 'WebRTC 接続がタイムアウトしました（SOCKS プロキシは UDP を通せないので P2P は張れません）'
              : 'WebRTC 接続がタイムアウトしました',
          ),
        )
        this.failPeer()
      }
    }, CONNECT_TIMEOUT_MS)
    this.connectTimer = timer

    channel.onopen = () => {
      clearTimeout(timer)
      this.setState('matched', { room: this.room })
      this.sendPeer({ type: 'profile', profile: this.profile })
      this.sendPeer({ type: 'reactions-v2' })
      for (const payload of this.outbox.splice(0)) {
        if (this.sendPeer(payload)) this.emit('message', { ...payload, own: true })
      }
    }
    channel.onclose = () => {
      if (this.state === 'matched') this.emit('warn', 'データチャネルが閉じました')
    }
    channel.onmessage = ({ data }) => this.onPeerMessage(data)

    if (this.initiator) {
      this.makeOffer().catch(err => {
        this.emit('error', err)
        this.failPeer()
      })
    }
  }

  async waitForIce(pc) {
    if (pc.iceGatheringState === 'complete') return
    await new Promise(resolve => {
      const done = () => {
        clearTimeout(timer)
        pc.removeEventListener?.('icegatheringstatechange', check)
        resolve()
      }
      const check = () => pc.iceGatheringState === 'complete' && done()
      const timer = setTimeout(done, GATHER_TIMEOUT_MS)
      pc.addEventListener?.('icegatheringstatechange', check)
    })
  }

  async makeOffer() {
    const pc = this.pc
    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    await this.waitForIce(pc)
    if (this.pc !== pc) return
    this.send({ type: 'signal', kind: 'offer', sdp: pc.localDescription.sdp, round: this.round })
  }

  async receiveSignal(kind, sdp) {
    const pc = this.pc
    if (!pc) return
    try {
      await pc.setRemoteDescription({ type: kind, sdp })
      if (this.pc !== pc) return
      if (kind === 'offer') {
        const answer = await pc.createAnswer()
        await pc.setLocalDescription(answer)
        await this.waitForIce(pc)
        if (this.pc !== pc) return
        this.send({ type: 'signal', kind: 'answer', sdp: pc.localDescription.sdp, round: this.round })
      }
    } catch (err) {
      this.emit('error', new Error(`signal ${kind}: ${err.message}`))
      this.failPeer()
    }
  }

  destroyPeer() {
    clearTimeout(this.connectTimer)
    try {
      this.channel?.close()
    } catch {}
    try {
      this.pc?.close()
    } catch {}
    this.channel = null
    this.pc = null
  }

  /** 部屋の終了を 1 回だけ通知する。 */
  endRoom(reason) {
    // 部屋にいない（waiting 等）ときの終了通知は旧 room の遅延分なので無視する。
    if (this.state !== 'negotiating' && this.state !== 'matched') return
    this.emit('peer-left', { reason })
    this.destroyPeer()
    this.outbox.length = 0
    this.setState('ended')
    if (this.autoNext) setTimeout(() => this.next(), 1200)
  }

  failPeer() {
    this.send({ type: 'end' })
    this.destroyPeer()
    this.emit('warn', '相手との接続に失敗しました')
    this.setState('ended')
    if (this.autoNext) setTimeout(() => this.next(), 1200)
  }

  sendPeer(payload) {
    if (this.channel?.readyState !== 'open') return false
    try {
      this.channel.send(JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  onPeerMessage(raw) {
    if (typeof raw !== 'string') return
    let event
    try {
      event = JSON.parse(raw)
    } catch {
      return
    }
    switch (event.type) {
      case 'message':
        if (typeof event.text === 'string') {
          this.emit('message', { text: event.text, id: event.id, reply: event.reply })
        }
        break
      case 'profile':
        this.emit('partner', event.profile)
        break
      case 'typing':
        this.emit('typing', { active: event.active === true })
        break
      case 'left':
        this.endRoom('left')
        break
      case 'admin-challenge':
        // 管理者バッジの署名要求。会話には不要なので無視する。
        break
      default:
        this.emit('peer-event', event)
    }
  }

  // ---- 操作 --------------------------------------------------------------

  /** メッセージを送る。相手のチャネルが開く前なら開いた時点で送る。 */
  say(text) {
    const trimmed = String(text ?? '').trim()
    if (!trimmed) throw new Error('text is empty')
    if (trimmed.length > MAX_TEXT) throw new Error(`text too long (max ${MAX_TEXT})`)
    const payload = { type: 'message', id: crypto.randomUUID(), text: trimmed }
    if (!this.sendPeer(payload)) {
      this.outbox.push(payload)
      return { queued: true, text: trimmed }
    }
    this.emit('message', { ...payload, own: true })
    return { queued: false, text: trimmed, id: payload.id }
  }

  setTyping(active) {
    this.sendPeer({ type: 'typing', active: Boolean(active) })
  }

  /** 今の相手を切って次の相手を探す（ブラウザの「次へ」と同じ）。 */
  next() {
    this.sendPeer({ type: 'left' })
    this.destroyPeer()
    this.room = null
    this.outbox.length = 0
    if (!this.send({ type: 'next' })) {
      this.closeSocket()
      this.closedByUser = false
      setTimeout(() => this.connect(), 300)
      return
    }
    this.setState('waiting')
  }

  /** 会話を終了して退出する。 */
  leave() {
    this.closedByUser = true
    this.sendPeer({ type: 'left' })
    this.destroyPeer()
    this.closeSocket()
    this.setState('closed')
  }

  closeSocket() {
    this.stopHeartbeat()
    try {
      this.ws?.close(1000)
    } catch {}
    this.ws = null
  }

  stopHeartbeat() {
    clearInterval(this.heartbeat)
    this.heartbeat = null
  }
}

export default DarekatoClient
