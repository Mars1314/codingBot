import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWorkOrder } from '../src/engine/dispatchWorker.js';
import { GRAPHICS_QUALITY_BAR, QUALITY_BAR, SUPERVISOR_PROMPT, UI_QUALITY_BAR, WORKER_PROMPT } from '../src/engine/prompts.js';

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

  it('打工被要求用读文件工具、轮询等服务（本机记录里 bash 读文件 p50 393ms，read 工具 7ms；有人固定 sleep 75~95 秒）', () => {
    expect(WORKER_PROMPT).toContain('read / grep / find / ls 工具');
    expect(WORKER_PROMPT).toContain('不要固定 sleep');
    expect(WORKER_PROMPT).toContain('最多等 60 秒');
    expect(WORKER_PROMPT).toContain('/tmp/run.log');
  });

  it('界面质量底线覆盖窄屏、点击区和默认焦点环这几个真实坑', () => {
    expect(UI_QUALITY_BAR).toContain('窄屏');
    expect(UI_QUALITY_BAR).toContain('24px');
    expect(UI_QUALITY_BAR).toContain('焦点环');
  });
});

describe('质量底线按工单内容附上', () => {
  const order = (title: string, instructions: string, files: string[]) =>
    buildWorkOrder({ title, instructions, files, acceptance: 'npm test 全绿' });

  it('后端 / 脚本工单只带通用底线，不带界面和图形的规则', () => {
    const o = order('修分页接口的越界', '把 server/src/api/list.ts 里的 offset 校验改成不小于 0', ['server/src/api/list.ts']);
    expect(o).toContain(QUALITY_BAR);
    expect(o).not.toContain(UI_QUALITY_BAR);
    expect(o).not.toContain(GRAPHICS_QUALITY_BAR);
    expect(o).not.toContain('焦点环');
    expect(o).not.toContain('着地');
  });

  it('改 tsx / css 或者说明里提到界面：带界面底线', () => {
    expect(order('修按钮', '对齐', ['web/src/components/Composer.tsx'])).toContain(UI_QUALITY_BAR);
    expect(order('改样式', '侧边栏在窄屏下换行', ['web/src/x.ts'])).toContain(UI_QUALITY_BAR);
  });

  it('svg / 插画 / 动画：界面底线和图形底线都带', () => {
    const o = order('画一只鸟', '用 svg 画一只会扇翅膀的鸟', ['bird.html']);
    expect(o).toContain(UI_QUALITY_BAR);
    expect(o).toContain(GRAPHICS_QUALITY_BAR);
    expect(order('图标', '把 logo 改成圆角', ['assets/logo.svg'])).toContain(GRAPHICS_QUALITY_BAR);
  });

  it('通用提示词里不再写死某个演示的部件（胳膊腿、轮子车架）', () => {
    for (const p of [QUALITY_BAR, UI_QUALITY_BAR, GRAPHICS_QUALITY_BAR, SUPERVISOR_PROMPT, WORKER_PROMPT]) {
      expect(p).not.toMatch(/胳膊|轮子|车架|鹈鹕/);
    }
  });
});

describe('工具真的挂上了（不是只写在文档里）', () => {
  // 白名单写漏不会编译报错，只会在运行时"模型没有这个工具"，所以值核对源码
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src/engine/taskRunner.ts'), 'utf8');

  it('inspect_page 在主模型的工具白名单里', () => {
    // 白名单是多行数组：取从 const SUPERVISOR_TOOLS 到第一个 ]; 之间的全部内容
    const m = src.match(/const SUPERVISOR_TOOLS = \[([\s\S]*?)\];/);
    expect(m).toBeTruthy();
    expect(m![1]).toContain("'inspect_page'");
  });

  it('审查工具同时挂给主模型（审查）和打工（自检）', () => {
    expect(src).toContain('createPageAuditTool(');
    expect(src).toContain("scope: () => ({ scope: 'supervisor' as const })");
    expect(src).toContain("scope: () => ({ scope: 'worker' as const, runId })");
  });

  it('工单下发时带上了质量底线（系统提示不重复塞两份）', () => {
    const dwSrc = readFileSync(path.resolve(import.meta.dirname, '../src/engine/dispatchWorker.ts'), 'utf8');
    expect(dwSrc).toContain('qualityBars(');
  });
});
