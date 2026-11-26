import { useEffect, useRef, useState } from 'react';
import { useApp } from '../store';
import type { ModelRef } from '../types';
import { ModelPicker } from './ModelPicker';

const RECENT_KEY = 'cb.recentProjects';
const loadRecent = (): string[] => {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, 8) : [];
  } catch {
    return [];
  }
};
const saveRecent = (p: string) => localStorage.setItem(RECENT_KEY, JSON.stringify([p, ...loadRecent().filter((x) => x !== p)].slice(0, 8)));

export function Composer({ mode }: { mode: 'home' | 'task' }) {
  const { state, actions } = useApp();
  const task = mode === 'task' ? state.tasks.find((t) => t.id === state.currentId) : undefined;
  const [text, setText] = useState('');
  const [project, setProject] = useState(() => loadRecent()[0] ?? '');
  const [sup, setSup] = useState<ModelRef | null>(null);
  const [wrk, setWrk] = useState<ModelRef | null>(null);
  const [busy, setBusy] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);

  // 首页：默认值取自全局设置，用户在这里改动只影响将要创建的任务
  useEffect(() => {
    if (mode === 'home' && state.settings) {
      setSup((v) => v ?? state.settings!.supervisor);
      setWrk((v) => v ?? state.settings!.worker);
    }
  }, [mode, state.settings]);

  const supValue = mode === 'task' ? (task?.models.supervisor ?? null) : sup;
  const wrkValue = mode === 'task' ? (task?.models.worker ?? null) : wrk;
  const running = task?.status === 'running';
  const queued = task?.status === 'queued';

  const grow = () => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  };

  const submit = async () => {
    const prompt = text.trim();
    if (!prompt || busy) return;
    setBusy(true);
    try {
      if (mode === 'home') {
        if (!project.trim()) return actions.toast('请先填写项目路径');
        if (!sup || !wrk) return actions.toast('请先选择主模型和打工模型');
        await actions.createTask({ prompt, projectPath: project.trim(), supervisor: sup, worker: wrk });
        saveRecent(project.trim());
      } else {
        await actions.send(prompt);
      }
      setText('');
      requestAnimationFrame(grow);
    } catch {
      /* 错误已由 store 弹出提示，保留输入内容 */
    } finally {
      setBusy(false);
    }
  };

  const onSup = (v: ModelRef) => (mode === 'task' ? void actions.patchModels({ supervisor: v }) : setSup(v));
  const onWrk = (v: ModelRef) => (mode === 'task' ? void actions.patchModels({ worker: v }) : setWrk(v));

  return (
    <div className="w-full rounded-2xl border border-line bg-card shadow-lg">
      {mode === 'home' && (
        <div className="flex items-center gap-2 border-b border-line px-3 py-2 text-[12px]">
          <span className="text-fg-subtle">项目</span>
          <input
            list="recent-projects"
            value={project}
            onChange={(e) => setProject(e.target.value)}
            placeholder="项目目录的完整路径，例如 D:\code\my-app"
            className="min-w-0 flex-1 bg-transparent placeholder:text-fg-faint"
          />
          <datalist id="recent-projects">
            {loadRecent().map((p) => (
              <option key={p} value={p} />
            ))}
          </datalist>
        </div>
      )}
      <textarea
        ref={area}
        value={text}
        rows={mode === 'home' ? 3 : 2}
        onChange={(e) => {
          setText(e.target.value);
          grow();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void submit();
          }
        }}
        disabled={queued}
        placeholder={
          mode === 'home' ? '描述你要完成的开发任务，Enter 发送，Shift+Enter 换行' : running ? '插话：会在主模型完成当前步骤后送达' : queued ? '任务排队中，暂时不能发送' : '继续对话，Enter 发送'
        }
        className="block w-full resize-none bg-transparent px-4 pb-1 pt-3 placeholder:text-fg-faint"
      />
      <div className="flex items-center justify-between gap-2 px-2 pb-2 pt-1">
        <span className="px-2 text-[11px] text-warn" title="打工模型执行的命令以当前用户权限运行，git worktree 不是沙箱">
          ⚠ 以当前用户权限运行
        </span>
        <div className="flex items-center gap-1">
          <ModelPicker label="主" hint="主模型：拆解、派工、审查" value={supValue} models={state.models} onChange={onSup} onNeedKey={() => actions.openSettings(true)} />
          <ModelPicker label="工" hint="打工模型：执行具体编码" value={wrkValue} models={state.models} onChange={onWrk} onNeedKey={() => actions.openSettings(true)} />
          <button
            type="button"
            onClick={() => void submit()}
            disabled={!text.trim() || busy || queued}
            className="ml-1 flex h-7 w-7 items-center justify-center rounded-full bg-fg text-[14px] font-bold text-app disabled:bg-surface disabled:text-fg-faint"
            title="发送"
          >
            ↑
          </button>
        </div>
      </div>
    </div>
  );
}
