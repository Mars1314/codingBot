/** 同一个会话的导航、等待渲染和取图必须连续完成，其他会话各自排队。 */
export class BrowserQueue {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(taskId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(taskId) ?? Promise.resolve();
    const result = previous.then(work);
    // 只将错误交给发起者，保持队尾可继续执行。
    const tail = result.then(() => undefined, () => undefined);
    this.tails.set(taskId, tail);
    try {
      return await result;
    } finally {
      if (this.tails.get(taskId) === tail) this.tails.delete(taskId);
    }
  }
}
