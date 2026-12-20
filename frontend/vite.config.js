import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icon-180-v5.png', 'icon-192.png', 'icon-512.png', 'icon.svg', 'offline.html'],
      manifest: {
        name: 'YouTube',
        short_name: 'YouTube',
        description: 'Your videos',
        theme_color: '#FF0000',
        background_color: '#ffffff',
        display: 'standalone',
        orientation: 'any',
        start_url: '/',
        scope: '/',
        icons: [
          {
            src: 'icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any'
          },
          {
            src: 'icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any'
          }
        ]
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff,woff2}'],
        navigateFallback: 'index.html',
        navigateFallbackDenylist: [/^\/api\//, /^\/auth\//, /^\/health/],
        runtimeCaching: [
          {
            urlPattern: /^https:\/\/i\.ytimg\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'youtube-thumbnails',
              // Thumbnails are cross-origin no-cors <img> loads → opaque (status 0)
              // responses. Without status 0 here, Workbox silently never caches them,
              // so they're blank offline. Allow opaque so downloaded videos keep thumbs.
              cacheableResponse: { statuses: [0, 200] },
              expiration: { maxEntries: 300, maxAgeSeconds: 60 * 60 * 24 * 30 }
            }
          },
          {
            urlPattern: /^https:\/\/yt3\.ggpht\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'channel-avatars',
              cacheableResponse: { statuses: [0, 200] },
              expiration: { maxEntries: 100, maxAgeSeconds: 60 * 60 * 24 * 30 }
            }
          },
          {
            // Downloaded videos are stored in Cache Storage (kt-offline-v1) under
            // /offline-media/<id>.mp4. rangeRequests:true adds Workbox's
            // RangeRequestsPlugin so iOS Safari's 206 byte-range media requests are
            // served from cache — playing large videos via blob: URLs black-screens
            // on iOS. The <video src> points here instead of a blob URL.
            urlPattern: /\/offline-media\/.*\.mp4$/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'kt-offline-v1',
              rangeRequests: true
            }
          }
        ]
      }
    })
  ],
  server: {
    // Dev server proxy — routes API calls to local backend
    proxy: {
      '/api': 'http://localhost:3001',
      '/auth': 'http://localhost:3001',
      '/health': 'http://localhost:3001'
    }
  }
});
