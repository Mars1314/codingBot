
import { tr } from '../i18n.js';export class SchedulerCancelled extends Error {
  constructor() {
    super(tr('排队已取消'));
    this.name = 'SchedulerCancelled';
  }
}

interface Waiter {
  id: string;
  grant: () => void;
  reject: (e: Error) => void;
}

/** 限制同时运行的任务数，超出的按先进先出排队。 */
export class Scheduler {
  private held = new Set<string>();
  private queue: Waiter[] = [];

  constructor(private limit: () => number) {}

  /** 拿到名额才 resolve。需要排队时同步调用 onQueued。重复 acquire 同一个 id 直接通过。 */
  acquire(id: string, onQueued?: () => void): Promise<void> {
    if (this.held.has(id)) return Promise.resolve();
    if (this.queue.length === 0 && this.held.size < this.limit()) {
      this.held.add(id);
      return Promise.resolve();
    }
    onQueued?.();
    return new Promise<void>((resolve, reject) => {
      this.queue.push({
        id,
        grant: () => {
          this.held.add(id);
          resolve();
        },
        reject,
      });
    });
  }

  /** 幂等。 */
  release(id: string): void {
    if (this.held.delete(id)) this.pump();
  }

  /** 取消排队中的任务（acquire 会以 SchedulerCancelled 拒绝）。 */
  cancel(id: string): boolean {
    const i = this.queue.findIndex((w) => w.id === id);
    if (i < 0) return false;
    const [w] = this.queue.splice(i, 1);
    w.reject(new SchedulerCancelled());
    return true;
  }

  /** 并发上限变大后调用，放行排队的任务。 */
  refresh(): void {
    this.pump();
  }

  stats(): { running: string[]; queued: string[] } {
    return { running: [...this.held], queued: this.queue.map((w) => w.id) };
  }

  private pump(): void {
    while (this.queue.length > 0 && this.held.size < this.limit()) {
      this.queue.shift()!.grant();
    }
  }
}
