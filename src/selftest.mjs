// ブラウザを介さず、同じプロセス内で 2 つの RTCPeerConnection を繋いで
// データチャネルとメッセージ形式を検証する（外部サーバーには一切接続しない）。
import { RTCPeerConnection } from 'node-datachannel/polyfill'

const iceServers = [{ urls: 'stun:stun.cloudflare.com:3478' }]

function waitForIce(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise(resolve => {
    const timer = setTimeout(resolve, 5000)
    const check = () => {
      if (pc.iceGatheringState !== 'complete') return
      clearTimeout(timer)
      pc.removeEventListener?.('icegatheringstatechange', check)
      resolve()
    }
    pc.addEventListener?.('icegatheringstatechange', check)
  })
}

const a = new RTCPeerConnection({ iceServers })
const b = new RTCPeerConnection({ iceServers })
const aChat = a.createDataChannel('chat', { negotiated: true, id: 0 })
const bChat = b.createDataChannel('chat', { negotiated: true, id: 0 })

const opened = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('channel open timeout')), 15000)
  bChat.onopen = () => {
    clearTimeout(timer)
    resolve()
  }
})

const offer = await a.createOffer()
await a.setLocalDescription(offer)
await waitForIce(a)
await b.setRemoteDescription({ type: 'offer', sdp: a.localDescription.sdp })
const answer = await b.createAnswer()
await b.setLocalDescription(answer)
await waitForIce(b)
await a.setRemoteDescription({ type: 'answer', sdp: b.localDescription.sdp })

await opened
console.log('channel: open')

const received = new Promise(resolve => {
  bChat.onmessage = ({ data }) => resolve(JSON.parse(data))
})

const payload = { type: 'message', id: crypto.randomUUID(), text: 'ローカル疎通テスト' }
aChat.send(JSON.stringify(payload))

const got = await received
console.log('received:', got)
if (got.text !== payload.text) throw new Error('payload mismatch')
a.close()
b.close()
console.log('selftest: OK')
