import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef } from 'react';
import type { ReactNode } from 'react';
import { api, getModels, getProjects, getProviders, getSettings, getTask, getTasks, uncommittedFiles } from './api';
import { desktop } from './platform';
import { TaskSocket } from './socket';
import type {
  ApprovalDecision,
  ContextUsageInfo,
  ModelInfo,
  ModelRef,
  PermissionMode,
  ProjectInfo,
  ProviderInfo,
  Settings,
  StoredEvent,
  TaskMode,
  TaskRecord,
} from './types';

interface State {
  settings: Settings | null;
  models: ModelInfo[];
  providers: ProviderInfo[];
  projects: ProjectInfo[];
  tasks: TaskRecord[];
  currentId: string; // 'new' 表示首页
  tab: string; // 顶部标签：chat | browser …
  events: Record<string, StoredEvent[]>;
  context: Record<string, ContextUsageInfo | null>;
  settingsOpen: boolean;
  /** 首页输入卡片里选中的项目目录 */
  draftProject: string;
  toast: string | null;
  online: boolean;
}

type Action =
  | { type: 'loaded'; settings: Settings; models: ModelInfo[]; providers: ProviderInfo[]; tasks: TaskRecord[]; projects: ProjectInfo[] }
  | { type: 'tasks'; tasks: TaskRecord[] }
  | { type: 'projects'; projects: ProjectInfo[] }
  | { type: 'select'; id: string }
  | { type: 'task'; task: TaskRecord; events: StoredEvent[]; context?: ContextUsageInfo | null }
  | { type: 'taskPatch'; task: TaskRecord }
  | { type: 'event'; ev: StoredEvent }
  | { type: 'settingsOpen'; open: boolean }
  | { type: 'draftProject'; path: string }
  | { type: 'toast'; text: string | null }
  | { type: 'online'; online: boolean }
  | { type: 'tab'; tab: string }
  | { type: 'removeTask'; id: string };

const initial: State = {
  settings: null, models: [], providers: [], projects: [], tasks: [], currentId: 'new', tab: 'chat', events: {}, context: {},
  settingsOpen: false, draftProject: '', toast: null, online: false,
};

/** 事件到达时，顺手更新侧栏里的任务记录，不必等下一次轮询。 */
function patchTask(t: TaskRecord, ev: StoredEvent): TaskRecord {
  const e = ev.event;
  if (e.t === 'status') return { ...t, status: e.status };
  if (e.t === 'cost') return { ...t, cost: e.cost };
  if (e.t === 'worker_run') {
    const runs = t.workerRuns.some((r) => r.id === e.run.id) ? t.workerRuns.map((r) => (r.id === e.run.id ? e.run : r)) : [...t.workerRuns, e.run];
    return { ...t, workerRuns: runs };
  }
  if (e.t === 'merged') return { ...t, mergedAt: ev.ts, mergeCommit: e.commit };
  return t;
}

function reducer(s: State, a: Action): State {
  switch (a.type) {
    case 'loaded':
      return { ...s, settings: a.settings, models: a.models, providers: a.providers, tasks: a.tasks, projects: a.projects };
    case 'tasks':
      return { ...s, tasks: a.tasks };
    case 'projects':
      return { ...s, projects: a.projects };
    case 'select':
      return { ...s, currentId: a.id, tab: 'chat' };
    case 'tab':
      return { ...s, tab: a.tab };
    case 'task': {
      const exists = s.tasks.some((t) => t.id === a.task.id);
      return {
        ...s,
        tasks: exists ? s.tasks.map((t) => (t.id === a.task.id ? a.task : t)) : [a.task, ...s.tasks],
        events: { ...s.events, [a.task.id]: a.events },
        context: a.context === undefined ? s.context : { ...s.context, [a.task.id]: a.context },
      };
    }
    case 'taskPatch':
      return { ...s, tasks: s.tasks.map((t) => (t.id === a.task.id ? a.task : t)) };
    case 'event': {
      const list = s.events[a.ev.taskId] ?? [];
      const last = list.length ? list[list.length - 1].seq : 0;
      if (a.ev.seq <= last) return s; // 重复或乱序，丢弃
      const ctx = a.ev.event.t === 'context' ? { ...s.context, [a.ev.taskId]: a.ev.event.usage } : s.context;
      return {
        ...s,
        events: { ...s.events, [a.ev.taskId]: [...list, a.ev] },
        context: ctx,
        tasks: s.tasks.map((t) => (t.id === a.ev.taskId ? patchTask(t, a.ev) : t)),
      };
    }
    case 'settingsOpen':
      return { ...s, settingsOpen: a.open };
    case 'draftProject':
      return { ...s, draftProject: a.path };
    case 'toast':
      return { ...s, toast: a.text };
    case 'online':
      return { ...s, online: a.online };
    case 'removeTask': {
      const { [a.id]: _removed, ...rest } = s.events;
      const back = s.currentId === a.id;
      return { ...s, tasks: s.tasks.filter((t) => t.id !== a.id), events: rest, currentId: back ? 'new' : s.currentId, tab: back ? 'chat' : s.tab };
    }
  }
}

export interface Actions {
  reload: () => Promise<void>;
  select: (id: string) => Promise<void>;
  createTask: (input: {
    prompt: string;
    projectPath: string;
    supervisor: ModelRef;
    worker: ModelRef;
    permissionMode: PermissionMode;
    /** 干活模式：带队（班头派工）或单干（班头自己动手） */
    mode?: TaskMode;
    /** 已上传附件的 id（服务端会把它们从暂存移进任务目录） */
    attachmentIds?: string[];
    /** 项目有没提交的改动时，用户选的工作目录：独立 worktree，或直接在原目录里改 */
    workspace?: 'isolated' | 'inplace';
  }) => Promise<void>;
  /** 设置 / 清除某个项目自己的检查命令 */
  setProjectCheck: (path: string, command: string | null) => Promise<void>;
  send: (text: string, attachmentIds?: string[]) => Promise<void>;
  abort: () => Promise<void>;
  /** 点「继续」：服务端会带上上次的进度快照，模型接着做而不是重来 */
  resume: () => Promise<void>;
  updateTask: (id: string, patch: { title?: string; pinned?: boolean; archived?: boolean; unread?: boolean; permissionMode?: PermissionMode; mode?: TaskMode }) => Promise<void>;
  patchModels: (patch: { supervisor?: ModelRef; worker?: ModelRef }) => Promise<void>;
  removeTask: (id: string, removeWorktree: boolean) => Promise<void>;
  resolveApproval: (taskId: string, approvalId: string, decision: ApprovalDecision, feedback?: string) => Promise<void>;
  resolveMemory: (taskId: string, proposalId: string, accept: boolean) => Promise<void>;
  compact: () => Promise<void>;
  merge: () => Promise<void>;
  setDraftProject: (path: string) => void;
  pickFolder: () => Promise<void>;
  openInExplorer: (path: string) => Promise<void>;
  openSettings: (open: boolean) => void;
  /** 切顶部标签：chat（对话）/ browser（内置浏览器） */
  setTab: (tab: string) => void;
  toast: (text: string | null) => void;
}

const Ctx = createContext<{ state: State; actions: Actions } | null>(null);

export function useApp() {
  const v = useContext(Ctx);
  if (!v) throw new Error('useApp 必须在 AppProvider 里使用');
  return v;
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, initial);
  const stateRef = useRef(state);
  stateRef.current = state;
  const socketRef = useRef<TaskSocket | null>(null);

  const toast = useCallback((text: string | null) => {
    dispatch({ type: 'toast', text });
    if (text) setTimeout(() => dispatch({ type: 'toast', text: null }), 4500);
  }, []);
  const fail = useCallback((e: unknown) => toast(e instanceof Error ? e.message : String(e)), [toast]);

  const reload = useCallback(async () => {
    const [settings, models, providers, tasks, projects] = await Promise.all([getSettings(), getModels(), getProviders(), getTasks(), getProjects()]);
    dispatch({ type: 'loaded', settings, models, providers, tasks, projects });
  }, []);

  const lastSeq = (id: string) => {
    const l = stateRef.current.events[id];
    return l && l.length ? l[l.length - 1].seq : 0;
  };

  const select = useCallback(
    async (id: string) => {
      dispatch({ type: 'select', id });
      history.replaceState(null, '', id === 'new' ? '#/' : `#/task/${id}`);
      if (id === 'new') return;
      try {
        const { task, events, context } = await getTask(id);
        dispatch({ type: 'task', task, events, context });
        // 刚拿到的历史还没渲染进 state，所以 since 要同时参考它，否则首次订阅会让服务端把全部历史再发一遍
        const known = events.length ? events[events.length - 1].seq : 0;
        socketRef.current?.subscribe(id, () => Math.max(known, lastSeq(id)));
        if (task.unread) {
          const updated = await api<TaskRecord>('PATCH', `/api/tasks/${id}`, { unread: false });
          dispatch({ type: 'taskPatch', task: updated });
        }
      } catch (e) {
        fail(e);
      }
    },
    [fail],
  );
  const selectRef = useRef(select);
  selectRef.current = select;

  // 任务从后台跑完或需要审批时：桌面版发系统通知
  const notifiedRef = useRef(new Map<string, string>());
  const maybeNotify = useCallback((tasks: TaskRecord[]) => {
    const d = desktop();
    for (const t of tasks) {
      const prev = notifiedRef.current.get(t.id);
      notifiedRef.current.set(t.id, t.status);
      if (!d || prev === undefined || prev === t.status) continue;
      const hidden = document.hidden || stateRef.current.currentId !== t.id;
      if (!hidden) continue;
      if (t.status === 'waiting') void d.notify({ title: '需要你确认', body: `「${t.title}」在等待批准`, taskId: t.id });
      else if (prev === 'running' && t.status === 'idle') void d.notify({ title: '任务完成', body: `「${t.title}」已完成`, taskId: t.id });
      else if (t.status === 'error') void d.notify({ title: '任务出错', body: `「${t.title}」出错了`, taskId: t.id });
    }
  }, []);

  useEffect(() => {
    socketRef.current = new TaskSocket(
      (ev) => dispatch({ type: 'event', ev }),
      (online) => dispatch({ type: 'online', online }),
    );
    // 刷新页面后回到原来的位置：#/task/<id> 或 #/settings
    reload()
      .then(() => {
        const m = /^#\/task\/(t_[a-z0-9]+)$/.exec(location.hash);
        if (m) void selectRef.current(m[1]);
        else if (location.hash === '#/settings') dispatch({ type: 'settingsOpen', open: true });
      })
      .catch(fail);
    const timer = setInterval(() => {
      getTasks()
        .then((tasks) => {
          maybeNotify(tasks);
          dispatch({ type: 'tasks', tasks });
        })
        .catch(() => undefined);
    }, 3000);
    const offOpen = desktop()?.onOpenTask((id) => void selectRef.current(id));
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        void selectRef.current('new');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      clearInterval(timer);
      window.removeEventListener('keydown', onKey);
      offOpen?.();
      socketRef.current?.close();
    };
  }, [reload, fail, maybeNotify]);

  const actions = useMemo<Actions>(
    () => ({
      reload,
      select,
      createTask: async (input) => {
        try {
          const task = await api<TaskRecord>('POST', '/api/tasks', input);
          dispatch({ type: 'task', task, events: [] });
          getProjects().then((projects) => dispatch({ type: 'projects', projects })).catch(() => undefined);
          await select(task.id);
        } catch (e) {
          // 有没提交的改动不是错误，是要用户选：交给输入框弹选择框，不弹红字
          if (!uncommittedFiles(e)) fail(e);
          throw e;
        }
      },
      setProjectCheck: async (path, command) => {
        try {
          await api('PUT', '/api/projects/check', { path, command });
          const projects = await getProjects();
          dispatch({ type: 'projects', projects });
          toast(command ? `已保存检查命令：${command}` : '已清除这个项目的检查命令');
        } catch (e) {
          fail(e);
          throw e;
        }
      },
      send: async (text, attachmentIds) => {
        const id = stateRef.current.currentId;
        try {
          await api('POST', `/api/tasks/${id}/messages`, {
            text,
            ...(attachmentIds && attachmentIds.length > 0 ? { attachmentIds } : {}),
          });
        } catch (e) {
          fail(e);
          throw e;
        }
      },
      abort: async () => {
        const id = stateRef.current.currentId;
        try {
          const task = await api<TaskRecord>('POST', `/api/tasks/${id}/abort`);
          dispatch({ type: 'taskPatch', task });
        } catch (e) {
          fail(e);
        }
      },
      resume: async () => {
        const id = stateRef.current.currentId;
        try {
          const task = await api<TaskRecord>('POST', `/api/tasks/${id}/resume`);
          dispatch({ type: 'taskPatch', task });
        } catch (e) {
          fail(e);
        }
      },
      patchModels: async (patch) => {
        const id = stateRef.current.currentId;
        try {
          dispatch({ type: 'taskPatch', task: await api<TaskRecord>('PATCH', `/api/tasks/${id}/models`, patch) });
        } catch (e) {
          fail(e);
        }
      },
      updateTask: async (id, patch) => {
        try {
          dispatch({ type: 'taskPatch', task: await api<TaskRecord>('PATCH', `/api/tasks/${id}`, patch) });
          if (patch.permissionMode) getSettings().then((settings) => dispatch({ type: 'loaded', settings, models: stateRef.current.models, providers: stateRef.current.providers, tasks: stateRef.current.tasks, projects: stateRef.current.projects })).catch(() => undefined);
        } catch (e) {
          fail(e);
          throw e;
        }
      },
      removeTask: async (id, removeWorktree) => {
        try {
          await api('DELETE', `/api/tasks/${id}?removeWorktree=${removeWorktree}`);
          // 任务删了，它的浏览器分区也不能留着继续跑
          void desktop()?.browserDrop(id).catch(() => undefined);
          dispatch({ type: 'removeTask', id });
          if (stateRef.current.currentId === id) history.replaceState(null, '', '#/');
        } catch (e) {
          fail(e);
        }
      },
      setTab: (tab) => dispatch({ type: 'tab', tab }),
      resolveApproval: async (taskId, approvalId, decision, feedback) => {
        try {
          await api('POST', `/api/tasks/${taskId}/approvals/${approvalId}`, { decision, feedback });
        } catch (e) {
          fail(e);
        }
      },
      resolveMemory: async (taskId, proposalId, accept) => {
        try {
          await api('POST', `/api/tasks/${taskId}/memory/${proposalId}`, { accept });
        } catch (e) {
          fail(e);
        }
      },
      compact: async () => {
        const id = stateRef.current.currentId;
        try {
          await api('POST', `/api/tasks/${id}/compact`);
        } catch (e) {
          fail(e);
        }
      },
      merge: async () => {
        const id = stateRef.current.currentId;
        try {
          const r = await api<{ into: string; files: number }>('POST', `/api/tasks/${id}/merge`);
          toast(`已合并到 ${r.into}（${r.files} 个文件）`);
        } catch (e) {
          fail(e);
        }
      },
      setDraftProject: (path) => dispatch({ type: 'draftProject', path }),
      pickFolder: async () => {
        const d = desktop();
        if (!d) return;
        const p = await d.pickFolder();
        if (p) dispatch({ type: 'draftProject', path: p });
      },
      openInExplorer: async (p) => {
        const d = desktop();
        if (!d) return toast('只有桌面版能打开资源管理器');
        const r = await d.openPath(p);
        if (!r.ok) toast(r.error ?? '无法打开');
      },
      openSettings: (open) => dispatch({ type: 'settingsOpen', open }),
      toast,
    }),
    [reload, select, fail, toast],
  );

  return <Ctx.Provider value={{ state, actions }}>{children}</Ctx.Provider>;
}
