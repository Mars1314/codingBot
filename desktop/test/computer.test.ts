// 操控电脑的规矩（不用真的帮手程序）：码班自己的窗口、命令行不让碰；发送这类撤不回的一步先要用户确认，
// 确认码只能用一次、只认同一步；同一时间只让一个操作者用；用户叫停以后要等用户再说话；
// 要动真鼠标键盘时用户正在用电脑就先不做；batch 碰到要确认的步骤停下；launch 不开脚本。
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: class {},
  globalShortcut: { register: () => true, unregister: () => undefined },
  screen: {},
  shell: { openPath: async () => '' },
}));

import { ComputerUse, UiaHelper, helperPath, parseComputerRequest } from '../src/computer';
import type { WindowInfo } from '../src/computer';

const win = (id: number, title: string, proc: string, pid: number, extra: Partial<WindowInfo> = {}): WindowInfo => ({
  id,
  hwnd: id * 100,
  title,
  process: proc,
  pid,
  x: 0,
  y: 0,
  w: 800,
  h: 600,
  minimized: false,
  foreground: id === 1,
  ...extra,
});

/** 假的帮手：记下收到的请求，按写好的规则回话 */
function fakeHelper() {
  const calls: Array<{ op: string; args: Record<string, unknown> }> = [];
  const windows = [win(1, '无标题 - 记事本', 'notepad', 500), win(2, '码班', 'maban', process.pid), win(3, '命令提示符', 'cmd', 600), win(4, '微信', 'WeChat', 700)];
  const elements: Record<number, { name: string; type: string; window: number; typeBackground?: boolean }> = {
    5: { name: '保存', type: 'button', window: 1 },
    6: { name: '发送', type: 'button', window: 4 },
    7: { name: '输入', type: 'edit', window: 4, typeBackground: true },
    8: { name: '确定', type: 'button', window: 3 },
    9: { name: '正文', type: 'edit', window: 1, typeBackground: true },
  };
  const state = { idleMs: 5000, byUs: false, locked: false };
  const reply = (op: string, args: Record<string, unknown>): Record<string, unknown> => {
    const byId = (id: unknown) => windows.find((w) => w.id === Number(id)) ?? windows[0];
    switch (op) {
      case 'windows':
        return { ok: true, windows };
      case 'window':
        return { ok: true, window: args.window ? byId(args.window) : windows[0] };
      case 'element': {
        const e = elements[Number(args.ref)];
        if (!e) return { ok: false, error: `没有控件 [${String(args.ref)}]`, code: 'no_ref' };
        return { ok: true, line: `[${String(args.ref)}] ${e.type} "${e.name}"`, name: e.name, type: e.type, window: byId(e.window), x: 10, y: 10, w: 80, h: 24, visible: true, clickBackground: true, typeBackground: e.typeBackground === true };
      }
      case 'snapshot':
        return { ok: true, text: '[5] button "保存"\n[9] edit "正文"', count: 2, shown: 2, window: byId(args.window) };
      case 'act':
        return { ok: true, method: args.kind === 'type' ? 'value' : 'invoke', changes: [`[${String(args.ref)}] 有变化`], window: windows[0] };
      case 'keys':
      case 'text':
        return { ok: true, method: 'keyboard', changes: [] };
      case 'userActive':
        return { ok: true, ...state };
      case 'screenshot':
        return { ok: true, image: 'QUJD', width: 400, height: 300, window: byId(args.window) };
      default:
        return { ok: true };
    }
  };
  const helper = {
    available: () => true,
    call: async (op: string, args: Record<string, unknown> = {}) => {
      calls.push({ op, args });
      return reply(op, args);
    },
    signal: vi.fn(),
    kill: vi.fn(),
  } as unknown as UiaHelper;
  return { helper, calls, windows, state };
}

function setup(opts: { enabled?: boolean; platform?: string } = {}) {
  const f = fakeHelper();
  const overlay = { working: vi.fn(), highlight: vi.fn(), stopped: vi.fn(), hide: vi.fn() };
  const launched: Array<[string, string]> = [];
  const cu = new ComputerUse(f.helper, {
    enabled: async () => opts.enabled !== false,
    ownPids: () => [process.pid],
    overlay,
    platform: opts.platform ?? 'win32',
    idleWaitMs: 300,
    launch: async (target, kind) => {
      launched.push([target, kind]);
      f.windows.push(win(9 + launched.length, '新文档 - 记事本', 'notepad', 900));
    },
  });
  const act = (body: Record<string, unknown>) => cu.handle({ taskId: 't_comp0001', scope: 'supervisor', ...body });
  return { ...f, cu, act, overlay, launched };
}

describe('操控电脑：开关和平台', () => {
  it('设置里没打开就拒绝；不是 Windows 也拒绝', async () => {
    expect((await setup({ enabled: false }).act({ action: 'windows' })).status).toBe(403);
    expect((await setup({ platform: 'darwin' }).act({ action: 'windows' })).status).toBe(503);
  });

  it('请求格式不对：没有 taskId、不认识的动作、batch 里放 batch 都是 400', () => {
    expect(() => parseComputerRequest({ action: 'windows' })).toThrow(/taskId/);
    expect(() => parseComputerRequest({ taskId: 't', action: 'hack' })).toThrow(/action/);
    expect(() => parseComputerRequest({ taskId: 't', action: 'batch', steps: [{ action: 'batch' }] })).toThrow(/batch/);
    const r = parseComputerRequest({ taskId: 't', action: 'click', ref: '5', double: true, intent: 'x'.repeat(500) });
    expect(r).toMatchObject({ action: 'click', ref: 5, double: true });
    expect(r.intent?.length).toBe(120);
  });

  it('装好的程序从 app.asar.unpacked 里启动帮手', () => {
    expect(helperPath('C:\\Maban\\resources\\app.asar\\dist')).toBe(path.join('C:\\Maban\\resources\\app.asar.unpacked\\dist', 'native', 'maban-uia.exe'));
  });
});

describe('操控电脑：哪些窗口能碰', () => {
  it('windows 不列码班自己的窗口，命令行标成不让操作', async () => {
    const t = setup();
    const r = await t.act({ action: 'windows' });
    const msg = String(r.body.message);
    expect(msg).toContain('{w1}「无标题 - 记事本」');
    expect(msg).not.toContain('码班」');
    expect(msg).toMatch(/\{w3\}「命令提示符」.*不让操作/);
  });

  it('点命令行窗口里的控件、对码班自己的窗口截图都被拦下', async () => {
    const t = setup();
    expect((await t.act({ action: 'click', ref: 8 })).status).toBe(403);
    expect((await t.act({ action: 'screenshot', window: 2 })).status).toBe(403);
    expect(t.calls.some((c) => c.op === 'act' || c.op === 'screenshot')).toBe(false);
  });

  it('普通的点击：用控件接口点，返回变化，屏幕上亮一圈', async () => {
    const t = setup();
    const r = await t.act({ action: 'click', ref: 5, intent: '保存文档' });
    expect(r.status).toBe(200);
    expect(String(r.body.message)).toMatch(/点了 \[5\] button "保存"（用控件接口，没动鼠标）/);
    expect(String(r.body.message)).toContain('[5] 有变化');
    expect(t.overlay.highlight).toHaveBeenCalledWith({ x: 10, y: 10, w: 80, h: 24 }, '保存文档');
    expect(t.calls.find((c) => c.op === 'act')?.args).toMatchObject({ ref: 5, kind: 'click' });
  });
});

describe('操控电脑：撤不回的一步先要用户确认', () => {
  it('点「发送」：先回 needsConfirm，带着确认码再来才点；确认码只能用一次', async () => {
    const t = setup();
    const first = await t.act({ action: 'click', ref: 6 });
    expect(first.status).toBe(200);
    expect(first.body.ok).toBe(false);
    const nc = first.body.needsConfirm as { token: string; summary: string; detail: string };
    expect(nc.summary).toContain('「发送」');
    expect(nc.detail).toContain('[6] button "发送"');
    expect(t.calls.some((c) => c.op === 'act')).toBe(false);

    const ok = await t.act({ action: 'click', ref: 6, confirmed: nc.token });
    expect(ok.body.ok).toBe(true);
    expect(t.calls.filter((c) => c.op === 'act')).toHaveLength(1);

    const again = await t.act({ action: 'click', ref: 6, confirmed: nc.token });
    expect(again.body.needsConfirm).toBeTruthy();
    // 确认码只认那一步：拿去点别的不算
    const other = await t.act({ action: 'click', ref: 6 });
    const token = (other.body.needsConfirm as { token: string }).token;
    expect((await t.act({ action: 'type', ref: 7, text: 'hi', submit: true, confirmed: token })).body.needsConfirm).toBeTruthy();
  });

  it('在聊天软件里按回车、输入后回车要确认；在记事本里按 Ctrl+S 不用', async () => {
    const t = setup();
    expect((await t.act({ action: 'press', window: 4, keys: 'Enter' })).body.needsConfirm).toBeTruthy();
    expect((await t.act({ action: 'type', ref: 7, text: '你好', submit: true })).body.needsConfirm).toBeTruthy();
    const save = await t.act({ action: 'press', window: 1, keys: 'Ctrl+S' });
    expect(save.body.ok).toBe(true);
    expect(t.calls.find((c) => c.op === 'keys')?.args).toMatchObject({ window: 1, keys: 'Ctrl+S' });
  });

  it('batch 碰到要确认的一步就停在那里，前面的照做，后面的不做', async () => {
    const t = setup();
    const r = await t.act({ action: 'batch', steps: [{ action: 'click', ref: 5 }, { action: 'click', ref: 6 }, { action: 'click', ref: 5 }] });
    expect(r.body.ok).toBe(true);
    const msg = String(r.body.message);
    expect(msg).toContain('批量操作停在第 2 步');
    expect(msg).toContain('要用户确认');
    expect(msg).toContain('后面 1 步没做');
    expect(t.calls.filter((c) => c.op === 'act')).toHaveLength(1);
  });
});

describe('操控电脑：和用户、别的操作者不抢', () => {
  it('同一时间只让一个操作者用：别的任务 20 秒内来就回「正在被别人操作」', async () => {
    const t = setup();
    expect((await t.act({ action: 'click', ref: 5, actorLabel: '班头' })).status).toBe(200);
    const other = await t.cu.handle({ taskId: 't_other0001', scope: 'worker', runId: 'r1', actorLabel: '工人·填表', action: 'click', ref: 5 });
    expect(other.status).toBe(409);
    expect(String(other.body.error)).toContain('「班头」');
  });

  it('用户叫停以后一律拒绝；用户在对话里又说话了才继续', async () => {
    const t = setup();
    t.cu.stop('shortcut');
    expect(t.overlay.stopped).toHaveBeenCalled();
    const r = await t.act({ action: 'click', ref: 5 });
    expect(r.status).toBe(423);
    expect(String(r.body.error)).toContain('Ctrl+Alt+Esc');
    const later = await t.act({ action: 'click', ref: 5, userMessageAt: Date.now() + 1 });
    expect(later.status).toBe(200);
    expect(t.cu.isStopped()).toBe(false);
  });

  it('要用真鼠标键盘时用户正在用电脑：等一会儿，一直在用就先不做', async () => {
    const t = setup();
    t.state.idleMs = 100;
    const busy = await t.act({ action: 'press', window: 1, keys: 'Ctrl+S' });
    expect(busy.status).toBe(409);
    expect(String(busy.body.error)).toContain('正在用鼠标键盘');
    expect(t.calls.some((c) => c.op === 'keys')).toBe(false);
    // 用控件接口的点击不用等
    expect((await t.act({ action: 'click', ref: 5 })).status).toBe(200);
    // 最后一次输入是码班自己发的，也不用等
    t.state.byUs = true;
    expect((await t.act({ action: 'press', window: 1, keys: 'Ctrl+S' })).status).toBe(200);
  });

  it('锁屏了：要用真鼠标键盘的一步直接说做不了；用控件接口的照做', async () => {
    const t = setup();
    t.state.locked = true;
    const r = await t.act({ action: 'press', window: 1, keys: 'Ctrl+S' });
    expect(r.status).toBe(423);
    expect(String(r.body.error)).toContain('锁屏');
    expect(t.calls.some((c) => c.op === 'keys')).toBe(false);
    expect((await t.act({ action: 'click', ref: 5 })).status).toBe(200);
  });
});

describe('操控电脑：launch', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'maban-computer-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  beforeEach(() => undefined);

  it('程序名打开程序，等到新窗口后附上它的控件', async () => {
    const t = setup();
    const r = await t.act({ action: 'launch', app: 'notepad' });
    expect(r.status).toBe(200);
    expect(t.launched).toEqual([['notepad.exe', 'app']]);
    expect(String(r.body.message)).toContain('{w10}「新文档 - 记事本」');
    expect(String(r.body.message)).toContain('[5] button "保存"');
  });

  it('脚本、命令行不让打开；不认识的名字、不存在的文件说清楚该怎么写', async () => {
    const t = setup();
    const bat = path.join(dir, 'run.bat');
    writeFileSync(bat, 'echo hi');
    expect((await t.act({ action: 'launch', app: bat })).status).toBe(403);
    expect((await t.act({ action: 'launch', app: 'cmd.exe' })).status).toBe(403);
    expect((await t.act({ action: 'launch', app: 'PowerShell_ISE' })).status).toBe(403);
    const unknown = await t.act({ action: 'launch', app: '某个程序' });
    expect(unknown.status).toBe(400);
    expect(String(unknown.body.error)).toContain('notepad');
    const missing = await t.act({ action: 'launch', app: path.join(dir, '没有这个.xlsx') });
    expect(missing.status).toBe(400);
    expect(String(missing.body.error)).toContain('没有这个文件');
    expect(t.launched).toEqual([]);
  });

  it('表格 / 文字 / 演示按「打开这类文件的程序」开（装 WPS 的电脑开 WPS）；只写程序名的交给系统找', async () => {
    const t = setup();
    await t.act({ action: 'launch', app: 'excel' });
    await t.act({ action: 'launch', app: 'WPS' });
    await t.act({ action: 'launch', app: '演示' });
    await t.act({ action: 'launch', app: 'chrome' });
    const doc = path.join(dir, '报告.docx');
    writeFileSync(doc, '');
    await t.act({ action: 'launch', app: doc });
    expect(t.launched).toEqual([
      ['assoc:.xlsx', 'app'],
      ['assoc:.docx', 'app'],
      ['assoc:.pptx', 'app'],
      ['chrome.exe', 'app'],
      [doc, 'file'],
    ]);
  });
});

describe('操控电脑：真鼠标和弹出的菜单', () => {
  it('要动真鼠标的一步让屏幕上的提示条暂时不接鼠标，做完恢复；用控件接口的不用', async () => {
    const t = setup();
    const passThrough = vi.fn();
    (t.overlay as unknown as { passThrough: typeof passThrough }).passThrough = passThrough;
    await t.act({ action: 'click', ref: 5 });
    expect(passThrough).not.toHaveBeenCalled();
    await t.act({ action: 'press', window: 1, keys: 'Ctrl+S' });
    expect(passThrough.mock.calls).toEqual([[true], [false]]);
  });

  it('点完弹出了菜单：返回里直接列出菜单里的选项', async () => {
    const t = setup();
    const call = t.helper.call.bind(t.helper);
    (t.helper as unknown as { call: typeof call }).call = async (op, args) =>
      op === 'act'
        ? { ok: true, method: 'mouse-right', changes: ['弹出了菜单或列表 {w12}（选项见下面）'], opened: [win(12, '', 'notepad', 500, { popup: true })], openedSnapshot: '[30] menuitem "复制"\n[31] menuitem "粘贴"' }
        : call(op, args);
    const r = await t.act({ action: 'click', ref: 9, right: true });
    const msg = String(r.body.message);
    expect(msg).toContain('弹出的菜单或列表 {w12}里的选项');
    expect(msg).toContain('[31] menuitem "粘贴"');
  });
});

describe('UiaHelper：帮手进程', () => {
  /** 假的子进程：收到一行请求就按 respond 回一行 */
  function fakeSpawn(respond: (req: Record<string, unknown>) => Record<string, unknown> | null) {
    const children: Array<EventEmitter & { killed: boolean }> = [];
    const impl = (() => {
      const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: () => void; killed: boolean };
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.killed = false;
      child.kill = () => {
        child.killed = true;
        child.emit('exit', 1);
      };
      let buf = '';
      child.stdin.on('data', (d: Buffer) => {
        buf += d.toString();
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          const out = respond(JSON.parse(line) as Record<string, unknown>);
          if (out) child.stdout.write(`${JSON.stringify(out)}\n`);
        }
      });
      setImmediate(() => child.stdout.write('{"ok":true,"ready":true}\n'));
      children.push(child);
      return child;
    }) as unknown as typeof import('node:child_process').spawn;
    return { impl, children };
  }

  it('按 id 配对请求和回复；卡住超时就杀掉帮手，下次重新启动', async () => {
    const { impl, children } = fakeSpawn((req) => (req.op === 'hang' ? null : { id: req.id, ok: true, echo: req.op }));
    const h = new UiaHelper(process.execPath, { spawnImpl: impl });
    expect(await h.call('ping')).toMatchObject({ ok: true, echo: 'ping' });
    await expect(h.call('hang', {}, 100)).rejects.toThrow(/没有回音/);
    expect(children[0].killed).toBe(true);
    expect(await h.call('windows')).toMatchObject({ ok: true, echo: 'windows' });
    expect(children).toHaveLength(2);
    h.kill();
  });
});
