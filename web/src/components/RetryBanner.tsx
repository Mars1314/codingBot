import { useEffect, useState } from 'react';
import type { SupervisorRetry } from '../timeline';

import { tr, trx } from '../i18n';
const RECOVERED_LINGER_MS = 4000;

/**
 * 主模型的重试条幅，贴在输入框上方。
 * - wait：显示原因、第几次、倒计时
 * - recovered：显示「已恢复」，几秒后自己消失
 * - gave_up：变红，提示点「继续」
 */
export function RetryBanner({ retry, onContinue }: { retry: SupervisorRetry; onContinue?: () => void }) {
  const [now, setNow] = useState(Date.now());
  const [hidden, setHidden] = useState(false);

  const waiting = retry.phase === 'wait';
  const recovered = retry.phase === 'recovered';

  useEffect(() => {
    setHidden(false);
    if (!waiting && !recovered) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [waiting, recovered, retry.ts, retry.phase]);

  // 「已恢复」短暂停留后消失
  useEffect(() => {
    if (!recovered) return;
    const left = RECOVERED_LINGER_MS - (Date.now() - retry.ts);
    if (left <= 0) {
      setHidden(true);
      return;
    }
    const t = setTimeout(() => setHidden(true), left);
    return () => clearTimeout(t);
  }, [recovered, retry.ts]);

  if (hidden) return null;

  if (retry.phase === 'gave_up') {
    const minutes = Math.max(1, Math.round((Date.now() - retry.ts) / 60000));
    return (
      <div className="mb-2 flex items-center gap-2 rounded-xl border border-err/40 bg-err/10 px-3 py-2 text-[calc(12px*var(--ui-scale,1))] text-err">
        <span className="shrink-0">✕</span>
        <span className="min-w-0 flex-1">
          {trx('已等待 {minutes} 分钟仍未恢复，网络好了点「继续」', { minutes })}
          <span className="ml-1 text-err/70">{trx('（{reason}）', { reason: retry.reason })}</span>
        </span>
        {onContinue && (
          <button
            type="button"
            onClick={onContinue}
            className="shrink-0 rounded-lg border border-err/50 px-2.5 py-1 font-medium hover:bg-err/15"
          >
            {tr('继续')}
          </button>
        )}
      </div>
    );
  }

  if (recovered) {
    return (
      <div className="anim-fade mb-2 flex items-center gap-2 rounded-xl border border-ok/40 bg-ok/10 px-3 py-1.5 text-[calc(12px*var(--ui-scale,1))] text-ok">
        <span>✓</span>
        <span>{tr('已恢复，继续执行')}</span>
      </div>
    );
  }

  const left = retry.retryAt ? Math.max(0, Math.ceil((retry.retryAt - now) / 1000)) : 0;
  return (
    <div className="mb-2 flex items-center gap-2 rounded-xl border border-warn/40 bg-warn/10 px-3 py-1.5 text-[calc(12px*var(--ui-scale,1))] text-warn">
      <span className="shrink-0 animate-pulse">◐</span>
      <span className="min-w-0 flex-1 truncate">
        {retry.reason}{trx('，第 {attempt} 次重试', { attempt: retry.attempt })}
        {retry.detail ? <span className="ml-1 text-warn/70">{retry.detail}</span> : null}
      </span>
      <span className="shrink-0 tabular-nums">{tr('{left} 秒后', { left })}</span>
    </div>
  );
}

/**
 * 任务中断（出错/中止）后贴在输入框上方的「继续」条。
 * where：上次停在哪（哪张工单），让用户一眼知道点下去会接什么活。
 * 点它走的是 resume：服务端会把进度快照拼成接力简报，模型接着做，不重来。
 */
export function ContinueBar({
  onContinue,
  reason,
  where,
}: {
  onContinue: () => void;
  reason: 'error' | 'aborted';
  where?: string | null;
}) {
  return (
    <div className="mb-2 flex items-center gap-2 rounded-xl border border-line-strong bg-surface px-3 py-1.5 text-[calc(12px*var(--ui-scale,1))]">
      <span className="min-w-0 flex-1 text-fg-subtle">
        {reason === 'error' ? tr('上一次执行中断了') : tr('已中止')}
        {where ? <span className="ml-1 text-fg-faint">{trx('，停在「{where}」', { where })}</span> : null}
        <span className="ml-1 text-fg-faint">{tr('，点继续会带着上次的进度接着做')}</span>
      </span>
      <button
        type="button"
        onClick={onContinue}
        className="shrink-0 rounded-lg bg-fg px-3 py-1 font-medium text-app hover:opacity-90"
      >
        {tr('继续')}
      </button>
    </div>
  );
}
