// 浏览器操作里不依赖 Electron 的部分：按键展开、页面摘要、目标解析、桥接口参数校验。
import { describe, expect, it, vi } from 'vitest';
import { diffSnapshots, formatChanges, formatSnapshot, keyEvents, locateError, readTarget } from '../src/pageTools';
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

  it('macOS 上全选带上编辑命令（只加在主键按下那一下），Windows、Linux 上不带', () => {
    const mac = keyEvents('Control+A', 'darwin');
    expect(mac.map((e) => `${e.type}:${e.key}`)).toEqual(['rawKeyDown:Control', 'rawKeyDown:a', 'keyUp:a', 'keyUp:Control']);
    expect(mac[1].commands).toEqual(['selectAll']);
    expect(mac.filter((e) => e.commands).length).toBe(1);
    expect(keyEvents('Meta+A', 'darwin')[1].commands).toEqual(['selectAll']);
    expect(keyEvents('Control+A', 'win32').some((e) => e.commands)).toBe(false);
    expect(keyEvents('Meta+A', 'linux').some((e) => e.commands)).toBe(false);
  });

  it('macOS 上复制、剪切、粘贴、撤销、重做都对得上，其它按键不带命令', () => {
    const cmd = (spec: string) => keyEvents(spec, 'darwin').find((e) => e.commands)?.commands ?? null;
    expect(cmd('Meta+C')).toEqual(['copy']);
    expect(cmd('Control+X')).toEqual(['cut']);
    expect(cmd('cmd+v')).toEqual(['paste']);
    expect(cmd('Control+Shift+V')).toEqual(['pasteAndMatchStyle']);
    expect(cmd('Meta+Z')).toEqual(['undo']);
    expect(cmd('Meta+Shift+Z')).toEqual(['redo']);
    expect(cmd('Control+Y')).toEqual(['redo']);
    expect(cmd('Control+B')).toBeNull();
    expect(cmd('Alt+Meta+A')).toBeNull();
    expect(cmd('Shift+A')).toBeNull();
    expect(cmd('Enter')).toBeNull();
    expect(cmd('Backspace')).toBeNull();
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

  it('弹窗、提示、读不到的内嵌页面单列在前面，最上面那个弹窗里的元素排在列表最前', () => {
    const text = formatSnapshot({
      ...snap,
      dialogs: [{ name: '发布文章', text: '发布文章 文章标签 excel 浏览器插件' }],
      notices: ['保存成功'],
      frames: ['https://captcha.example/'],
      items: [
        { ref: 1, role: 'textbox', name: '邮箱', value: '' },
        { ref: 5, role: 'clickable', name: '× · excel', layer: 0 },
        { ref: 6, role: 'textbox', name: '搜索标签', layer: 0, frame: 'editor' },
      ],
      total: 3,
    });
    expect(text).toContain('- 「发布文章」：发布文章 文章标签 excel 浏览器插件');
    expect(text).toContain('提示：「保存成功」');
    expect(text).toContain('跨域内嵌页面（读不到里面的元素，要操作就截图后按坐标点；里面的上传控件直接 upload');
    expect(text).toContain('）：https://captcha.example/');
    expect(text).toContain('弹窗「发布文章」里：');
    expect(text.indexOf('[5] clickable "× · excel"')).toBeLessThan(text.indexOf('[1] textbox "邮箱"'));
    expect(text).toContain('页面其它地方：');
    expect(text).toContain('[6] textbox "搜索标签"（在内嵌页面「editor」里）');
  });
});

describe('diffSnapshots：这一步之后变了什么', () => {
  const base: PageSnapshot = {
    url: 'https://mp.example.com/edit',
    title: '写文章',
    viewport: { width: 1280, height: 800 },
    scroll: { y: 0, height: 800 },
    items: [
      { ref: 1, role: 'button', name: '发布文章' },
      { ref: 2, role: 'textbox', name: '标题', value: '浏览器插件入门' },
      { ref: 3, role: 'checkbox', name: '原创', checked: false },
    ],
    total: 3,
    text: '写文章\n浏览器插件入门',
    focused: '',
    loadedAt: 1000,
  };
  const at = (over: Partial<PageSnapshot>): PageSnapshot => ({ ...base, ...over });

  it('没有操作前的页面就不比', () => {
    expect(diffSnapshots(null, base, 'click')).toEqual([]);
  });

  it('弹出弹窗、出现提示、出现新元素和新文字都报出来', () => {
    const after = at({
      dialogs: [{ name: '发布文章', text: '发布文章 添加文章标签' }],
      notices: ['最多添加 5 个标签'],
      items: [...base.items, { ref: 7, role: 'textbox', name: '添加文章标签', layer: 0 }, { ref: 8, role: 'clickable', name: '已保存草稿', layer: 0 }],
      total: 5,
      text: `${base.text}\n最多添加 5 个标签\n发布文章 添加文章标签\n已保存草稿\n自动保存于 10:02`,
    });
    const lines = diffSnapshots(base, after, 'click');
    expect(lines).toContain('弹出了「发布文章」');
    expect(lines).toContain('出现提示「最多添加 5 个标签」');
    expect(lines.find((l) => l.startsWith('新出现 2 个元素'))).toContain('[7] textbox "添加文章标签"');
    // 提示、弹窗、新元素上面都报过了，不再当成「新出现的文字」重复一遍
    expect(lines.find((l) => l.startsWith('新出现的文字'))).toBe('新出现的文字：「自动保存于 10:02」');
  });

  it('框架重绘换了节点、但角色和名字一样的，一增一减互相抵掉', () => {
    const after = at({ items: [{ ref: 11, role: 'button', name: '发布文章' }, base.items[1], base.items[2]] });
    const lines = diffSnapshots(base, after, 'press');
    expect(lines.some((l) => l.includes('新出现') || l.includes('不见了'))).toBe(false);
  });

  it('列表截断时不报「不见了」（可能只是没排进列表）', () => {
    const after = at({ items: [base.items[0]], total: 40 });
    expect(diffSnapshots(base, after, 'click').some((l) => l.includes('不见了'))).toBe(false);
    const full = at({ items: [base.items[0]], total: 1 });
    expect(diffSnapshots(base, full, 'click').find((l) => l.includes('不见了'))).toContain('[2] textbox "标题"');
  });

  it('值、勾选、禁用、焦点的变化都报；输入时不重复报刚输进去的内容', () => {
    const after = at({
      items: [
        { ref: 1, role: 'button', name: '发布文章', disabled: true },
        { ref: 2, role: 'textbox', name: '标题', value: '浏览器插件入门教程' },
        { ref: 3, role: 'checkbox', name: '原创', checked: true },
      ],
      focused: 'textbox "标题"',
      text: `${base.text}教程`,
    });
    const clicked = diffSnapshots(base, after, 'click');
    expect(clicked).toContain('[1] button "发布文章" 变成禁用');
    expect(clicked).toContain('[2] textbox "标题" 现在是「浏览器插件入门教程」');
    expect(clicked).toContain('[3] checkbox "原创" 勾上了');
    expect(clicked).toContain('焦点到了 textbox "标题"');
    // 焦点落在刚点的那个元素上不用报
    expect(diffSnapshots(base, after, 'click', { message: '点击了 [2] textbox "标题"' }).some((l) => l.startsWith('焦点'))).toBe(false);
    const cleared = diffSnapshots(base, at({ items: [base.items[0], { ...base.items[1], value: '' }, base.items[2]] }), 'press');
    expect(cleared).toContain('[2] textbox "标题" 被清空了');
    const typed = diffSnapshots(base, at({ ...after, text: `${base.text}\n浏览器插件入门教程` }), 'type', { typed: '浏览器插件入门教程' });
    expect(typed.some((l) => l.includes('现在是') || l.includes('新出现的文字') || l.includes('焦点'))).toBe(false);
    // 别的元素的状态变化照样报，例如填完以后按钮变得能点
    expect(typed).toContain('[1] button "发布文章" 变成禁用');
  });

  it('点了、按了页面却没动：提醒模型别连点，先截图或等一下', () => {
    expect(diffSnapshots(base, base, 'click')[0]).toMatch(/页面看不出变化.*别对同一处连点/);
    expect(diffSnapshots(base, base, 'type')).toEqual([]);
    expect(diffSnapshots(base, base, 'wait')).toEqual([]);
    // 点开了选择文件窗口（已经拦下）：页面本来就不会变，下一步是 upload；upload 本身也不提醒
    expect(diffSnapshots(base, base, 'click', { chooser: true })).toEqual([]);
    expect(diffSnapshots(base, base, 'upload')).toEqual([]);
  });

  it('换了地址只报地址和标题，不按编号比；地址没变但页面重新加载了也不按编号比', () => {
    const moved = diffSnapshots(base, at({ url: 'https://mp.example.com/list', title: '内容管理', items: [{ ref: 1, role: 'link', name: '文章' }] }), 'click');
    expect(moved).toEqual(['地址变了：https://mp.example.com/edit → https://mp.example.com/list', '标题变成「内容管理」']);
    const reloaded = diffSnapshots(base, at({ loadedAt: 2000, items: [{ ref: 1, role: 'link', name: '文章' }] }), 'click');
    expect(reloaded).toEqual(['页面重新加载了（元素编号从头算，用下面的新编号）']);
  });

  it('遮罩一出一没，摘录换成了弹窗里 / 整页的文字，不把整段正文当成新出现的文字', () => {
    const dialog = at({ masked: true, dialogs: [{ name: '发布文章', text: '发布文章 取消' }], text: '发布文章\n取消' });
    const closed = diffSnapshots(dialog, at({ text: '浏览器插件入门\n第 1 段：浏览器扩展由 manifest 组成' }), 'click');
    expect(closed).toContain('「发布文章」关掉了');
    expect(closed.some((l) => l.startsWith('新出现的文字'))).toBe(false);
  });

  it('最多 12 行；拼给模型时带上标题', () => {
    const notices = Array.from({ length: 20 }, (_, i) => `提示 ${i}`);
    expect(diffSnapshots(base, at({ notices }), 'click')).toHaveLength(12);
    expect(formatChanges([])).toBe('');
    expect(formatChanges(['弹出了「发布文章」'])).toBe('这一步之后的变化：\n- 弹出了「发布文章」');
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

  it('upload 要传 paths：字符串数组，最多 20 个，单个字符串也认；动作列表里写着 upload', async () => {
    const { parseActRequest } = await import('../src/browserBridge');
    expect(() => parseActRequest({ taskId: 't_x', action: 'upload' })).toThrow(/paths/);
    expect(() => parseActRequest({ taskId: 't_x', action: 'upload', paths: [] })).toThrow(/paths/);
    expect(() => parseActRequest({ taskId: 't_x', action: 'upload', paths: [3] })).toThrow(/paths/);
    expect(() => parseActRequest({ taskId: 't_x', action: 'upload', paths: ['  '] })).toThrow(/paths/);
    expect(() => parseActRequest({ taskId: 't_x', action: 'upload', paths: Array(21).fill('C:/a.png') })).toThrow(/最多选 20 个/);
    expect(parseActRequest({ taskId: 't_x', action: 'upload', ref: 4, paths: ['C:/a.png', 'C:/b.png'] })).toMatchObject({
      action: 'upload',
      target: { ref: 4 },
      paths: ['C:/a.png', 'C:/b.png'],
    });
    expect(parseActRequest({ taskId: 't_x', action: 'upload', paths: ' C:/a.png ' }).paths).toEqual(['C:/a.png']);
    expect(() => parseActRequest({ taskId: 't_x', action: 'jump' })).toThrow(/upload/);
  });

  it('旧接口 /shot 没写 action 时按 open 处理', async () => {
    const { parseActRequest } = await import('../src/browserBridge');
    expect(parseActRequest({ taskId: 't_x', url: 'http://127.0.0.1:1/' }, 'open').action).toBe('open');
  });

  it('intent 压成一行、截到 120 字，空的就不带', async () => {
    const { parseActRequest } = await import('../src/browserBridge');
    expect(parseActRequest({ taskId: 't_x', action: 'click', ref: 2, intent: '  给文章加上\n「浏览器插件」标签 ' }).intent).toBe('给文章加上 「浏览器插件」标签');
    expect(parseActRequest({ taskId: 't_x', action: 'click', ref: 2, intent: 'x'.repeat(300) }).intent).toHaveLength(120);
    expect(parseActRequest({ taskId: 't_x', action: 'click', ref: 2, intent: '   ' }).intent).toBeUndefined();
    expect(parseActRequest({ taskId: 't_x', action: 'click', ref: 2, intent: 5 }).intent).toBeUndefined();
  });
});
