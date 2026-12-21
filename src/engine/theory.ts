/** 음악 이론 / 조옮김 계획 (transposer.py 앞부분 포팅). */
import { cmpKey, floordiv, pmod, minBy } from './py'

export const LETTERS = 'CDEFGAB'
export const NAT_SEMI = [0, 2, 4, 5, 7, 9, 11]
export const LETTER_FIFTHS: Record<string, number> = { C: 0, G: 1, D: 2, A: 3, E: 4, B: 5, F: -1 }
export const SHARP_ORDER = 'FCGDAEB'
export const FLAT_ORDER = 'BEADGCF'
// 높은음자리표에서 조표 위치(맨 아래 줄 E4 = 0, 한 칸 = 1)
export const SHARP_POS = [8, 5, 9, 6, 3, 7, 4]
export const FLAT_POS = [4, 7, 3, 6, 2, 5, 1]
export const TREBLE_BOTTOM_DN = 4 * 7 + 2 // E4 (diatonic number = octave*7 + letter index)

export const ACC_NAMES: Record<number, string> = { [-2]: '𝄫', [-1]: '♭', 0: '', 1: '♯', 2: '𝄪' }
export const ACC_GLYPH_ALTER: Record<string, number> = { b: -1, '#': 1, n: 0, 'º': -2, 'Ü': 2 }
export const ALTER_GLYPH: Record<number, string> = { [-1]: 'b', 1: '#', 0: 'n', 2: 'dsharp', [-2]: 'dflat' }
export const BRAVURA_NAME: Record<string, string> = { b: 'flat', '#': 'sharp', n: 'natural', dsharp: 'dsharp', dflat: 'dflat' }

export const NOTEHEADS = new Set(['œ', '˙', 'w', 'W'])
export const FLAGS = new Set('jJrRkK'.split(''))
export const ARTICS = new Set(['>', 'U', 'u', '^', 'v', '-', '_'])

export const isAccGlyph = (ch: string | null): ch is string => ch !== null && Object.prototype.hasOwnProperty.call(ACC_GLYPH_ALTER, ch)

const li = (L: string) => {
  const i = LETTERS.indexOf(L)
  if (i < 0) throw new Error(`'${L}' is not in list`)
  return i
}

export function semi(dn: number, alter = 0): number {
  return 12 * floordiv(dn, 7) + NAT_SEMI[pmod(dn, 7)] + alter
}

export function key_fifths(letter: string, alter: number): number {
  return LETTER_FIFTHS[letter] + 7 * alter
}

export type Tonic = [string, number]

export function tonic_for_fifths(fifths: number, minor = false): Tonic {
  for (const alter of [0, -1, 1]) {
    for (const L of LETTERS) {
      if (key_fifths(L, alter) === fifths) {
        if (!minor) return [L, alter]
        // 나란한조 단조: 장조 으뜸음에서 단3도 아래
        const i2 = pmod(li(L) - 2, 7)
        let a = alter + pmod(NAT_SEMI[li(L)] - 3 - NAT_SEMI[i2], 12)
        if (a > 6) a -= 12
        return [LETTERS[i2], a]
      }
    }
  }
  throw new Error(`ValueError: ${fifths}`)
}

export function note_name(letter: string, alter: number): string {
  return letter + ACC_NAMES[alter]
}

export function key_label(fifths: number, minor: boolean): string {
  const [L, a] = tonic_for_fifths(fifths, minor)
  return note_name(L, a) + (minor ? ' minor' : ' major')
}

export function keysig_alter(fifths: number, letter: string): number {
  if (fifths > 0 && SHARP_ORDER.slice(0, fifths).includes(letter)) return 1
  if (fifths < 0 && FLAT_ORDER.slice(0, -fifths).includes(letter)) return -1
  return 0
}

/** 음이름(letter, alter)를 d 음도, s 반음 이동. */
export function transpose_pitch(letter: string, alter: number, d: number, s: number): Tonic {
  const i = li(letter)
  const ni = i + d
  const new_letter = LETTERS[pmod(ni, 7)]
  const span = semi(ni) - semi(i)
  return [new_letter, alter + s - span]
}

const AWKWARD = new Set(['E,1', 'B,1', 'F,-1', 'C,-1'])
// 으뜸음으로부터 반음 수 -> 표준 음도(♭2, ♭3, ♯4, ♭6, ♭7 철자)
const DEGREE_OF_SEMI: Record<number, number> = { 0: 0, 1: 1, 2: 1, 3: 2, 4: 2, 5: 3, 6: 3, 7: 4, 8: 5, 9: 5, 10: 6, 11: 6 }

export function is_awkward(letter: string, alter: number): boolean {
  return Math.abs(alter) >= 2 || AWKWARD.has(`${letter},${alter}`)
}

/** 조의 으뜸음 기준 표준 철자로 음높이(pc)를 표기. */
export function spell_in_key(tonic: Tonic, pc: number): Tonic {
  const [tL, tA] = tonic
  const t_pc = NAT_SEMI[li(tL)] + tA
  const semis = pmod(pc - t_pc, 12)
  const L = LETTERS[pmod(li(tL) + DEGREE_OF_SEMI[semis], 7)]
  let a = pmod(pc - NAT_SEMI[li(L)], 12)
  if (a > 6) a -= 12
  return [L, a]
}

const same = (x: Tonic, y: Tonic) => x[0] === y[0] && x[1] === y[1]

/** 코드 근음 조옮김. 기본은 음이름 유지, 원작자가 어색한 철자를 피해
 * 이명동음을 썼던 경우(E♭조의 C♭ 대신 B 등)에는 새 조의 표준 철자를 쓴다. */
export function chord_root_spelling(letter: string, alter: number, d: number, s: number, src_tonic: Tonic, dst_tonic: Tonic): Tonic {
  const [L, a] = transpose_pitch(letter, alter, d, s)
  const pc = pmod(NAT_SEMI[li(letter)] + alter, 12)
  const std_src = spell_in_key(src_tonic, pc)
  const std_dst = spell_in_key(dst_tonic, pmod(pc + s, 12))
  if (same([L, a], std_dst) && Math.abs(a) < 2) return [L, a] // 코드 이름에는 겹올림/겹내림을 쓰지 않는다
  if (!same([letter, alter], std_src) && is_awkward(...std_src) && !is_awkward(...std_dst)) return std_dst
  if (is_awkward(L, a)) return !is_awkward(...std_dst) ? std_dst : simplify_for_chord(L, a)
  return [L, a]
}

/** 코드 이름용 단순화: E#→F, Cb→B, 겹올림/겹내림 제거. */
export function simplify_for_chord(letter: string, alter: number): Tonic {
  const s = pmod(NAT_SEMI[li(letter)] + alter, 12)
  if ([-1, 0, 1].includes(alter) && !AWKWARD.has(`${letter},${alter}`)) return [letter, alter]
  for (const a of alter < 0 ? [0, -1, 1] : [0, 1, -1]) {
    for (const L of LETTERS) {
      if (pmod(NAT_SEMI[li(L)] + a, 12) === s && !AWKWARD.has(`${L},${a}`)) return [L, a]
    }
  }
  return [letter, alter]
}

// ------------------------------------------------------------------ 조옮김 계획
/** 한 조 구간의 변환 정보. */
export class Section {
  src_tonic: Tonic
  dst_tonic: Tonic
  constructor(
    public src_fifths: number,
    public dst_fifths: number,
    public d: number,
    public s: number,
    minor: boolean,
  ) {
    this.src_tonic = tonic_for_fifths(src_fifths, minor)
    this.dst_tonic = tonic_for_fifths(dst_fifths, minor)
  }
}

export type Direction = 'auto' | 'up' | 'down'

/** 원래 조 -> 목표 조 변환 정보. */
export class Plan {
  src_fifths = 0
  minor = false
  src_tonic: Tonic = ['C', 0]
  dst_tonic: Tonic = ['C', 0]
  d = 0
  s = 0
  dst_fifths = 0
  sections: Section[] = []

  static create(src_fifths: number, minor: boolean, dst_letter: string, dst_alter: number, direction: Direction = 'auto'): Plan {
    const p = new Plan()
    p.src_fifths = src_fifths
    p.minor = minor
    const [sL, sA] = tonic_for_fifths(src_fifths, minor)
    p.src_tonic = [sL, sA]
    p.dst_tonic = [dst_letter, dst_alter]
    const i = li(sL)
    const d0 = pmod(li(dst_letter) - i, 7)
    const s0 = pmod(NAT_SEMI[li(dst_letter)] + dst_alter - NAT_SEMI[i] - sA, 12)
    // 음도(d)와 반음(s)이 서로 맞는 후보만: 자연음 간격과 2반음 이내 차이
    const cands: [number, number][] = []
    for (let d = -7; d < 8; d++)
      for (let s = -12; s < 13; s++)
        if (pmod(d - d0, 7) === 0 && pmod(s - s0, 12) === 0 && Math.abs(s - (semi(i + d) - semi(i))) <= 2) cands.push([d, s])
    const sameC = cands.filter((c) => c[1] === 0)
    const ups = cands.filter((c) => c[1] > 0).map((c, k) => ({ c, k })).sort((x, y) => x.c[1] - y.c[1] || x.k - y.k).map((x) => x.c)
    const downs = cands.filter((c) => c[1] < 0).map((c, k) => ({ c, k })).sort((x, y) => -x.c[1] + y.c[1] || x.k - y.k).map((x) => x.c)
    const need = (xs: [number, number][]) => {
      if (!xs.length) throw new Error('IndexError: list index out of range')
      return xs[0]
    }
    if (sameC.length) {
      // 같은 음높이(이명동음 조 바꾸기)
      ;[p.d, p.s] = minBy(sameC, (c) => Math.abs(c[0]))!
    } else if (direction === 'up') {
      ;[p.d, p.s] = need(ups)
    } else if (direction === 'down') {
      ;[p.d, p.s] = need(downs)
    } else {
      const u = need(ups)
      const dn = need(downs)
      ;[p.d, p.s] = Math.abs(u[1]) <= Math.abs(dn[1]) ? u : dn
    }
    p.dst_fifths = key_fifths(dst_letter, dst_alter) - (minor ? 3 : 0)
    if (Math.abs(p.dst_fifths) > 7) throw new Error('조표가 7개를 넘는 조입니다. 다른 이름(이명동음)을 고르세요.')
    p.sections = [new Section(src_fifths, p.dst_fifths, p.d, p.s, minor)]
    return p
  }

  /** 조가 바뀌는 곡: 모든 구간을 같은 반음 수(s)만큼 옮긴다. */
  static by_offset(src_list: number[], minor: boolean, s: number): Plan {
    const p = new Plan()
    p.minor = minor
    p.s = s
    p.sections = []
    for (const f of src_list) {
      if (s === 0) {
        p.sections.push(new Section(f, f, 0, 0, minor))
        continue
      }
      const [L, , nf] = shifted_key(f, minor, s)
      p.sections.push(new Section(f, nf, section_steps(f, minor, L, s), s, minor))
    }
    const first = p.sections[0]
    p.d = first.d
    p.src_fifths = first.src_fifths
    p.dst_fifths = first.dst_fifths
    p.src_tonic = first.src_tonic
    p.dst_tonic = first.dst_tonic
    return p
  }

  /** 곡의 조 구간 목록에 맞춘 계획(첫 구간은 이 계획의 선택을 그대로 쓴다). */
  expanded(src_list: number[]): Plan {
    const mine = this.sections.map((x) => x.src_fifths)
    if (mine.length === src_list.length && mine.every((v, k) => v === src_list[k])) return this
    const p = Plan.by_offset(src_list, this.minor, this.s)
    if (this.sections[0].src_fifths === src_list[0]) {
      p.sections[0] = this.sections[0]
      p.d = this.d
      p.dst_fifths = this.dst_fifths
      p.dst_tonic = this.dst_tonic
    }
    return p
  }

  get multi(): boolean {
    return this.sections.length > 1
  }

  describe(): string {
    if (this.multi) {
      const src = keys_text(this.sections.map((x) => x.src_fifths), this.minor)
      const dst = keys_text(this.sections.map((x) => x.dst_fifths), this.minor)
      return `${src}  ⇒  ${dst}  (${signed(this.s)}반음)`
    }
    return `${key_label(this.src_fifths, this.minor)} → ${key_label(this.dst_fifths, this.minor)}  (${signed(this.s)}반음, ${signed(this.d)}음도)`
  }

  /** 저장 파일 이름에 붙일 조 이름(예: 'Bb', 'A-Bb'). */
  file_tag(): string {
    const names = this.sections.map((x) => note_name(...x.dst_tonic) + (this.minor ? 'm' : ''))
    return names.join('-').replaceAll('♭', 'b').replaceAll('♯', '#')
  }
}

export function signed(n: number): string {
  return (n >= 0 ? '+' : '') + n
}

/** s 반음 옮긴 조: 조표가 적은 이름, 같으면 원래와 같은 쪽(♯/♭). */
export function shifted_key(src_fifths: number, minor: boolean, s: number): [string, number, number] {
  const [sL, sA] = tonic_for_fifths(src_fifths, minor)
  const pc = pmod(NAT_SEMI[li(sL)] + sA + s, 12)
  const cands: [number, number, string, number, number][] = []
  for (const L of LETTERS) {
    for (const a of [-1, 0, 1]) {
      if (pmod(NAT_SEMI[li(L)] + a, 12) === pc) {
        const f = key_fifths(L, a) - (minor ? 3 : 0)
        if (Math.abs(f) <= 7) cands.push([Math.abs(f), f > 0 === src_fifths > 0 ? 0 : 1, L, a, f])
      }
    }
  }
  cands.sort((x, y) => cmpKey(x, y))
  const [, , L, a, f] = cands[0]
  return [L, a, f]
}

/** 으뜸음 글자 사이의 음도 이동량(반음 이동 방향과 맞는 쪽). */
export function section_steps(src_fifths: number, minor: boolean, dst_letter: string, s: number): number {
  const [sL] = tonic_for_fifths(src_fifths, minor)
  const i = li(sL)
  const d0 = pmod(li(dst_letter) - i, 7)
  return minBy([d0, d0 - 7, d0 + 7], (d) => Math.abs(semi(i + d) - semi(i) - s))!
}

export function keys_text(fifths_list: number[], minor: boolean): string {
  return fifths_list.map((f) => note_name(...tonic_for_fifths(f, minor)) + (minor ? 'm' : '')).join(' → ')
}

/** 조가 바뀌는 곡의 선택지 [(s, label)]: +1..+11, -1..-11. */
export function offset_options(src_list: number[], minor: boolean): [number, string][] {
  const out: [number, string][] = []
  const ss: number[] = []
  for (let s = 1; s < 12; s++) ss.push(s)
  for (let s = -1; s > -12; s--) ss.push(s)
  for (const s of ss) {
    const p = Plan.by_offset(src_list, minor, s)
    out.push([s, `${signed(s)} (${keys_text(p.sections.map((x) => x.dst_fifths), minor)})`])
  }
  return out
}

export function keysig_glyphs(fifths: number): [string, number][] {
  const out: [string, number][] = []
  if (fifths > 0) for (let i = 0; i < fifths; i++) out.push(['#', SHARP_POS[i]])
  else for (let i = 0; i < -fifths; i++) out.push(['b', FLAT_POS[i]])
  return out
}

/** 조가 바뀔 때 앞 조표를 지우는 제자리표 [(글리프, 위치)]. */
export function cancel_glyphs(prev: number, nw: number): [string, number][] {
  if (prev === 0) return []
  let lo: number
  let hi: number
  if (nw === 0 || prev > 0 !== nw > 0) {
    lo = 0
    hi = Math.abs(prev)
  } else if (Math.abs(nw) < Math.abs(prev)) {
    lo = Math.abs(nw)
    hi = Math.abs(prev)
  } else return []
  const posl = prev > 0 ? SHARP_POS : FLAT_POS
  const out: [string, number][] = []
  for (let i = lo; i < hi; i++) out.push(['n', posl[i]])
  return out
}

export type TargetOption = [string, string, number, number, number] // label, letter, alter, fifths, semitones

/** 선택 가능한 목표 조 목록 [(label, letter, alter, fifths, st)] (반음 순). */
export function target_options(src_fifths: number, minor: boolean): TargetOption[] {
  const [sL, sA] = tonic_for_fifths(src_fifths, minor)
  const base = NAT_SEMI[li(sL)] + sA
  const opts: TargetOption[] = []
  for (let st = 0; st < 12; st++) {
    const cands: [number, string, number, number][] = []
    for (const L of LETTERS) {
      for (const a of [-1, 0, 1]) {
        if (pmod(NAT_SEMI[li(L)] + a - base - st, 12) === 0) {
          const f = key_fifths(L, a) - (minor ? 3 : 0)
          if (Math.abs(f) <= 7) cands.push([Math.abs(f), L, a, f])
        }
      }
    }
    cands.sort((x, y) => cmpKey(x, y))
    const good = cands.filter((c) => c[0] <= 6)
    const best = good.length ? good : cands.slice(0, 1)
    for (const [, L, a, f] of best) {
      const label = note_name(L, a) + (minor ? 'm' : '') + `  (조표 ${Math.abs(f)}${f > 0 ? '♯' : f < 0 ? '♭' : ''})`
      opts.push([label, L, a, f, st])
    }
  }
  return opts
}
