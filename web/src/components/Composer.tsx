import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { Dispatch, ReactNode, SetStateAction } from 'react';
import { uncommittedFiles } from '../api';
import { useCoversBrowser } from '../browserScene';
import { useApp } from '../store';
import { isDesktop } from '../platform';
import type { ModelRef, PermissionMode, TaskMode } from '../types';
import { filesFromClipboard, hasUnreachableImage } from '../clipboardFiles';
import { ContextRing } from './ContextRing';
import { Icon } from './Icon';
import { ModelPicker } from './ModelPicker';
import { Popover } from './Popover';
import {
  AttachmentStrip,
  MAX_ATTACHMENTS,
  checkSize,
  guessIsImage,
  uploadAttachment,
} from './AttachmentStrip';
import type { PendingAttachment } from './AttachmentStrip';

import { N, tr, trx } from '../i18n';
const MODE_LABEL: Record<PermissionMode, string> = { ask: N('每次询问'), 'auto-edit': N('自动编辑'), full: N('完全访问') };
const MODE_HINT: Record<PermissionMode, string> = {
  ask: N('改文件、跑命令都要你批准'),
  'auto-edit': N('改文件自动，跑命令要批准'),
  full: N('都不询问。仅在你信任任务时使用'),
};

/** 切到完全访问前的二次确认。 */
function FullAccessConfirm({ onCancel, onConfirm }: { onCancel: () => void; onConfirm: () => void }) {
  useCoversBrowser();
  const [checked, setChecked] = useState(false);
  return (
    <div className="modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="w-full max-w-[440px] rounded-2xl border border-line-strong bg-card p-5 shadow-2xl" role="dialog" aria-label={tr('完全访问确认')}>
        <div className="mb-2 text-[calc(15px*var(--ui-scale,1))] font-medium">{tr('开启完全访问？')}</div>
        <div className="mb-3 space-y-1.5 text-[calc(13px*var(--ui-scale,1))] leading-relaxed text-fg-subtle">
          <p>{tr('工人将可以不经批准地修改文件、执行任意命令。')}</p>
          <p>{tr('命令使用当前用户的权限。Git worktree 无法阻止误删文件或对外发请求。')}</p>
          <p>{tr('建议只在隔离环境或你完全信任的任务里使用。')}</p>
        </div>
        <label className="mb-4 flex items-center gap-2 text-[calc(13px*var(--ui-scale,1))]">
          <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
          {tr('我已了解风险')}
        </label>
        <div className="flex justify-end gap-2">
          <button className="rounded-lg px-3 py-1.5 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle hover:bg-hover" onClick={onCancel}>
            {tr('取消')}
          </button>
          <button
            className="rounded-lg bg-err px-3 py-1.5 text-[calc(12px*var(--ui-scale,1))] font-medium text-brand-fg disabled:opacity-40"
            disabled={!checked}
            onClick={onConfirm}
          >
            {tr('开启完全访问')}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * 建任务时项目里有没提交的改动。隔离开工是从最后一次提交开始的，工人看不到这些改动，
 * 所以先让用户选，而不是悄悄在旧代码上开工。
 */
export function UncommittedDialog({
  files,
  onInplace,
  onIsolated,
  onCancel,
}: {
  files: string[];
  onInplace: () => void;
  onIsolated: () => void;
  onCancel: () => void;
}) {
  useCoversBrowser();
  const shown = files.slice(0, 8);
  return (
    <div className="modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="w-full max-w-[480px] rounded-2xl border border-line-strong bg-card p-5 shadow-2xl" role="dialog" aria-label={tr('项目里有没提交的改动')}>
        <div className="mb-2 text-[calc(15px*var(--ui-scale,1))] font-medium">{trx('项目里有 {p}还没提交的改动', { p: files.length >= 50 ? tr('50 个以上') : tr('{n} 个', { n: files.length }) })}</div>
        <ul className="mb-3 max-h-[140px] overflow-auto rounded-lg border border-line bg-app px-3 py-2 font-mono text-[calc(12px*var(--code-scale,1))] text-fg-subtle">
          {shown.map((f) => (
            <li key={f} className="truncate">
              {f}
            </li>
          ))}
          {files.length > shown.length && <li className="text-fg-faint">{trx('……还有 {p} 个', { p: files.length - shown.length })}</li>}
        </ul>
        <div className="mb-4 space-y-1.5 text-[calc(13px*var(--ui-scale,1))] leading-relaxed text-fg-subtle">
          <p>
            <span className="text-fg">{tr('隔离开工')}</span>{tr('：在独立的 worktree 里从最后一次提交开始做，工人看不到这些改动，合并回来时可能冲突。')}
          </p>
          <p>
            <span className="text-fg">{tr('直接在原目录里改')}</span>{tr('：工人可以看到这些改动，修改会直接写入当前目录。多个任务使用编辑工具修改同一文件时会排队，命令行直接写入仍可能覆盖其他改动。')}
          </p>
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <button className="min-h-[28px] rounded-lg px-3 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle hover:bg-hover" onClick={onCancel}>
            {tr('取消，我先提交')}
          </button>
          <button className="min-h-[28px] rounded-lg border border-line-strong px-3 text-[calc(12px*var(--ui-scale,1))] hover:bg-hover" onClick={onIsolated}>
            {tr('隔离开工（不带这些改动）')}
          </button>
          <button className="min-h-[28px] rounded-lg bg-brand px-3 text-[calc(12px*var(--ui-scale,1))] font-medium text-brand-fg" onClick={onInplace}>
            {tr('直接在原目录里改')}
          </button>
        </div>
      </div>
    </div>
  );
}

const TASK_MODE_LABEL: Record<TaskMode, string> = { crew: N('带队'), solo: N('单干') };
const TASK_MODE_HINT: Record<TaskMode, string> = {
  crew: N('班头拆分需求，工人并行开发，最后按实际改动验收。'),
  solo: N('只由班头动手，适合范围明确的小改动。'),
};

/**
 * 干活模式切换。
 * 用户的原话：两种都得有——带队是为了性价比（贵的主模型不该只干苦力），
 * 单干是为了小活不被派工流程拖慢。放在输入框上，一眼看得见、随手能切。
 */
function ModeSelect({ value, onChange }: { value: TaskMode; onChange: (m: TaskMode) => void }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  return (
    <div className="relative">
      <button
        ref={btn}
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={tr('干活模式：带队（班头派工、工人动手）/ 单干（班头自己动手）')}
        aria-expanded={open}
        className="flex min-h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-brand/10 px-2 text-[calc(12px*var(--ui-scale,1))] text-brand-ink hover:bg-brand/15"
      >
        <Icon name={value} size={15} />
        {tr(TASK_MODE_LABEL[value])}
        <Icon name="chevronDown" size={13} />
      </button>
      <Popover open={open} anchorRef={btn} onClose={() => setOpen(false)} align="left" maxWidth={300} className="rounded-lg border border-line-strong bg-card py-1 shadow-xl">
        {(Object.keys(TASK_MODE_LABEL) as TaskMode[]).map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => {
              setOpen(false);
              onChange(m);
            }}
            className={`flex w-full flex-col items-start px-3 py-1.5 text-left hover:bg-hover ${m === value ? 'bg-surface' : ''}`}
          >
            <span className="text-[calc(12px*var(--ui-scale,1))]">{tr(TASK_MODE_LABEL[m])}</span>
            <span className="text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{tr(TASK_MODE_HINT[m])}</span>
          </button>
        ))}
      </Popover>
    </div>
  );
}

function PermissionSelect({ value, onChange }: { value: PermissionMode; onChange: (m: PermissionMode) => void }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  return (
    <div className="relative">
      <button
        ref={btn}
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={tr('工人的权限模式')}
        aria-expanded={open}
        className={`flex min-h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-[calc(12px*var(--ui-scale,1))] hover:bg-hover ${value === 'full' ? 'text-warn' : 'text-fg-subtle'}`}
      >
        <span title={tr('命令以当前用户权限运行，Git worktree 不提供沙箱隔离')}>
          <Icon name={value === 'full' ? 'alert' : 'shield'} size={15} />
        </span>
        {tr(MODE_LABEL[value])}
        <Icon name="chevronDown" size={13} />
      </button>
      {/* 同样走 portal：挂在 overflow-hidden 的卡片里会被裁掉 */}
      <Popover
        open={open}
        anchorRef={btn}
        onClose={() => setOpen(false)}
        align="left"
        maxWidth={220}
        className="rounded-lg border border-line-strong bg-card py-1 shadow-xl"
      >
        {(Object.keys(MODE_LABEL) as PermissionMode[]).map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => {
              setOpen(false);
              onChange(m);
            }}
            className={`flex w-full flex-col items-start px-3 py-1.5 text-left hover:bg-hover ${m === value ? 'bg-surface' : ''}`}
          >
            <span className="text-[calc(12px*var(--ui-scale,1))]">{tr(MODE_LABEL[m])}</span>
            <span className="text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{tr(MODE_HINT[m])}</span>
          </button>
        ))}
      </Popover>
    </div>
  );
}

function ProjectPicker() {
  const { state, actions } = useApp();
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const selected = state.projects.find((p) => p.path === state.draftProject);
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-line bg-surface px-4 py-2.5 text-[calc(12px*var(--ui-scale,1))]">
      <label className="flex min-h-8 min-w-0 flex-[1_1_224px] items-center gap-2.5 text-fg-subtle">
        <Icon name="folder" size={17} />
        <span className="shrink-0 font-medium">{tr('项目')}</span>
        <input
          value={state.draftProject}
          onChange={(e) => actions.setDraftProject(e.target.value)}
          placeholder={tr('项目目录的完整路径')}
          title={state.draftProject || tr('输入本机项目的完整路径')}
          className="min-h-8 min-w-0 flex-1 rounded-md bg-transparent px-1 font-mono text-[calc(12px*var(--ui-scale,1))] text-fg placeholder:font-sans placeholder:text-fg-faint"
        />
      </label>
      {selected && (selected.exists ? selected.branch && (
        <span className="flex max-w-[140px] items-center gap-1 text-brand-ink" title={selected.branch}>
          <Icon name="branch" size={13} /><span className="truncate">{selected.branch}</span>
        </span>
      ) : <span className="text-warn">{tr('目录不存在')}</span>)}
      {state.projects.length > 0 && (
        <>
          <button
            ref={btn}
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            className="flex min-h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-fg-subtle hover:bg-hover"
          >
            {tr('最近项目')}<Icon name="chevronDown" size={13} />
          </button>
          <Popover open={open} anchorRef={btn} onClose={() => setOpen(false)} maxWidth={348} className="rounded-xl border border-line-strong bg-card p-1.5 shadow-xl">
            <div className="max-h-[268px] overflow-y-auto">
              {state.projects.map((p, i) => (
                <button
                  key={p.path}
                  autoFocus={selected ? selected.path === p.path : i === 0}
                  type="button"
                  title={p.path}
                  aria-pressed={selected?.path === p.path}
                  className="flex w-full items-center gap-3 rounded-lg p-2.5 text-left hover:bg-hover"
                  onClick={() => {
                    actions.setDraftProject(p.path);
                    setOpen(false);
                    btn.current?.focus();
                  }}
                >
                  <Icon name="folder" className="text-fg-faint" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[calc(13px*var(--ui-scale,1))]">{p.name}</span>
                    <span className="block truncate font-mono text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{p.path}</span>
                  </span>
                  <span className="text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{p.exists ? tr('{taskCount} 个任务', { taskCount: p.taskCount }) : tr('目录不存在')}</span>
                </button>
              ))}
            </div>
          </Popover>
        </>
      )}
      {isDesktop() && (
        <button type="button" onClick={() => void actions.pickFolder()} className="min-h-8 shrink-0 rounded-lg border border-line px-2.5 text-fg-subtle hover:bg-hover" title={tr('选择文件夹')}>
          {tr('浏览…')}
        </button>
      )}
    </div>
  );
}

const STARTERS = [
  { icon: 'code', label: N('开发功能'), prompt: N('请实现以下功能，并为关键路径补充测试。\n功能需求：') },
  { icon: 'bug', label: N('排查问题'), prompt: N('请先复现并定位问题，再修复并验证。\n实际现象：') },
  { icon: 'test', label: N('补充测试'), prompt: N('请检查下列模块的测试覆盖，补齐边界条件和失败场景，运行相关测试。\n模块范围：') },
  { icon: 'layers', label: N('梳理架构'), prompt: N('请只读分析项目，梳理主要模块、数据流与依赖关系，标出相关文件。\n重点关注：') },
] as const;

type CreateInput = Parameters<ReturnType<typeof useApp>['actions']['createTask']>[0];

type Drafts = Map<string, string>;
const DraftContext = createContext<[Drafts, Dispatch<SetStateAction<Drafts>>] | null>(null);

/** 仅在当前窗口保留未发送的文字。附件和权限选择不跨任务复用。 */
export function DraftProvider({ children }: { children: ReactNode }) {
  const { state } = useApp();
  const drafts = useState<Drafts>(() => new Map());
  const [, setDrafts] = drafts;
  useEffect(() => {
    setDrafts((prev) => {
      if (!prev.size) return prev;
      const ids = new Set(['new', ...state.tasks.map((t) => t.id)]);
      const removed = [...prev.keys()].filter((id) => !ids.has(id));
      if (!removed.length) return prev;
      const next = new Map(prev);
      for (const id of removed) next.delete(id);
      return next;
    });
  }, [state.tasks, setDrafts]);
  return <DraftContext.Provider value={drafts}>{children}</DraftContext.Provider>;
}

function useDraft(id: string) {
  const shared = useContext(DraftContext);
  const local = useState<Drafts>(() => new Map());
  const [drafts, update] = shared ?? local;
  const setText = (value: SetStateAction<string>) => update((prev) => {
    const text = typeof value === 'function' ? value(prev.get(id) ?? '') : value;
    const next = new Map(prev);
    if (text) next.set(id, text);
    else next.delete(id);
    return next;
  });
  return [drafts.get(id) ?? '', setText] as const;
}

export function Composer({ mode }: { mode: 'home' | 'task' }) {
  const { state, actions } = useApp();
  const task = mode === 'task' ? state.tasks.find((t) => t.id === state.currentId) : undefined;
  const [text, setText] = useDraft(mode === 'home' ? 'new' : state.currentId);
  const [sup, setSup] = useState<ModelRef | null>(null);
  const [wrk, setWrk] = useState<ModelRef | null>(null);
  const [perm, setPerm] = useState<PermissionMode | null>(null);
  /** 新建任务时选的干活模式；不改就一直用设置里的默认值 */
  const [taskMode, setTaskMode] = useState<TaskMode | null>(null);
  const [confirming, setConfirming] = useState(false);
  /** 建任务时项目里有没提交的改动：等用户选怎么开工 */
  const [dirty, setDirty] = useState<{ files: string[]; input: CreateInput } | null>(null);
  const [busy, setBusy] = useState(false);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const attachmentsRef = useRef<PendingAttachment[]>([]);
  attachmentsRef.current = attachments;
  const uploadControllersRef = useRef(new Map<string, AbortController>());
  const fileInput = useRef<HTMLInputElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    return () => {
      for (const c of uploadControllersRef.current.values()) c.abort();
      uploadControllersRef.current.clear();
      for (const a of attachmentsRef.current) {
        if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
      }
    };
  }, []);

  // 只有手动选过的模型才覆盖设置，修改默认值后首页及时跟随。
  const supValue = mode === 'task' ? task?.models.supervisor ?? null : sup ?? state.settings?.supervisor ?? null;
  const wrkValue = mode === 'task' ? task?.models.worker ?? null : wrk ?? state.settings?.worker ?? null;
  const permValue: PermissionMode = mode === 'task' ? (task?.permissionMode ?? 'auto-edit') : (perm ?? state.settings?.permissionMode ?? 'auto-edit');
  // 干活模式：带队（班头派工、工人动手）还是单干（班头自己带全工具做完）
  const modeValue: TaskMode = mode === 'task' ? (task?.mode ?? 'crew') : (taskMode ?? state.settings?.mode ?? 'crew');
  const project = state.draftProject;
  const running = task?.status === 'running';
  const waiting = task?.status === 'waiting';
  const queued = task?.status === 'queued';
  const ctx = mode === 'task' && task ? (state.context[task.id] ?? null) : null;

  // 当前主模型能不能看图：决定图片附件是否可以发送
  const supModel = supValue ? state.models.find((m) => m.provider === supValue.provider && m.id === supValue.modelId) : undefined;
  const modelAcceptsImages = (supModel?.input ?? ['text']).includes('image');

  /** 把一批文件加入待上传列表（先做大小/数量检查，不合格直接提示，不浪费一次上传） */
  const addFiles = (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    const cur = attachmentsRef.current;
    const room = MAX_ATTACHMENTS - cur.length;
    if (room <= 0) {
      actions.toast(tr('每条消息最多 {MAX_ATTACHMENTS} 个附件', { MAX_ATTACHMENTS }));
      return;
    }
    const accepted = list.slice(0, room);
    if (list.length > room) actions.toast(tr('每条消息最多 {MAX_ATTACHMENTS} 个附件，多余的已忽略', { MAX_ATTACHMENTS }));
    const next: PendingAttachment[] = [];
    for (const f of accepted) {
      const why = checkSize(f);
      if (why) {
        actions.toast(why);
        continue;
      }
      next.push({
        localId: `l_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        name: f.name,
        progress: 0,
        status: 'uploading',
        file: f,
        ...(guessIsImage(f) ? { previewUrl: URL.createObjectURL(f) } : {}),
      });
    }
    if (next.length === 0) return;
    setAttachments((prev) => [...prev, ...next]);
    for (const it of next) void doUpload(it.localId, it.file);
  };

  const doUpload = async (localId: string, file: File) => {
    const ctl = new AbortController();
    uploadControllersRef.current.set(localId, ctl);
    try {
      const meta = await uploadAttachment(
        file,
        (pct) => setAttachments((cur) => cur.map((x) => (x.localId === localId ? { ...x, progress: pct } : x))),
        ctl.signal,
      );
      setAttachments((cur) => cur.map((x) => (x.localId === localId ? { ...x, meta, status: 'done', progress: 100 } : x)));
    } catch (e) {
      if (ctl.signal.aborted) return;
      setAttachments((cur) =>
        cur.map((x) => (x.localId === localId ? { ...x, status: 'error', error: e instanceof Error ? e.message : String(e) } : x)),
      );
    } finally {
      uploadControllersRef.current.delete(localId);
    }
  };

  const removeAttachment = (localId: string) => {
    uploadControllersRef.current.get(localId)?.abort();
    uploadControllersRef.current.delete(localId);
    setAttachments((cur) => {
      const it = cur.find((x) => x.localId === localId);
      if (it?.previewUrl) URL.revokeObjectURL(it.previewUrl);
      return cur.filter((x) => x.localId !== localId);
    });
  };

  const retryAttachment = (localId: string) => {
    setAttachments((cur) => cur.map((x) => (x.localId === localId ? { ...x, status: 'uploading', progress: 0, error: undefined } : x)));
    const it = attachments.find((x) => x.localId === localId);
    if (it) void doUpload(localId, it.file);
  };

  /** 已上传完成的附件 id */
  const readyIds = attachments.filter((a) => a.status === 'done' && a.meta).map((a) => a.meta!.id);
  const uploading = attachments.some((a) => a.status === 'uploading');
  const hasBlockedImage = attachments.some((a) => guessIsImage(a.file) && !modelAcceptsImages);
  const canSend = !uploading && !hasBlockedImage;

  const grow = () => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  };

  // 切回来时文字可能已经有多行。
  useEffect(grow, []);

  const changePerm = (m: PermissionMode) => {
    if (m === 'full' && permValue !== 'full') {
      setConfirming(true);
      return;
    }
    applyPerm(m);
  };
  const applyPerm = (m: PermissionMode) => {
    if (mode === 'task' && task) void actions.updateTask(task.id, { permissionMode: m });
    else setPerm(m);
  };
  const applyTaskMode = (m: TaskMode) => {
    if (mode === 'task' && task) void actions.updateTask(task.id, { mode: m });
    else setTaskMode(m);
  };

  const submit = async () => {
    const prompt = text.trim();
    if (!prompt || busy) return;
    if (uploading) return actions.toast(tr('还有附件在上传，稍等一下'));
    if (hasBlockedImage) return actions.toast(tr('当前班头没有勾选「支持看图」，不能发送图片。请换一个能看图的模型，或在设置里勾选。'));
    setBusy(true);
    try {
      if (mode === 'home') {
        if (!project.trim()) return actions.toast(tr('请先选择或填写项目路径'));
        if (!supValue || !wrkValue) return actions.toast(tr('请先选择班头和工人'));
        const input: CreateInput = {
          prompt,
          projectPath: project.trim(),
          supervisor: supValue,
          worker: wrkValue,
          permissionMode: permValue,
          mode: modeValue,
          ...(readyIds.length > 0 ? { attachmentIds: readyIds } : {}),
        };
        try {
          await actions.createTask(input);
        } catch (e) {
          const files = uncommittedFiles(e);
          // 有没提交的改动：先让用户选怎么开工，输入内容和附件都留着
          if (files) setDirty({ files, input });
          return;
        }
      } else {
        await actions.send(prompt, readyIds.length > 0 ? readyIds : undefined);
      }
      afterSent();
    } catch {
      /* 错误已由 store 弹出提示，保留输入内容 */
    } finally {
      setBusy(false);
    }
  };

  /** 发送成功：清空输入和附件条 */
  const afterSent = () => {
    // 网络请求期间可能已经切回该任务，别清掉新写的草稿。
    setText((latest) => latest === text ? '' : latest);
    setAttachments((cur) => {
      for (const it of cur) if (it.previewUrl) URL.revokeObjectURL(it.previewUrl);
      return [];
    });
    requestAnimationFrame(grow);
  };

  /** 用户在「有没提交的改动」里选好了怎么开工 */
  const createWith = async (workspace: 'isolated' | 'inplace') => {
    if (!dirty) return;
    const input = dirty.input;
    setDirty(null);
    setBusy(true);
    try {
      await actions.createTask({ ...input, workspace });
      afterSent();
    } catch {
      /* 错误已由 store 弹出提示，保留输入内容 */
    } finally {
      setBusy(false);
    }
  };

  const onSup = (v: ModelRef) => (mode === 'task' ? void actions.patchModels({ supervisor: v }) : setSup(v));
  const onWrk = (v: ModelRef) => (mode === 'task' ? void actions.patchModels({ worker: v }) : setWrk(v));

  return (
    <>
      <div
        className="composer-card w-full min-w-0 overflow-hidden rounded-2xl border bg-card"
        onDragOver={(e) => {
          // 只有真的拖了文件才接管，拖文字不影响
          if (Array.from(e.dataTransfer.types).includes('Files')) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          }
        }}
        onDrop={(e) => {
          if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
            e.preventDefault();
            addFiles(e.dataTransfer.files);
          }
        }}
      >
        {mode === 'home' && <ProjectPicker />}
        <textarea
          ref={area}
          value={text}
          rows={mode === 'home' ? 4 : 2}
          aria-label={mode === 'home' ? tr('开发需求') : tr('继续对话')}
          onPaste={(e) => {
            // 剪贴板里有文件才接管；纯文字粘贴保持原行为。
            // 注意：不能只读 clipboardData.files —— Windows 截图工具/QQ/微信给的图片常常只在
            // clipboardData.items 里，只读 files 会「什么都不发生」（用户反馈过）。
            const cd = e.clipboardData;
            const files = filesFromClipboard(cd);
            if (files.length > 0) {
              e.preventDefault();
              addFiles(files);
              return;
            }
            // 只剩一个拿不到的图片链接（从网页复制的富文本片段）：说清楚，别静默
            if (hasUnreachableImage(cd)) {
              e.preventDefault();
              actions.toast(tr('这张图只有地址、没有图片数据，拿不到；请先另存为图片文件再拖进来'));
            }
          }}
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
            mode === 'home'
              ? tr('描述你要完成的开发任务，也可以粘贴图片或拖入文件…')
              : waiting
                ? tr('任务在等你批准，也可以补充一句')
                : running
                  ? tr('插话：会在班头完成当前步骤后送达')
                  : queued
                    ? tr('任务排队中，暂时不能发送')
                    : tr('继续对话，Enter 发送')
          }
          className={`composer-input block w-full min-w-0 resize-none bg-transparent px-4 pb-2 leading-relaxed placeholder:text-fg-faint ${mode === 'home' ? 'min-h-[126px] pt-4 text-[calc(15px*var(--ui-scale,1))]' : 'min-h-[58px] pt-3 text-[calc(14px*var(--ui-scale,1))]'}`}
        />
        <AttachmentStrip
          items={attachments}
          onRemove={removeAttachment}
          onRetry={retryAttachment}
          modelAcceptsImages={modelAcceptsImages}
        />
        <div className="composer-tools">
          <div className="flex flex-wrap items-center gap-1">
            <input
              ref={fileInput}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files) addFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => fileInput.current?.click()}
              title={tr('添加附件（也可以粘贴或拖拽文件）')}
              aria-label={tr('添加附件')}
              className="grid size-9 shrink-0 place-items-center rounded-lg text-fg-subtle hover:bg-hover hover:text-fg"
            >
              <Icon name="paperclip" size={18} />
            </button>
            <ModeSelect value={modeValue} onChange={applyTaskMode} />
            <PermissionSelect value={permValue} onChange={changePerm} />
          </div>
          <div className="composer-models">
            <ModelPicker role="supervisor" hint={tr('班头：拆解、派工、审查')} value={supValue} models={state.models} onChange={onSup} onNeedKey={() => actions.openSettings(true)} />
            <ModelPicker role="worker" hint={tr('工人：执行具体编码')} value={wrkValue} models={state.models} onChange={onWrk} onNeedKey={() => actions.openSettings(true)} />
          </div>
          <div className="composer-actions">
            {ctx && <ContextRing usage={ctx} busy={running} onCompact={() => void actions.compact()} />}
            {mode === 'task' && (running || waiting) && (
              <button
                type="button"
                onClick={() => void actions.abort()}
                title={tr('停止任务')}
                className="flex min-h-9 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-err/40 px-2 text-[calc(12px*var(--ui-scale,1))] text-err hover:bg-err/10"
              >
                <Icon name="stop" size={15} className="fill-current" />{tr('中止')}
              </button>
            )}
            {(!(mode === 'task' && (running || waiting)) || text.trim()) && (
              <button
                type="button"
                onClick={() => void submit()}
                disabled={!text.trim() || busy || queued || !canSend}
                className="flex min-h-9 min-w-9 shrink-0 items-center justify-center gap-1 rounded-lg bg-brand px-2 text-[calc(13px*var(--ui-scale,1))] font-semibold text-brand-fg transition-opacity hover:bg-brand/90 disabled:opacity-50"
                title={tr('发送')}
                aria-label={tr('发送')}
              >
                {mode === 'home' && <span className="px-1">{tr('发送')}</span>}
                {busy ? <span className="spinner" /> : <Icon name="arrowUp" size={17} />}
              </button>
            )}
          </div>
        </div>
      </div>
      {mode === 'home' && (
        <>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[calc(11.5px*var(--ui-scale,1))] text-fg-faint">
            <span className="flex items-center gap-1.5">
              <Icon name="shield" size={14} />{tr('命令使用当前用户权限')}
            </span>
            <span>{tr('Enter 发送 · Shift + Enter 换行')}</span>
          </div>
          <div className="mt-7 flex flex-wrap items-center gap-2" role="group" aria-label={tr('需求模板')}>
            {STARTERS.map((item) => (
              <button
                key={item.icon}
                type="button"
                title={tr(item.prompt)}
                className="flex min-h-10 items-center gap-2 rounded-lg border border-line bg-surface px-3 text-[calc(12.5px*var(--ui-scale,1))] text-fg-subtle hover:border-brand/40 hover:text-fg"
                onClick={() => {
                  setText((prev) => prev ? `${prev}\n${tr(item.prompt)}` : tr(item.prompt));
                  area.current?.focus();
                  requestAnimationFrame(grow);
                }}
              >
                <Icon name={item.icon} size={15} className="text-brand-ink" />{tr(item.label)}
              </button>
            ))}
          </div>
        </>
      )}
      {confirming && (
        <FullAccessConfirm
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            applyPerm('full');
          }}
        />
      )}
      {dirty && (
        <UncommittedDialog
          files={dirty.files}
          onCancel={() => setDirty(null)}
          onIsolated={() => void createWith('isolated')}
          onInplace={() => void createWith('inplace')}
        />
      )}
    </>
  );
}
