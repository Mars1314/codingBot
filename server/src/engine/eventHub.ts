import type { StoredEvent } from '../types.js';

type Listener = (e: StoredEvent) => void;

/** 按 taskId 分发事件。订阅者只会收到自己订阅的任务的事件。 */
export class EventHub {
  private subs = new Map<string, Set<Listener>>();

  subscribe(taskId: string, fn: Listener): () => void {
    let set = this.subs.get(taskId);
    if (!set) this.subs.set(taskId, (set = new Set()));
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (set!.size === 0) this.subs.delete(taskId);
    };
  }

  publish(e: StoredEvent): void {
    for (const fn of [...(this.subs.get(e.taskId) ?? [])]) {
      try {
        fn(e);
      } catch {
        /* 单个订阅者出错不影响其它订阅者 */
      }
    }
  }
}
