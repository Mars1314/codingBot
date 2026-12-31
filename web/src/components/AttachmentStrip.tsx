import { useEffect, useRef, useState } from 'react';
import { useCoversBrowser } from '../browserScene';
import type { AttachmentMeta } from '../types';

import { tr, trx } from '../i18n';
/** 与后端保持一致的限制 */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_OTHER_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS = 8;

export interface PendingAttachment {
  /** 本地临时 id，用于列表 key（上传成功后换成服务端 id） */
  localId: string;
  name: string;
  /** 上传成功后的元数据 */
  meta?: AttachmentMeta;
  /** 上传进度 0-100 */
  progress: number;
  status: 'uploading' | 'done' | 'error';
  error?: string;
  /** 图片缩略图（URL.createObjectURL 生成，移除时要 revoke） */
  previewUrl?: string;
  /** 原始 File，重试用 */
  file: File;
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;

/** 先按扩展名猜类型，只用于前端预检查与缩略图；真正的类型由后端看文件头决定。 */
export function guessIsImage(file: File): boolean {
  return file.type.startsWith('image/') || IMAGE_EXT.test(file.name);
}

/** 前端先做一遍大小检查，避免白传一次再被后端拒。返回中文原因或 null。 */
export function checkSize(file: File): string | null {
  const limit = guessIsImage(file) ? MAX_IMAGE_BYTES : MAX_OTHER_BYTES;
  if (file.size > limit) {
    const mb = Math.round(limit / (1024 * 1024));
    return tr('「{name}」太大：{p}单个不能超过 {mb} MB', { name: file.name, p: guessIsImage(file) ? tr('图片') : tr('其它文件'), mb });
  }
  return null;
}

/** 用 XHR 上传原始字节，才能拿到 upload.onprogress（fetch 拿不到上传进度）。 */
export function uploadAttachment(
  file: File,
  onProgress: (pct: number) => void,
  signal?: AbortSignal,
): Promise<AttachmentMeta> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/attachments');
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.setRequestHeader('x-filename', encodeURIComponent(file.name));
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as AttachmentMeta);
        } catch {
          reject(new Error(tr('上传返回的内容无法解析')));
        }
      } else {
        let msg = tr('上传失败（HTTP {status}）', { status: xhr.status });
        try {
          const body = JSON.parse(xhr.responseText) as { error?: string };
          if (body.error) msg = body.error;
        } catch {
          /* 保留默认信息 */
        }
        reject(new Error(msg));
      }
    };
    xhr.onerror = () => reject(new Error(tr('上传失败：网络错误')));
    xhr.onabort = () => reject(new Error(tr('已取消上传')));
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(file);
  });
}

/**
 * 输入框上方的附件条：图片显示缩略图，其它显示图标和文件名。
 * 上传中显示进度；失败可重试；每项都能移除。
 */
/**
 * 图片缩略图。加载失败就退回占位，不把浏览器的破图图标甩给用户
 * （以前 CSP 没放行 blob: 时，粘贴的图片在这里全是破图）。
 */
function Thumb({ src, alt, onZoom }: { src: string; alt: string; onZoom: () => void }) {
  const [broken, setBroken] = useState(false);
  if (broken) {
    return (
      <div className="flex h-[68px] w-full items-center justify-center bg-surface text-[calc(22px*var(--ui-scale,1))] text-fg-faint" title={alt}>
        🖼️
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={onZoom}
      className="block h-[68px] w-full bg-surface"
      title={tr('点击放大')}
    >
      <img src={src} alt={alt} className="h-full w-full object-cover" onError={() => setBroken(true)} />
    </button>
  );
}

export function AttachmentStrip({
  items,
  onRemove,
  onRetry,
  modelAcceptsImages,
}: {
  items: PendingAttachment[];
  onRemove: (localId: string) => void;
  onRetry: (localId: string) => void;
  modelAcceptsImages: boolean;
}) {
  const preview = useRef<string | null>(null);
  const [zoom, setZoom] = useState<string | null>(null);
  useCoversBrowser(zoom !== null);
  useEffect(() => {
    if (!zoom) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setZoom(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zoom]);
  if (items.length === 0) return null;

  preview.current = zoom;

  return (
    <>
      <div className="flex flex-wrap gap-2 border-b border-line px-3 py-2">
        {items.map((it) => {
          const isImage = it.meta ? it.meta.kind === 'image' : guessIsImage(it.file);
          const blocked = isImage && !modelAcceptsImages;
          return (
            <div
              key={it.localId}
              className={`relative flex w-[132px] flex-col overflow-hidden rounded-lg border ${blocked ? 'border-err/60' : 'border-line'}`}
            >
              {isImage && it.previewUrl ? (
                <Thumb src={it.previewUrl} alt={it.name} onZoom={() => setZoom(it.previewUrl!)} />
              ) : (
                <div className="flex h-[68px] w-full items-center justify-center bg-surface text-[calc(22px*var(--ui-scale,1))] text-fg-faint">📄</div>
              )}
              <div className="truncate px-1.5 pt-1 text-[calc(11px*var(--ui-scale,1))]" title={it.name}>
                {it.name}
              </div>
              <div className="h-[14px] px-1.5 pb-1 text-[calc(10px*var(--ui-scale,1))]">
                {it.status === 'uploading' && <span className="text-fg-faint">{trx('上传中 {progress}%', { progress: it.progress })}</span>}
                {it.status === 'done' && it.meta && <span className="text-fg-faint">{Math.max(1, Math.round(it.meta.size / 1024))} KB</span>}
                {it.status === 'error' && <span className="text-err">{it.error ?? tr('上传失败')}</span>}
              </div>
              {it.status === 'uploading' && (
                <div className="h-[2px] w-full bg-surface">
                  <div className="h-full bg-brand transition-all" style={{ width: `${it.progress}%` }} />
                </div>
              )}
              {blocked && <div className="px-1.5 pb-1 text-[calc(10px*var(--ui-scale,1))] text-err">{tr('当前班头不支持看图')}</div>}
              <div className="absolute right-0.5 top-0.5 flex gap-0.5">
                {it.status === 'error' && (
                  <button
                    type="button"
                    aria-label={tr('重试 {name}', { name: it.name })}
                    onClick={() => onRetry(it.localId)}
                    className="rounded bg-black/60 px-1 text-[calc(10px*var(--ui-scale,1))] text-white hover:bg-black/80"
                  >
                    {tr('重试')}
                  </button>
                )}
                <button
                  type="button"
                  aria-label={tr('移除 {name}', { name: it.name })}
                  onClick={() => onRemove(it.localId)}
                  className="rounded bg-black/60 px-1 text-[calc(10px*var(--ui-scale,1))] text-white hover:bg-black/80"
                >
                  ✕
                </button>
              </div>
            </div>
          );
        })}
      </div>
      {zoom && (
        <div
          className="modal-backdrop fixed inset-0 z-[60] flex items-center justify-center bg-black/75 p-8"
          onClick={() => setZoom(null)}
          onKeyDown={(e) => e.key === 'Escape' && setZoom(null)}
          role="dialog"
          aria-label={tr('图片预览')}
        >
          <img src={zoom} alt={tr('预览')} className="max-h-full max-w-full rounded-lg" />
          <button
            type="button"
            aria-label={tr('关闭预览')}
            onClick={() => setZoom(null)}
            className="absolute right-6 top-5 rounded-lg bg-white/15 px-3 py-1.5 text-[calc(12px*var(--ui-scale,1))] text-white hover:bg-white/25"
          >
            {tr('关闭（Esc）')}
          </button>
        </div>
      )}
    </>
  );
}
