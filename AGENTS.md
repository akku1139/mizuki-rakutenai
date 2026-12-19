# AGENTS.md

Discord / Fluxer で動くボット「瑞稀 (mizuki)」のリポジトリ。TypeScript をビルドせず
`node` で直接実行します。ドキュメント (`README.md`、`docs/*.md`) は日本語で書きます。

## コマンド

```sh
pnpm install
pnpm test        # node --test "tests/*.test.ts"
pnpm typecheck   # tsc --noEmit
```

`pnpm start` は `node --env-file=.env index.ts` で、Discord / Fluxer の実トークンが要ります。
**PR を出す前に `pnpm test` と `pnpm typecheck` の両方を緑にしてください**
(`.github/workflows/ci.yml` が main への push と PR で同じ2つを回します)。
テストはリポジトリのルートから実行します (`./data/` を相対パスで読むため)。

## 構成

```
index.ts          エントリーポイント。setupXxx() を呼んでログインするだけ
src/config.ts     設定の読み出し (data/config.json > 環境変数 > 既定値)。各機能は settings を見る
src/clients.ts    discord.js の Client 2つ (Discord / Fluxer) とボットのユーザー ID
src/log.ts        ログ (標準出力と、管理パネル用のリングバッファ)
src/utils.ts      splitLongString、createFileFromUrl などの共通処理
src/json-file.ts  ./data に置く JSON ファイルの読み書き (JsonFile)
src/ai/           AI アシスタント
  mod.ts            入口 (反応する条件)。commands / sessions / input / reply をつなぐ
  agent.ts          モデルの回し方 (Discord の応答とジョブで共通)
  openai/           OpenAI 互換 API (session = 会話のループ、wire = プロバイダの癖、
                    compactor = 履歴を予算に収める、retry = 再試行)
  tools/            モデルから呼べるツール
src/mcp/          MCP サーバーへの接続 (client)、接続管理 (registry)、OAuth (oauth)
src/memory/       記憶
src/admin/        管理パネル
src/jobs/         バックグラウンドジョブ
src/fluxsync/     Discord ⇔ Fluxer のチャンネル同期 (mod = 方向によらない転送の流れ、
                  sides = プラットフォームごとの出し方、state = 同期設定)
src/logging/      サーバーログ用 webhook
src/anka.ts, src/miq.ts   個別機能
tests/            node:test
emojisync.ts, purge.ts   単発スクリプト
docs/             機能ごとの仕様 (ai.md が AI の一次資料)
```

- 機能は `setupXxx()` で自分のイベントハンドラを登録します。`index.ts` はそれを呼ぶだけです。
- イベントハンドラは、失敗をその場で受けてログに残します (`void handler().catch(...)`)。
  投げっぱなしにすると unhandledRejection になり、原因が追えません。
- 設定を読むときは `settings` (`src/config.ts`) を使います。環境変数を各所で直接読まないでください
  (設定ファイルとの優先順位がファイルごとにずれます)。
- Fluxer は Discord 互換 API なので、同じ discord.js の `Client` を接続先だけ差し替えて使います。
- AI のプロバイダは `ChatSession` (`src/ai/types.ts`) を実装し、`PROVIDERS` に名前を、
  `factories` (`src/ai/providers.ts`) に作り方を足します。SDK だけが持つイベントは、アダプタで
  `provider-event` にまとめます (`src/ai/rakuten.ts`)。
- メンションで呼ぶコマンドは `Command` を定義して `commands` (`src/ai/commands.ts`) に並べます。
- fluxsync の転送は `from` 側 → `to` 側の形で 1 回だけ書きます (`src/fluxsync/mod.ts`)。Discord と Fluxer の
  違い (webhook の叩き方、本文の作り方) は `Side` (`sides.ts`) に置き、`mod.ts` に分岐を足さないでください。
- `./data` に JSON を保存するときは `JsonFile` (`src/json-file.ts`) を使います (無い・壊れているファイルは
  空として始める。親ディレクトリは書くときに作る)。`src/config.ts` だけは import 時に同期で読むので別です。
- AI ツールは `src/ai/tools/` に定義し、`builtinTools` (`tools/mod.ts`) に登録します。`$explain` 引数は
  `toOpenAITools` が自動で足し、`src/ai/openai/session.ts` が実行前に取り除いて進捗表示
  (`tool-call-detail`) に使います。ツールの `execute` には渡ってこないので、スキーマにも書かないでください。
- ツールには `ToolContext` が渡ります。話しかけてきたメッセージ (`msg`) はジョブには無いので、
  メッセージが要るツールは `hasMessage` で確かめて `NEEDS_MESSAGE` を返します。

## 規約

- ファイルの先頭に `// SPDX-License-Identifier: AGPL-3.0-or-later`。
- `.editorconfig`: スペース2つ、LF、UTF-8、行末の空白なし、末尾の改行あり。
- `tsconfig.json` は `erasableSyntaxOnly` + `verbatimModuleSyntax` です。
  - `enum`、`namespace`、コンストラクタのパラメータプロパティ (`constructor(private x: T)`) は使えません
    (型を消すだけでは実行できないため、Node が直接実行できない)。代替は `const` オブジェクト + union 型。
  - 型だけの import は `import type` にします。
  - import には拡張子 `.ts` を付けます。
- フォーマッタとリンタはありません。周りのコードの書き方 (2スペース、シングルクォート、
  末尾カンマあり、`export const f = (): T => {}`) に合わせてください。
- コメントと docs は日本語、識別子は英語です。新しいコメントを足すときは、そのファイルの
  既存コメントの言語に合わせます (`src/ai/embeds.ts` や `src/logging/mod.ts` は英語)。
- 依存を足すのは最終手段です。CI は `pnpm install --frozen-lockfile` なので、
  追加したら `pnpm-lock.yaml` も同じコミットに入れてください。
- コミットは `<領域>: <日本語の要約>` (例: `ai: openai: reasoning を返す`)。
  変更した振る舞いが `docs/*.md` に書いてある場合は、同じコミットで docs も直します。

## テストの書き方

`tests/*.test.ts` は `node:test` + `node:assert/strict` です。
テストフレームワークを足さないでください。外部 API は叩かず、`t.mock.method(globalThis, 'fetch', ...)`
で SSE を返すのがこのリポジトリの流儀です (`tests/openai-chat.test.ts` の `mockFetch` を参照)。

注意点:

- `src/config.ts` と `src/fluxsync/state.ts` は import 時に `./data/` を読みます。
  ファイルが無ければ空で開始するので、CI ではそのまま動きます。`./data/` に書くテスト
  (`tests/admin.test.ts`、`tests/fluxsync.test.ts`、`tests/ai-prefs.test.ts`) は、一時ディレクトリに
  `process.chdir` してから動的 `import()` しています。この順序を崩すと、リポジトリの `./data/` を書き換えます。
- ボットのユーザー ID など、import 時に決まる値があります (`src/clients.ts`)。環境変数で変えるテストは、
  `process.env` を先に設定してから動的 `import()` します。
- Discord のメッセージやチャンネルは、必要な部分だけを持つ偽物で代用します。`instanceof TextChannel` を
  通す必要があるときは `Object.create(TextChannel.prototype)` に足します (`tests/ai-handler.test.ts`)。
- OpenAI SDK (v7) は `fetch` に `Headers` インスタンスを渡します。素の object として読むと
  ヘッダーが `undefined` になるので、テストでは `new Headers(init.headers)` に通してください。

## 触るときに知っておくべきこと

- **再試行は `src/ai/openai/retry.ts` に一本化**しています。SDK 側の再試行は
  `maxRetries: 0` で止め、`fetch` に `fetchWithRetry` を差し込んでいます。
  SDK の既定 (2回・独自バックオフ) に戻すと、docs に書いた方針 (最大3回、`Retry-After` 尊重、
  60秒超は諦める、quota は再送しない、5xx・接続断は短い待ちで再試行、描画失敗の 400 は1回だけ)
  が効かなくなります。`tests/openai-retry.test.ts` がこれを見ています。
- **reasoning** は OpenAI 公式のスキーマに無いフィールドです。`reasoning_content` (DeepSeek 系) と
  `reasoning` (OpenRouter) の両方を読み、`reasoning-start` → `reasoning-delta` として流します。
  返信本文には入れませんが、プロバイダが要求する場合は会話履歴の assistant メッセージに
  `reasoning_content` / `reasoning` として再送します。**ツール呼び出しを含むメッセージだけは、
  そのモデルが思考過程を返すなら空でも必ず付けます** (直前の思考を要求するプロバイダがある)。
  思考過程を一度も返さないモデルには付けません (空文字は未知の引数として 400 になる)。
- **プロバイダの癖は `src/ai/openai/wire.ts` に集める**。履歴は癖の無い形で持ち、送る直前に
  `toWire` で各プロバイダが受け付ける形に直します (空の assistant を落とす、`content: null` を省く、
  対応の切れた `tool` を落とす、思考過程のフィールド名)。新しい癖に当たったら、会話のループ
  (`session.ts`) ではなくここに足してください。
- **会話履歴の不変条件** (`src/ai/openai/compactor.ts` の `Transcript`): 履歴の先頭は必ず `user` メッセージ。
  ツール呼び出しとその結果の間で切らない (`assistant` の `tool_calls` には必ず対応する `tool`
  メッセージを積む。ツールが例外を投げてもエラーを `tool` 本文にして積む)。
  ツールが何もしていないターンが空応答で終わったときだけ、ターンの前まで巻き戻す (`rollback`)。
  `tests/openai-history.test.ts` が守っています。
- **履歴はトークン数で auto-compact する** (`src/ai/openai/compactor.ts`)。コンテキストウィンドウの
  75% で古い方を要約 1 通に置き換え、直近 15,000 トークンは生で残します。件数で切る旧実装は
  廃止しました (ツールを多用する 1 ターンで 80 メッセージを超え、前のターンが丸ごと消えるため)。
  切れ目が `tool_calls` と `tool` の間にならないよう `safeCutPoint` を通すこと。
  順番は teapot と同じで、**まず古いツール出力を削り** (`#pruneOldToolResults`)、収まらなければ
  要約、要約が駄目でも破棄して必ず予算に収める (縮めないと 400 でセッションごと捨てられる)。
  保護範囲はトークンで数える (文字数で数えると日本語では全履歴が保護範囲に入って削れない)。
- **コンテキストウィンドウはモデルカタログから引く** (`src/ai/openai/model-meta.ts`、teapot の移植)。
  設定 > プロバイダの `/models` の `context_length` > models.dev の `limit.context` > 128k の順。
  カタログはホストで引き、値はプロバイダ優先・models.dev は穴埋め (両方欠けることがある)。
- **システムプロンプトは `src/ai/prompt.ts`**。セッション生成時に 1 回だけ組み立てる
  (ターンごとに変えると prefix cache が壊れる)。記憶の抜粋はユーザーメッセージ側に置く。
  Notion MCP には公開系のツールが無いので「公開する」指示は書かない (`public_url` は読み取り専用)。
- **記憶は `src/memory/`**。ChatGPT 方式 (保存した事実を毎ターン注入。検索しない) で、
  サーバーごとに `data/memory/<guildId>.json`。書き込みは `memory` ツールに一本化し、
  Notion を直接叩かせない (重複する)。**ローカルに DB は作らない**方針 (sakana 式の木を
  入れるときは Notion 側に置く)。
- **ツール定義は毎リクエスト評価** (`ToolSpec.definitions` は配列か関数)。MCP は再接続で
  ツールが増減するので、セッション生成時に固定すると「2 ターン目から MCP ツールが消える」
  (エラーでセッションが作り直された瞬間に接続が切れていると、そのセッションは以後ずっと無し)。
  MCP のツールは `src/ai/tools/mcp.ts` の 1 か所だけで足します。20 個を超えたら `search_tools` /
  `run_tool` の 2 つに畳みます (起動時にまとめて登録する経路は作らないこと。畳んだ意味が無くなる)。
- **MCP の結果は text だけではない** (`src/mcp/client.ts` の `resultText`)。`resource` /
  `resource_link` / `image` / `audio` / `structuredContent` をテキストにする。text だけを見ると
  GitHub MCP の `get_file_contents` の中身が消える (実際にこれで読めなかった)。
- **メッセージ検索は Discord の検索 API** (`search_messages`)。bot でも使える
  (`GET /guilds/{id}/messages/search`、要 `READ_MESSAGE_HISTORY`)。**使えないときはエラーを返す**
  (自前で遡るフォールバックもローカルでの絞り直しもしない — 最新しか見ていないのに網羅したと
  誤解させるため)。`OR` は API 非対応なので語ごとに検索してまとめる。日本語の文は助詞で割る。
  クエリの解釈は `src/ai/tools/search-query.ts`。
- **返信の整形は `src/utils.ts`**: `numberMessageLinks` (Discord のメッセージリンクを
  `[(1)](<url>)` の出典番号に。初出順・同じ URL は同じ番号)、`suppressEmbeds` (URL を `<...>` で
  囲んで embed を止める。コード内は触らない)、`splitLongString` (1500 文字分割。コードブロックは
  フェンスを付け直して壊さない)。
- **docs が仕様書です**。`docs/ai.md` にはプロバイダの違い、文脈の組み立て、添付ファイルの扱い、
  ツール一覧、429 対策が書いてあります。コードを読む前にここを読むのが速いです。
- ハードコードされたサーバー ID・チャンネル ID・ロール ID が多数あります
  (`docs/development.md` の表)。別サーバー向けの一般化は求められていません。
- `src/ai/sessions.ts` は 1 チャンネル × 1 ユーザー単位の会話を Promise チェーンで直列化します (`inTurn`)。
  非同期の処理を足すときは、この順序保証と `finally` の件数のデクリメントを壊さないでください。
- discord.js の `Guild` に `threads` はありません。スレッドは `guild.channels.cache` に入っています
  (`isThread()` で見分ける)。
- **管理パネルは、トークンを設定しない限り認証がありません** (`docs/admin.md`)。動いている環境が
  それを前提にしているので、既定の挙動は変えないでください。

## ドキュメント

| ファイル | 内容 |
|---|---|
| `docs/setup.md` | 必要なもの、環境変数、起動 |
| `docs/ai.md` | AI アシスタントの仕組み (プロバイダ、文脈、添付、ツール、429) |
| `docs/commands.md` | コマンド一覧 |
| `docs/fluxsync.md` | チャンネル同期 |
| `docs/features.md` | サーバーログ、安価、コイン監視、MiQ |
| `docs/scripts.md` | 単発スクリプト |
| `docs/development.md` | ディレクトリ構成、ハードコードされた ID、テストの一覧 |
