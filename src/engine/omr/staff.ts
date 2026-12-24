/** 오선 찾기·지우기와 연결 덩어리(이어진 검은 점 묶음) 처리. 좌표는 픽셀, y는 아래로 갈수록 커진다. */
import { Bitmap } from './raster'

export interface RasterStaff {
  /** 다섯 줄 각각의 중심 y (위에서 아래로) */
  lines: number[]
  /** 줄 두께(px) */
  lw: number
  x0: number
  x1: number
  /** 줄 간격(px) */
  sp: number
}

/** 맨 아래 줄 = 0, 반 칸 = 1 인 위치의 y (실제 줄 위치를 따라 보간) */
export function posY(st: RasterStaff, p: number): number {
  const bottom = st.lines[4]
  if (p >= 0 && p <= 8) {
    const i = Math.floor(p / 2)
    const a = st.lines[4 - i]
    if (p % 2 === 0) return a
    return (a + st.lines[3 - i]) / 2
  }
  return bottom - (p * st.sp) / 2
}

export function yPos(st: RasterStaff, y: number): number {
  return ((st.lines[4] - y) * 2) / st.sp
}

/** 가로로 길게 이어진 줄 다섯 개가 같은 간격으로 놓인 곳을 찾는다. */
export function findStaves(b: Bitmap): RasterStaff[] {
  const minRun = b.w * 0.3
  const rows: { y: number; x0: number; x1: number }[] = []
  for (let y = 0; y < b.h; y++) {
    let best = 0
    let bx0 = 0
    let bx1 = 0
    let run = 0
    const r = y * b.w
    for (let x = 0; x <= b.w; x++) {
      if (x < b.w && b.d[r + x]) run++
      else {
        if (run > best) {
          best = run
          bx0 = x - run
          bx1 = x
        }
        run = 0
      }
    }
    if (best > minRun) rows.push({ y, x0: bx0, x1: bx1 })
  }
  const lines: { y0: number; y1: number; x0: number; x1: number }[] = []
  for (const r of rows) {
    const l = lines[lines.length - 1]
    if (l && r.y === l.y1 + 1 && Math.abs(r.x0 - l.x0) < 40) {
      l.y1 = r.y
      l.x0 = Math.min(l.x0, r.x0)
      l.x1 = Math.max(l.x1, r.x1)
    } else lines.push({ y0: r.y, y1: r.y, x0: r.x0, x1: r.x1 })
  }
  // 빔처럼 두꺼운 것은 줄이 아니다
  const thin = lines.filter((l) => l.y1 - l.y0 + 1 <= 4)
  const out: RasterStaff[] = []
  for (let i = 0; i + 4 < thin.length; ) {
    const g = thin.slice(i, i + 5)
    const c = g.map((l) => (l.y0 + l.y1) / 2)
    const gaps = [0, 1, 2, 3].map((k) => c[k + 1] - c[k])
    const ok =
      Math.min(...gaps) > 12 && Math.max(...gaps) < 40 && Math.max(...gaps) - Math.min(...gaps) <= 2.5 && g.every((l) => Math.abs(l.x0 - g[0].x0) < 12)
    if (!ok) {
      i++
      continue
    }
    const th = g.map((l) => l.y1 - l.y0 + 1).sort((a, z) => a - z)
    out.push({
      lines: c,
      lw: th[2],
      x0: Math.min(...g.map((l) => l.x0)),
      x1: Math.max(...g.map((l) => l.x1)),
      sp: (c[4] - c[0]) / 4,
    })
    i += 5
  }
  return out
}

/** 오선만 지운 그림: 줄 자리의 세로 두께가 줄 두께만큼인 곳만 지워 겹친 기호는 남긴다. */
export function removeStaffLines(b: Bitmap, staves: RasterStaff[]): Bitmap {
  const o = b.clone()
  const { w, h } = b
  for (const st of staves) {
    for (const cy of st.lines) {
      const t = Math.round(cy - (st.lw - 1) / 2)
      for (let x = Math.max(0, st.x0 - 2); x < Math.min(w, st.x1 + 2); x++) {
        let a = t
        while (a > 0 && b.d[(a - 1) * w + x]) a--
        if (!b.d[a * w + x]) a++
        let z = t + st.lw - 1
        while (z + 1 < h && b.d[(z + 1) * w + x]) z++
        if (z - a + 1 <= st.lw + 1) for (let y = a; y <= z; y++) o.d[y * w + x] = 0
      }
    }
  }
  return o
}

export interface Blob {
  x0: number
  y0: number
  x1: number // 포함하지 않는 끝
  y1: number
  n: number
  /** 픽셀 번호(y*w+x) 목록 */
  px: number[]
}

/** 8방향으로 이어진 덩어리들 */
export function blobs(b: Bitmap, x0 = 0, y0 = 0, x1 = b.w, y1 = b.h): Blob[] {
  const { w } = b
  const base = y0 * w
  const seen = new Uint8Array(Math.max(0, y1 - y0) * w)
  const out: Blob[] = []
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      const s = y * w + x
      if (!b.d[s] || seen[s - base]) continue
      const px = [s]
      seen[s - base] = 1
      const g: Blob = { x0: x, y0: y, x1: x + 1, y1: y + 1, n: 0, px }
      for (let k = 0; k < px.length; k++) {
        const q = px[k]
        const qx = q % w
        const qy = (q - qx) / w
        if (qx < g.x0) g.x0 = qx
        if (qx >= g.x1) g.x1 = qx + 1
        if (qy < g.y0) g.y0 = qy
        if (qy >= g.y1) g.y1 = qy + 1
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const nx = qx + dx
            const ny = qy + dy
            if (nx < x0 || ny < y0 || nx >= x1 || ny >= y1) continue
            const t = ny * w + nx
            if (b.d[t] && !seen[t - base]) {
              seen[t - base] = 1
              px.push(t)
            }
          }
      }
      g.n = px.length
      out.push(g)
    }
  return out
}

export function blobBitmap(b: { w: number }, g: Blob): Bitmap {
  const o = new Bitmap(g.x1 - g.x0, g.y1 - g.y0)
  for (const q of g.px) {
    const x = q % b.w
    o.d[((q - x) / b.w - g.y0) * o.w + x - g.x0] = 1
  }
  return o
}
