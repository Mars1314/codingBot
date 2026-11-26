import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef } from 'react';
import type { ReactNode } from 'react';
import { api, getModels, getProviders, getSettings, getTask, getTasks } from './api';
import { TaskSocket } from './socket';
import type { ModelInfo, ModelRef, ProviderInfo, Settings, StoredEvent, TaskRecord } from './types';

interface State {
  settings: Settings | null;
  models: ModelInfo[];
  providers: ProviderInfo[];
  tasks: TaskRecord[];
  currentId: string; // 'new' 表示首页
  events: Record<string, StoredEvent[]>;
  settingsOpen: boolean;
  toast: string | null;
  online: boolean;
}

type Action =
  | { type: 'loaded'; settings: Settings; models: ModelInfo[]; providers: ProviderInfo[]; tasks: TaskRecord[] }
  | { type: 'tasks'; tasks: TaskRecord[] }
  | { type: 'select'; id: string }
  | { type: 'task'; task: TaskRecord; events: StoredEvent[] }
  | { type: 'event'; ev: StoredEvent }
  | { type: 'settingsOpen'; open: boolean }
  | { type: 'toast'; text: string | null }
  | { type: 'online'; online: boolean }
  | { type: 'removeTask'; id: string };

const initial: State = { settings: null, models: [], providers: [], tasks: [], currentId: 'new', events: {}, settingsOpen: false, toast: null, online: false };

/** 事件到达时，顺手更新侧栏里的任务记录，不必等下一次轮询。 */
function patchTask(t: TaskRecord, ev: StoredEvent): TaskRecord {
  const e = ev.event;
  if (e.t === 'status') return { ...t, status: e.status };
  if (e.t === 'cost') return { ...t, cost: e.cost };
  if (e.t === 'worker_run') {
    const runs = t.workerRuns.some((r) => r.id === e.run.id) ? t.workerRuns.map((r) => (r.id === e.run.id ? e.run : r)) : [...t.workerRuns, e.run];
    return { ...t, workerRuns: runs };
  }
  return t;
}

function reducer(s: State, a: Action): State {
  switch (a.type) {
    case 'loaded':
      return { ...s, settings: a.settings, models: a.models, providers: a.providers, tasks: a.tasks };
    case 'tasks':
      return { ...s, tasks: a.tasks };
    case 'select':
      return { ...s, currentId: a.id };
    case 'task': {
      const exists = s.tasks.some((t) => t.id === a.task.id);
      return { ...s, tasks: exists ? s.tasks.map((t) => (t.id === a.task.id ? a.task : t)) : [a.task, ...s.tasks], events: { ...s.events, [a.task.id]: a.events } };
    }
    case 'event': {
      const list = s.events[a.ev.taskId] ?? [];
      const last = list.length ? list[list.length - 1].seq : 0;
      if (a.ev.seq <= last) return s; // 重复或乱序，丢弃
      return {
        ...s,
        events: { ...s.events, [a.ev.taskId]: [...list, a.ev] },
        tasks: s.tasks.map((t) => (t.id === a.ev.taskId ? patchTask(t, a.ev) : t)),
      };
    }
    case 'settingsOpen':
      return { ...s, settingsOpen: a.open };
    case 'toast':
      return { ...s, toast: a.text };
    case 'online':
      return { ...s, online: a.online };
    case 'removeTask': {
      const { [a.id]: _removed, ...rest } = s.events;
      return { ...s, tasks: s.tasks.filter((t) => t.id !== a.id), events: rest, currentId: s.currentId === a.id ? 'new' : s.currentId };
    }
  }
}

export interface Actions {
  reload: () => Promise<void>;
  select: (id: string) => Promise<void>;
  createTask: (input: { prompt: string; projectPath: string; supervisor: ModelRef; worker: ModelRef }) => Promise<void>;
  send: (text: string) => Promise<void>;
  abort: () => Promise<void>;
  patchModels: (patch: { supervisor?: ModelRef; worker?: ModelRef }) => Promise<void>;
  removeTask: (id: string, removeWorktree: boolean) => Promise<void>;
  openSettings: (open: boolean) => void;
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
    const [settings, models, providers, tasks] = await Promise.all([getSettings(), getModels(), getProviders(), getTasks()]);
    dispatch({ type: 'loaded', settings, models, providers, tasks });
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
    const timer = setInterval(() => getTasks().then((tasks) => dispatch({ type: 'tasks', tasks })).catch(() => undefined), 3000);
    return () => {
      clearInterval(timer);
      socketRef.current?.close();
    };
  }, [reload, fail]);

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
        const { task, events } = await getTask(id);
        dispatch({ type: 'task', task, events });
        // 刚拿到的历史还没渲染进 state，所以 since 要同时参考它，否则首次订阅会让服务端把全部历史再发一遍
        const known = events.length ? events[events.length - 1].seq : 0;
        socketRef.current?.subscribe(id, () => Math.max(known, lastSeq(id)));
      } catch (e) {
        fail(e);
      }
    },
    [fail],
  );

  const selectRef = useRef(select);
  selectRef.current = select;

  const actions = useMemo<Actions>(
    () => ({
      reload,
      select,
      createTask: async (input) => {
        try {
          const task = await api<TaskRecord>('POST', '/api/tasks', input);
          dispatch({ type: 'task', task, events: [] });
          await select(task.id);
        } catch (e) {
          fail(e);
          throw e;
        }
      },
      send: async (text) => {
        const id = stateRef.current.currentId;
        try {
          await api('POST', `/api/tasks/${id}/messages`, { text });
        } catch (e) {
          fail(e);
          throw e;
        }
      },
      abort: async () => {
        const id = stateRef.current.currentId;
        try {
          const task = await api<TaskRecord>('POST', `/api/tasks/${id}/abort`);
          dispatch({ type: 'task', task, events: stateRef.current.events[id] ?? [] });
        } catch (e) {
          fail(e);
        }
      },
      patchModels: async (patch) => {
        const id = stateRef.current.currentId;
        try {
          const task = await api<TaskRecord>('PATCH', `/api/tasks/${id}/models`, patch);
          dispatch({ type: 'task', task, events: stateRef.current.events[id] ?? [] });
        } catch (e) {
          fail(e);
        }
      },
      removeTask: async (id, removeWorktree) => {
        try {
          await api('DELETE', `/api/tasks/${id}?removeWorktree=${removeWorktree}`);
          dispatch({ type: 'removeTask', id });
        } catch (e) {
          fail(e);
        }
      },
      openSettings: (open) => dispatch({ type: 'settingsOpen', open }),
      toast,
    }),
    [reload, select, fail, toast],
  );

  return <Ctx.Provider value={{ state, actions }}>{children}</Ctx.Provider>;
}
