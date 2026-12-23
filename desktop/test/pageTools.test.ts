// 浏览器操作里不依赖 Electron 的部分：按键展开、页面摘要、目标解析、桥接口参数校验。
import { describe, expect, it, vi } from 'vitest';
import { formatSnapshot, keyEvents, locateError, readTarget } from '../src/pageTools';
import type { PageSnapshot } from '../src/pageTools';

vi.mock('electron', () => ({ BrowserWindow: class {} }));

describe('keyEvents', () => {
  it('Enter 会带上回车字符，页面能收到 keydown 和表单提交', () => {
    const evs = keyEvents('Enter');
    expect(evs.map((e) => e.type)).toEqual(['keyDown', 'keyUp']);
    expect(evs[0]).toMatchObject({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  });

  it('组合键先按下修饰键、最后松开，且不产生字符输入', () => {
    const evs = keyEvents('Control+A');
    expect(evs.map((e) => `${e.type}:${e.key}`)).toEqual(['rawKeyDown:Control', 'rawKeyDown:a', 'keyUp:a', 'keyUp:Control']);
    expect(evs[1].modifiers).toBe(2);
    expect(evs[1].text).toBeUndefined();
  });

  it('Shift+Tab、方向键、F 键都认得', () => {
    expect(keyEvents('Shift+Tab')[1]).toMatchObject({ key: 'Tab', modifiers: 8 });
    expect(keyEvents('ArrowDown')[0]).toMatchObject({ key: 'ArrowDown', windowsVirtualKeyCode: 40 });
    expect(keyEvents('f5')[0]).toMatchObject({ key: 'F5' });
  });

  it('认不出来时报出能看懂的错误', () => {
    expect(() => keyEvents('')).toThrow(/不能为空/);
    expect(() => keyEvents('Hyper+K')).toThrow(/修饰键/);
    expect(() => keyEvents('Launch')).toThrow(/不认识的按键/);
  });
});

describe('formatSnapshot', () => {
  const snap: PageSnapshot = {
    url: 'http://127.0.0.1:5173/signup',
    title: '注册',
    viewport: { width: 1100, height: 780 },
    scroll: { y: 0, height: 2400 },
    items: [
      { ref: 1, role: 'textbox', name: '邮箱', value: '', placeholder: 'you@example.com' },
      { ref: 2, role: 'checkbox', name: '记住我', checked: true },
      { ref: 3, role: 'button', name: '提交注册', disabled: true },
      { ref: 9, role: 'link', name: '隐私政策', href: '/privacy', off: true },
    ],
    total: 30,
    text: '注册账号 邮箱 昵称',
    focused: 'textbox 「邮箱」',
  };

  it('列出编号、角色、名字和状态，视口外的单独一段', () => {
    const text = formatSnapshot(snap);
    expect(text).toContain('页面：注册');
    expect(text).toContain('[1] textbox "邮箱" value="" placeholder="you@example.com"');
    expect(text).toContain('[2] checkbox "记住我" checked');
    expect(text).toContain('[3] button "提交注册" disabled');
    expect(text.indexOf('视口外')).toBeLessThan(text.indexOf('[9] link "隐私政策" → /privacy'));
    expect(text).toContain('已滚到 0/1620');
    expect(text).toContain('焦点在：textbox 「邮箱」');
    expect(text).toContain('还有 26 个元素没列出');
  });

  it('没有元素时说明可能还在加载', () => {
    expect(formatSnapshot({ ...snap, items: [], total: 0 })).toContain('没有找到');
  });
});

describe('目标解析与错误说明', () => {
  it('ref 可以是数字或数字字符串，空字段忽略', () => {
    expect(readTarget({ ref: 3 })).toEqual({ ref: 3 });
    expect(readTarget({ ref: '12', label: '' })).toEqual({ ref: 12 });
    expect(readTarget({ label: '  登录 ' })).toEqual({ label: '登录' });
    expect(readTarget({})).toBeNull();
  });

  it('编号失效时提示先重新读页面', () => {
    expect(locateError('stale', { ref: 5 })).toMatch(/\[5\].*snapshot/);
    expect(locateError('not-found', { label: '登录' })).toContain('「登录」');
  });
});

describe('桥接口参数校验', () => {
  it('缺参数时直接告诉模型该怎么传', async () => {
    const { parseActRequest } = await import('../src/browserBridge');
    expect(() => parseActRequest({ taskId: 't_x', action: 'jump' })).toThrow(/action 只能是/);
    expect(() => parseActRequest({ taskId: 't_x', action: 'open', url: 'file:///C:/a' })).toThrow(/http/);
    expect(() => parseActRequest({ taskId: 't_x', action: 'type' })).toThrow(/text/);
    expect(() => parseActRequest({ taskId: 't_x', action: 'click' })).toThrow(/ref/);
    expect(() => parseActRequest({ taskId: 't_x', action: 'press' })).toThrow(/key/);
  });

  it('wait 的 text 是「等它出现」，不当成操作目标；工人带上自己的 runId', async () => {
    const { parseActRequest } = await import('../src/browserBridge');
    const req = parseActRequest({ taskId: 't_x', action: 'wait', text: '保存成功', scope: 'worker', runId: 'r7', actorLabel: '工人·改表单' });
    expect(req).toMatchObject({ action: 'wait', waitText: '保存成功', actor: { scope: 'worker', runId: 'r7', label: '工人·改表单' } });
    expect(req.target).toBeUndefined();
    const click = parseActRequest({ taskId: 't_x', action: 'click', ref: 4, screenshot: true });
    expect(click).toMatchObject({ target: { ref: 4 }, screenshot: true, actor: { scope: 'supervisor' } });
  });

  it('旧接口 /shot 没写 action 时按 open 处理', async () => {
    const { parseActRequest } = await import('../src/browserBridge');
    expect(parseActRequest({ taskId: 't_x', url: 'http://127.0.0.1:1/' }, 'open').action).toBe('open');
  });
});
