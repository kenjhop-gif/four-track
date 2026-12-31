import { VitePWA } from 'vite-plugin-pwa';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  base: './', // works at any address, including a GitHub Pages sub-folder
  worker: { format: 'es' },
  build: { target: 'es2022', rollupOptions: { input: ['index.html', 'timing.html'] } },
  plugins: [
    VitePWA({
      registerType: 'prompt',
      injectRegister: false,
      workbox: { globPatterns: ['**/*.{js,css,html,png}'], navigateFallbackDenylist: [/timing\.html/], cleanupOutdatedCaches: true },
      manifest: {
        name: 'Four-Track',
        short_name: 'Four-Track',
        description: 'A personal four-track recorder',
        display: 'standalone',
        orientation: 'portrait',
        start_url: './',
        scope: './',
        background_color: '#1E1F22',
        theme_color: '#1E1F22',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
    }),
  ],
  test: { include: ['tests/unit/**/*.test.ts'] },
});
