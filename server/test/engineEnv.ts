import { fauxProvider } from '@earendil-works/pi-ai';
import { EventHub } from '../src/engine/eventHub.js';
import { ModelService } from '../src/engine/modelService.js';
import { Scheduler } from '../src/engine/scheduler.js';
import { TaskManager } from '../src/engine/taskManager.js';
import { TaskStore } from '../src/storage/taskStore.js';
import { ProjectStore } from '../src/storage/projectStore.js';
import { MemoryStore } from '../src/storage/memoryStore.js';
import { AttachmentStore } from '../src/storage/attachmentStore.js';
import { DEFAULT_SETTINGS } from '../src/storage/settingsStore.js';
import type { Settings } from '../src/types.js';
import { useTempHome } from './helpers.js';

export async function makeEnv(override: Partial<Settings> = {}) {
  const home = useTempHome();
  const models = await ModelService.create();
  const store = new TaskStore();
  const hub = new EventHub();
  const settings: Settings = { ...DEFAULT_SETTINGS, ...override };
  const scheduler = new Scheduler(() => settings.maxConcurrentTasks);
  const projects = new ProjectStore();
  const manager = new TaskManager({ store, models, scheduler, hub, memory: new MemoryStore(), attachments: new AttachmentStore(), projects, getSettings: () => settings });
  return {
    home,
    models,
    store,
    hub,
    settings,
    scheduler,
    manager,
    projects,
    /** 第二个管理器，共用磁盘数据，用来模拟应用重启 */
    restart: async () => {
      const m = new TaskManager({
        store: new TaskStore(),
        models,
        scheduler: new Scheduler(() => settings.maxConcurrentTasks),
        hub: new EventHub(),
        memory: new MemoryStore(),
        attachments: new AttachmentStore(),
        projects,
        getSettings: () => settings,
      });
      await m.init();
      return m;
    },
    cleanup: async () => {
      await manager.shutdown();
      home.cleanup();
    },
  };
}
export type Env = Awaited<ReturnType<typeof makeEnv>>;

/** 注册一个脚本化的假模型，并给它一个运行时密钥以通过鉴权检查。 */
export async function registerFaux(
  env: Env,
  provider: string,
  modelId: string,
  opts: { tokensPerSecond?: number; contextWindow?: number; reasoning?: boolean } = {},
) {
  const h = fauxProvider({
    provider,
    models: [
      {
        id: modelId,
        name: modelId,
        reasoning: opts.reasoning ?? false,
        ...(opts.contextWindow ? { contextWindow: opts.contextWindow } : {}),
      },
    ],
    ...(opts.tokensPerSecond ? { tokensPerSecond: opts.tokensPerSecond } : {}),
  });
  env.models.runtime.registerNativeProvider(h.provider);
  await env.models.runtime.setRuntimeApiKey(provider, 'faux-key-123456');
  return h;
}

export async function waitFor(cond: () => boolean | Promise<boolean>, ms = 15000, label = '条件'): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`等待超时：${label}`);
}
