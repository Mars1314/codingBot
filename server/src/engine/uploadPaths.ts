// 内置浏览器的 upload：模型要交给网页的文件。网页拿到文件就能传走，所以服务端先核对能传哪些，再交给桌面版：
//   * 任务的工作目录、项目目录和用户在对话里附上的文件随时能传；附件按用户上传时的文件名交给网页（存储里的文件名是编号）；
//   * 别处的文件只有「完全访问」模式下能传，其它模式请用户在对话里附上；
//   * 应用数据目录（密钥、设置、别的任务）和网络共享路径一律不传。
// 路径和 read / write 工具一样按工作目录解析（去掉开头的 @、展开 ~），符号链接按真实位置核对。
// 这里的报错直接给模型看，不翻译。
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { safeName } from '../storage/attachmentStore.js';
import { resolveToolPath } from './fileCoord.js';

/** 一次最多选多少个（和桌面版一致） */
export const MAX_UPLOAD_PATHS = 20;

export interface UploadScope {
  /** 相对路径按这个目录算：任务的工作目录 */
  cwd: string;
  /** 随时能传的目录：工作目录、项目目录、这个任务的附件目录 */
  roots: string[];
  /** 应用数据目录：里面只放行 dataAllow 里的目录（这个任务的附件、放在数据目录里的 worktree） */
  dataDir: string;
  dataAllow: string[];
  /** 这个任务的附件：dir 里是「编号.扩展名」和「编号.json」，交给网页前按原来的文件名复制到 stageDir */
  attachments?: { dir: string; stageDir: string };
  /** 「完全访问」模式：别处的文件也能传 */
  allowOutside: boolean;
}

export class UploadPathError extends Error {}

const isUnder = (target: string, dir: string) => {
  const rel = path.relative(dir, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
const inside = (p: string, dirs: string[]) => dirs.some((d) => isUnder(p, d));

/** 网络共享（\\server\share）和 \\?\、\\.\ 这类路径：一碰就可能连到别的机器，Windows 还会自动发登录凭据 */
const isNetworkPath = (p: string) => process.platform === 'win32' && /^[\\/]{2}/.test(p);

function realOr(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

const outside = (p: string, verb: string) =>
  `不能${verb} ${p}：当前权限模式下只能${verb}工作目录、项目目录里的文件和用户在对话里附上的文件。请用户把文件在对话里附上（或者放进项目目录），再用附件的路径${verb}。`;

/**
 * 模型给的路径 → 交给桌面版的本机绝对路径：核对过范围，附件换成原来的文件名。
 * 不能传就抛 UploadPathError。在不在、是文件还是文件夹、和网页的上传控件对不对得上由桌面版核对。
 * verb：报错里怎么说（office 工具读文档时用「读」，规矩和上传一样）。
 */
export function resolveUploadPaths(raw: unknown, scope: UploadScope, verb = '上传'): string[] {
  const list: unknown[] = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
  if (list.length === 0) throw new UploadPathError('upload 要传 paths：要选的文件或文件夹的路径（数组；绝对路径，或者相对工作目录的路径）');
  if (list.length > MAX_UPLOAD_PATHS) throw new UploadPathError(`一次最多选 ${MAX_UPLOAD_PATHS} 个文件或文件夹`);
  const roots = scope.roots.filter((r) => typeof r === 'string' && r.trim() !== '').map((r) => path.resolve(r));
  const realRoots = roots.map(realOr);
  const dataDir = path.resolve(scope.dataDir);
  const realData = realOr(dataDir);
  const allow = scope.dataAllow.filter((d) => typeof d === 'string' && d.trim() !== '').map((d) => path.resolve(d));
  const realAllow = allow.map(realOr);
  return list.map((item) => {
    if (typeof item !== 'string' || !item.trim()) throw new UploadPathError('paths 里每一项都要是文件或文件夹的路径（字符串）');
    const named = item.trim();
    const abs = resolveToolPath(named, scope.cwd);
    // 先按字面核对，再碰文件系统：网络路径一碰就会去连那台机器
    if (!inside(abs, roots)) {
      if (isNetworkPath(abs)) throw new UploadPathError(`不能${verb}网络共享上的文件：${named}`);
      if (!scope.allowOutside) throw new UploadPathError(outside(named, verb));
    }
    let real: string;
    try {
      real = realpathSync.native(abs);
    } catch {
      throw new UploadPathError(`找不到要${verb}的文件或文件夹：${abs}`);
    }
    // 符号链接指到了外面
    if (!inside(real, realRoots) && !inside(real, roots)) {
      if (isNetworkPath(real)) throw new UploadPathError(`不能${verb}网络共享上的文件：${named}`);
      if (!scope.allowOutside) throw new UploadPathError(outside(named, verb));
    }
    if ((isUnder(real, realData) || isUnder(abs, dataDir)) && !inside(real, realAllow) && !inside(real, allow)) {
      throw new UploadPathError(`不能${verb}应用数据目录里的文件（里面有密钥和设置）：${named}`);
    }
    return stageAttachment(real, scope.attachments) ?? real;
  });
}

/**
 * 附件在存储里叫「编号.扩展名」（a_xxx.bin）：按用户上传时的文件名复制一份再交给网页，
 * 网页看到的是「简历.pdf」，按扩展名认类型的网站也收。不是附件、读不到元数据就原样用。
 */
function stageAttachment(real: string, att: UploadScope['attachments']): string | null {
  if (!att) return null;
  const dir = realOr(path.resolve(att.dir));
  if (path.relative(dir, path.dirname(real)) !== '') return null;
  const m = /^(a_[a-z0-9]{6,40})\.([a-z0-9]+)$/i.exec(path.basename(real));
  if (!m) return null;
  let name: string;
  try {
    const meta = JSON.parse(readFileSync(path.join(dir, `${m[1]}.json`), 'utf8')) as { name?: unknown };
    name = safeName(meta.name);
  } catch {
    return null;
  }
  // 粘贴的图片可能没有扩展名：补上存储里的（.bin 不补，那是不认识的类型）
  if (!path.extname(name) && m[2].toLowerCase() !== 'bin') name = `${name}.${m[2].toLowerCase()}`;
  const out = path.join(att.stageDir, m[1], name);
  try {
    const size = statSync(real).size;
    if (!existsSync(out) || statSync(out).size !== size) {
      mkdirSync(path.dirname(out), { recursive: true });
      copyFileSync(real, out);
    }
    return out;
  } catch {
    return null;
  }
}
