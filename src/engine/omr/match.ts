/** 템플릿(기호 모양) 확대·축소와 겹쳐 보기. */
import { Bitmap } from './raster'
import { TEMPLATES } from './templates'

export interface Template {
  name: string
  b: Bitmap
  /** 검정이어야 하는 점 */
  black: Int16Array
  /** 가장자리를 한 겹 벗긴 속 (굵은 기호용) */
  core: Int16Array
  /** 흰색이어야 하는 점(기호에서 2픽셀 이상 떨어진 네모 안쪽) */
  white: Int16Array
  /** 좌우가 검정으로 막힌 구멍 안쪽의 흰 점 (2분·온음표 머리용) */
  hole: Int16Array
}

const raw = new Map<string, Bitmap>()
function rawTemplate(name: string): Bitmap {
  let b = raw.get(name)
  if (!b) {
    const [w, h, s] = TEMPLATES[name]
    const bin = atob(s)
    b = new Bitmap(w, h)
    for (let i = 0; i < w * h; i++) b.d[i] = (bin.charCodeAt(i >> 3) >> (7 - (i & 7))) & 1
    raw.set(name, b)
  }
  return b
}

/** 넓이 비율로 크기를 바꾼 흑백 그림 */
export function resize(b: Bitmap, w: number, h: number): Bitmap {
  if (w === b.w && h === b.h) return b
  const o = new Bitmap(w, h)
  const N = 3
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let s = 0
      for (let j = 0; j < N; j++)
        for (let i = 0; i < N; i++) s += b.get(Math.floor(((x + (i + 0.5) / N) * b.w) / w), Math.floor(((y + (j + 0.5) / N) * b.h) / h))
      o.d[y * w + x] = s * 2 >= N * N ? 1 : 0
    }
  return o
}

/** 상하좌우로 (rx, ry) 픽셀만큼 부풀린다. 검은 점이 드문 그림에 맞춘 방식. ya~yb 줄만 처리할 수 있다. */
export function dilate(b: Bitmap, rx: number, ry = rx, ya = 0, yb = b.h): Bitmap {
  const { w, h, d } = b
  const o = new Bitmap(w, h)
  for (let y = ya; y < yb; y++) {
    const r = y * w
    for (let x = 0; x < w; x++) {
      if (!d[r + x]) continue
      // 가로로 이어진 줄을 한꺼번에 칠한다
      let z = x + 1
      while (z < w && d[r + z]) z++
      const x0 = x - rx < 0 ? 0 : x - rx
      const x1 = z + rx > w ? w : z + rx
      for (let j = Math.max(0, y - ry); j <= Math.min(h - 1, y + ry); j++) o.d.fill(1, j * w + x0, j * w + x1)
      x = z
    }
  }
  return o
}

const cache = new Map<string, Template>()
export function template(name: string, scale: number): Template {
  const key = `${name}@${scale.toFixed(3)}`
  let t = cache.get(key)
  if (t) return t
  const r = rawTemplate(name)
  const b = resize(r, Math.max(1, Math.round(r.w * scale)), Math.max(1, Math.round(r.h * scale)))
  const fat = dilate(b, 1)
  const black: number[] = []
  const core: number[] = []
  const white: number[] = []
  const hole: number[] = []
  // 앞쪽 점 몇 개만 보고도 틀린 자리를 빨리 버릴 수 있게 순서를 흩어 놓는다
  const n = b.w * b.h
  let step = Math.floor(n * 0.618) | 1
  const gcd = (a: number, c: number): number => (c ? gcd(c, a % c) : a)
  while (gcd(step, n) !== 1) step += 2
  for (let k = 0, i = 0; k < n; k++, i = (i + step) % n) {
    const x = i % b.w
    const y = (i - x) / b.w
    if (b.d[i]) {
      black.push(x, y)
      if (b.get(x - 1, y) && b.get(x + 1, y) && b.get(x, y - 1) && b.get(x, y + 1)) core.push(x, y)
    } else {
      if (!fat.d[i]) white.push(x, y)
      let l = false
      let r = false
      for (let q = 0; q < b.w; q++) if (b.d[y * b.w + q]) q < x ? (l = true) : (r = true)
      // 가운데 줄은 덧줄이 지나갈 수 있어 뺀다
      if (l && r && Math.abs(y - (b.h - 1) / 2) > 1.5 && !b.get(x - 1, y) && !b.get(x + 1, y)) hole.push(x, y)
    }
  }
  t = { name, b, black: Int16Array.from(black), core: Int16Array.from(core), white: Int16Array.from(white), hole: Int16Array.from(hole) }
  cache.set(key, t)
  return t
}

/** 점 좌표를 그림 폭에 맞춘 번호 차이로 바꾼 것 (폭마다 한 번만 만든다) */
const offs = new WeakMap<Int16Array, { w: number; o: Int32Array; x1: number; y1: number }>()
function offsets(pts: Int16Array, w: number) {
  let e = offs.get(pts)
  if (!e || e.w !== w) {
    const o = new Int32Array(pts.length >> 1)
    let x1 = 0
    let y1 = 0
    for (let i = 0; i < o.length; i++) {
      const x = pts[2 * i]
      const y = pts[2 * i + 1]
      o[i] = y * w + x
      if (x > x1) x1 = x
      if (y > y1) y1 = y
    }
    e = { w, o, x1, y1 }
    offs.set(pts, e)
  }
  return e
}

/** 먼저 보는 점 수와 그 안에서 허용하는 어긋남 */
const PROBE = 24

/** 점 목록 가운데 그림에서 검정인 비율. min보다 낮으면 0. */
export function ratio(img: Bitmap, pts: Int16Array, x: number, y: number, min = 0): number {
  const e = offsets(pts, img.w)
  const n = e.o.length
  if (!n) return 1
  if (x < 0 || y < 0 || x + e.x1 >= img.w || y + e.y1 >= img.h) return 0
  const { d } = img
  const { o } = e
  const s = y * img.w + x
  let miss = 0
  let i = 0
  if (min > 0 && n > PROBE) {
    // 고르게 흩어진 앞쪽 점들에서 많이 어긋나면 바로 버린다
    const lim = Math.ceil((1 - min) * PROBE) + 4
    for (; i < PROBE; i++) if (!d[s + o[i]] && ++miss > lim) return 0
  }
  const maxMiss = (1 - min) * n
  for (; i < n; i++) if (!d[s + o[i]] && ++miss > maxMiss) return 0
  return miss > maxMiss ? 0 : 1 - miss / n
}

/** y줄에서 x를 xa~xb로 옮기며 ratio가 min 이상인 자리마다 cb를 부른다 (한 자리씩 ratio를 부르는 것과 결과가 같다). */
export function scanRow(img: Bitmap, pts: Int16Array, y: number, xa: number, xb: number, min: number, cb: (x: number, r: number) => void) {
  const e = offsets(pts, img.w)
  const n = e.o.length
  if (y < 0 || y + e.y1 >= img.h) return
  const { d } = img
  const { o } = e
  const probe = min > 0 && n > PROBE ? PROBE : 0
  const lim = Math.ceil((1 - min) * PROBE) + 4
  const maxMiss = (1 - min) * n
  const x1 = Math.min(xb, img.w - e.x1)
  next: for (let x = Math.max(0, Math.ceil(xa)); x < x1; x++) {
    const s = y * img.w + x
    let miss = 0
    let i = 0
    for (; i < probe; i++) if (!d[s + o[i]] && ++miss > lim) continue next
    for (; i < n; i++) if (!d[s + o[i]] && ++miss > maxMiss) continue next
    if (miss <= maxMiss) cb(x, 1 - miss / n)
  }
}

export function whiteRatio(img: Bitmap, pts: Int16Array, x: number, y: number): number {
  const e = offsets(pts, img.w)
  const n = e.o.length
  if (!n) return 1
  if (x < 0 || y < 0 || x + e.x1 >= img.w || y + e.y1 >= img.h) return 0
  const s = y * img.w + x
  let k = 0
  for (let i = 0; i < n; i++) if (!img.d[s + e.o[i]]) k++
  return k / n
}

/** 템플릿 모양(한 픽셀 부풀림)만큼 그림에서 지운다. */
export function erase(img: Bitmap, t: Template, x: number, y: number) {
  const f = dilate(padded(t.b, 1), 1)
  for (let j = 0; j < f.h; j++)
    for (let i = 0; i < f.w; i++) {
      const X = x + i - 1
      const Y = y + j - 1
      if (f.d[j * f.w + i] && X >= 0 && Y >= 0 && X < img.w && Y < img.h) img.d[Y * img.w + X] = 0
    }
}

export function padded(b: Bitmap, p: number): Bitmap {
  const o = new Bitmap(b.w + 2 * p, b.h + 2 * p)
  for (let y = 0; y < b.h; y++) o.d.set(b.d.subarray(y * b.w, (y + 1) * b.w), (y + p) * o.w + p)
  return o
}

/** 덩어리 모양이 템플릿과 얼마나 같은가(0~1, 자카드 비율·크기가 다르면 0) */
export function shapeScore(g: Bitmap, name: string, scale: number, tol = 0.12): number {
  const t = template(name, scale)
  if (Math.abs(g.w - t.b.w) > Math.max(2, tol * t.b.w) || Math.abs(g.h - t.b.h) > Math.max(2, tol * t.b.h)) return 0
  const a = resize(g, t.b.w, t.b.h)
  const fa = dilate(a, 1)
  const ft = dilate(t.b, 1)
  let n = 0
  let ok = 0
  for (let i = 0; i < a.d.length; i++) {
    if (a.d[i]) {
      n++
      ok += ft.d[i]
    }
    if (t.b.d[i]) {
      n++
      ok += fa.d[i]
    }
  }
  return n ? ok / n : 0
}
