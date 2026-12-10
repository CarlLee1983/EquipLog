import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

// 開發時 /api 代理到 API；compose 內以 API_PROXY_TARGET 指到 api 容器。
const apiTarget = process.env.API_PROXY_TARGET ?? 'http://127.0.0.1:58080';

export default defineConfig({
  plugins: [
    vue(),
    VitePWA({
      // prompt 模式：新版 Service Worker 等使用者確認才接手，不自動重載。
      registerType: 'prompt',
      manifest: {
        name: '巡機簿',
        short_name: '巡機簿',
        lang: 'zh-Hant',
        start_url: '/tech',
        scope: '/',
        display: 'standalone',
        background_color: '#ffffff',
        theme_color: '#1f4e79',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
        ],
      },
      workbox: {
        // 單頁應用：導覽請求回 index.html（離線冷啟動可開），但 /api 一律不攔（QR 貼紙等頁面要走網路）。
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/api\//],
        cleanupOutdatedCaches: true,
      },
    }),
  ],
  server: { port: 5173, proxy: { '/api': apiTarget } },
  // e2e 以 build + preview 驗證 Service Worker，API 代理與開發伺服器相同。
  preview: { proxy: { '/api': apiTarget } },
});
