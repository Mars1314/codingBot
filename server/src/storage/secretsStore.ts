import { promises as fs } from 'node:fs';
import { paths } from '../paths.js';
import { readJson, withLock, writeJsonAtomic } from './jsonFile.js';

const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;

export class SecretsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretsError';
  }
}

/** 形如 `sk-…1234`；长度不足 8 时只返回 `****`。 */
export function maskKey(key: string): string {
  if (key.length < 8) return '****';
  return `${key.slice(0, 3)}…${key.slice(-4)}`;
}

export function validateProviderId(id: unknown): string {
  if (typeof id !== 'string' || !PROVIDER_ID_RE.test(id)) throw new SecretsError('provider id 不合法');
  return id;
}

export function validateKey(key: unknown): string {
  if (typeof key !== 'string') throw new SecretsError('密钥必须是字符串');
  const k = key.trim();
  if (k === '') throw new SecretsError('密钥不能为空');
  if (k.length > 500) throw new SecretsError('密钥太长');
  if (/\s/.test(k)) throw new SecretsError('密钥里不能包含空白字符');
  return k;
}

/**
 * 第一期：明文存在用户目录下的 secrets.json。
 * 公开方法里只有 `all()` 返回完整 key，且只给引擎内部使用，不得经 HTTP 返回。
 */
export class SecretsStore {
  async all(): Promise<Record<string, string>> {
    return readJson<Record<string, string>>(paths.secretsFile(), {});
  }

  async get(providerId: string): Promise<string | null> {
    return (await this.all())[providerId] ?? null;
  }

  async set(providerId: string, key: unknown): Promise<void> {
    const id = validateProviderId(providerId);
    const k = validateKey(key);
    await withLock(paths.secretsFile(), async () => {
      const cur = await this.all();
      cur[id] = k;
      await writeJsonAtomic(paths.secretsFile(), cur);
      await fs.chmod(paths.secretsFile(), 0o600).catch(() => undefined);
    });
  }

  async delete(providerId: string): Promise<boolean> {
    const id = validateProviderId(providerId);
    return withLock(paths.secretsFile(), async () => {
      const cur = await this.all();
      if (!(id in cur)) return false;
      delete cur[id];
      await writeJsonAtomic(paths.secretsFile(), cur);
      return true;
    });
  }

  /** 只含掩码，可以安全返回给前端。 */
  async listMasked(): Promise<Record<string, string>> {
    const all = await this.all();
    return Object.fromEntries(Object.entries(all).map(([id, k]) => [id, maskKey(k)]));
  }
}
