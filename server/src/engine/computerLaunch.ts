// 操控电脑的 launch：打开文件夹（资源管理器）、用记事本打开文本文件，多半只是想看里面有什么、文件是什么时候改的，
// 一个只读工具就能做到，不用操作界面（2026-12-29 用户反馈：看一个文件夹里文件的创建时间，它去资源管理器一张张截图）。
// 这种 launch 先不做，告诉模型用哪个工具；用户明确要在屏幕上打开给他看时，模型带上 forUser: true 再调一次。
// 权限审批也按这里算：会被拦下的 launch 什么都不做，不用问用户（见 permissions.ts）。给模型看的文字不翻译。
import { statSync } from 'node:fs';
import path from 'node:path';

/** 资源管理器的几种写法（和桌面版 launch 的别名一致），后面可以跟路径 */
const EXPLORER = /^(explorer(\.exe)?|资源管理器|文件资源管理器)(\s|$)/i;
/** 纯文本：用 read 就能读，用不着记事本 */
const TEXT_EXT = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.log',
  '.csv',
  '.tsv',
  '.json',
  '.jsonl',
  '.xml',
  '.yaml',
  '.yml',
  '.ini',
  '.cfg',
  '.conf',
  '.toml',
  '.properties',
  '.html',
  '.htm',
  '.css',
  '.js',
  '.ts',
  '.py',
  '.java',
  '.sql',
]);

const FOLDER_HINT =
  '没有打开：要看文件夹里有哪些文件、文件的大小和创建 / 修改时间，用 file_info（path 写这个文件夹，按时间排就加 sort=modified 或 sort=created），比打开资源管理器截图快，也不占用用户的电脑。用户明确要你在屏幕上打开它（给他看，或者要在资源管理器的界面里做别的事）时，再调一次 launch，加上 forUser: true。';
const TEXT_HINT =
  '没有打开：读这个文件的内容用 read（不用审批），看它的大小和时间用 file_info，要改就用 edit / write。用户明确要你在屏幕上用记事本打开它给他看时，再调一次 launch，加上 forUser: true。';

const unquote = (s: string) => s.trim().replace(/^["']+|["']+$/g, '').trim();

function kindOf(p: string): 'dir' | 'file' | null {
  try {
    const st = statSync(p);
    return st.isDirectory() ? 'dir' : st.isFile() ? 'file' : null;
  } catch {
    return null;
  }
}

/**
 * 这次 launch 该不该先拦下：要拦就返回给模型的那段话，不拦返回 null。
 * 拦：资源管理器（单写 explorer，或者 explorer 加一个路径）、一个存在的文件夹、一个存在的纯文本文件。
 * 不拦：forUser 为 true（用户要看）、别的程序、Office 文档（在 Office 里操作有时就是用户要的，工具说明里已经写了优先读写文件）。
 */
export function launchRefusal(app: unknown, forUser: unknown): string | null {
  if (forUser === true) return null;
  const raw = unquote(String(app ?? ''));
  if (!raw) return null;
  if (EXPLORER.test(raw)) return FOLDER_HINT;
  if (!path.isAbsolute(raw)) return null;
  const kind = kindOf(raw);
  if (kind === 'dir') return FOLDER_HINT;
  if (kind === 'file' && TEXT_EXT.has(path.extname(raw).toLowerCase())) return TEXT_HINT;
  return null;
}
