/** pdf.js로 한 쪽(또는 두 쪽·세 쪽)을 미리보기 영역에 맞춰(페이지 전체가 보이게) 나란히 그린다. */
import { useEffect, useRef, useState } from 'react'
import { Box } from '@mui/material'
import * as pdfjs from 'pdfjs-dist'
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

/** PDF 바이트 -> pdf.js 문서 (pdf.js가 버퍼를 가져가므로 복사본을 넘긴다) */
export function loadPdf(bytes: Uint8Array): Promise<PDFDocumentProxy> {
  return pdfjs.getDocument({ data: bytes.slice() }).promise
}

interface Props {
  doc: PDFDocumentProxy | null
  page: number // 첫 쪽 (0부터)
  count: number // 한 번에 보여 줄 쪽 수 (1~3)
}

const GAP = 10 // 쪽 사이 간격(px)

export default function PdfPreview({ doc, page, count }: Props) {
  const boxRef = useRef<HTMLDivElement>(null)
  const canvasRefs = useRef<(HTMLCanvasElement | null)[]>([])
  const [size, setSize] = useState({ w: 0, h: 0 })

  // 창 크기 변화 감지 (원본: <Configure> 후 120ms 뒤 다시 그리기)
  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    let t: ReturnType<typeof setTimeout> | undefined
    const ro = new ResizeObserver(() => {
      clearTimeout(t)
      t = setTimeout(() => setSize({ w: el.clientWidth, h: el.clientHeight }), 120)
    })
    ro.observe(el)
    setSize({ w: el.clientWidth, h: el.clientHeight })
    return () => {
      clearTimeout(t)
      ro.disconnect()
    }
  }, [])

  // 실제로 그릴 쪽 번호들
  const first = doc ? Math.max(0, Math.min(page, doc.numPages - 1)) : 0
  const shown = doc ? Array.from({ length: count }, (_, k) => first + k).filter((p) => p < doc.numPages) : []
  const shownKey = shown.join(',')

  useEffect(() => {
    if (!doc || size.w <= 0 || size.h <= 0 || !shownKey) return
    const nums = shownKey.split(',').map(Number)
    let cancelled = false
    const tasks: RenderTask[] = []
    ;(async () => {
      const pages: PDFPageProxy[] = await Promise.all(nums.map((p) => doc.getPage(p + 1)))
      if (cancelled) return
      // 페이지에 맞춤: 모든 쪽에 같은 배율을 쓰고, 가로(쪽 폭의 합)·세로(가장 큰 쪽 높이) 중 빡빡한 쪽에 맞춘다
      const bases = pages.map((p) => p.getViewport({ scale: 1 }))
      const cw = Math.max(size.w - 20 - GAP * (pages.length - 1), 100)
      const ch = Math.max(size.h - 20, 100)
      const fit = Math.min(cw / bases.reduce((s, v) => s + v.width, 0), ch / Math.max(...bases.map((v) => v.height)))
      const dpr = window.devicePixelRatio || 1
      pages.forEach((p, k) => {
        const canvas = canvasRefs.current[k]
        if (!canvas) return
        const vp = p.getViewport({ scale: fit * dpr })
        canvas.width = Math.floor(vp.width)
        canvas.height = Math.floor(vp.height)
        canvas.style.width = `${Math.floor(vp.width / dpr)}px`
        canvas.style.height = `${Math.floor(vp.height / dpr)}px`
        const task = p.render({ canvasContext: canvas.getContext('2d')!, viewport: vp })
        tasks.push(task)
        task.promise.catch(() => {
          /* 다른 쪽으로 바뀌어 취소됨 */
        })
      })
    })()
    return () => {
      cancelled = true
      tasks.forEach((t) => t.cancel())
    }
  }, [doc, shownKey, size])

  return (
    <Box
      ref={boxRef}
      sx={{ flex: 1, overflow: 'hidden', bgcolor: '#d9d9d9', p: '10px', minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: `${GAP}px` }}
    >
      {shown.map((p, k) => (
        <canvas
          key={`${k}-${p}`}
          ref={(el) => {
            canvasRefs.current[k] = el
          }}
          style={{ display: 'block', background: '#fff', boxShadow: '0 1px 4px rgba(0,0,0,.3)' }}
        />
      ))}
    </Box>
  )
}
