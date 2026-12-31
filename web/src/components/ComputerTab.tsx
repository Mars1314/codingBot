import { useState } from 'react';
import { api } from '../api';
import { useApp } from '../store';
import { isDesktop } from '../platform';
import { tr } from '../i18n';

const errOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 设置里的「操控电脑」：总开关和它会做什么、不会做什么 */
export function ComputerTab() {
  const { state, actions } = useApp();
  const s = state.settings!;
  const on = s.computerUse?.enabled === true;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const windows = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent);
  const supported = isDesktop() && windows;
  const save = async (enabled: boolean) => {
    setBusy(true);
    setErr('');
    try {
      await api('PUT', '/api/settings', { ...s, computerUse: { enabled } });
      await actions.reload();
    } catch (e) {
      setErr(errOf(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-label={tr('操控电脑')} className="space-y-3">
      <h3 className="text-[calc(14px*var(--ui-scale,1))] font-medium">{tr('操控电脑')}</h3>
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-1" checked={on} disabled={busy || (!supported && !on)} onChange={(e) => void save(e.target.checked)} />
        <span>
          <span className="text-[calc(13px*var(--ui-scale,1))]">{tr('让码班操控这台电脑上的软件')}</span>
          <span className="mt-0.5 block text-[calc(12px*var(--ui-scale,1))] leading-relaxed text-fg-subtle">
            {supported
              ? tr('打开后，班头和工人能读桌面软件窗口里的控件、点按钮、填表、按快捷键、截图，在几个软件之间搬数据（Office、WPS、记事本、资源管理器、各种客户端）。网页仍然用内置浏览器，文件和命令仍然走原来的工具。')
              : tr('只有 Windows 上的码班桌面版能用。')}
          </span>
        </span>
      </label>
      <ul className="ml-6 list-disc space-y-1 pl-4 text-[calc(12px*var(--ui-scale,1))] leading-relaxed text-fg-subtle">
        <li>{tr('先用控件自己的接口：不动鼠标，窗口在后面也能点；有些老式程序会因此被切到前台，你正在用电脑时码班会马上把前台还给你。不行才用真鼠标键盘；要用真鼠标键盘时，你正在用电脑就先等一下。')}</li>
        <li>{tr('列窗口、读控件、截图不用审批；别的操作按任务的权限模式：「每次询问」和「自动编辑」下会先问你，点「本任务内都允许」后这个任务里不再问。')}</li>
        <li>{tr('发送、删除、付款、提交这类撤不回的操作，每次都会在对话里请你点「允许」，不管任务是什么权限模式。')}</li>
        <li>{tr('码班自己的窗口、命令行、密码管理器、系统安全设置不让操作。')}</li>
        <li>{tr('操作时屏幕上方有一条提示，要点的地方会亮一圈。按 Ctrl+Alt+Esc 或点提示上的「停止」随时停下，你在对话里回复以后才会继续。')}</li>
        <li>{tr('截图只截被操作的那个窗口，只在任务用的模型能看图时才发给模型服务商；读到的控件文字一样会发给模型。')}</li>
      </ul>
      {err && <div className="text-[calc(12px*var(--ui-scale,1))] text-err">{err}</div>}
    </section>
  );
}
