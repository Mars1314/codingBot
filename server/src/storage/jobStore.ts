// 定时任务和主动建议的存储：数据目录下的 jobs.json、suggestions.json。条数很少，整文件读写；
// 先写临时文件再改名，写到一半断电也不会把原文件弄坏；同一个文件的写入排队，不会互相覆盖。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { paths } from '../paths.js';
import type { JobRecord, Suggestion } from '../types.js';

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

async function writeJson(file: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 1), 'utf8');
  // Windows 上杀毒软件、索引服务偶尔占着文件，改名会报 EPERM：稍等重试
  for (let i = 0; ; i++) {
    try {
      await fs.rename(tmp, file);
      return;
    } catch (e) {
      if (i >= 4) {
        await fs.rm(tmp, { force: true }).catch(() => undefined);
        throw e;
      }
      await new Promise((r) => setTimeout(r, 50 * (i + 1)));
    }
  }
}

/** 同一个文件的写入一个接一个 */
class Writer {
  private chain: Promise<void> = Promise.resolve();
  constructor(private readonly file: () => string) {}
  write(data: unknown): Promise<void> {
    const next = this.chain.then(() => writeJson(this.file(), data));
    this.chain = next.catch(() => undefined);
    return next;
  }
}

export interface SuggestionState {
  /** 还没处理的建议 */
  open: Suggestion[];
  /** 用户说过「不用」的：key → 什么时候说的 */
  dismissed: Record<string, number>;
  /** 上一次主动提建议是什么时候（隔一段时间才再提） */
  lastSuggestAt: number;
}

export class JobStore {
  private readonly jobsWriter = new Writer(() => paths.jobsFile());
  private readonly suggestionsWriter = new Writer(() => paths.suggestionsFile());

  async loadJobs(): Promise<JobRecord[]> {
    const raw = await readJson<unknown>(paths.jobsFile(), []);
    return Array.isArray(raw) ? (raw.filter((j) => j && typeof j === 'object' && typeof (j as JobRecord).id === 'string') as JobRecord[]) : [];
  }

  saveJobs(jobs: JobRecord[]): Promise<void> {
    return this.jobsWriter.write(jobs);
  }

  async loadSuggestions(): Promise<SuggestionState> {
    const raw = await readJson<Partial<SuggestionState>>(paths.suggestionsFile(), {});
    return {
      open: Array.isArray(raw.open) ? raw.open : [],
      dismissed: raw.dismissed && typeof raw.dismissed === 'object' ? raw.dismissed : {},
      lastSuggestAt: typeof raw.lastSuggestAt === 'number' ? raw.lastSuggestAt : 0,
    };
  }

  saveSuggestions(s: SuggestionState): Promise<void> {
    return this.suggestionsWriter.write(s);
  }
}
