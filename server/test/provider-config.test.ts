import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/app.js';
import { Services } from '../src/services.js';
import { useTempHome } from './helpers.js';

/**
 * 端到端确认：key 跟着 baseUrl 一起保存后，改 baseUrl（不重填 key）仍然带着密钥可用。
 * 这是用户明确要的「在配置供应商的地方和 baseurl 一起保存，还需要支持修改」。
 */
describe('供应商配置：key 与 baseUrl 同处保存、可修改', () => {
  it('创建时 key+baseUrl 一起保存；只改 baseUrl 时 key 仍生效', async () => {
    const home = useTempHome();
    try {
      const svc = await Services.create();
      const app = await buildApp(svc);
      await app.ready();
      try {
        const payload = {
          id: 'relay-combo',
          name: '组合保存的中转站',
          baseUrl: 'https://one.example.invalid/v1',
          api: 'openai-completions',
          models: [{ id: 'cm', name: 'CM', reasoning: false, contextWindow: 128000, maxTokens: 8192, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
          apiKey: 'sk-combo-key-1234567890',
        };
        expect((await app.inject({ method: 'POST', url: '/api/custom-providers', payload })).statusCode).toBe(201);

        // 密钥真的进了运行时：listModels 会报告 hasAuth
        const m1 = svc.models.listModels('relay-combo');
        expect(m1).toHaveLength(1);
        expect(m1[0].hasAuth).toBe(true);

        // 只改 baseUrl，不带 apiKey
        await app.inject({ method: 'POST', url: '/api/custom-providers', payload: { ...payload, baseUrl: 'https://two.example.invalid/v1', apiKey: undefined } });
        const s = JSON.parse((await app.inject({ method: 'GET', url: '/api/settings' })).payload) as { customProviders: Array<{ id: string; baseUrl: string }> };
        expect(s.customProviders.find((x) => x.id === 'relay-combo')!.baseUrl).toBe('https://two.example.invalid/v1');
        // 改完 baseUrl 后，密钥仍然在运行时里有效
        expect(svc.models.listModels('relay-combo')[0].hasAuth).toBe(true);

        // 换一个新 key 也能生效
        await app.inject({ method: 'POST', url: '/api/custom-providers', payload: { ...payload, apiKey: 'sk-combo-key-NEW-999999' } });
        expect(svc.models.listModels('relay-combo')[0].hasAuth).toBe(true);
        // 页面只能看到掩码
        const provs = JSON.parse((await app.inject({ method: 'GET', url: '/api/providers' })).payload) as Array<{ id: string; keyMask: string | null }>;
        expect(provs.find((x) => x.id === 'relay-combo')!.keyMask).toBe('sk-…9999');
      } finally {
        await app.close();
        await svc.shutdown();
      }
    } finally {
      home.cleanup();
    }
  }, 30000);
});
