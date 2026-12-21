/**
 * PDF 콘텐츠 스트림 해석/재작성 모듈 (pdfscore.py 포팅).
 *
 * 페이지 콘텐츠 스트림을 '아이템' 단위(글리프 하나, 텍스트 덩어리 하나, 경로 하나,
 * 그래픽 상태 연산자 하나)로 쪼개고, 각 아이템을 그대로 두거나 / 지우거나 /
 * 세로로 옮긴 뒤 다시 콘텐츠 스트림으로 만들어 준다.
 */
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFPageLeaf,
  PDFRawStream,
  PDFRef,
  decodePDFRawStream,
} from 'pdf-lib'
import { CP1252, MAC_ROMAN, encodeCp1252 } from './charsets'
import { Instr, Operand, num as numOp, name as nameOp, str as strOp, parseContentStream, unparseContentStream } from './contentStream'

export type Matrix = [number, number, number, number, number, number]

export const IDENT: Matrix = [1, 0, 0, 1, 0, 0]

/** 행렬 곱 a×b (PDF 방식의 [a b c d e f]). */
export function mmul(a: Matrix, b: Matrix): Matrix {
  return [
    a[0] * b[0] + a[1] * b[2],
    a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2],
    a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4],
    a[4] * b[1] + a[5] * b[3] + b[5],
  ]
}

export function apply(m: Matrix, x: number, y: number): [number, number] {
  return [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]]
}

function opNum(o: Operand): number {
  return o.k === 'num' ? o.v : Number.NaN
}

// 표준 Arial 글자 폭(1/1000 em)
const ARIAL_CHARS = ' !"#$%&\'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz'
const ARIAL_VALUES = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278]
  .concat(Array(10).fill(556))
  .concat([
    278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778,
    722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222,
    222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500,
  ])
export const ARIAL_W = new Map<string, number>()
// Python의 dict(zip(...))처럼 짧은 쪽 길이까지만 짝짓는다
for (let k = 0; k < Math.min(ARIAL_CHARS.length, ARIAL_VALUES.length); k++) ARIAL_W.set(ARIAL_CHARS[k], ARIAL_VALUES[k])

// ----------------------------------------------------------------- pdf-lib 보조
export function lookup(doc: PDFDocument, o: PDFObject | undefined): PDFObject | undefined {
  if (o instanceof PDFRef) return doc.context.lookup(o)
  return o
}

export function dget(doc: PDFDocument, d: PDFDict | undefined, key: string): PDFObject | undefined {
  if (!d) return undefined
  return lookup(doc, d.get(PDFName.of(key)))
}

export function pdfNum(doc: PDFDocument, o: PDFObject | undefined, dflt = 0): number {
  const v = lookup(doc, o)
  if (v instanceof PDFNumber) return v.asNumber()
  return dflt
}

/** Python str(pikepdf 객체)와 비슷한 문자열: 이름은 '/Name', 그 밖은 PDF 표기. */
export function pyStr(o: PDFObject | undefined): string {
  if (o === undefined) return ''
  if (o instanceof PDFName) return '/' + o.decodeText()
  return o.toString()
}

export function streamBytes(doc: PDFDocument, o: PDFObject | undefined): Uint8Array | null {
  const s = lookup(doc, o)
  if (s instanceof PDFRawStream) return decodePDFRawStream(s).decode()
  return null
}

function latin1(b: Uint8Array): string {
  let s = ''
  for (let k = 0; k < b.length; k++) s += String.fromCharCode(b[k])
  return s
}

function hexBytes(h: string): Uint8Array {
  const b = new Uint8Array(Math.floor(h.length / 2))
  for (let k = 0; k < b.length; k++) b[k] = parseInt(h.substr(k * 2, 2), 16)
  return b
}

const UTF16 = new TextDecoder('utf-16be')

// ----------------------------------------------------------------- 폰트 정보
/** 폰트 핸들: 간접 객체면 PDFRef, 직접 객체면 PDFDict (pikepdf 객체 자리) */
export type FontHandle = PDFRef | PDFDict

export class FontInfo {
  res_name: string
  handle: FontHandle
  obj: PDFDict
  subtype: string
  basefont: string
  is_type0: boolean
  is_maestro: boolean
  encoding: string
  tounicode: Map<number, string>
  widths = new Map<number, number>()
  default_width = 0
  private _inv?: Map<string, number>
  private doc: PDFDocument

  constructor(doc: PDFDocument, res_name: string, handle: FontHandle) {
    this.doc = doc
    this.res_name = res_name
    this.handle = handle
    const fobj = (lookup(doc, handle) as PDFDict) ?? doc.context.obj({})
    this.obj = fobj
    this.subtype = pyStr(dget(doc, fobj, 'Subtype'))
    this.basefont = pyStr(dget(doc, fobj, 'BaseFont'))
    this.is_type0 = this.subtype === '/Type0'
    // 이 프로그램이 넣은 Type3 음악 기호 폰트도 Maestro와 같은 문자 배치를 쓴다
    this.is_maestro = this.basefont.includes('Maestro') || fobj.has(PDFName.of('TPXMusic'))
    this.encoding = pyStr(dget(doc, fobj, 'Encoding'))
    this.tounicode = FontInfo.readTounicode(doc, fobj)
    if (this.is_type0) {
      const desc = dget(doc, fobj, 'DescendantFonts') as PDFArray
      const d = lookup(doc, desc.get(0)) as PDFDict
      this.default_width = pdfNum(doc, d.get(PDFName.of('DW')), 1000)
      const w = dget(doc, d, 'W')
      if (w instanceof PDFArray) {
        const arr = w.asArray().map((x) => lookup(doc, x))
        let i = 0
        while (i < arr.length) {
          const first = Math.trunc(pdfNum(doc, arr[i]))
          const nxt = arr[i + 1]
          if (nxt instanceof PDFArray) {
            nxt.asArray().forEach((v, k) => this.widths.set(first + k, pdfNum(doc, v)))
            i += 2
          } else {
            const last = Math.trunc(pdfNum(doc, nxt))
            for (let c = first; c <= last; c++) this.widths.set(c, pdfNum(doc, arr[i + 2]))
            i += 3
          }
        }
      }
    } else {
      const fc = Math.trunc(pdfNum(doc, fobj.get(PDFName.of('FirstChar')), 0))
      const ws = dget(doc, fobj, 'Widths')
      if (ws instanceof PDFArray) ws.asArray().forEach((v, k) => this.widths.set(fc + k, pdfNum(doc, v)))
      const fd = dget(doc, fobj, 'FontDescriptor')
      if (fd instanceof PDFDict) this.default_width = pdfNum(doc, fd.get(PDFName.of('MissingWidth')), 0)
    }
  }

  static readTounicode(doc: PDFDocument, fobj: PDFDict): Map<number, string> {
    const m = new Map<number, string>()
    const tu = fobj.get(PDFName.of('ToUnicode'))
    if (tu === undefined) return m
    let data: string
    try {
      const b = streamBytes(doc, tu)
      if (!b) return m
      data = latin1(b)
    } catch {
      return m
    }
    for (const block of data.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
      for (const mm of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
        m.set(parseInt(mm[1], 16), UTF16.decode(hexBytes(mm[2])))
      }
    }
    for (const block of data.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      for (const mm of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
        const a = parseInt(mm[1], 16)
        const b = parseInt(mm[2], 16)
        const base = parseInt(mm[3], 16)
        for (let i = a; i <= b; i++) m.set(i, String.fromCodePoint(base + i - a))
      }
    }
    return m
  }

  codes(raw: Uint8Array): number[] {
    if (this.is_type0) {
      const out: number[] = []
      for (let i = 0; i < raw.length - 1; i += 2) out.push((raw[i] << 8) | raw[i + 1])
      return out
    }
    return Array.from(raw)
  }

  code_bytes(code: number): Uint8Array {
    if (this.is_type0) return Uint8Array.from([(code >> 8) & 255, code & 255])
    return Uint8Array.from([code & 255])
  }

  width(code: number): number {
    let w = this.widths.has(code) ? this.widths.get(code)! : this.default_width
    if (!w && this.basefont.includes('Arial') && !this.is_type0) {
      // 임베드되지 않은 Arial은 쓰지 않은 글자의 폭이 0으로 들어 있다 -> 표준 폭 사용
      w = code >= 32 && code < 127 ? ARIAL_W.get(String.fromCharCode(code)) ?? 556 : 0
    }
    return w / 1000.0
  }

  get embedded(): boolean {
    const doc = this.doc
    let fd = dget(doc, this.obj, 'FontDescriptor')
    if (this.is_type0) {
      const desc = dget(doc, this.obj, 'DescendantFonts') as PDFArray
      fd = dget(doc, lookup(doc, desc.get(0)) as PDFDict, 'FontDescriptor')
    }
    return fd instanceof PDFDict && ['FontFile', 'FontFile2', 'FontFile3'].some((k) => fd.has(PDFName.of(k)))
  }

  /** 문자 ch를 이 글꼴로 그릴 수 있으면 그 코드, 없으면 null. */
  code_for(ch: string): number | null {
    if (!this._inv) {
      this._inv = new Map()
      for (const [code, u] of this.tounicode) if (!this._inv.has(u)) this._inv.set(u, code)
    }
    if (this._inv.has(ch)) {
      const code = this._inv.get(ch)!
      if (!this.embedded || (this.widths.has(code) ? this.widths.get(code)! : this.default_width)) return code
    }
    if (this.is_type0) return null
    if (!ch.length) return null
    let code: number | null = null
    for (const c of ch) {
      const b = encodeCp1252(c)
      if (b === null) return null
      if (code === null) code = b
    }
    if (code === null) return null
    if (this.embedded && !this.widths.get(code)) return null // 서브셋에 없는 글자
    return code
  }

  /** 글리프의 의미를 나타내는 문자(Maestro 기준, WinAnsi 문자). */
  char(code: number): string {
    if (this.tounicode.has(code)) return this.tounicode.get(code)!
    if (this.is_type0) return '?'
    if (this.encoding.includes('MacRoman')) return MAC_ROMAN[code & 255]
    return CP1252[code & 255]
  }
}

// ----------------------------------------------------------------- 아이템
export interface TState {
  Tc?: number
  Tw?: number
  Tz?: number
  Ts?: number
  Tr?: number
}

export type Payload = Uint8Array | (Uint8Array | Operand)[]

export abstract class Item {
  abstract kind: 'op' | 'text' | 'path'
  action: 'keep' | 'delete' = 'keep'
  /** 페이지 좌표 기준 아핀 변환 또는 null */
  xform: Matrix | null = null
}

/** 그래픽 상태 연산자 등 (q, Q, cm, gs, 색상...). */
export class OpItem extends Item {
  kind = 'op' as const
  constructor(public operands: Operand[], public op: string, public raw?: Uint8Array) {
    super()
  }
}

/** 텍스트 표시 연산 하나(또는 Maestro 폰트일 경우 글리프 하나). */
export class TextItem extends Item {
  kind = 'text' as const
  x: number
  y: number
  scale: number
  code: number | null = null
  ch: string | null = null
  adv = 0

  constructor(
    public font: FontInfo,
    public size: number,
    public tstate: TState,
    public tm: Matrix,
    public ctm: Matrix,
    public payload: Payload,
    public is_tj_array: boolean,
  ) {
    super()
    const m = mmul(tm, ctm)
    ;[this.x, this.y] = apply(m, 0, tstate.Ts ?? 0)
    this.scale = Math.sqrt(m[0] ** 2 + m[1] ** 2) * size // 페이지 단위 글자 크기
  }

  text(): string {
    if (this.is_tj_array) {
      const out: string[] = []
      for (const p of this.payload as (Uint8Array | Operand)[]) {
        if (p instanceof Uint8Array) out.push(...this.font.codes(p).map((c) => this.font.char(c)))
      }
      return out.join('')
    }
    return this.font
      .codes(this.payload as Uint8Array)
      .map((c) => this.font.char(c))
      .join('')
  }
}

/** 경로 구성 연산들 + 칠하기 연산. */
export class PathItem extends Item {
  kind = 'path' as const
  bbox: [number, number, number, number]
  has_curve = false
  segments: [number, number, number, number][] = []
  is_stroke: boolean
  is_fill: boolean
  clip = false
  raw_ops: Instr[] = []

  constructor(
    public ops: Instr[],
    public paint: string,
    public ctm: Matrix,
    public linewidth: number,
  ) {
    super()
    const pts: [number, number][] = []
    let cur: [number, number] | null = null
    let start: [number, number] | null = null
    for (const { operands, op } of ops) {
      const v = operands.map(opNum)
      if (op === 'm') {
        cur = apply(ctm, v[0], v[1])
        start = cur
        pts.push(cur)
      } else if (op === 'l') {
        const p = apply(ctm, v[0], v[1])
        pts.push(p)
        if (cur !== null) this.segments.push([cur[0], cur[1], p[0], p[1]])
        cur = p
      } else if (op === 'c' || op === 'v' || op === 'y') {
        this.has_curve = true
        for (let i = 0; i < v.length; i += 2) pts.push(apply(ctm, v[i], v[i + 1]))
        cur = pts[pts.length - 1]
      } else if (op === 're') {
        const [x, y, w, h] = v
        const corners: [number, number][] = [apply(ctm, x, y), apply(ctm, x + w, y), apply(ctm, x + w, y + h), apply(ctm, x, y + h)]
        pts.push(...corners)
        cur = corners[0]
      } else if (op === 'h') {
        if (cur !== null && start !== null) this.segments.push([cur[0], cur[1], start[0], start[1]])
        cur = start
      }
    }
    if (pts.length) {
      const xs = pts.map((p) => p[0])
      const ys = pts.map((p) => p[1])
      this.bbox = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
    } else {
      this.bbox = [0, 0, 0, 0]
    }
    this.is_stroke = ['S', 's', 'B', 'B*', 'b', 'b*'].includes(paint)
    this.is_fill = ['f', 'F', 'f*', 'B', 'B*', 'b', 'b*'].includes(paint)
  }

  get w() {
    return this.bbox[2] - this.bbox[0]
  }

  get h() {
    return this.bbox[3] - this.bbox[1]
  }
}

export type AnyItem = OpItem | TextItem | PathItem

const PATH_CONSTRUCT = new Set(['m', 'l', 'c', 'v', 'y', 're', 'h'])
const PATH_PAINT = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'n'])

/** 페이지 콘텐츠(여러 스트림이면 이어 붙인다) */
export function pageContentBytes(doc: PDFDocument, node: PDFPageLeaf): Uint8Array {
  const c = node.Contents()
  const parts: Uint8Array[] = []
  if (c instanceof PDFArray) {
    for (const x of c.asArray()) {
      const b = streamBytes(doc, x)
      if (b) parts.push(b)
    }
  } else if (c) {
    const b = streamBytes(doc, c)
    if (b) parts.push(b)
  }
  let total = 0
  parts.forEach((p) => (total += p.length + 1))
  const out = new Uint8Array(total)
  let pos = 0
  for (const p of parts) {
    out.set(p, pos)
    pos += p.length
    out[pos++] = 10
  }
  return out
}

// ----------------------------------------------------------------- 해석기
export class PageContent {
  fonts = new Map<string, FontInfo>()
  items: AnyItem[] = []
  extra: Instr[] = []

  constructor(
    public doc: PDFDocument,
    public node: PDFPageLeaf,
  ) {
    const res = node.Resources()
    const fd = dget(doc, res, 'Font')
    if (fd instanceof PDFDict) {
      for (const [k, v] of fd.entries()) {
        const h = v instanceof PDFRef ? v : (lookup(doc, v) as PDFDict)
        const n = '/' + k.decodeText()
        this.fonts.set(n, new FontInfo(doc, n, h))
      }
    }
    this._parse()
  }

  private _parse() {
    const instrs = parseContentStream(pageContentBytes(this.doc, this.node))
    let ctm: Matrix = IDENT
    const stack: [Matrix, number][] = []
    let lw = 1.0
    let font: FontInfo | undefined = undefined
    let size = 1.0
    const ts = { Tc: 0.0, Tw: 0.0, Tz: 100.0, Ts: 0.0, Tr: 0, TL: 0.0 }
    let tm: Matrix = IDENT
    let tlm: Matrix = IDENT
    let path_ops: Instr[] = []
    let path_ctm: Matrix = ctm
    const items = this.items

    const translate = (tx: number, ty: number, m: Matrix): Matrix => mmul([1, 0, 0, 1, tx, ty], m)

    const show = (payload: Payload, is_array: boolean) => {
      if (font === undefined) return
      const f = font
      const th = ts.Tz / 100.0
      const st: TState = { Tc: ts.Tc, Tw: ts.Tw, Tz: ts.Tz, Ts: ts.Ts, Tr: ts.Tr }
      const seq = is_array ? (payload as (Uint8Array | Operand)[]) : [payload as Uint8Array]
      if (f.is_maestro) {
        // Maestro 글리프는 하나씩 분리한다.
        for (const p of seq) {
          if (p instanceof Uint8Array) {
            for (const code of f.codes(p)) {
              const it = new TextItem(f, size, st, tm, ctm, f.code_bytes(code), false)
              it.code = code
              it.ch = f.char(code)
              const w0 = f.width(code)
              const tx = (w0 * size + ts.Tc + (!f.is_type0 && code === 32 ? ts.Tw : 0)) * th
              const m = mmul(tm, ctm)
              // 기하 계산용 폭은 글리프 자체 폭(문자 간격 Tc 제외)
              it.adv = w0 * size * th * Math.sqrt(m[0] ** 2 + m[1] ** 2)
              items.push(it)
              tm = translate(tx, 0, tm)
            }
          } else {
            const tx = (-opNum(p) / 1000.0) * size * th
            tm = translate(tx, 0, tm)
          }
        }
        return
      }
      const it = new TextItem(f, size, st, tm, ctm, payload, is_array)
      items.push(it)
      let total = 0.0
      for (const p of seq) {
        if (p instanceof Uint8Array) {
          for (const code of f.codes(p)) {
            const w0 = f.width(code)
            total += (w0 * size + ts.Tc + (!f.is_type0 && code === 32 ? ts.Tw : 0)) * th
          }
        } else {
          total += (-opNum(p) / 1000.0) * size * th
        }
      }
      const m = mmul(tm, ctm)
      it.adv = total * Math.sqrt(m[0] ** 2 + m[1] ** 2)
      tm = translate(total, 0, tm)
    }

    const strBytes = (o: Operand | undefined): Uint8Array => (o && o.k === 'str' ? o.b : new Uint8Array(0))

    for (const ins of instrs) {
      const { operands, op } = ins
      if (PATH_CONSTRUCT.has(op)) {
        if (!path_ops.length) path_ctm = ctm
        path_ops.push({ operands: [...operands], op })
        continue
      }
      if (op === 'W' || op === 'W*') {
        path_ops.push({ operands: [...operands], op })
        continue
      }
      if (PATH_PAINT.has(op)) {
        const pi = new PathItem(
          path_ops.filter((p) => p.op !== 'W' && p.op !== 'W*'),
          op,
          path_ctm,
          lw,
        )
        pi.raw_ops = path_ops
        pi.clip = path_ops.some((p) => p.op === 'W' || p.op === 'W*')
        items.push(pi)
        path_ops = []
        continue
      }
      if (op === 'q') {
        stack.push([ctm, lw])
      } else if (op === 'Q') {
        const s = stack.pop()
        if (s) [ctm, lw] = s
      } else if (op === 'cm') {
        ctm = mmul(operands.map(opNum) as Matrix, ctm)
      } else if (op === 'w') {
        lw = opNum(operands[0])
      } else if (op === 'BT') {
        tm = tlm = IDENT
        continue
      } else if (op === 'ET') {
        continue
      } else if (op === 'Tf') {
        const fo = operands[0]
        font = this.fonts.get(fo && fo.k === 'name' ? '/' + fo.v : '')
        size = opNum(operands[1])
        continue
      } else if (op === 'Tc' || op === 'Tw' || op === 'Tz' || op === 'TL' || op === 'Ts') {
        ts[op] = opNum(operands[0])
        continue
      } else if (op === 'Tr') {
        ts.Tr = Math.trunc(opNum(operands[0]))
        continue
      } else if (op === 'Td') {
        tlm = translate(opNum(operands[0]), opNum(operands[1]), tlm)
        tm = tlm
        continue
      } else if (op === 'TD') {
        ts.TL = -opNum(operands[1])
        tlm = translate(opNum(operands[0]), opNum(operands[1]), tlm)
        tm = tlm
        continue
      } else if (op === 'Tm') {
        tlm = tm = operands.map(opNum) as Matrix
        continue
      } else if (op === 'T*') {
        tlm = translate(0, -ts.TL, tlm)
        tm = tlm
        continue
      } else if (op === 'Tj') {
        show(strBytes(operands[0]), false)
        continue
      } else if (op === 'TJ') {
        const a = operands[0]
        const arr = a && a.k === 'arr' ? a.a.map((p) => (p.k === 'str' ? p.b : p)) : []
        show(arr, true)
        continue
      } else if (op === "'") {
        tlm = translate(0, -ts.TL, tlm)
        tm = tlm
        show(strBytes(operands[0]), false)
        continue
      } else if (op === '"') {
        ts.Tw = opNum(operands[0])
        ts.Tc = opNum(operands[1])
        tlm = translate(0, -ts.TL, tlm)
        tm = tlm
        show(strBytes(operands[2]), false)
        continue
      }
      items.push(new OpItem([...operands], op, ins.raw))
    }
  }

  // ------------------------------------------------------------ 출력
  /** 현재 CTM 아래에서 페이지 좌표 변환 P를 적용하는 cm 행렬: M = CTM·P·CTM⁻¹. */
  static _cm_for(ctm: Matrix, P: Matrix): Matrix {
    const [a, b, c, d, e, f] = ctm
    const det = a * d - b * c
    if (Math.abs(det) < 1e-12) return IDENT
    const inv: Matrix = [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det]
    return mmul(mmul(ctm, P), inv)
  }

  static _is_identity(xf: Matrix | null): boolean {
    return xf === null || xf.every((u, k) => Math.abs(u - IDENT[k]) < 1e-9)
  }

  build(): Instr[] {
    const out: Instr[] = []
    for (const it of this.items) {
      if (it.action === 'delete') continue
      if (it.kind === 'op') {
        out.push({ operands: it.operands, op: it.op, raw: it.raw })
        continue
      }
      const wrap = !PageContent._is_identity(it.xform)
      if (wrap) {
        out.push({ operands: [], op: 'q' })
        out.push({ operands: PageContent._cm_for(it.ctm, it.xform!).map(numOp), op: 'cm' })
      }
      if (it.kind === 'path') {
        for (const o of it.raw_ops) out.push(o)
        out.push({ operands: [], op: it.paint })
      } else {
        out.push(...PageContent.text_ops(it.font.res_name, it.size, it.tstate, it.tm, it.payload, it.is_tj_array))
      }
      if (wrap) out.push({ operands: [], op: 'Q' })
    }
    out.push(...this.extra)
    return out
  }

  static text_ops(font_res: string, size: number, tstate: TState, tm: Matrix, payload: Payload, is_array: boolean): Instr[] {
    const ops: Instr[] = [
      { operands: [], op: 'BT' },
      { operands: [nameOp(font_res), numOp(size)], op: 'Tf' },
    ]
    for (const [k, dflt] of [
      ['Tc', 0.0],
      ['Tw', 0.0],
      ['Tz', 100.0],
      ['Ts', 0.0],
    ] as const) {
      const v = tstate[k] ?? dflt
      ops.push({ operands: [numOp(v)], op: k })
    }
    const tr = tstate.Tr ?? 0
    if (tr) ops.push({ operands: [numOp(tr)], op: 'Tr' })
    ops.push({ operands: tm.map(numOp), op: 'Tm' })
    if (is_array) {
      const arr: Operand = { k: 'arr', a: (payload as (Uint8Array | Operand)[]).map((p) => (p instanceof Uint8Array ? strOp(p) : p)) }
      ops.push({ operands: [arr], op: 'TJ' })
    } else {
      ops.push({ operands: [strOp(payload as Uint8Array)], op: 'Tj' })
    }
    ops.push({ operands: [], op: 'ET' })
    return ops
  }

  write() {
    const data = unparseContentStream(this.build())
    this.node.set(PDFName.of('Contents'), this.doc.context.register(this.doc.context.flateStream(data)))
  }
}
