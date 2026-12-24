/**
 * 그림(스캔이 아닌 300dpi 렌더링) 악보 PDF에서 쪽 그림을 꺼내 흑백 비트맵으로 만든다.
 * JBIG2·CCITT 등 압축 해제는 pdf.js에 맡긴다.
 */
import type * as PdfjsNs from 'pdfjs-dist'

type Pdfjs = typeof PdfjsNs
let loader: (() => Promise<Pdfjs>) | null = null
let lib: Promise<Pdfjs> | null = null

/** 실행 환경(브라우저 Worker / Node)에 맞는 pdf.js 불러오기 함수를 등록한다. */
export function setPdfjsLoader(f: () => Promise<Pdfjs>) {
  loader = f
  lib = null
}

/** 1바이트 = 1픽셀 흑백 그림 (1 = 검정). y는 위에서 아래로 센다. */
export class Bitmap {
  d: Uint8Array
  constructor(
    public w: number,
    public h: number,
    d?: Uint8Array,
  ) {
    this.d = d ?? new Uint8Array(w * h)
  }

  get(x: number, y: number): number {
    return x < 0 || y < 0 || x >= this.w || y >= this.h ? 0 : this.d[y * this.w + x]
  }

  clone(): Bitmap {
    return new Bitmap(this.w, this.h, this.d.slice())
  }

  crop(x0: number, y0: number, x1: number, y1: number): Bitmap {
    const o = new Bitmap(Math.max(0, x1 - x0), Math.max(0, y1 - y0))
    for (let y = 0; y < o.h; y++) for (let x = 0; x < o.w; x++) o.d[y * o.w + x] = this.get(x + x0, y + y0)
    return o
  }
}

/** 인식에 쓰는 기준 가로 크기(A4 300dpi) */
const REF_W = 2480

type RawImage = { width: number; height: number; kind?: number; data?: Uint8Array | Uint8ClampedArray }

/** 8비트 회색 그림을 필요하면 2배로 키우며 흑백으로 바꾼다. */
function binarize(gray: Uint8Array, w: number, h: number): Bitmap {
  const f = Math.max(1, Math.round(REF_W / w))
  const o = new Bitmap(w * f, h * f)
  if (f === 1) {
    for (let i = 0; i < gray.length; i++) o.d[i] = gray[i] < 128 ? 1 : 0
    return o
  }
  // Catmull-Rom 보간 (가로 -> 세로)
  const cub = (a: number, b: number, c: number, d: number, t: number) =>
    b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)))
  const tmp = new Float32Array(o.w * h)
  const at = (v: number, n: number) => (v < 0 ? 0 : v >= n ? n - 1 : v)
  for (let x = 0; x < o.w; x++) {
    const sx = (x + 0.5) / f - 0.5
    const i = Math.floor(sx)
    const t = sx - i
    const [a, b, c, d] = [at(i - 1, w), at(i, w), at(i + 1, w), at(i + 2, w)]
    for (let y = 0; y < h; y++) {
      const r = y * w
      tmp[y * o.w + x] = cub(gray[r + a], gray[r + b], gray[r + c], gray[r + d], t)
    }
  }
  for (let y = 0; y < o.h; y++) {
    const sy = (y + 0.5) / f - 0.5
    const i = Math.floor(sy)
    const t = sy - i
    const [a, b, c, d] = [at(i - 1, h) * o.w, at(i, h) * o.w, at(i + 1, h) * o.w, at(i + 2, h) * o.w]
    for (let x = 0; x < o.w; x++) o.d[y * o.w + x] = cub(tmp[a + x], tmp[b + x], tmp[c + x], tmp[d + x], t) < 150 ? 1 : 0
  }
  return o
}

function toGray(img: RawImage): Uint8Array | null {
  const { width: w, height: h, data } = img
  if (!data) return null
  const gray = new Uint8Array(w * h)
  if (img.kind === 1) {
    const row = (w + 7) >> 3
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) gray[y * w + x] = data[y * row + (x >> 3)] & (128 >> (x & 7)) ? 255 : 0
  } else {
    const n = img.kind === 3 ? 4 : 3
    for (let i = 0, j = 0; i < gray.length; i++, j += n) gray[i] = (data[j] * 77 + data[j + 1] * 151 + data[j + 2] * 28) >> 8
  }
  return gray
}

/** 쪽 그림 위에 덧그린 불투명한 그림 조각을 같은 자리에 겹친다. r = 쪽 그림 픽셀 좌표의 [왼쪽, 위, 오른쪽, 아래] */
function paste(b: Bitmap, img: RawImage, r: [number, number, number, number]) {
  const g = toGray(img)
  if (!g) return
  const { width: w, height: h } = img
  const fx = w / (r[2] - r[0])
  const fy = h / (r[3] - r[1])
  for (let y = Math.max(0, Math.ceil(r[1])); y < Math.min(b.h, Math.floor(r[3])); y++)
    for (let x = Math.max(0, Math.ceil(r[0])); x < Math.min(b.w, Math.floor(r[2])); x++) {
      const xa = Math.floor((x - r[0]) * fx)
      const xb = Math.min(w, Math.max(xa + 1, Math.round((x + 1 - r[0]) * fx)))
      const ya = Math.floor((y - r[1]) * fy)
      const yb = Math.min(h, Math.max(ya + 1, Math.round((y + 1 - r[1]) * fy)))
      let s = 0
      for (let j = ya; j < yb; j++) for (let i = xa; i < xb; i++) s += g[j * w + i]
      b.d[y * b.w + x] = s < 128 * (yb - ya) * (xb - xa) ? 1 : 0
    }
}

/** 쪽을 거의 다 덮는 그림을 쪽마다 하나씩 꺼낸다. 그런 그림이 없는 쪽은 null. */
export async function pageBitmaps(bytes: Uint8Array, maxPages = Infinity): Promise<(Bitmap | null)[]> {
  if (!loader) throw new Error('pdf.js가 준비되지 않았습니다.')
  lib ??= loader()
  const pdfjs = await lib
  const task = pdfjs.getDocument({ data: bytes.slice(), isOffscreenCanvasSupported: false, isEvalSupported: false, verbosity: 0 })
  try {
    const doc = await task.promise
    const out: (Bitmap | null)[] = []
    for (let p = 1; p <= Math.min(doc.numPages, maxPages); p++) {
      const page = await doc.getPage(p)
      const [vx0, vy0, vx1, vy1] = page.view
      const ol = await page.getOperatorList()
      let ctm = [1, 0, 0, 1, 0, 0]
      const stack: number[][] = []
      let id: string | null = null
      let base = ctm
      const patches: { id: string; m: number[] }[] = []
      for (let i = 0; i < ol.fnArray.length; i++) {
        const fn = ol.fnArray[i]
        const a = ol.argsArray[i]
        if (fn === pdfjs.OPS.save) stack.push(ctm)
        else if (fn === pdfjs.OPS.restore) ctm = stack.pop() ?? ctm
        else if (fn === pdfjs.OPS.transform) {
          const [m0, m1, m2, m3, m4, m5] = a as number[]
          const c = ctm
          ctm = [
            m0 * c[0] + m1 * c[2],
            m0 * c[1] + m1 * c[3],
            m2 * c[0] + m3 * c[2],
            m2 * c[1] + m3 * c[3],
            m4 * c[0] + m5 * c[2] + c[4],
            m4 * c[1] + m5 * c[3] + c[5],
          ]
        } else if (fn === pdfjs.OPS.paintImageXObject) {
          if (id === null && isFullPage(ctm, vx1 - vx0, vy1 - vy0)) {
            id = a[0] as string
            base = ctm
          } else if (id !== null && isUpright(ctm)) patches.push({ id: a[0] as string, m: ctm })
        }
      }
      if (id === null) out.push(null)
      else {
        const get = (key: string) => new Promise<RawImage>((res) => (key.startsWith('g_') ? page.commonObjs : page.objs).get(key, res))
        const img = await get(id)
        const gray = img && toGray(img)
        const map = gray ? binarize(gray, img.width, img.height) : null
        if (map)
          for (const q of patches) {
            const im = await get(q.id)
            if (!im || im.kind === 3) continue // 투명도가 있는 그림(워터마크)은 원본대로 따로 둔다
            const X = (x: number) => ((x - base[4]) / base[0]) * map.w
            const Y = (y: number) => map.h - ((y - base[5]) / base[3]) * map.h
            paste(map, im, [X(q.m[4]), Y(q.m[5] + q.m[3]), X(q.m[4] + q.m[0]), Y(q.m[5])])
          }
        out.push(map)
      }
      page.cleanup()
    }
    return out
  } finally {
    await task.destroy()
  }
}

/** 돌리거나 뒤집지 않고 놓은 그림인가 */
export function isUpright(ctm: number[]): boolean {
  return Math.abs(ctm[1]) + Math.abs(ctm[2]) < 1e-3 && ctm[0] > 0 && ctm[3] > 0
}

/** 단위 정사각형 그림이 ctm으로 쪽 전체(가로·세로 90% 이상)를 똑바로 덮는가 */
export function isFullPage(ctm: number[], pw: number, ph: number): boolean {
  return isUpright(ctm) && ctm[0] > 0.9 * pw && ctm[3] > 0.9 * ph
}
