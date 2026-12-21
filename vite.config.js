import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  base: '/',
  server: { proxy: { '/api': 'http://localhost:3001' } },
  plugins: [
    {
      name: 'patch-html2canvas-modern-colors',
      transform(code, id) {
        if (id.includes('html2canvas')) {
          return code.replace(
            /throw new Error\(["']Attempting to parse an unsupported color function [^"']+["']\);?/g,
            'return COLORS.TRANSPARENT;'
          )
        }
      }
    },
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['*.png', '*.svg', '*.ico'],
      manifest: {
        name: 'EdgeX Digital POS',
        short_name: 'EdgeX POS',
        description: 'Point of Sale system for retail shops',
        theme_color: '#2563eb',
        background_color: '#ffffff',
        display: 'standalone',
        orientation: 'portrait-primary',
        scope: '/',
        start_url: '/',
        icons: [
          {
            src: '/edgex_pos_logo_platform.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any maskable'
          },
          {
            src: '/edgex_pos_logo_platform.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any maskable'
          }
        ]
      },
      workbox: {
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: true,
        // Allow larger bundles (jsPDF + html2canvas increase bundle size)
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024, // 5 MiB
        // Cache all app assets (JS bundles, CSS, HTML)
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2,traineddata.gz}'],
        // Don't cache these (they change dynamically)
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/api/]
      },
      devOptions: {
        // Enable SW in dev mode so you can test offline locally
        enabled: false
      }
    })
  ],
  build: {
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        // Tesseract appends the language filename to its model directory.
        assetFileNames: asset => asset.name === 'eng.traineddata.gz'
          ? 'assets/ocr-[hash]/eng.traineddata.gz'
          : 'assets/[name]-[hash][extname]',
        manualChunks(id) {
          if (id.includes('node_modules')) {
            if (id.includes('xlsx') || id.includes('jspdf') || id.includes('html2canvas')) {
              return 'vendor-exports'
            }
            if (id.includes('@supabase') || id.includes('dexie')) {
              return 'vendor-db'
            }
          }
        }
      }
    }
  }
})
