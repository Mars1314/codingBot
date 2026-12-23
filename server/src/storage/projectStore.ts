import { promises as fs } from 'node:fs';
import path from 'node:path';
import { dataDir } from '../paths.js';
import { readJson, withLock, writeJsonAtomic } from './jsonFile.js';

import { tr } from '../i18n.js';
const MAX_RECENT = 30;
const MAX_CHECK = 2000;
const file = () => path.join(dataDir(), 'projects.json');

/** Windows 下路径不区分大小写，统一成一个比较用的键 */
export function projectKey(p: string): string {
  const n = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

interface ProjectsFile {
  recent?: unknown;
  /** 每个项目自己的检查命令，键是 projectKey。没有的项目用设置里的全局默认值 */
  checks?: unknown;
}

export class ProjectCheckError extends Error {}

/**
 * 最近使用的项目目录，以及每个项目自己的检查命令。单独一个文件，避免和设置互相覆盖。
 * 写入时保留文件里的其它字段：只改最近列表时不能把检查命令弄丢。
 */
export class ProjectStore {
  private async read(): Promise<ProjectsFile> {
    const v = await readJson<ProjectsFile>(file(), {});
    return v && typeof v === 'object' ? v : {};
  }

  private extractRecent(v: ProjectsFile): string[] {
    return Array.isArray(v.recent) ? v.recent.filter((x): x is string => typeof x === 'string') : [];
  }

  private extractChecks(v: ProjectsFile): Record<string, string> {
    const out: Record<string, string> = {};
    if (v.checks && typeof v.checks === 'object') {
      for (const [k, c] of Object.entries(v.checks as Record<string, unknown>)) {
        if (typeof c === 'string' && c.trim()) out[k] = c;
      }
    }
    return out;
  }

  async list(): Promise<string[]> {
    return this.extractRecent(await this.read());
  }

  /** 放到最前面；目录必须存在 */
  async touch(p: string): Promise<string> {
    let abs = path.resolve(p);
    const st = await fs.stat(abs).catch(() => null);
    if (!st?.isDirectory()) throw new Error(tr('目录不存在：{p}', { p }));
    await withLock(file(), async () => {
      const v = await this.read();
      const key = projectKey(abs);
      const cur: string[] = [];
      for (const previous of this.extractRecent(v)) {
        const other = projectKey(previous);
        if (other === key) continue;
        // macOS 可以同时挂载区分和不区分大小写的卷。只对疑似重复的目录核实文件身份。
        if (other.toLowerCase() === key.toLowerCase()) {
          const prev = await fs.stat(previous).catch(() => null);
          if (prev && prev.dev === st.dev && prev.ino === st.ino) {
            // 沿用原记录的键，避免项目记忆和检查命令随目录写法变化。
            abs = previous;
            continue;
          }
        }
        cur.push(previous);
      }
      await writeJsonAtomic(file(), { ...v, recent: [abs, ...cur].slice(0, MAX_RECENT) });
    });
    return abs;
  }

  async remove(p: string): Promise<void> {
    await withLock(file(), async () => {
      const v = await this.read();
      const cur = this.extractRecent(v).filter((x) => projectKey(x) !== projectKey(p));
      await writeJsonAtomic(file(), { ...v, recent: cur });
    });
  }

  /** 所有项目的检查命令，键是 projectKey */
  async checks(): Promise<Record<string, string>> {
    return this.extractChecks(await this.read());
  }

  /** 这个项目自己的检查命令；没配返回 null（调用方再退回全局默认值） */
  async getCheck(p: string): Promise<string | null> {
    return (await this.checks())[projectKey(p)] ?? null;
  }

  /** 设置或清除（传 null / 空串）这个项目的检查命令 */
  async setCheck(p: string, command: string | null): Promise<string | null> {
    const c = typeof command === 'string' ? command.trim() : '';
    if (c.length > MAX_CHECK) throw new ProjectCheckError(tr('检查命令太长（最多 {MAX_CHECK} 个字符）', { MAX_CHECK }));
    if (/[\r\n]/.test(c)) throw new ProjectCheckError(tr('检查命令只能是一行；要跑多条命令请用 && 连起来'));
    const abs = path.resolve(p);
    const st = await fs.stat(abs).catch(() => null);
    if (!st?.isDirectory()) throw new ProjectCheckError(tr('目录不存在：{p}', { p }));
    await withLock(file(), async () => {
      const v = await this.read();
      const checks = { ...this.extractChecks(v) };
      if (c) checks[projectKey(abs)] = c;
      else delete checks[projectKey(abs)];
      await writeJsonAtomic(file(), { ...v, checks });
    });
    return c || null;
  }
}
