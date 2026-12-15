import { createContext, useContext, useLayoutEffect, useState } from 'react';
import type { ReactNode } from 'react';

interface RunSelection {
  id: string;
  scroll: boolean;
}

function useSelection() {
  const [selection, setSelection] = useState<RunSelection | null>(null);
  useLayoutEffect(() => {
    if (!selection?.scroll) return;
    // 先让 React 展开工单并清除可能遮住它的筛选，再把焦点移到标题。
    document.getElementById(`run-toggle-${selection.id}`)?.focus({ preventScroll: true });
    document.getElementById(`run-${selection.id}`)?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, [selection]);
  return {
    selectedId: selection?.id,
    select: (id: string | null, scroll = false) => setSelection(id ? { id, scroll } : null),
  };
}

const Navigation = createContext<ReturnType<typeof useSelection> | null>(null);

/** 一次聚焦一个工单。侧栏、依赖链接和时间线使用相同的选择状态。 */
export function RunNavigation({ children }: { children: ReactNode }) {
  return <Navigation.Provider value={useSelection()}>{children}</Navigation.Provider>;
}

export function useRunNavigation() {
  const shared = useContext(Navigation);
  const local = useSelection();
  return { ...(shared ?? local), standalone: !shared };
}
