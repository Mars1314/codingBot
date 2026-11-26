import type { StoredEvent, WorkerRun } from './types';

export type TimelineItem =
  | { kind: 'user'; seq: number; text: string }
  | { kind: 'sup'; seq: number; text: string; done: boolean }
  | { kind: 'tool'; seq: number; name: string; args: unknown; done: boolean; isError: boolean }
  | { kind: 'run'; seq: number; runId: string }
  | { kind: 'check'; seq: number; exitCode: number | null; timedOut: boolean; durationMs: number; output: string }
  | { kind: 'error'; seq: number; message: string };

export interface WorkerTool {
  name: string;
  args: unknown;
  done: boolean;
  isError: boolean;
}

export interface RunDetail {
  run: WorkerRun;
  /** 正在输出、尚未结束的文字 */
  streaming: string;
  tools: WorkerTool[];
  /** 打工每条结束的文字消息，最后一条通常是汇报 */
  reports: string[];
}

/** 把事件流整理成界面要显示的时间线。纯函数，可重复调用。 */
export function buildTimeline(events: StoredEvent[]): { items: TimelineItem[]; runs: Record<string, RunDetail> } {
  const items: TimelineItem[] = [];
  const runs: Record<string, RunDetail> = {};
  let openSup: Extract<TimelineItem, { kind: 'sup' }> | null = null;

  const detail = (id: string, fallback?: WorkerRun): RunDetail => {
    if (!runs[id]) {
      runs[id] = {
        run: fallback ?? { id, title: '工单', status: 'running', sessionFile: null, cost: 0, startedAt: 0, endedAt: null, summary: null },
        streaming: '',
        tools: [],
        reports: [],
      };
    }
    return runs[id];
  };

  for (const { seq, event: e } of events) {
    switch (e.t) {
      case 'user':
        openSup = null;
        items.push({ kind: 'user', seq, text: e.text });
        break;
      case 'assistant_delta':
        if (e.scope === 'supervisor') {
          if (!openSup) {
            openSup = { kind: 'sup', seq, text: '', done: false };
            items.push(openSup);
          }
          openSup.text += e.delta;
        } else if (e.runId) {
          detail(e.runId).streaming += e.delta;
        }
        break;
      case 'assistant_end':
        if (e.scope === 'supervisor') {
          if (openSup) {
            const idx = items.indexOf(openSup);
            openSup.text = e.text || openSup.text;
            openSup.done = true;
            if (!openSup.text.trim() && idx >= 0) items.splice(idx, 1);
          } else if (e.text.trim()) {
            items.push({ kind: 'sup', seq, text: e.text, done: true });
          }
          openSup = null;
        } else if (e.runId) {
          const d = detail(e.runId);
          if (e.text.trim()) d.reports.push(e.text);
          d.streaming = '';
        }
        break;
      case 'tool_start':
        if (e.scope === 'supervisor') {
          // 派工和检查有各自的卡片，不重复显示
          if (e.name !== 'dispatch_worker' && e.name !== 'run_check') items.push({ kind: 'tool', seq, name: e.name, args: e.args, done: false, isError: false });
        } else if (e.runId) {
          detail(e.runId).tools.push({ name: e.name, args: e.args, done: false, isError: false });
        }
        break;
      case 'tool_end':
        if (e.scope === 'supervisor') {
          for (let i = items.length - 1; i >= 0; i--) {
            const it = items[i];
            if (it.kind === 'tool' && it.name === e.name && !it.done) {
              it.done = true;
              it.isError = e.isError;
              break;
            }
          }
        } else if (e.runId) {
          const t = [...detail(e.runId).tools].reverse().find((x) => x.name === e.name && !x.done);
          if (t) {
            t.done = true;
            t.isError = e.isError;
          }
        }
        break;
      case 'worker_run': {
        const existed = !!runs[e.run.id];
        const d = detail(e.run.id, e.run);
        d.run = e.run;
        if (!existed) items.push({ kind: 'run', seq, runId: e.run.id });
        else if (!items.some((it) => it.kind === 'run' && it.runId === e.run.id)) items.push({ kind: 'run', seq, runId: e.run.id });
        break;
      }
      case 'check':
        items.push({ kind: 'check', seq, exitCode: e.exitCode, timedOut: e.timedOut, durationMs: e.durationMs, output: e.output });
        break;
      case 'error':
        items.push({ kind: 'error', seq, message: e.message });
        break;
      default:
        break; // status、cost 不进时间线
    }
  }
  return { items, runs };
}
