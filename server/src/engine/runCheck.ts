import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { UiEvent } from '../types.js';

export interface RunCheckCtx {
  workDir: () => string;
  settings: () => { checkCommand: string | null; checkTimeoutSec: number };
  onEvent: (e: UiEvent) => void;
}

const KEEP_BYTES = 200_000;
const RETURN_CHARS = 6000;

function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => undefined);
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已退出 */
      }
    }
  }
}

/** 命令只来自设置；工具没有任何会被使用的参数。 */
export function makeRunCheck(ctx: RunCheckCtx) {
  return defineTool({
    name: 'run_check',
    label: '运行检查',
    description:
      '运行用户预先配置好的检查命令（例如测试）并返回退出码和输出末尾。没有参数，你不能指定命令。每个工单完成后调用它，以它的结果为准判断是否合格。',
    parameters: Type.Object({}),
    executionMode: 'sequential',
    async execute(_toolCallId, _params, signal) {
      const { checkCommand, checkTimeoutSec } = ctx.settings();
      if (!checkCommand) {
        return { content: [{ type: 'text' as const, text: '未配置检查命令' }], details: {} };
      }
      const started = Date.now();
      const child = spawn(checkCommand, {
        shell: true,
        cwd: ctx.workDir(),
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let buf = '';
      const onData = (d: Buffer) => {
        buf += d.toString('utf8');
        if (buf.length > KEEP_BYTES) buf = buf.slice(-KEEP_BYTES);
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);

      let timedOut = false;
      let aborted = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, checkTimeoutSec * 1000);
      const onAbort = () => {
        aborted = true;
        killTree(child);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();

      const exitCode = await new Promise<number | null>((resolve) => {
        let settled = false;
        const done = (code: number | null) => {
          if (!settled) {
            settled = true;
            resolve(code);
          }
        };
        child.on('error', (e) => {
          buf += `\n启动失败: ${e.message}`;
          done(null);
        });
        child.on('close', (code) => done(code));
        // 杀掉进程树后若管道迟迟不关闭，最多再等 3 秒
        const watch = setInterval(() => {
          if (timedOut || aborted) {
            clearInterval(watch);
            setTimeout(() => done(null), 3000).unref();
          } else if (settled) clearInterval(watch);
        }, 200);
        watch.unref();
      });
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);

      const durationMs = Date.now() - started;
      const tail = buf.length > RETURN_CHARS ? `...(前面已省略)\n${buf.slice(-RETURN_CHARS)}` : buf;
      const code = timedOut ? `超时（${checkTimeoutSec} 秒）` : aborted ? '已中止' : exitCode === null ? '未知' : String(exitCode);
      ctx.onEvent({ t: 'check', exitCode: timedOut || aborted ? null : exitCode, timedOut, durationMs, output: tail });
      return {
        content: [{ type: 'text' as const, text: `退出码: ${code}\n耗时: ${(durationMs / 1000).toFixed(1)}s\n--- 输出 ---\n${tail}` }],
        details: {},
      };
    },
  });
}
