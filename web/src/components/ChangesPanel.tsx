import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { useCoversBrowser } from '../browserScene';
import type { ChangesResult } from '../types';

import { N, locale, tr } from '../i18n';
const STATUS_TEXT: Record<string, string> = { A: N('新增'), M: N('已修改'), D: N('已删除'), R: N('已重命名'), '?': N('未跟踪') };

/** 任务改动面板：列出改动的文件与 diff（相对任务开始时的版本）。 */
export function ChangesPanel({ taskId, onClose }: { taskId: string; onClose: () => void }) {
  useCoversBrowser();
  const [data, setData] = useState<ChangesResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [openFiles, setOpenFiles] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(true);
  const [openRecord, setOpenRecord] = useState<number | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setErr(null);
    api<ChangesResult>('GET', `/api/tasks/${taskId}/changes`)
      .then((r) => setData(r))
      .catch((e) => setErr(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  }, [taskId]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const toggleFile = (p: string) => {
    setOpenFiles((prev) => {
      const next = new Set(prev);
      if (next.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });
  };

  const byFile = useMemo(() => {
    if (!data?.diff) return new Map<string, string[]>();
    const map = new Map<string, string[]>();
    let cur = '';
    for (const line of data.diff.split('\n')) {
      if (line.startsWith('diff --git ')) {
        const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
        cur = m ? m[2] : '';
        if (cur) map.set(cur, []);
      }
      if (cur) map.get(cur)!.push(line);
    }
    return map;
  }, [data]);

  return (
    <div className="modal-backdrop fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-6" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="flex max-h-full w-full max-w-[860px] flex-col rounded-2xl border border-line-strong bg-card shadow-2xl">
        <div className="flex items-center justify-between border-b border-line px-5 py-3">
          <div className="text-[calc(15px*var(--ui-scale,1))] font-medium">{tr('改动')}</div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={load}
              disabled={loading}
              className="rounded-md px-2 py-1 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle hover:bg-hover hover:text-fg disabled:opacity-50"
            >
              {loading ? tr('刷新中…') : tr('刷新')}
            </button>
            <button className="rounded-md px-2 py-1 text-fg-subtle hover:bg-hover" onClick={onClose}>✕</button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {err && <div className="rounded-lg border border-err/40 bg-err/10 px-3 py-2 text-[calc(12px*var(--ui-scale,1))] text-err">{err}</div>}
          {!data && !err && <div className="text-[calc(13px*var(--ui-scale,1))] text-fg-subtle">{tr('正在读取改动…')}</div>}
          {data && !data.available && <div className="text-[calc(13px*var(--ui-scale,1))] text-fg-subtle">{data.reason ?? tr('该任务没有隔离，无法计算改动。')}</div>}
          {data?.available && data.files.length === 0 && <div className="text-[calc(13px*var(--ui-scale,1))] text-fg-subtle">{tr('这个任务还没有改动。')}</div>}
          {data?.available && data.files.length > 0 && (
            <div className="space-y-1">
              {data.files.map((f) => {
                const isOpen = openFiles.has(f.path);
                return (
                  <div key={f.path} className="rounded-lg border border-line bg-surface">
                    <button
                      type="button"
                      onClick={() => toggleFile(f.path)}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left font-mono text-[calc(12px*var(--ui-scale,1))]"
                    >
                      <span className="w-[52px] shrink-0 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{tr(STATUS_TEXT[f.status] ?? f.status)}</span>
                      <span className="min-w-0 flex-1 truncate">{f.path}</span>
                      <span className="shrink-0 text-ok">+{f.additions}</span>
                      <span className="shrink-0 text-err">-{f.deletions}</span>
                      <span className="shrink-0 text-[calc(10px*var(--ui-scale,1))] text-fg-faint">{isOpen ? '▾' : '▸'}</span>
                    </button>
                    {isOpen && (
                      <div className="max-h-[320px] overflow-auto border-t border-line py-1">
                        {(byFile.get(f.path) ?? []).map((line, i) => (
                          <div
                            key={i}
                            className={`diff-line ${line.startsWith('+') && !line.startsWith('+++') ? 'diff-add' : line.startsWith('-') && !line.startsWith('---') ? 'diff-del' : line.startsWith('@@') ? 'diff-hunk' : 'diff-meta'}`}
                          >
                            {line || ' '}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
              {data.truncated && <div className="pt-1 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{tr('diff 过长，已截断。')}</div>}
            </div>
          )}

          {data?.history && data.history.length > 0 && (
            <div className="mt-4 border-t border-line pt-3">
              <div className="mb-1.5 text-[calc(12px*var(--ui-scale,1))] text-fg-faint">{tr('变更记录（每个工单一条，最新在上）')}</div>
              <div className="space-y-1">
                {data.history
                  .slice()
                  .reverse()
                  .map((h, i) => (
                    <div key={`${h.ts}-${i}`} className="rounded-lg border border-line bg-surface">
                      <button
                        type="button"
                        onClick={() => setOpenRecord((v) => (v === i ? null : i))}
                        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[calc(12px*var(--ui-scale,1))]"
                        title={tr('点击看这次改了哪些文件')}
                      >
                        <span className="shrink-0 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">
                          {new Date(h.ts).toLocaleTimeString(locale(), { hour12: false })}
                        </span>
                        <span className="min-w-0 flex-1 truncate">{h.title || tr('（未命名工单）')}</span>
                        <span className="shrink-0 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{tr('{n} 个文件', { n: h.files })}</span>
                        <span className="shrink-0 text-ok">+{h.additions}</span>
                        <span className="shrink-0 text-err">-{h.deletions}</span>
                        <span className="shrink-0 text-[calc(10px*var(--ui-scale,1))] text-fg-faint">{openRecord === i ? '▾' : '▸'}</span>
                      </button>
                      {openRecord === i && (
                        <div className="space-y-0.5 border-t border-line/60 px-3 py-1.5 font-mono text-[calc(11px*var(--ui-scale,1))] text-fg-subtle">
                          {h.paths.map((p) => (
                            <div key={p} className="truncate">
                              {p}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
