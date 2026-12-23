import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { dataDir } from '../paths.js';
import type { MemoryItem } from '../types.js';
import { readJson, withLock, writeJsonAtomic } from './jsonFile.js';
import { projectKey } from './projectStore.js';

import { tr } from '../i18n.js';
export const MAX_MEMORY_CHARS = 8000;

const dir = () => path.join(dataDir(), 'memory');
const indexFile = () => path.join(dir(), 'index.json');
const fileOf = (projectPath: string) => path.join(dir(), `${createHash('sha1').update(projectKey(projectPath)).digest('hex').slice(0, 16)}.md`);

async function writeTextAtomic(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  await fs.writeFile(tmp, text, 'utf8');
  try {
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
}

/**
 * 项目记忆：存在应用自己的数据目录里，不写进用户的仓库。
 * 这样 worktree 任务、非 git 目录都能用，也不会产生未提交的改动。
 */
export class MemoryStore {
  async get(projectPath: string): Promise<string> {
    try {
      return await fs.readFile(fileOf(projectPath), 'utf8');
    } catch {
      return '';
    }
  }

  private async setLocked(projectPath: string, text: string): Promise<string> {
    const clean = text.replace(/\r\n/g, '\n').trim();
    if (clean.length > MAX_MEMORY_CHARS) throw new Error(tr('项目记忆最多 {MAX_MEMORY_CHARS} 个字符，现在是 {n} 个', { MAX_MEMORY_CHARS, n: clean.length }));
    const f = fileOf(projectPath);
    if (clean === '') await fs.rm(f, { force: true });
    else await writeTextAtomic(f, clean + '\n');
    return clean;
  }

  async set(projectPath: string, text: string): Promise<string> {
    const f = fileOf(projectPath);
    const clean = await withLock(f, () => this.setLocked(projectPath, text));
    await this.updateIndex(projectPath, clean === '');
    return clean;
  }

  /** 追加一条，格式为 Markdown 列表项 */
  async append(projectPath: string, line: string): Promise<string> {
    const item = line.replace(/\s+/g, ' ').trim();
    if (!item) throw new Error(tr('记忆内容不能为空'));
    const f = fileOf(projectPath);
    const clean = await withLock(f, async () => {
      const cur = await this.get(projectPath);
      return this.setLocked(projectPath, `${cur.trim()}\n- ${item}`.trim());
    });
    await this.updateIndex(projectPath, false);
    return clean;
  }

  async list(): Promise<MemoryItem[]> {
    const idx = await readJson<Record<string, string>>(indexFile(), {});
    const out: MemoryItem[] = [];
    for (const p of Object.values(idx)) {
      const text = await this.get(p);
      if (!text.trim()) continue;
      const st = await fs.stat(fileOf(p)).catch(() => null);
      out.push({ path: p, text, updatedAt: st?.mtimeMs ?? 0 });
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private async updateIndex(projectPath: string, removed: boolean): Promise<void> {
    await withLock(indexFile(), async () => {
      const idx = await readJson<Record<string, string>>(indexFile(), {});
      const k = projectKey(projectPath);
      if (removed) delete idx[k];
      else idx[k] = path.resolve(projectPath);
      await writeJsonAtomic(indexFile(), idx);
    });
  }
}

export function memorySection(text: string): string {
  const t = text.trim();
  if (!t) return '';
  return `\n\n## 项目记忆\n以下是用户确认过的、关于这个项目的长期约定，务必遵守：\n${t}`;
}
