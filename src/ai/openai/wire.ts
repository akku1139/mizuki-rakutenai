// SPDX-License-Identifier: AGPL-3.0-or-later

/// OpenAI 互換 API との間で、プロバイダごとの癖を吸収する層。
///
/// 会話の履歴 (`History`) は癖の無い形で持ち、送る直前にここで各プロバイダが受け付ける形へ直す。
/// 新しい癖に当たったら、会話のループではなくここに足す。

import type OpenAI from 'openai';
import type { ChatContents, ChatFile } from '../types.ts';
import type { History } from './transcript.ts';

type Message = OpenAI.Chat.ChatCompletionMessageParam;

const MAX_TEXT_ATTACHMENT_CHARS = 20_000;

const OPENCODE_SESSION_SUFFIX_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** OpenCode Go は、この形の ID で同じ会話のリクエストを同じ先に回す */
export const createSessionId = (): string => {
  const timestamp = Date.now().toString(16).padStart(12, '0').slice(-12);
  let suffix = '';
  while (suffix.length < 14) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    for (const byte of bytes) {
      // 248 is divisible by 62, so this avoids modulo bias.
      if (byte >= 248) continue;
      suffix += OPENCODE_SESSION_SUFFIX_ALPHABET[byte % OPENCODE_SESSION_SUFFIX_ALPHABET.length]!;
      if (suffix.length === 14) break;
    }
  }
  return `ses_${timestamp}${suffix}`;
};

/** ゲートウェイ向けのヘッダー (OpenRouter の表示名、OpenCode のセッション) */
export const gatewayHeaders = (sessionId: string): Record<string, string> => ({
  'HTTP-Referer': 'https://github.com/akku1139/mizuki-rakutenai',
  'X-OpenRouter-Title': 'mizuki-rakutenai',
  'X-OpenRouter-Categories': 'general-chat',
  'x-opencode-session': sessionId,
});

/**
 * 思考過程 (reasoning) のフィールド。
 * OpenAI 公式のスキーマには無いが、互換サーバーは次のどちらかで返す。
 * - reasoning_content: DeepSeek、vLLM、SGLang、GLM など
 * - reasoning: OpenRouter など
 */
export type ReasoningKey = 'reasoning' | 'reasoning_content';

/**
 * 思考過程を再送するときのフィールド名。
 * OpenRouter は supported_parameters に reasoning を持つ。それ以外 (Command Code / DeepSeek 等) は
 * reasoning_content を要求するので、ホスト名で切り替える (teapot と同じ方針)。
 */
export const reasoningKeyFor = (baseUrl: string): ReasoningKey => {
  let host = '';
  try { host = new URL(baseUrl).hostname; } catch { host = ''; }
  return /(^|\.)openrouter\.ai$/i.test(host) ? 'reasoning' : 'reasoning_content';
};

/** ストリームの delta から思考過程を取り出す (SDK の型には無い) */
export const reasoningOf = (delta: object): string => {
  const { reasoning_content, reasoning } = delta as { reasoning_content?: unknown, reasoning?: unknown };
  if (typeof reasoning_content === 'string') return reasoning_content;
  if (typeof reasoning === 'string') return reasoning;
  return '';
};

const toolCallsOf = (m: object): Array<{ id: string, function: { name: string } }> =>
  (m as { tool_calls?: Array<{ id: string, function: { name: string } }> }).tool_calls ?? [];

export interface WireOptions {
  systemPrompt: string,
  reasoningKey: ReasoningKey,
  /** このセッションでモデルが思考過程を返したことがあるか */
  modelReasons: boolean,
}

/**
 * assistant メッセージの思考過程を、プロバイダが要求するフィールド名で再送する。
 *
 * - 思考過程があるターンは、そのまま再送する
 * - ツール呼び出しを含むメッセージは、思考過程を返すモデルなら空でも必ず付ける
 *   (直前の思考を要求するプロバイダがある)。思考過程を一度も返さないモデルには
 *   付けない (そのフィールドを知らないプロバイダでは未知の引数として 400 になる)
 */
const withReasoning = (m: History[number], { reasoningKey, modelReasons }: WireOptions): Message => {
  if (m.role !== 'assistant') return m;
  const { reasoning: stored, ...rest } = m;
  const reasoning = typeof stored === 'string' ? stored : '';
  if (reasoning === '' && !(toolCallsOf(m).length > 0 && modelReasons)) return rest;
  return { ...rest, [reasoningKey]: reasoning } as Message;
};

/**
 * 送信するメッセージを、どのゲートウェイでもプロンプトに変換できる形に均す。
 *
 * - 中身が空でツール呼び出しも無い assistant は捨てる (情報が無く、変換できない実装がある)
 * - `content: null` の assistant は content ごと省く (「ツール呼び出しのときだけ null」を
 *   受け付けないプロバイダがあり、400 "could not be rendered into a prompt" になる)
 * - 対応する assistant が無い tool メッセージは捨てる (対応が切れていると 400)
 */
const sanitize = (messages: Message[]): Message[] => {
  const out: Message[] = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      const answered = out.some(prev => prev.role === 'assistant' && toolCallsOf(prev).some(c => c.id === m.tool_call_id));
      if (answered) out.push(m);
      continue;
    }
    if (m.role === 'assistant') {
      const hasContent = typeof m.content === 'string' ? m.content.trim() !== '' : Array.isArray(m.content);
      if (!hasContent && toolCallsOf(m).length === 0) continue;
      if (m.content === null) {
        const { content: _content, ...rest } = m;
        out.push(rest);
        continue;
      }
    }
    out.push(m);
  }
  return out;
};

/** 履歴を、API に送るメッセージの並びにする */
export const toWire = (history: History, options: WireOptions): Message[] => sanitize([
  ...(options.systemPrompt ? [{ role: 'system' as const, content: options.systemPrompt }] : []),
  ...history.map(m => withReasoning(m, options)),
]);

/** 400 のときに何を送ったかを残す (再現の手がかり) */
export const requestShape = (messages: Message[]): string =>
  messages.map(m => {
    const calls = toolCallsOf(m).length;
    const content = typeof m.content === 'string' ? m.content.length : Array.isArray(m.content) ? `parts:${m.content.length}` : 'null';
    return `${m.role}/${content}${calls > 0 ? `/calls:${calls}` : ''}`;
  }).join(' ');

/** data URL になっているテキスト系の添付を、本文として読む */
const textFromFile = (file: ChatFile): string | undefined => {
  const dataUrl = /^data:([^;,]+);base64,(.*)$/s.exec(file.fileUrl);
  if (!dataUrl || !/^text\/|^application\/(?:json|xml|x-yaml|yaml|csv)$/i.test(
    dataUrl[1]!,
  )) return undefined;
  const text = Buffer.from(dataUrl[2]!, 'base64').toString('utf8');
  return text.length > MAX_TEXT_ATTACHMENT_CHARS
    ? `${text.slice(0, MAX_TEXT_ATTACHMENT_CHARS)}\n[添付ファイルの残りは省略されました]`
    : text;
};

/** ファイルは base64 data URL として送る (Files API 未対応の互換サーバーでも動くように) */
export const fileAsDataUrl = async (file: File, isImage: boolean): Promise<ChatFile> => ({
  fileId: crypto.randomUUID(),
  fileUrl: `data:${file.type || 'application/octet-stream'};base64,${Buffer.from(await file.arrayBuffer()).toString('base64')}`,
  fileName: file.name,
  isImage,
});

/** ユーザーの発言 (本文と添付) を、user メッセージの content にする */
export const userContent = (contents: ChatContents): string | OpenAI.Chat.ChatCompletionContentPart[] => {
  const text = contents.flatMap(c => (c.type === 'text' ? [c.text] : [])).join('\n');
  const files = contents.flatMap(c => (c.type === 'file' ? [c.file] : []));
  if (files.length === 0) return text;
  return [
    ...(text ? [{ type: 'text' as const, text }] : []),
    ...files.map((file): OpenAI.Chat.ChatCompletionContentPart => {
      if (file.isImage) return { type: 'image_url', image_url: { url: file.fileUrl } };
      const body = textFromFile(file);
      return {
        type: 'text',
        text: body === undefined
          ? `[添付ファイル「${file.fileName}」は、このAPI経路では読み取れない形式です]`
          : `[添付ファイル: ${file.fileName}]\n${body}`,
      };
    }),
  ];
};
