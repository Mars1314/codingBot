import { promises as fs } from 'node:fs';
import path from 'node:path';
import { dataDir } from '../paths.js';
import { readJson, withLock, writeJsonAtomic } from './jsonFile.js';

const MAX_RECENT = 30;
const file = () => path.join(dataDir(), 'projects.json');

/** Windows 下路径不区分大小写，统一成一个比较用的键 */
export function projectKey(p: string): string {
  const n = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

/** 最近使用的项目目录。单独一个文件，避免和设置互相覆盖。 */
export class ProjectStore {
  async list(): Promise<string[]> {
    const v = await readJson<{ recent?: unknown }>(file(), {});
    return Array.isArray(v.recent) ? v.recent.filter((x): x is string => typeof x === 'string') : [];
  }

  /** 放到最前面；目录必须存在 */
  async touch(p: string): Promise<string> {
    const abs = path.resolve(p);
    const st = await fs.stat(abs).catch(() => null);
    if (!st?.isDirectory()) throw new Error(`目录不存在：${p}`);
    await withLock(file(), async () => {
      const cur = (await this.list()).filter((x) => projectKey(x) !== projectKey(abs));
      await writeJsonAtomic(file(), { recent: [abs, ...cur].slice(0, MAX_RECENT) });
    });
    return abs;
  }

  async remove(p: string): Promise<void> {
    await withLock(file(), async () => {
      const cur = (await this.list()).filter((x) => projectKey(x) !== projectKey(p));
      await writeJsonAtomic(file(), { recent: cur });
    });
  }
}
