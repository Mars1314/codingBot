import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyError, describeError } from '../src/engine/resilience.js';
import {
  TOOL_IMAGE_PLACEHOLDER,
  ToolImageStore,
  isToolImageUnsupportedError,
  sawToolImageRejection,
  stripToolResultImages,
} from '../src/engine/toolImageCompat.js';

/**
 * 本机真实任务里出现过：中转站网关不接受工具结果里的图片（read 读图、browser 截图都会带图），
 * 报 400 后整张工单直接失败。这里钉住：认得这种错误、学会之后把图片换成文字、并且这种 400 可以重试。
 */
const REAL = '400 {"error":{"message":"Images in tool results are not supported by this gateway. (request id: 202612030413129286122009svtayA9)","type":"invalid_request_error"}}';

describe('认出「网关不接受工具结果里的图片」', () => {
  it('真实报错能认出来，别的 400 不算', () => {
    expect(isToolImageUnsupportedError(REAL)).toBe(true);
    expect(isToolImageUnsupportedError('400 {"error":{"message":"messages: text content blocks must be non-empty"}}')).toBe(false);
    expect(isToolImageUnsupportedError('image too large')).toBe(false);
    expect(isToolImageUnsupportedError(undefined)).toBe(false);
  });

  it('这种 400 按有限重试处理（学会之后同一会话接着做），其它 400 仍然不重试', () => {
    expect(classifyError(REAL)).toBe('limited');
    expect(classifyError('400 {"error":{"message":"bad request"}}')).toBe('permanent');
    expect(describeError(REAL)).toContain('图片');
  });
});

describe('把工具结果里的图片换成文字', () => {
  it('只动工具结果里的图片，文字保留，用户消息里的图片不动', () => {
    const msgs = [
      { role: 'user', content: [{ type: 'image', data: 'AAA', mimeType: 'image/png' }] },
      { role: 'toolResult', toolName: 'browser', content: [{ type: 'text', text: '页面摘要' }, { type: 'image', data: 'BBB', mimeType: 'image/jpeg' }] },
      { role: 'toolResult', toolName: 'read', content: [{ type: 'text', text: '没有图' }] },
    ];
    const out = stripToolResultImages(msgs);
    expect(out).not.toBe(msgs);
    expect(out[0]).toBe(msgs[0]);
    expect(out[1]).toMatchObject({ role: 'toolResult', content: [{ type: 'text', text: '页面摘要' }, { type: 'text', text: TOOL_IMAGE_PLACEHOLDER }] });
    expect(out[2]).toBe(msgs[2]);
    // 原数组不被改写（pi 的会话记录里仍然留着图片，换模型时还能用）
    expect((msgs[1].content as Array<{ type: string }>).some((b) => b.type === 'image')).toBe(true);
  });

  it('没有图片时返回同一个数组，不额外改动请求', () => {
    const msgs = [{ role: 'toolResult', content: [{ type: 'text', text: 'x' }] }];
    expect(stripToolResultImages(msgs)).toBe(msgs);
  });

  it('会话里有这种失败回复时能看出来', () => {
    expect(sawToolImageRejection([{ role: 'assistant', stopReason: 'error', errorMessage: REAL }])).toBe(true);
    expect(sawToolImageRejection([{ role: 'assistant', stopReason: 'stop' }])).toBe(false);
  });

  it('学会的模型落盘，重启后仍然记得', () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'cb-toolimg-')), 'tool-images-unsupported.json');
    const a = new ToolImageStore(() => file);
    a.add('relay-wrk:deepseek-v4.1-flash');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(['relay-wrk:deepseek-v4.1-flash']);
    const b = new ToolImageStore(() => file);
    expect(b.has('relay-wrk:deepseek-v4.1-flash')).toBe(true);
    expect(b.has('relay-sup:claude-sonnet-5-5')).toBe(false);
  });
});
