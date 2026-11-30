import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildWorkOrderStructured, describeActualChanges, validateWorkOrder } from '../src/engine/dispatchWorker.js';
import type { WorkOrderInput } from '../src/engine/dispatchWorker.js';

/**
 * 工单合格性 + 事实验收。
 *
 * 用户的原话：「班头不能只看最后结论，要出怎么干，让弱模型能看懂、知道怎么干；
 * 干完主模型还要真正检查，不能只看报告。」——这两件事在这里被钉死：
 * 1) 含糊工单由 validateWorkOrder 打回（不是靠班头自觉）；
 * 2) 班头验收拿的是 describeActualChanges 从 git 里取的 diff（不是工人的自我汇报）。
 */

const good: WorkOrderInput = {
  title: '改按钮文案',
  instructions: '把设置页底部那个「保存」按钮的文字改成「保存并关闭」，只改文案，不动样式和位置。',
  files: ['web/src/components/SettingsDialog.tsx'],
  acceptance: 'npm run typecheck -w web 通过，且文件里搜不到旧的「保存」按钮文案',
  plan: [
    '打开 web/src/components/SettingsDialog.tsx，找到底部按钮那一行',
    '把按钮文字从「保存」改成「保存并关闭」，不碰 className',
  ],
  evidence:
    'SettingsDialog.tsx 第 210 行附近有 <button className="...">保存</button>；用户要求文案改成「保存并关闭」。',
};

describe('工单合格性：含糊的工单程序直接打回', () => {
  it('现场情报 + 施工方案 + 可执行验收都在：合格', () => {
    expect(validateWorkOrder(good)).toEqual([]);
  });

  it('没写允许改哪些文件：打回', () => {
    const bad = validateWorkOrder({ ...good, files: [] });
    expect(bad.join()).toContain('files');
  });

  it('说明太短（等于把活甩给工人自己猜）：打回', () => {
    const bad = validateWorkOrder({ ...good, instructions: '改一下按钮' });
    expect(bad.join()).toContain('instructions');
  });

  it('没有施工方案，或方案只有一步：打回', () => {
    expect(validateWorkOrder({ ...good, plan: [] }).join()).toContain('plan');
    expect(validateWorkOrder({ ...good, plan: ['改一下'] }).join()).toContain('plan');
  });

  it('方案里某一步太含糊：打回，并指出是第几步', () => {
    const bad = validateWorkOrder({ ...good, plan: ['打开文件', '改一下'] });
    expect(bad.join()).toContain('plan[1]');
  });

  it('没有现场情报（工人只能重新摸索）：打回', () => {
    expect(validateWorkOrder({ ...good, evidence: '' }).join()).toContain('evidence');
  });

  it('验收写成空话（「功能正常」「没问题了」）：打回', () => {
    expect(validateWorkOrder({ ...good, acceptance: '功能正常' }).join()).toContain('acceptance');
    expect(validateWorkOrder({ ...good, acceptance: '没问题了' }).join()).toContain('acceptance');
    expect(validateWorkOrder({ ...good, acceptance: '' }).join()).toContain('acceptance');
  });
});

describe('工单正文：现场情报和施工方案要真的写给工人看', () => {
  it('四段都在，方案按 1. 2. 编号', () => {
    const text = buildWorkOrderStructured(good);
    expect(text).toContain('# 工单：改按钮文案');
    expect(text).toContain('## 现场情报');
    expect(text).toContain('SettingsDialog.tsx 第 210 行附近');
    expect(text).toContain('## 施工方案');
    expect(text).toContain('1. 打开 web/src/components/SettingsDialog.tsx');
    expect(text).toContain('2. 把按钮文字');
    expect(text).toContain('## 允许修改的文件');
    expect(text).toContain('## 验收标准');
  });
});

describe('事实验收：从 git 里取「到底改了什么」', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'cb-order-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', encoding: 'utf8' });

  it('有改动时返回文件清单 + diff（班头据此对账，而不是听汇报）', async () => {
    git('init');
    git('config', 'user.email', 't@t');
    git('config', 'user.name', 't');
    writeFileSync(path.join(dir, 'a.txt'), 'before\n', 'utf8');
    git('add', '.');
    git('commit', '-m', 'init');
    writeFileSync(path.join(dir, 'a.txt'), 'after\n', 'utf8');
    writeFileSync(path.join(dir, 'b.txt'), 'new file\n', 'utf8');

    const report = await describeActualChanges(dir);
    expect(report).toContain('改动文件清单');
    expect(report).toMatch(/a\.txt/);
    expect(report).toMatch(/b\.txt/);
    expect(report).toContain('-before');
    expect(report).toContain('+after');
  });

  it('没有改动：返回空串（不编造「已修改」）', async () => {
    git('init');
    git('config', 'user.email', 't@t');
    git('config', 'user.name', 't');
    writeFileSync(path.join(dir, 'a.txt'), 'x\n', 'utf8');
    git('add', '.');
    git('commit', '-m', 'init');
    expect(await describeActualChanges(dir)).toBe('');
  });

  it('不是 git 仓库：返回空串，不报错', async () => {
    writeFileSync(path.join(dir, 'a.txt'), 'x\n', 'utf8');
    expect(await describeActualChanges(dir)).toBe('');
  });
});
