import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isAllowedOpenPath, isExternalHttpUrl, isTrustedSender } from '../src/security';

const staticDir = path.resolve('C:/app/static');

describe('isTrustedSender', () => {
  it('只信任本机后端的端口和应用自带的静态页', () => {
    expect(isTrustedSender('http://127.0.0.1:41234/', { port: 41234, staticDir })).toBe(true);
    expect(isTrustedSender('http://127.0.0.1:41234/#/task/t_abc', { port: 41234, staticDir })).toBe(true);
    expect(isTrustedSender(pathToFileURL(path.join(staticDir, 'error.html')).href + '?msg=x', { port: null, staticDir })).toBe(true);
  });
  it('拒绝其它来源', () => {
    expect(isTrustedSender('http://127.0.0.1:41235/', { port: 41234, staticDir })).toBe(false); // 端口不同
    expect(isTrustedSender('http://localhost:41234/', { port: 41234, staticDir })).toBe(false);
    expect(isTrustedSender('http://evil@127.0.0.1:41234/', { port: 41234, staticDir })).toBe(false);
    expect(isTrustedSender('https://evil.example.com/', { port: 41234, staticDir })).toBe(false);
    expect(isTrustedSender('http://127.0.0.1:41234/', { port: null, staticDir })).toBe(false); // 服务没起来
    expect(isTrustedSender(pathToFileURL('C:/Windows/evil.html').href, { port: 41234, staticDir })).toBe(false);
    expect(isTrustedSender(pathToFileURL('C:/app/static-evil/x.html').href, { port: 41234, staticDir })).toBe(false); // 前缀相似
    expect(isTrustedSender('javascript:alert(1)', { port: 41234, staticDir })).toBe(false);
    expect(isTrustedSender(undefined, { port: 41234, staticDir })).toBe(false);
    expect(isTrustedSender('not a url', { port: 41234, staticDir })).toBe(false);
  });
});

describe('isExternalHttpUrl', () => {
  it('只放行 http/https', () => {
    expect(isExternalHttpUrl('https://github.com')).toBe(true);
    expect(isExternalHttpUrl('http://example.com/a')).toBe(true);
    expect(isExternalHttpUrl('file:///C:/Windows/system32/cmd.exe')).toBe(false);
    expect(isExternalHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isExternalHttpUrl('ms-settings:privacy')).toBe(false);
    expect(isExternalHttpUrl('')).toBe(false);
  });
});

describe('isAllowedOpenPath', () => {
  const allowed = ['D:\\code\\proj', 'C:\\Users\\me\\.codingbot\\worktrees\\t_abc'];
  it('Windows 下忽略大小写和结尾斜杠', () => {
    expect(isAllowedOpenPath('d:\\Code\\PROJ\\', allowed, 'win32')).toBe(true);
    expect(isAllowedOpenPath('D:/code/proj', allowed, 'win32')).toBe(true);
  });
  it('其它路径、子目录、上级目录、非字符串都拒绝', () => {
    expect(isAllowedOpenPath('D:\\code', allowed, 'win32')).toBe(false);
    expect(isAllowedOpenPath('D:\\code\\proj\\sub', allowed, 'win32')).toBe(false);
    expect(isAllowedOpenPath('D:\\code\\proj\\..\\other', allowed, 'win32')).toBe(false);
    expect(isAllowedOpenPath('C:\\Windows\\System32', allowed, 'win32')).toBe(false);
    expect(isAllowedOpenPath(123, allowed, 'win32')).toBe(false);
    expect(isAllowedOpenPath('', allowed, 'win32')).toBe(false);
    expect(isAllowedOpenPath('D:\\code\\proj\0', allowed, 'win32')).toBe(false);
  });
});
