/**
 * 악보바다 형식(Finale/Maestro 폰트) 멜로디 악보 PDF 조옮김 엔진 (transposer.py 포팅).
 *
 * 원본 PDF를 복사한 뒤, 콘텐츠 스트림 안의
 *   - 음표 머리 / 기둥 / 꼬리 / 빔 / 점 / 붙임줄·이음줄 은 세로로 이동,
 *   - 조표 / 임시표 / 덧줄 / 코드 이름 은 지우고 새로 그린다.
 * 가사, 제목, 마디줄, 쉼표, 레이아웃은 그대로 둔다.
 */
import { PDFDict, PDFDocument, PDFName, PDFNumber, PDFArray, PDFRef, rgb } from 'pdf-lib'
import fontkit from '@pdf-lib/fontkit'
import { labelFontBytes } from './labelFont'

/** 조옮김 표시 문구의 'by' 뒤 이름 */
export const LABEL_BY = '노가리잇'
import { encodeCp1252 } from './charsets'
import { Instr, num as numOp, unparseContentStream } from './contentStream'
import { GLYPHS } from './glyphsBravura'
import {
  ARIAL_W,
  AnyItem,
  FontHandle,
  FontInfo,
  Matrix,
  PageContent,
  PathItem,
  TextItem,
  dget,
  lookup,
  mmul,
} from './pdfscore'
import {
  bisectLeft,
  bisectRight,
  hasNonSpace,
  inStr,
  maxBy,
  median,
  minBy,
  pmod,
  pyMax,
  pyMin,
  pyRound,
  pyRoundN,
  sortedBy,
} from './py'
import {
  ACC_GLYPH_ALTER,
  ALTER_GLYPH,
  ARTICS,
  BRAVURA_NAME,
  FLAGS,
  FLAT_POS,
  LETTERS,
  NOTEHEADS,
  Plan,
  SHARP_POS,
  Section,
  cancel_glyphs,
  chord_root_spelling,
  isAccGlyph,
  key_label,
  keys_text,
  keysig_alter,
  keysig_glyphs,
  note_name,
  tonic_for_fifths,
  transpose_pitch,
  TREBLE_BOTTOM_DN,
} from './theory'

// ------------------------------------------------------------------ 악보 구조
interface MidKey {
  items: TextItem[]
  naturals: TextItem[]
  fifths: number
  prev_fifths: number
  x0: number
  x_end: number
  bar_x: number
  step: number | null
}

interface Piece {
  ch: string
  glyph: boolean
  item: TextItem
  x: number
  y: number
  w: number
  size: number
}

interface NewPiece extends Piece {
  nx: number
  orig_w?: number
  new_acc?: number
  acc_draw?: [string, number, number, number]
}

interface ChordGroup {
  items: TextItem[]
  pieces?: Piece[]
}

interface ChordLayout {
  new: NewPiece[]
  lift: number
  orig: [number, number]
  y: number
  size: number
}

interface KsLayout {
  start: number
  step: number
  items: TextItem[]
  mid: boolean
  glyphs: [string, number][]
  old_end: number
  bar_x?: number
}

export class Staff {
  bottom: number
  top: number
  sp: number
  x0: number
  x1: number
  lw: number
  notes: Note[] = []
  barlines: number[] = []
  clef: TextItem | null = null
  keysig: TextItem[] = []
  fifths = 0
  items: AnyItem[] = []
  mid_keys: MidKey[] = []
  regions: [number, number][] = [[-1e9, 0]]
  region_sec: number[] = [0]
  skip = false
  page!: PageContent
  ks_step = 0
  ks_gap: number | null = null
  stems: PathItem[] = []
  ledgers: PathItem[] = []
  beams: PathItem[] = []
  curves: PathItem[] = []
  other_strokes: PathItem[] = []
  grace_strokes: PathItem[] = []
  ledger_lw?: number
  note_accs: TextItem[] = []
  chords: ChordGroup[] = []
  chord_orphans: Piece[] = []
  flags: TextItem[] = []
  dots: TextItem[] = []
  artics: [TextItem, Note][] = []
  aug_dots: [TextItem, Note, number][] = []
  stacc_dots: [TextItem, Note][] = []
  placed_accs: [number, number, number, string, number][] = []
  mapx: (x: number) => number = (x) => x

  constructor(
    public page_idx: number,
    public line_items: PathItem[],
  ) {
    const ys = line_items.map((l) => l.bbox[1]).sort((a, b) => a - b)
    this.bottom = ys[0]
    this.top = ys[ys.length - 1]
    this.sp = (this.top - this.bottom) / 4.0
    this.x0 = pyMin(line_items.map((l) => l.bbox[0]))
    this.x1 = pyMax(line_items.map((l) => l.bbox[2]))
    this.lw = line_items[0].linewidth
  }

  region_idx(x: number): number {
    let i = 0
    this.regions.forEach(([bx], k) => {
      if (x >= bx) i = k
    })
    return i
  }

  fifths_at(x: number): number {
    return this.regions[this.region_idx(x)][1]
  }

  get center() {
    return (this.top + this.bottom) / 2
  }

  pos(y: number): number {
    return pyRound((y - this.bottom) / (this.sp / 2))
  }

  y_of(p: number): number {
    return this.bottom + (p * this.sp) / 2
  }
}

export class Note {
  x: number
  y: number
  w: number
  p: number
  scale: number
  dn: number
  acc: TextItem | null = null
  acc_alter: number | null = null
  tie_prev: Note | null = null
  alter = 0
  new_dn = 0
  new_alter = 0
  new_p = 0
  nx = 0
  dy = 0
  sec!: Section

  constructor(
    public item: TextItem,
    public staff: Staff,
  ) {
    this.x = item.x
    this.y = item.y
    this.w = item.adv
    this.p = staff.pos(item.y)
    this.scale = item.scale
    this.dn = TREBLE_BOTTOM_DN + this.p
  }

  get cx() {
    return this.x + this.w / 2
  }

  get letter() {
    return LETTERS[pmod(this.dn, 7)]
  }
}

export interface ScoreInfo {
  pages: number
  staves: number
  notes: number
  fifths: number
  minor: boolean
  key: string
}

type Op = Instr

function line_ops(x0: number, y0: number, x1: number, y1: number, lw: number): Op[] {
  return [
    { operands: [], op: 'q' },
    { operands: [numOp(0)], op: 'G' },
    { operands: [numOp(lw)], op: 'w' },
    { operands: [numOp(0)], op: 'J' },
    { operands: [numOp(x0), numOp(y0)], op: 'm' },
    { operands: [numOp(x1), numOp(y1)], op: 'l' },
    { operands: [], op: 'S' },
    { operands: [], op: 'Q' },
  ]
}

/** 기준점 [(원래 x, 새 x)]을 잇는 구간별 직선 가로 위치 변환.
 * 첫 기준점 앞과 마지막 기준점 뒤는 평행 이동. */
export function make_xmap(ptsIn: [number, number][], x1: number): (x: number) => number {
  if (!ptsIn.length) return (x) => x
  const pts = sortedBy(ptsIn, (p) => [p[0], p[1]])
  if (pts[pts.length - 1][0] < x1 - 0.5) pts.push([x1, x1])
  const xs = pts.map((p) => p[0])
  const Xs = pts.map((p) => p[1])
  for (let i = 1; i < Xs.length; i++) Xs[i] = Math.max(Xs[i], Xs[i - 1])
  return (x: number) => {
    if (x <= xs[0]) return x + Xs[0] - xs[0]
    if (x >= xs[xs.length - 1]) return x + Xs[Xs.length - 1] - xs[xs.length - 1]
    const i = bisectRight(xs, x) - 1
    const x0 = xs[i]
    const x1_ = xs[i + 1]
    const X0 = Xs[i]
    const X1 = Xs[i + 1]
    if (x1_ - x0 < 1e-9) return X1
    return X0 + ((x - x0) * (X1 - X0)) / (x1_ - x0)
  }
}

/** 텍스트 공간 단위 글자 폭(Tc 포함, Tf 크기 반영). */
function char_width(it: TextItem, ch: string): number {
  const code = it.font.code_for(ch)
  let w = code !== null ? it.font.width(code) * 1000.0 : 0
  if (!w) w = ARIAL_W.get(ch) ?? 556
  const th = (it.tstate.Tz ?? 100) / 100.0
  return ((w / 1000.0) * it.size + (it.tstate.Tc ?? 0)) * th
}

/** 문자 간격(Tc)을 뺀 글자 자체 폭(텍스트 공간). */
function glyph_width(it: TextItem, ch: string): number {
  const th = (it.tstate.Tz ?? 100) / 100.0
  return char_width(it, ch) - (it.tstate.Tc ?? 0) * th
}

function mmul_scale(it: TextItem): number {
  const m = mmul(it.tm, it.ctm)
  return Math.sqrt(m[0] ** 2 + m[1] ** 2)
}

const fmtX = (x: number) => x.toFixed(0)

export class Transposer {
  doc!: PDFDocument
  pages: PageContent[] = []
  warnings: string[] = []
  staves: Staff[] = []
  /** 문자 -> (폰트 핸들, 글리프 바이트) */
  glyph_registry = new Map<string, [FontHandle, Uint8Array]>()
  glyph_size = 0
  key_sections: number[] = []
  src_fifths = 0
  minor = false
  plan?: Plan
  private out_ops = new Map<PageContent, Op[]>()
  private _chord_acc_tpl?: [number, number, number]
  private _t3?: PDFRef
  private _fb_font?: PDFRef

  private constructor() {}

  /** PDF 바이트를 읽어 분석한다. (원본 파일 바이트는 바꾸지 않는다) */
  static async load(bytes: Uint8Array): Promise<Transposer> {
    const tr = new Transposer()
    tr.doc = await PDFDocument.load(bytes.slice(), { updateMetadata: false })
    tr.pages = tr.doc.getPages().map((p) => new PageContent(tr.doc, p.node))
    tr._analyze()
    return tr
  }

  // ============================================================ 분석
  private _analyze() {
    this.pages.forEach((pc, pi) => {
      for (const it of pc.items) {
        if (it.kind === 'text' && it.font.is_maestro && it.ch) {
          if (!this.glyph_registry.has(it.ch)) this.glyph_registry.set(it.ch, [it.font.handle, it.payload as Uint8Array])
        }
      }
      this._find_staves(pi, pc)
    })
    if (!this.staves.length) throw new Error('오선을 찾지 못했습니다. 지원하지 않는 형식의 PDF입니다.')
    const sizes: number[] = []
    for (const st of this.staves)
      for (const it of st.items) if (it.kind === 'text' && it.font.is_maestro && it.ch === '&') sizes.push(it.scale)
    this.glyph_size = sizes.length ? median(sizes) : 4 * this.staves[0].sp
    for (const st of this.staves) this._classify_staff(st)
    // 곡 전체의 조 구간 순서
    const seq: number[] = []
    for (const st of this.staves) {
      if (st.skip) continue
      st.region_sec = []
      for (const [, f] of st.regions) {
        if (!seq.length || seq[seq.length - 1] !== f) seq.push(f)
        st.region_sec.push(seq.length - 1)
      }
    }
    if (!seq.length) throw new Error('높은음자리표 오선을 찾지 못했습니다. 지원하지 않는 형식의 PDF입니다.')
    this.key_sections = seq
    this._find_ties()
    this._compute_pitches()
    this.src_fifths = seq[0]
    this.minor = this._guess_minor()
    if (!this.staves.some((st) => st.notes.length)) throw new Error('음표를 찾지 못했습니다. 지원하지 않는 형식의 PDF입니다.')
  }

  get multi_key(): boolean {
    return this.key_sections.length > 1
  }

  private _find_staves(pi: number, pc: PageContent) {
    const cands = sortedBy(
      pc.items.filter((it): it is PathItem => it.kind === 'path' && it.is_stroke && !it.has_curve && it.h < 0.3 && it.w > 150),
      (l) => -l.bbox[1],
    )
    const used = new Set<AnyItem>()
    const staves: Staff[] = []
    let i = 0
    while (i + 4 < cands.length) {
      const grp = cands.slice(i, i + 5)
      const ys = grp.map((g) => g.bbox[1])
      const gaps = [0, 1, 2, 3].map((k) => ys[k] - ys[k + 1])
      if (
        pyMax(gaps) - pyMin(gaps) < 0.3 &&
        pyMin(gaps) > 2 &&
        pyMin(gaps) < 15 &&
        pyMax(grp.map((g) => Math.abs(g.bbox[0] - grp[0].bbox[0]))) < 2
      ) {
        staves.push(new Staff(pi, grp))
        grp.forEach((g) => used.add(g))
        i += 5
      } else {
        i += 1
      }
    }
    // 각 아이템을 오선에 배정: 코드(Arial)는 아래 오선, 가사는 위 오선, 나머지는 가장 가까운 오선
    for (const it of pc.items) {
      if (it.kind === 'op' || used.has(it)) continue
      const cy = it.kind === 'text' ? it.y : (it.bbox[1] + it.bbox[3]) / 2
      let target: Staff | undefined
      if (it.kind === 'text' && it.font.is_maestro && staves.length && it.scale < 3.5 * staves[0].sp) {
        // 코드 기호용 작은 ♭/♯/괄호: 오선 위쪽 코드 영역이면 아래 오선 소속
        const below = minBy(
          staves.filter((st) => st.top + 2 * st.sp < cy),
          (st) => cy - st.top,
        )
        if (below !== undefined && cy - below.top < 9.5 * below.sp) target = below
      }
      if (target === undefined && it.kind === 'text' && !it.font.is_maestro && staves.length) {
        const below = minBy(
          staves.filter((st) => st.top < cy),
          (st) => cy - st.top,
        )
        const above = minBy(
          staves.filter((st) => st.bottom > cy),
          (st) => st.bottom - cy,
        )
        const near_below = below !== undefined && cy - below.top < 9.5 * below.sp
        if (it.font.basefont.includes('Arial') && near_below) target = below
        else if (above !== undefined && above.bottom - cy < 12 * above.sp && !(below !== undefined && cy - below.top < 3 * below.sp))
          target = above
        else if (near_below) target = below
      }
      if (target === undefined) {
        let best: [number, Staff] | null = null
        for (const st of staves) {
          const dist = Math.abs(cy - st.center)
          if (dist < 9.5 * st.sp && (best === null || dist < best[0])) best = [dist, st]
        }
        target = best ? best[1] : undefined
      }
      if (target !== undefined) target.items.push(it)
    }
    for (const st of staves) st.page = pc
    this.staves.push(...staves)
  }

  private _classify_staff(st: Staff) {
    const sp = st.sp
    const gs = this.glyph_size
    const texts = st.items.filter((it): it is TextItem => it.kind === 'text')
    const paths = st.items.filter((it): it is PathItem => it.kind === 'path')
    const maestro = texts.filter((it) => it.font.is_maestro)

    // 음자리표
    const clefs = maestro.filter((it) => it.ch === '&')
    st.clef = clefs.length ? minBy(clefs, (c) => c.x)! : null
    if (st.clef === null) {
      this.warnings.push(`${st.page_idx + 1}쪽: 높은음자리표가 없는 오선이 있습니다(건너뜀).`)
      st.skip = true
      return
    }
    st.skip = false

    // 음표 머리
    for (const it of maestro) {
      if (it.ch !== null && NOTEHEADS.has(it.ch) && st.bottom - 9 * sp < it.y && it.y < st.top + 9 * sp) st.notes.push(new Note(it, st))
    }
    st.notes = sortedBy(st.notes, (n) => [n.x, n.y])

    // 조표: 음자리표 바로 뒤 연속된 b/#
    const clef_end = st.clef.x + st.clef.adv
    const accs = sortedBy(
      maestro.filter((it) => isAccGlyph(it.ch) && Math.abs(it.scale - gs) < 0.1 * gs),
      (a) => a.x,
    )
    const first_note_x = pyMin(
      st.notes.map((n) => n.x),
      st.x1,
    )
    const ks: TextItem[] = []
    let last = clef_end
    for (const a of accs) {
      if (a.x < last - 0.5) continue
      if (a.x - last <= 1.6 * sp && a.x < first_note_x - 1 && (a.ch === 'b' || a.ch === '#')) {
        if (ks.length && a.ch !== ks[0].ch) break
        ks.push(a)
        last = a.x + a.adv
      } else if (a.x > last) {
        break
      }
    }
    st.keysig = ks
    st.fifths = ks.length && ks[0].ch === '#' ? ks.length : -ks.length
    st.ks_step = ks.length > 1 ? ks[1].x - ks[0].x : sp
    st.ks_gap = ks.length ? ks[0].x - clef_end : null

    // 마디줄 / 기둥 / 덧줄 / 빔 / 곡선
    st.stems = []
    st.ledgers = []
    st.beams = []
    st.curves = []
    st.other_strokes = []
    for (const p of paths) {
      if (p.clip) continue
      if (p.is_stroke && !p.has_curve && p.w < 0.3 && p.h > 0.8 * sp) {
        const stem_of = this._stem_note(st, p)
        if (stem_of !== null) st.stems.push(p)
        else if (Math.abs(p.bbox[1] - st.bottom) < 0.5 && Math.abs(p.bbox[3] - st.top) < 0.5) st.barlines.push((p.bbox[0] + p.bbox[2]) / 2)
        continue
      }
      if (p.is_stroke && !p.has_curve && p.h < 0.3 && p.w < 4 * sp) {
        const y = p.bbox[1]
        const outside = y > st.top + 0.3 * sp || y < st.bottom - 0.3 * sp
        const on_line = Math.abs((y - st.bottom) / sp - pyRound((y - st.bottom) / sp)) < 0.12
        const near_note = st.notes.some((n) => n.x - 2 <= p.bbox[2] && n.x + n.w + 2 >= p.bbox[0])
        if (outside && on_line && near_note) {
          st.ledgers.push(p)
          st.ledger_lw = p.linewidth
          continue
        }
      }
      if (p.is_fill && !p.has_curve) {
        if (p.h > 3.5 * sp && p.w < 1.5 * sp && Math.abs(p.bbox[1] - st.bottom) < 0.6 && Math.abs(p.bbox[3] - st.top) < 0.6) {
          st.barlines.push((p.bbox[0] + p.bbox[2]) / 2)
          continue
        }
        st.beams.push(p) // 실제로 기둥과 닿는지는 아래에서 확인
        continue
      }
      if (p.has_curve && (p.is_fill || (p.is_stroke && p.w > 0.8 * sp))) {
        st.curves.push(p) // 붙임줄/이음줄 (채움 + 외곽선으로 그린 경우 포함)
        continue
      }
      st.other_strokes.push(p)
    }
    st.barlines.sort((a, b) => a - b)
    this._find_mid_keys(st, maestro, clef_end)

    // 빔: 이동하는 기둥에 닿아 있어야 함 (주 빔은 기둥 끝, 16분음표 보조 빔/짧은 빔은 기둥 중간)
    const stem_spans = st.stems.map((s) => [(s.bbox[0] + s.bbox[2]) / 2, s.bbox[1], s.bbox[3]] as const)
    const real_beams: PathItem[] = []
    for (const b of st.beams) {
      const [x0, y0, x1, y1] = b.bbox
      if (b.h > 1.5 * sp) {
        // 기울어진 빔이라도 이 정도로 크면 빔이 아님
        if (b.w < 2 * sp) continue
      }
      if (stem_spans.some(([sx, s0, s1]) => x0 - 0.8 <= sx && sx <= x1 + 0.8 && y0 - 0.8 <= s1 && y1 + 0.8 >= s0)) real_beams.push(b)
    }
    st.beams = real_beams

    // 꾸밈음 빗금 등: 작은 음표 근처의 짧은 사선
    st.grace_strokes = []
    const smalls = st.notes.filter((n) => n.scale < 0.8 * gs)
    for (const p of st.other_strokes) {
      if (p.w < 3 * sp && p.h < 3 * sp) {
        for (const n of smalls) {
          if (p.bbox[0] - 3 < n.x + n.w && p.bbox[2] + 3 > n.x && Math.abs((p.bbox[1] + p.bbox[3]) / 2 - n.y) < 3 * sp) {
            st.grace_strokes.push(p)
            break
          }
        }
      }
    }

    // 음표 임시표
    st.note_accs = []
    const mid_ids = new Set<TextItem>()
    for (const mk of st.mid_keys) for (const a of mk.items) mid_ids.add(a)
    for (const a of maestro) {
      if (!isAccGlyph(a.ch) || ks.includes(a) || mid_ids.has(a)) continue
      let best: [number, Note] | null = null
      for (const n of st.notes) {
        if (Math.abs(a.scale - n.scale) > 0.15 * n.scale) continue
        const dx = n.x - a.x
        if (Math.abs(n.y - a.y) < 0.3 * sp && dx > 0 && dx < (4 * sp * n.scale) / gs) {
          if (best === null || dx < best[0]) best = [dx, n]
        }
      }
      if (best) {
        const n = best[1]
        if (n.acc === null || n.x - n.acc.x > best[0]) {
          n.acc = a
          n.acc_alter = ACC_GLYPH_ALTER[a.ch]
        }
        st.note_accs.push(a)
      }
    }
    // 남은 임시표(코드 기호 제외)는 경고
    this._find_chords(st, texts)
    const chord_items = new Set<TextItem>()
    for (const g of st.chords) for (const x of g.items) chord_items.add(x)
    for (const a of maestro) {
      if (isAccGlyph(a.ch) && !ks.includes(a) && !st.note_accs.includes(a) && !chord_items.has(a) && !mid_ids.has(a)) {
        if (Math.abs(a.scale - gs) < 0.1 * gs) this.warnings.push(`${st.page_idx + 1}쪽: 음표에 붙지 않은 임시표(${a.ch}) at x=${fmtX(a.x)} - 그대로 둡니다.`)
      }
    }

    // 점 / 꼬리 / 아티큘레이션
    st.flags = []
    st.dots = []
    st.artics = []
    const rests = maestro.filter(
      (it) =>
        !NOTEHEADS.has(it.ch!) &&
        !FLAGS.has(it.ch!) &&
        !isAccGlyph(it.ch) &&
        it.ch !== '.' &&
        it.ch !== '&' &&
        !ARTICS.has(it.ch!) &&
        !inStr('()', it.ch!),
    )
    for (const it of maestro) {
      if (chord_items.has(it)) continue
      const ch = it.ch ?? ''
      if (FLAGS.has(ch)) st.flags.push(it)
      else if (ch === '.') st.dots.push(it)
      else if (ARTICS.has(ch) || inStr('()', ch)) {
        const near = st.notes.filter(
          (n) => Math.abs(it.x + it.adv / 2 - n.cx) < 1.2 * sp + (inStr('()', ch) ? n.w : 0) && Math.abs(it.y - n.y) < 5 * sp,
        )
        if (near.length) st.artics.push([it, minBy(near, (n) => Math.abs(it.y - n.y))!])
      }
    }
    this._classify_dots(st, rests)
  }

  /** 마디줄 바로 뒤의 조표(앞 조표를 지우는 제자리표 포함)를 찾는다. */
  private _find_mid_keys(st: Staff, maestro: TextItem[], clef_end: number) {
    const sp = st.sp
    const gs = this.glyph_size
    const ks_ids = new Set(st.keysig)
    const full = sortedBy(
      maestro.filter((a) => (a.ch === 'b' || a.ch === '#' || a.ch === 'n') && !ks_ids.has(a) && Math.abs(a.scale - gs) < 0.1 * gs),
      (a) => a.x,
    )
    const used = new Set<TextItem>()
    let prev_f = st.fifths
    st.mid_keys = []
    for (const bx of st.barlines) {
      if (bx < clef_end) continue
      const run: TextItem[] = []
      for (const a of full) {
        if (used.has(a)) continue
        if (!run.length) {
          if (a.x - bx > 0 && a.x - bx < 2.5 * sp) run.push(a)
          continue
        }
        const lst = run[run.length - 1]
        if (a.x - lst.x > 0.5 * sp && a.x - (lst.x + lst.adv) < 1.2 * sp) run.push(a)
        else if (a.x > lst.x + 0.5 * sp) break
      }
      if (!run.length) continue
      const nat: TextItem[] = []
      while (nat.length < run.length && run[nat.length].ch === 'n') nat.push(run[nat.length])
      const rest = run.slice(nat.length)
      if (rest.length && rest.some((r) => r.ch !== rest[0].ch || r.ch === 'n')) continue
      // 위치가 조표 순서와 맞아야 한다
      const posl = rest.length && rest[0].ch === '#' ? SHARP_POS : FLAT_POS
      if (rest.some((r, i) => st.pos(r.y) !== posl[i])) continue
      if (nat.some((r) => !SHARP_POS.concat(FLAT_POS).includes(st.pos(r.y)))) continue
      const f = rest.length && rest[0].ch === '#' ? rest.length : -rest.length
      if (!nat.length && f === prev_f) continue
      if (run.length === 1) {
        // 음표에 붙은 임시표 하나일 수 있다
        const a = run[0]
        if (st.notes.some((n) => Math.abs(n.y - a.y) < 0.3 * sp && n.x - a.x > 0 && n.x - a.x < 2.5 * sp)) continue
      }
      run.forEach((a) => used.add(a))
      const diffs: number[] = []
      for (let i = 0; i < run.length - 1; i++) diffs.push(run[i + 1].x - run[i].x)
      st.mid_keys.push({
        items: run,
        naturals: nat,
        fifths: f,
        prev_fifths: prev_f,
        x0: run[0].x,
        x_end: run[run.length - 1].x + run[run.length - 1].adv,
        bar_x: bx,
        step: diffs.length ? median(diffs) : null,
      })
      prev_f = f
    }
    st.regions = [[-1e9, st.fifths] as [number, number]].concat(st.mid_keys.map((mk) => [mk.bar_x, mk.fifths] as [number, number]))
  }

  private _stem_note(st: Staff, p: PathItem): Note | null {
    const x = (p.bbox[0] + p.bbox[2]) / 2
    for (const n of st.notes) {
      if ((Math.abs(x - n.x) < 1.0 || Math.abs(x - (n.x + n.w)) < 1.0) && p.bbox[1] - 0.9 * st.sp <= n.y && n.y <= p.bbox[3] + 0.9 * st.sp) {
        if (Math.abs(n.y - p.bbox[1]) < 0.9 * st.sp || Math.abs(n.y - p.bbox[3]) < 0.9 * st.sp) return n
      }
    }
    return null
  }

  private _classify_dots(st: Staff, rests: TextItem[]) {
    const sp = st.sp
    st.aug_dots = [] // (dot, note, side)
    st.stacc_dots = [] // (dot, note)
    for (const d of st.dots) {
      const dcx = d.x + d.adv / 2
      // 마디줄 바로 옆이면 도돌이표 점
      if (st.barlines.some((bx) => Math.abs(dcx - bx) < 1.2 * sp)) continue
      // 점음표: 음표 오른쪽, 같은 높이(±반칸)
      let best: [number, Note] | null = null
      for (const n of st.notes) {
        const dx = d.x - (n.x + n.w)
        if (dx > -0.5 && dx < 2.6 * sp && Math.abs(d.y - n.y) <= 0.75 * sp) {
          if (rests.some((r) => r.x > n.x + n.w - 0.5 && r.x < d.x && Math.abs(r.y - d.y) < 3 * sp)) continue
          if (best === null || dx < best[0]) best = [dx, n]
        }
      }
      if (best) {
        const n = best[1]
        const side = Math.abs(d.y - n.y) < 0.25 * sp ? 0 : d.y > n.y ? 1 : -1
        st.aug_dots.push([d, n, side])
        continue
      }
      // 스타카토: 음표 위/아래 가운데
      let best2: [number, Note] | null = null
      for (const n of st.notes) {
        if (Math.abs(dcx - n.cx) < 0.7 * sp && 0.4 * sp < Math.abs(d.y - n.y) && Math.abs(d.y - n.y) < 3.2 * sp) {
          const dist = Math.abs(d.y - n.y)
          if (best2 === null || dist < best2[0]) best2 = [dist, n]
        }
      }
      if (best2) st.stacc_dots.push([d, best2[1]])
    }
  }

  /** 오선 위쪽 코드 이름 덩어리를 찾는다. */
  private _find_chords(st: Staff, texts: TextItem[]) {
    const sp = st.sp
    const zone = texts.filter((it) => it.y > st.top + 1.0 * sp && it.y < st.top + 11 * sp)
    const arial = zone.filter((it) => !it.font.is_maestro && it.font.basefont.includes('Arial'))
    st.chords = []
    if (!arial.length) return
    // 코드 근음 글자 크기: A~G로 시작하는 Arial 조각 중 가장 흔한(같으면 큰) 크기
    const cnt = new Map<number, number>()
    for (const a of arial) {
      if (inStr(LETTERS, a.text().slice(0, 1))) {
        const k = pyRoundN(a.scale, 1)
        cnt.set(k, (cnt.get(k) ?? 0) + 1)
      }
    }
    const root_size = cnt.size ? maxBy([...cnt.entries()], (kv) => [kv[1], kv[0]])![0] : pyMax(arial.map((a) => a.scale))
    let cand: TextItem[] = arial.concat(
      zone.filter((it) => it.font.is_maestro && ['b', '#', 'n', '(', ')', 'º', 'Ü'].includes(it.ch!) && it.scale < 0.9 * this.glyph_size),
    )
    // 오선 크기의 괄호도 코드 기호에 쓰인다(B(add9) 등)
    const base = [...cand]
    cand = cand.concat(
      zone.filter(
        (it) =>
          it.font.is_maestro &&
          inStr('()', it.ch!) &&
          !cand.includes(it) &&
          base.some((a) => Math.abs(it.y - a.y) < 6 && Math.abs(it.x - (a.x + a.adv)) < 3),
      ),
    )
    // 글자 단위로 나눠서 묶는다(한 텍스트에 코드 여러 개가 문자 간격으로 떨어져 있는 경우가 있다)
    let pieces: Piece[] = []
    for (const it of cand) pieces.push(...this._chord_parse({ items: [it] }))
    // 코드가 위아래 두 줄로 놓인 곳(괄호 친 대리 코드 등)은 줄마다 따로 묶는다
    const bases: number[] = []
    for (const p of pieces) {
      if (p.glyph || !inStr(LETTERS, p.ch) || p.size <= 0.97 * root_size) continue
      if (!bases.some((y) => Math.abs(y - p.y) < 6)) bases.push(p.y)
    }
    bases.sort((a, b) => b - a)
    const lineOf = (p: Piece) => (bases.length > 1 ? bases.indexOf(minBy(bases, (y) => Math.abs(y - p.y))!) : 0)
    pieces = sortedBy(pieces, (p) => [lineOf(p), p.x])
    const groups: Piece[][] = []
    let prev: Piece | null = null
    for (const p of pieces) {
      const gap = prev ? p.x - (prev.x + prev.w) : 1e9
      const same_line = prev !== null && Math.abs(p.y - prev.y) < 6
      const after_slash = prev !== null && prev.ch === '/' && !prev.glyph && gap < 4 && same_line
      const is_root = !p.glyph && inStr(LETTERS, p.ch) && p.size > 0.97 * root_size
      let starts = is_root && !after_slash && (gap > 2.0 || !same_line || prev!.ch === ' ')
      // '/베이스'로 시작하는 덩어리(앞 코드와 떨어진 경우)
      if (!p.glyph && p.ch === '/' && (gap > 4 || !same_line) && p.size > 0.97 * root_size) starts = true
      if (starts) groups.push([p])
      else if (groups.length && gap < 4 && Math.abs(p.y - groups[groups.length - 1][0].y) < 6) groups[groups.length - 1].push(p)
      // 루트 없이 시작하는 텍스트(N.C. 등)는 무시
      prev = p
    }
    for (const g of groups) {
      if (g[0].ch === '/' && !g.slice(1, 2).some((q) => inStr(LETTERS, q.ch))) continue
      const items: TextItem[] = []
      for (const q of g) if (!items.includes(q.item)) items.push(q.item)
      st.chords.push({ items, pieces: g })
    }
    // 코드로 바뀌어 다시 그려질 텍스트 안의 나머지 글자(N.C. 등)는 따로 다시 그린다
    const usedP = new Set<Piece>()
    const used_items = new Set<TextItem>()
    for (const g of st.chords) {
      g.pieces!.forEach((q) => usedP.add(q))
      g.items.forEach((it) => used_items.add(it))
    }
    st.chord_orphans = pieces.filter((p) => !usedP.has(p) && used_items.has(p.item) && hasNonSpace(p.ch))
  }

  private _find_ties() {
    let pending = new Map<number, Note>()
    for (const st of this.staves) {
      if (st.skip) continue
      const sp = st.sp
      const new_pending = new Map<number, Note>()
      const first_x = pyMin(
        st.notes.map((n) => n.x),
        st.x1,
      )
      for (const c of st.curves) {
        const [x0, y0, x1, y1] = c.bbox
        if (x1 - x0 < 1.0 * sp) continue
        const cy = (y0 + y1) / 2
        const a = st.notes.filter((n) => -3.5 <= x0 - (n.x + n.w) && x0 - (n.x + n.w) <= 2.5 * sp * 0.6 && Math.abs(cy - n.y) < 1.6 * sp)
        const b = st.notes.filter((n) => -3.5 <= n.x - x1 && n.x - x1 <= 2.5 * sp * 0.6 && Math.abs(cy - n.y) < 1.6 * sp)
        if (a.length && b.length) {
          for (const nb of b) for (const na of a) if (na.p === nb.p && na !== nb && na.x < nb.x) nb.tie_prev = na
        } else if (a.length && !b.length && x1 > st.x1 - 3 * sp) {
          for (const na of a) new_pending.set(na.p, na)
        } else if (b.length && !a.length && x0 < first_x) {
          for (const nb of b) if (pending.has(nb.p)) nb.tie_prev = pending.get(nb.p)!
        }
      }
      pending = new_pending
    }
  }

  private _compute_pitches() {
    for (const st of this.staves) {
      if (st.skip) continue
      let state = new Map<number, number>()
      let cur_m: number | null = null
      for (const n of st.notes) {
        const m = bisectLeft(st.barlines, n.x)
        if (m !== cur_m) {
          state = new Map()
          cur_m = m
        }
        if (n.acc_alter !== null) {
          n.alter = n.acc_alter
          state.set(n.dn, n.alter)
        } else if (n.tie_prev !== null) {
          n.alter = n.tie_prev.alter
        } else if (state.has(n.dn)) {
          n.alter = state.get(n.dn)!
        } else {
          n.alter = keysig_alter(st.fifths_at(n.x), n.letter)
        }
      }
    }
  }

  /** 코드 덩어리를 문자 조각 리스트로 바꾼다. */
  private _chord_parse(g: ChordGroup): Piece[] {
    if (g.pieces) return g.pieces
    const pieces: Piece[] = []
    for (const it of g.items) {
      if (it.font.is_maestro) {
        pieces.push({ ch: it.ch ?? '', glyph: true, item: it, x: it.x, y: it.y, w: it.adv, size: it.scale })
      } else {
        let x = it.x
        const m = mmul_scale(it)
        const th = (it.tstate.Tz ?? 100) / 100.0
        const seq = it.is_tj_array ? (it.payload as (Uint8Array | { k: string; v?: number })[]) : [it.payload as Uint8Array]
        for (const part of seq) {
          if (!(part instanceof Uint8Array)) {
            const v = part.k === 'num' ? (part.v as number) : 0
            x += (-v / 1000.0) * it.size * th * m // TJ 간격
            continue
          }
          for (const code of it.font.codes(part)) {
            const ch = it.font.char(code)
            const adv = char_width(it, ch) * m // 다음 글자까지(문자 간격 Tc 포함)
            const w = glyph_width(it, ch) * m // 글자 자체 폭
            pieces.push({ ch, glyph: false, item: it, x, y: it.y, w, size: it.scale })
            x += adv
          }
        }
      }
    }
    return pieces
  }

  private _guess_minor(): boolean {
    const roots: string[] = []
    for (const st of this.staves) {
      if (st.skip) continue
      for (const g of st.chords) roots.push(this._chord_parse(g).map((q) => q.ch).join(''))
    }
    if (!roots.length) return false
    const norm = (t: string) => t.replaceAll('b', '♭').replaceAll('#', '♯').replaceAll(' ', '')
    let score = 0
    // 첫 코드는 첫 구간의 조, 마지막 코드는 마지막 구간의 조와 비교
    const checks: [string, number][] = [
      [roots[0], this.key_sections[0]],
      [roots[roots.length - 1], this.key_sections[this.key_sections.length - 1]],
    ]
    for (let [t, f] of checks) {
      const major_tonic = note_name(...tonic_for_fifths(f, false))
      const minor_tonic = note_name(...tonic_for_fifths(f, true))
      t = norm(t)
      const restMin = t.slice(minor_tonic.length)
      const restMaj = t.slice(major_tonic.length)
      if (t.startsWith(minor_tonic) && restMin.startsWith('m') && !restMin.startsWith('maj')) score += 1
      else if (t.startsWith(major_tonic) && !restMaj.startsWith('m')) score -= 1
    }
    return score > 0
  }

  // ============================================================ 정보
  info(): ScoreInfo {
    const n_notes = this.staves.reduce((s, st) => s + st.notes.length, 0)
    return {
      pages: this.pages.length,
      staves: this.staves.length,
      notes: n_notes,
      fifths: this.src_fifths,
      minor: this.minor,
      key: this.multi_key ? keys_text(this.key_sections, this.minor) : key_label(this.src_fifths, this.minor),
    }
  }

  // ============================================================ 변환
  /** 조옮김 실행 후 결과 PDF 바이트를 돌려준다. 한 Transposer 객체로는 한 번만 호출할 것(새 조마다 새로 만든다). */
  async transpose(planIn: Plan): Promise<Uint8Array> {
    const plan = planIn.expanded(this.key_sections)
    this.plan = plan
    this.out_ops = new Map()
    for (const st of this.staves) {
      if (st.skip) continue
      this._transpose_staff(
        st,
        st.region_sec.map((i) => plan.sections[i]),
      )
    }
    for (const pc of this.pages) {
      const body = pc.build()
      const extra = this.out_ops.get(pc) ?? []
      const ops: Op[] = [{ operands: [], op: 'q' }, ...body, { operands: [], op: 'Q' }, ...extra]
      const data = unparseContentStream(ops)
      pc.node.set(PDFName.of('Contents'), this.doc.context.register(this.doc.context.flateStream(data)))
    }
    await this._add_label(planIn, plan)
    return this.doc.save({ updateFieldAppearances: false })
  }

  /** 조옮김 표시 문구: "+6 Key (A Major) by 노가리잇" */
  label_text(planIn: Plan, plan: Plan = planIn.expanded(this.key_sections)): string {
    const s = planIn.s || plan.sections[0]?.s || 0
    const keys: string[] = []
    for (const sec of plan.sections) {
      const k = key_label(sec.dst_fifths, this.minor).replace(/ major$/, ' Major').replace(/ minor$/, ' Minor')
      if (keys[keys.length - 1] !== k) keys.push(k)
    }
    return `${s > 0 ? '+' : s < 0 ? '-' : ''}${Math.abs(s)} Key (${keys.join(' → ')}) by ${LABEL_BY}`
  }

  /** 1쪽 제목 바로 밑 가운데에 조옮김 표시 문구를 쓴다 (나눔고딕 부분 글꼴을 넣는다). */
  private async _add_label(planIn: Plan, plan: Plan) {
    const page = this.doc.getPage(0)
    const pc = this.pages[0]
    const { width: pw, height: ph } = page.getMediaBox()
    const texts = pc.items.filter((it): it is TextItem => it.kind === 'text' && !it.font.is_maestro && hasNonSpace(it.text()))
    // ref 와 같은 줄(같은 높이, 비슷한 크기)의 글자들: 가로 범위와 가운데
    const lineOf = (ref: TextItem) => {
      const line = texts.filter((it) => Math.abs(it.y - ref.y) < 0.3 * ref.scale && it.scale > 0.8 * ref.scale)
      const x0 = Math.min(...line.map((it) => it.x))
      const x1 = Math.max(...line.map((it) => it.x + it.adv))
      return { y: ref.y, scale: ref.scale, cx: (x0 + x1) / 2 }
    }
    // 제목: 1쪽 위쪽 1/4 안에서 가장 큰 글자(음악 기호 제외)
    const big = maxBy(
      texts.filter((it) => it.y > ph * 0.75),
      (it) => it.scale,
    )
    const size = 10
    let cx = pw / 2
    let y = ph - 40
    if (big && big.scale >= 14) {
      let cur = lineOf(big)
      cx = cur.cx
      // 부제: 바로 아래에 제목과 같은 가운데 축으로 놓인 줄 (여러 줄이면 맨 아래까지).
      // 오른쪽 작사·작곡, 왼쪽 수록곡 표시는 가운데 축에서 벗어나 있어 빠진다.
      for (;;) {
        const c = cur
        const below = texts
          .filter((it) => it.y < c.y - 0.5 * it.scale && c.y - it.y <= 1.2 * c.scale + it.scale && it.scale >= 9)
          .map(lineOf)
          .filter((l) => Math.abs(l.cx - cx) < 0.06 * pw)
        const next = maxBy(below, (l) => l.y)
        if (!next) break
        cur = next
      }
      y = cur.y - 0.28 * cur.scale - size // 제목(또는 부제) 글자 아래 끝에서 조금 띄운 기준선
    }
    // 그림 악보에서 바꾼 PDF는 제목이 글자가 아니므로 미리 재어 둔 자리를 쓴다
    const at = dget(this.doc, page.node, 'TPXLabel')
    if (at instanceof PDFArray && at.size() === 2) {
      cx = (at.get(0) as PDFNumber).asNumber()
      y = (at.get(1) as PDFNumber).asNumber()
    }
    this.doc.registerFontkit(fontkit)
    const font = await this.doc.embedFont(labelFontBytes(), { subset: false })
    const have = new Set(font.getCharacterSet())
    const text = [...this.label_text(planIn, plan)].filter((c) => have.has(c.codePointAt(0)!)).join('')
    const w = font.widthOfTextAtSize(text, size)
    page.drawText(text, { x: cx - w / 2, y, size, font, color: rgb(0.15, 0.15, 0.15) })
  }

  private _ops(pc: PageContent): Op[] {
    let o = this.out_ops.get(pc)
    if (!o) {
      o = []
      this.out_ops.set(pc, o)
    }
    return o
  }

  /** 이 줄의 조표들(맨 앞 + 중간) 새 배치와 가로 위치 변환 기준점. */
  private _keysig_layouts(st: Staff, secs: Section[]): [KsLayout[], (x: number) => number] {
    const sp = st.sp
    const gs = this.glyph_size
    const gw = this._glyph_adv('#', gs)
    const clef = st.clef!
    const clef_end = clef.x + clef.adv
    let start: number
    let step: number
    const live = this.staves.filter((o) => !o.skip)
    if (st.keysig.length) {
      start = st.keysig[0].x
      step = st.ks_step
    } else {
      const gaps = live.filter((o) => o.ks_gap !== null).map((o) => o.ks_gap!)
      start = clef_end + (gaps.length ? median(gaps) : 0.9 * sp)
      const steps = live.filter((o) => o.keysig.length > 1).map((o) => o.ks_step)
      step = steps.length ? median(steps) : sp
    }
    const after = live
      .filter((o) => o.keysig.length)
      .map((o) => {
        const k = o.keysig[o.keysig.length - 1]
        return this._next_element_x(o, k.x + k.adv) - (k.x + k.adv)
      })
    const gap_after = Math.max(0.8 * sp, Math.min(after.length ? median(after) : 1.6 * sp, 1.6 * sp))

    const lastKs = st.keysig[st.keysig.length - 1]
    const layouts: KsLayout[] = [
      {
        start,
        step,
        items: st.keysig,
        mid: false,
        glyphs: keysig_glyphs(secs[0].dst_fifths),
        old_end: st.keysig.length ? lastKs.x + lastKs.adv : clef_end,
      },
    ]
    st.mid_keys.forEach((mk, idx) => {
      const k = idx + 1
      const prev_nf = secs[k - 1].dst_fifths
      const nf = secs[k].dst_fifths
      // 원본이 제자리표를 써야 할 곳에 안 썼다면 그 방식을 따른다
      const orig_needs = cancel_glyphs(mk.prev_fifths, mk.fifths).length > 0
      const use_cancel = mk.naturals.length > 0 || !orig_needs
      const glyphs = (use_cancel ? cancel_glyphs(prev_nf, nf) : []).concat(keysig_glyphs(nf))
      layouts.push({
        start: mk.x0,
        step: mk.step || step,
        items: mk.items,
        mid: true,
        glyphs,
        old_end: mk.x_end,
        bar_x: mk.bar_x,
      })
    })

    const pts: [number, number][] = []
    const first_after = this._next_element_x(st, layouts[0].old_end)
    for (const L of layouts) {
      const n = L.glyphs.length
      const new_w = n ? (n - 1) * L.step + gw : 0.0
      const nxt = this._next_element_x(st, L.old_end)
      const at_end = nxt > st.x1 - 1.5 * sp
      if (!L.mid) {
        const required = (n ? L.start + new_w : clef_end) + gap_after
        if (n && required > nxt + 0.3 && !at_end) pts.push([nxt - 0.01, nxt - 0.01], [nxt, required])
      } else if (at_end) {
        // 줄 끝 예고 조표: 오른쪽 끝을 넘으면 앞쪽 내용을 당긴다
        const over = L.start + new_w - (st.x1 - 0.3 * sp)
        if (over > 0) {
          const b = L.bar_x!
          const anchor = pyMax(
            pts
              .filter((p) => p[0] < b - 1)
              .map((p) => p[0])
              .concat([first_after]),
          )
          if (!pts.some((p) => Math.abs(p[0] - anchor) < 0.01)) pts.push([anchor, anchor])
          pts.push([b - 0.01, b - 0.01 - over], [L.start, L.start - over])
          L.start -= over
        }
      } else {
        const required = L.start + new_w + gap_after
        if (required > nxt + 0.3) pts.push([nxt - 0.01, nxt - 0.01], [nxt, required])
      }
    }
    return [layouts, make_xmap(pts, st.x1)]
  }

  private _transpose_staff(st: Staff, secs: Section[]) {
    const sp = st.sp
    const pc = st.page
    const ops = this._ops(pc)
    const vmove = new Map<AnyItem, number>() // 아이템 -> 세로 이동량

    const sec_at = (x: number) => secs[st.region_idx(x)]

    // --- 1) 조표 배치와 가로 위치 변환
    const [layouts, mapx] = this._keysig_layouts(st, secs)
    st.mapx = mapx

    // --- 2) 음표 이동 + 새 음높이 (조 구간마다 음도 이동량이 다를 수 있다)
    for (const n of st.notes) {
      const sec = sec_at(n.x)
      n.sec = sec
      n.dy = (sec.d * sp) / 2
      vmove.set(n.item, n.dy)
      n.new_dn = n.dn + sec.d
      n.new_alter = transpose_pitch(n.letter, n.alter, sec.d, sec.s)[1]
      n.new_p = n.p + sec.d
      n.nx = mapx(n.x)
    }
    for (const it of [...st.stems, ...st.beams, ...st.curves, ...st.grace_strokes]) {
      const x = st.curves.includes(it) ? it.bbox[0] : (it.bbox[0] + it.bbox[2]) / 2
      vmove.set(it, (sec_at(x).d * sp) / 2)
    }
    for (const it of st.flags) vmove.set(it, (sec_at(it.x).d * sp) / 2)
    for (const [it, n] of st.artics) vmove.set(it, n.dy)
    for (const p of st.ledgers) p.action = 'delete'

    // --- 3) 점(점음표는 칸 안에, 스타카토는 줄을 피해서)
    for (const [dot, n, side] of st.aug_dots) {
      const newp = n.new_p
      let tp: number
      if (side === 0) tp = pmod(newp, 2) === 0 ? newp + 1 : newp
      else tp = pmod(newp, 2) !== 0 ? newp : newp + side
      const orig_center = st.y_of(st.pos(dot.y))
      vmove.set(dot, st.y_of(tp) + (dot.y - orig_center) - dot.y)
    }
    for (const [dot, n] of st.stacc_dots) {
      const side = dot.y > n.y ? 1 : -1
      let tp = n.new_p + pyRound((dot.y - n.y) / (sp / 2))
      if (-1 <= tp && tp <= 9 && pmod(tp, 2) === 0) tp += side
      const orig_center = st.y_of(st.pos(dot.y))
      vmove.set(dot, st.y_of(tp) + (dot.y - orig_center) - dot.y)
    }

    // --- 4) 임시표 (마디 안 지속 규칙 적용)
    for (const a of st.note_accs) a.action = 'delete'
    const acc_gaps = st.notes.filter((n) => n.acc !== null).map((n) => n.x - (n.acc!.x + n.acc!.adv))
    const default_gap = acc_gaps.length ? median(acc_gaps) : 0.25 * sp
    let state = new Map<number, number>()
    let cur_m: number | null = null
    let placed: [Note, string, number, number, number][] = []
    for (const n of st.notes) {
      const m = bisectLeft(st.barlines, n.x)
      if (m !== cur_m) {
        state = new Map()
        cur_m = m
      }
      const cur = state.has(n.new_dn) ? state.get(n.new_dn)! : keysig_alter(n.sec.dst_fifths, LETTERS[pmod(n.new_dn, 7)])
      let show = n.new_alter !== cur || n.acc !== null
      if (n.tie_prev !== null && n.acc === null) show = false
      if (show) {
        state.set(n.new_dn, n.new_alter)
        const g = ALTER_GLYPH[n.new_alter]
        const w = this._glyph_adv(g, n.scale)
        let right: number
        if (n.acc !== null) right = n.nx - (n.x - (n.acc.x + n.acc.adv))
        else right = n.nx - (default_gap * n.scale) / this.glyph_size
        placed.push([n, g, right - w, w, n.scale])
      }
    }
    // 화음에서 임시표가 겹치면 왼쪽으로 밀기
    placed = sortedBy(placed, (t) => [pyRoundN(t[0].x, 0), -t[0].new_p])
    placed.forEach((t, i) => {
      for (const u of placed.slice(0, i)) {
        if (Math.abs(u[0].x - t[0].x) < 1.0 && Math.abs(u[0].new_p - t[0].new_p) < 6 && Math.abs(u[2] - t[2]) < Math.max(u[3], t[3]))
          t[2] = u[2] - t[3] - 0.4
      }
    })
    for (const [n, g, x, , size] of placed) ops.push(...this._glyph_ops(pc, g, x, n.y + n.dy, size))
    st.placed_accs = placed.map(([n, g, x, w, size]) => [x, x + w, n.y + n.dy, g, size])

    // --- 5) 덧줄
    const lw = st.ledger_lw ?? st.lw
    const drawn = new Set<string>()
    for (const n of st.notes) {
      const ext = (0.26 * sp * n.scale) / this.glyph_size
      const rng: number[] = []
      if (n.new_p <= -2) for (let lp = -2; lp > n.new_p - 1; lp -= 2) rng.push(lp)
      else if (n.new_p >= 10) for (let lp = 10; lp < n.new_p + 1; lp += 2) rng.push(lp)
      else continue
      for (const lp of rng) {
        const key = `${pyRoundN(n.nx, 1)},${lp}`
        if (drawn.has(key)) continue
        drawn.add(key)
        const y = st.y_of(lp)
        ops.push(...line_ops(n.nx - ext, y, n.nx + n.w + ext, y, lw))
      }
    }

    // --- 6) 조표 (맨 앞 + 중간)
    for (const L of layouts) {
      for (const k of L.items) k.action = 'delete'
      L.glyphs.forEach(([g, pos], i) => ops.push(...this._glyph_ops(pc, g, L.start + i * L.step, st.y_of(pos), this.glyph_size)))
    }

    // --- 7) 겹침 피하기: 음표가 코드/가사와 새로 겹치면 코드는 올리고 가사는 내린다
    const dys = new Set<number>()
    for (let i = 0; i < st.regions.length; i++) dys.add((secs[i].d * sp) / 2)
    const [chord_lift, lyric_drop, lyric_items] = this._collision_shifts(st, vmove, dys)
    for (const it of lyric_items) vmove.set(it, (vmove.get(it) ?? 0.0) - lyric_drop)
    for (const it of this._chord_zone_items(st)) vmove.set(it, (vmove.get(it) ?? 0.0) + chord_lift)

    // --- 8) 코드 이름
    const lays: ChordLayout[] = []
    for (const g of st.chords) {
      const lay = this._transpose_chord(st, g, sec_at(this._chord_parse(g)[0].x), mapx, chord_lift)
      if (lay) lays.push(lay)
    }
    this._space_chords(lays)
    for (const lay of lays) this._draw_chord(st, lay, ops)
    for (const p of st.chord_orphans) {
      if (p.item.action !== 'delete') continue
      if (p.glyph) ops.push(...this._glyph_ops(pc, p.ch, mapx(p.x), p.y + chord_lift, p.size))
      else ops.push(...this._text_char_ops(pc, p.item, p.ch, mapx(p.x), p.y + chord_lift))
    }

    // --- 9) 모든 아이템에 변환 지정 (세로 이동 + 가로 위치 변환)
    // 같은 줄에 붙어 있는 글자들(빠르기 표시 '♩ = 148' 등)은 한 덩어리로 함께 옮긴다
    const text_dx = new Map<AnyItem, number>()
    const texts = sortedBy(
      st.items.filter((it): it is TextItem => it.kind === 'text' && it.action !== 'delete' && !vmove.has(it)),
      (it) => [pyRoundN(it.y, 0), it.x],
    )
    let run: TextItem[] = []
    const flush = (r: TextItem[]) => {
      if (r.length) {
        const dx = mapx(r[0].x) - r[0].x
        for (const x of r) text_dx.set(x, dx)
      }
    }
    for (const it of texts) {
      if (run.length && Math.abs(it.y - run[run.length - 1].y) < 0.5 && it.x - (run[run.length - 1].x + run[run.length - 1].adv) < 2.0) run.push(it)
      else {
        flush(run)
        run = [it]
      }
    }
    flush(run)
    for (const it of st.items) {
      if (it.action === 'delete' || it === st.clef) continue
      if (it.kind === 'path' && it.clip) continue
      const vy = vmove.get(it) ?? 0.0
      let x0: number
      let x1: number
      let single: boolean
      if (it.kind === 'text') {
        x0 = it.x
        x1 = it.x + it.adv
        single = true // 글자는 늘이거나 줄이지 않고 시작 위치만 옮긴다
      } else if (it.kind === 'path') {
        x0 = it.bbox[0]
        x1 = it.bbox[2]
        single = x1 - x0 < 0.05
      } else continue
      let k: number
      let tx: number
      if (text_dx.has(it)) {
        k = 1.0
        tx = text_dx.get(it)!
      } else if (single) {
        k = 1.0
        tx = mapx(x0) - x0
      } else {
        const X0 = mapx(x0)
        const X1 = mapx(x1)
        k = (X1 - X0) / (x1 - x0)
        tx = X0 - k * x0
      }
      if (Math.abs(k - 1) < 1e-6 && Math.abs(tx) < 1e-6) it.xform = vy ? [1, 0, 0, 1, 0, vy] : null
      else it.xform = [k, 0, 0, 1, tx, vy]
    }
  }

  /** 이동 대상(음표 관련) 아이템들의 (x0, x1, y0, y1) 목록. */
  private _moved_extents(st: Staff, vmove: Map<AnyItem, number>, use_move: boolean): [number, number, number, number][] {
    const sp = st.sp
    const out: [number, number, number, number][] = []
    for (const it of st.items) {
      if (!vmove.has(it)) continue
      const v = use_move ? vmove.get(it)! : 0.0
      if (it.kind === 'text') {
        const h = (0.55 * sp * it.scale) / this.glyph_size
        out.push([it.x, it.x + it.adv, it.y + v - h, it.y + v + h])
      } else if (it.kind === 'path') {
        const [x0, y0, x1, y1] = it.bbox
        out.push([x0, x1, y0 + v, y1 + v])
      }
    }
    const acc_ext = (x0: number, x1: number, y: number, g: string, size: number): [number, number, number, number] => {
      const k = (sp * size) / this.glyph_size
      if (g === 'b' || g === 'dflat') return [x0, x1, y - 0.6 * k, y + 1.6 * k]
      return [x0, x1, y - 1.3 * k, y + 1.3 * k]
    }
    if (use_move) for (const a of st.placed_accs) out.push(acc_ext(...a))
    else for (const a of st.note_accs) out.push(acc_ext(a.x, a.x + a.adv, a.y, a.ch!, a.scale))
    return out
  }

  private _chord_zone_items(st: Staff): TextItem[] {
    const items: TextItem[] = []
    const ids = new Set<TextItem>()
    for (const g of st.chords) {
      for (const it of g.items) {
        if (!ids.has(it)) {
          ids.add(it)
          items.push(it)
        }
      }
    }
    // 근음이 없는 코드 영역 텍스트(N.C. 등)도 같이 움직인다
    for (const it of st.items) {
      if (
        it.kind === 'text' &&
        !ids.has(it) &&
        !it.font.is_maestro &&
        it.font.basefont.includes('Arial') &&
        st.top + 1.0 * st.sp < it.y &&
        it.y < st.top + 9 * st.sp
      )
        items.push(it)
    }
    return items
  }

  private _collision_shifts(st: Staff, vmove: Map<AnyItem, number>, dys: Set<number>): [number, number, TextItem[]] {
    const sp = st.sp
    const up = [...dys].some((v) => v > 1e-6)
    const down = [...dys].some((v) => v < -1e-6)
    if (!up && !down) return [0.0, 0.0, []]
    const before = this._moved_extents(st, vmove, false)
    const after = this._moved_extents(st, vmove, true)

    const top_in = (ext: [number, number, number, number][], x0: number, x1: number) =>
      pyMax(
        ext.filter((e) => e[1] > x0 && e[0] < x1).map((e) => e[3]),
        -1e9,
      )
    const bottom_in = (ext: [number, number, number, number][], x0: number, x1: number) =>
      pyMin(
        ext.filter((e) => e[1] > x0 && e[0] < x1).map((e) => e[2]),
        1e9,
      )

    const margin = 0.5 * sp
    let lift = 0.0
    if (up) {
      for (const it of this._chord_zone_items(st)) {
        const bot = it.y - 0.15 * it.scale
        const x0 = it.x - 0.3 * sp
        const x1 = it.x + it.adv + 0.3 * sp
        const need_new = top_in(after, x0, x1) + margin - bot
        const need_old = top_in(before, x0, x1) + margin - bot
        lift = Math.max(lift, need_new - Math.max(0.0, need_old))
      }
      lift = Math.min(Math.max(lift, 0.0), 4.0 * sp)
    }
    let drop = 0.0
    const lyrics: TextItem[] = []
    const chord_ids = new Set(this._chord_zone_items(st))
    for (const it of st.items) {
      if (it.kind === 'text' && !it.font.is_maestro && !chord_ids.has(it) && it.y < st.bottom - 1.5 * sp) lyrics.push(it)
    }
    if (down) {
      for (const it of lyrics) {
        const top = it.y + 0.85 * it.scale
        const x0 = it.x
        const x1 = it.x + Math.max(it.adv, it.scale)
        const need_new = top + margin - bottom_in(after, x0, x1)
        const need_old = top + margin - bottom_in(before, x0, x1)
        drop = Math.max(drop, need_new - Math.max(0.0, need_old))
      }
      drop = Math.min(Math.max(drop, 0.0), 2.5 * sp)
    }
    return [lift, drop, drop > 0 ? lyrics : []]
  }

  /** 조표(또는 음자리표) 뒤에 오는 첫 악보 요소의 x (음표/쉼표/박자표/기둥/마디줄 등). */
  private _next_element_x(st: Staff, start: number): number {
    const xs: number[] = []
    const sp = st.sp
    const skip = new Set<AnyItem>(st.keysig)
    for (const mk of st.mid_keys) for (const a of mk.items) skip.add(a)
    for (const g of st.chords) for (const x of g.items) skip.add(x)
    const lo = st.bottom - 4 * sp
    const hi = st.top + 4 * sp
    for (const it of st.items) {
      if (skip.has(it) || it === st.clef) continue
      if (
        it.kind === 'text' &&
        it.font.is_maestro &&
        lo < it.y &&
        it.y < hi &&
        it.scale > 0.4 * this.glyph_size &&
        it.ch &&
        hasNonSpace(it.ch) &&
        it.ch !== '\uf020' &&
        it.ch !== '\xa0'
      ) {
        if (it.x > start + 0.5) xs.push(it.x)
      } else if (
        it.kind === 'path' &&
        !st.line_items.includes(it) &&
        it.bbox[0] > start + 0.5 &&
        it.bbox[1] < st.top + 1.5 * sp &&
        it.bbox[3] > st.bottom - 1.5 * sp
      ) {
        xs.push(it.bbox[0])
      }
    }
    return xs.length ? pyMin(xs) : start + 8 * sp
  }

  private _transpose_chord(_st: Staff, g: ChordGroup, sec: Section, mapx: (x: number) => number = (x) => x, lift = 0.0): ChordLayout | undefined {
    const d = sec.d
    const s = sec.s
    const pieces = this._chord_parse(g)
    if (!pieces.length || (!inStr(LETTERS, pieces[0].ch) && pieces[0].ch !== '/')) {
      // 바꿀 근음이 없는 덩어리: 압축 중이면 위치만 맞춘다
      return
    }
    const gdx = mapx(pieces[0].x) - pieces[0].x
    let acc_tpl: [number, number, number] | null = null
    for (let i = 0; i < pieces.length; i++) {
      const p = pieces[i]
      if (p.glyph && ['b', '#', 'n'].includes(p.ch) && i > 0 && !pieces[i - 1].glyph && inStr(LETTERS, pieces[i - 1].ch)) {
        acc_tpl = [p.size, p.y - pieces[i - 1].y, p.x - (pieces[i - 1].x + pieces[i - 1].w)]
        break
      }
    }
    if (acc_tpl === null) acc_tpl = this._chord_acc_tpl ?? this._find_chord_acc_template(pieces[0])
    else this._chord_acc_tpl = acc_tpl

    const parse_acc = (i: number): [number, number] => {
      if (i < pieces.length) {
        const p = pieces[i]
        if (p.glyph && (p.ch === 'b' || p.ch === '#')) return [ACC_GLYPH_ALTER[p.ch], 1]
        if (!p.glyph && (p.ch === 'b' || p.ch === '#') && i > 0) return [ACC_GLYPH_ALTER[p.ch], 1]
      }
      return [0, 0]
    }

    // 루트와 베이스 위치 찾기
    const root_sz = pyMax(
      pieces.filter((p) => !p.glyph && inStr(LETTERS, p.ch)).map((p) => p.size),
      0,
    )
    const spots: number[] = []
    pieces.forEach((p, i) => {
      if (p.glyph || !inStr(LETTERS, p.ch)) return
      if (i === 0) {
        spots.push(i)
        return
      }
      const prev = pieces[i - 1]
      if (prev.ch === '/' && !prev.glyph) spots.push(i) // 베이스음
      else if (p.size >= 0.97 * root_sz && (prev.ch === ' ' || p.x - (prev.x + prev.w) > 2.0)) spots.push(i) // 같은 조각 안의 다음 코드
    })
    if (!spots.length) return
    const nw: NewPiece[] = []
    let i = 0
    while (i < pieces.length) {
      if (spots.includes(i)) {
        const p = pieces[i]
        const [alter, n_acc] = parse_acc(i + 1)
        const [L, a] = chord_root_spelling(p.ch, alter, d, s, sec.src_tonic, sec.dst_tonic)
        let ow = p.w
        for (let k = 0; k < n_acc; k++) ow += pieces[i + 1 + k].w + (pieces[i + 1 + k].x - (pieces[i + k].x + pieces[i + k].w))
        const lp: NewPiece = { ...p, ch: L, orig_w: ow, nx: 0 }
        lp.w = glyph_width(p.item, L) * mmul_scale(p.item)
        lp.new_acc = a
        nw.push(lp)
        i += 1 + n_acc
      } else {
        nw.push({ ...pieces[i], nx: 0 })
        i += 1
      }
    }
    // 배치: 바뀐 폭만큼 뒤 조각을 민다
    let shift = gdx
    for (const p of nw) {
      p.nx = p.x + shift
      if (p.new_acc !== undefined) {
        const letter_w = p.w
        let total = letter_w
        if (p.new_acc) {
          const [asz, ady, agap] = acc_tpl
          const gname = ALTER_GLYPH[p.new_acc]
          const aw = this._glyph_adv(gname, asz)
          p.acc_draw = [gname, p.nx + letter_w + agap, p.y + ady, asz]
          total += agap + aw
        }
        shift += total - p.orig_w!
      }
    }
    for (const it of g.items) it.action = 'delete'
    const orig_x0 = pieces[0].x
    const orig_x1 = pyMax(pieces.map((q) => q.x + q.w))
    return { new: nw, lift, orig: [orig_x0, orig_x1], y: pieces[0].y, size: pieces[0].size }
  }

  private _chord_extent(lay: ChordLayout): [number, number] {
    const x0 = pyMin(lay.new.map((p) => p.nx))
    const x1 = pyMax(
      lay.new
        .map((p) => p.nx + p.w)
        .concat(lay.new.filter((p) => p.acc_draw).map((p) => p.acc_draw![1] + this._glyph_adv(p.acc_draw![0], p.acc_draw![3]))),
    )
    return [x0, x1]
  }

  /** 새 코드 이름이 길어져 옆 코드와 붙으면 뒤 코드를 오른쪽으로 민다. */
  private _space_chords(layoutsIn: ChordLayout[]) {
    const layouts = sortedBy(layoutsIn, (l) => l.orig[0])
    for (let k = 0; k + 1 < layouts.length; k++) {
      const prev = layouts[k]
      const cur = layouts[k + 1]
      if (Math.abs(prev.y - cur.y) > 6) continue
      const orig_gap = cur.orig[0] - prev.orig[1]
      if (orig_gap <= 0) continue
      const min_gap = Math.min(orig_gap, 0.4 * cur.size)
      const p1 = this._chord_extent(prev)[1]
      const c0 = this._chord_extent(cur)[0]
      const push = p1 + min_gap - c0
      if (push > 0) {
        for (const p of cur.new) {
          p.nx += push
          if (p.acc_draw) {
            const [g_, x, y, sz] = p.acc_draw
            p.acc_draw = [g_, x + push, y, sz]
          }
        }
      }
    }
  }

  private _draw_chord(st: Staff, lay: ChordLayout, ops: Op[]) {
    const pc = st.page
    const lift = lay.lift
    for (const p of lay.new) {
      const it = p.item
      if (p.glyph) ops.push(...this._glyph_ops(pc, p.ch, p.nx, p.y + lift, p.size))
      else ops.push(...this._text_char_ops(pc, it, p.ch, p.nx, p.y + lift))
      if (p.acc_draw) {
        const [gname, x, y, size] = p.acc_draw
        ops.push(...this._glyph_ops(pc, gname, x, y + lift, size))
      }
    }
  }

  private _find_chord_acc_template(root_piece: Piece): [number, number, number] {
    for (const st of this.staves) {
      for (const g of st.chords) {
        const ps = this._chord_parse(g)
        for (let i = 1; i < ps.length; i++) {
          if (ps[i].glyph && (ps[i].ch === 'b' || ps[i].ch === '#') && inStr(LETTERS, ps[i - 1].ch)) {
            const tpl: [number, number, number] = [ps[i].size, ps[i].y - ps[i - 1].y, ps[i].x - (ps[i - 1].x + ps[i - 1].w)]
            this._chord_acc_tpl = tpl
            return tpl
          }
        }
      }
    }
    const sz = root_piece.size
    const tpl: [number, number, number] = [1.5 * sz, 0.39 * sz, 0.08 * sz]
    this._chord_acc_tpl = tpl
    return tpl
  }

  // ============================================================ 그리기
  // Bravura 기호를 담은 Type3 폰트의 문자 코드 (Maestro와 같은 문자 배치)
  static T3_CODES: Record<string, number> = { '#': 35, b: 98, n: 110, dflat: 0xba, dsharp: 0xdc }

  /** 원본 서브셋 폰트에 없는 임시표를 위한 Type3 폰트(Bravura 윤곽선). */
  private _type3_font(): PDFRef {
    if (this._t3) return this._t3
    const ctx = this.doc.context
    const procs = ctx.obj({}) as PDFDict
    const diffs: (number | PDFName)[] = []
    const widths = new Map<number, number>()
    const entries = Object.entries(Transposer.T3_CODES).sort((a, b) => a[1] - b[1])
    const f2 = (v: number) => v.toFixed(2)
    const f1 = (v: number) => v.toFixed(1)
    for (const [g, code] of entries) {
      const data = GLYPHS[BRAVURA_NAME[g]]
      const xs = data.ops.flatMap(([, pts]) => pts.map((p) => p[0]))
      const ys = data.ops.flatMap(([, pts]) => pts.map((p) => p[1]))
      const k = 1000.0
      const parts = [`${f1(data.adv * k)} 0 ${f1(pyMin(xs) * k)} ${f1(pyMin(ys) * k)} ${f1(pyMax(xs) * k)} ${f1(pyMax(ys) * k)} d1`]
      for (const [op, pts] of data.ops) {
        const nums = pts.flatMap((pt) => pt.map((v) => f2(v * k)))
        parts.push(nums.join(' ') + (pts.length ? ' ' : '') + op)
      }
      parts.push('f')
      const nm = 'g' + BRAVURA_NAME[g]
      procs.set(PDFName.of(nm), ctx.register(ctx.flateStream(parts.join('\n'))))
      diffs.push(code, PDFName.of(nm))
      widths.set(code, data.adv * 1000.0)
    }
    const first = Math.min(...widths.keys())
    const last = Math.max(...widths.keys())
    const wArr: number[] = []
    for (let c = first; c <= last; c++) wArr.push(widths.get(c) ?? 0)
    const encoding = ctx.obj({ Type: 'Encoding' }) as PDFDict
    const diffArr = ctx.obj([]) as PDFArray
    for (const d of diffs) diffArr.push(typeof d === 'number' ? PDFNumber.of(d) : d)
    encoding.set(PDFName.of('Differences'), diffArr)
    const font = ctx.obj({
      Type: 'Font',
      Subtype: 'Type3',
      FontBBox: [-500, -1500, 1500, 1500],
      FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
      FirstChar: first,
      LastChar: last,
      Widths: wArr,
      Resources: {},
      TPXMusic: true,
    }) as PDFDict
    font.set(PDFName.of('CharProcs'), procs)
    font.set(PDFName.of('Encoding'), encoding)
    this._t3 = ctx.register(font)
    return this._t3
  }

  /** (폰트 핸들, 글리프 바이트) - 원본 Maestro에 있으면 그것을, 없으면 Type3. */
  private _glyph_source(g: string): [FontHandle, Uint8Array] {
    if (['b', '#', 'n', '(', ')'].includes(g)) {
      const reg = this.glyph_registry.get(g)
      if (reg !== undefined) return reg
    }
    const code = Transposer.T3_CODES[g]
    if (code === undefined) throw new Error(`KeyError: '${g}'`)
    return [this._type3_font(), Uint8Array.from([code])]
  }

  private _glyph_adv(g: string, size: number): number {
    const [font_obj, payload] = this._glyph_source(g)
    const fi = new FontInfo(this.doc, '/x', font_obj)
    return fi.width(fi.codes(payload)[0]) * size
  }

  private _font_res_name(pc: PageContent, font_obj: FontHandle): string {
    const doc = this.doc
    let res = pc.node.Resources()
    if (!res) {
      res = doc.context.obj({}) as PDFDict
      pc.node.set(PDFName.of('Resources'), res)
    }
    let fonts = dget(doc, res, 'Font')
    if (!(fonts instanceof PDFDict)) {
      fonts = doc.context.obj({}) as PDFDict
      res.set(PDFName.of('Font'), fonts)
    }
    const fd = fonts as PDFDict
    // pikepdf(qpdf) 사전은 키 이름 순으로 돈다
    const entries = sortedBy(fd.entries(), ([k]) => k.decodeText())
    for (const [k, f] of entries) {
      if (font_obj instanceof PDFRef && f instanceof PDFRef && f === font_obj) return '/' + k.decodeText()
    }
    let i = 0
    while (fd.has(PDFName.of(`TPX${i}`))) i += 1
    fd.set(PDFName.of(`TPX${i}`), font_obj)
    return `/TPX${i}`
  }

  private _glyph_ops(pc: PageContent, g: string, x: number, y: number, size: number): Op[] {
    const [font_obj, payload] = this._glyph_source(g)
    const nm = this._font_res_name(pc, font_obj)
    return [
      { operands: [], op: 'q' },
      { operands: [numOp(0)], op: 'g' },
      ...PageContent.text_ops(nm, 1.0, {}, [size, 0, 0, size, x, y], payload, false),
      { operands: [], op: 'Q' },
    ]
  }

  private _text_char_ops(pc: PageContent, it: TextItem, ch: string, x: number, y: number): Op[] {
    const full = mmul(it.tm, it.ctm)
    const code = it.font.code_for(ch)
    let nm: string
    let payload: Uint8Array
    if (code !== null) {
      nm = it.font.res_name
      payload = it.font.code_bytes(code)
      if (!it.font.embedded) Transposer._ensure_width(this.doc, it.font, code, ch)
    } else {
      // 원래 글꼴(서브셋)에 없는 글자: 임베드하지 않은 Arial로 그린다
      nm = this._font_res_name(pc, this._fallback_font())
      const bytes: number[] = []
      for (const c of ch) bytes.push(encodeCp1252(c) ?? 63) // 'replace' -> '?'
      payload = Uint8Array.from(bytes)
    }
    const ts = { ...it.tstate }
    const tm: Matrix = [full[0], full[1], full[2], full[3], x, y - (ts.Ts ?? 0) * full[3]]
    return [
      { operands: [], op: 'q' },
      { operands: [numOp(0)], op: 'g' },
      ...PageContent.text_ops(nm, it.size, ts, tm, payload, false),
      { operands: [], op: 'Q' },
    ]
  }

  private _fallback_font(): PDFRef {
    if (!this._fb_font) {
      const ctx = this.doc.context
      const desc = ctx.register(
        ctx.obj({
          Type: 'FontDescriptor',
          FontName: 'ArialMT',
          Flags: 32,
          FontBBox: [-665, -325, 2000, 1006],
          ItalicAngle: 0,
          Ascent: 905,
          Descent: -212,
          CapHeight: 716,
          StemV: 80,
        }),
      )
      const w: number[] = []
      for (let c = 32; c < 127; c++) w.push(ARIAL_W.get(String.fromCharCode(c)) ?? 556)
      const font = ctx.obj({
        Type: 'Font',
        Subtype: 'TrueType',
        BaseFont: 'ArialMT',
        Encoding: 'WinAnsiEncoding',
        FirstChar: 32,
        LastChar: 126,
        Widths: w,
      }) as PDFDict
      font.set(PDFName.of('FontDescriptor'), desc)
      this._fb_font = ctx.register(font)
    }
    return this._fb_font
  }

  /** 임베드되지 않은 글꼴의 /Widths에서 폭이 0(원본에 안 쓰인 글자)이면 표준 폭을 채운다. */
  private static _ensure_width(doc: PDFDocument, font: FontInfo, code: number, ch: string) {
    const fobj = font.obj
    if (font.is_type0 || !fobj.has(PDFName.of('Widths')) || !ARIAL_W.has(ch)) return
    const fc = Math.trunc((lookup(doc, fobj.get(PDFName.of('FirstChar'))) as PDFNumber | undefined)?.asNumber() ?? 0)
    const ws = dget(doc, fobj, 'Widths')
    if (!(ws instanceof PDFArray)) return
    const idx = code - fc
    if (idx >= 0 && idx < ws.size()) {
      const cur = lookup(doc, ws.get(idx))
      if (cur instanceof PDFNumber && cur.asNumber() === 0) {
        ws.set(idx, PDFNumber.of(ARIAL_W.get(ch)!))
        font.widths.set(code, ARIAL_W.get(ch)!)
      }
    }
  }
}

