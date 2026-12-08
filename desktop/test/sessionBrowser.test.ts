// 会话浏览器里与 Electron 无关的纯函数：分区命名和网址校验。
// 这里钉死「每个会话一个独立分区、不同会话绝不共用」以及「只允许 http/https」两条底线。
import { describe, expect, it } from 'vitest';
import { normalizeAddressInput, normalizeHttpUrl, partitionName } from '../src/sessionBrowser';

describe('partitionName', () => {
  it('每个会话一个独立分区，两个会话不会共用同一份 Cookie', () => {
    const a = partitionName('t_abc123');
    const b = partitionName('t_def456');
    expect(a).toBe('persist:codingbot-browser-t_abc123');
    expect(b).not.toBe(a);
  });

  it('同一会话每次得到同一个分区（重启后登录态还在）', () => {
    expect(partitionName('t_same')).toBe(partitionName('t_same'));
  });

  it('去掉不安全字符，不能借 id 注入别的分区路径', () => {
    expect(partitionName('t_../x y')).toBe('persist:codingbot-browser-t_xy');
    expect(() => partitionName('../')).toThrow();
    expect(() => partitionName('')).toThrow();
  });
});

describe('normalizeHttpUrl', () => {
  it('接受 http 和 https', () => {
    expect(normalizeHttpUrl('http://127.0.0.1:5173')).toBe('http://127.0.0.1:5173/');
    expect(normalizeHttpUrl(' https://example.com/a?b=1 ')).toBe('https://example.com/a?b=1');
  });

  it('拒绝 file: / javascript: / 空值，避免把本地文件带进浏览器', () => {
    expect(() => normalizeHttpUrl('file:///C:/Windows/win.ini')).toThrow();
    expect(() => normalizeHttpUrl('javascript:alert(1)')).toThrow();
    expect(() => normalizeHttpUrl('')).toThrow();
    expect(() => normalizeHttpUrl('example.com')).toThrow();
  });
});

describe('normalizeAddressInput', () => {
  it('地址栏输入没写协议时补 https，写了 http 就照原样', () => {
    expect(normalizeAddressInput('example.com/a')).toBe('https://example.com/a');
    expect(normalizeAddressInput(' http://localhost:3000 ')).toBe('http://localhost:3000/');
  });

  it('空值和非 http/https 协议一律拒绝', () => {
    expect(() => normalizeAddressInput('   ')).toThrow();
    expect(() => normalizeAddressInput('javascript:alert(1)')).toThrow();
    expect(() => normalizeAddressInput('file:///C:/a.txt')).toThrow();
  });
});
