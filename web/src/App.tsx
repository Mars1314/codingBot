import { Home } from './components/Home';
import { QuitConfirmDialog } from './components/QuitConfirmDialog';
import { SettingsDialog } from './components/SettingsDialog';
import { Sidebar } from './components/Sidebar';
import { TaskView } from './components/TaskView';
import { useApp } from './store';

export function App() {
  const { state } = useApp();
  return (
    <div className="flex h-full bg-app text-fg">
      <Sidebar />
      <main className="m-2 ml-0 flex min-w-0 flex-1 rounded-xl border border-line bg-app">{state.currentId === 'new' ? <Home /> : <TaskView />}</main>
      {state.settingsOpen && <SettingsDialog />}
      <QuitConfirmDialog />
      {state.toast && <div className="fixed bottom-6 left-1/2 z-50 max-w-[560px] -translate-x-1/2 rounded-lg border border-line-strong bg-card px-4 py-2 text-[13px] shadow-xl">{state.toast}</div>}
    </div>
  );
}
