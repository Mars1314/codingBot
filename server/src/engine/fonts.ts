import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let cached: Promise<string[]> | null = null;

/** 清掉空行、重复项，按名字排序（不区分大小写） */
function clean(names: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const name = raw.trim().replace(/\s+/g, ' ');
    if (!name || name.length > 120) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

async function run(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  const { stdout } = await execFileAsync(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true, encoding: 'utf8' });
  return String(stdout ?? '');
}

async function loadFonts(): Promise<string[]> {
  if (process.platform === 'win32') {
    // 用 .NET 的字体集合列字体族；中文系统上的字体名可能是本地化名称（如「微软雅黑」），照样能用
    const script =
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Drawing; (New-Object System.Drawing.Text.InstalledFontCollection).Families | ForEach-Object { $_.Name }';
    const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 20000);
    return clean(out.split(/\r?\n/));
  }
  if (process.platform === 'darwin') {
    // macOS 没有轻量的命令行方式，界面会退回手填字体名
    return [];
  }
  const out = await run('fc-list', ['--format=%{family}\n'], 8000);
  const fams: string[] = [];
  for (const line of out.split(/\r?\n/)) for (const part of line.split(',')) fams.push(part);
  return clean(fams);
}

/** 本机已安装的字体族名（去重、排序、缓存）。取不到时返回空数组，界面退回手填字体名；失败不缓存，下次再试。 */
export function listSystemFonts(): Promise<string[]> {
  if (!cached) {
    cached = loadFonts().catch(() => {
      cached = null;
      return [];
    });
  }
  return cached;
}
