import { describe, expect, it } from 'vitest';
import { PresenceTracker, parseLsappName } from '../src/presence';

// 用户在不在电脑前：只看系统空闲了多久。空闲够久算离开，又有操作算回来（报离开了多少秒）；锁屏、睡眠也算离开。
describe('PresenceTracker', () => {
  const t0 = new Date(2026, 11, 25, 9, 0).getTime();
  const s = (n: number) => t0 + n * 1000;

  it('空闲没到设定的分钟数不算离开；够了算离开，又有操作算回来，离开时长从开始空闲算起', () => {
    const p = new PresenceTracker(() => 15);
    expect(p.step(60, s(60))).toBeNull();
    expect(p.away).toBe(false);
    expect(p.step(15 * 60, s(15 * 60))).toBeNull();
    expect(p.away).toBe(true);
    expect(p.step(40 * 60, s(40 * 60))).toBeNull();
    expect(p.step(3, s(41 * 60))).toEqual({ back: 41 * 60 });
    expect(p.away).toBe(false);
    expect(p.step(3, s(42 * 60))).toBeNull();
  });

  it('锁着屏时只记离开（在锁屏上输密码空闲也会归零）；解锁后离开够久才算回来；离开期间改了分钟数按新的算', () => {
    let minutes = 15;
    const p = new PresenceTracker(() => minutes);
    p.leave(s(0));
    expect(p.step(2, s(20 * 60), true)).toBeNull();
    expect(p.away).toBe(true);
    expect(p.step(1, s(20 * 60 + 10))).toEqual({ back: 20 * 60 + 10 });

    p.leave(s(30 * 60));
    expect(p.step(1, s(35 * 60))).toBeNull();
    expect(p.away).toBe(false);

    expect(p.step(0, s(40 * 60), true)).toBeNull();
    minutes = 30;
    expect(p.step(1, s(80 * 60))).toEqual({ back: 40 * 60 });
  });

  it('macOS 前台程序名：从 lsappinfo 的输出里取', () => {
    expect(parseLsappName('"LSDisplayName"="Visual Studio Code"')).toBe('Visual Studio Code');
    expect(parseLsappName('')).toBe('');
  });
});
