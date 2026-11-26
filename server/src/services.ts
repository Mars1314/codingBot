import { EventHub } from './engine/eventHub.js';
import { ModelService } from './engine/modelService.js';
import { Scheduler } from './engine/scheduler.js';
import { TaskManager } from './engine/taskManager.js';
import { SecretsStore } from './storage/secretsStore.js';
import { SettingsStore } from './storage/settingsStore.js';
import { TaskStore } from './storage/taskStore.js';
import type { ProviderInfo, Settings } from './types.js';

/** 把存储、模型运行时、任务管理器装配在一起。 */
export class Services {
  readonly settingsStore = new SettingsStore();
  readonly secrets = new SecretsStore();
  readonly store = new TaskStore();
  readonly hub = new EventHub();
  settings!: Settings;
  models!: ModelService;
  scheduler!: Scheduler;
  manager!: TaskManager;

  static async create(): Promise<Services> {
    const s = new Services();
    s.models = await ModelService.create();
    s.settings = await s.settingsStore.load({ reservedProviderIds: s.models.builtinProviderIds() });
    await s.models.apply(s.settings, await s.secrets.all());
    s.scheduler = new Scheduler(() => s.settings.maxConcurrentTasks);
    s.manager = new TaskManager({ store: s.store, models: s.models, scheduler: s.scheduler, hub: s.hub, getSettings: () => s.settings });
    await s.manager.init();
    return s;
  }

  async saveSettings(input: unknown): Promise<Settings> {
    const saved = await this.settingsStore.save(input, { reservedProviderIds: this.models.builtinProviderIds() });
    this.settings = saved;
    await this.models.apply(saved, await this.secrets.all());
    this.scheduler.refresh();
    return saved;
  }

  async setKey(providerId: string, key: unknown): Promise<void> {
    await this.secrets.set(providerId, key);
    await this.models.apply(this.settings, await this.secrets.all());
  }

  async deleteKey(providerId: string): Promise<boolean> {
    const had = await this.secrets.delete(providerId);
    await this.models.apply(this.settings, await this.secrets.all());
    return had;
  }

  async listProviders(): Promise<ProviderInfo[]> {
    const masked = await this.secrets.listMasked();
    return this.models.listProviders().map((p) => ({
      id: p.id,
      name: p.name,
      custom: p.custom,
      hasKey: p.id in masked,
      keyMask: masked[p.id] ?? null,
    }));
  }

  async shutdown(): Promise<void> {
    await this.manager.shutdown();
  }
}
