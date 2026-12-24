import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { isDesktop } from './platform';
import { AppProvider } from './store';
import './styles.css';

// 桌面版顶上是自定义标题栏（拖动区域 + 系统按钮），弹窗要让开它，见 styles.css 的 .modal-backdrop
if (isDesktop()) document.documentElement.classList.add('desktop-app');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppProvider>
      <App />
    </AppProvider>
  </StrictMode>,
);
