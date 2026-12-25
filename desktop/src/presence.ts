// 用户在不在电脑前：只看系统多久没有鼠标键盘操作（powerMonitor.getSystemIdleTime），不读别的。
// 空闲超过设定的分钟数算离开；离开以后又有操作算回来，报给服务端（服务端据此想起定时任务、开着「主动帮忙」时提建议）。
// 锁屏、睡眠也算离开；解锁以后又有操作才算回来。唤醒另外报一次「电脑睡醒了」，错过的定时任务好补做。
//
// 开着「主动帮忙」时，回来那一下才看一眼用户在做什么：截一张屏（鼠标所在的那块屏幕）、读当前窗口的标题。
// 截图只交给服务端转给模型，这里不存盘。
import { execFile } from 'node:child_process';

/** 判断离开 / 回来的状态机：喂给它空闲秒数和当前时间，它说该不该报「回来了」 */
export class PresenceTracker {
  private awaySince: number | null = null;

  /** awayMinutes：空闲多久算离开 */
  constructor(private readonly awayMinutes: () => number) {}

  /**
   * 每次轮询调一次：idleSec 是系统空闲了多少秒，locked 是这会儿是不是锁着屏。
   * 返回 null 或者「回来了，离开了多少秒」；离开不够久的（比如锁屏一两分钟）不算。
   * 锁着屏时只记离开、不算回来：在锁屏上输密码也会让空闲时间归零，这时截到的是锁屏。
   */
  step(idleSec: number, now: number, locked = false): { back: number } | null {
    const awaySec = Math.max(1, this.awayMinutes()) * 60;
    if (locked) {
      this.leave(now - idleSec * 1000);
      return null;
    }
    if (this.awaySince === null) {
      if (idleSec >= awaySec) this.awaySince = now - idleSec * 1000;
      return null;
    }
    // 又有操作了（空闲时间归零附近）：算回来
    if (idleSec < 15) {
      const back = Math.round((now - this.awaySince) / 1000);
      this.awaySince = null;
      return back >= awaySec ? { back } : null;
    }
    return null;
  }

  /** 锁屏、睡眠：从这一刻算离开（已经在离开中就不动）。回来由下一次轮询判断 */
  leave(now: number): void {
    if (this.awaySince === null) this.awaySince = now;
  }

  get away(): boolean {
    return this.awaySince !== null;
  }
}

function runText(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 }, (err, stdout) => resolve(err ? '' : String(stdout).trim()));
  });
}

const WIN_TITLE_SCRIPT = [
  '$ErrorActionPreference = "SilentlyContinue"',
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  'Add-Type -TypeDefinition @"',
  'using System; using System.Runtime.InteropServices; using System.Text;',
  'public static class MabanFg {',
  '  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();',
  '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);',
  '  public static string Title() { var s = new StringBuilder(512); GetWindowText(GetForegroundWindow(), s, 512); return s.ToString(); }',
  '}',
  '"@',
  '[MabanFg]::Title()',
].join('\n');

/** `lsappinfo info -only name` 的输出（"LSDisplayName"="Safari"）里取程序名 */
export function parseLsappName(text: string): string {
  return /"(?:LSDisplayName|name)"\s*=\s*"([^"]*)"/i.exec(text)?.[1]?.trim() ?? '';
}

/** 当前窗口的标题（Windows）或前台程序的名字（macOS）；拿不到就是空 */
export async function foregroundTitle(platform = process.platform): Promise<string> {
  // 起 PowerShell 再编译一小段 C#，实测要 3 秒左右；只在用户回来那一下跑一次，和截屏同时进行
  if (platform === 'win32') return (await runText('powershell', ['-NoProfile', '-NonInteractive', '-Command', WIN_TITLE_SCRIPT], 10_000)).slice(0, 300);
  if (platform === 'darwin') {
    // 用 lsappinfo 而不是 osascript 问 System Events：后者要「自动化」授权，第一次会弹框
    const asn = await runText('lsappinfo', ['front'], 3000);
    if (!asn) return '';
    return parseLsappName(await runText('lsappinfo', ['info', '-only', 'name', asn], 3000)).slice(0, 300);
  }
  return '';
}
