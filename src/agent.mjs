#!/usr/bin/env node
// AI エージェント用の NDJSON ブリッジ。
//   stdin  に 1 行 1 JSON のコマンドを流す
//   stdout に 1 行 1 JSON のイベントを流す（ログは stderr）
//
// 例:
//   {"cmd":"join"}
//   {"cmd":"say","text":"こんにちは"}
//   {"cmd":"next"}
//   {"cmd":"leave"}
//
// ニックネームは join のたびに指定できる（エージェントが自分で決める用）。
//   {"cmd":"join","nickname":"しおり","ageRange":"20代","gender":"女性","broker":10}
//
// 起動オプション: --broker 10 --nickname AI --age-range 20代 --gender "" --auto-next
//   --proxy vl-proxy:1080   シグナリングを SOCKS5 経由にする
//   --transcript out.jsonl を付けると会話を追記保存する。

import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { createInterface } from 'node:readline'
import DarekatoClient, { fetchPresence } from './darekato.mjs'

function parseArgs(argv) {
  const opts = { broker: 10, nickname: 'AI', ageRange: '20代', gender: '', autoNext: false, transcript: null, respond: null, proxy: null }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => argv[++i]
    if (arg === '--broker') opts.broker = Number(next())
    else if (arg === '--nickname') opts.nickname = next()
    else if (arg === '--age-range') opts.ageRange = next()
    else if (arg === '--gender') opts.gender = next()
    else if (arg === '--auto-next') opts.autoNext = true
    else if (arg === '--transcript') opts.transcript = next()
    else if (arg === '--respond') opts.respond = next()
    else if (arg === '--proxy') opts.proxy = next()
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'usage: node src/agent.mjs [--broker N] [--nickname NAME] [--age-range 20代] [--gender 女性] [--auto-next] [--proxy host:1080] [--transcript file.jsonl] [--respond "llm-cli ..."]',
      )
      process.exit(0)
    }
  }
  return opts
}

const opts = parseArgs(process.argv.slice(2))
const transcript = opts.transcript ? createWriteStream(opts.transcript, { flags: 'a' }) : null

const emit = (event, data = {}) => {
  const line = { event, at: new Date().toISOString(), ...data }
  process.stdout.write(`${JSON.stringify(line)}\n`)
  if (transcript) transcript.write(`${JSON.stringify(line)}\n`)
}

const client = new DarekatoClient({
  broker: opts.broker,
  profile: { nickname: opts.nickname, ageRange: opts.ageRange, gender: opts.gender },
  autoNext: opts.autoNext,
  proxy: opts.proxy,
})

client.on('state', ({ state, reason }) => {
  emit('state', { state, ...(reason && { reason }) })
  if (state === 'waiting') emit('hint', { text: '相手を待っています。マッチすると state=matched になります。' })
})
client.on('matched', ({ room, initiator }) => emit('room', { room, initiator }))
client.on('partner', profile => emit('partner', { profile }))
client.on('message', message => {
  emit('message', { text: message.text, id: message.id, own: message.own === true })
  if (!message.own) maybeRespond(message.text)
})

// --respond を付けると、受け取った発言を外部コマンドの標準入力に流し、
// 標準出力をそのまま返信にする（LLM の CLI などをそのまま挿せる）。
function maybeRespond(text) {
  if (!opts.respond) return
  client.setTyping(true)
  const child = spawn(opts.respond, { shell: true, stdio: ['pipe', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', chunk => { out += chunk })
  child.stderr.on('data', chunk => process.stderr.write(chunk))
  child.on('close', code => {
    client.setTyping(false)
    const reply = out.trim()
    if (!reply) return emit('warn', { message: `respond コマンドが空を返しました (exit ${code})` })
    try {
      emit('sent', client.say(reply))
    } catch (err) {
      emit('error', { message: err.message })
    }
  })
  child.stdin.end(text)
}
client.on('typing', ({ active }) => emit('typing', { active }))
client.on('peer-left', ({ reason }) => emit('partner-left', { reason }))
client.on('monitor', ({ on }) => emit('monitor', { on }))
client.on('warn', message => emit('warn', { message }))
client.on('error', err => emit('error', { message: err.message }))
client.on('broker-event', event => {
  if (event.type === 'archive-ack' || event.type === 'archive-unavailable') return
  emit('broker-event', { type: event.type })
})

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', async line => {
  const text = line.trim()
  if (!text) return
  let command
  try {
    command = JSON.parse(text)
  } catch {
    emit('error', { message: 'stdin は 1 行 1 JSON で渡してください' })
    return
  }
  try {
    switch (command.cmd) {
      case 'join': {
        // ニックネーム等は join のたびに上書きできる（エージェントが自分で名乗る）。
        const profile = {}
        if (command.nickname !== undefined) profile.nickname = command.nickname
        if (command.ageRange !== undefined) profile.ageRange = command.ageRange
        if (command.gender !== undefined) profile.gender = command.gender
        if (command.age !== undefined) profile.age = command.age
        if (Object.keys(profile).length) client.setProfile(profile)
        if (command.broker !== undefined) client.broker = Number(command.broker)
        if (command.autoNext !== undefined) client.autoNext = command.autoNext === true
        emit('hint', {
          text: `broker=${client.broker} で接続します`,
          nickname: client.profile.nickname,
          proxy: client.proxy?.url ?? null,
        })
        client.connect()
        break
      }
      case 'say': {
        const result = client.say(command.text)
        emit('sent', result)
        break
      }
      case 'typing':
        client.setTyping(command.active !== false)
        break
      case 'next':
        client.next()
        break
      case 'leave':
        client.leave()
        break
      case 'presence': {
        const data = await fetchPresence(client.broker, client.visitor, client.proxy)
        emit('presence', data)
        break
      }
      case 'quit':
        client.leave()
        rl.close()
        process.exit(0)
        break
      default:
        emit('error', { message: `unknown cmd: ${command.cmd}` })
    }
  } catch (err) {
    emit('error', { message: err.message })
  }
})

rl.on('close', () => {
  client.leave()
  process.exit(0)
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    client.leave()
    process.exit(0)
  })
}

emit('ready', {
  broker: opts.broker,
  nickname: opts.nickname,
  proxy: opts.proxy,
  pid: process.pid,
})
