import type { StoredEvent } from './api';

type Handler = (e: StoredEvent) => void;

/** 单个 WebSocket 连接，断线自动重连，重连后按已收到的 seq 补发。 */
export class TaskSocket {
  private ws: WebSocket | null = null;
  private closed = false;
  private retry = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private wanted: { taskId: string; since: () => number } | null = null;
  private readonly onWakeup = () => {
    if (this.closed || document.hidden) return;
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
      this.retry = 0;
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.connect();
    }
  };

  constructor(
    private onEvent: Handler,
    private onOnline: (online: boolean) => void,
  ) {
    this.connect();
    window.addEventListener('online', this.onWakeup);
    document.addEventListener('visibilitychange', this.onWakeup);
  }

  subscribe(taskId: string, since: () => number): void {
    const prev = this.wanted?.taskId;
    if (prev && prev !== taskId) this.sendUnsubscribe(prev);
    this.wanted = { taskId, since };
    this.sendSubscribe();
  }

  unsubscribe(taskId?: string): void {
    const target = taskId ?? this.wanted?.taskId;
    if (!target) return;
    if (this.wanted?.taskId === target) this.wanted = null;
    this.sendUnsubscribe(target);
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    window.removeEventListener('online', this.onWakeup);
    document.removeEventListener('visibilitychange', this.onWakeup);
    this.ws?.close();
  }

  private sendUnsubscribe(taskId: string): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ unsubscribe: taskId }));
    }
  }

  private sendSubscribe(): void {
    if (this.ws?.readyState === WebSocket.OPEN && this.wanted) {
      this.ws.send(JSON.stringify({ subscribe: this.wanted.taskId, since: this.wanted.since() }));
    }
  }

  private connect(): void {
    if (this.closed) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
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
    ws.onerror = () => {
      ws.close();
    };
    ws.onclose = () => {
      this.onOnline(false);
      if (this.closed) return;
      const delay = Math.min(10000, 500 * 2 ** this.retry++);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect();
      }, delay);
    };
  }
}
