import type { StoredEvent } from './api';

type Handler = (e: StoredEvent) => void;

/** 单个 WebSocket 连接，断线自动重连，重连后按已收到的 seq 补发。 */
export class TaskSocket {
  private ws: WebSocket | null = null;
  private closed = false;
  private retry = 0;
  private wanted: { taskId: string; since: () => number } | null = null;

  constructor(
    private onEvent: Handler,
    private onOnline: (online: boolean) => void,
  ) {
    this.connect();
  }

  subscribe(taskId: string, since: () => number): void {
    this.wanted = { taskId, since };
    this.sendSubscribe();
  }

  close(): void {
    this.closed = true;
    this.ws?.close();
  }

  private sendSubscribe(): void {
    if (this.ws?.readyState === WebSocket.OPEN && this.wanted) {
      this.ws.send(JSON.stringify({ subscribe: this.wanted.taskId, since: this.wanted.since() }));
    }
  }

  private connect(): void {
    if (this.closed) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.onOnline(true);
      this.sendSubscribe();
    };
    ws.onmessage = (m) => {
      try {
        const data = JSON.parse(String(m.data)) as StoredEvent & { error?: string };
        if (data.error || typeof data.seq !== 'number') return;
        this.onEvent(data);
      } catch {
        /* 忽略坏消息 */
      }
    };
    ws.onclose = () => {
      this.onOnline(false);
      if (this.closed) return;
      const delay = Math.min(10000, 500 * 2 ** this.retry++);
      setTimeout(() => this.connect(), delay);
    };
  }
}
