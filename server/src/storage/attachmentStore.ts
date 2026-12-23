import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isValidAttachmentId, isValidTaskId, paths } from '../paths.js';
import type { AttachmentMeta } from '../types.js';

import { tr } from '../i18n.js';
/** 图片 5MB，其它 10MB。上传时边读边数，超限立即断开。 */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_OTHER_BYTES = 10 * 1024 * 1024;
/** 每条消息最多 8 个 */
export const MAX_ATTACHMENTS_PER_MESSAGE = 8;
/** 暂存超过 24 小时清理 */
export const STAGING_TTL_MS = 24 * 60 * 60 * 1000;

/** 前 8KB 用来判断是不是文本 */
const SNIFF_TEXT_BYTES = 8 * 1024;

export interface SniffResult {
  kind: 'image' | 'text' | 'binary';
  mime: string;
}

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

/** 图片按文件头定 mime，扩展名也用这个，避免用户给的名字带别的后缀。 */
export function imageExt(mime: string): string {
  for (const [ext, m] of Object.entries(IMAGE_MIME)) if (m === mime) return ext === 'jpeg' ? 'jpg' : ext;
  return 'bin';
}

function startsWith(buf: Buffer, bytes: number[]): boolean {
  if (buf.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) if (buf[i] !== bytes[i]) return false;
  return true;
}

/**
 * 按文件头判断类型，**不看浏览器给的类型**。
 * svg 属于文本：它里面能带脚本，绝不能当图片内联给浏览器。
 */
export function sniffKind(buf: Buffer): SniffResult {
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47])) return { kind: 'image', mime: IMAGE_MIME.png };
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return { kind: 'image', mime: IMAGE_MIME.jpeg };
  if (buf.length >= 6) {
    const head = buf.subarray(0, 6).toString('latin1');
    if (head === 'GIF87a' || head === 'GIF89a') return { kind: 'image', mime: IMAGE_MIME.gif };
  }
  if (buf.length >= 12) {
    const riff = buf.subarray(0, 4).toString('latin1');
    const webp = buf.subarray(8, 12).toString('latin1');
    if (riff === 'RIFF' && webp === 'WEBP') return { kind: 'image', mime: IMAGE_MIME.webp };
  }

  const head = buf.subarray(0, SNIFF_TEXT_BYTES);
  if (head.includes(0)) return { kind: 'binary', mime: 'application/octet-stream' };
  // 必须是合法 UTF-8：用 TextDecoder({fatal:true}) 判定，替换字符不算通过
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true });
    return { kind: 'text', mime: 'text/plain; charset=utf-8' };
  } catch {
    return { kind: 'binary', mime: 'application/octet-stream' };
  }
}

/** 该类型的单文件上限 */
export function limitFor(kind: 'image' | 'text' | 'binary'): number {
  return kind === 'image' ? MAX_IMAGE_BYTES : MAX_OTHER_BYTES;
}

/**
 * 清理用户给的文件名：只留最后一段（挡路径穿越），去掉控制字符和 Windows 非法字符，限长 100。
 */
export function safeName(raw: unknown): string {
  let s = typeof raw === 'string' ? raw : '';
  try {
    s = decodeURIComponent(s);
  } catch {
    /* 不是合法的 URL 编码就按原样处理 */
  }
  // 去掉路径部分：/ 和 \ 都当分隔符
  const parts = s.split(/[/\\]/);
  s = parts[parts.length - 1] ?? '';
  // 控制字符 + Windows 非法字符
  s = s.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_');
  s = s.replace(/\s+/g, ' ').trim();
  // 去掉前导点，避免生成隐藏文件或 .. 之类的名字
  s = s.replace(/^\.+/, '');
  if (s.length > 100) s = s.slice(0, 100);
  return s === '' ? 'file' : s;
}

export function newAttachmentId(): string {
  return `a_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** 落盘的元数据（不含字节） */
interface StoredAttachment extends AttachmentMeta {
  /** 暂存时的原始文件名，移入任务目录后仍然保留 */
  storedAt: number;
}

function metaFile(dir: string, id: string): string {
  return path.join(dir, `${id}.json`);
}

function blobFile(dir: string, id: string, ext: string): string {
  return path.join(dir, `${id}.${ext}`);
}

async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

async function readMeta(dir: string, id: string): Promise<StoredAttachment | null> {
  try {
    return JSON.parse(await fs.readFile(metaFile(dir, id), 'utf8')) as StoredAttachment;
  } catch {
    return null;
  }
}

async function writeMeta(dir: string, meta: StoredAttachment): Promise<void> {
  await fs.writeFile(metaFile(dir, meta.id), JSON.stringify(meta), 'utf8');
}

/** 附件的实际字节路径。只认 id + 由 mime 推出的扩展名，不拼接用户输入。 */
export async function blobPath(dir: string, id: string): Promise<string | null> {
  const meta = await readMeta(dir, id);
  if (!meta) return null;
  const ext = meta.kind === 'image' ? imageExt(meta.mime) : 'bin';
  const p = blobFile(dir, id, ext);
  try {
    await fs.access(p);
    return p;
  } catch {
    return null;
  }
}

export class AttachmentStore {
  /** 暂存目录 */
  stagingDir(): string {
    return paths.stagingDir();
  }

  /** 某任务的附件目录 */
  taskDir(taskId: string): string {
    return paths.attachmentsDir(taskId);
  }

  /**
   * 写进暂存目录。超限抛带 code 的错误，调用方据此回 413。
   */
  async saveToStaging(buf: Buffer, rawName: unknown): Promise<AttachmentMeta> {
    if (!Buffer.isBuffer(buf) || buf.length === 0) throw new AttachmentError(400, tr('文件是空的'));
    const sniff = sniffKind(buf);
    const limit = limitFor(sniff.kind);
    if (buf.length > limit) {
      const mb = Math.round(limit / (1024 * 1024));
      throw new AttachmentError(413, tr('文件太大：{p}单个不能超过 {mb} MB', { p: sniff.kind === 'image' ? tr('图片') : tr('其它文件'), mb }));
    }
    const id = newAttachmentId();
    const name = safeName(rawName);
    const meta: StoredAttachment = { id, name, mime: sniff.mime, size: buf.length, kind: sniff.kind, storedAt: Date.now() };
    const dir = this.stagingDir();
    await ensureDir(dir);
    const ext = sniff.kind === 'image' ? imageExt(sniff.mime) : 'bin';
    await fs.writeFile(blobFile(dir, id, ext), buf);
    await writeMeta(dir, meta);
    return stripStored(meta);
  }

  async getFromStaging(id: string): Promise<AttachmentMeta | null> {
    if (!isValidAttachmentId(id)) return null;
    const m = await readMeta(this.stagingDir(), id);
    return m ? stripStored(m) : null;
  }

  /** 把暂存里的附件移进任务目录。返回 null 表示暂存里没有。 */
  async moveToTask(taskId: string, id: string): Promise<AttachmentMeta | null> {
    if (!isValidTaskId(taskId) || !isValidAttachmentId(id)) return null;
    const from = this.stagingDir();
    const meta = await readMeta(from, id);
    if (!meta) return null;
    const to = this.taskDir(taskId);
    await ensureDir(to);
    const ext = meta.kind === 'image' ? imageExt(meta.mime) : 'bin';
    await fs.rename(blobFile(from, id, ext), blobFile(to, id, ext));
    const moved: StoredAttachment = { ...meta, storedAt: Date.now() };
    await writeMeta(to, moved);
    await fs.rm(metaFile(from, id), { force: true });
    return stripStored(moved);
  }

  async getInTask(taskId: string, id: string): Promise<AttachmentMeta | null> {
    if (!isValidTaskId(taskId) || !isValidAttachmentId(id)) return null;
    const m = await readMeta(this.taskDir(taskId), id);
    return m ? stripStored(m) : null;
  }

  /** 读字节。只在确定属于该任务时才返回。 */
  async readBytes(taskId: string, id: string): Promise<{ meta: AttachmentMeta; buf: Buffer } | null> {
    if (!isValidTaskId(taskId) || !isValidAttachmentId(id)) return null;
    const dir = this.taskDir(taskId);
    const meta = await readMeta(dir, id);
    if (!meta) return null;
    const p = await blobPath(dir, id);
    if (!p) return null;
    return { meta: stripStored(meta), buf: await fs.readFile(p) };
  }

  /** 只读文本类附件的前 limit 个字符，给主模型内联用。 */
  async readText(taskId: string, id: string, limit = 20000): Promise<{ meta: AttachmentMeta; text: string; truncated: boolean } | null> {
    const r = await this.readBytes(taskId, id);
    if (!r) return null;
    const full = r.buf.toString('utf8');
    const truncated = full.length > limit;
    return { meta: r.meta, text: truncated ? full.slice(0, limit) : full, truncated };
  }

  /** 删除暂存里超过 maxAgeMs 的文件。服务启动时和每小时调用一次。 */
  async cleanupStaging(maxAgeMs = STAGING_TTL_MS): Promise<number> {
    const dir = this.stagingDir();
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      return 0;
    }
    const cutoff = Date.now() - maxAgeMs;
    let removed = 0;
    for (const n of names) {
      const p = path.join(dir, n);
      try {
        const st = await fs.stat(p);
        if (st.mtimeMs < cutoff) {
          await fs.rm(p, { force: true });
          removed++;
        }
      } catch {
        /* 并发删除，忽略 */
      }
    }
    return removed;
  }
}

function stripStored(m: StoredAttachment): AttachmentMeta {
  return { id: m.id, name: m.name, mime: m.mime, size: m.size, kind: m.kind };
}

export class AttachmentError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'AttachmentError';
  }
}
