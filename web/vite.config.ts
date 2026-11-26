import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// 开发时把 /api 和 /ws 代理到本地后端。不改 Host，后端按 localhost 放行。
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:3737',
      '/ws': { target: 'ws://127.0.0.1:3737', ws: true },
    },
  },
});
