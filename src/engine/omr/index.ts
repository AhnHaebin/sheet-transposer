/** 뮤직스코어 악보(쪽 전체가 그림인 PDF)를 조옮김 엔진이 읽는 벡터 PDF로 바꾸는 입구. */
import { PDFDict, PDFDocument, PDFName } from 'pdf-lib'
import { pageBitmaps } from './raster'
import { PageSymbols, recognizePage } from './recognize'
import { Vectorizer, titleAnchor } from './vectorize'

export interface Converted {
  bytes: Uint8Array
  warnings: string[]
}

const SOURCE = PDFName.of('TPXSource')

/** 이 프로그램이 뮤직스코어 악보를 바꿔 만든 PDF인가 */
export function isConverted(doc: PDFDocument): boolean {
  return doc.catalog.has(SOURCE)
}

/** 음악 기호 글꼴 없이 그림만 있는 PDF인가 (뮤직스코어인지는 precheck에서 이미 확인한다) */
export function needsConversion(doc: PDFDocument): boolean {
  if (isConverted(doc)) return false
  for (const p of doc.getPages()) {
    const fd = p.node.Resources()?.lookupMaybe(PDFName.of('Font'), PDFDict)
    for (const [, v] of fd?.entries() ?? []) {
      const f = doc.context.lookup(v)
      if (f instanceof PDFDict && (String(f.get(PDFName.of('BaseFont')) ?? '').includes('Maestro') || f.has(PDFName.of('TPXMusic')))) return false
    }
  }
  return true
}

export async function convertScore(bytes: Uint8Array): Promise<Converted> {
  const doc = await PDFDocument.load(bytes.slice(), { updateMetadata: false })
  const maps = await pageBitmaps(bytes)
  const pages: (PageSymbols | null)[] = maps.map((m) => (m ? recognizePage(m) : null))
  const read = pages.filter((p): p is PageSymbols => p !== null)
  if (!read.some((p) => p.staves.length)) throw new Error('오선을 찾지 못했습니다. 지원하지 않는 형식의 PDF입니다.')
  const v = new Vectorizer(doc)
  v.prepare(read)
  const warnings: string[] = []
  doc.getPages().forEach((page, i) => {
    const sym = pages[i]
    if (!sym) return
    const { x, y, width, height } = page.getMediaBox()
    if (i === 0) {
      const a = titleAnchor(sym)
      if (a) page.node.set(PDFName.of('TPXLabel'), doc.context.obj([x + (a[0] / sym.w) * width, y + height - (a[1] / sym.h) * height - 12]))
    }
    v.addPage(page.node, sym, width, height)
    warnings.push(...suspects(sym, i))
  })
  v.finish()
  doc.catalog.set(SOURCE, PDFName.of('MusicScore'))
  return { bytes: await doc.save({ updateFieldAppearances: false }), warnings }
}

/** 읽기에 실패했을 가능성이 있는 곳 */
function suspects(sym: PageSymbols, page: number): string[] {
  const out: string[] = []
  sym.staves.forEach((s, i) => {
    const at = `${page + 1}쪽 ${i + 1}번째 줄`
    if (!s.clef) out.push(`${at}: 높은음자리표를 읽지 못해 그대로 둡니다.`)
    // 근음일 수 있는 크기의 글자만 알린다 (나머지는 모양 그대로 옮기므로 문제가 없다)
    const { sp } = s.st
    const odd = s.chords.filter((c) => c.ch === null && c.g.y1 - c.g.y0 > 1.25 * sp && c.g.x1 - c.g.x0 > 0.6 * sp).length
    if (odd) out.push(`${at}: 읽지 못한 코드 글자가 ${odd}개 있습니다(모양은 그대로 둡니다).`)
  })
  return out
}

const cache: { key: string; value: Promise<Converted> }[] = []

function keyOf(b: Uint8Array): string {
  let h = 0x811c9dc5
  for (let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i], 0x01000193)
  return `${b.length}:${h >>> 0}`
}

/**
 * 엔진에 넣을 PDF 바이트. 악보바다 악보는 받은 그대로, 뮤직스코어 악보는 벡터로 바꾼 것.
 * 분석한 뒤 여러 조로 바꿔 볼 때 다시 읽지 않도록 최근 것을 기억한다.
 */
export async function engineBytes(bytes: Uint8Array): Promise<Converted> {
  const key = keyOf(bytes)
  const hit = cache.find((c) => c.key === key)
  if (hit) return hit.value
  const doc = await PDFDocument.load(bytes.slice(), { updateMetadata: false })
  if (!needsConversion(doc)) return { bytes, warnings: [] }
  const value = convertScore(bytes)
  cache.push({ key, value })
  if (cache.length > 3) cache.shift()
  value.catch(() => cache.splice(0, cache.length, ...cache.filter((c) => c.value !== value)))
  return value
}
