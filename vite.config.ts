import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  base: './',
  worker: { format: 'es' },
  // Worker에서만 쓰는 pdf-lib를 미리 최적화해 두어야 개발 서버가 도중에 페이지를 새로 고치지 않는다
  optimizeDeps: { include: ['pdf-lib', '@pdf-lib/fontkit', 'pdfjs-dist', 'pdfjs-dist/build/pdf.worker.mjs'] },
  build: { chunkSizeWarningLimit: 1600 },
})
