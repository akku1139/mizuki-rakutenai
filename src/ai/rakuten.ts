// SPDX-License-Identifier: AGPL-3.0-or-later

/// RakutenAI (@evex/rakutenai) のスレッドを ChatSession に適合させるアダプタ。
/// 会話の履歴とツールは RakutenAI のサーバー側にある。

import { User, type Thread } from '@evex/rakutenai';
import type { AIEvent, ChatContents, ChatSession } from './types.ts';

export class RakutenAIChat implements ChatSession {
  readonly label = 'rakutenai';
  readonly id: string;
  readonly #thread: Thread;

  constructor(thread: Thread) {
    this.#thread = thread;
    this.id = thread.id;
  }

  /** 新しい匿名ユーザーでスレッドを作る */
  static async create(): Promise<RakutenAIChat> {
    return new RakutenAIChat(await (await User.create()).createThread());
  }

  uploadFile(opts: { file: File, isImage?: boolean }) {
    return this.#thread.uploadFile(opts);
  }

  async *sendMessage(message: {
    mode?: 'USER_INPUT' | 'DEEP_THINK' | 'AI_READ',
    contents: ChatContents,
  }): AsyncGenerator<AIEvent> {
    for await (const chunk of this.#thread.sendMessage({
      mode: message.mode ?? 'USER_INPUT',
      contents: message.contents,
    })) {
      switch (chunk.type) {
        // SDK だけが持つ種類は、返信に使わないのでまとめて流す
        case 'event':
          yield { type: 'provider-event', kind: chunk.type, data: chunk.text };
          break;
        case 'annotation':
        case 'agent-step':
        case 'unknown':
          yield { type: 'provider-event', kind: chunk.type, data: chunk.data };
          break;
        case 'followup-filters':
          yield { type: 'provider-event', kind: chunk.type, data: chunk.filters };
          break;
        default:
          yield chunk;
      }
    }
  }
}
