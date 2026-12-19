// SPDX-License-Identifier: AGPL-3.0-or-later

/// `./data` に置く JSON ファイル 1 つ。
///
/// 「無い・壊れているファイルは、無かったものとして始める」「親ディレクトリは書くときに作る」を
/// ここだけが持つ。中身の検証は読む側がする (`read` は `unknown` を返す)。
/// `src/config.ts` は import 時に同期で読む必要があるので、これを使わない。

import fs from 'node:fs/promises';
import path from 'node:path';

export interface JsonFileOptions {
  /** インデントを付けて書く (人が読む・直すファイル) */
  pretty?: boolean,
  /** ファイルを作るときのモード (秘密を含むファイルは 0o600) */
  mode?: number,
  /** 書いてから置き換える (書いている途中で落ちても、元のファイルが残る) */
  atomic?: boolean,
}

export class JsonFile<T> {
  readonly path: string;
  readonly #options: JsonFileOptions;

  constructor(filePath: string, options: JsonFileOptions = {}) {
    this.path = filePath;
    this.#options = options;
  }

  /** 中身を読む。ファイルが無い / 壊れているときは `undefined` */
  async read(): Promise<unknown> {
    try {
      return JSON.parse(await fs.readFile(this.path, 'utf8'));
    } catch {
      return undefined;
    }
  }

  async write(value: T): Promise<void> {
    const { pretty, mode, atomic } = this.#options;
    await fs.mkdir(path.dirname(this.path), { recursive: true });
    const body = JSON.stringify(value, null, pretty ? 2 : undefined);
    const fileOptions = mode === undefined ? {} : { mode };
    if (!atomic) {
      await fs.writeFile(this.path, body, fileOptions);
      return;
    }
    await fs.writeFile(`${this.path}.tmp`, body, fileOptions);
    await fs.rename(`${this.path}.tmp`, this.path);
  }
}
