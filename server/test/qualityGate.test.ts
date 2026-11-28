import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWorkOrder } from '../src/engine/dispatchWorker.js';
import { QUALITY_BAR, SUPERVISOR_PROMPT, WORKER_PROMPT } from '../src/engine/prompts.js';

/**
 * 质量闸门的"制度"部分：工单必须带质量底线，主模型必须被要求实测而不是复述汇报。
 * 这些断言很朴素，但它们保证以后改 prompt 时不会把质量要求悄悄删掉。
 */

describe('派工质量约束', () => {
  it('每张工单都自动带上交付质量底线', () => {
    const order = buildWorkOrder({
      title: '修输入框溢出',
      instructions: '把焦点环去掉',
      files: ['web/src/components/Composer.tsx'],
      acceptance: 'pnpm test 全绿',
    });
    expect(order).toContain(QUALITY_BAR);
    expect(order).toContain('## 验收标准（必须可执行、可观察）');
    expect(order).toContain('超出容器的框');
  });

  it('主模型写的质量要求会单独成段排在质量底线之前', () => {
    const order = buildWorkOrder({
      title: 't',
      instructions: 'i',
      files: [],
      acceptance: 'a',
      quality: '卡片间距统一 12px',
    });
    expect(order).toContain('## 这张工单的质量要求\n卡片间距统一 12px');
    expect(order.indexOf('卡片间距统一 12px')).toBeLessThan(order.indexOf(QUALITY_BAR));
  });

  it('没有质量要求时也不留空段', () => {
    const order = buildWorkOrder({ title: 't', instructions: 'i', files: [], acceptance: 'a' });
    expect(order).not.toContain('这张工单的质量要求');
  });
});

describe('提示词里的质量闸门', () => {
  it('总工被要求用 inspect_page 实测，而不是信汇报', () => {
    expect(SUPERVISOR_PROMPT).toContain('inspect_page');
    expect(SUPERVISOR_PROMPT).toContain('不算验收');
    expect(SUPERVISOR_PROMPT).toContain('质量');
    expect(SUPERVISOR_PROMPT).toContain('run_check');
  });

  it('打工被要求自检并写清验证方式', () => {
    expect(WORKER_PROMPT).toContain('inspect_page');
    expect(WORKER_PROMPT).toContain('质量自检');
    expect(WORKER_PROMPT).toContain('汇报');
    expect(WORKER_PROMPT).toContain('不要修改、删除或跳过测试');
  });

  it('质量底线覆盖窄屏、点击区和默认焦点环这几个真实坑', () => {
    expect(QUALITY_BAR).toContain('窄屏');
    expect(QUALITY_BAR).toContain('24px');
    expect(QUALITY_BAR).toContain('焦点环');
  });
});

describe('工具真的挂上了（不是只写在文档里）', () => {
  // 白名单写漏不会编译报错，只会在运行时"模型没有这个工具"，所以值核对源码
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src/engine/taskRunner.ts'), 'utf8');

  it('inspect_page 在主模型的工具白名单里', () => {
    const line = src.split('\n').find((l) => l.includes('const SUPERVISOR_TOOLS'));
    expect(line).toBeTruthy();
    expect(line).toContain("'inspect_page'");
  });

  it('审查工具同时挂给主模型（审查）和打工（自检）', () => {
    expect(src).toContain('createPageAuditTool(');
    expect(src).toContain("scope: () => ({ scope: 'supervisor' as const })");
    expect(src).toContain("scope: () => ({ scope: 'worker' as const, runId })");
  });

  it('打工的系统提示里带上了质量底线', () => {
    expect(src).toContain('QUALITY_BAR');
  });
});
