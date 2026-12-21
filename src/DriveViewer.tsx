/**
 * 다운로드가 막힌 구글 드라이브 PDF 보기 (보기 전용).
 *
 * 원본 PDF를 받을 수 없으므로 드라이브 미리보기(iframe)를 그대로 쓴다.
 *  - 세로: 미리보기 화면 하나를 그대로 (드라이브의 세로 스크롤)
 *  - 가로: 미리보기를 쪽 높이로 잘라 여러 개 나란히 놓고 좌우로 넘긴다.
 *    드라이브 미리보기는 창이 충분히 높으면 쪽을 창 폭에 맞춰(좌우 여백 16px) 세로로 쌓고
 *    쪽 사이에 15px 간격을 둔다. 그래서 iframe 을 길게 만든 뒤 k번째 쪽 위치만 보이게 잘라 낸다.
 */
import { useEffect, useRef, useState } from 'react'
import { Box } from '@mui/material'
import { drivePreviewUrl } from './driveLink'

export type ScrollDir = 'vertical' | 'horizontal'

const SIDE = 16 // 드라이브 미리보기의 쪽 좌우 여백
const VGAP = 15 // 드라이브 미리보기의 쪽 사이 간격
const GAP = 10 // 나란히 놓은 쪽 사이 간격 (이 앱)
const PAD = 12 // 상자 안쪽 여백

interface Props {
  id: string
  name: string
  /** 쪽 세로/가로 비율 */
  ratio: number
  dir: ScrollDir
  /** 가로일 때 첫 쪽 (0부터) */
  page: number
  /** 가로일 때 한 번에 보일 쪽 수 */
  count: number
  /** 가로일 때 휠로 쪽 넘기기 (+1 다음, -1 이전) */
  onTurn: (delta: number) => void
}

export default function DriveViewer({ id, name, ratio, dir, page, count, onTurn }: Props) {
  const boxRef = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 })
  const wheelAt = useRef(0)

  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    let t: number | undefined
    const ro = new ResizeObserver(() => {
      window.clearTimeout(t)
      t = window.setTimeout(() => setSize({ w: el.clientWidth, h: el.clientHeight }), 120)
    })
    ro.observe(el)
    setSize({ w: el.clientWidth, h: el.clientHeight })
    return () => {
      ro.disconnect()
      window.clearTimeout(t)
    }
  }, [dir]) // 세로/가로를 바꾸면 상자가 새로 생기므로 다시 잰다

  const src = drivePreviewUrl(id)

  if (dir === 'vertical') {
    return (
      <Box ref={boxRef} sx={{ flex: 1, minHeight: 0, bgcolor: '#525659' }}>
        <iframe key={id} title={`${name} 미리보기 (보기 전용)`} src={src} style={{ width: '100%', height: '100%', border: 0, display: 'block' }} allow="fullscreen" />
      </Box>
    )
  }

  // 가로: count 쪽이 상자에 다 들어가는 쪽 크기 (페이지에 맞춤)
  const cw = Math.max(size.w - PAD * 2, 0)
  const ch = Math.max(size.h - PAD * 2, 0)
  const pw = Math.floor(Math.max(Math.min((cw - GAP * (count - 1)) / count, ch / ratio), 0))
  const ph = pw * ratio
  const step = ph + VGAP
  // 보일 마지막 쪽까지 담고, 아래 도구 막대가 잘린 영역 밖으로 가도록 넉넉히
  const frameH = Math.ceil(step * (page + count) + 400)

  return (
    <Box
      ref={boxRef}
      onWheel={(e) => {
        // 휠 한 번에 한 번만 넘긴다
        const d = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX
        if (!d || e.timeStamp - wheelAt.current < 350) return
        wheelAt.current = e.timeStamp
        onTurn(d > 0 ? 1 : -1)
      }}
      sx={{ flex: 1, minHeight: 0, bgcolor: '#525659', overflow: 'hidden', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: `${GAP}px` }}>
      {pw > 40 &&
        Array.from({ length: count }, (_, k) => (
          // 칸마다 iframe 을 유지해서 쪽을 넘길 때 다시 불러오지 않고 위치만 옮긴다
          <Box key={k} sx={{ width: pw, height: ph, flexShrink: 0, position: 'relative', overflow: 'hidden', bgcolor: '#fff', boxShadow: '0 1px 4px rgba(0,0,0,.5)' }}>
            <iframe
              key={id}
              title={`${name} ${page + k + 1}쪽 (보기 전용)`}
              src={src}
              tabIndex={-1}
              // 안에서 스크롤되면 자른 위치가 어긋나므로 iframe 조작은 막는다 (쪽 넘기기는 버튼·방향키·휠)
              style={{ pointerEvents: 'none', position: 'absolute', left: -SIDE, top: -(page + k) * step, width: pw + SIDE * 2, height: frameH, border: 0 }}
            />
          </Box>
        ))}
    </Box>
  )
}
