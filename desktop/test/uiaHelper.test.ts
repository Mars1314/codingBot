// 操控电脑的帮手 maban-uia.exe 真机测试：对着 fixtures/TestForm.cs 这个小窗口读控件、点、填、选、删、截图。
// 只在 Windows 上跑；CI 上跳过（没有能显示窗口的桌面）；没编译过帮手（先 npm run build）也跳过。
// 只用控件接口，不动真鼠标键盘。用控件接口点 WinForms 的按钮时系统会把测试窗口切到前台，
// 所以开始时记下当时的前台窗口，测完切回去。锁屏时跳过：那时切不了前台，Win32 控件的接口每次还要等 2 秒。
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ BrowserWindow: class {}, globalShortcut: {}, screen: {}, shell: {} }));

import { UiaHelper } from '../src/computer';
import type { WindowInfo } from '../src/computer';

const here = path.dirname(fileURLToPath(import.meta.url));
const exe = path.resolve(here, '..', 'dist', 'native', 'maban-uia.exe');
const csc = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const runnable = process.platform === 'win32' && !process.env.CI && existsSync(exe) && existsSync(csc);

describe.skipIf(!runnable)('maban-uia.exe 对着真窗口', () => {
  const title = `Maban UIA Test ${process.pid}`;
  const userTitle = `Maban UIA User ${process.pid}`;
  let dir = '';
  let formExe = '';
  let nudgeExe = '';
  const forms: ChildProcess[] = [];
  let helper: UiaHelper;
  let windowId = 0;
  let originalForeground = 0;
  let locked = false;
  const refOf = (text: string, line: string) => Number(new RegExp(`\\[(\\d+)\\] [a-z]+ "${line}"`).exec(text)?.[1]);
  const windows = async (all = false) => ((await helper.call('windows', { all })).windows as WindowInfo[]) ?? [];
  const openForm = async (t: string) => {
    forms.push(spawn(formExe, [t], { stdio: 'ignore' }));
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const id = (await windows()).find((w) => w.title === t)?.id;
      if (id) return id;
    }
    return 0;
  };

  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'maban-uia-test-'));
    formExe = path.join(dir, 'TestForm.exe');
    nudgeExe = path.join(dir, 'Nudge.exe');
    execFileSync(csc, ['/nologo', '/target:winexe', `/out:${formExe}`, path.join(here, 'fixtures', 'TestForm.cs')], { windowsHide: true });
    execFileSync(csc, ['/nologo', `/out:${nudgeExe}`, path.join(here, 'fixtures', 'Nudge.cs')], { windowsHide: true });
    helper = new UiaHelper(exe);
    locked = (await helper.call('userActive')).locked === true;
    if (locked) return;
    originalForeground = (await windows(true)).find((w) => w.foreground)?.id ?? 0;
    windowId = await openForm(title);
  }, 30_000);

  afterAll(async () => {
    if (helper && originalForeground) await helper.call('focus', { window: originalForeground }).catch(() => undefined);
    helper?.kill();
    // 等测试窗口真的退出再删目录，不然 TestForm.exe 还被占着，删不掉（EPERM）
    for (const form of forms) {
      if (form.exitCode !== null || form.signalCode !== null) continue;
      const exited = new Promise((r) => form.once('exit', r));
      form.kill();
      await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
    }
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('一次读完窗口里的控件，点、填、勾选、选下拉框、选列表项、删除，每步都报出变化；编号一直有效', async (ctx) => {
    if (locked) return ctx.skip();
    expect(windowId).toBeGreaterThan(0);
    const snap = await helper.call('snapshot', { window: windowId });
    const text = String(snap.text);
    expect(text).toMatch(/\[\d+\] button "保存"/);
    expect(text).toMatch(/\[\d+\] listitem "汇报\.pptx"/);
    expect(Number(snap.ms)).toBeLessThan(2000);

    const save = await helper.call('act', { ref: refOf(text, '保存'), kind: 'click' });
    expect(save).toMatchObject({ ok: true, method: 'invoke' });
    expect((save.changes as string[]).join('\n')).toContain('「还没点」→「已点 1 次」');

    const typed = await helper.call('act', { ref: refOf(text, '名字'), kind: 'type', text: '张三' });
    expect(typed.method).toBe('value');
    expect((typed.changes as string[]).join('\n')).toContain('→「张三」');

    const auto = await helper.call('act', { ref: refOf(text, '自动保存'), kind: 'click' });
    expect((auto.changes as string[]).join('\n')).toContain('勾上了');

    const city = await helper.call('act', { ref: refOf(text, '城市'), kind: 'select', value: '深圳' });
    expect(city.ok).toBe(true);
    const cityChanges = (city.changes as string[]).join('\n');
    expect(cityChanges).toContain('→「深圳」');
    // 选下拉框不能顺手选中别的列表里的项（Win32 下拉项的 Invoke 是双击，第二下会落到别处）
    expect(cityChanges).not.toContain('listitem 选中了');

    const report = refOf(text, '汇报\\.pptx');
    await helper.call('act', { ref: refOf(text, '数据\\.xlsx'), kind: 'click' });
    const del = await helper.call('act', { ref: refOf(text, '删除'), kind: 'click' });
    expect((del.changes as string[]).join('\n')).toMatch(/不见了 1 个控件：\[\d+\] listitem "数据\.xlsx"/);
    const after = String((await helper.call('snapshot', { window: windowId })).text);
    expect(after).toContain(`[${report}] listitem "汇报.pptx"`);
  }, 20_000);

  it('点开下拉列表：返回里直接列出弹出来的选项；再点一下收起', async (ctx) => {
    if (locked) return ctx.skip();
    const text = String((await helper.call('snapshot', { window: windowId })).text);
    const open = await helper.call('act', { ref: refOf(text, '打开'), kind: 'click' });
    const opened = (open.changes as string[]).join('\n');
    expect(opened).toMatch(/弹出了菜单或列表 \{w\d+\}/);
    // 下拉框的控件树里也挂着这些选项：主窗口的变化里不重复报
    expect(opened).not.toContain('listitem');
    expect((open.opened as WindowInfo[])[0]).toMatchObject({ popup: true, process: 'TestForm' });
    expect(String(open.openedSnapshot)).toMatch(/\[\d+\] listitem "杭州"/);
    const now = String((await helper.call('snapshot', { window: windowId })).text);
    const close = await helper.call('act', { ref: refOf(now, '关闭'), kind: 'click' });
    expect((close.changes as string[]).join('\n')).toMatch(/菜单或列表 \{w\d+\} 收起了/);
  }, 20_000);

  it('按钮弹出菜单：返回里列出菜单项；点了菜单项、菜单收起，报的是主窗口的变化', async (ctx) => {
    if (locked) return ctx.skip();
    const text = String((await helper.call('snapshot', { window: windowId })).text);
    const open = await helper.call('act', { ref: refOf(text, '更多'), kind: 'click' });
    const opened = (open.changes as string[]).join('\n');
    expect(opened).toMatch(/弹出了菜单或列表 \{w\d+\}/);
    expect(opened).not.toContain('menuitem');
    const pick = await helper.call('act', { ref: refOf(String(open.openedSnapshot), '复制'), kind: 'click' });
    const picked = (pick.changes as string[]).join('\n');
    expect(picked).toMatch(/菜单或列表 \{w\d+\} 收起了/);
    expect(picked).toContain('→「选了复制」');
    expect(picked).not.toContain('不见了');
    expect((pick.window as WindowInfo).id).toBe(windowId);
  }, 20_000);

  it('截图带控件编号；按图上的坐标能认出那里是哪个控件；等文字出现（包含就算）；编号不存在时说清楚', async (ctx) => {
    if (locked) return ctx.skip();
    const shot = await helper.call('screenshot', { window: windowId });
    expect(shot.ok).toBe(true);
    expect(Number(shot.width)).toBeGreaterThan(200);
    expect(String(shot.image).length).toBeGreaterThan(1000);

    const snap = String((await helper.call('snapshot', { window: windowId })).text);
    const el = await helper.call('element', { ref: refOf(snap, '保存') });
    const w = shot.window as WindowInfo;
    const scale = Number(shot.width) / w.w;
    const at = await helper.call('elementAt', { window: windowId, x: Math.round((Number(el.x) + Number(el.w) / 2 - w.x) * scale), y: Math.round((Number(el.y) + Number(el.h) / 2 - w.y) * scale) });
    expect(at.name).toBe('保存');

    // 「自动保存」里的「动保」：只包含这段字也算等到了
    const wait = await helper.call('wait', { window: windowId, text: '动保', timeoutMs: 2000 });
    expect(wait.ok).toBe(true);
    const missing = await helper.call('act', { ref: 999999, kind: 'click' });
    expect(missing).toMatchObject({ ok: false, code: 'no_ref' });
  });

  it('launch 按「打开这类文件的程序」找程序（只查不开）；没登记的扩展名说清楚', async (ctx) => {
    if (locked) return ctx.skip();
    const txt = await helper.call('launch', { target: 'assoc:.txt', dryRun: true });
    expect(txt.ok).toBe(true);
    expect(String(txt.exe)).not.toBe('');
    expect(String(txt.args)).not.toMatch(/%1|%L/i);
    expect(await helper.call('launch', { target: 'assoc:.maban-no-such-ext', dryRun: true })).toMatchObject({ ok: false, code: 'no_app' });
  });

  it('用户正在用别的窗口时，用控件接口点按钮把程序切到了前台：前台还给用户', async (ctx) => {
    if (locked) return ctx.skip();
    const userWindow = await openForm(userTitle);
    expect(userWindow).toBeGreaterThan(0);
    expect((await helper.call('focus', { window: userWindow })).focused).toBe(true);
    const snap = String((await helper.call('snapshot', { window: windowId })).text);
    execFileSync(nudgeExe, { windowsHide: true }); // 用户刚动了一下鼠标
    const r = await helper.call('act', { ref: refOf(snap, '保存'), kind: 'click' });
    expect(r.ok).toBe(true);
    expect((await windows()).find((w) => w.foreground)?.title).toBe(userTitle);
  });
});
