// SPDX-License-Identifier: AGPL-3.0-or-later
import { log, info, warn, error } from '../log.ts';

/// Mention-triggered AI assistant (RakutenAI / OpenAI互換API).

import {
  type Message,
  MessageReferenceType,
  TextChannel,
  ThreadChannel,
  type OmitPartialGroupDMChannel,
  type Snowflake,
} from 'discord.js';
import { type Thread, User } from '@evex/rakutenai';
import process from 'node:process';
import { config, get } from '../config.ts';
import { DISCORD_USER_ID, discord, FLUXER_USER_ID, fluxer } from '../clients.ts';
import { whMapFluxer } from '../fluxsync/state.ts';
import { createFileFromUrl, getFileName, isEffectivelyEmpty, numberMessageLinks, splitLongString, suppressEmbeds } from '../utils.ts';
import { formatUsage, runAgent } from './agent.ts';
import { buildContextBlock } from './context.ts';
import { recall } from '../memory/recall.ts';
import { loadMemory } from '../memory/store.ts';
import { embedImageUrls } from './embeds.ts';
import { OpenAICompatChat } from './openai.ts';
import { getUserProvider, loadPrefs, setUserProvider } from './prefs.ts';
import { buildSystemPrompt } from './prompt.ts';
import { getAitoolsSpec, refreshMcpTools } from './tools.ts';
import { connectAllMcp } from './mcp-registry.ts';
import type { AIEvent, ChatContents, ChatSession, ProviderName } from './types.ts';
import { isProviderName, PROVIDERS } from './types.ts';
// 循環 import: jobs/mod.ts もこのモジュールの createChatSession 等を import する。
// enqueueJob は Discord イベントハンドラの実行時 (全モジュール初期化後) にだけ呼び、評価時には触らないため ESM live binding で安全。
import { enqueueJob } from '../jobs/mod.ts';

/** RakutenAIのThreadをChatSessionに適合させる */
class RakutenAIChat implements ChatSession {
  readonly label = 'rakutenai';
  readonly id: string;
  readonly t: Thread;

  constructor(t: Thread) {
    this.t = t;
    this.id = t.id;
  }

  uploadFile(opts: { file: File, isImage?: boolean }) {
    return this.t.uploadFile(opts);
  }

  async *sendMessage(message: {
    mode?: 'USER_INPUT' | 'DEEP_THINK' | 'AI_READ',
    contents: ChatContents,
  }): AsyncGenerator<AIEvent> {
    yield* this.t.sendMessage({
      mode: message.mode ?? 'USER_INPUT',
      contents: message.contents,
    } as never);
  }
}

/** The message and the messages forwarded in it, whose attachments and embeds live in the snapshots. */
const withSnapshots = (m: Message<boolean>) => [m, ...m.messageSnapshots.values()];

/**
 * The replied-to message and the posts by the same author around it,
 * which often carry the images or links the question is about.
 * Replies to our own messages are skipped; the conversation already has them.
 */
const fetchRepliedMessages = async (m: OmitPartialGroupDMChannel<Message<boolean>>): Promise<Message<boolean>[]> => {
  // 転送も reference を持つが、中身は messageSnapshots にある
  if (!m.reference || m.reference.type === MessageReferenceType.Forward || m.reference.channelId !== m.channelId) return [];
  const refId = m.reference.messageId;
  if (!refId) return [];
  try {
    const ref = await m.channel.messages.fetch(refId);
    if (ref.author.id === DISCORD_USER_ID || ref.author.id === FLUXER_USER_ID) return [];
    const around = await m.channel.messages.fetch({ around: refId, limit: 10 });
    return [...around.values()]
      .filter(msg => msg.author.id === ref.author.id && msg.id !== m.id)
      .sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  } catch (e) {
    error('failed to fetch the replied message:', e);
    return [];
  }
};

interface ChatEntry {
  t: ChatSession,
  q: Promise<void>,
  lastIds: Snowflake[],
  provider: ProviderName,
  /** 現在実行中のターンの中断用 (#41/#1) */
  controller?: AbortController,
  /** clear/aimodel で破棄された世代。キュー待ちの古いジョブを実行せず drain する */
  dead?: boolean,
}

/** 既定のプロバイダ (env: AI_PROVIDER、未指定なら rakutenai) */
const defaultProvider = (): ProviderName => {
  const v = get(config, 'ai.defaultProvider', process.env['AI_PROVIDER'] ?? 'rakutenai');
  return isProviderName(v) ? v : 'rakutenai';
};

/** 自動 index ジョブの間引き: チャンネルごとの最終投入時刻 */
const lastAutoIndexAt = new Map<string, number>();
/** 同じチャンネルの自動 index は最低この間隔を空ける (ms)。連投・雑談でのジョブ連発と抽出 call コストを抑える */
const AUTO_INDEX_INTERVAL_MS = 15 * 60 * 1000;
/** 自動 index で読む直近ログ件数 (手動 index の既定 100 より軽い) */
const AUTO_INDEX_LIMIT = 30;

/**
 * チャンネルごとの新しいセッションを作る。
 * - rakutenai: システムプロンプトは毎回の入力の先頭に結合して渡す (サーバー側でツールを提供)
 * - openai: 環境変数 OPENAI_BASE_URL / OPENAI_API_KEY / OPENAI_MODEL を使用し、
 *   システムプロンプトは setSystemPrompt で渡す。ツール (function calling) もこちらにのみ渡す
 */
export const createChatSession = async (
  provider: ProviderName,
  meta?: { guildName?: string | undefined, channelName?: string | undefined },
): Promise<ChatSession> => {
  if (provider === 'openai') {
    const active = get(config, 'ai.activeOpenaiProfile', null);
    const profile = active ? get(config, `ai.openaiProfiles.${active}`, {}) : {};
    const chat = new OpenAICompatChat(
      {
        baseUrl: profile.baseUrl ?? get(config, 'ai.openaiProfiles.openai.baseUrl', process.env['OPENAI_BASE_URL'] ?? 'https://api.openai.com/v1'),
        apiKey: profile.apiKey ?? get(config, 'ai.openaiProfiles.openai.apiKey', process.env['OPENAI_API_KEY'] ?? ''),
        model: profile.model ?? get(config, 'ai.openaiProfiles.openai.model', process.env['OPENAI_MODEL'] ?? 'gpt-4o-mini'),
        contextWindowTokens: profile.contextWindowTokens ?? get(config, 'ai.contextWindowTokens', undefined),
      },
      getAitoolsSpec(),
    );
    if (meta?.guildName !== undefined && meta.channelName !== undefined) {
      chat.setServerContext(meta.guildName, meta.channelName);
    }
    return chat;
  }
  return new RakutenAIChat(await (await User.create()).createThread());
};

/** 新規エントリを作成する。RakutenAIの場合はシステムプロンプトを返す */
const newEntry = async (
  provider: ProviderName,
  m: OmitPartialGroupDMChannel<Message<boolean>>,
): Promise<{ entry: ChatEntry, rep: string }> => {
  const rep = await buildSystemPrompt(m.guild, provider);
  const t = await createChatSession(provider, {
    guildName: m.guild?.name,
    channelName: m.channel.isDMBased() ? undefined : m.channel.name,
  });
  t.setSystemPrompt?.(rep);
  return {
    entry: { t, q: Promise.resolve(), lastIds: [], provider },
    rep: t.setSystemPrompt == null ? rep : '',
  };
};

const chatStore = new Map<string, ChatEntry>();

let aiWaitingJobs = 0;
let aiProcessingJobs = 0;

/**
 * 実行中/待機中のターンを持つセッションを安全に捨てる (#41)。
 * 実行中なら abort し、古い世代を dead にしてキュー待ちを drain させ、Map から消す。
 * clear/aimodel が実行中ジョブと衝突して直列化が壊れるのを防ぐ。
 */
const resetEntry = (contextKey: string): ChatEntry | undefined => {
  const old = chatStore.get(contextKey);
  if (old) {
    old.dead = true;
    old.controller?.abort();
    warn('reset session, aborting active turn:', contextKey);
  }
  chatStore.delete(contextKey);
  return old;
};

const sendMessage = async (text: string, m: OmitPartialGroupDMChannel<Message>, first: boolean): Promise<Message[]> => {
  const parts = splitLongString(suppressEmbeds(numberMessageLinks(text.replace(/^####+ /gm, '### '))), 1500);

  const sentMessages: Message[] = [];

  for(const part of parts) {
    if(first) {
      // 最初の1通は reply。本文の @everyone/ロール/他ユーザー通知は parse:[] で防ぎ、reply 先の通知だけ repliedUser で残す
      sentMessages.push(await m.reply({
        content: part,
        allowedMentions: { parse: [], repliedUser: true },
      }));
      first = false;
    } else {
      // 2通目以降は単体の channel.send。reply 参照が無いので repliedUser は効かない
      sentMessages.push(await m.channel.send({
        content: part,
        allowedMentions: { parse: [] },
      }));
    }
  }

  return sentMessages;
};

const BAN_LIST: Snowflake[] = [
  '780271314086526986', // たまね, なんか前abuseしてたので
  '851357394976899116', // Rion, よくわからん
  '665828120330240001', // noname, abuseされたので
];

const aiHandler = async (m: OmitPartialGroupDMChannel<Message<boolean>>) => {
  if (
    !m.author.bot
    && (m.mentions.users.has(DISCORD_USER_ID) || m.mentions.users.has(FLUXER_USER_ID) || /mizuki|瑞稀/i.test(m.content))
    && (m.channel instanceof TextChannel || m.channel instanceof ThreadChannel)
    && m.guild !== null
    && !BAN_LIST.includes(m.author.id)
  ) {
    // セッションは「チャンネル x ユーザー」単位。Fluxer同期チャンネルはDiscord側のIDに正規化する。
    const fluxerLink = whMapFluxer[m.channelId];
    const channelKey = fluxerLink ? fluxerLink.targetChannelID : m.channelId;
    const contextKey = `${channelKey}:${m.author.id}`;

    // clear [追加指示]: セッションをリセットする。完全一致の clear だけでなく
    // "<@bot> clear 指示" の形も受け付け、指示があればそれを新しい最初の依頼として処理する (#8)
    const clearBases = [`<@${DISCORD_USER_ID}> clear`, `<@${FLUXER_USER_ID}> clear`];
    let clearInstruction: string | null = null;
    for (const base of clearBases) {
      if (!m.content.startsWith(base)) continue;
      const remainder = m.content.slice(base.length);
      // "clear" の直後は末尾か空白区切り。clearxyz のような別語は clear コマンドとして扱わない
      const separated = remainder === '' || remainder.trimStart().length !== remainder.length;
      if (!separated) continue;
      clearInstruction = remainder.trim();
      break;
    }
    if (clearInstruction !== null) {
      resetEntry(contextKey);
      if (clearInstruction === '') {
        await m.reply('chat context destroyed.');
        return;
      }
      // 追加指示付き: "@bot clear" 自体を履歴・文脈に残さず、指示だけを依頼文として通常処理へ流す
      m.content = clearInstruction;
    }
    if (m.content === `<@${DISCORD_USER_ID}> chatlist` || m.content === `<@${FLUXER_USER_ID}> chatlist`) {
      await m.reply(`job queue: \`{ waiting: ${aiWaitingJobs}, processing : ${aiProcessingJobs} }\`\ncontext list:\n\`\`\`json\n${JSON.stringify(Array.from(chatStore.entries()).map(([k, v]) => [k, v.provider, v.t.label]), null, 2)}\n\`\`\``);
      return;
    }

    // aimodel [provider]: 呼び出したユーザーのAIバックエンドを表示/切り替える (=aimodel でも可)
    const modelMatch = m.content.match(`^<@(${DISCORD_USER_ID}|${FLUXER_USER_ID})> =?aimodel(\\s+(\\S+))?$`);
    if (modelMatch) {
      const p = modelMatch[3];
      if (p === undefined) {
        const current = getUserProvider(m.author.id) ?? defaultProvider();
        await m.reply(`your AI model: \`${current}\`\navailable: ${PROVIDERS.map(x => `\`${x}\``).join(', ')}\nusage: \`@bot aimodel <provider>\``);
        return;
      }
      if (!isProviderName(p)) {
        await m.reply(`unknown provider: \`${p}\`\navailable: ${PROVIDERS.map(x => `\`${x}\``).join(', ')}`);
        return;
      }
      try {
        await setUserProvider(m.author.id, p); // 永続化
        resetEntry(contextKey);                // 実行中ターンを abort し履歴をリセットして新モデルで開始
        await m.reply(`AI model switched to \`${p}\`. chat context was reset.`);
      } catch (e) {
        await m.reply(`failed to switch: ${e}`);
      }
      return;
    }

    let rep: string = '';
    let entry = chatStore.get(contextKey);
    if (entry === undefined) {
      // ユーザー単位の設定 > env (AI_PROVIDER) の既定
      ({ entry, rep } = await newEntry(getUserProvider(m.author.id) ?? defaultProvider(), m));
      chatStore.set(contextKey, entry);
    }

    const { t: chat } = entry;

    const previousTask = entry.q;
    let resolveNext: () => void = () => error(m.id, 'Execute off-queue');
    entry.q = new Promise((resolve) => {
      resolveNext = resolve;
    });

    // ターン単位の制御ハンドル (catch/finally からも参照できるよう try の外)
    let turnController: AbortController | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let typingTimer: ReturnType<typeof setInterval> | undefined;

    try {
      ++aiWaitingJobs;
      await previousTask;
      --aiWaitingJobs;
      ++aiProcessingJobs;
      info(m.id, ': start');

      // clear/aimodel で捨てられた世代のキュー待ちジョブは実行せず、キューを次へ流す (#41)
      if (entry.dead) {
        info(m.id, ': skip stale queued turn after session reset');
        return;
      }

      // 無進捗でストリームが詰まっても abort して runAgent を終了させ、
      // finally でキューを必ず解放する (#1)。jobs の AbortController と同じ方式。
      turnController = new AbortController();
      entry.controller = turnController;
      const IDLE_TIMEOUT_MS = 120_000;
      const armIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          warn(m.id, ': no stream progress, aborting turn');
          turnController?.abort();
        }, IDLE_TIMEOUT_MS);
      };
      armIdle();

      // 生成中はバックグラウンドで定期的に typing を送る (#37)。
      // イベント駆動の個別 sendTyping はやめ、タイマーは終了時に必ず止める。
      void m.channel.sendTyping().catch(() => {});
      typingTimer = setInterval(() => {
        void m.channel.sendTyping().catch(() => {});
      }, 8_000);

      // ★ 最後に自分が投稿したメッセージID（存在すれば after に指定）
      const lastBotMsgId = entry.lastIds.length > 0
        ? entry.lastIds[entry.lastIds.length - 1]  // 一番最後に送信したID
        : undefined;

      // 直近のメッセージを取得（自分が最後に投稿したIDより後だけ）
      const recentMessages = await m.channel.messages.fetch({ limit: 35, before: m.id });

      const sorted = [...recentMessages.values()]
        .filter(msg => !lastBotMsgId || BigInt(msg.id) > BigInt(lastBotMsgId))
        .sort((a, b) => a.createdTimestamp - b.createdTimestamp);

      const replied = await fetchRepliedMessages(m);
      const contextBlock = buildContextBlock(m, sorted, entry.lastIds, rep.length, replied);

      // 覚えていること (ChatGPT の user memory と同じく、検索せず毎ターン常駐させる)
      let memoryBlock = '';
      try {
        memoryBlock = recall({
          memory: await loadMemory(m.guild.id),
          userId: m.author.id,
          text: [m.content, ...replied.map(r => r.content)].join('\n'),
        }).text;
      } catch (e) {
        // 記憶が読めなくても会話は止めない
        error('memory recall failed:', e);
      }

      const attachmentFiles = await Promise.all(withSnapshots(m).flatMap(s => [...s.attachments.values()]).map(async f => {
        log('file:', f.url, f.name);
        const file = await createFileFromUrl(f.proxyURL, f.name);
        return chat.uploadFile({ file, isImage: file.type.startsWith('image/') })
      }));

      // embed の画像 (リンクのプレビューなど) と返信先の添付ファイル。取れなかったものは飛ばす
      const extraSources = [
        ...[m, ...replied].flatMap(msg => embedImageUrls(withSnapshots(msg).flatMap(s => s.embeds))
          .map(url => ({ url, name: getFileName(url) || 'image', imageOnly: true }))),
        ...replied.flatMap(msg => withSnapshots(msg).flatMap(s => [...s.attachments.values()]))
          .map(a => ({ url: a.proxyURL, name: a.name, imageOnly: false })),
      ];
      const extraFiles = await Promise.all(extraSources.map(async ({ url, name, imageOnly }) => {
        try {
          log('file:', url, name);
          const file = await createFileFromUrl(url, name);
          const isImage = file.type.startsWith('image/');
          if (imageOnly && !isImage) return undefined;
          return await chat.uploadFile({ file, isImage });
        } catch (e) {
          error('failed to load a file:', url, e);
          return undefined;
        }
      }));
      const files = [...attachmentFiles, ...extraFiles.filter(f => f !== undefined)];

      const input = rep + memoryBlock + (memoryBlock === '' ? '' : '\n') + contextBlock;

      log(m.id, `[${chat.label}]`, input);

      // エージェントループは共通実装 (src/ai/agent.ts)。ここは Discord への出し方だけを持つ
      let pending = '';
      let first = true;
      let last: Message | undefined;
      const sentMessageIds: Snowflake[] = [];
      let toolLogMsg: Message | undefined;

      const flushText = async (): Promise<void> => {
        if (isEffectivelyEmpty(pending)) return;
        const msgs = await sendMessage(pending, m, first);
        sentMessageIds.push(...msgs.map(msg => msg.id));
        pending = '';
        first = false;
      };

      const result = await runAgent(
        chat,
        [
          { type: 'text', text: input },
          ...(files.map(f => ({ type: 'file', file: f } as const))),
        ],
        { msg: m },
        {
          signal: turnController?.signal,
          onEvent: async (gen) => {
            armIdle();
            switch (gen.type) {
              case 'reasoning-start':
                log('start reasoning...');
                break;

              case 'reasoning-delta':
                log('reasoning:', gen.text);
                break;

              case 'text-delta':
                log('gen:', gen.text);
                pending += gen.text;
                break;

              case 'image-thumbnail':
              case 'image':
                log('image:', gen.url);

                await flushText();

                if (last) await last.edit({ content: gen.url });
                else {
                  const msgs = await sendMessage(gen.url, m, first);
                  last = msgs[0];
                  sentMessageIds.push(...msgs.map(msg => msg.id));
                }

                if (gen.type === 'image') last = void 0;
                break;

              case 'tool-call':
                log('function call:');
                break;

              case 'tool-call-detail': {
                log('fc:', gen);
                // ツール実行前に溜まった本文を flush (画像イベントと同じ)。空なら no-op。
                await flushText();
                const toolText = `-# ${gen.data.description !== '' ? `${gen.data.description} ` : ''}(\`${gen.data.name}\`)...`
                if (!toolLogMsg)
                  try {
                    toolLogMsg = await m.channel.send(toolText);
                  } catch (e) {
                    error('error:', e);
                  }
                else
                  toolLogMsg.edit(toolText);
                break;
              }

              case 'tool-result':
                log('tool result:', gen.data);
                break;

              case 'error':
                pending += `ERROR:\n\`\`\`json\n${JSON.stringify(gen, null, 2)}\n\`\`\`\n`;
                chatStore.delete(contextKey);
                break;

              case 'usage':
                log('usage:', gen.usage);
                break;

              default:
                log(m.id, 'gen :', gen);
                break;
            }
          },
        },
      );

      clearInterval(typingTimer);
      clearTimeout(idleTimer);

      if (result.aborted) {
        if (toolLogMsg) toolLogMsg.delete().catch(() => {});
        // clear/aimodel による abort ならコマンド側が応答済み。タイムアウト時のみ通知する
        if (!entry.dead) {
          await m.reply('応答がタイムアウトしたため中断しました。もう一度お試しください。').catch(() => {});
        }
        return;
      }

      let text = pending.trim();
      const usage = result.usage;
      text += `\n-# model: ${chat.label}${result.tools.size > 0 ? ` (${Array.from(result.tools, ([k, v]) => `\`${k}\`: ${v}`).join(', ')})` : ""}${usage !== undefined ? ` (tokens: ${formatUsage(usage)})` : ''}`;
      if (toolLogMsg) toolLogMsg.delete().catch(() => {});
      const finalMsgs = await sendMessage(text, m, first);
      sentMessageIds.push(...finalMsgs.map(msg => msg.id));

      // 今回のメッセージIDを保存
      entry.lastIds = sentMessageIds;

      // 能動的な memory ツール呼び出しに依存しない非同期の記憶化 (ChatGPT の Dreaming 的な事後統合)。
      // 返信は既に送信済み。ジョブキューへ投入するだけで本線の応答・キュー解放をブロックしない。
      // memory ツールは openai プロバイダ専用のため rakutenai ターンは対象外 (rakutenai には memory 実装しない方針)。
      const autoGuildId = m.guild?.id;
      if (chat.label === 'openai' && autoGuildId !== undefined && result.error === undefined) {
        const channelId = m.channel.id;
        const now = Date.now();
        const last = lastAutoIndexAt.get(channelId) ?? 0;
        if (now - last >= AUTO_INDEX_INTERVAL_MS) {
          try {
            enqueueJob({ type: 'index', channelId, guildId: autoGuildId, provider: 'openai', limit: AUTO_INDEX_LIMIT });
            lastAutoIndexAt.set(channelId, now);
            log(`auto index: enqueued memory extraction for channel ${channelId}`);
          } catch (e) {
            // 自動投入の失敗で返信済みの本線ターンをエラー応答にしない
            error('auto index enqueue failed:', e);
          }
        }
      }

    } catch (e) {
      error(m.id, ': An error occurred during processing\n', e);
      await m.reply(`ERROR:\n\`\`\`\n${e}\n\`\`\``);
    } finally {
      clearInterval(typingTimer);
      clearTimeout(idleTimer);
      --aiProcessingJobs;
      resolveNext();
    }
  }
};

export const getAIStatus = (): { waiting: number, processing: number, sessions: Array<{ key: string, provider: string, label: string }> } => ({
  waiting: aiWaitingJobs,
  processing: aiProcessingJobs,
  sessions: Array.from(chatStore.entries()).map(([k, v]) => ({ key: k, provider: v.provider, label: v.t.label })),
});

export const setupAI = async (): Promise<void> => {
  discord.on('messageCreate', aiHandler);
  fluxer.on('messageCreate', aiHandler);
  void loadPrefs();
  try {
    await connectAllMcp();
    refreshMcpTools();
  } catch (e) {
    error('mcp setup failed:', e);
  }
};
