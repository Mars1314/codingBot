import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef } from 'react';
import type { ReactNode } from 'react';
import { api, getModels, getProjects, getProviders, getSettings, getTask, getTasks, uncommittedFiles } from './api';
import { isSplitCapable } from './browserScene';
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
  Suggestion,
  TaskMode,
  TaskRecord,
} from './types';

import { tr } from './i18n';
interface State {
  settings: Settings | null;
  models: ModelInfo[];
  providers: ProviderInfo[];
  projects: ProjectInfo[];
  tasks: TaskRecord[];
  currentId: string; // 'new' 表示首页
  /** 每个任务的浏览器面板开没开（任务页右侧，和对话左右并排） */
  browserPanes: Record<string, boolean>;
  /** 面板收着时模型打开了网页：浏览器按钮上亮个点提醒 */
  browserAttention: Record<string, boolean>;
  events: Record<string, StoredEvent[]>;
  context: Record<string, ContextUsageInfo | null>;
  settingsOpen: boolean;
  /** 首页输入卡片里选中的项目目录 */
  draftProject: string;
  toast: string | null;
  online: boolean;
  /** 码班主动提的建议（用户回来时看了一眼、定时任务要用户拿主意），新的在前 */
  suggestions: Suggestion[];
}

type Action =
  | { type: 'loaded'; settings: Settings; models: ModelInfo[]; providers: ProviderInfo[]; tasks: TaskRecord[]; projects: ProjectInfo[] }
  | { type: 'tasks'; tasks: TaskRecord[] }
  | { type: 'projects'; projects: ProjectInfo[] }
  | { type: 'select'; id: string }
  | { type: 'task'; task: TaskRecord; events: StoredEvent[]; context?: ContextUsageInfo | null }
  | { type: 'taskPatch'; task: TaskRecord }
  | { type: 'event'; ev: StoredEvent }
  | { type: 'events'; batch: StoredEvent[] }
  | { type: 'settingsOpen'; open: boolean }
  | { type: 'draftProject'; path: string }
  | { type: 'toast'; text: string | null }
  | { type: 'online'; online: boolean }
  | { type: 'browserPane'; id: string; open: boolean }
  | { type: 'browserAttention'; id: string; on: boolean }
  | { type: 'removeTask'; id: string }
  | { type: 'suggestions'; list: Suggestion[] };

const initial: State = {
  settings: null, models: [], providers: [], projects: [], tasks: [], currentId: 'new', browserPanes: {}, browserAttention: {}, events: {}, context: {},
  settingsOpen: false, draftProject: '', toast: null, online: false, suggestions: [],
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

const MAX_CACHED_EVENT_TASKS = 6;

/** list 是本批次独占的副本，旧事件对象仍与前一份 state 共享。 */
function appendFresh(list: StoredEvent[], ev: StoredEvent): void {
  const last = list.at(-1);
  const e = ev.event;
  if (
    last &&
    (e.t === 'assistant_delta' || e.t === 'thinking_delta') &&
    last.event.t === e.t &&
    last.event.scope === e.scope &&
    last.event.runId === e.runId
  ) {
    list[list.length - 1] = {
      ...ev,
      event: { ...last.event, delta: last.event.delta + e.delta } as StoredEvent['event'],
    };
    return;
  }
  list.push(ev);
}

function pruneEvents(
  events: Record<string, StoredEvent[]>,
  keepIds: string[],
): Record<string, StoredEvent[]> {
  const keys = Object.keys(events);
  if (keys.length <= MAX_CACHED_EVENT_TASKS) return events;
  const keep = new Set(keepIds.filter(Boolean));
  const out: Record<string, StoredEvent[]> = {};
  // 优先保留最近使用的任务和当前任务
  for (const k of keys) {
    if (keep.has(k) || Object.keys(out).length < MAX_CACHED_EVENT_TASKS) {
      out[k] = events[k];
    }
  }
  return out;
}

export function applyBatch<S extends Pick<State, 'events' | 'context' | 'tasks'>>(s: S, batch: StoredEvent[]): S {
  if (batch.length === 0) return s;
  let nextContext = s.context;
  let nextTasks = s.tasks;
  const touchedTasks = new Map<string, StoredEvent[]>();
  const taskIndices = new Map<string, number>();

  for (const ev of batch) {
    let list = touchedTasks.get(ev.taskId);
    const last = (list ?? s.events[ev.taskId])?.at(-1);
    if (last && ev.seq <= last.seq) continue;
    // 一批 WebSocket 消息里，每个任务只在首条有效事件到达时复制一次历史。
    if (!list) {
      list = s.events[ev.taskId]?.slice() ?? [];
      touchedTasks.set(ev.taskId, list);
      taskIndices.set(ev.taskId, s.tasks.findIndex((t) => t.id === ev.taskId));
    }
    appendFresh(list, ev);
    if (ev.event.t === 'context') {
      if (nextContext === s.context) nextContext = { ...s.context };
      nextContext[ev.taskId] = ev.event.usage;
    }
    const idx = taskIndices.get(ev.taskId)!;
    if (idx >= 0) {
      const patched = patchTask(nextTasks[idx], ev);
      if (patched !== nextTasks[idx]) {
        if (nextTasks === s.tasks) nextTasks = s.tasks.slice();
        nextTasks[idx] = patched;
      }
    }
  }
  if (touchedTasks.size === 0) return s;
  const nextEvents = { ...s.events };
  for (const [id, list] of touchedTasks) nextEvents[id] = list;
  return { ...s, events: nextEvents, context: nextContext, tasks: nextTasks };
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
      return { ...s, currentId: a.id };
    case 'browserPane': {
      const attention = a.open && s.browserAttention[a.id] ? { ...s.browserAttention, [a.id]: false } : s.browserAttention;
      return { ...s, browserPanes: { ...s.browserPanes, [a.id]: a.open }, browserAttention: attention };
    }
    case 'browserAttention':
      return s.browserAttention[a.id] === a.on ? s : { ...s, browserAttention: { ...s.browserAttention, [a.id]: a.on } };
    case 'task': {
      const exists = s.tasks.some((t) => t.id === a.task.id);
      const prev = s.events[a.task.id] ?? [];
      const maxSnap = a.events.length ? a.events[a.events.length - 1].seq : 0;
      const tail = prev.filter((e) => e.seq > maxSnap);
      const merged = tail.length > 0 ? [...a.events, ...tail] : a.events;
      const nextEvents = pruneEvents({ ...s.events, [a.task.id]: merged }, [a.task.id, s.currentId]);
      return {
        ...s,
        tasks: exists ? s.tasks.map((t) => (t.id === a.task.id ? a.task : t)) : [a.task, ...s.tasks],
        events: nextEvents,
        context: a.context === undefined ? s.context : { ...s.context, [a.task.id]: a.context },
      };
    }
    case 'taskPatch':
      return { ...s, tasks: s.tasks.map((t) => (t.id === a.task.id ? a.task : t)) };
    case 'event':
      return applyBatch(s, [a.ev]);
    case 'events':
      return applyBatch(s, a.batch);
    case 'settingsOpen':
      return { ...s, settingsOpen: a.open };
    case 'draftProject':
      return { ...s, draftProject: a.path };
    case 'toast':
      return { ...s, toast: a.text };
    case 'suggestions':
      return { ...s, suggestions: a.list };
    case 'online':
      return { ...s, online: a.online };
    case 'removeTask': {
      const { [a.id]: _removed, ...rest } = s.events;
      const back = s.currentId === a.id;
      const { [a.id]: _pane, ...panes } = s.browserPanes;
      const { [a.id]: _attention, ...attention } = s.browserAttention;
      return { ...s, tasks: s.tasks.filter((t) => t.id !== a.id), events: rest, currentId: back ? 'new' : s.currentId, browserPanes: panes, browserAttention: attention };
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
  /** 班头提议的定时任务：建（可以顺手改几项）或忽略 */
  resolveJobProposal: (taskId: string, proposalId: string, accept: boolean, edits?: Record<string, unknown>) => Promise<void>;
  /** 码班主动提的建议：照做（新建 / 打开任务、执行定时任务）或不用 */
  actOnSuggestion: (id: string, act: 'accept' | 'dismiss') => Promise<void>;
  compact: () => Promise<void>;
  merge: () => Promise<void>;
  setDraftProject: (path: string) => void;
  pickFolder: () => Promise<void>;
  openInExplorer: (path: string) => Promise<void>;
  openSettings: (open: boolean) => void;
  /** 展开 / 收起某个任务的浏览器面板 */
  setBrowserPane: (taskId: string, open: boolean) => void;
  /** 模型在某个任务里打开了网页：放得下两栏就展开面板，放不下就在浏览器按钮上提醒 */
  browserOpened: (taskId: string) => void;
  toast: (text: string | null) => void;
}

const Ctx = createContext<{ state: State; actions: Actions } | null>(null);

export function useApp() {
  const v = useContext(Ctx);
  if (!v) throw new Error(tr('useApp 必须在 AppProvider 里使用'));
  return v;
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, initial);
  const stateRef = useRef(state);
  stateRef.current = state;
  const socketRef = useRef<TaskSocket | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectSeqRef = useRef(0);
  const selectAbortRef = useRef<AbortController | null>(null);
  const evQueueRef = useRef<StoredEvent[]>([]);
  const evTimerRef = useRef<number | null>(null);

  const toast = useCallback((text: string | null) => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    dispatch({ type: 'toast', text });
    if (text) {
      toastTimerRef.current = setTimeout(() => {
        toastTimerRef.current = null;
        dispatch({ type: 'toast', text: null });
      }, 4500);
    }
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
      const reqSeq = ++selectSeqRef.current;
      selectAbortRef.current?.abort();
      selectAbortRef.current = null;
      dispatch({ type: 'select', id });
      history.replaceState(null, '', id === 'new' ? '#/' : `#/task/${id}`);
      if (id === 'new') {
        socketRef.current?.unsubscribe();
        return;
      }
      const ctl = new AbortController();
      selectAbortRef.current = ctl;
      try {
        const { task, events, context } = await getTask(id, { signal: ctl.signal });
        if (selectSeqRef.current !== reqSeq) return;
        dispatch({ type: 'task', task, events, context });
        // 刚拿到的历史还没渲染进 state，所以 since 要同时参考它，否则首次订阅会让服务端把全部历史再发一遍
        const known = events.length ? events[events.length - 1].seq : 0;
        socketRef.current?.subscribe(id, () => Math.max(known, lastSeq(id)));
        if (task.unread) {
          const updated = await api<TaskRecord>('PATCH', `/api/tasks/${id}`, { unread: false });
          if (selectSeqRef.current === reqSeq) dispatch({ type: 'taskPatch', task: updated });
        }
      } catch (e) {
        if (e instanceof DOMException && e.name === 'AbortError') return;
        if (selectSeqRef.current === reqSeq) fail(e);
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
      if (t.status === 'waiting') void d.notify({ title: tr('需要你确认'), body: tr('「{title}」在等待批准', { title: t.title }), taskId: t.id });
      else if (prev === 'running' && t.status === 'idle') void d.notify({ title: tr('任务完成'), body: tr('「{title}」已完成', { title: t.title }), taskId: t.id });
      else if (t.status === 'error') void d.notify({ title: tr('任务出错'), body: tr('「{title}」出错了', { title: t.title }), taskId: t.id });
    }
  }, []);

  useEffect(() => {
    const flushEvents = () => {
      evTimerRef.current = null;
      const batch = evQueueRef.current;
      if (batch.length === 0) return;
      evQueueRef.current = [];
      dispatch({ type: 'events', batch });
    };
    socketRef.current = new TaskSocket(
      (ev) => {
        evQueueRef.current.push(ev);
        if (evTimerRef.current === null) {
          evTimerRef.current = window.setTimeout(flushEvents, 16);
        }
      },
      (online) => {
        dispatch({ type: 'online', online });
        if (online) {
          getTasks()
            .then((tasks) => {
              maybeNotify(tasks);
              dispatch({ type: 'tasks', tasks });
            })
            .catch(() => undefined);
        }
      },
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
      if (document.hidden) return;
      getTasks()
        .then((tasks) => {
          maybeNotify(tasks);
          dispatch({ type: 'tasks', tasks });
        })
        .catch(() => undefined);
    }, 3000);
    const offOpen = desktop()?.onOpenTask((id) => void selectRef.current(id));
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const k = e.key.toLowerCase();
      if (k === 'n') {
        e.preventDefault();
        void selectRef.current('new');
      } else if (k === ',') {
        e.preventDefault();
        dispatch({ type: 'settingsOpen', open: true });
      } else if ((k === '1' || k === '2') && stateRef.current.currentId !== 'new' && desktop()) {
        // Ctrl+1 收起浏览器回到对话，Ctrl+2 展开 / 收起浏览器面板
        e.preventDefault();
        const id = stateRef.current.currentId;
        dispatch({ type: 'browserPane', id, open: k === '2' ? !stateRef.current.browserPanes[id] : false });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      clearInterval(timer);
      if (evTimerRef.current !== null) {
        clearTimeout(evTimerRef.current);
        evTimerRef.current = null;
      }
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      selectAbortRef.current?.abort();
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
          toast(command ? tr('已保存检查命令：{command}', { command }) : tr('已清除这个项目的检查命令'));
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
          socketRef.current?.unsubscribe(id);
          // 任务删了，它的浏览器分区也不能留着继续跑
          void desktop()?.browserDrop(id).catch(() => undefined);
          dispatch({ type: 'removeTask', id });
          if (stateRef.current.currentId === id) history.replaceState(null, '', '#/');
        } catch (e) {
          fail(e);
        }
      },
      setBrowserPane: (taskId, open) => dispatch({ type: 'browserPane', id: taskId, open }),
      browserOpened: (taskId) => {
        if (stateRef.current.browserPanes[taskId]) return;
        if (isSplitCapable()) dispatch({ type: 'browserPane', id: taskId, open: true });
        else dispatch({ type: 'browserAttention', id: taskId, on: true });
      },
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
      resolveJobProposal: async (taskId, proposalId, accept, edits) => {
        try {
          await api('POST', `/api/tasks/${taskId}/jobs/${proposalId}`, { accept, ...(edits ? { edits } : {}) });
          if (accept) toast(tr('定时任务建好了，在「设置 → 定时与主动」里能看到和修改'));
        } catch (e) {
          fail(e);
        }
      },
      actOnSuggestion: async (id, act) => {
        try {
          const r = await api<{ taskId?: string }>('POST', `/api/suggestions/${id}`, { act });
          dispatch({ type: 'suggestions', list: stateRef.current.suggestions.filter((s) => s.id !== id) });
          if (act === 'accept' && r?.taskId) {
            const tasks = await getTasks();
            dispatch({ type: 'tasks', tasks });
            await select(r.taskId);
          }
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
          toast(tr('已合并到 {into}（{files} 个文件）', { into: r.into, files: r.files }));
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
        if (!d) return toast(tr('只有桌面版能打开资源管理器'));
        const r = await d.openPath(p);
        if (!r.ok) toast(r.error ?? tr('无法打开'));
      },
      openSettings: (open) => dispatch({ type: 'settingsOpen', open }),
      toast,
    }),
    [reload, select, fail, toast],
  );

  // 码班主动提的建议：每 5 秒看一次；新来的、用户这会儿没看着码班时，桌面版发系统通知
  const seenSuggestions = useRef<Set<string> | null>(null);
  useEffect(() => {
    let stop = false;
    const load = () =>
      api<Suggestion[]>('GET', '/api/suggestions')
        .then((list) => {
          if (stop || !Array.isArray(list)) return;
          const seen = seenSuggestions.current;
          const away = document.hidden || !document.hasFocus();
          if (seen && away) for (const s of list) if (!seen.has(s.id)) void desktop()?.notify({ title: tr('码班想帮你'), body: s.title });
          seenSuggestions.current = new Set(list.map((s) => s.id));
          // 没变就不更新状态：不然整个界面每 5 秒白白重画一次
          const cur = stateRef.current.suggestions;
          if (cur.length !== list.length || cur.some((s, i) => s.id !== list[i]?.id)) dispatch({ type: 'suggestions', list });
        })
        .catch(() => undefined);
    void load();
    const timer = setInterval(load, 5000);
    // 托盘上开关了「主动帮忙」：重新读一遍设置
    const off = desktop()?.onSettingsChanged?.(() => void reload().catch(() => undefined));
    return () => {
      stop = true;
      clearInterval(timer);
      off?.();
    };
  }, [reload]);

  const value = useMemo(() => ({ state, actions }), [state, actions]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
