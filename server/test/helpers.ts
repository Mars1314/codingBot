import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 把 CODINGBOT_HOME 指到一个临时目录，返回清理函数。 */
export function useTempHome(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'codingbot-test-'));
  const prev = process.env.CODINGBOT_HOME;
  process.env.CODINGBOT_HOME = dir;
  return {
    dir,
    cleanup() {
      if (prev === undefined) delete process.env.CODINGBOT_HOME;
      else process.env.CODINGBOT_HOME = prev;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
