import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RECOVERY,
  RESUME_NUDGE,
  backoffMs,
  classifyError,
  describeError,
  limitedAdvice,
  promptWithRecovery,
  sleepAbortable,
} from '../src/engine/resilience.js';
import type { RecoveryPolicy } from '../src/engine/resilience.js';

const policy: Partial<RecoveryPolicy> = { baseMs: 3000, capMs: 60000, budgetMs: 30 * 60_000, limitedRetries: 2 };

/** 记录每次等待，不真的等 */
function recorder() {
  const waits: number[] = [];
  return {
    waits,
    sleep: async (ms: number) => {
      waits.push(ms);
    },
  };
}

describe('resilience：错误分类（S1a）', () => {
  it('分类：网络错误、429、5xx、overloaded 是暂时性', () => {
    for (const m of [
      'fetch failed',
      'read ECONNRESET',
      'getaddrinfo ENOTFOUND api.example.com',
      'socket hang up',
      'request timeout',
      'undici terminated',
      'HTTP 429 Too Many Requests',
      'rate limit exceeded',
      'HTTP 500 Internal Server Error',
      'HTTP 502 Bad Gateway',
      'HTTP 503 Service Unavailable',
      'HTTP 504 Gateway Timeout',
      'upstream overloaded',
    ]) {
      expect(classifyError(m), m).toBe('transient');
    }
  });

  it('分类：上游流式连接中断是暂时性（含上游中继常回的那串 JSON）', () => {
    for (const m of [
      '{"error":{"message":"upstream SSE stream failed","type":"upstream_error"},"type":"error"}',
      'upstream_error',
      'upstream stream interrupted',
      'stream failed',
      'stream error',
      'stream ended unexpectedly',
      'stream closed',
      'stream interrupted',
      'unexpected SSE event',
      'premature close',
      'other side closed',
      'UND_ERR_SOCKET',
    ]) {
      expect(classifyError(m), m).toBe('transient');
    }
  });

  it('分类：401、invalid api key、额度不足（包括用 429 返回的 insufficient_quota）是永久性，且排在 429 前面', () => {
    for (const m of [
      'HTTP 401 Unauthorized',
      'HTTP 403 Forbidden',
      'Error code: 401 - invalid_api_key',
      'Invalid API key provided',
      'insufficient_quota',
      'You exceeded your current quota',
      '429 insufficient_quota: 余额不足',
      'HTTP 429 quota exceeded',
      '额度不足，请充值',
      'HTTP 400 Bad Request',
      'model_not_found',
      'maximum context length exceeded',
    ]) {
      expect(classifyError(m), m).toBe('permanent');
    }
  });

  it('分类：套餐用量上限（按月 / 按天重置）是永久性，不再按 429 退避半小时；每分钟限流仍是暂时性', () => {
    // 本机真实报错（OpenCode Go），以前被当成「上游繁忙」一直重试到 30 分钟预算用完
    const real =
      '429 {"type":"error","error":{"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (monthly, resets in 16d 18h). To keep going now, turn on Use balance"}}';
    expect(classifyError(real)).toBe('permanent');
    expect(describeError(real)).toBe('额度用完或余额不足');
    expect(classifyError('429 daily usage limit exceeded')).toBe('permanent');
    expect(classifyError('429 Too Many Requests: usage limit reached for this minute')).toBe('transient');
    expect(classifyError('429 rate limit reached, retry after 3s')).toBe('transient');
  });

  it('分类：no displayable answer 是有限重试；不认识的错误按永久性', () => {
    expect(classifyError('Upstream returned no displayable answer')).toBe('limited');
    expect(classifyError('empty response from upstream')).toBe('limited');
    expect(classifyError('the provider returned an empty body')).toBe('limited');
    expect(classifyError('something nobody has seen before')).toBe('permanent');
    expect(classifyError('')).toBe('permanent');
  });

  it('describeError 给人话短句；limitedAdvice 带输出上限提示', () => {
    expect(describeError('fetch failed')).toBe('网络连接中断');
    expect(describeError('HTTP 429')).toBe('上游服务繁忙（429）');
    expect(describeError('HTTP 503')).toBe('上游服务出错（5xx）');
    expect(describeError('request timeout')).toBe('请求超时');
    expect(describeError('Upstream returned no displayable answer')).toBe('模型没有给出可显示的回答');
    expect(describeError('invalid_api_key')).toBe('密钥无效或没有权限');
    expect(describeError('{"error":{"message":"upstream SSE stream failed","type":"upstream_error"},"type":"error"}')).toBe(
      '上游流式连接中断',
    );
    expect(describeError('premature close')).toBe('上游流式连接中断');
    expect(describeError('other side closed')).toBe('上游流式连接中断');
    expect(describeError('weird')).toBe('其它错误');
    expect(limitedAdvice()).toContain('最大输出');
    expect(RESUME_NUDGE).toContain('不要重复已经做完的步骤');
  });
});

describe('resilience：退避与等待（S1a）', () => {
  it('退避：3、6、12、24、48、60、60 秒，不超过上限', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => backoffMs(DEFAULT_RECOVERY, n))).toEqual([3000, 6000, 12000, 24000, 48000, 60000, 60000]);
    expect(backoffMs(DEFAULT_RECOVERY, 0)).toBe(3000);
  });

  it('等待期间 signal 中止：sleepAbortable 立即 resolve', async () => {
    const ac = new AbortController();
    const t0 = Date.now();
    const p = sleepAbortable(5000, ac.signal);
    ac.abort();
    await p;
    expect(Date.now() - t0).toBeLessThan(500);
    // 已经中止的 signal 直接返回
    await sleepAbortable(5000, ac.signal);
  });
});

describe('resilience：promptWithRecovery（S1a）', () => {
  it('第一次就成功：不调用任何回调，attempts 为 0', async () => {
    const calls: string[] = [];
    const error: string | null = null;
    const r = await promptWithRecovery({
      prompt: async () => {
        calls.push('prompt');
      },
      resume: async () => {
        calls.push('resume');
      },
      lastError: () => error,
      ...recorder(),
      onWait: () => calls.push('wait'),
      onRecovered: () => calls.push('recovered'),
      onGiveUp: () => calls.push('giveup'),
      policy,
    });
    expect(r).toEqual({ error: null, attempts: 0, cls: null });
    expect(calls).toEqual(['prompt']);
  });

  it('暂时性错误：等待后恢复，onWait 被调用且 retryAt 正确，最后 onRecovered', async () => {
    const rec = recorder();
    const waits: Array<{ attempt: number; delayMs: number; retryAt: number; reason: string }> = [];
    let n = 0;
    const r = await promptWithRecovery({
      prompt: async () => {
        n++;
      },
      resume: async () => {
        n++;
      },
      lastError: () => (n < 3 ? 'fetch failed' : null),
      sleep: rec.sleep,
      now: () => 1_000_000,
      onWait: (i) => waits.push(i),
      onRecovered: () => undefined,
      policy,
    });
    expect(r).toEqual({ error: null, attempts: 2, cls: null });
    expect(rec.waits).toEqual([3000, 6000]);
    expect(waits.map((w) => w.attempt)).toEqual([1, 2]);
    expect(waits.map((w) => w.retryAt)).toEqual([1_003_000, 1_006_000]);
    expect(waits[0].reason).toBe('网络连接中断');
  });

  it('永久性错误：不等待，直接返回错误', async () => {
    const rec = recorder();
    let gaveUp = 0;
    const r = await promptWithRecovery({
      prompt: async () => undefined,
      resume: async () => undefined,
      lastError: () => 'HTTP 401 Unauthorized',
      sleep: rec.sleep,
      onGiveUp: () => gaveUp++,
      policy,
    });
    expect(r).toEqual({ error: 'HTTP 401 Unauthorized', attempts: 0, cls: 'permanent' });
    expect(rec.waits).toEqual([]);
    expect(gaveUp).toBe(0); // 一次都没重试过，不算"放弃"
  });

  it('有限重试：最多再试 2 次，之后 onGiveUp，返回的错误原样保留', async () => {
    const rec = recorder();
    let prompts = 0;
    const gaveUp: Array<{ attempts: number; cls: string }> = [];
    const err = 'Upstream returned no displayable answer';
    const r = await promptWithRecovery({
      prompt: async () => {
        prompts += 1;
      },
      resume: async () => {
        prompts += 1;
      },
      lastError: () => err,
      sleep: rec.sleep,
      onGiveUp: (i) => gaveUp.push({ attempts: i.attempts, cls: i.cls }),
      policy,
    });
    expect(prompts).toBe(3); // 首次 + 2 次重试
    expect(r.error).toBe(err);
    expect(r.cls).toBe('limited');
    expect(gaveUp).toEqual([{ attempts: 2, cls: 'limited' }]);
  });

  it('预算用完：连续失败累计等待超过上限后放弃', async () => {
    const rec = recorder();
    let waits = 0;
    const r = await promptWithRecovery({
      prompt: async () => undefined,
      resume: async () => undefined,
      lastError: () => 'fetch failed',
      sleep: rec.sleep,
      onWait: () => waits++,
      policy: { baseMs: 1000, capMs: 1000, budgetMs: 3500, limitedRetries: 2 },
    });
    expect(r.cls).toBe('transient');
    expect(waits).toBe(3); // 1000 + 1000 + 1000 = 3000，再加就超 3500
    expect(rec.waits).toEqual([1000, 1000, 1000]);
  });

  it('有进展就重新计时：恢复后又往前做了几步再失败，等待从第 1 次开始', async () => {
    const rec = recorder();
    const attempts: number[] = [];
    // 每次调用结束后，「进展计数」变成这些值：前两次失败之间推进了一截，所以第二次失败
    // 应该重新从第 1 次开始等，而不是接着翻倍。
    const progressAfter = [0, 5, 5, 5];
    const errors = ['fetch failed', 'fetch failed', 'fetch failed', null];
    let step = 0;
    let i = -1;
    const r = await promptWithRecovery({
      prompt: async () => {
        i++;
        step = progressAfter[i];
      },
      resume: async () => {
        i++;
        step = progressAfter[i];
      },
      lastError: () => {
        const v = errors[i];
        return v === undefined ? null : v;
      },
      progress: () => step,
      sleep: rec.sleep,
      onWait: (w) => attempts.push(w.attempt),
      policy: { baseMs: 3000, capMs: 60000, budgetMs: 60_000, limitedRetries: 2 },
    });
    expect(r.error).toBeNull();
    // 第 1 次失败：无进展 → 第 1 次等待；第 2 次失败但推进了 → 重新从第 1 次等待；
    // 第 3 次失败且无新进展 → 第 2 次等待（翻倍）
    expect(attempts).toEqual([1, 1, 2]);
    expect(rec.waits).toEqual([3000, 3000, 6000]);
  });

  it('等待期间 signal 中止：立即返回，不再调用 resume', async () => {
    const ac = new AbortController();
    let resumeCalls = 0;
    const r = await promptWithRecovery({
      prompt: async () => undefined,
      resume: async () => {
        resumeCalls++;
      },
      lastError: () => 'fetch failed',
      signal: ac.signal,
      sleep: async () => {
        ac.abort(); // 模拟用户在等待中点中止
      },
      policy,
    });
    expect(r.cls).toBeNull();
    expect(r.error).toBe('fetch failed');
    expect(resumeCalls).toBe(0);
  });

  it('prompt 抛出异常也按错误处理', async () => {
    const rec = recorder();
    let calls = 0;
    const r = await promptWithRecovery({
      prompt: async () => {
        calls++;
        if (calls === 1) throw new Error('fetch failed');
      },
      resume: async () => {
        calls++;
      },
      lastError: () => (calls < 2 ? 'fetch failed' : null),
      sleep: rec.sleep,
      policy,
    });
    expect(r.error).toBeNull();
    expect(calls).toBe(2);
    expect(rec.waits).toEqual([3000]);
  });
});
