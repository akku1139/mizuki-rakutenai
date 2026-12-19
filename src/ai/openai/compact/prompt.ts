// SPDX-License-Identifier: AGPL-3.0-or-later

/// 要約 (compact) でモデルに渡す指示と、要約・破棄のあとに履歴へ置くメッセージ。
/// ここの文面はモデルに見える。変えると要約の質が変わるので、意図せず触らないこと。

/** 要約の出力から、捨てる <analysis> ブロックとコードフェンスを外す。 */
export const stripAnalysis = (raw: string): string => {
  const withoutAnalysis = raw.replace(/<analysis>[\s\S]*?<\/analysis>/gi, '').trim();
  const fenced = /^```(?:markdown|md)?\s*([\s\S]*?)```$/i.exec(withoutAnalysis);
  return (fenced?.[1] ?? withoutAnalysis).trim();
};

export const COMPACT_INSTRUCTION = [
  'あなたは Discord の会話を、続きを自然に話せるように圧縮する係です。',
  '上の会話を、次の見出しの箇条書きだけで出力してください (前置き・後書き・自己紹介は不要)。',
  '',
  '## 依頼と意図',
  '## 話題と経緯',
  '## 決まったこと・分かったこと',
  '## 未解決のこと',
  '## 出てきた人と関係',
  '## 守るべき指示',
  '## 次にやること',
  '',
  'ルール:',
  '- 簡潔な箇条書き。推測を足さない。会話に無いことを書かない。',
  '- 人名・数値・URL・日付・モデル名は正確に写す。',
  '- 相手の発言は意図が残るように、ほぼそのまま残す。',
  '- 守るべき指示は MUST / MUST NOT / SHOULD のいずれかで始める。既に守った指示も落とさない。',
  '- <analysis> の中は保存されないので、そこで自由に考えてよい。',
].join('\n');

export const COMPACT_UPDATE_INSTRUCTION = [
  '',
  '前回のメモが <conversation_checkpoint> として上にあります。今回は更新です。',
  'まだ正しいことは残し、新しい会話で分かったことを足し、解決したことだけを消してください。',
  '新しい会話で繰り返されていないという理由で、依頼や制約を落とさないでください。',
  '同じ見出しで、更新後のメモ全体を出力してください。',
].join('\n');

/** 要約を履歴に戻すときの文面。履歴の先頭は user メッセージに保つ。 */
export const summaryMessage = (summary: string, summarized: number): string =>
  `[harness] ここより前の会話 ${summarized} 件は、コンテキストを空けるため要約されました。`
  + '要約に無い細部は失われているので、必要なら相手に聞き直すか、ツールで調べ直してください。'
  + `\n\n## ここまでの会話の要約\n${summary}`;

/** 要約に失敗したときの文面 (古い方を捨てたことを伝える)。 */
export const droppedMessage = (dropped: number): string =>
  `[harness] ここより前の会話 ${dropped} 件は、要約できなかったため破棄されました。`
  + '失われた内容を前提にせず、必要なら相手に聞き直すか、ツールで調べ直してください。';
