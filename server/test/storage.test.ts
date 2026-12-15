import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendLine, readJson, writeJsonAtomic } from '../src/storage/jsonFile.js';
import { DEFAULT_SETTINGS, SettingsError, SettingsStore, validateSettings } from '../src/storage/settingsStore.js';
import { SecretsError, SecretsStore, maskKey } from '../src/storage/secretsStore.js';
import { paths } from '../src/paths.js';
import { useTempHome } from './helpers.js';

let home: ReturnType<typeof useTempHome>;
beforeEach(() => {
  home = useTempHome();
});
afterEach(() => home.cleanup());

describe('jsonFile', () => {
  it('写入后读出相同；文件不存在返回默认值', async () => {
    const f = path.join(home.dir, 'a', 'x.json');
    expect(await readJson(f, { n: 0 })).toEqual({ n: 0 });
    await writeJsonAtomic(f, { n: 1, s: '中文' });
    expect(await readJson(f, null)).toEqual({ n: 1, s: '中文' });
  });

  it('序列化失败时旧文件保持不变，且不留临时文件', async () => {
    const f = path.join(home.dir, 'x.json');
    await writeJsonAtomic(f, { ok: true });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(writeJsonAtomic(f, circular)).rejects.toThrow();
    expect(await readJson(f, null)).toEqual({ ok: true });
    expect(readdirSync(home.dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('并发写同一个文件，结果始终是合法 JSON', async () => {
    const f = path.join(home.dir, 'c.json');
    await Promise.all(Array.from({ length: 20 }, (_, i) => writeJsonAtomic(f, { i })));
    const v = await readJson<{ i: number }>(f, { i: -1 });
    expect(v.i).toBeGreaterThanOrEqual(0);
    expect(readdirSync(home.dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('能读带 BOM 的文件；appendLine 逐行追加', async () => {
    const f = path.join(home.dir, 'bom.json');
    writeFileSync(f, '\ufeff{"a":1}', 'utf8');
    expect(await readJson(f, null)).toEqual({ a: 1 });
    const l = path.join(home.dir, 'e.jsonl');
    await appendLine(l, '{"n":1}');
    await appendLine(l, '{"n":2}');
    expect(readFileSync(l, 'utf8')).toBe('{"n":1}\n{"n":2}\n');
  });
});

describe('SettingsStore', () => {
  it('文件不存在时返回默认值', async () => {
    expect(await new SettingsStore().load()).toEqual(DEFAULT_SETTINGS);
  });

  it('旧配置补齐并发默认值，修改其他设置不丢失并发选择', async () => {
    writeFileSync(paths.settingsFile(), '{"maxConcurrentTasks": 8}', 'utf8');
    const store = new SettingsStore();
    expect(await store.load()).toMatchObject({ maxConcurrentTasks: 8, maxParallelWorkers: 6, maxTotalWorkers: 12 });
    const chosen = { maxConcurrentTasks: 16, maxParallelWorkers: 16, maxTotalWorkers: 64 };
    await store.save(chosen);
    await store.save({ checkCommand: 'npm test' }, { current: await store.load() });
    expect(await store.load()).toMatchObject(chosen);
    for (const maxTotalWorkers of [65, -1, 1.5, null, '1']) {
      expect(() => validateSettings({ maxTotalWorkers })).toThrow(/maxTotalWorkers 必须是 1 到 64/);
    }
    for (const maxParallelWorkers of [17, 0, 1.5, null, '1']) {
      expect(() => validateSettings({ maxParallelWorkers })).toThrow(/maxParallelWorkers 必须是 1 到 16/);
    }
  });

  it('保存后用新实例读取，内容一致（模拟重启）', async () => {
    const saved = await new SettingsStore().save({
      supervisor: { provider: 'anthropic', modelId: 'claude-opus-5-5', thinkingLevel: 'high' },
      worker: { provider: 'deepseek', modelId: 'deepseek-flash', thinkingLevel: 'off' },
      maxConcurrentTasks: 2,
      checkCommand: '  npm test  ',
    });
    expect(saved.checkCommand).toBe('npm test');
    const again = await new SettingsStore().load();
    expect(again).toEqual(saved);
    expect(existsSync(paths.settingsFile())).toBe(true);
  });

  it('非法值抛出带中文原因的错误', () => {
    expect(() => validateSettings({ maxConcurrentTasks: 0 })).toThrow(/maxConcurrentTasks 必须是 1 到 16/);
    expect(() => validateSettings({ checkTimeoutSec: 4 })).toThrow(/5 到 1800/);
    expect(() => validateSettings({ checkCommand: 5 })).toThrow(SettingsError);
    expect(() => validateSettings({ supervisor: { provider: 'a', modelId: 'b', thinkingLevel: 'ultra' } })).toThrow(/思考强度/);
    expect(validateSettings({ checkCommand: '   ' }).checkCommand).toBeNull();
  });

  const goodProvider = {
    id: 'my-relay',
    name: '中转站',
    baseUrl: 'https://example.com/v1',
    api: 'openai-completions',
    models: [{ id: 'm1', name: 'M1', reasoning: true, contextWindow: 128000, maxTokens: 8192, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, compat: { thinkingFormat: 'deepseek' } }],
  };

  it('自定义 provider：合法的通过，非法的被拒绝', () => {
    expect(validateSettings({ customProviders: [goodProvider] }).customProviders[0].models[0].compat).toEqual({ thinkingFormat: 'deepseek' });
    expect(() => validateSettings({ customProviders: [{ ...goodProvider, id: 'Bad_ID' }] })).toThrow(/id 只能包含/);
    expect(() => validateSettings({ customProviders: [{ ...goodProvider, baseUrl: 'ftp://x' }] })).toThrow(/http/);
    expect(() => validateSettings({ customProviders: [{ ...goodProvider, baseUrl: 'not a url' }] })).toThrow(/合法网址/);
    expect(() => validateSettings({ customProviders: [{ ...goodProvider, api: 'foo' }] })).toThrow(/协议/);
    expect(() => validateSettings({ customProviders: [{ ...goodProvider, models: [] }] })).toThrow(/至少要有一个模型/);
    expect(() => validateSettings({ customProviders: [goodProvider, goodProvider] })).toThrow(/重复/);
    expect(() => validateSettings({ customProviders: [{ ...goodProvider, models: [{ ...goodProvider.models[0], cost: { input: -1, output: 0 } }] }] })).toThrow(/单价/);
  });

  it('自定义 provider 不能与内置 provider 重名', () => {
    expect(() => validateSettings({ customProviders: [{ ...goodProvider, id: 'deepseek' }] }, { reservedProviderIds: new Set(['deepseek']) })).toThrow(/重名/);
  });

  it('自定义模型：input 非法（不含 text、有未知值、不是数组）被拒绝并带中文原因', () => {
    const withInput = (input: unknown) => ({ customProviders: [{ ...goodProvider, models: [{ ...goodProvider.models[0], input }] }] });
    expect(() => validateSettings(withInput(['image']))).toThrow(/只能包含 text 和 image/);
    expect(() => validateSettings(withInput(['text', 'video']))).toThrow(/只能包含 text 和 image/);
    expect(() => validateSettings(withInput('text'))).toThrow(/必须是数组/);
    expect(() => validateSettings(withInput([{}]))).toThrow(/只能包含 text 和 image/);
    // 合法：缺省/null/'text'/'text+image' 都通过，且去重
    expect(validateSettings(withInput(undefined)).customProviders[0].models[0].input).toBeUndefined();
    expect(validateSettings(withInput(null)).customProviders[0].models[0].input).toBeUndefined();
    expect(validateSettings(withInput(['text'])).customProviders[0].models[0].input).toBeUndefined();
    expect(validateSettings(withInput(['text', 'image', 'image'])).customProviders[0].models[0].input).toEqual(['text', 'image']);
  });

  it('旧的设置文件（模型没有 input 字段）能正常读取', async () => {
    const legacy = {
      customProviders: [
        {
          id: 'old-relay',
          name: '旧中转站',
          baseUrl: 'https://example.invalid/v1',
          api: 'openai-completions',
          models: [{ id: 'old-m', name: 'Old', reasoning: false, contextWindow: 32000, maxTokens: 8192, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
        },
      ],
    };
    writeFileSync(paths.settingsFile(), JSON.stringify(legacy), 'utf8');
    const loaded = await new SettingsStore().load();
    expect(loaded.customProviders[0].models[0].id).toBe('old-m');
    expect(loaded.customProviders[0].models[0].input).toBeUndefined();
  });

  it('设置文件内容被改坏时，load 报错而不是静默用默认值', async () => {
    writeFileSync(paths.settingsFile(), '{"maxConcurrentTasks": 99}', 'utf8');
    await expect(new SettingsStore().load()).rejects.toThrow(/内容不合法/);
  });
});

describe('SecretsStore', () => {
  it('mask 规则', () => {
    expect(maskKey('sk-abcdefgh1234')).toBe('sk-…1234');
    expect(maskKey('short')).toBe('****');
    expect(maskKey('12345678')).toBe('123…5678');
  });

  it('保存、读取、删除，并在新实例里保持（模拟重启）', async () => {
    const s = new SecretsStore();
    await s.set('deepseek', ' sk-abcdefgh1234 ');
    await s.set('zai', 'zai-key-9999');
    expect(await new SecretsStore().get('deepseek')).toBe('sk-abcdefgh1234');
    expect(await new SecretsStore().delete('deepseek')).toBe(true);
    expect(await new SecretsStore().delete('deepseek')).toBe(false);
    expect(await new SecretsStore().get('deepseek')).toBeNull();
    expect(await new SecretsStore().get('zai')).toBe('zai-key-9999');
  });

  it('公开的列表接口里找不到完整 key', async () => {
    const s = new SecretsStore();
    const full = 'sk-this-is-a-very-secret-key-123456';
    await s.set('deepseek', full);
    const masked = await s.listMasked();
    expect(JSON.stringify(masked)).not.toContain(full);
    expect(masked.deepseek).toBe('sk-…3456');
  });

  it('并发写入不丢更新', async () => {
    const s = new SecretsStore();
    await Promise.all(Array.from({ length: 15 }, (_, i) => s.set(`p${i}`, `key-number-${i}-abcdef`)));
    expect(Object.keys(await s.all())).toHaveLength(15);
  });

  it('拒绝非法输入', async () => {
    const s = new SecretsStore();
    await expect(s.set('../evil', 'sk-abcdefgh1234')).rejects.toThrow(SecretsError);
    await expect(s.set('ok', '')).rejects.toThrow(/不能为空/);
    await expect(s.set('ok', 'has space')).rejects.toThrow(/空白/);
    await expect(s.set('ok', 123)).rejects.toThrow(/字符串/);
  });
});
