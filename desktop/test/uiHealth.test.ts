// 主界面的健康检查（issue #3）：窗口显示着、界面网页却「看不见」时重新显示一次窗口；救不回来就别反复折腾；
// 关闭窗口时界面不答话、或者上次的应用内确认没答复，改用系统对话框。
import { describe, expect, it } from 'vitest';
import { quitPromptKind, UiVisibilityGuard } from '../src/uiHealth';

function fakeWindow() {
  return {
    destroyed: false,
    visible: true,
    minimized: false,
    shows: 0,
    isDestroyed() {
      return this.destroyed;
    },
    isVisible() {
      return this.visible;
    },
    isMinimized() {
      return this.minimized;
    },
    showInactive() {
      this.shows += 1;
    },
  };
}

function setup(answers: Array<string | null>) {
  const w = fakeWindow();
  const lines: string[] = [];
  const asked: number[] = [];
  let now = 1_000_000;
  const guard = new UiVisibilityGuard({
    window: () => w,
    probe: async (ms) => {
      asked.push(ms);
      return answers.length > 1 ? (answers.shift() ?? null) : (answers[0] ?? null);
    },
    log: (line) => lines.push(line),
    now: () => now,
  });
  return { w, guard, lines, asked, tick: (ms: number) => (now += ms) };
}

describe('UiVisibilityGuard', () => {
  it('界面网页好好的：什么都不做', async () => {
    const { w, guard, lines } = setup(['visible']);
    expect(await guard.check('timer')).toBe('visible');
    expect(w.shows).toBe(0);
    expect(lines).toEqual([]);
  });

  it('窗口显示着、界面网页却是 hidden：重新显示一次窗口，记一笔日志', async () => {
    const { w, guard, lines } = setup(['hidden', 'visible']);
    expect(await guard.check('restore')).toBe('healed');
    expect(w.shows).toBe(1);
    expect(lines[0]).toContain('restore');
    expect(await guard.check('timer')).toBe('visible');
    expect(w.shows).toBe(1);
  });

  it('窗口藏着或最小化着：界面本来就看不见，不问也不动', async () => {
    const { w, guard, asked } = setup(['hidden']);
    w.visible = false;
    expect(await guard.check('timer')).toBe('skipped');
    w.visible = true;
    w.minimized = true;
    expect(await guard.check('timer')).toBe('skipped');
    expect(asked).toEqual([]);
    expect(w.shows).toBe(0);
  });

  it('界面不答话（卡住了或正在加载）：不动窗口', async () => {
    const { w, guard } = setup([null]);
    expect(await guard.check('timer')).toBe('no-answer');
    expect(w.shows).toBe(0);
  });

  it('重新显示过还是 hidden：先不再试；窗口藏起来再显示以后重新算', async () => {
    const { w, guard, lines, tick } = setup(['hidden']);
    expect(await guard.check('timer')).toBe('healed');
    tick(3000);
    expect(await guard.check('timer')).toBe('still-hidden');
    tick(3000);
    expect(await guard.check('timer')).toBe('still-hidden');
    expect(w.shows).toBe(1);
    expect(lines.filter((l) => l.includes('先不再试'))).toHaveLength(1);

    w.visible = false;
    expect(await guard.check('timer')).toBe('skipped');
    w.visible = true;
    expect(await guard.check('show')).toBe('healed');
    expect(w.shows).toBe(2);
  });

  it('上次重新显示已经过了一阵子又变成 hidden：照样再救', async () => {
    const { w, guard, tick } = setup(['hidden', 'visible', 'hidden']);
    expect(await guard.check('timer')).toBe('healed');
    tick(3000);
    expect(await guard.check('timer')).toBe('visible');
    tick(60_000);
    expect(await guard.check('timer')).toBe('healed');
    expect(w.shows).toBe(2);
  });

  it('同一时间只问一次', async () => {
    const w = fakeWindow();
    let release: (v: string) => void = () => undefined;
    let calls = 0;
    const guard = new UiVisibilityGuard({
      window: () => w,
      probe: () => {
        calls += 1;
        return new Promise<string>((r) => {
          release = r;
        });
      },
      log: () => undefined,
    });
    const first = guard.check('timer');
    expect(await guard.check('focus')).toBe('skipped');
    release('visible');
    expect(await first).toBe('visible');
    expect(calls).toBe(1);
  });
});

describe('quitPromptKind', () => {
  it('界面答话、上次的确认也答复过：用应用内弹窗', () => {
    expect(quitPromptKind({ onAppPage: true, answered: true, pending: false })).toBe('in-app');
  });

  it('界面不答话、上次的确认没答复、不在码班界面上：用系统对话框，保证关得掉', () => {
    expect(quitPromptKind({ onAppPage: true, answered: false, pending: false })).toBe('native');
    expect(quitPromptKind({ onAppPage: true, answered: true, pending: true })).toBe('native');
    expect(quitPromptKind({ onAppPage: false, answered: false, pending: false })).toBe('native');
  });
});
