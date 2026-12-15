import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { UiEvent } from '../types.js';

export interface RunCheckCtx {
  workDir: () => string;
  /** 检查命令：先看这个项目自己配的，没有再用设置里的全局默认值（由调用方决定） */
  settings: () =>
    | { checkCommand: string | null; checkTimeoutSec: number }
    | Promise<{ checkCommand: string | null; checkTimeoutSec: number }>;
  onEvent: (e: UiEvent) => void;
  /** 没配检查命令时，给用户的建议命令（只是建议，不会自动执行） */
  suggest?: () => Promise<string | null>;
  /** 界面上「去配置」要知道是哪个项目 */
  projectPath?: () => string;
}

/** 没配检查命令时告诉班头的话：别把没跑过的检查当成通过，验收改用哪些事实 */
export const NO_CHECK_TEXT =
  '这个项目没有配置检查命令，run_check 用不了（已经提示用户去配置）。\n' +
  '在用户配置之前，验收改用这些事实，不要把没跑过的检查当成通过：\n' +
  '1. 派工结果里「程序记录的命令」：工人实际执行了哪些命令、退出码是多少（这是程序记的，不是工人自述）。需要跑测试就在工单里写明让工人跑哪条命令。\n' +
  '2. 派工结果里「实际改动」：程序从 git 取的 diff。\n' +
  '3. 有界面就用 inspect_page 实测。\n' +
  '收工总结里要说明「这个项目没有配置检查命令，验证方式是……」。';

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
      '运行用户预先配置好的检查命令（例如测试）并返回退出码和输出末尾。没有参数，你不能指定命令。收齐本轮所有工单结果后调用它，以退出码和输出判断是否合格。',
    parameters: Type.Object({}),
    executionMode: 'sequential',
    async execute(_toolCallId, _params, signal) {
      const { checkCommand, checkTimeoutSec } = await ctx.settings();
      if (!checkCommand) {
        const suggested = (await ctx.suggest?.().catch(() => null)) ?? null;
        ctx.onEvent({ t: 'check_missing', projectPath: ctx.projectPath?.() ?? ctx.workDir(), suggested });
        return { content: [{ type: 'text' as const, text: NO_CHECK_TEXT }], details: {} };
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
      const decOut = new StringDecoder('utf8');
      const decErr = new StringDecoder('utf8');
      const appendText = (s: string) => {
        if (!s) return;
        buf += s;
        if (buf.length > KEEP_BYTES) buf = buf.slice(-KEEP_BYTES);
      };
      child.stdout?.on('data', (d: Buffer) => appendText(decOut.write(d)));
      child.stderr?.on('data', (d: Buffer) => appendText(decErr.write(d)));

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
