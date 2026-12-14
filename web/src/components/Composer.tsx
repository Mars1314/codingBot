import { useEffect, useRef, useState } from 'react';
import { uncommittedFiles } from '../api';
import { useApp } from '../store';
import { isDesktop } from '../platform';
import type { ModelRef, PermissionMode, TaskMode } from '../types';
import { filesFromClipboard, hasUnreachableImage } from '../clipboardFiles';
import { ContextRing } from './ContextRing';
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

const MODE_LABEL: Record<PermissionMode, string> = { ask: '每次询问', 'auto-edit': '自动编辑', full: '完全访问' };
const MODE_HINT: Record<PermissionMode, string> = {
  ask: '改文件、跑命令都要你批准',
  'auto-edit': '改文件自动，跑命令要批准',
  full: '都不询问。仅在你信任任务时使用',
};

/** 切到完全访问前的二次确认（参照 ZCode）。 */
function FullAccessConfirm({ onCancel, onConfirm }: { onCancel: () => void; onConfirm: () => void }) {
  const [checked, setChecked] = useState(false);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="w-full max-w-[440px] rounded-2xl border border-line-strong bg-card p-5 shadow-2xl" role="dialog" aria-label="完全访问确认">
        <div className="mb-2 text-[15px] font-medium">开启完全访问？</div>
        <div className="mb-3 space-y-1.5 text-[13px] leading-relaxed text-fg-subtle">
          <p>工人将可以不经批准地修改文件、执行任意命令。</p>
          <p>命令以你当前的 Windows 用户权限运行；git worktree 不是沙箱，不能阻止误删或对外发请求。</p>
          <p>建议只在隔离环境或你完全信任的任务里使用。</p>
        </div>
        <label className="mb-4 flex items-center gap-2 text-[13px]">
          <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
          我已了解风险
        </label>
        <div className="flex justify-end gap-2">
          <button className="rounded-lg px-3 py-1.5 text-[12px] text-fg-subtle hover:bg-hover" onClick={onCancel}>
            取消
          </button>
          <button
            className="rounded-lg bg-err px-3 py-1.5 text-[12px] font-medium text-white disabled:opacity-40"
            disabled={!checked}
            onClick={onConfirm}
          >
            开启完全访问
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
  const shown = files.slice(0, 8);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="w-full max-w-[480px] rounded-2xl border border-line-strong bg-card p-5 shadow-2xl" role="dialog" aria-label="项目里有没提交的改动">
        <div className="mb-2 text-[15px] font-medium">项目里有 {files.length >= 50 ? '50 个以上' : `${files.length} 个`}还没提交的改动</div>
        <ul className="mb-3 max-h-[140px] overflow-auto rounded-lg border border-line bg-app px-3 py-2 font-mono text-[12px] text-fg-subtle">
          {shown.map((f) => (
            <li key={f} className="truncate">
              {f}
            </li>
          ))}
          {files.length > shown.length && <li className="text-fg-faint">……还有 {files.length - shown.length} 个</li>}
        </ul>
        <div className="mb-4 space-y-1.5 text-[13px] leading-relaxed text-fg-subtle">
          <p>
            <span className="text-fg">隔离开工</span>：在独立的 worktree 里从最后一次提交开始做，工人看不到这些改动，合并回来时可能冲突。
          </p>
          <p>
            <span className="text-fg">直接在原目录里改</span>：能看到这些改动，但不隔离，工人的修改直接落在你的文件上；同一目录里多个任务改到同一个文件时会自动排队，不会互相覆盖。
          </p>
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <button className="min-h-[28px] rounded-lg px-3 text-[12px] text-fg-subtle hover:bg-hover" onClick={onCancel}>
            取消，我先提交
          </button>
          <button className="min-h-[28px] rounded-lg border border-line-strong px-3 text-[12px] hover:bg-hover" onClick={onIsolated}>
            隔离开工（不带这些改动）
          </button>
          <button className="min-h-[28px] rounded-lg bg-brand px-3 text-[12px] font-medium text-white" onClick={onInplace}>
            直接在原目录里改
          </button>
        </div>
      </div>
    </div>
  );
}

const TASK_MODE_LABEL: Record<TaskMode, string> = { crew: '带队', solo: '单干' };
const TASK_MODE_HINT: Record<TaskMode, string> = {
  crew: '班头出方案、写工单、派工，工人动手，班头按 diff 验收（大活、可并行的活）',
  solo: '班头自己带全工具一口气做完，不派工（小活、一处改动）',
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
        title="干活模式：带队（班头派工、工人动手）/ 单干（班头自己动手）"
        className="flex min-h-[26px] shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 text-[11px] text-fg-subtle hover:bg-hover"
      >
        {TASK_MODE_LABEL[value]}
        <span className="text-[9px]">▴</span>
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
            <span className="text-[12px]">{TASK_MODE_LABEL[m]}</span>
            <span className="text-[11px] text-fg-faint">{TASK_MODE_HINT[m]}</span>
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
        title="工人的权限模式"
        className={`flex min-h-[26px] shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 text-[11px] hover:bg-hover ${value === 'full' ? 'text-warn' : 'text-fg-subtle'}`}
      >
        {value === 'full' ? '⚠ ' : ''}
        {MODE_LABEL[value]}
        <span className="text-[9px]">▴</span>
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
            <span className="text-[12px]">{MODE_LABEL[m]}</span>
            <span className="text-[11px] text-fg-faint">{MODE_HINT[m]}</span>
          </button>
        ))}
      </Popover>
    </div>
  );
}

type CreateInput = Parameters<ReturnType<typeof useApp>['actions']['createTask']>[0];

export function Composer({ mode }: { mode: 'home' | 'task' }) {
  const { state, actions } = useApp();
  const task = mode === 'task' ? state.tasks.find((t) => t.id === state.currentId) : undefined;
  const [text, setText] = useState('');
  const [sup, setSup] = useState<ModelRef | null>(null);
  const [wrk, setWrk] = useState<ModelRef | null>(null);
  const [perm, setPerm] = useState<PermissionMode | null>(null);
  /** 新建任务时选的干活模式；不改就一直用设置里的默认值 */
  const [taskMode, setTaskMode] = useState<TaskMode | null>(null);
  const [confirming, setConfirming] = useState(false);
  /** 建任务时项目里有没提交的改动：等用户选怎么开工 */
  const [dirty, setDirty] = useState<{ files: string[]; input: CreateInput } | null>(null);
  const [busy, setBusy] = useState(false);
  const [manual, setManual] = useState(false);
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

  // 首页：默认值取自全局设置，用户在这里改动只影响将要创建的任务
  useEffect(() => {
    if (mode === 'home' && state.settings) {
      setSup((v) => v ?? state.settings!.supervisor);
      setWrk((v) => v ?? state.settings!.worker);
    }
  }, [mode, state.settings]);

  const supValue = mode === 'task' ? (task?.models.supervisor ?? null) : sup;
  const wrkValue = mode === 'task' ? (task?.models.worker ?? null) : wrk;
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
      actions.toast(`每条消息最多 ${MAX_ATTACHMENTS} 个附件`);
      return;
    }
    const accepted = list.slice(0, room);
    if (list.length > room) actions.toast(`每条消息最多 ${MAX_ATTACHMENTS} 个附件，多余的已忽略`);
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
    if (uploading) return actions.toast('还有附件在上传，稍等一下');
    if (hasBlockedImage) return actions.toast('当前班头没有勾选「支持看图」，不能发送图片。请换一个能看图的模型，或在设置里勾选。');
    setBusy(true);
    try {
      if (mode === 'home') {
        if (!project.trim()) return actions.toast('请先选择或填写项目路径');
        if (!sup || !wrk) return actions.toast('请先选择班头和工人');
        const input: CreateInput = {
          prompt,
          projectPath: project.trim(),
          supervisor: sup,
          worker: wrk,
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
    setText('');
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
    <div
        className="composer-card elev w-full min-w-0 overflow-hidden rounded-[22px] border border-line bg-card transition-shadow duration-200 focus-within:border-line-strong focus-within:shadow-[0_10px_44px_-14px_rgba(14,165,233,0.28)]"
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
      {mode === 'home' && (
        <div className="flex items-center gap-2 border-b border-line px-3 py-2 text-[12px]">
          <span className="shrink-0 text-fg-subtle">项目</span>
          <select
            value={state.projects.some((p) => p.path === project) ? project : ''}
            onChange={(e) => {
              if (e.target.value === '__pick__') {
                if (isDesktop()) void actions.pickFolder();
                else setManual(true);
                return;
              }
              if (e.target.value === '__manual__') return setManual(true);
              actions.setDraftProject(e.target.value);
            }}
            className="min-w-0 max-w-[280px] shrink-0 rounded-md border border-line bg-app px-1.5 py-1 text-[12px]"
          >
            <option value="">{project ? project : '选择最近项目'}</option>
            {state.projects.map((p) => (
              <option key={p.path} value={p.path}>
                {p.name}（{p.taskCount}）
              </option>
            ))}
            <option value="__pick__">{isDesktop() ? '打开文件夹…' : '填写路径…'}</option>
            {isDesktop() && <option value="__manual__">手动输入路径…</option>}
          </select>
          {(manual || !isDesktop() || !state.projects.some((p) => p.path === project)) && (
            <input
              value={project}
              onChange={(e) => actions.setDraftProject(e.target.value)}
              placeholder="项目目录的完整路径，例如 D:\code\my-app"
              className="min-h-7 min-w-0 flex-1 bg-transparent placeholder:text-fg-faint"
            />
          )}
          {isDesktop() && (
            <button type="button" onClick={() => void actions.pickFolder()} className="flex min-h-7 shrink-0 items-center rounded px-2 text-fg-subtle hover:bg-hover" title="选择文件夹">
              浏览…
            </button>
          )}
        </div>
      )}
      <textarea
        ref={area}
        value={text}
        rows={mode === 'home' ? 3 : 2}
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
            actions.toast('这张图只有地址、没有图片数据，拿不到；请先另存为图片文件再拖进来');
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
            ? '描述你要完成的开发任务，Enter 发送，Shift+Enter 换行'
            : waiting
              ? '任务在等你批准；也可以补充一句'
              : running
                ? '插话：会在班头完成当前步骤后送达'
                : queued
                  ? '任务排队中，暂时不能发送'
                  : '继续对话，Enter 发送'
        }
        className="composer-input block w-full min-w-0 resize-none bg-transparent px-4 pb-1 pt-3 outline-none placeholder:text-fg-faint focus:outline-none focus-visible:outline-none"
      />
      <AttachmentStrip
        items={attachments}
        onRemove={removeAttachment}
        onRetry={retryAttachment}
        modelAcceptsImages={modelAcceptsImages}
      />
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2 pb-2 pt-1">
        {/* 左侧这组控件不能比内容还窄：min-w-max 让它至少放得下自己。窄到放不下时（如 1280 宽且有右侧信息栏），
            工具栏换行成两排，而不是压到右边那组按钮上叠成一团 */}
        <div className="flex min-w-max flex-1 items-center gap-1">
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
            title="添加附件（也可以粘贴或拖拽文件）"
            aria-label="添加附件"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[15px] text-fg-subtle hover:bg-hover"
          >
            ＋
          </button>
          <PermissionSelect value={permValue} onChange={changePerm} />
          <ModeSelect value={modeValue} onChange={applyTaskMode} />
            {/* 这行字太长会把右边的按钮挤掉：窄屏只留 ⚠，完整说明放 hover */}
            <span
              className="shrink-0 px-1 text-[11px] text-warn"
              title="工人执行的命令以当前用户权限运行，git worktree 不是沙箱"
            >
              ⚠<span className="hidden xl:inline"> 以当前用户权限运行</span>
            </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {ctx && (
            <span className="shrink-0">
              <ContextRing usage={ctx} busy={running} onCompact={() => void actions.compact()} />
            </span>
          )}
          <ModelPicker label="班" hint="班头：拆解、派工、审查" value={supValue} models={state.models} onChange={onSup} onNeedKey={() => actions.openSettings(true)} />
          <ModelPicker label="工" hint="工人：执行具体编码" value={wrkValue} models={state.models} onChange={onWrk} onNeedKey={() => actions.openSettings(true)} />
          {mode === 'task' && (running || waiting) && (
            <button
              type="button"
              onClick={() => void actions.abort()}
              title="停止任务"
              className="ml-1 flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-err/60 px-2.5 text-[12px] text-err hover:bg-err/10"
            >
              ■ 停止
            </button>
          )}
          {(!(mode === 'task' && (running || waiting)) || text.trim()) && (
            <button
              type="button"
              onClick={() => void submit()}
              disabled={!text.trim() || busy || queued || !canSend}
              className="ml-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-fg text-[14px] font-bold text-app disabled:bg-surface disabled:text-fg-faint"
              title="发送"
            >
              ↑
            </button>
          )}
        </div>
      </div>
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
    </div>
  );
}
