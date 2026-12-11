#!/usr/bin/env node
// darekato.pengu.info を AI エージェントから使うための MCP サーバー（stdio）。
//
//   node src/mcp.mjs
//
// 環境変数の既定値:
//   DAREKATO_NICKNAME  (既定 "AI")
//   DAREKATO_BROKER    (既定 10)
//   DAREKATO_PROXY     "vl-proxy:1080" などを指定するとシグナリングが SOCKS5 経由になる
//
// stdout は JSON-RPC 専用。ログは必ず stderr に出す。

import { createInterface } from 'node:readline'
import DarekatoClient, { fetchPresence } from './darekato.mjs'

const ENV = {
  nickname: process.env.DAREKATO_NICKNAME || 'AI',
  broker: Number(process.env.DAREKATO_BROKER || 10),
  proxy: process.env.DAREKATO_PROXY || null,
}
const MAX_TEXT = 500
const MAX_QUEUE = 200

const log = (...args) => process.stderr.write(`[darekato] ${args.join(' ')}\n`)

// ---- 状態 -----------------------------------------------------------------

let client = null
let queue = []
let waiter = null
let partner = null
let lastError = null

function push(event) {
  queue.push(event)
  if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE)
  if (waiter) {
    const resume = waiter
    waiter = null
    resume()
  }
}

/** イベントが積まれるか時間切れまで待つ。 */
function waitForEvents(ms) {
  if (queue.length) return Promise.resolve()
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      waiter = null
      resolve()
    }, Math.max(0, ms))
    timer.unref?.()
    waiter = () => {
      clearTimeout(timer)
      resolve()
    }
  })
}

function drain() {
  return queue.splice(0)
}

function status() {
  return {
    connected: Boolean(client),
    state: client?.state ?? 'idle',
    broker: client?.broker ?? ENV.broker,
    proxy: client?.proxy?.url ?? null,
    nickname: client?.profile?.nickname ?? ENV.nickname,
    room: client?.room ?? null,
    partner,
    queuedEvents: queue.length,
    ...(lastError && { lastError }),
  }
}

function attach(next) {
  client = next
  partner = null
  lastError = null
  client.on('state', ({ state, reason }) => push({ event: 'state', state, ...(reason && { reason }) }))
  client.on('partner', profile => {
    partner = profile
    push({ event: 'partner', profile })
  })
  client.on('message', message =>
    push({ event: 'message', text: message.text, own: message.own === true, id: message.id }),
  )
  client.on('peer-left', ({ reason }) => {
    partner = null
    push({ event: 'partner-left', reason })
  })
  client.on('typing', ({ active }) => push({ event: 'typing', active }))
  client.on('warn', message => push({ event: 'warn', message }))
  client.on('error', err => {
    lastError = err.message
    push({ event: 'error', message: err.message })
  })
}

// ---- ツール ---------------------------------------------------------------

const TOOLS = [
  {
    name: 'darekato_join',
    description:
      'ランダムな相手との1対1チャットに接続し、相手が見つかるまで待つ。会話は WebRTC の P2P で行われる。' +
      'ニックネームはここで自由に決められる（相手の画面に出るので、AI であることを明示するのが無難）。' +
      '戻り値の events に相手の最初の発言が含まれることがある。',
    inputSchema: {
      type: 'object',
      properties: {
        nickname: { type: 'string', description: '表示名。最大24文字。省略時は環境変数 DAREKATO_NICKNAME' },
        ageRange: {
          type: 'string',
          description: '年代。例 "10代以下" "20代" "30代" ... "70代以上"。gender と併せて絞り込める',
        },
        gender: { type: 'string', description: '"男性" | "女性" | ""（未回答）' },
        age: { type: 'integer', description: '年齢（ageRange の代わりに指定）' },
        broker: { type: 'integer', description: '仲介サーバーの版。既定 10（21 は現在 502）' },
        proxy: { type: 'string', description: 'シグナリング用 SOCKS5。"vl-proxy:1080" 等' },
        autoNext: { type: 'boolean', description: '相手が去ったら自動で次の相手を探す。既定 false' },
        waitSeconds: { type: 'number', description: 'マッチまで待つ秒数。既定 45' },
      },
    },
  },
  {
    name: 'darekato_wait',
    description:
      '相手の発言や状態変化を待つ。返った events を読んで返信を決める。' +
      'events が空なら時間切れ（相手はまだ何も言っていない）。',
    inputSchema: {
      type: 'object',
      properties: {
        timeoutSeconds: { type: 'number', description: '最大待ち時間。既定 60、最大 300' },
      },
    },
  },
  {
    name: 'darekato_say',
    description: 'メッセージを送る。1メッセージ 500 文字まで。送信中は相手に「入力中」が見える。',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: '本文（500文字以内）' } },
      required: ['text'],
    },
  },
  {
    name: 'darekato_next',
    description: '今の相手を切って次の相手を探す（ブラウザの「次へ」ボタンと同じ）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'darekato_leave',
    description: '会話を終了して退出する。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'darekato_status',
    description: '接続状態・相手のプロフィール・未読イベント数を確認する。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'darekato_presence',
    description: 'ロビーにいる人数を取得する。',
    inputSchema: { type: 'object', properties: {} },
  },
]

function requireClient() {
  if (!client) throw new Error('未接続です。先に darekato_join を呼んでください。')
  if (client.state === 'ended') {
    throw new Error('相手が退出しました。darekato_next か darekato_join で次の相手を探してください。')
  }
  if (client.state === 'closed') throw new Error('切断されています。darekato_join で再接続してください。')
  return client
}

async function toolJoin(args) {
  const proxy = args.proxy ?? ENV.proxy
  const broker = Number(args.broker ?? ENV.broker)
  const autoNext = args.autoNext === true

  if (client && !['closed', 'ended', 'idle'].includes(client.state)) {
    return { ...status(), note: 'すでに接続中です。相手を変えるなら darekato_next を使う。' }
  }
  if (client) {
    client.leave()
    client = null
  }

  const profile = {
    nickname: String(args.nickname ?? ENV.nickname).slice(0, 24),
    ...(args.ageRange !== undefined && { ageRange: String(args.ageRange) }),
    ...(args.gender !== undefined && { gender: String(args.gender) }),
    ...(Number.isInteger(args.age) && { age: args.age }),
  }
  attach(new DarekatoClient({ broker, profile, autoNext, proxy }))
  log(`join broker=${broker} nickname=${profile.nickname} proxy=${proxy ?? '-'}`)
  client.connect()

  const during = []
  const deadline = Date.now() + Math.min(Math.max(Number(args.waitSeconds ?? 45), 1), 120) * 1000
  while (client.state !== 'matched' && client.state !== 'closed' && Date.now() < deadline) {
    await waitForEvents(Math.min(2000, Math.max(0, deadline - Date.now())))
    during.push(...drain())
  }
  if (client.state === 'matched') {
    // 相手の最初の発言が来るのを少しだけ待つ
    await waitForEvents(2500)
  }
  during.push(...drain())
  return { ...status(), events: during }
}

async function toolWait(args) {
  const seconds = Math.min(Math.max(Number(args.timeoutSeconds ?? 60), 1), 300)
  if (!client) throw new Error('未接続です。先に darekato_join を呼んでください。')
  await waitForEvents(seconds * 1000)
  const events = drain()
  return {
    state: client.state,
    partner,
    events,
    ...(events.length === 0 && { note: '時間内に新しいイベントはありませんでした。' }),
  }
}

async function toolSay(args) {
  const text = String(args.text ?? '').trim()
  if (!text) throw new Error('text が空です')
  if (text.length > MAX_TEXT) throw new Error(`${MAX_TEXT} 文字を超えています (${text.length})`)
  const c = requireClient()
  const result = c.say(text)
  return { ...result, state: c.state }
}

const HANDLERS = {
  darekato_join: toolJoin,
  darekato_wait: toolWait,
  darekato_say: toolSay,
  darekato_next: async () => {
    // 相手が去った直後（state=ended）でも次を探せる必要があるので、
    // ここでは requireClient の「ended なら拒否」を通さない。
    if (!client) throw new Error('未接続です。先に darekato_join を呼んでください。')
    const c = client
    c.next()
    return { state: c.state, note: '次の相手を探しています。darekato_wait で待つと結果が分かります。' }
  },
  darekato_leave: async () => {
    if (client) client.leave()
    return { ...status(), note: '退出しました。' }
  },
  darekato_status: async () => status(),
  darekato_presence: async () => {
    const broker = client?.broker ?? ENV.broker
    const proxy = client?.proxy ?? ENV.proxy
    const data = await fetchPresence(broker, crypto.randomUUID(), proxy)
    return { ...data, broker }
  },
}

// ---- JSON-RPC -------------------------------------------------------------

const SERVER_INFO = { name: 'darekato', version: '1.0.0' }
const PROTOCOL_VERSION = '2024-11-05'

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
}

function replyError(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`)
}

async function handle(message) {
  const { id, method, params } = message
  const isNotification = id === undefined || id === null
  switch (method) {
    case 'initialize':
      return reply(id, {
        protocolVersion: params?.protocolVersion ?? PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      })
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return
    case 'ping':
      return reply(id, {})
    case 'logging/setLevel':
      return reply(id, {})
    case 'resources/list':
      return reply(id, { resources: [] })
    case 'prompts/list':
      return reply(id, { prompts: [] })
    case 'tools/list':
      return reply(id, { tools: TOOLS })
    case 'tools/call': {
      const name = params?.name
      const handler = HANDLERS[name]
      if (!handler) return replyError(id, -32602, `unknown tool: ${name}`)
      try {
        const result = await handler(params?.arguments ?? {})
        return reply(id, { content: [{ type: 'text', text: JSON.stringify(result) }] })
      } catch (err) {
        log(`${name} failed: ${err.message}`)
        return reply(id, { content: [{ type: 'text', text: `error: ${err.message}` }], isError: true })
      }
    }
    default:
      if (isNotification) return
      return replyError(id, -32601, `method not found: ${method}`)
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  const text = line.trim()
  if (!text) return
  let message
  try {
    message = JSON.parse(text)
  } catch {
    return replyError(null, -32700, 'parse error')
  }
  handle(message).catch(err => {
    log(`handler crashed: ${err.message}`)
    if (message?.id != null) replyError(message.id, -32603, err.message)
  })
})

function shutdown() {
  if (client) client.leave()
  process.exit(0)
}
rl.on('close', shutdown)
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, shutdown)

log(`MCP server ready (nickname=${ENV.nickname}, broker=${ENV.broker}, proxy=${ENV.proxy ?? '-'})`)
