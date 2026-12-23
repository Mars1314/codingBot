/**
 * 附件进对话：从暂存移进任务目录，再拼成送给班头的内容。
 * 从 TaskRunner 里拆出来：只依赖附件存储和任务 id。
 */
import path from 'node:path';
import type { AttachmentStore } from '../storage/attachmentStore.js';
import { MAX_ATTACHMENTS_PER_MESSAGE, imageExt } from '../storage/attachmentStore.js';
import type { AttachmentMeta } from '../types.js';

import { tr } from '../i18n.js';
export type ImagePart = { type: 'image'; data: string; mimeType: string };

/**
 * 把暂存里的附件移进任务目录。已在任务目录里的（例如创建任务时先移过来的）直接认领。
 */
export async function takeAttachments(store: AttachmentStore, taskId: string, ids: string[]): Promise<AttachmentMeta[]> {
  if (ids.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error(tr('每条消息最多 {MAX_ATTACHMENTS_PER_MESSAGE} 个附件', { MAX_ATTACHMENTS_PER_MESSAGE }));
  }
  const out: AttachmentMeta[] = [];
  for (const id of ids) {
    const already = await store.getInTask(taskId, id);
    if (already) {
      out.push(already);
      continue;
    }
    const moved = await store.moveToTask(taskId, id);
    if (!moved) throw new Error(tr('附件不存在或已过期，请重新上传'));
    out.push(moved);
  }
  return out;
}

/**
 * 组装送给班头的内容：
 * - 文字 = 用户的话 + 附件说明块（每个附件一行绝对路径）
 * - 文本类附件再内联前 20000 字符，并标明是否截断
 * - 图片转成 pi 的 images（base64），由班头决定能不能看
 */
export async function attachmentPayload(
  store: AttachmentStore,
  taskId: string,
  attachments: AttachmentMeta[],
  userText = '',
): Promise<{ text: string; images: ImagePart[] | undefined }> {
  if (attachments.length === 0) return { text: userText, images: undefined };
  const dir = store.taskDir(taskId);
  const lines: string[] = [];
  const images: ImagePart[] = [];
  for (const a of attachments) {
    const abs = path.join(dir, `${a.id}.${a.kind === 'image' ? imageExt(a.mime) : 'bin'}`);
    const sizeKb = Math.max(1, Math.round(a.size / 1024));
    lines.push(`[附件] ${a.name}（${a.kind === 'image' ? '图片' : a.kind === 'text' ? '文本' : '二进制'}，${sizeKb} KB）→ ${abs}`);
    if (a.kind === 'image') {
      const got = await store.readBytes(taskId, a.id);
      if (got) images.push({ type: 'image', data: got.buf.toString('base64'), mimeType: a.mime });
    } else if (a.kind === 'text') {
      const got = await store.readText(taskId, a.id, 20000);
      if (got) {
        lines.push(`\`\`\`\n${got.text}\n\`\`\``);
        if (got.truncated) lines.push(`（${a.name} 太长，只内联了前 20000 个字符；完整内容请按上面的路径读取）`);
      }
    }
  }
  // 用户的话在前，附件说明块在后
  const block = lines.join('\n');
  return { text: userText ? `${userText}\n\n${block}` : block, images: images.length > 0 ? images : undefined };
}
