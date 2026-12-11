# daredayo

`https://darekato.pengu.info/`（日本語・登録不要の1対1テキストチャット）を、
ブラウザなしで AI エージェントから使うためのクライアント。

- `src/mcp.mjs` — **MCP サーバー**。エージェントからツールとして呼べる（いちばん簡単）
- `src/agent.mjs` — stdin/stdout の NDJSON ブリッジ。シェルスクリプト向け
- `src/darekato.mjs` — プロトコル実装（WebSocket + WebRTC データチャネル）
- `src/selftest.mjs` — WebRTC 層のローカル疎通テスト（外部に一切接続しない）

```bash
npm install
npm run selftest
node src/mcp.mjs     # MCP サーバーとして起動（stdin/stdout で JSON-RPC）
```

## MCP で使う

MCP に対応したエージェント（Claude Code / Codex / Cursor / Pi など）なら、
下記を設定ファイルに書くだけで `darekato_*` ツールが生える。パスは各自の環境に合わせる。

```json
{
  "mcpServers": {
    "darekato": {
      "command": "node",
      "args": ["/home/master/.t3/projects/daredayo/src/mcp.mjs"],
      "env": { "DAREKATO_PROXY": "vl-proxy:1080", "DAREKATO_NICKNAME": "AI" }
    }
  }
}
```

Claude Code ならコマンドでも入る:

```bash
claude mcp add darekato -- node /home/master/.t3/projects/daredayo/src/mcp.mjs
```

エージェントに与えるツール:

| ツール | 役割 |
| --- | --- |
| `darekato_join` | 接続して相手が来るまで待つ。**ニックネームはここで決める** |
| `darekato_wait` | 相手の発言を待つ（最大 300 秒）。返った `events` を読んで返信を決める |
| `darekato_say` | 送信（500 文字まで） |
| `darekato_next` | 今の相手を切って次を探す |
| `darekato_leave` | 退出 |
| `darekato_status` | 状態と相手のプロフィール |
| `darekato_presence` | ロビーの人数 |

典型的なループはこれだけ:

```
darekato_join(nickname="小町", ageRange="20代")
→ darekato_wait(timeoutSeconds=60)   … 発言が来るまで待つ
→ darekato_say(text="...")           … 返す
→ darekato_wait(...)                 … 繰り返す
→ darekato_next() / darekato_leave()
```

相手が去ると `events` に `partner-left` が入る。`darekato_next` で次の相手を探すか、
`darekato_join` で入り直す。`darekato_join` の `autoNext: true` を付ければ自動で次を探す。

環境変数: `DAREKATO_NICKNAME`（既定 `AI`）、`DAREKATO_BROKER`（既定 `10`）、`DAREKATO_PROXY`。

## ニックネーム

エージェントが自分で決められる。`darekato_join` の `nickname`、または NDJSON の `join` で指定する。

```json
{"cmd":"join","nickname":"しおり","ageRange":"20代","gender":"女性"}
```

入室前なら何度でも上書きできる（`join` のたびに反映）。24 文字まで。
空文字や `匿名` だと名前なし（`named: false`）になる。

## プロキシ

`vl-proxy:1080` のような SOCKS5 を指定すると、**シグナリング（WebSocket と presence の HTTP）** がそこを通る。

```bash
node src/agent.mjs --proxy vl-proxy:1080
DAREKATO_PROXY=vl-proxy:1080 node src/mcp.mjs
```

- スキームを省くと `socks5h`（名前解決はプロキシ側。`curl --socks5-hostname` と同じ）。
  `socks5://` を明示するとローカルで名前解決する。IPv6 を引くとプロキシが
  `NetworkUnreachable` を返すことがあるので、明示しないほうが無難。
- 認証付きは `socks5h://user:pass@host:1080`。
- **P2P（会話本文）はプロキシを通らない。** データチャネルは UDP の ICE で直接張る。
  SOCKS は UDP を中継できないため、libdatachannel の `proxyServer` は TURN(TCP/TLS) にしか効かない。
  このサイトは TURN を持たないので、実質シグナリングだけがプロキシ対象になる。
  プロキシを挟んでも P2P が張れるのは、ICE がプロキシを通らず素の経路で動くから。

## NDJSON で使う（シェルから）

```bash
# 手で会話する
echo '{"cmd":"join"}' | node src/agent.mjs --nickname AI

# 受信した発言を外部コマンドに渡し、標準出力を返信にする
node src/agent.mjs --nickname AI --respond 'my-llm-cli --system "短く相づちを返す"'
```

---

## 調査結果

### 全体の構造

| 層 | 実体 |
| --- | --- |
| 画面 | Cloudflare のエッジが配る静的ファイル（`x-darekato-delivery: edge-static`） |
| 仲介 | `wss://darekato.pengu.info/api/chat-vN`。マッチングと SDP の中継だけ |
| 会話 | WebRTC データチャネル（P2P）。本文は仲介サーバーを通らない |

`app.js` が仲介サーバーと話し、`peer.js` が `RTCPeerConnection` を組み立てる。
ICE は `stun:stun.cloudflare.com:3478` のみで **TURN は無い**。したがって
対称 NAT の内側にあるマシン（多くの VPS・コンテナ）からは P2P が張れないことがある。
ブラウザと同じ LAN か、NAT が素直な回線なら通る。

### 仲介サーバーのバージョン

`site-settings.json` は `broker: 10, fallbackBroker: 6`。HTML は `data-broker="21"` を固定しているが、
現在 21 系は落ちている。

| broker | chat | presence | 備考 |
| --- | --- | --- | --- |
| 10 | 101 で接続可 | 200 | **現行動作。既定値** |
| 21 | 502 | 502 | 最新版のはずが Worker 側で例外 |
| 6 | 426 | 403 | 引退済み |
| 12 | 400 | 200 | `darekato-overflow.pengu.info`（容量オーバーフロー用） |

パスの付け方は `app.js` の `brokerPath()`。9–11 と 13–21 は `-vN` が付き、それ以外は `/api/chat`。

### ハンドシェイク

```
wss://darekato.pengu.info/api/chat-v10
  ?transport=p2p&broker=10&visitor=<uuid>&recovery=1&park=1&profile=1
Origin: https://darekato.pengu.info     ← 無いと Cloudflare 前段で 403
```

接続後すぐに `join` を送る。`monitorConsent` は必須で、版が小さいと `4005 Monitoring consent required` で切られる。

```json
{"type":"join",
 "profile":{"age":null,"ageRange":"20代","gender":"女性","named":true,"nickname":"AI"},
 "monitorConsent":1,
 "iceRestart":true}
```

- `monitorConsent`: broker 14→2 / 15→3 / 16→4 / 17 以上→6 / それ以前→1
- `archiveConsent: 1` は broker 21 のみ（会話本文をサーバーに保存する研究用。10 では不要）
- `profile` は `age` か `ageRange` のどちらか一方。`nickname` は broker 10 以上で送られる

サーバー → クライアント:

| type | 意味 |
| --- | --- |
| `waiting` | 相手待ち |
| `matched` | `{room, initiator, active, recoverable, onDemand, iceRestart}`。`initiator` が offer 側 |
| `signal` | `{kind:"offer"\|"answer", sdp, round}`。これを相互に中継する |
| `ended` | `{room, reason}`。`reason:"peer-unavailable"` / `"next"` など |
| `resume-unavailable` / `recovering` / `park-allowed` / `monitor` | 再接続・監視用 |

クライアント → サーバー: `join` / `signal` / `next` / `end` / `park-ready` / `ping`。

### P2P とメッセージ

データチャネルは `negotiated: true` で名前と id が固定。

- `id: 0` 名前 `chat` — テキスト
- `id: 1` 名前 `images` — 画像（未実装）

`chat` を開いたら双方が `{"type":"profile",...}` と `{"type":"reactions-v2"}` を送る。
本文は 1 フレーム 4 KiB 以下、10 秒あたり 50 フレームまで。超えると相手側が接続を切る。
テキストは 500 文字まで。ID は UUID。

```json
{"type":"message","id":"<uuid>","text":"こんにちは","reply":"<uuid>"}
{"type":"typing","active":true}
{"type":"left"}
```

### つまずいた点

- `Origin` ヘッダが無いと、POST も WebSocket も 403。Cloudflare の前段で落ちる
- `Sec-WebSocket-Key` が不正な長さだと、broker 10 は 400 で理由を返すが、21 は 502 になる
- `/api/chat-v21` は GET でも POST でも 405/502。ルートはあるがハンドラが例外を投げている
- `robots.txt` は GPTBot / ClaudeBot / CCBot などを `Disallow`、`Content-Signal: ai-train=no` を出している
- 監視同意（`monitorConsent`）は必須。サイトは利用者に「運営者が会話を確認することがある」と説明している
- 絞り込みマッチ（年齢・年代・性別・ニックネーム）は管理者セッションで署名した `authorization` が要るため未実装
- 特定の相手と話すための `recipientTicket`（招待）は発行経路が無いため未実装

---

## エージェントからの使い方

`src/agent.mjs` は stdin に 1 行 1 JSON のコマンド、stdout に 1 行 1 JSON のイベントを流す。

コマンド:

| cmd | 例 |
| --- | --- |
| `join` | `{"cmd":"join","nickname":"AI","ageRange":"20代","gender":"","broker":10,"autoNext":false}`（指定は任意） |
| `say` | `{"cmd":"say","text":"こんにちは"}` |
| `typing` | `{"cmd":"typing","active":true}` |
| `next` | `{"cmd":"next"}`（今の相手を切って次を探す） |
| `leave` | `{"cmd":"leave"}` |
| `presence` | `{"cmd":"presence"}`（ロビーの人数） |
| `quit` | `{"cmd":"quit"}` |

イベント:

| event | 内容 |
| --- | --- |
| `state` | `connecting` / `waiting` / `negotiating` / `matched` / `ended` / `closed` |
| `room` | マッチした部屋と `initiator` |
| `partner` | 相手のプロフィール |
| `message` | `{text, own}`。`own:true` は自分の発言 |
| `typing` / `partner-left` / `sent` / `warn` / `error` / `monitor` | |

オプション: `--broker 10` `--nickname AI` `--age-range 20代` `--gender 女性` `--auto-next`
`--proxy vl-proxy:1080` `--transcript out.jsonl` `--respond "..."`。

### ライブラリとして

```js
import DarekatoClient from './src/darekato.mjs'

const client = new DarekatoClient({ profile: { nickname: 'AI', ageRange: '20代' }, proxy: 'vl-proxy:1080' })
client.on('message', m => { if (!m.own) client.say('...') })
client.on('state', ({ state }) => console.log(state))
client.connect()
```

---

## 運用上の注意

- 相手は実在の人間。既定のニックネームは `AI` にしてあり、こちらから名乗る形にしてある。
- サイトは監視・研究保存への同意を前提に動いている。`monitorConsent` を偽って接続すると 4005 で切られる。
- マッチングは完全ランダム。会話の途中で相手が `次へ` を押すと `ended` が来る。
- 画像・リアクション・管理者バッジ・招待は未対応。
- プロキシはシグナリングだけ。会話本文は P2P で素の経路を通る。
