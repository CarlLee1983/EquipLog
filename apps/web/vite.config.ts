import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

// 開發時 /api 代理到 API；compose 內以 API_PROXY_TARGET 指到 api 容器。
const apiTarget = process.env.API_PROXY_TARGET ?? 'http://127.0.0.1:58080';

export default defineConfig({
  plugins: [vue()],
  server: { port: 5173, proxy: { '/api': apiTarget } },
});
