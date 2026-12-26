import { promises as fs } from 'node:fs';
import path from 'node:path';
import { EventHub } from './engine/eventHub.js';
import { applySettingsLang } from './i18n.js';
import { projectGitInfo } from './engine/gitOps.js';
import { ModelService } from './engine/modelService.js';
import { applyProxy, resolveProxy, restoreProxyPassword } from './engine/network.js';
import type { ResolvedProxy } from './engine/network.js';
import { Scheduler } from './engine/scheduler.js';
import { WorkerPool } from './engine/workerPool.js';
import { TaskManager } from './engine/taskManager.js';
import { JobEngine } from './engine/proactive.js';
import { JobStore } from './storage/jobStore.js';
import { MemoryStore } from './storage/memoryStore.js';
import { AttachmentStore } from './storage/attachmentStore.js';
import { ProjectStore, projectKey } from './storage/projectStore.js';
import { SecretsStore } from './storage/secretsStore.js';
import { SettingsStore } from './storage/settingsStore.js';
import { TaskStore } from './storage/taskStore.js';
import type { PermissionMode, ProjectInfo, ProviderInfo, Settings, TaskMode } from './types.js';

/** 把存储、模型运行时、任务管理器装配在一起。 */
export class Services {
  readonly settingsStore = new SettingsStore();
  readonly secrets = new SecretsStore();
  readonly store = new TaskStore();
  readonly projects = new ProjectStore();
  readonly memory = new MemoryStore();
  readonly attachments = new AttachmentStore();
  readonly hub = new EventHub();
  settings!: Settings;
  models!: ModelService;
  scheduler!: Scheduler;
  workerPool!: WorkerPool;
  manager!: TaskManager;
  /** 定时任务和主动帮忙 */
  jobs!: JobEngine;

  static async create(opts: { timers?: boolean } = {}): Promise<Services> {
    const s = new Services();
    s.models = await ModelService.create();
    s.settings = await s.settingsStore.load({ reservedProviderIds: s.models.builtinProviderIds() });
    // 程序生成、显示在界面上的文字按界面语言出（见 i18n.ts）
    applySettingsLang(s.settings.language);
    await s.models.apply(s.settings, await s.secrets.all());
    s.scheduler = new Scheduler(() => s.settings.maxConcurrentTasks);
    s.workerPool = new WorkerPool(() => s.settings);
    s.manager = new TaskManager({
      store: s.store,
      models: s.models,
      scheduler: s.scheduler,
      workerPool: s.workerPool,
      hub: s.hub,
      memory: s.memory,
      attachments: s.attachments,
      projects: s.projects,
      getSettings: () => s.settings,
    });
    await s.manager.init();
    s.jobs = new JobEngine({ manager: s.manager, models: s.models, getSettings: () => s.settings, store: new JobStore(), ...(opts.timers === false ? { timers: false } : {}) });
    await s.jobs.init();
    // 暂存目录里超过 24 小时没被领走的附件清掉：启动时一次，之后每小时一次
    await s.attachments.cleanupStaging().catch(() => 0);
    const timer = setInterval(() => void s.attachments.cleanupStaging().catch(() => 0), 60 * 60 * 1000);
    timer.unref();
    return s;
  }

  async saveSettings(input: unknown): Promise<Settings> {
    const prevProxy = JSON.stringify(this.settings?.proxy ?? null);
    const prevComputer = this.settings?.computerUse?.enabled === true;
    const saved = await this.settingsStore.save(restoreProxyPassword(input, this.settings), {
      reservedProviderIds: this.models.builtinProviderIds(),
      current: this.settings,
    });
    this.settings = saved;
    applySettingsLang(saved.language);
    await this.models.apply(saved, await this.secrets.all());
    this.scheduler.refresh();
    this.workerPool.refresh();
    if (this.networkManaged && JSON.stringify(saved.proxy ?? null) !== prevProxy) await this.applyNetwork();
    // 操控电脑开关变了：各任务下一轮重建会话，工具列表跟着变
    if ((saved.computerUse?.enabled === true) !== prevComputer) this.manager?.toolsChanged();
    return saved;
  }

  /** 当前模型请求走的网络（null 表示没接管全局网络，例如测试里） */
  network: ResolvedProxy | null = null;
  private networkManaged = false;

  /**
   * 接管全局网络：按设置把模型请求设成直连或走代理。只在真正启动服务时调用；
   * 测试里不调，避免把 vitest 进程的全局 fetch 换掉。
   */
  async manageNetwork(): Promise<ResolvedProxy> {
    this.networkManaged = true;
    return this.applyNetwork();
  }

  private async applyNetwork(): Promise<ResolvedProxy> {
    const r = await resolveProxy(this.settings.proxy);
    applyProxy(r);
    this.network = r;
    return r;
  }

  /** 记住用户最后一次选的权限模式，作为新任务的默认值 */
  async rememberPermissionMode(mode: PermissionMode): Promise<void> {
    if (this.settings.permissionMode !== mode) await this.saveSettings({ ...this.settings, permissionMode: mode });
  }

  /** 记住用户最后一次选的干活模式（带队 / 单干），作为新任务的默认值 */
  async rememberMode(mode: TaskMode): Promise<void> {
    if (this.settings.mode !== mode) await this.saveSettings({ ...this.settings, mode });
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

  /** 最近使用的项目 + 所有任务涉及的项目，按最近活动排序 */
  async listProjects(): Promise<ProjectInfo[]> {
    const tasks = this.manager.list();
    const byKey = new Map<string, { path: string; taskCount: number; lastActivity: number; order: number }>();
    const recent = await this.projects.list();
    const checks = await this.projects.checks();
    recent.forEach((p, i) => byKey.set(projectKey(p), { path: p, taskCount: 0, lastActivity: 0, order: i }));
    for (const t of tasks) {
      const k = projectKey(t.projectPath);
      const cur = byKey.get(k) ?? { path: path.resolve(t.projectPath), taskCount: 0, lastActivity: 0, order: Number.MAX_SAFE_INTEGER };
      cur.taskCount++;
      cur.lastActivity = Math.max(cur.lastActivity, t.updatedAt);
      byKey.set(k, cur);
    }
    const out: ProjectInfo[] = [];
    for (const v of byKey.values()) {
      const exists = !!(await fs.stat(v.path).catch(() => null))?.isDirectory();
      const git = exists ? await projectGitInfo(v.path).catch(() => ({ isGit: false, branch: null })) : { isGit: false, branch: null };
      out.push({
        path: v.path,
        name: path.basename(v.path) || v.path,
        exists,
        isGit: git.isGit,
        branch: git.branch,
        taskCount: v.taskCount,
        lastActivity: v.lastActivity,
        checkCommand: checks[projectKey(v.path)] ?? null,
      });
    }
    const order = new Map([...byKey.values()].map((v) => [projectKey(v.path), v.order]));
    return out.sort((a, b) => b.lastActivity - a.lastActivity || (order.get(projectKey(a.path)) ?? 0) - (order.get(projectKey(b.path)) ?? 0));
  }

  async shutdown(): Promise<void> {
    this.jobs?.stop();
    await this.manager.shutdown();
  }
}
