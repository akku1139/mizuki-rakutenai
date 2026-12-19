# 開発

## ディレクトリ構成

```
index.ts            エントリーポイント。各機能を登録して Discord と Fluxer にログインする
src/
  config.ts         設定の読み出し (data/config.json > 環境変数 > 既定値)
  clients.ts        Discord と Fluxer のクライアント、ボットのユーザー ID
  log.ts            ログ (標準出力と、管理パネル用のリングバッファ)
  utils.ts          返信の整形 (分割、メッセージリンク、embed の抑止) などの共通処理
  json-file.ts      ./data に置く JSON ファイルの読み書き
  ai/               AI アシスタント (docs/ai.md)
    openai/         OpenAI 互換 API のアダプタ
    tools/          モデルから呼べるツール
  mcp/              MCP サーバーへの接続、接続管理、OAuth (docs/ai.md)
  memory/           記憶 (docs/ai.md)
  admin/            管理パネル (docs/admin.md)
  jobs/             バックグラウンドジョブ (docs/admin.md)
  fluxsync/         チャンネル同期 (docs/fluxsync.md)
  logging/          サーバーログ (docs/features.md)
  anka.ts           安価 (docs/features.md)
  miq.ts            MiQ (docs/features.md)
tests/              テスト
emojisync.ts        絵文字移行スクリプト (docs/scripts.md)
purge.ts            一括削除ボット (docs/scripts.md)
start.sh            本番用の起動ループ
```

## 設計

- Discord と Fluxer は、どちらも discord.js の `Client` で扱います。
  Fluxer は Discord 互換の API を持つので、REST と WebSocket の接続先を差し替えるだけで動きます (`src/clients.ts`)。
- 各機能は `setupXxx()` で自分のイベントハンドラを登録します。`index.ts` はそれを呼んでログインするだけです。
- 設定は `src/config.ts` の `settings` から読みます。「設定ファイル > 環境変数 > 既定値」の順番と
  環境変数の名前は、そこにだけ書きます。管理パネルが書き換える値 (`mcpServers` / `blacklistedChannels`) は
  `config` を直接読み書きします。
- イベントハンドラは、失敗をその場で受けてログに残します (投げっぱなしにしない)。
  転送やログの失敗で bot 全体を止めないためです。
- AI のプロバイダを追加するには、`ChatSession` (`src/ai/types.ts`) を実装し、
  `PROVIDERS` に名前を、`factories` (`src/ai/providers.ts`) に作り方を追加します (片方だけだと型エラーになります)。
  イベントの型は `@evex/rakutenai` の `Thread.sendMessage` の戻り値を元にしています。
- AI ツールを追加するには、`src/ai/tools/` に `AITool` を定義して `builtinTools` (`tools/mod.ts`) に登録します。
  ツールには動いている場面 (`ToolContext`) が渡ります。話しかけてきたメッセージが要るツールは、
  メッセージが無い場面 (バックグラウンドジョブ) では `NEEDS_MESSAGE` を返します。
- メンションで呼ぶコマンド (`clear` など) は、`Command` (反応するパターンと処理) を `src/ai/commands.ts` の
  `commands` に並べます。
- チャンネル同期の転送は、方向によらない形 (`from` 側で起きたことを `to` 側に反映する) で
  `src/fluxsync/mod.ts` に 1 回だけ書きます。Discord と Fluxer の違いは `Side` (`sides.ts`) の実装
  (`side-discord.ts` / `side-fluxer.ts`) が持ちます。
- `./data` に置く JSON は `JsonFile` (`src/json-file.ts`) で読み書きします。無い・壊れているファイルは
  空として始め、親ディレクトリは書くときに作ります。`src/config.ts` は import 時に同期で読むので使いません。
- OpenAI 互換 API のプロバイダごとの癖 (送るメッセージの形、思考過程のフィールド) は
  `src/ai/openai/wire.ts` に集めます。会話のループ (`session.ts`) には書きません。
- ファイルは小さく保ちます (ソースは 200 行まで、テストは 350 行まで。`tests/file-size.test.ts` が見ます)。
  1 ファイル 1 役割にし、先頭のコメントに役割と守ることを書きます。超えたら役割ごとに分けます。
  直したいことから見るファイルを引く表は `AGENTS.md` の「どこを直すか」にあります。

## ハードコードされた値

次の ID や URL はコードに直接書かれています。別のサーバーで動かすときは、`data/config.json` で上書きするか、
書き換えが必要です。

| 値 | 場所 | 用途 |
|---|---|---|
| `1379433738143924284` | `src/config.ts` | Discord の瑞稀のユーザー ID (コマンド判定、システムプロンプト) |
| `1493977173863738082` | `src/config.ts` | Fluxer の瑞稀のユーザー ID |
| `1255359848644608035` | `src/config.ts`、`emojisync.ts` | Evex の Discord サーバー ID |
| `1493971310876907609` | `src/config.ts`、`emojisync.ts` | Evex の Fluxer サーバー ID |
| `1493964990916384451` | `src/config.ts` | `=syncsetup` を実行できる Fluxer ユーザー |
| `1218933751950872728` | `src/ai/prompt.ts` | システムプロンプトで、指示を聞く相手として名指ししているユーザー |
| BAN リストの 3 人 | `src/ai/mod.ts` | AI が反応しないユーザー |
| `1255803402898898964` | `purge.ts` | `!purge` を実行できるロール |
| `https://api.fluxer.app` など | `src/config.ts`、`emojisync.ts` | Fluxer の API と CDN |
| `https://miq.otnc.dev` | `src/config.ts` | MiQ の API |

## テストと型チェック

```sh
pnpm test        # node --test "tests/*.test.ts"
pnpm typecheck   # tsc --noEmit
```

テストは「壊れると実害が出る約束事」と、機能ごとの一連の流れに絞っています。
外部には出ません (`fetch` と、Discord / Fluxer のクライアントをモックします)。

| ファイル | 内容 |
|---|---|
| `tests/ai-handler.test.ts` | メンションから返信までの流れ (反応する条件、会話の継続と破棄、ツールの進捗、エラー、分割) |
| `tests/ai-context.test.ts`、`tests/ai-embeds.test.ts` | モデルに渡す文脈の行の形、文字数の上限、embed・添付・転送の扱い |
| `tests/openai-chat.test.ts` | リクエストの形、思考過程、添付ファイル、ツール呼び出しの組み立て |
| `tests/openai-history.test.ts` | 履歴の不変条件 (ツール呼び出しと結果の対応、空の返答、思考過程の再送) |
| `tests/openai-compact.test.ts` | トークン数による auto-compact (削る・要約・破棄、切れ目、カタログ参照) |
| `tests/openai-retry.test.ts` | 429・5xx・接続断・描画失敗の再試行 |
| `tests/model-meta.test.ts` | モデルカタログ (models.dev とプロバイダの /models) の解決 |
| `tests/ai-tools.test.ts` | ツール定義 (`$explain`)、`fetch_message`、Web のツール |
| `tests/search-query.test.ts` | メッセージ検索のクエリ解釈と、検索 API の呼び出し・エラー |
| `tests/mcp-result.test.ts` | MCP のツール結果 (resource / 画像) のテキスト化 |
| `tests/memory.test.ts` | 記憶の保存・重複排除・上限・想起の優先順・`memory` ツール |
| `tests/ai-prefs.test.ts` | ユーザーごとのプロバイダ設定の保存と読み込み |
| `tests/admin.test.ts` | 管理パネルの API (認証、MCP サーバーの登録と接続、ブラックリスト、index ジョブ) |
| `tests/jobs.test.ts` | バックグラウンドジョブ (Discord に送らない実行・エラー・中断) |
| `tests/fluxsync.test.ts` | チャンネル同期 (投稿・編集・削除の転送、転送しないもの、失敗時) |
| `tests/features.test.ts` | サーバーログと安価 |
| `tests/file-size.test.ts` | ファイルの行数の上限と、SPDX ヘッダー |
| `tests/utils.test.ts` | 返信の整形 (分割、メッセージリンク、embed の抑止) |

GitHub Actions (`.github/workflows/ci.yml`) で、main への push と PR のたびに両方を実行します。

## 返信の組み立て

`src/ai/reply.ts` が返信を送る前に `src/utils.ts` を通します。

- `numberMessageLinks`: 裸の Discord / Fluxer メッセージリンクを `[(1)](<url>)` の出典番号にする
  (初出順、同じ URL は同じ番号、コード内は触らない)。`[この発言](url)` の形はラベルを残し、
  URL を `<...>` で囲むだけ
- `suppressEmbeds`: URL を `<...>` で囲む (リンクのプレビューを出さない)。コードブロック・
  インラインコードの中は触らない
- `splitLongString`: 1500 文字で分割。**コードブロックは壊さない** — 収まるものはそのまま、
  収まらないものはフェンスを付け直して分割する (`issue#3`)

## コーディング規約

- ファイルの先頭に `// SPDX-License-Identifier: AGPL-3.0-or-later` を書きます
- `.editorconfig` に従います (スペース2つ、LF、UTF-8、末尾の改行あり)
- `tsconfig.json` は `erasableSyntaxOnly` を有効にしています。
  Node.js で直接実行するため、`enum` や `namespace` など、型を消すだけでは実行できない構文は使えません
- import には拡張子 `.ts` を付けます
