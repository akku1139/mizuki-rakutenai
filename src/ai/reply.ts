// SPDX-License-Identifier: AGPL-3.0-or-later

/// モデルの出力を Discord / Fluxer の投稿にする。
///
/// 本文は溜めておき、画像が来たときと最後にまとめて送る。ツールの進捗は 1 つの
/// メッセージを書き換えて見せ、返信を送る前に消す。

import type { Message, OmitPartialGroupDMChannel, Snowflake } from 'discord.js';
import { error, log } from '../log.ts';
import { isEffectivelyEmpty, numberMessageLinks, splitLongString, suppressEmbeds } from '../utils.ts';
import { formatUsage, type AgentResult } from './agent.ts';
import type { AIEvent } from './types.ts';

type Incoming = OmitPartialGroupDMChannel<Message<boolean>>;

/** 1 通の上限 (Discord は 2000 文字。フッターなどの余裕を見る) */
const PART_CHARS = 1500;

/** 見出しの深さを揃え、メッセージリンクを出典番号にし、URL のプレビューを止める */
const format = (text: string): string =>
  suppressEmbeds(numberMessageLinks(text.replace(/^####+ /gm, '### ')));

/** 入力中の表示。出せなくても返信は続ける */
export const showTyping = (m: Incoming): void => {
  void m.channel.sendTyping().catch(() => {});
};

export class Reply {
  readonly #to: Incoming;
  /** まだ送っていない本文 */
  #pending = '';
  /** 次に送るのが最初の 1 通か (最初だけリプライにする) */
  #first = true;
  /** サムネイルを貼った投稿。完成した画像が来たら、その URL に書き換える */
  #imageMessage: Message | undefined;
  #toolLog: Message | undefined;
  /** 送ったメッセージ (ツールの進捗は含まない) */
  readonly sentIds: Snowflake[] = [];

  constructor(to: Incoming) {
    this.#to = to;
  }

  /** 最初の 1 通だけリプライ、残りは通常の投稿として送る */
  async #post(parts: string[]): Promise<Message[]> {
    const sent: Message[] = [];
    let first = this.#first;
    for (const part of parts) {
      sent.push(first ? await this.#to.reply(part) : await this.#to.channel.send(part));
      first = false;
    }
    this.sentIds.push(...sent.map(msg => msg.id));
    return sent;
  }

  /** 本文を整形し、分割して送る。本文を送ったら、以降はリプライにしない */
  async #send(text: string): Promise<Message[]> {
    const sent = await this.#post(splitLongString(format(text), PART_CHARS));
    this.#first = false;
    return sent;
  }

  async #flush(): Promise<void> {
    if (isEffectivelyEmpty(this.#pending)) return;
    const text = this.#pending;
    this.#pending = '';
    await this.#send(text);
  }

  /**
   * RakutenAI の画像生成: サムネイルの URL を貼り、完成したら最終版の URL に書き換える。
   * URL はそのまま送る (本文と同じ整形を通すと `<...>` で囲まれ、画像が表示されない)。
   * 本文より先に画像を出したときは、画像も、その後の本文もリプライになる。
   */
  async #showImage(url: string, final: boolean): Promise<void> {
    await this.#flush();
    if (this.#imageMessage !== undefined) await this.#imageMessage.edit({ content: url });
    else this.#imageMessage = (await this.#post([url]))[0];
    if (final) this.#imageMessage = undefined;
  }

  /** ツールの進捗を、1 つのメッセージを書き換えて見せる。出せなくても続ける */
  async #showToolCall(name: string, description: string): Promise<void> {
    const text = `-# ${description !== '' ? `${description} ` : ''}(\`${name}\`)...`;
    const failed = (e: unknown): void => error('failed to show the tool progress:', e);
    if (this.#toolLog === undefined) {
      this.#toolLog = await this.#to.channel.send(text).catch(e => { failed(e); return undefined; });
    } else {
      // 書き換えは待たない (待つと、ツールの実行がレート制限のぶん遅れる)
      void this.#toolLog.edit(text).catch(failed);
    }
  }

  async onEvent(event: AIEvent): Promise<void> {
    switch (event.type) {
      case 'reasoning-start':
        log('start reasoning...');
        break;

      case 'reasoning-delta':
        log('reasoning:', event.text);
        break;

      case 'text-delta':
        log('gen:', event.text);
        this.#pending += event.text;
        break;

      case 'image-thumbnail':
      case 'image':
        log('image:', event.url);
        showTyping(this.#to);
        await this.#showImage(event.url, event.type === 'image');
        break;

      case 'tool-call':
        log('function call:');
        showTyping(this.#to);
        break;

      case 'tool-call-detail':
        log('fc:', event);
        await this.#showToolCall(event.data.name, event.data.description);
        break;

      case 'tool-result':
        log('tool result:', event.data);
        showTyping(this.#to);
        break;

      case 'error':
        this.#pending += `ERROR:\n\`\`\`json\n${JSON.stringify(event, null, 2)}\n\`\`\`\n`;
        break;

      case 'usage':
        log('usage:', event.usage);
        break;

      default:
        log(this.#to.id, 'gen :', event);
        break;
    }
  }

  /** 残りの本文にフッター (モデル、ツールの回数、トークン) を付けて送る */
  async finish(label: string, result: AgentResult): Promise<void> {
    const tools = result.tools.size > 0 ? ` (${Array.from(result.tools, ([k, v]) => `\`${k}\`: ${v}`).join(', ')})` : '';
    const usage = result.usage !== undefined ? ` (tokens: ${formatUsage(result.usage)})` : '';
    // 返信の送信に失敗しても、ツールの進捗は消す
    if (this.#toolLog !== undefined) void this.#toolLog.delete().catch(e => error('failed to delete the tool progress:', e));
    await this.#send(`${this.#pending.trim()}\n-# model: ${label}${tools}${usage}`);
  }
}
