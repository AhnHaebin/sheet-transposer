/** 그림 악보의 1쪽만 보고 뮤직스코어 악보인지, 높은음자리표 한 줄짜리 멜로디 악보인지 빠르게 판단한다. */
import { Bitmap } from './raster'
import { RasterStaff, findStaves, removeStaffLines } from './staff'
import { dilate, ratio, scanRow, template, whiteRatio } from './match'
import { TEMPLATE_SP } from './templates'

export interface Identity {
  /** 쪽 위쪽에 www.musicscore.co.kr 표기가 있는가 */
  musicscore: boolean
  staves: number
  treble: number
  bass: number
  /** 가온음자리표·타악기 음자리표 */
  other: number
  /** 여섯 줄짜리 타브 악보 */
  tab: number
  /** 세로줄로 이어진(함께 연주하는) 오선 쌍 */
  joined: number
}

export function identify(page: Bitmap): Identity {
  const staves = findStaves(page)
  const id: Identity = { musicscore: hasAddress(page, staves), staves: staves.length, treble: 0, bass: 0, other: 0, tab: 0, joined: 0 }
  if (!id.musicscore) return id
  const fat = dilate(removeStaffLines(page, staves), 1)
  const clean = removeStaffLines(page, staves)
  staves.forEach((st, i) => {
    if (sixLines(page, st)) {
      id.tab++
      return
    }
    const c = clefOf(clean, fat, st)
    if (c === 'clef') id.treble++
    else if (c === 'bass') id.bass++
    else if (c) id.other++
    const next = staves[i + 1]
    if (next && connected(page, st, next)) id.joined++
  })
  return id
}

/** 사이트 주소 글자 모양을 쪽 위쪽 왼쪽 절반에서 찾는다. */
function hasAddress(page: Bitmap, staves: RasterStaff[]): boolean {
  const yb = Math.round(Math.min(page.h * 0.2, staves.length ? staves[0].lines[0] : page.h))
  const fat = dilate(page, 1, 1, 0, Math.min(page.h, yb + 60))
  for (const k of [1, page.w / 2479]) {
    const t = template('address', k)
    for (let y = Math.round(page.h * 0.02); y < yb; y++) {
      let ok = false
      scanRow(fat, t.black, y, 0, page.w * 0.5, 0.9, (x) => {
        if (!ok && whiteRatio(page, t.white, x, y) > 0.9) ok = true
      })
      if (ok) return true
    }
    if (Math.abs(page.w - 2479) < 25) break
  }
  return false
}

function clefOf(clean: Bitmap, fat: Bitmap, st: RasterStaff): string | null {
  const k = st.sp / TEMPLATE_SP
  let best: [number, string] = [0, '']
  for (const name of ['clef', 'bass', 'altoclef', 'perc']) {
    const t = template(name, k)
    const y0 = Math.round(st.lines[2] - t.b.h / 2)
    // 낮은음자리표는 가운데보다 조금 위에 놓인다
    for (let y = y0 - Math.round(1.2 * st.sp); y <= y0 + Math.round(1.2 * st.sp); y++)
      for (let x = st.x0 - 5; x < st.x0 + 5 * st.sp; x++) {
        const r = ratio(fat, t.black, x, y, 0.8)
        if (!r) continue
        const s = r + 0.5 * whiteRatio(clean, t.white, x, y)
        if (s > best[0]) best = [s, name]
      }
  }
  return best[0] > 1.2 ? best[1] : null
}

/** 다섯 줄 바로 위나 아래에 같은 간격의 긴 줄이 하나 더 있으면 타브 악보 */
function sixLines(b: Bitmap, st: RasterStaff): boolean {
  return [st.lines[0] - st.sp, st.lines[4] + st.sp].some((cy) => {
    for (let y = Math.round(cy) - 2; y <= Math.round(cy) + 2; y++) {
      let n = 0
      for (let x = st.x0; x < st.x1; x++) if (b.get(x, y)) n++
      if (n > 0.8 * (st.x1 - st.x0)) return true
    }
    return false
  })
}

/** 두 오선이 왼쪽 끝이나 마디줄에서 세로로 이어져 있는가 */
function connected(b: Bitmap, a: RasterStaff, c: RasterStaff): boolean {
  const y0 = Math.round(a.lines[4]) + 3
  const y1 = Math.round(c.lines[0]) - 3
  if (y1 - y0 < 5) return false
  for (let x = Math.max(0, a.x0 - 6); x < a.x1 + 6; x++) {
    let y = y0
    while (y < y1 && b.get(x, y)) y++
    if (y >= y1) return true
  }
  return false
}
