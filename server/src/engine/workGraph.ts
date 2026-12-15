import { pathsOverlap, workerPaths } from './workerPool.js';

export const MAX_BATCH_ORDERS = 16;

interface Node {
  title: string;
  files: string[];
  dependsOn?: number[];
}

/**
 * 工单按从 1 开始的编号声明前置。只引用更早的工单，校验一次就能排除环。
 * 只有前后顺序明确（包括传递依赖）时，才允许两张工单改同一路径。
 */
export function validateDependencies(orders: Node[], workDir: string): string | null {
  const ancestors: Set<number>[] = [];
  const paths = orders.map((o) => workerPaths(workDir, o.files));
  for (const [i, order] of orders.entries()) {
    const parents = order.dependsOn ?? [];
    if (!Array.isArray(parents) || parents.some((n) => !Number.isInteger(n) || n < 1 || n > i)) {
      return `工单 ${i + 1} 的 dependsOn 只能引用排在它之前的工单编号（从 1 开始），不能自引用或循环依赖。`;
    }
    const before = new Set(parents);
    for (const n of parents) {
      for (const prev of ancestors[n - 1]) before.add(prev);
    }
    ancestors.push(before);
    for (let j = 0; j < i; j++) {
      if (before.has(j + 1)) continue;
      if (paths[i].some((a) => paths[j].some((b) => pathsOverlap(a, b)))) {
        return `工单 ${j + 1}「${orders[j].title}」与工单 ${i + 1}「${order.title}」修改范围重叠。请拆开文件，或在后者的 dependsOn 中加入 ${j + 1}。`;
      }
    }
  }
  return null;
}
