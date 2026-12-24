/**
 * 인식 결과를 조옮김 엔진(transposer.ts)이 그대로 읽을 수 있는 벡터 악보 PDF로 바꾼다.
 *
 * 쪽을 덮는 그림 하나를 다음과 같이 풀어 쓴다.
 *  - 오선·기둥·빔·마디줄·이음줄: 경로
 *  - 음표 머리·꼬리·임시표: Bravura 윤곽선 (TPXMusic Type3 글꼴, Maestro와 같은 문자 배치)
 *  - 쉼표·박자표·셋잇단 숫자·코드·가사: 원본 점을 그대로 담은 Type3 글리프
 *  - 제목·저작권 표시·사이트 주소 등 나머지: 원본 점을 그대로 담은 쪽 크기 그림
 * 그림 밖에 따로 얹힌 워터마크 등은 원본 그대로 둔다.
 */
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFPageLeaf, PDFRawStream, PDFRef } from 'pdf-lib'
import { GLYPHS, type GlyphOutline } from '../glyphsBravura'
import { IDENT, Matrix, dget, mmul, pageContentBytes } from '../pdfscore'
import { Instr, parseContentStream, unparseContentStream } from '../contentStream'
import { NOTE_GLYPHS } from './glyphsNotes'
import { Bitmap, isFullPage, isUpright } from './raster'
import { Blob, blobBitmap, blobs } from './staff'
import { dilate, template } from './match'
import { TEMPLATE_SP } from './templates'
import { ChordPiece, PageSymbols, bound } from './recognize'

const N = (v: number) => String(Math.round(v * 1000) / 1000)

// ---------------------------------------------------------------- Type3 글꼴
/** 글리프 하나 = 문자 하나. 255개를 넘거나 같은 문자가 또 나오면 다음 글꼴에 넣는다. */
class FontPool {
  fonts: { chars: { ch: string; adv: number; proc: string }[]; has: Set<string> }[] = []
  refs: PDFRef[] = []

  constructor(
    public prefix: string,
    /** BaseFont 이름 (Arial이 들어 있으면 엔진이 코드 글자로 본다) */
    private base: string | null,
    private music: boolean,
    /** 한 글꼴 안에서 같은 문자를 두 번 쓰지 않는다 */
    private unique: boolean,
  ) {}

  /** [글꼴 번호, 문자 코드] */
  add(ch: string, adv: number, proc: string): [number, number] {
    let i = this.fonts.findIndex((f) => f.chars.length < 220 && !(this.unique && f.has.has(ch)))
    if (i < 0) {
      this.fonts.push({ chars: [], has: new Set() })
      i = this.fonts.length - 1
    }
    const f = this.fonts[i]
    f.chars.push({ ch, adv, proc })
    f.has.add(ch)
    return [i, 32 + f.chars.length]
  }

  build(doc: PDFDocument) {
    const ctx = doc.context
    for (const [i, f] of this.fonts.entries()) {
      const procs = ctx.obj({}) as PDFDict
      const diffs = ctx.obj([33]) as PDFArray
      const uni: string[] = []
      f.chars.forEach((c, k) => {
        const nm = PDFName.of('g' + k)
        procs.set(nm, ctx.register(ctx.flateStream(c.proc)))
        diffs.push(nm)
        const hex = [...Array(c.ch.length)].map((_, j) => c.ch.charCodeAt(j).toString(16).padStart(4, '0')).join('')
        uni.push(`<${(33 + k).toString(16).padStart(2, '0')}> <${hex}>`)
      })
      const blocks: string[] = []
      for (let k = 0; k < uni.length; k += 100) {
        const b = uni.slice(k, k + 100)
        blocks.push(`${b.length} beginbfchar\n${b.join('\n')}\nendbfchar`)
      }
      const cmap = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CMapName /TPX def\n/CMapType 2 def\n1 begincodespacerange\n<00> <ff>\nendcodespacerange\n${blocks.join('\n')}\nendcmap\nend\nend`
      const font = ctx.obj({
        Type: 'Font',
        Subtype: 'Type3',
        FontBBox: [0, 0, 0, 0],
        FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        FirstChar: 33,
        LastChar: 32 + f.chars.length,
        Widths: f.chars.map((c) => c.adv),
        Resources: {},
      }) as PDFDict
      if (this.music) font.set(PDFName.of('TPXMusic'), ctx.obj(true))
      if (this.base) font.set(PDFName.of('BaseFont'), PDFName.of(this.base + i))
      const enc = ctx.obj({ Type: 'Encoding' }) as PDFDict
      enc.set(PDFName.of('Differences'), diffs)
      font.set(PDFName.of('CharProcs'), procs)
      font.set(PDFName.of('Encoding'), enc)
      font.set(PDFName.of('ToUnicode'), ctx.register(ctx.flateStream(cmap)))
      this.refs.push(ctx.register(font))
    }
  }
}

function outlineProc(g: GlyphOutline, sx: number, sy: number, dx = 0, dy = 0): { adv: number; proc: string } {
  const adv = g.adv * sx * 1000
  const box = outlineBox(g)
  const X = (x: number) => N((x * sx + dx) * 1000)
  const Y = (y: number) => N((y * sy + dy) * 1000)
  const out = [`${N(adv)} 0 ${X(box[0])} ${Y(box[1])} ${X(box[2])} ${Y(box[3])} d1`]
  for (const [op, pts] of g.ops) out.push([...pts.map(([x, y]) => `${X(x)} ${Y(y)}`), op].join(' '))
  out.push('f')
  return { adv, proc: out.join('\n') }
}

function outlineBox(g: GlyphOutline): [number, number, number, number] {
  const xs = g.ops.flatMap(([, p]) => p.map((q) => q[0]))
  const ys = g.ops.flatMap(([, p]) => p.map((q) => q[1]))
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

/** 점 그림 글리프. ux, uy = 1픽셀의 글리프 단위 크기, oy = 기준선에서 그림 아래 끝까지(위로 +, 글리프 단위) */
function bitmapProc(b: Bitmap, ux: number, uy: number, oy: number): { adv: number; proc: string } {
  const row = (b.w + 7) >> 3
  let hex = ''
  for (let y = 0; y < b.h; y++) {
    for (let i = 0; i < row; i++) {
      let v = 0
      for (let k = 0; k < 8; k++) v = (v << 1) | b.get(i * 8 + k, y)
      hex += v.toString(16).padStart(2, '0')
    }
  }
  const w = b.w * ux
  const h = b.h * uy
  const proc = `${N(w)} 0 0 ${N(oy)} ${N(w)} ${N(oy + h)} d1\nq ${N(w)} 0 0 ${N(h)} 0 ${N(oy)} cm\nBI /IM true /W ${b.w} /H ${b.h} /BPC 1 /D [1 0] /F /AHx ID ${hex}>\nEI Q`
  return { adv: w, proc }
}

// ---------------------------------------------------------------- 문서 전체
/** 음표와 함께 움직일 덩어리에 주는 문자(엔진의 꼬리 문자), 그대로 둘 덩어리에 주는 문자 */
const MOVE = 'k'
const STAY = 'Î'
const FLAG_CH: Record<string, string> = { u8: 'j', d8: 'J', u16: 'r', d16: 'R', u32: 'k', d32: 'K' }
const FLAG_SRC: Record<string, string> = {
  u8: 'flag8Up',
  d8: 'flag8Down',
  u16: 'flag16Up',
  d16: 'flag16Down',
  u32: 'flag32Up',
  d32: 'flag32Down',
}
const HEAD_CH = { black: 'œ', half: '˙', whole: 'w' } as const
const ACC_CH: Record<string, string> = { sharp: '#', flat: 'b', natural: 'n', dsharp: 'Ü', dflat: 'º' }
const ROOTS = 'ABCDEFG/'

type Shape = { b: Bitmap; dy: number; at: [number, number] }

export class Vectorizer {
  private music = new FontPool('TPXm', null, true, false)
  private chord = new FontPool('TPXc', 'Arial-TPX', false, true)
  private text = new FontPool('TPXt', 'TPXText', false, false)
  private std = new Map<string, [number, number]>()
  private shapes = new Map<string, Shape[]>()
  private pua = 0xe000
  /** 코드 글자의 기준: 근음 대문자 높이(px) */
  private capPx = 28
  private jobs: { node: PDFPageLeaf; keep: Instr[]; body: string; bg: Bitmap; m: Matrix }[] = []

  private dropped: PDFRef[] = []

  constructor(private doc: PDFDocument) {}

  /** 표준 기호를 만들고, 문서 전체의 코드 글자 모양을 모은다. */
  prepare(pages: PageSymbols[]) {
    const T = 4 * TEMPLATE_SP
    for (const kind of ['black', 'half', 'whole'] as const) {
      const g = NOTE_GLYPHS[{ black: 'headBlack', half: 'headHalf', whole: 'headWhole' }[kind]]
      const f = template(kind, 1).b.w / T / g.adv
      const o = outlineProc(g, f, f)
      this.std.set(HEAD_CH[kind], this.music.add(HEAD_CH[kind], o.adv, o.proc))
    }
    for (const [nm, ch] of Object.entries(ACC_CH)) {
      const o = outlineProc(GLYPHS[nm], 1, 1)
      this.std.set(ch, this.music.add(ch, o.adv, o.proc))
    }
    for (const [nm, src] of Object.entries(FLAG_SRC)) {
      const g = NOTE_GLYPHS[src]
      const [x0, y0, x1, y1] = outlineBox(g)
      const t = template(nm, 1).b
      const sx = t.w / T / (x1 - x0)
      const sy = t.h / T / (y1 - y0)
      // 원점: 위로 뻗은 기둥이면 꼬리의 위 끝, 아래로 뻗은 기둥이면 아래 끝
      const o = outlineProc(g, sx, sy, -x0 * sx, nm[0] === 'u' ? -y1 * sy : -y0 * sy)
      this.std.set('F' + nm, this.music.add(FLAG_CH[nm], o.adv, o.proc))
    }
    // 코드 근음 A~G와 '/': 문서에 나온 모양을 쓰고, 없으면 템플릿을 같은 크기로 맞춰 쓴다
    const inst = new Map<string, { b: Bitmap; dy: number }>()
    const caps: number[] = []
    for (const pg of pages)
      for (const s of pg.staves)
        for (const c of s.chords) {
          if (c.acc || c.ch === null || !ROOTS.includes(c.ch)) continue
          if ('ABDEF'.includes(c.ch)) caps.push(c.g.y1 - c.g.y0)
          if (!inst.has(c.ch)) inst.set(c.ch, { b: blobBitmap(pg.background, c.g), dy: c.base - c.g.y1 })
        }
    if (caps.length) this.capPx = caps.sort((a, b) => a - b)[caps.length >> 1]
    for (const ch of ROOTS) {
      const s = inst.get(ch) ?? { b: template('L_' + ch, this.capPx / 28).b, dy: 0 }
      this.shapes.set(ch, [{ ...s, at: this.addChordShape(ch, s.b, s.dy) }])
    }
  }

  /** 코드 글자 1em의 픽셀 수 (Arial 대문자 높이 = 0.716em) */
  private get chordEm() {
    return this.capPx / 0.716
  }

  private addChordShape(ch: string, b: Bitmap, dy: number): [number, number] {
    const u = 1000 / this.chordEm
    const o = bitmapProc(b, u, u, dy * u)
    return this.chord.add(ch, o.adv, o.proc)
  }

  private nextPua(): string {
    if (this.pua > 0xf8ff) this.pua = 0xe000
    return String.fromCharCode(this.pua++)
  }

  addPage(node: PDFPageLeaf, sym: PageSymbols, pageW: number, pageH: number) {
    const { keep, m } = this.originalContent(node, pageW, pageH)
    const sx = m[0] / sym.w
    const sy = m[3] / sym.h
    const X = (x: number) => m[4] + x * sx
    const Y = (y: number) => m[5] + (sym.h - y) * sy
    const out: string[] = ['0 g 0 G 0 J 0 j [] 0 d 0 Tr 0 Tc 0 Tw 100 Tz 0 Ts']
    const show = (pool: FontPool, at: [number, number], size: number, x: number, y: number) =>
      out.push(`BT /${pool.prefix}${at[0]} 1 Tf ${N(size)} 0 0 ${N(size)} ${N(x)} ${N(y)} Tm <${at[1].toString(16).padStart(2, '0')}> Tj ET`)
    const poly = (pts: [number, number][]) => out.push(pts.map(([x, y], i) => `${N(X(x))} ${N(Y(y))} ${i ? 'l' : 'm'}`).join(' ') + ' h f')

    for (const [i, s] of sym.staves.entries()) {
      const { st } = s
      const top = st.lines[0] + 0.5
      const bottom = st.lines[4] + 0.5
      const sp = (bottom - top) / 4
      const gs = 4 * sp * sy // 음악 기호 글자 크기(pt)
      const yp = (p: number) => Y(bottom - (p * sp) / 2)
      // 오선
      for (let k = 0; k < 5; k++) out.push(`${N(st.lw * sy)} w ${N(X(st.x0))} ${N(yp(2 * k))} m ${N(X(st.x1))} ${N(yp(2 * k))} l S`)
      // 마디줄
      for (const b of s.barlines) {
        if (b.x1 - b.x0 > 4) out.push(`${N(X(b.x0))} ${N(yp(0))} ${N((b.x1 - b.x0) * sx)} ${N(yp(8) - yp(0))} re f`)
        else {
          const x = N(X((b.x0 + b.x1) / 2))
          out.push(`${N((b.x1 - b.x0) * sx)} w ${x} ${N(yp(0))} m ${x} ${N(yp(8))} l S`)
        }
      }
      // 기둥
      for (const q of s.stems) out.push(`${N(q.w * sx)} w ${N(X(q.x))} ${N(Y(q.y1 + 1))} m ${N(X(q.x))} ${N(Y(q.y0))} l S`)
      // 빔
      for (const b of s.beams) {
        const y = (x: number, d: number) => b.a + b.b * x + d * b.th * 0.5
        poly([
          [b.x0, y(b.x0, -1)],
          [b.x1, y(b.x1, -1)],
          [b.x1, y(b.x1, 1)],
          [b.x0, y(b.x0, 1)],
        ])
      }
      // 붙임줄·이음줄: 가운데 선 ± 두께(끝은 얇게)
      for (const c of s.curves) {
        const w = (c.x1 - c.x0) / 3
        const end = 0.5
        const mid = Math.max(0, c.th / 2 - end) * (4 / 3)
        const d = [end, end + mid, end + mid, end]
        const P = (k: number, sg: number) => `${N(X(c.x0 + k * w))} ${N(Y(c.c[k] + sg * d[k]))}`
        out.push(`${P(0, -1)} m ${P(1, -1)} ${P(2, -1)} ${P(3, -1)} c ${P(3, 1)} l ${P(2, 1)} ${P(1, 1)} ${P(0, 1)} c h f`)
      }
      for (const g of s.slurs) out.push(slurPath(g, sym.w, X, Y))
      // 음표 머리·꼬리·임시표
      for (const h of s.heads) show(this.music, this.std.get(HEAD_CH[h.kind])!, gs * h.scale, X(h.x), yp(h.p))
      for (const f of s.flags) show(this.music, this.std.get('F' + f.name)!, gs * f.scale, X(f.x), Y(f.name[0] === 'u' ? f.y : f.y + f.t.b.h))
      for (const a of s.accs) show(this.music, this.std.get(ACC_CH[a.name])!, gs * a.scale, X(a.x), yp(a.p ?? 0))
      // 원본 점을 그대로 쓰는 음악 기호 (기준점: 왼쪽 끝, 세로 가운데)
      const u = [(1000 * sx) / gs, (1000 * sy) / gs]
      const blobGlyph = (ch: string, b: Bitmap, x: number, y0: number) => {
        const o = bitmapProc(b, u[0], u[1], (-b.h / 2) * u[1])
        show(this.music, this.music.add(ch, o.adv, o.proc), gs, X(x), Y(y0 + b.h / 2))
      }
      if (s.clef) blobGlyph('&', s.clef.t.b, s.clef.x, s.clef.y)
      for (const r of s.rests) {
        const o = this.shared(`${r.name}@${r.t.b.w}x${r.t.b.h}`, () => bitmapProc(r.t.b, u[0], u[1], (-r.t.b.h / 2) * u[1]))
        show(this.music, o, gs, X(r.x), Y(r.y + r.t.b.h / 2))
      }
      const cut = (g: Blob) => blobBitmap(sym.background, g)
      for (const g of s.dots) blobGlyph('.', cut(g), g.x0, g.y0)
      for (const g of s.attached) blobGlyph(MOVE, cut(g), g.x0, g.y0)
      for (const g of s.fixed) blobGlyph(STAY, cut(g), g.x0, g.y0)
      // 코드
      for (const c of s.chords) this.emitChord(c, sym, gs, sp, X, Y, sy, show)
      // 글자
      const chordTop = Math.min(...s.chords.map((c) => c.g.y0), 1e9)
      const isAbove = (g: Blob) => g.y1 <= st.lines[0] && !(i > 0 && g.y1 < chordTop - 2)
      // 같은 줄의 가사는 기준선을 맞춘다 (엔진이 높이로 줄을 구별한다)
      const base = new Map<Blob, number>()
      let row: Blob[] = []
      const endRow = () => {
        const y = Math.max(...row.map((g) => g.y1))
        row.forEach((g) => base.set(g, y))
      }
      for (const g of s.text.filter((g) => !isAbove(g)).sort((a, b) => a.y1 - b.y1)) {
        if (row.length && g.y1 - row[row.length - 1].y1 > 0.3 * sp) {
          endRow()
          row = []
        }
        row.push(g)
      }
      if (row.length) endRow()
      for (const g0 of s.text) {
        const above = isAbove(g0)
        const v = above ? volta(g0, sym.w, sp) : { lines: [], rest: g0 }
        for (const [x0, y0, x1, y1, w] of v.lines) out.push(`${N(w * sx)} w ${N(X(x0))} ${N(Y(y0))} m ${N(X(x1))} ${N(Y(y1))} l S`)
        const g = v.rest
        if (!g) continue
        const b = cut(g)
        if (above) {
          // 코드 줄 근처 글자(빠르기·도돌이 괄호 등)는 코드와 함께 움직이도록 코드 글꼴에 넣는다
          show(this.chord, this.addChordShape(this.nextPua(), b, 0), this.chordEm * sy, X(g.x0), Y(g.y1))
        } else {
          const size = ((g.y1 - g.y0) * sy) / 0.85
          const o = bitmapProc(b, (1000 * sx) / size, (1000 * sy) / size, (((base.get(g) ?? g.y1) - g.y1) * sy * 1000) / size)
          show(this.text, this.text.add('가', o.adv, o.proc), size, X(g.x0), Y(base.get(g) ?? g.y1))
        }
      }
    }
    this.jobs.push({ node, keep, body: out.join('\n'), bg: sym.background, m })
  }

  private shared(key: string, make: () => { adv: number; proc: string }): [number, number] {
    let r = this.std.get(key)
    if (!r) {
      const o = make()
      r = this.music.add(STAY, o.adv, o.proc)
      this.std.set(key, r)
    }
    return r
  }

  private emitChord(
    c: ChordPiece,
    sym: PageSymbols,
    gs: number,
    sp: number,
    X: (x: number) => number,
    Y: (y: number) => number,
    sy: number,
    show: (pool: FontPool, at: [number, number], size: number, x: number, y: number) => void,
  ) {
    const { g } = c
    const h = g.y1 - g.y0
    if (c.acc) {
      const [nm, oy] = ({ '#': ['sharp', 0.5], b: ['flat', 33 / 46], n: ['natural', 0.5] } as Record<string, [string, number]>)[c.ch!]
      const full = template(nm, sp / TEMPLATE_SP).b.h
      show(this.music, this.std.get(c.ch!)!, Math.min(0.85, h / full) * gs, X(g.x0), Y(g.y0 + oy * h))
      return
    }
    const size = this.chordEm * sy
    if (c.ch !== null && ROOTS.includes(c.ch)) {
      const s = this.shapes.get(c.ch)![0]
      show(this.chord, s.at, size, X(g.x0), Y(g.y1 + s.dy))
      return
    }
    const b = blobBitmap(sym.background, g)
    const dy = c.base - g.y1
    const ch = c.ch ?? this.nextPua()
    const list = this.shapes.get(ch) ?? []
    let s = c.ch === null ? undefined : list.find((q) => Math.abs(q.b.w - b.w) <= 1 && Math.abs(q.b.h - b.h) <= 1 && Math.abs(q.dy - dy) <= 1)
    if (!s) {
      s = { b, dy, at: this.addChordShape(ch, b, dy) }
      list.push(s)
      this.shapes.set(ch, list)
    }
    show(this.chord, s.at, size, X(g.x0), Y(c.base))
  }

  /** 원본 내용에서 쪽 그림과 보이지 않는 글자(OCR)만 뺀 나머지와, 쪽 그림의 위치 행렬 */
  private originalContent(node: PDFPageLeaf, pw: number, ph: number): { keep: Instr[]; m: Matrix } {
    const doc = this.doc
    const xo = dget(doc, node.Resources(), 'XObject') as PDFDict | undefined
    const keep: Instr[] = []
    let ctm: Matrix = IDENT
    let tr = 0
    let m: Matrix | null = null
    const drop: PDFRef[] = []
    const stack: [Matrix, number][] = []
    for (const ins of parseContentStream(pageContentBytes(doc, node))) {
      const { op, operands } = ins
      const num = (k: number) => {
        const o = operands[k]
        return o && o.k === 'num' ? o.v : 0
      }
      if (op === 'q') stack.push([ctm, tr])
      else if (op === 'Q') [ctm, tr] = stack.pop() ?? [ctm, tr]
      else if (op === 'cm') ctm = mmul([num(0), num(1), num(2), num(3), num(4), num(5)], ctm)
      else if (op === 'Tr') tr = num(0)
      else if (['Tj', 'TJ', "'", '"'].includes(op) && tr === 3) continue
      else if (op === 'Do' && isUpright(ctm)) {
        const o = operands[0]
        const key = o && o.k === 'name' ? PDFName.of(o.v) : null
        const ref = key && xo ? xo.get(key) : undefined
        const x = ref && doc.context.lookup(ref)
        const isImage = x instanceof PDFRawStream && x.dict.get(PDFName.of('Subtype')) === PDFName.of('Image')
        // 쪽 그림과, 그 위에 덧그린 불투명 그림(이미 합쳐서 읽었다)을 뺀다
        const page = m === null && isFullPage(ctm, pw, ph)
        const patch = m !== null && isImage && !['SMask', 'Mask', 'ImageMask'].some((k) => x.dict.has(PDFName.of(k)))
        if (isImage && (page || patch)) {
          if (page) m = ctm
          if (ref instanceof PDFRef) drop.push(ref)
          xo!.delete(key!)
          continue
        }
      }
      keep.push(ins)
    }
    if (!m) throw new Error('쪽 그림을 찾지 못했습니다.')
    this.dropped.push(...drop)
    return { keep, m }
  }

  finish() {
    const { doc } = this
    const ctx = doc.context
    const pools = [this.music, this.chord, this.text]
    pools.forEach((p) => p.build(doc))
    this.dropped.forEach((r) => ctx.delete(r))
    for (const { node, keep, body, bg, m } of this.jobs) {
      const res = node.Resources() ?? (ctx.obj({}) as PDFDict)
      node.set(PDFName.of('Resources'), res)
      const sub = (k: string) => {
        const d = dget(doc, res, k)
        if (d instanceof PDFDict) return d
        const n = ctx.obj({}) as PDFDict
        res.set(PDFName.of(k), n)
        return n
      }
      const fonts = sub('Font')
      for (const p of pools) p.refs.forEach((r, i) => body.includes(`/${p.prefix}${i} `) && fonts.set(PDFName.of(p.prefix + i), r))
      let draw = ''
      const box = ink(bg)
      if (box) {
        const c = bg.crop(...box)
        sub('XObject').set(PDFName.of('TPXbg'), maskImage(doc, c))
        const [sx, sy] = [m[0] / bg.w, m[3] / bg.h]
        draw = `q 0 g ${N(c.w * sx)} 0 0 ${N(c.h * sy)} ${N(m[4] + box[0] * sx)} ${N(m[5] + (bg.h - box[3]) * sy)} cm /TPXbg Do Q\n`
      }
      const head = unparseContentStream([{ operands: [], op: 'q' }, ...keep, { operands: [], op: 'Q' }])
      const tail = new TextEncoder().encode(`\n${draw}q ${body}\nQ\n`)
      const all = new Uint8Array(head.length + tail.length)
      all.set(head)
      all.set(tail, head.length)
      node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(all)))
    }
  }
}

/** 도돌이 괄호처럼 한 줄로 길게 그은 선(과 끝의 세로 획)을 떼어 낸다. */
function volta(g: Blob, W: number, sp: number): { lines: [number, number, number, number, number][]; rest: Blob | null } {
  const w = g.x1 - g.x0
  const h = g.y1 - g.y0
  const none = { lines: [], rest: g }
  if (w < 5 * sp || h > 5 * sp) return none
  const rows = new Int32Array(h)
  for (const q of g.px) rows[Math.floor(q / W) - g.y0]++
  const on = [...rows.keys()].filter((y) => rows[y] > 0.6 * w)
  if (!on.length || on.length > 6 || on[on.length - 1] - on[0] >= 6) return none
  const ya = on[0]
  const yb = on[on.length - 1]
  const hit = g.px.filter((q) => {
    const y = Math.floor(q / W) - g.y0
    return y >= ya && y <= yb
  })
  let x0 = 1e9
  let x1 = 0
  for (const q of hit) {
    x0 = Math.min(x0, q % W)
    x1 = Math.max(x1, (q % W) + 1)
  }
  const cy = g.y0 + (ya + yb + 1) / 2
  const lines: [number, number, number, number, number][] = [[x0, cy, x1, cy, yb - ya + 1]]
  const legs = new Set<number>()
  for (const [a, b] of [
    [x0, x0 + 5],
    [x1 - 5, x1],
  ]) {
    const col = new Map<number, number>()
    for (const q of g.px) if (q % W >= a - 2 && q % W < b + 2) col.set(q % W, (col.get(q % W) ?? 0) + 1)
    const xs = [...col].filter(([, n]) => n > 0.8 * h && n > 0.8 * sp).map(([x]) => x)
    if (!xs.length) continue
    const [l, r] = [Math.min(...xs), Math.max(...xs) + 1]
    lines.push([(l + r) / 2, g.y0, (l + r) / 2, g.y1, r - l])
    for (let x = l - 1; x <= r; x++) legs.add(x)
  }
  const px = g.px.filter((q) => {
    const y = Math.floor(q / W) - g.y0
    return !(y >= ya - 1 && y <= yb + 1) && !legs.has(q % W)
  })
  return { lines, rest: px.length ? bound(px, W) : null }
}

function ink(b: Bitmap): [number, number, number, number] | null {
  let [x0, y0, x1, y1] = [b.w, b.h, 0, 0]
  for (let y = 0; y < b.h; y++)
    for (let x = 0; x < b.w; x++)
      if (b.d[y * b.w + x]) {
        if (x < x0) x0 = x
        if (x >= x1) x1 = x + 1
        if (y < y0) y0 = y
        y1 = y + 1
      }
  return x1 ? [x0, y0, x1, y1] : null
}

function maskImage(doc: PDFDocument, b: Bitmap): PDFRef {
  const row = (b.w + 7) >> 3
  const d = new Uint8Array(row * b.h)
  for (let y = 0; y < b.h; y++) for (let x = 0; x < b.w; x++) if (b.d[y * b.w + x]) d[y * row + (x >> 3)] |= 128 >> (x & 7)
  return doc.context.register(
    doc.context.flateStream(d, { Type: 'XObject', Subtype: 'Image', ImageMask: true, Width: b.w, Height: b.h, BitsPerComponent: 1, Decode: [1, 0] }),
  )
}

/** 큰 이음줄 덩어리의 위·아래 가장자리를 따라간 경로 (엔진이 곡선으로 알아보게 c 연산자로 쓴다) */
function slurPath(g: Blob, W: number, X: (x: number) => number, Y: (y: number) => number): string {
  const w = g.x1 - g.x0
  const top = new Float64Array(w).fill(1e9)
  const bot = new Float64Array(w).fill(-1)
  for (const q of g.px) {
    const x = q % W
    const y = (q - x) / W
    if (y < top[x - g.x0]) top[x - g.x0] = y
    if (y + 1 > bot[x - g.x0]) bot[x - g.x0] = y + 1
  }
  const n = Math.max(2, Math.round(w / 8))
  const pick = (a: Float64Array) => {
    const pts: [number, number][] = []
    for (let i = 0; i <= n; i++) {
      const c = (i * w) / n
      let s = 0
      let m = 0
      for (let x = Math.max(0, Math.floor(c - 3)); x < Math.min(w, c + 4); x++)
        if (bot[x] >= 0) {
          s += a[x]
          m++
        }
      if (m) pts.push([X(g.x0 + c), Y(s / m)])
    }
    return pts
  }
  const a = pick(top)
  const b = pick(bot).reverse()
  const seg = (p: [number, number][]) =>
    p
      .slice(1)
      .map((q, i) => {
        const o = p[i]
        const t = (k: number) => `${N(o[0] + ((q[0] - o[0]) * k) / 3)} ${N(o[1] + ((q[1] - o[1]) * k) / 3)}`
        return `${t(1)} ${t(2)} ${N(q[0])} ${N(q[1])} c`
      })
      .join(' ')
  return `${N(a[0][0])} ${N(a[0][1])} m ${seg(a)} ${N(b[0][0])} ${N(b[0][1])} l ${seg(b)} h f`
}

/** 1쪽 제목(과 바로 밑 부제)의 [가운데 x, 아래 끝 y] 픽셀. 없으면 null */
export function titleAnchor(sym: PageSymbols): [number, number] | null {
  const { background: bg, w } = sym
  const first = sym.staves[0]
  if (!first) return null
  const { sp } = first.st
  const yb = Math.round(first.st.lines[0] - 5 * sp)
  if (yb < 10) return null
  const r = Math.round(1.1 * sp)
  const near = blobs(dilate(bg, r, 3, 0, yb), 0, 0, w, yb)
    .map((g) => ({ x0: g.x0 + r, x1: g.x1 - r, y0: g.y0 + 3, y1: g.y1 - 3 }))
    .filter((g) => Math.abs((g.x0 + g.x1) / 2 - w / 2) < 0.05 * w && g.y1 - g.y0 > 0.8 * sp && g.y1 - g.y0 < 8 * sp)
  if (!near.length) return null
  let cur = near.reduce((a, b) => (b.y1 - b.y0 > a.y1 - a.y0 ? b : a))
  const cx = (cur.x0 + cur.x1) / 2
  for (;;) {
    const c = cur
    const next = near.filter((g) => g.y0 >= c.y1 - 2 && g.y0 - c.y1 < 4 * sp && (g.y1 - g.y0 > 1.1 * sp || g.y0 - c.y1 < 2 * sp)).sort((a, b) => a.y0 - b.y0)[0]
    if (!next) break
    cur = next
  }
  return [cx, cur.y1]
}
