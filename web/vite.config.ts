import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// 开发时把 /api 和 /ws 代理到本地后端。不改 Host，后端按 localhost 放行。
// 注意：Vite 8 里字符串写法（'/api': 'http://...'）会默认 changeOrigin: true，把 Host 改成后端端口，
// 后端的同源检查（Origin 的端口要和 Host 一致）会拒绝所有 PUT / POST，所以这里显式写 changeOrigin: false。
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:3737', changeOrigin: false },
      '/ws': { target: 'ws://127.0.0.1:3737', ws: true, changeOrigin: false },
    },
  },
});
