import { useEffect, useState } from 'react';
import { useCoversBrowser } from '../browserScene';
import type { AttachmentMeta } from '../types';

import { tr } from '../i18n';
/**
 * 内置浏览器截图卡片：打工模型用 browser 工具打开网页后，把画面贴在对话里给用户看。
 * 点图片看大图（Esc 或点遮罩关闭）。
 */
export function BrowserShot({
  taskId,
  url,
  title,
  attachment,
  text,
}: {
  taskId: string;
  url: string;
  title: string;
  attachment: AttachmentMeta;
  text?: string;
}) {
  const [zoom, setZoom] = useState(false);
  useCoversBrowser(zoom);
  useEffect(() => {
    if (!zoom) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setZoom(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zoom]);
  const src = `/api/tasks/${taskId}/attachments/${attachment.id}`;

  return (
    <div className="my-2 rounded-xl border border-line bg-surface">
      <div className="flex items-center gap-2 px-3 py-1.5 text-[calc(12px*var(--ui-scale,1))]">
        <span className="shrink-0 rounded bg-card px-1.5 text-[calc(11px*var(--ui-scale,1))]">{tr('布')}</span>
        <span className="min-w-0 flex-1 truncate text-fg-subtle">{title || tr('（无标题）')}</span>
        <span className="max-w-[50%] shrink-0 truncate text-[calc(11px*var(--ui-scale,1))] text-fg-faint" title={url}>
          {url}
        </span>
      </div>
      <button type="button" onClick={() => setZoom(true)} className="block w-full" title={tr('点击看大图')}>
        <img src={src} alt={title || tr('页面截图')} className="max-h-72 w-full bg-app object-cover object-top" />
      </button>
      {text && <div className="line-clamp-2 border-t border-line/50 px-3 py-1.5 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{text}</div>}
      {zoom && (
        <div
          className="modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6"
          onClick={() => setZoom(false)}
          onKeyDown={(e) => e.key === 'Escape' && setZoom(false)}
          role="presentation"
        >
          <img src={src} alt={title || tr('页面截图')} className="max-h-full max-w-full rounded-lg shadow-2xl" />
        </div>
      )}
    </div>
  );
}
