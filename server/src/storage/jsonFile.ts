import { promises as fs } from 'node:fs';
import path from 'node:path';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 同一个 key 上的操作串行执行，避免并发读改写丢更新。 */
const chains = new Map<string, Promise<unknown>>();
export function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => undefined);
  chains.set(key, tail);
  void tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return next;
}

export async function readJson<T>(file: string, fallback: T): Promise<T> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw e;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (text.trim() === '') return fallback;
  return JSON.parse(text) as T;
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (attempt < 6 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        await sleep(20 * (attempt + 1));
        continue;
      }
      throw e;
    }
  }
}

/** 先写临时文件再 rename。序列化失败时不会碰到旧文件。 */
export async function writeJsonAtomic(file: string, data: unknown, opts?: { mode?: number }): Promise<void> {
  const text = JSON.stringify(data, null, 2);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  await fs.writeFile(tmp, text, opts?.mode !== undefined ? { encoding: 'utf8', mode: opts.mode } : 'utf8');
  try {
    await renameWithRetry(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
}

const ensuredDirs = new Set<string>();
export async function appendLine(file: string, line: string): Promise<void> {
  await appendLines(file, [line]);
}

export async function appendLines(file: string, lines: string[]): Promise<void> {
  if (lines.length === 0) return;
  const dir = path.dirname(file);
  if (!ensuredDirs.has(dir)) {
    await fs.mkdir(dir, { recursive: true });
    ensuredDirs.add(dir);
  }
  const chunk = lines.join('\n') + '\n';
  try {
    await fs.appendFile(file, chunk, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      await fs.mkdir(dir, { recursive: true });
      await fs.appendFile(file, chunk, 'utf8');
      return;
    }
    throw e;
  }
}
