/**
 * 뮤직스코어 악보 그림에서 기호를 읽는다.
 *
 * 순서: 오선 지우기 → 음표 머리 → 임시표·쉼표 → 기둥 → 작은 음표 → 마디줄 → 빔 → 꼬리 → 점 → 코드 → 남은 덩어리.
 * 찾은 기호는 작업 그림에서 지워 나가고, 끝까지 남은 것은 위치·모양에 따라
 * 음표와 함께 움직일 것(붙임줄·셋잇단 숫자·아르페지오 등)과 그대로 둘 것(박자표·가사·글자)으로 나눈다.
 * 좌표는 픽셀이고 y는 아래로 갈수록 커진다.
 */
import { Bitmap } from './raster'
import { TEMPLATE_SP } from './templates'
import { Blob, RasterStaff, blobBitmap, blobs, findStaves, posY, removeStaffLines } from './staff'
import { Template, dilate, erase, ratio, scanRow, shapeScore, template, whiteRatio } from './match'

export interface Head {
  kind: 'black' | 'half' | 'whole'
  p: number
  x: number // 왼쪽 끝
  w: number
  y: number // 음 높이(중심)
  scale: number
  stem: Stem | null
  /** 두 성부가 같이 쓰는 머리면 반대쪽 기둥 */
  stem2?: Stem
}

export interface Stem {
  x: number // 중심
  y0: number
  y1: number
  /** 두께 */
  w: number
  heads: Head[]
  beamed: boolean
  flagged?: boolean
}

export interface Beam {
  x0: number
  x1: number
  /** 가운데 선 y = a + b*x, 두께 th */
  a: number
  b: number
  th: number
}

export interface Glyph {
  name: string
  /** 임시표가 놓인 음 자리 */
  p?: number
  x: number
  y: number // 템플릿 네모의 위쪽
  scale: number
  t: Template
}

export interface Curve {
  x0: number
  x1: number
  /** x0~x1을 t=0~1로 놓은 3차 베지어 조절점 y 4개 (가운데 선) */
  c: [number, number, number, number]
  th: number
}

export interface ChordPiece {
  /** 'A'~'G', '/', 'm', 'M' 등 알아낸 글자. '#'·'b'는 음악 기호, null은 모르는 글자 */
  ch: string | null
  acc: boolean
  g: Blob
  /** 줄의 기준선 y */
  base: number
}

export interface StaffSymbols {
  st: RasterStaff
  heads: Head[]
  stems: Stem[]
  beams: Beam[]
  accs: Glyph[]
  flags: Glyph[]
  rests: Glyph[]
  clef: Glyph | null
  dots: Blob[]
  barlines: { x0: number; x1: number }[]
  curves: Curve[]
  chords: ChordPiece[]
  /** 3차 곡선 하나로 맞지 않는 큰 이음줄 */
  slurs: Blob[]
  attached: Blob[]
  fixed: Blob[]
  text: Blob[]
}

export interface PageSymbols {
  w: number
  h: number
  staves: StaffSymbols[]
  /** 오선과 관계없는 나머지(제목·저작권 표시 등) */
  background: Bitmap
}

const FLAG_NAMES = { up: ['u8', 'u16', 'u32'], down: ['d8', 'd16', 'd32'] }

export function recognizePage(page: Bitmap): PageSymbols {
  const staves = findStaves(page)
  const clean = removeStaffLines(page, staves)
  const fat = dilate(clean, 1)
  const fatPage = dilate(page, 1)
  const work = clean.clone()
  const heads = new Bitmap(page.w, page.h)
  const out: StaffSymbols[] = staves.map((st) => ({
    st,
    heads: [],
    stems: [],
    beams: [],
    accs: [],
    flags: [],
    rests: [],
    clef: null,
    dots: [],
    barlines: [],
    curves: [],
    chords: [],
    slurs: [],
    attached: [],
    fixed: [],
    text: [],
  }))
  for (const s of out) new StaffReader(s, page, clean, fat, fatPage, work, heads).read()
  sortLeftovers(work, out)
  return { w: page.w, h: page.h, staves: out, background: work }
}

class StaffReader {
  k: number
  sp: number
  /** 세로로 살펴볼 범위 */
  ya: number
  yb: number

  constructor(
    private s: StaffSymbols,
    page: Bitmap,
    private clean: Bitmap,
    private fat: Bitmap,
    /** 오선을 지우지 않고 부풀린 그림 */
    private fatPage: Bitmap,
    private work: Bitmap,
    /** 찾은 머리·기둥이 덮은 자리 */
    private taken: Bitmap,
  ) {
    this.sp = s.st.sp
    this.k = this.sp / TEMPLATE_SP
    this.ya = Math.max(0, Math.round(s.st.lines[0] - 8 * this.sp))
    this.yb = Math.min(page.h, Math.round(s.st.lines[4] + 7.5 * this.sp))
  }

  read() {
    this.findClef()
    this.findHeads()
    this.findRests()
    this.findAccidentals(1)
    this.findStems()
    this.findCoveredAccidentals()
    this.findSmall()
    this.findBarlines()
    this.eraseLedgers()
    this.findFlags(true)
    this.findBeams()
    this.findFlags(false)
    this.findDots()
  }

  // ------------------------------------------------------------ 음자리표
  private findClef() {
    const { st } = this.s
    const t = template('clef', this.k)
    // 원점: 아래에서 둘째 줄(G). 템플릿의 세로 가운데가 가운데 줄이다
    const y0 = Math.round(st.lines[2] - t.b.h / 2)
    let best: [number, number, number] | null = null
    for (let y = y0 - 5; y <= y0 + 5; y++)
      for (let x = st.x0 - 5; x < st.x0 + 6 * this.sp; x++) {
        const r = ratio(this.fat, t.black, x, y, 0.8)
        if (r && (!best || r > best[0])) best = [r, x, y]
      }
    if (!best) return
    this.s.clef = { name: 'clef', x: best[1], y: best[2], scale: 1, t }
    erase(this.work, t, best[1], best[2])
  }

  // ------------------------------------------------------------ 음표 머리
  private scanHeads(scale: number, minCore: number, valid: (h: Head) => boolean = () => true): { score: number; h: Head; t: Template; y: number }[] {
    const { st } = this.s
    const found: { score: number; h: Head; t: Template; y: number }[] = []
    const xa = this.s.clef ? this.s.clef.x + this.s.clef.t.b.w : st.x0
    for (const kind of ['black', 'half', 'whole'] as const) {
      const t = template(kind, this.k * scale)
      for (let p = -14; p <= 22; p++) {
        const cy = posY(st, p)
        const y0 = Math.round(cy - (t.b.h - 1) / 2)
        for (let y = y0 - 1; y <= y0 + 1; y++)
          scanRow(kind === 'black' ? this.work : this.fatPage, kind === 'black' ? t.core : t.black, y, xa, st.x1, kind === 'black' ? minCore : 0.94, (x, c) => {
            if (kind !== 'black' && ratio(this.fat, t.black, x, y, kind === 'whole' ? 0.86 : 0.75) === 0) return
            // 2분·온음표는 속이 비어 있어야 한다 (바깥쪽은 겹친 화음 때문에 검을 수 있다)
            const wr =
              kind === 'black'
                ? whiteRatio(this.work, t.white, x, y)
                : Math.max(whiteRatio(this.clean, t.hole, x, y), whiteRatio(this.work, t.white, x, y) + 0.05)
            if (wr < (kind === 'black' ? 0.45 : 0.85)) return
            if (kind === 'whole' && !this.clearAround(t, x, y)) return
            found.push({ score: c + 0.5 * wr + (kind === 'half' ? 0.15 : 0) - 0.01 * Math.abs(y - y0), h: { kind, p, x, w: t.b.w, y: cy, scale, stem: null }, t, y })
          })
      }
    }
    found.sort((a, b) => b.score - a.score)
    const keep: typeof found = []
    for (const f of found) {
      const clash = keep.some((g) => {
        const dx = Math.abs(f.h.x + f.h.w / 2 - g.h.x - g.h.w / 2)
        const dp = Math.abs(f.h.p - g.h.p)
        return (dp <= 1 && dx < 0.72 * g.h.w) || (dp === 2 && dx < 0.3 * g.h.w && f.h.kind !== g.h.kind)
      })
      if (!clash && valid(f.h)) keep.push(f)
    }
    return keep
  }

  /** 온음표 위아래에 다른 획이 이어지지 않는가 (박자표 숫자·쉼표의 둥근 부분과 구별). 온음표끼리 겹친 화음은 괜찮다. */
  private clearAround(t: Template, x: number, y: number): boolean {
    const { w, h } = t.b
    const dark = (yy: number) => {
      let n = 0
      for (let i = Math.round(w * 0.1); i < w * 0.9; i++) if (this.clean.get(x + i, yy)) n++
      return n / w
    }
    const other = (d: number) => {
      for (let e = -2; e <= 2; e++) for (let q = -2; q <= 2; q++) if (ratio(this.fatPage, t.black, x + q, y + d + e, 0.94)) return true
      return false
    }
    return (dark(y - 4) < 0.12 || other(-this.sp)) && (dark(y + h + 3) < 0.12 || other(this.sp))
  }

  /** 오선에서 멀리 떨어진 음표면 첫 덧줄이 있어야 한다 (빠르기·스윙 표시의 음표 그림과 구별) */
  private hasLedger(h: Head): boolean {
    if (h.p > -4 && h.p < 12) return true
    const y = Math.round(posY(this.s.st, h.p > 0 ? 10 : -2))
    let n = 0
    for (let x = h.x; x < h.x + h.w; x++) if (this.clean.get(x, y) || this.clean.get(x, y - 1) || this.clean.get(x, y + 1)) n++
    return n > 0.75 * h.w
  }

  private findHeads() {
    for (const f of this.scanHeads(1, 0.95, (h) => this.hasLedger(h) && (h.kind === 'whole' || this.stemOf(h) !== null))) {
      this.s.heads.push(f.h)
      this.take(f.t, f.h.x, f.y)
    }
  }

  private take(t: Template, x: number, y: number) {
    erase(this.work, t, x, y)
    for (let j = 0; j < t.b.h; j++) for (let i = 0; i < t.b.w; i++) if (t.b.d[j * t.b.w + i]) this.taken.d[(y + j) * this.taken.w + x + i] = 1
  }

  // ------------------------------------------------------------ 기둥
  /** 열 x에서 y를 지나는 검은 세로줄의 범위 */
  private vrun(x: number, y: number): [number, number] | null {
    const { w, d, h } = this.clean
    if (!d[y * w + x]) return null
    let a = y
    let z = y
    while (a > 0 && d[(a - 1) * w + x]) a--
    while (z + 1 < h && d[(z + 1) * w + x]) z++
    return [a, z]
  }

  private isBarSpan(a: number, z: number): boolean {
    const l = this.s.st.lines
    return Math.abs(a - l[0]) <= 2 && Math.abs(z - l[4]) <= 2
  }

  /** 머리의 왼쪽·오른쪽 끝에 붙은 세로줄 */
  private stemOf(h: Head, only?: 0 | 1): { x: number; y0: number; y1: number; w: number; side: 0 | 1 } | null {
    const need = Math.max(1.0, 1.4 * h.scale) * this.sp
    let best: { x: number; y0: number; y1: number; s: number; side: 0 | 1 } | null = null
    const y = Math.round(h.y)
    const tol = 3
    for (const side of [0, 1] as const) {
      if (only !== undefined && side !== only) continue
      const edge = side ? h.x + h.w - 1 : h.x
      for (let x = edge - tol; x <= edge + tol; x++) {
        for (const dy of side ? [-3, -1, 1] : [3, 1, -1]) {
          const r = this.vrun(x, y + Math.round(dy * h.scale))
          if (!r) continue
          const up = y - r[0]
          const dn = r[1] - y
          if (Math.max(up, dn) < need) continue
          const thin = this.thinness(x, r[0], r[1])
          if (thin < 0.5) continue
          let s = thin * 10 - Math.abs(x - edge) * 0.3
          if (this.isBarSpan(r[0], r[1])) s -= 20
          // 오른쪽 기둥은 위로, 왼쪽 기둥은 아래로 뻗는다
          if (side ? up < need : dn < need) s -= 4
          if (!best || s > best.s) best = { x, y0: r[0], y1: r[1], s, side }
        }
      }
    }
    if (!best || (best.s < -8 && h.p > 0 && h.p < 8)) return null
    // 줄 두께 전체의 중심
    let a = best.x
    let z = best.x
    const my = Math.round((best.y0 + best.y1) / 2)
    const like = (x: number) => {
      const r = this.vrun(x, my)
      return r !== null && r[1] - r[0] > 0.7 * (best!.y1 - best!.y0)
    }
    while (best.x - a < 3 && like(a - 1)) a--
    while (z - best.x < 3 && like(z + 1)) z++
    if (only !== undefined && best.s < 4) return null
    return { x: (a + z + 1) / 2, y0: best.y0, y1: best.y1, w: Math.min(z - a + 1, 4), side: best.side }
  }

  /** 세로줄이 얇은(양옆이 흰) 비율 */
  private thinness(x: number, y0: number, y1: number): number {
    let n = 0
    for (let y = y0; y <= y1; y++) if (!this.clean.get(x - 4, y) || !this.clean.get(x + 4, y)) n++
    let m = 0
    for (let y = y0; y <= y1; y++) if (!this.clean.get(x - 4, y) && !this.clean.get(x + 4, y)) m++
    return (n + m) / (2 * (y1 - y0 + 1))
  }

  private attachStems(heads: Head[]) {
    for (const h of heads) {
      if (h.kind === 'whole') continue
      const r = this.stemOf(h)
      if (!r) continue
      h.stem = this.addStem(r)
      h.stem.heads.push(h)
      // 두 성부가 한 머리를 같이 쓰면 기둥이 양쪽에 있다
      const o = this.stemOf(h, r.side ? 0 : 1)
      if (o && Math.abs(o.x - r.x) > 0.5 * h.w) {
        h.stem2 = this.addStem(o)
        h.stem2.heads.push(h)
      }
    }
  }

  private addStem(r: { x: number; y0: number; y1: number; w: number }): Stem {
    let s = this.s.stems.find((q) => Math.abs(q.x - r.x) < 2.5 && q.y0 <= r.y1 && q.y1 >= r.y0)
    if (!s) {
      s = { x: r.x, y0: r.y0, y1: r.y1, w: r.w, heads: [], beamed: false }
      this.s.stems.push(s)
    }
    s.y0 = Math.min(s.y0, r.y0)
    s.y1 = Math.max(s.y1, r.y1)
    return s
  }

  private findStems() {
    this.attachStems(this.s.heads)
    for (const s of this.s.stems) this.eraseColumn(s.x, s.y0, s.y1)
  }

  private eraseColumn(xc: number, y0: number, y1: number) {
    const { w } = this.work
    for (let x = Math.round(xc - 2); x <= Math.round(xc + 1); x++)
      for (let y = y0; y <= y1; y++) {
        // 기둥 옆에 붙은 다른 것(빔·꼬리)은 남긴다: 기둥 폭 안의 점만 지운다
        if (x + 0.5 >= xc - 1.6 && x + 0.5 <= xc + 1.6) {
          this.work.d[y * w + x] = 0
          this.taken.d[y * w + x] = 1
        }
      }
  }

  // ------------------------------------------------------------ 임시표
  private findAccidentals(scale: number) {
    const { st } = this.s
    const names: [string, number][] = [
      ['sharp', 0.5],
      ['natural', 0.5],
      ['flat', 33 / 46],
      ['dflat', 34 / 47],
      ['dsharp', 0.5],
    ]
    const xa = this.s.clef ? this.s.clef.x + this.s.clef.t.b.w - 4 : st.x0
    const found: { score: number; g: Glyph; p: number }[] = []
    for (const [name, oy] of names) {
      const t = template(name, this.k * scale)
      const minHit = name === 'dsharp' ? 0.95 : 0.9
      for (let p = -14; p <= 20; p++) {
        const y0 = Math.round(posY(st, p) - oy * (t.b.h - 1))
        for (let y = y0 - 2; y <= y0 + 2; y++)
          scanRow(this.fat, t.black, y, xa, st.x1 + 4, minHit, (x, r) => {
            const wr = whiteRatio(this.work, t.white, x, y)
            // 이미 다른 기호로 지운 자리가 아니어야 한다
            if (wr < 0.86 || ratio(this.work, t.black, x, y) < 0.7) return
            found.push({ score: r + wr + (name === 'dflat' ? 0.1 : 0) - 0.01 * Math.abs(y - y0), g: { name, x, y, scale, t }, p })
          })
      }
    }
    found.sort((a, b) => b.score - a.score)
    const keep: typeof found = []
    for (const f of found) {
      const hit = keep.some((q) => Math.abs(q.g.x + q.g.t.b.w / 2 - f.g.x - f.g.t.b.w / 2) < 0.6 * f.g.t.b.w && Math.abs(q.p - f.p) < 5)
      if (hit) continue
      keep.push(f)
    }
    for (const f of keep) {
      f.g.p = f.p
      this.s.accs.push(f.g)
      erase(this.work, f.g.t, f.g.x, f.g.y)
    }
  }

  /** 음표 머리와 겹쳐 인쇄된 임시표: 머리에 가리지 않은 부분만으로 판단한다. */
  private findCoveredAccidentals() {
    const { st } = this.s
    const found: { s: number; g: Glyph; p: number }[] = []
    for (const [name, oy] of [
      ['sharp', 0.5],
      ['natural', 0.5],
      ['flat', 33 / 46],
    ] as [string, number][]) {
      const t = template(name, this.k)
      const n = t.black.length / 2
      for (let p = -14; p <= 20; p++) {
        const y0 = Math.round(posY(st, p) - oy * (t.b.h - 1))
        for (let y = y0 - 1; y <= y0 + 1; y++)
          scanRow(this.fat, t.black, y, st.x0 + 5 * this.sp, st.x1, 0.96, (x, r) => {
            let free = 0
            let ok = 0
            for (let i = 0; i < t.black.length; i += 2) {
              const X = x + t.black[i]
              const Y = y + t.black[i + 1]
              if (this.taken.get(X, Y)) continue
              free++
              if (this.work.get(X, Y) || this.work.get(X - 1, Y) || this.work.get(X + 1, Y) || this.work.get(X, Y - 1) || this.work.get(X, Y + 1)) ok++
            }
            if (free < 0.3 * n || ok < 0.88 * free || free > 0.97 * n) return
            let wf = 0
            let wk = 0
            for (let i = 0; i < t.white.length; i += 2) {
              const X = x + t.white[i]
              const Y = y + t.white[i + 1]
              if (this.taken.get(X, Y)) continue
              wf++
              if (!this.work.get(X, Y)) wk++
            }
            if (wk < 0.88 * wf) return
            found.push({ s: r + ok / free, g: { name, x, y, scale: 1, t }, p })
          })
      }
    }
    found.sort((a, b) => b.s - a.s)
    const keep: typeof found = []
    for (const f of found) {
      if (keep.some((q) => Math.abs(q.g.x - f.g.x) < 0.7 * f.g.t.b.w && Math.abs(q.p - f.p) < 5)) continue
      // 이 임시표가 붙을 음표가 바로 오른쪽에 있어야 한다
      if (!this.s.heads.some((h) => h.p === f.p && h.x > f.g.x && h.x - f.g.x < 3 * this.sp)) continue
      keep.push(f)
      f.g.p = f.p
      this.s.accs.push(f.g)
      erase(this.work, f.g.t, f.g.x, f.g.y)
    }
  }

  // ------------------------------------------------------------ 쉼표
  private findRests() {
    const { st } = this.s
    const xa = this.s.clef ? this.s.clef.x + this.s.clef.t.b.w : st.x0
    for (const name of ['rest32', 'rest16', 'rest4', 'rest8']) {
      const t = template(name, this.k)
      const found: { s: number; x: number; y: number }[] = []
      // 쉼표의 세로 가운데는 줄이나 칸 가운데에 온다
      const ys = new Set<number>()
      for (let p = -8; p <= 18; p++) for (let d = -2; d <= 2; d++) ys.add(Math.round(posY(st, p) - (t.b.h - 1) / 2) + d)
      for (const y of ys)
        scanRow(this.fat, t.black, y, xa, st.x1, name === 'rest32' ? 0.9 : 0.93, (x, r) => {
          const wr = whiteRatio(this.work, t.white, x, y)
          if (wr < 0.85 || ratio(this.work, t.black, x, y) < 0.75) return
          found.push({ s: r + wr, x, y })
        })
      found.sort((a, b) => b.s - a.s)
      const keep: typeof found = []
      for (const f of found) if (!keep.some((q) => Math.abs(q.x - f.x) < t.b.w * 0.7 && Math.abs(q.y - f.y) < t.b.h * 0.6)) keep.push(f)
      for (const f of keep) {
        this.s.rests.push({ name, x: f.x, y: f.y, scale: 1, t })
        erase(this.work, t, f.x, f.y)
      }
    }
  }

  // ------------------------------------------------------------ 꾸밈음·작은 음표
  /** 바로 옆에 나란한 세로줄이 또 있는가 (♯ 모양) */
  private hasTwinLine(r: { x: number; y0: number; y1: number }): boolean {
    const y = Math.round((r.y0 + r.y1) / 2)
    for (const d of [-1, 1])
      for (let i = Math.round(5 * this.k); i <= 13 * this.k; i++)
        for (const dy of [-6, 0, 6]) {
          const v = this.vrun(Math.round(r.x) + d * i, y + dy)
          if (v && Math.min(v[1], r.y1) - Math.max(v[0], r.y0) > 0.75 * (r.y1 - r.y0) && v[1] - v[0] < 1.5 * (r.y1 - r.y0)) return true
        }
    return false
  }

  private findSmall() {
    const all: { score: number; h: Head; t: Template; y: number }[] = []
    for (const sc of [0.75, 0.6, 0.48]) all.push(...this.scanHeads(sc, 0.92).filter((f) => f.h.kind === 'black'))
    // 큰 쪽 크기가 맞으면 그것을 쓴다
    const got: Head[] = []
    for (const f of all) {
      if (got.some((g) => Math.abs(g.x - f.h.x) < g.w && Math.abs(g.p - f.h.p) < 2)) continue
      const wr = whiteRatio(this.work, f.t.white, f.h.x, f.y)
      if (wr < 0.8 || f.h.p < -7 || f.h.p > 17 || ratio(this.work, f.t.black, f.h.x, f.y) < 0.82) continue
      const r = this.stemOf(f.h)
      if (!r || r.y1 - r.y0 > 5 * this.sp || r.y1 - r.y0 < 1.55 * this.sp || this.isBarSpan(r.y0, r.y1)) continue
      if (this.s.stems.some((q) => Math.abs(q.x - r.x) < 3 && q.y0 < r.y1 && q.y1 > r.y0)) continue
      if (this.thinness(Math.floor(r.x), r.y0, r.y1) < 0.6) continue
      if (!this.hasLedger(f.h)) continue
      if (this.hasTwinLine(r)) continue // 코드의 ♯
      got.push(f.h)
      this.take(f.t, f.h.x, f.y)
    }
    if (!got.length) return
    this.s.heads.push(...got)
    this.attachStems(got)
    for (const h of got) if (h.stem) this.eraseColumn(h.stem.x, h.stem.y0, h.stem.y1)
    // 작은 임시표는 작은 음표 바로 앞에서만 찾는다
    for (const sc of new Set(got.map((h) => h.scale))) {
      const before = this.s.accs.length
      const save = this.work.d.slice()
      this.findAccidentals(sc)
      const ok = this.s.accs.slice(before).filter((a) =>
        got.some((h) => h.scale === sc && h.p === a.p && h.x - a.x > 0 && h.x - a.x < 3 * this.sp),
      )
      if (ok.length !== this.s.accs.length - before) {
        this.work.d.set(save)
        for (const a of ok) erase(this.work, a.t, a.x, a.y)
      }
      this.s.accs.length = before
      this.s.accs.push(...ok)
    }
  }

  // ------------------------------------------------------------ 마디줄
  private findBarlines() {
    const { st } = this.s
    const { w } = this.work
    const ym = Math.round(st.lines[2]) - 5
    const cols: number[] = []
    for (let x = st.x0 - 3; x < st.x1 + 6; x++) {
      if (!this.work.d[ym * w + x]) continue
      const r = this.vrun(x, ym)
      if (r && this.isBarSpan(r[0], r[1])) cols.push(x)
    }
    for (const x of cols) {
      const l = this.s.barlines[this.s.barlines.length - 1]
      if (l && x === l.x1) l.x1 = x + 1
      else this.s.barlines.push({ x0: x, x1: x + 1 })
    }
    for (const b of this.s.barlines)
      for (let y = Math.round(st.lines[0]) - 3; y <= st.lines[4] + 3; y++) for (let x = b.x0; x < b.x1; x++) this.work.d[y * w + x] = 0
  }

  // ------------------------------------------------------------ 덧줄
  private eraseLedgers() {
    const { st } = this.s
    const { w, h } = this.work
    for (const n of this.s.heads) {
      const ps: number[] = []
      for (let p = 10; p <= n.p; p += 2) ps.push(p)
      for (let p = -2; p >= n.p; p -= 2) ps.push(p)
      for (const p of ps) {
        const cy = Math.round(posY(st, p))
        const ext = 0.45 * this.sp
        for (let x = Math.round(n.x - ext); x < n.x + n.w + ext; x++) {
          // 두께가 얇은 곳만
          let a = -1
          for (let y = cy - 2; y <= cy + 2; y++) if (y >= 0 && y < h && this.work.d[y * w + x]) a = a < 0 ? y : a
          if (a < 0) continue
          while (a > 0 && this.work.d[(a - 1) * w + x]) a--
          let z = a
          while (z + 1 < h && this.work.d[(z + 1) * w + x]) z++
          if (z - a + 1 <= st.lw + 1) for (let y = a; y <= z; y++) this.work.d[y * w + x] = 0
        }
      }
    }
  }

  // ------------------------------------------------------------ 빔
  private findBeams() {
    const { st } = this.s
    const { w } = this.work
    const lo = 0.22 * this.sp
    const hi = 0.85 * this.sp
    type Chain = { x: number[]; t: number[]; b: number[] }
    const done: Chain[] = []
    let open: Chain[] = []
    const xa = this.s.clef ? this.s.clef.x + this.s.clef.t.b.w : st.x0
    for (let x = xa; x < st.x1 + 4; x++) {
      const next: Chain[] = []
      for (let y = this.ya; y < this.yb; y++) {
        if (!this.work.d[y * w + x]) continue
        const a = y
        while (y + 1 < this.yb && this.work.d[(y + 1) * w + x]) y++
        const n = y - a + 1
        if (n < lo || n > hi) continue
        const c = open.find((q) => {
          const i = q.x.length - 1
          return !next.includes(q) && Math.abs(q.t[i] - a) <= 3 && Math.abs(q.b[i] - y) <= 3
        })
        if (c) {
          c.x.push(x)
          c.t.push(a)
          c.b.push(y)
          next.push(c)
        } else next.push({ x: [x], t: [a], b: [y] })
      }
      for (const q of open)
        if (!next.includes(q)) {
          // 지운 기둥 자리(몇 픽셀)는 건너뛴다
          if (x - q.x[q.x.length - 1] <= 6) next.push(q)
          else done.push(q)
        }
      open = next
    }
    done.push(...open)
    type Fit = Beam & { n: number }
    const fits: Fit[] = []
    for (const q of done) {
      const x0 = q.x[0]
      const x1 = q.x[q.x.length - 1] + 1
      if (x1 - x0 < 0.35 * this.sp) continue
      const ths = q.x.map((_, i) => q.b[i] - q.t[i] + 1).sort((a, b) => a - b)
      const th = ths[ths.length >> 1]
      const ok = q.x.map((_, i) => i).filter((i) => Math.abs(q.b[i] - q.t[i] + 1 - th) <= 1)
      const L = line(
        ok.map((i) => q.x[i] + 0.5),
        ok.map((i) => (q.t[i] + q.b[i] + 1) / 2),
      )
      const err = Math.sqrt(ok.reduce((s, i) => s + ((q.t[i] + q.b[i] + 1) / 2 - L[0] - L[1] * (q.x[i] + 0.5)) ** 2, 0) / ok.length)
      if (err > 1.2 || Math.abs(L[1]) > 0.7) continue
      fits.push({ x0, x1, a: L[0], b: L[1], th, n: ok.length })
    }
    // 기둥이나 다른 기호 때문에 끊긴 같은 직선 위 조각을 잇는다
    fits.sort((a, b) => a.x0 - b.x0)
    for (let i = 0; i < fits.length; i++)
      for (let j = i + 1; j < fits.length; j++) {
        const f = fits[i]
        const g = fits[j]
        const long = f.n > g.n ? f : g
        if (g.x0 - f.x1 > 14 || g.x0 < f.x0) continue
        const ya = (v: Fit, x: number) => v.a + v.b * x
        if (Math.abs(ya(long, g.x0) - ya(g, g.x0)) > 1.6 || Math.abs(ya(long, f.x1) - ya(f, f.x1)) > 1.6 || Math.abs(ya(long, g.x1) - ya(g, g.x1)) > 2) continue
        fits[i] = { ...long, x0: f.x0, x1: Math.max(f.x1, g.x1), n: f.n + g.n }
        fits.splice(j, 1)
        j = i
      }
    for (const f of fits) {
      const mid = (x: number) => f.a + f.b * x
      const touch = this.s.stems.filter((s) => !s.flagged && s.x > f.x0 - 5 && s.x < f.x1 + 5 && mid(s.x) > s.y0 - 6 && mid(s.x) < s.y1 + 6)
      if (!touch.length) continue
      const small = touch.every((s) => s.heads.every((h) => h.scale < 0.9))
      if (f.th < (small ? 0.22 : 0.36) * this.sp || f.th > 0.75 * this.sp) continue
      const l = touch.reduce((a, b) => (a.x < b.x ? a : b))
      const r = touch.reduce((a, b) => (a.x > b.x ? a : b))
      // 한쪽 기둥에만 닿으면 짧은 빔
      if (Math.min(Math.abs(l.x - f.x0), Math.abs(r.x - f.x1)) > 6) continue
      if (l === r && f.x1 - f.x0 > 2 * this.sp) continue
      if (l !== r && (Math.abs(l.x - f.x0) > 6 || Math.abs(r.x - f.x1) > 6) && f.x1 - f.x0 < 1) continue
      const b: Beam = { x0: Math.abs(l.x - f.x0) <= 6 ? l.x - 1 : f.x0, x1: Math.abs(r.x - f.x1) <= 6 ? r.x + 1 : f.x1, a: f.a, b: f.b, th: f.th }
      for (const s of touch) s.beamed = true
      this.s.beams.push(b)
      for (let x = Math.floor(b.x0) - 2; x < b.x1 + 2; x++) {
        const c = mid(x + 0.5)
        for (let y = Math.floor(c - b.th / 2 - 1.6); y < c + b.th / 2 + 1.6; y++) this.work.d[y * w + x] = 0
      }
    }
  }

  // ------------------------------------------------------------ 꼬리
  /** strict: 빔을 찾기 전에 모양이 확실한 꼬리만 먼저 찾는다 (아래 꼬리의 굵은 끝을 짧은 빔으로 보지 않게) */
  private findFlags(strict: boolean) {
    for (const s of this.s.stems) {
      if (s.beamed || s.flagged) continue
      const ys = s.heads.map((h) => h.y)
      const up = Math.min(...ys) - s.y0 >= s.y1 - Math.max(...ys)
      const scale = s.heads[0].scale
      let best: { v: number; g: Glyph } | null = null
      for (const name of FLAG_NAMES[up ? 'up' : 'down']) {
        const t = template(name, this.k * scale)
        for (let dy = -7; dy <= 7; dy++)
          for (let dx = -2; dx <= 2; dx++) {
            const x = Math.round(s.x + 1) + dx
            const y = (up ? s.y0 : s.y1 + 1 - t.b.h) + dy
            const r = ratio(this.fat, t.black, x, y, strict ? 0.9 : 0.8)
            if (!r) continue
            const wr = whiteRatio(this.work, t.white, x, y)
            if (wr < (strict ? 0.8 : 0.6)) continue
            const v = r + 0.5 * wr
            if (!best || v > best.v) best = { v, g: { name, x, y, scale, t } }
          }
      }
      if (best) {
        s.flagged = true
        this.s.flags.push(best.g)
        const f = best.g
        // 꼬리는 가늘고 조금씩 달라 두 픽셀 여유를 두고 지운다
        erase(this.work, f.t, f.x, f.y)
        erase(this.work, f.t, f.x + 1, f.y)
        erase(this.work, f.t, f.x - 1, f.y)
      }
    }
  }

  // ------------------------------------------------------------ 점
  private findDots() {
    const r = 0.42 * this.sp
    for (const g of blobs(this.work, this.s.st.x0, Math.max(0, Math.round(this.s.st.lines[0] - 5.5 * this.sp)), this.s.st.x1, Math.round(this.s.st.lines[4] + 5.5 * this.sp))) {
      const w = g.x1 - g.x0
      const h = g.y1 - g.y0
      if (w < 0.75 * r || w > 1.45 * r || h < 0.6 * r || h > 1.45 * r || g.n < 0.68 * w * h || g.n < 24 * this.k * this.k) continue
      const cy = (g.y0 + g.y1 - 1) / 2
      const cx = (g.x0 + g.x1) / 2
      const inStaff = cy > this.s.st.lines[0] && cy < this.s.st.lines[4]
      const near = [
        ...this.s.heads.map((q) => [q.x, q.x + q.w, q.y]),
        ...this.s.rests.map((q) => [q.x, q.x + q.t.b.w, q.y + q.t.b.h * 0.35]),
      ].some(([a, b, y]) => cx > a - 3 && cx < b + 2.6 * this.sp && Math.abs(cy - y) < 3 * this.sp)
      if (!inStaff && !near) continue
      // 점은 칸 가운데에 찍힌다 (줄에 걸친 것은 끊긴 붙임줄 조각)
      if (inStaff && this.s.st.lines.some((l) => Math.abs(l - cy) < 0.26 * this.sp)) continue
      this.s.dots.push(g)
      for (const q of g.px) this.work.d[q] = 0
    }
  }
}

/** 최소제곱 직선 [절편, 기울기] */
function line(xs: number[], ys: number[]): [number, number] {
  const n = xs.length
  const mx = xs.reduce((a, b) => a + b, 0) / n
  const my = ys.reduce((a, b) => a + b, 0) / n
  let sxx = 0
  let sxy = 0
  for (let i = 0; i < n; i++) {
    sxx += (xs[i] - mx) ** 2
    sxy += (xs[i] - mx) * (ys[i] - my)
  }
  const b = sxx ? sxy / sxx : 0
  return [my - b * mx, b]
}

// ================================================================ 남은 덩어리
const LETTER_NAMES = ['A', 'B', 'C', 'D', 'E', 'F', 'G', '/', 'm', 'M', 's', 'd', 'a', 'u', 'g', '7', '9', '1', '4', '5', '3', '6', '+', '-', '(', ')', 'N', 'c']

function readLetter(b: Bitmap, k: number): string | null {
  if (b.h <= 5 * k && b.w >= 6 * k && b.w <= 18 * k && b.w > 1.8 * b.h) return '-'
  let best: [number, string] = [0.92, '']
  // 코드 글꼴 크기는 오선 크기와 꼭 비례하지 않는다
  for (const f of [1, 1.09, 1.17, 0.9])
    for (const ch of LETTER_NAMES) {
      if (f !== 1 && (f > 1.1 || f < 1) && 'ABCDEFG/'.includes(ch)) continue
      const s = shapeScore(b, 'L_' + ch, k * f) - (f === 1 ? 0 : 0.005)
      if (s > best[0]) best = [s, ch]
    }
  if (best[1] === 'N' || best[1] === 'c') return null // 명조체(N.C.)
  return best[1] || null
}

type Read = { g: Blob; ch: string | null; acc: '#' | 'b' | 'n' | null }

/** 이음줄 등과 한 덩어리로 붙은 코드 글자를 모양으로 찾아 떼어 낸다. (떼어 낸 만큼 원래 덩어리의 점은 줄인다) */
function pullStuck(rd: Read[], work: Bitmap, base: number, k: number): Read[] {
  const out: Read[] = []
  for (const r of rd) {
    const { g } = r
    if (r.ch !== null || r.acc !== null || g.x1 - g.x0 < 30 * k || g.y0 > base - 10 * k || g.y1 < base - 34 * k) continue
    // 덩어리가 코드 줄 높이를 지나는 부분만 떼어 본다
    const pad = 4
    const x0 = g.x0 - pad
    const y0 = Math.round(base - 52 * k)
    const box = new Bitmap(g.x1 - g.x0 + 2 * pad, Math.round(70 * k))
    for (const q of g.px) {
      const x = (q % work.w) - x0
      const y = Math.floor(q / work.w) - y0
      if (y >= 0 && y < box.h) box.d[y * box.w + x] = 1
    }
    const names: [string, string, number][] = [
      ...[...'BDEGACF/'].map((c) => ['L_' + c, c, 1] as [string, string, number]),
      ['sharp', '#', 0.83],
      ['flat', 'b', 0.83],
      ['sharp', '#', 0.76],
      ['flat', 'b', 0.745],
      ...[...'mM796543addsug1'].map((c) => ['L_' + c, c, 1] as [string, string, number]),
    ]
    for (const [name, ch, f] of names) {
      const acc = ch === '#' || ch === 'b'
      const t = template(name, k * f)
      const fat = dilate(box, 1)
      const by = base - y0 - t.b.h
      for (let y = by - (acc ? 14 : 2); y <= by + (acc ? 8 : 2); y++) {
        const hits: [number, number][] = []
        scanRow(fat, t.black, y, 0, box.w, 0.97, (x, v) => {
          const wr = whiteRatio(box, t.white, x, y)
          const br = ratio(box, t.black, x, y)
          // 이음줄이 글자를 가로지르면 여백이 덜 비어 있으므로, 획이 꼭 맞을 때는 여백 조건을 늦춘다
          if ((wr > 0.86 && br > 0.75) || (wr > 0.72 && br > 0.92 && !acc && !'1/'.includes(ch))) hits.push([v, x])
        })
        hits.sort((a, b) => b[0] - a[0])
        for (const [, x] of hits) {
          if (ratio(box, t.black, x, y) < 0.75) continue // 방금 떼어 낸 자리
          const px: number[] = []
          const shape = dilate(t.b, 1)
          for (let j = 0; j < shape.h; j++)
            for (let i = 0; i < shape.w; i++) {
              const q = (y + j) * box.w + x + i
              if (shape.d[j * shape.w + i] && box.d[q]) {
                box.d[q] = 0
                px.push((y0 + y + j) * work.w + x0 + x + i)
              }
            }
          out.push({ g: bound(px, work.w), ch: acc ? null : ch, acc: acc ? (ch as '#' | 'b') : null })
        }
      }
    }
    if (out.length) {
      const gone = new Set(out.flatMap((o) => o.g.px))
      const left = g.px.filter((q) => !gone.has(q))
      if (left.length) r.g = bound(left, work.w)
      // 떼어 낸 글자 획 둘레에 남은 작은 부스러기는 지운다
      const rest = new Bitmap(work.w, box.h)
      for (const q of left) {
        const y = Math.floor(q / work.w) - y0
        if (y >= 0 && y < box.h) rest.d[y * work.w + (q % work.w)] = 1
      }
      const crumbs = new Set<number>()
      for (const c of blobs(rest)) {
        if (c.n > 45 * k * k) continue
        if (!out.some((o) => c.x0 >= o.g.x0 - 3 && c.x1 <= o.g.x1 + 3 && c.y0 + y0 >= o.g.y0 - 3 && c.y1 + y0 <= o.g.y1 + 3)) continue
        for (const q of c.px) {
          const w = q + y0 * work.w
          crumbs.add(w)
          work.d[w] = 0
        }
      }
      const keep = left.filter((q) => !crumbs.has(q))
      if (keep.length) r.g = bound(keep, work.w)
    }
  }
  return out
}

/** 'dim'의 i처럼 세로획 위에 뜬 점을 획과 합친다. */
function joinDots(all: Blob[], W: number, k: number) {
  for (let i = all.length - 1; i >= 0; i--) {
    const d = all[i]
    if (d.x1 - d.x0 > 6 * k || d.y1 - d.y0 > 6 * k) continue
    const j = all.findIndex((g) => g !== d && g.x1 - g.x0 <= 6 * k && g.y1 - g.y0 > 13 * k && g.y1 - g.y0 < 25 * k && g.x0 < d.x1 && g.x1 > d.x0 && g.y0 >= d.y1 && g.y0 - d.y1 < 9 * k)
    if (j < 0) continue
    all[j] = bound(all[j].px.concat(d.px), W)
    all.splice(i, 1)
  }
}

/** 앞뒤 글자와 맞닿은 코드 근음(예: '13'에 붙은 'A')을 떼어 낸다. */
function splitTouching(g: Blob, img: Bitmap, k: number): Blob[] {
  const w = g.x1 - g.x0
  const h = g.y1 - g.y0
  if (h < 25 * k || h > 33 * k || w < 24 * k || w > 75 * k) return [g]
  const b = blobBitmap(img, g)
  if (readLetter(b, k)) return [g]
  let best: [number, number, boolean] | null = null
  for (const ch of 'ABCDEFG')
    for (const f of [1, 1.09]) {
      const t = template('L_' + ch, k * f)
      if (t.b.w > w - 4) continue
      for (const right of [true, false]) {
        const c = right ? b.crop(w - t.b.w, 0, w, h) : b.crop(0, 0, t.b.w, h)
        const s = shapeScore(c, 'L_' + ch, k * f)
        if (s > 0.9 && (!best || s > best[0])) best = [s, right ? g.x0 + w - t.b.w : g.x0 + t.b.w, right]
      }
    }
  if (!best) return [g]
  const cut = best[1]
  const l = g.px.filter((q) => q % img.w < cut)
  const r = g.px.filter((q) => q % img.w >= cut)
  if (!l.length || !r.length) return [g]
  return [...(best[2] ? splitTouching(bound(l, img.w), img, k) : [bound(l, img.w)]), ...(best[2] ? [bound(r, img.w)] : splitTouching(bound(r, img.w), img, k))]
}

function chordAcc(b: Bitmap, k: number): '#' | 'b' | 'n' | null {
  for (const [name, ch] of [
    ['sharp', '#'],
    ['flat', 'b'],
    ['natural', 'n'],
  ] as const) {
    const t = template(name, k)
    const r = b.h / t.b.h
    if (r < 0.55 || r > 0.95) continue
    if (shapeScore(b, name, k * r, 0.15) > 0.9) return ch
  }
  return null
}

function sortLeftovers(work: Bitmap, staves: StaffSymbols[]) {
  const wipe = (g: Blob) => {
    for (const q of g.px) work.d[q] = 0
  }
  // --- 코드 줄
  for (const [i, s] of staves.entries()) {
    const { st } = s
    const { sp } = st
    const k = sp / TEMPLATE_SP
    const prevBottom = i ? staves[i - 1].st.lines[4] : -1e9
    const ya = Math.round(Math.max(st.lines[0] - 9.5 * sp, prevBottom + 2 * sp, 0))
    const yb = Math.round(st.lines[0] - 0.8 * sp)
    const all = blobs(work, 0, ya, work.w, yb)
      .filter((g) => g.y0 > ya)
      .flatMap((g) => splitTouching(g, work, k))
    joinDots(all, work.w, k)
    const rd = all.map((g): Read => {
      const h = g.y1 - g.y0
      const w = g.x1 - g.x0
      if (h > 50 * k || w > 40 * k || h < 2) return { g, ch: null, acc: null }
      const b = blobBitmap(work, g)
      const ch = readLetter(b, k)
      return { g, ch, acc: ch ? null : chordAcc(b, k) }
    })
    const roots = rd.filter((r) => r.ch !== null && 'ABCDEFG'.includes(r.ch))
    const lines: { y: number; n: number }[] = []
    for (const r of roots) {
      const l = lines.find((q) => Math.abs(q.y - r.g.y1) <= 4)
      if (l) l.n++
      else lines.push({ y: r.g.y1, n: 1 })
    }
    for (const L of lines) rd.push(...pullStuck(rd, work, L.y, k))
    for (const L of lines) {
      const row = rd
        .filter((r) => r.g.y1 <= L.y + 10 * k && r.g.y1 > L.y - 16 * k && r.g.y0 > L.y - 46 * k && r.g.y1 - r.g.y0 <= 50 * k)
        .sort((a, b) => a.g.x0 - b.g.x0)
      let end = -1e9
      let on = false
      for (const [j, r] of row.entries()) {
        const root = r.ch !== null && 'ABCDEFG'.includes(r.ch) && Math.abs(r.g.y1 - L.y) <= 4
        const slash = r.ch === '/' && row[j + 1] && 'ABCDEFG'.includes(row[j + 1].ch ?? '-')
        if (root || slash) on = true
        else if (r.g.x0 - end > 15 * k) on = false
        if (!on || (r.ch === null && !r.acc && r.g.x1 - r.g.x0 > 50 * k)) continue // 넓은 덩어리는 글자가 아니다
        end = Math.max(end, r.g.x1)
        s.chords.push({ ch: r.acc ?? r.ch, acc: r.acc !== null, g: r.g, base: L.y })
        wipe(r.g)
      }
    }
  }
  // --- 나머지: 끊어진 조각을 이어 붙인 묶음으로 본다
  const grown = dilate(work, 2)
  const groups: Blob[] = []
  for (const g of blobs(grown)) {
    const px = g.px.filter((q) => work.d[q])
    if (px.length) groups.push(bound(px, work.w))
  }
  joinCurveParts(groups, work.w, staves)
  for (const g of [...groups]) {
    const two = splitSlur(g, work.w, staves[0]?.st.sp ?? 20)
    if (two) groups.splice(groups.indexOf(g), 1, ...two)
  }
  const textPx = new Map<StaffSymbols, number[]>()
  for (const g of groups) {
    const cy = (g.y0 + g.y1) / 2
    const w = g.x1 - g.x0
    const h = g.y1 - g.y0
    let s: StaffSymbols | undefined
    let bd = 1e9
    for (const q of staves) {
      const d = cy < q.st.lines[0] ? q.st.lines[0] - cy : cy > q.st.lines[4] ? (cy - q.st.lines[4]) * 1.25 : 0
      if (d < bd) {
        bd = d
        s = q
      }
    }
    if (!s || g.y0 > 0.973 * work.h) continue
    const { sp, lines } = s.st
    const k = sp / TEMPLATE_SP
    if ((s === staves[0] && g.y1 < lines[0] - 8 * sp) || (s === staves[staves.length - 1] && g.y0 > lines[4] + 9 * sp)) continue // 배경
    const inside = cy > lines[0] - 0.35 * sp && cy < lines[4] + 0.35 * sp
    // 지우고 남은 부스러기: 오선 안이나 음표·음자리표 바로 옆의 아주 작은 점 (글자의 점은 남긴다)
    const touch = inside || s.heads.some((n) => n.x - sp < g.x1 && n.x + n.w + sp > g.x0 && Math.abs(n.y - cy) < sp) || [...s.accs, ...s.flags].some((a) => near4(a, g)) || (s.clef !== null && near4(s.clef, g))
    const byClef = s.clef !== null && near4(s.clef, g)
    if (touch && w < (byClef ? 1.2 : 0.5) * sp && h < (byClef ? 1.2 : 0.5) * sp && g.n < (byClef ? 90 : 16) * k * k) {
      wipe(g)
      continue
    }
    if (inside && (h <= 2 || (w <= 0.4 * sp && h <= 0.4 * sp)) && w < 1.2 * sp) {
      wipe(g) // 오선과 맞닿은 곳에 남은 자투리
      continue
    }
    const curve = fitCurve(g, work.w, sp)
    const nearHead = s.heads.some((n) => n.x - 2.2 * sp < g.x1 && n.x + n.w + 2.2 * sp > g.x0 && Math.abs(n.y - cy) < (w < 3 * sp ? 3 : 5.5) * sp + h / 2)
    if (curve && nearHead) {
      s.curves.push(curve)
      wipe(g)
      continue
    }
    if (nearHead && isSlurLike(g, work.w, sp)) {
      s.slurs.push(g)
      wipe(g)
      continue
    }
    if (w > 1.0 * sp && w < 1.8 * sp && h > 0.4 * sp && h < 0.85 * sp && g.n > 0.72 * w * h && g.y1 > lines[0] - 4 * sp && g.y0 < lines[4] + 4 * sp) {
      s.fixed.push(g) // 온쉼표·2분쉼표 (덧줄이 붙은 것 포함)
      wipe(g)
      continue
    }
    const b = blobBitmap(work, g)
    const xk = s.clef ? s.clef.x + s.clef.t.b.w : s.st.x0
    const firstHead = Math.min(...s.heads.map((n) => n.x), 1e9)
    const wavy = h > 1.6 * sp && w < 0.9 * sp && h > 3 * w
    const byBeam = s.beams.some((m) => cxOf(g) > m.x0 && cxOf(g) < m.x1 && Math.abs(m.a + m.b * cxOf(g) - cy) < 1.9 * sp)
    const tuplet = shapeScore(b, 'it3', k, 0.2) > (byBeam ? 0.75 : 0.9)
    const fermata = nearHead && Math.max(shapeScore(b, 'fermata', k, 0.15), shapeScore(flipV(b), 'fermata', k, 0.15)) > 0.85
    if ((wavy && g.y1 > lines[0] - sp && g.y0 < lines[4] + sp) || (tuplet && nearHead) || fermata) {
      s.attached.push(g)
      wipe(g)
      continue
    }
    if (inside) {
      // 박자표(맨 앞 음표보다 앞, 또는 마디줄 바로 뒤에 놓인 큰 덩어리)와 못갖춘 쉼표류는 고정
      const lead = g.x1 < firstHead && g.x0 > xk - 4
      const big = h > 1.4 * sp && g.y0 > lines[0] - 0.4 * sp && g.y1 < lines[4] + 0.5 * sp
      const bar = s.barlines.filter((q) => q.x1 <= g.x0 + 2).pop()
      const next = Math.min(...s.heads.filter((n) => bar && n.x > bar.x1).map((n) => n.x), 1e9)
      const meter = !wavy && bar !== undefined && g.x0 - bar.x1 < 2.5 * sp && g.x1 < next
      if (lead || big || meter || !nearHead) s.fixed.push(g)
      else s.attached.push(g)
      wipe(g)
      continue
    }
    const px = textPx.get(s)
    if (px) for (const q of g.px) px.push(q)
    else textPx.set(s, g.px.slice())
  }
  // --- 글자: 낱말 크기로 묶는다
  for (const [s, px] of textPx) {
    const t = new Bitmap(work.w, work.h)
    let ya = work.h
    let yb = 0
    for (const q of px) {
      t.d[q] = 1
      const y = Math.floor(q / work.w)
      if (y < ya) ya = y
      if (y > yb) yb = y
    }
    const n0 = s.text.length
    const r = Math.round(0.22 * s.st.sp)
    const grownT = dilate(t, r, Math.round(r / 2), ya, yb + 1)
    for (const g of blobs(grownT, 0, Math.max(0, ya - r), work.w, Math.min(work.h, yb + r + 1))) {
      const own = g.px.filter((q) => t.d[q])
      const b = bound(own, work.w)
      // 위아래로 쪼개진 한 글자(예: '눈'의 ㄴ·ㅜ·ㄴ)를 합친다
      const { sp } = s.st
      for (let i = s.text.length - 1; i >= n0; i--) {
        const o = s.text[i]
        const lap = Math.min(o.x1, b.x1) - Math.max(o.x0, b.x0)
        const gap = Math.max(o.y0, b.y0) - Math.min(o.y1, b.y1)
        if (lap < 0.5 * Math.min(o.x1 - o.x0, b.x1 - b.x0) || gap > 0.45 * sp || Math.max(o.y1, b.y1) - Math.min(o.y0, b.y0) > 2 * sp) continue
        s.text.splice(i, 1)
        Object.assign(b, bound(b.px.concat(o.px), work.w))
      }
      s.text.push(b)
    }
    for (const q of px) work.d[q] = 0
  }
}

/** 기호 네모의 4픽셀 둘레 안에 있는가 */
const near4 = (a: Glyph, g: Blob) => g.x1 > a.x - 4 && g.x0 < a.x + a.t.b.w + 4 && g.y1 > a.y - 4 && g.y0 < a.y + a.t.b.h + 4

const cxOf = (g: Blob) => (g.x0 + g.x1) / 2

export function bound(px: number[], w: number): Blob {
  const g: Blob = { x0: 1e9, y0: 1e9, x1: 0, y1: 0, n: px.length, px }
  for (const q of px) {
    const x = q % w
    const y = (q - x) / w
    if (x < g.x0) g.x0 = x
    if (x >= g.x1) g.x1 = x + 1
    if (y < g.y0) g.y0 = y
    if (y >= g.y1) g.y1 = y + 1
  }
  return g
}

function flipV(b: Bitmap): Bitmap {
  const o = new Bitmap(b.w, b.h)
  for (let y = 0; y < b.h; y++) o.d.set(b.d.subarray(y * b.w, (y + 1) * b.w), (b.h - 1 - y) * b.w)
  return o
}

/** 가늘고 옆으로 긴 활 모양인가 (3차 곡선으로 맞지 않는 큰 이음줄) */
function isSlurLike(g: Blob, W: number, sp: number): boolean {
  const w = g.x1 - g.x0
  const h = g.y1 - g.y0
  if (w < 2.5 * sp || h < 4 || h > 0.6 * w || g.n > 0.35 * sp * w) return false
  // 위쪽이나 아래쪽 가장자리가 매끄럽게 이어져야 한다 (글자 제외)
  const at = new Set(g.px)
  const edge = (dir: 1 | -1) => {
    let prev = -1
    let jumps = 0
    let cols = 0
    for (let x = g.x0; x < g.x1; x++) {
      let y = dir > 0 ? g.y0 : g.y1 - 1
      while (y >= g.y0 && y < g.y1 && !at.has(y * W + x)) y += dir
      if (y < g.y0 || y >= g.y1) continue
      cols++
      if (prev >= 0 && Math.abs(y - prev) > 2) jumps++
      prev = y
    }
    return cols < 0.8 * w ? 1 : jumps / cols
  }
  if (Math.min(edge(1), edge(-1)) > 0.04) return false
  const rows = new Int32Array(h)
  for (const q of g.px) rows[Math.floor(q / W) - g.y0]++
  // 도돌이 괄호나 밑줄처럼 한 줄에 몰려 있으면 활이 아니다
  return Math.max(...rows) < 0.6 * w
}

/**
 * 다른 획(붙임줄·코드 글자 등)과 맞닿은 이음줄을 떼어 낸다.
 * 왼쪽 끝에서 바깥쪽 가장자리를 따라가며 활 모양 획 하나만 고르고, 나머지는 따로 돌려준다.
 */
function splitSlur(g: Blob, W: number, sp: number): Blob[] | null {
  const w = g.x1 - g.x0
  if (w < 2.5 * sp || g.y1 - g.y0 > 0.8 * w || fitCurve(g, W, sp)) return null
  const at = new Set(g.px)
  const thick = Math.max(4, Math.round(0.26 * sp))
  const runs = (x: number): [number, number][] => {
    const out: [number, number][] = []
    for (let y = g.y0; y < g.y1; y++)
      if (at.has(y * W + x)) {
        const a = y
        while (at.has((y + 1) * W + x)) y++
        out.push([a, y])
      }
    return out
  }
  const cols = Array.from({ length: w }, (_, i) => runs(g.x0 + i))
  let best: { px: number[]; c: Curve } | null = null
  for (const dir of [1, -1])
    for (const first of [0, -1]) {
      // 시작: 왼쪽 끝 열의 맨 위 또는 맨 아래 획. 여러 열을 되짚어 직선으로 다음 자리를 짐작한다
      const hist: [number, number][] = []
      const px: number[] = []
      for (let i = 0; i < w; i++) {
        const rs = cols[i]
        if (!rs.length) continue
        const edge = (r: [number, number]) => (dir > 0 ? r[0] : r[1])
        if (!hist.length) {
          const r = rs.at(first)!
          if (r[1] - r[0] + 1 > thick) continue
          hist.push([i, edge(r)])
          for (let y = r[0]; y <= r[1]; y++) px.push(y * W + g.x0 + i)
          continue
        }
        const last = hist[hist.length - 1]
        const back = hist[Math.max(0, hist.length - 14)]
        const slope = last[0] - back[0] > 5 ? (last[1] - back[1]) / (last[0] - back[0]) : 0
        const guess = last[1] + slope * (i - last[0])
        // 가장자리가 짐작과 맞는 획을 고르고, 글자와 붙어 두꺼운 곳은 짐작한 두께만큼만 가진다
        const r = rs.reduce((a, b) => (Math.abs(edge(b) - guess) < Math.abs(edge(a) - guess) ? b : a))
        const ok = Math.abs(edge(r) - guess) <= 2.2
        const e = ok ? edge(r) : Math.round(guess)
        if (ok) hist.push([i, e])
        const n = ok ? Math.min(thick, r[1] - r[0] + 1) : thick
        for (let k = 0; k < n; k++) {
          const q = (e + dir * k) * W + g.x0 + i
          if (at.has(q)) px.push(q)
        }
      }
      if (hist.length < 0.6 * w) continue
      const c = fitCurve(bound(px, W), W, sp)
      if (c && c.x1 - c.x0 > 0.85 * w && (!best || px.length < best.px.length * 0.97)) best = { px, c }
    }
  if (!best) return null
  const own = new Set(best.px)
  const rest = g.px.filter((q) => !own.has(q))
  const out = [bound(best.px, W)]
  if (rest.length) {
    const b = bound(rest, W)
    const m = new Bitmap(b.x1 - b.x0, b.y1 - b.y0)
    for (const q of rest) m.d[(Math.floor(q / W) - b.y0) * m.w + (q % W) - b.x0] = 1
    for (const f of blobs(m)) {
      if (f.n < 12) continue
      out.push(
        bound(
          f.px.map((q) => (Math.floor(q / m.w) + b.y0) * W + (q % m.w) + b.x0),
          W,
        ),
      )
    }
  }
  return out
}

/** 오선과 겹쳐 끊긴 붙임줄 조각을 한 곡선으로 맞으면 합친다. */
function joinCurveParts(groups: Blob[], W: number, staves: StaffSymbols[]) {
  const sp = staves[0]?.st.sp ?? 20
  const thin = (g: Blob) => g.n < 0.32 * sp * (g.x1 - g.x0 + 2) && g.y1 - g.y0 < 1.6 * sp && g.n >= 3
  const inBand = (g: Blob) => staves.some((s) => g.y1 > s.st.lines[0] - 5 * sp && g.y0 < s.st.lines[4] + 3 * sp)
  const c = groups.filter((g) => thin(g) && inBand(g)).sort((a, b) => a.x0 - b.x0)
  const gone = new Set<Blob>()
  for (let i = 0; i < c.length; i++) {
    let g = c[i]
    if (gone.has(g)) continue
    for (let j = i + 1; j < c.length; j++) {
      const q = c[j]
      if (gone.has(q)) continue
      if (q.x0 - g.x1 > 2.2 * sp) break
      if (q.x0 < g.x1 - 3 || Math.max(q.y0 - g.y1, g.y0 - q.y1) > 0.35 * sp) continue
      const u = bound(g.px.concat(q.px), W)
      if (u.x1 - u.x0 > 0.75 * sp && !fitCurve(u, W, sp, 0.35, 1.1)) {
        // 조각이 너무 작아 아직 곡선이 아닐 수 있으니 다음 조각까지 한 번 더 본다
        const r = c.slice(j + 1).find((v) => !gone.has(v) && v.x0 >= q.x1 - 3 && v.x0 - q.x1 < 2.2 * sp && Math.abs(v.y0 - q.y0) < sp)
        const u3 = r && bound(u.px.concat(r.px), W)
        if (!u3 || !fitCurve(u3, W, sp, 0.35, 1.1)) continue
        gone.add(r)
        gone.add(q)
        g = replace(g, u3)
        continue
      }
      gone.add(q)
      g = replace(g, u)
    }
  }
  for (let i = groups.length - 1; i >= 0; i--) if (gone.has(groups[i])) groups.splice(i, 1)
  function replace(a: Blob, b: Blob): Blob {
    groups[groups.indexOf(a)] = b
    return b
  }
}

/** 붙임줄·이음줄이면 3차 곡선으로 맞춘다. */
function fitCurve(g: Blob, W: number, sp: number, cover = 0.45, tol = Math.max(1.0, 0.016 * (g.x1 - g.x0))): Curve | null {
  const w = g.x1 - g.x0
  if (w < 0.75 * sp || g.y1 - g.y0 < 3 || g.y1 - g.y0 > Math.max(0.75 * w, 8)) return null
  const top = new Int32Array(w).fill(1 << 30)
  const bot = new Int32Array(w).fill(-1)
  const cnt = new Int32Array(w)
  for (const q of g.px) {
    const x = (q % W) - g.x0
    const y = (q - (q % W)) / W
    if (y < top[x]) top[x] = y
    if (y > bot[x]) bot[x] = y
    cnt[x]++
  }
  const xs: number[] = []
  const ys: number[] = []
  const th: number[] = []
  for (let x = 0; x < w; x++) {
    if (!cnt[x]) continue
    const t = bot[x] - top[x] + 1
    if (t > cnt[x] + 1 || t > 0.6 * sp) {
      if (x > 3 && x < w - 4) return null
      continue
    }
    xs.push((x + 0.5) / w)
    ys.push((top[x] + bot[x] + 1) / 2)
    if (x > w * 0.3 && x < w * 0.7) th.push(t)
  }
  if (xs.length < cover * w) return null
  if (!th.length) th.push(Math.round(0.16 * sp))
  const co = polyfit3(xs, ys)
  const f = (t: number) => co[0] + t * (co[1] + t * (co[2] + t * co[3]))
  let e = 0
  for (let i = 0; i < xs.length; i++) e += (f(xs[i]) - ys[i]) ** 2
  e = Math.sqrt(e / xs.length)
  const sag = Math.abs(f(0.5) - (f(0) + f(1)) / 2)
  if (e > tol || sag < Math.max(2, 0.03 * w)) return null
  th.sort((a, b) => a - b)
  return {
    x0: g.x0,
    x1: g.x1,
    c: [co[0], co[0] + co[1] / 3, co[0] + (2 * co[1] + co[2]) / 3, co[0] + co[1] + co[2] + co[3]],
    th: th[th.length >> 1],
  }
}

function polyfit3(x: number[], y: number[]): number[] {
  const n = 4
  const A = Array.from({ length: n }, () => new Array<number>(n + 1).fill(0))
  for (let i = 0; i < x.length; i++) {
    const v = [1, x[i], x[i] ** 2, x[i] ** 3]
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) A[r][c] += v[r] * v[c]
      A[r][n] += v[r] * y[i]
    }
  }
  for (let c = 0; c < n; c++) {
    let p = c
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r
    ;[A[c], A[p]] = [A[p], A[c]]
    const d = A[c][c] || 1e-12
    for (let r = 0; r < n; r++) {
      if (r === c) continue
      const m = A[r][c] / d
      for (let q = c; q <= n; q++) A[r][q] -= m * A[c][q]
    }
  }
  return A.map((r, i) => r[n] / (r[i] || 1e-12))
}
