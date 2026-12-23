import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UpdateManager, classifyUpdateError, releaseUrlOf } from '../src/updater.js';
import type { UpdateState, UpdaterLike } from '../src/updater.js';

/**
 * 自动更新的状态：什么时候查、查到什么、下载到哪一步、什么时候能装。
 * electron-updater 换成一个假的：测试里手动发它的事件，看状态怎么走，以及会不会在不该装的时候装。
 */

class FakeUpdater extends EventEmitter implements UpdaterLike {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  checks = 0;
  installed: Array<[boolean | undefined, boolean | undefined]> = [];
  failNext: Error | null = null;
  async checkForUpdates(): Promise<unknown> {
    this.checks++;
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
    this.emit('checking-for-update');
    return null;
  }
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void {
    this.installed.push([isSilent, isForceRunAfter]);
  }
}

function setup(over: Partial<ConstructorParameters<typeof UpdateManager>[0]> = {}) {
  const updater = new FakeUpdater();
  const states: UpdateState[] = [];
  const m = new UpdateManager({
    updater,
    current: '0.7.0',
    releaseUrl: releaseUrlOf,
    onState: (s) => states.push(s),
    log: () => undefined,
    now: () => 1000,
    ...over,
  });
  return { m, updater, states };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('自动更新的状态', () => {
  it('开着后台下载，正常退出时也会装上已下载的更新', () => {
    const { updater } = setup();
    expect(updater.autoDownload).toBe(true);
    expect(updater.autoInstallOnAppQuit).toBe(true);
  });

  it('没有更新器（开发版、不是 Windows）时显示原因，不检查、不安装', async () => {
    const { m, states } = setup({ updater: null, disabled: 'platform' });
    expect(m.getState()).toEqual({ status: 'disabled', current: '0.7.0', disabled: 'platform' });
    await m.check();
    m.start();
    expect(m.install()).toBe(false);
    expect(states).toEqual([]);
  });

  it('发现新版本 → 下载进度 → 下载好，能装；装的时候静默安装并自动重新打开', async () => {
    const { m, updater, states } = setup();
    await m.check();
    expect(m.getState().status).toBe('checking');
    updater.emit('update-available', { version: '0.7.1' });
    expect(m.getState()).toMatchObject({ status: 'downloading', latest: '0.7.1', percent: 0, releaseUrl: 'https://github.com/Mars1314/codingBot/releases/tag/v0.7.1' });
    updater.emit('download-progress', { percent: 41.6 });
    updater.emit('download-progress', { percent: 41.9 }); // 取整后一样，不再推送
    expect(m.getState().percent).toBe(42);
    expect(m.canInstall()).toBe(false);
    expect(m.install()).toBe(false);
    updater.emit('update-downloaded', { version: '0.7.1' });
    expect(m.getState()).toMatchObject({ status: 'ready', latest: '0.7.1', percent: 100, checkedAt: 1000 });
    expect(states.map((s) => s.status)).toEqual(['checking', 'downloading', 'downloading', 'ready']);
    expect(m.install()).toBe(true);
    expect(updater.installed).toEqual([[true, true]]);
  });

  it('已经是最新版本：记下检查时间', async () => {
    const { m, updater } = setup();
    await m.check();
    updater.emit('update-not-available', { version: '0.7.0' });
    expect(m.getState()).toEqual({ status: 'none', current: '0.7.0', checkedAt: 1000 });
  });

  it('正在下载、已经下载好时不重复检查；下载好的更新不被之后的检查失败盖掉', async () => {
    const { m, updater } = setup();
    await m.check();
    updater.emit('update-available', { version: '0.7.1' });
    await m.check();
    expect(updater.checks).toBe(1);
    updater.emit('update-downloaded', { version: '0.7.1' });
    await m.check();
    expect(updater.checks).toBe(1);
    updater.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'));
    expect(m.getState().status).toBe('ready');
  });

  it('出错分类：网络、还没有带更新信息的版本、限流、校验、其它原样', async () => {
    expect(classifyUpdateError(new Error('net::ERR_NAME_NOT_RESOLVED')).kind).toBe('network');
    expect(classifyUpdateError(new Error('Cannot find latest.yml in the latest release artifacts')).kind).toBe('no-release');
    expect(classifyUpdateError(new Error('HttpError: 403 Forbidden "rate limit exceeded"')).kind).toBe('rate-limit');
    expect(classifyUpdateError(new Error('sha512 checksum mismatch, expected x, got y')).kind).toBe('checksum');
    expect(classifyUpdateError(new Error('something odd\nstack line'))).toEqual({ kind: 'other', message: 'something odd' });

    const { m, updater } = setup();
    await m.check();
    updater.emit('error', new Error('net::ERR_CONNECTION_REFUSED'));
    expect(m.getState()).toMatchObject({ status: 'error', errorKind: 'network', checkedAt: 1000 });
    // 出错后还能再查
    await m.check();
    expect(updater.checks).toBe(2);
  });

  it('checkForUpdates 直接抛错（没发 error 事件）也不会卡在「检查中」', async () => {
    const { m, updater } = setup();
    updater.failNext = new Error('ENOTFOUND github.com');
    await m.check();
    expect(m.getState()).toMatchObject({ status: 'error', errorKind: 'network' });
    await m.check();
    expect(updater.checks).toBe(2);
  });

  it('启动后等一会儿第一次检查，之后按间隔检查；停掉以后不再检查', async () => {
    const { m, updater } = setup({ firstCheckMs: 30_000, intervalMs: 60_000 });
    m.start();
    m.start(); // 重复调用不会多开计时器
    await vi.advanceTimersByTimeAsync(29_000);
    expect(updater.checks).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(updater.checks).toBe(1);
    updater.emit('update-not-available', {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(updater.checks).toBe(2);
    m.stop();
    updater.emit('update-not-available', {});
    await vi.advanceTimersByTimeAsync(120_000);
    expect(updater.checks).toBe(2);
  });
});
