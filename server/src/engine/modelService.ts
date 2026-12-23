import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { paths } from '../paths.js';
import type { ModelInfo, ModelRef, Settings } from '../types.js';

import { tr } from '../i18n.js';
type PiModel = NonNullable<ReturnType<ModelRuntime['getModel']>>;

/** 模型声明的输入类型；SDK 里没有或为空时按只能输入文字。 */
function modelInputOf(m: PiModel): ('text' | 'image')[] {
  const raw = (m as { input?: readonly ('text' | 'image')[] }).input;
  const list = Array.isArray(raw) ? raw.filter((v): v is 'text' | 'image' => v === 'text' || v === 'image') : [];
  const uniq = [...new Set(list)];
  return uniq.length > 0 ? uniq : ['text'];
}

export class ModelService {
  private keyed = new Set<string>();
  private custom = new Set<string>();
  private builtinIds: Set<string>;

  private constructor(readonly runtime: ModelRuntime) {
    this.builtinIds = new Set(runtime.getProviders().map((p) => p.id));
  }

  static async create(): Promise<ModelService> {
    const dir = paths.piAgentDir();
    mkdirSync(dir, { recursive: true });
    const runtime = await ModelRuntime.create({ authPath: path.join(dir, 'auth.json'), modelsPath: path.join(dir, 'models.json') });
    return new ModelService(runtime);
  }

  /** 内置 provider 的 id（创建时的快照，自定义 provider 不在其中） */
  builtinProviderIds(): ReadonlySet<string> {
    return this.builtinIds;
  }

  /** 把自定义 provider 和密钥应用到运行时。启动时、保存设置后、改密钥后都要调用。 */
  async apply(settings: Settings, secrets: Record<string, string>): Promise<void> {
    const wanted = new Set(settings.customProviders.map((p) => p.id));
    for (const id of this.custom) {
      if (!wanted.has(id)) {
        try {
          this.runtime.unregisterProvider(id);
        } catch {
          /* 已不存在 */
        }
        this.custom.delete(id);
      }
    }
    for (const p of settings.customProviders) {
      try {
        this.runtime.unregisterProvider(p.id);
      } catch {
        /* 首次注册 */
      }
      this.runtime.registerProvider(p.id, {
        name: p.name,
        baseUrl: p.baseUrl,
        api: p.api,
        models: p.models.map((m) => ({
          id: m.id,
          name: m.name,
          reasoning: m.reasoning,
          input: (m.input ?? ['text']) as ('text' | 'image')[],
          cost: { ...m.cost },
          contextWindow: m.contextWindow,
          maxTokens: m.maxTokens,
          ...(m.compat ? { compat: m.compat } : {}),
        })),
      } as Parameters<ModelRuntime['registerProvider']>[1]);
      this.custom.add(p.id);
    }
    // 先注册 provider，再设置密钥（重新注册会丢掉旧的运行时密钥）
    for (const [id, key] of Object.entries(secrets)) {
      try {
        await this.runtime.setRuntimeApiKey(id, key);
      } catch {
        /* provider 已不存在（例如自定义 provider 被删），忽略 */
      }
    }
    for (const id of this.keyed) {
      if (!(id in secrets)) {
        try {
          await this.runtime.removeRuntimeApiKey(id);
        } catch {
          /* ignore */
        }
      }
    }
    this.keyed = new Set(Object.keys(secrets));
  }

  isCustom(providerId: string): boolean {
    return this.custom.has(providerId);
  }

  listProviders(): Array<{ id: string; name: string; custom: boolean }> {
    return this.runtime.getProviders().map((p) => ({ id: p.id, name: p.name ?? p.id, custom: this.custom.has(p.id) }));
  }

  listModels(providerFilter?: string): ModelInfo[] {
    /**
     * 只列「用户自己配的」：用户在本应用里填了密钥的供应商 + 用户自己加的自定义供应商。
     *
     * 为什么不用 runtime.hasConfiguredAuth：它把环境变量、订阅登录这些也算「配好了」，
     * 于是 Anthropic 那种内置大目录（一家十几条型号）会整本铺在下拉里——用户根本用不到，
     * 只让人觉得眼花。用户原话：「只展示用户自己配的吧，不然太多了」。
     *
     * 兜底：如果按这个口径一条都不剩（比如用户是靠环境变量在用），那就退回「能用的都列」，
     * 免得把下拉搞成空的、反而选不了模型。
     */
    const usable: ModelInfo[] = [];
    const mine: ModelInfo[] = [];
    for (const p of this.runtime.getProviders()) {
      if (providerFilter && p.id !== providerFilter) continue;
      const hasAuth = this.runtime.hasConfiguredAuth(p.id);
      const userConfigured = this.custom.has(p.id) || this.keyed.has(p.id);
      // 自己加的供应商即使还没填密钥也照列（那是用户主动建的，得能看见、能去配）；
      // 内置供应商只有「用户在本应用里配过密钥」才算自己的。
      if (!userConfigured && !hasAuth) continue;
      for (const m of this.runtime.getModels(p.id)) {
        const row: ModelInfo = {
          provider: p.id,
          providerName: p.name ?? p.id,
          id: m.id,
          name: m.name,
          reasoning: !!m.reasoning,
          thinkingLevels: getSupportedThinkingLevels(m) as string[],
          cost: { input: m.cost.input, output: m.cost.output, cacheRead: m.cost.cacheRead, cacheWrite: m.cost.cacheWrite },
          hasAuth,
          input: modelInputOf(m),
        };
        usable.push(row);
        if (userConfigured) mine.push(row);
      }
    }
    return mine.length > 0 ? mine : usable;
  }

  getModel(ref: Pick<ModelRef, 'provider' | 'modelId'>): PiModel | undefined {
    return this.runtime.getModel(ref.provider, ref.modelId);
  }

  /** 这个模型能不能看图。S3 用它决定图片能不能发给主模型。 */
  modelAcceptsImages(ref: Pick<ModelRef, 'provider' | 'modelId'>): boolean {
    const model = this.getModel(ref);
    if (!model) return false;
    return modelInputOf(model).includes('image');
  }

  /** 模型存在且有密钥才返回，否则抛带中文原因的错误。 */
  getUsableModel(ref: ModelRef, label: string): PiModel {
    const model = this.getModel(ref);
    if (!model) throw new Error(tr('{label}：找不到模型 {provider}/{modelId}', { label, provider: ref.provider, modelId: ref.modelId }));
    if (!this.runtime.hasConfiguredAuth(ref.provider)) throw new Error(tr('{label}：{provider} 还没有配置密钥', { label, provider: ref.provider }));
    return model;
  }
}
