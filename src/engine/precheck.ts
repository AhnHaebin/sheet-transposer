/**
 * 조옮김 가능 여부 빠른 판정.
 *
 * 전체 분석(오선·음표·조표 해석) 전에 파일 이름, 폰트 목록, 1쪽 내용만 보고 판단한다 (보통 수십 ms).
 * 이 프로그램은 악보바다 형식(Finale 출력, Maestro 음악 폰트) 멜로디 악보만 조옮김한다.
 *  - no  : 조옮김 불가 (형식이 다름, 멜로디 악보가 아님 등) -> 전체 분석을 하지 않는다
 *  - warn: 해 볼 수는 있으나 결과가 맞지 않을 수 있음 (악보바다 표기가 없음)
 *  - yes : 악보바다 멜로디 악보
 */
import { PDFDict, PDFDocument, PDFName } from 'pdf-lib'
import { PageContent } from './pdfscore'
import { median } from './py'

export type Verdict = 'yes' | 'warn' | 'no'

export interface CheckResult {
  verdict: Verdict
  /** 한 줄 요약 */
  summary: string
  /** 판정 근거 */
  details: string[]
}

/** 파일 이름에 들어 있으면 멜로디 악보가 아닌 것으로 보는 말 (악보바다 파일 이름: "가수 - 제목(악보바다_베이스).pdf") */
const NON_MELODY: [RegExp, string][] = [
  [/베이스|\bbass\b/i, '베이스'],
  [/드럼|\bdrums?\b/i, '드럼'],
  [/피아노|\bpiano\b/i, '피아노'],
  [/통기타|일렉기타|기타\s*(?:악보|코드|타브|tab)|\bguitar\b|\btab\b|타브/i, '기타'],
  [/우쿨렐레|\bukulele\b/i, '우쿨렐레'],
  [/반주|밴드\s*스코어|band\s*score|총보|오케스트라|합창|중창/i, '반주·합주'],
]

function maestroFontNames(doc: PDFDocument): { any: boolean; maestro: boolean } {
  let any = false
  let maestro = false
  for (const p of doc.getPages()) {
    const fd = p.node.Resources()?.lookupMaybe(PDFName.of('Font'), PDFDict)
    if (!fd) continue
    for (const [, v] of fd.entries()) {
      any = true
      const f = doc.context.lookup(v)
      if (f instanceof PDFDict) {
        const bf = String(f.get(PDFName.of('BaseFont')) ?? '')
        if (bf.includes('Maestro') || f.has(PDFName.of('TPXMusic'))) maestro = true
      }
    }
    if (maestro) break
  }
  return { any, maestro }
}

export async function precheck(bytes: Uint8Array, name: string): Promise<CheckResult> {
  const details: string[] = []

  // 1) 파일 이름의 악기 표시
  const inst = NON_MELODY.find(([re]) => re.test(name))
  if (inst) {
    return {
      verdict: 'no',
      summary: `멜로디 악보가 아닙니다 (${inst[1]} 악보).`,
      details: [`파일 이름에 '${inst[1]}' 악보 표시가 있습니다.`, '이 프로그램은 악보바다 멜로디 악보만 조옮김합니다.'],
    }
  }

  // 2) PDF 열기
  let doc: PDFDocument
  try {
    doc = await PDFDocument.load(bytes.slice(), { updateMetadata: false })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return {
      verdict: 'no',
      summary: /encrypt/i.test(msg) ? '암호가 걸린 PDF라 열 수 없습니다.' : 'PDF를 열 수 없습니다.',
      details: [/encrypt/i.test(msg) ? '암호를 풀어 저장한 PDF로 다시 여세요.' : 'PDF 형식이 아니거나 파일이 손상되었습니다.'],
    }
  }
  if (!doc.getPageCount()) return { verdict: 'no', summary: '쪽이 없는 PDF입니다.', details: [] }

  // 3) 음악 기호 폰트 (악보바다 = Finale 출력, Maestro 폰트)
  const fonts = maestroFontNames(doc)
  if (!fonts.maestro) {
    return {
      verdict: 'no',
      summary: fonts.any ? '악보바다 형식의 악보가 아닙니다.' : '글자 정보가 없는 스캔(그림) 악보입니다.',
      details: fonts.any
        ? ['악보바다 악보에 쓰이는 음악 기호 폰트(Maestro)가 없습니다. 다른 프로그램으로 만든 악보입니다.']
        : ['쪽 전체가 그림이라 음표를 읽을 수 없습니다.'],
    }
  }
  details.push('악보바다 형식의 음악 기호 폰트(Maestro)가 있습니다.')

  // 4) 1쪽의 음자리표와 악보바다 표기
  let pc: PageContent
  try {
    pc = new PageContent(doc, doc.getPages()[0].node)
  } catch (e) {
    return { verdict: 'no', summary: '1쪽 내용을 읽을 수 없습니다.', details: [e instanceof Error ? e.message : String(e)] }
  }
  const treble: number[] = []
  const bassScales: number[] = []
  let text = ''
  for (const it of pc.items) {
    if (it.kind !== 'text') continue
    if (it.font.is_maestro) {
      if (it.ch === '&') treble.push(it.scale)
      else if (it.ch === '?') bassScales.push(it.scale)
    } else {
      text += it.text()
    }
  }
  // 음자리표 크기(높은음자리표 중앙값)의 70% 이상인 것만 음자리표로 센다
  const gs = treble.length ? median(treble) : bassScales.length ? median(bassScales) : 0
  const nTreble = treble.filter((s) => s >= 0.7 * gs).length
  const nBass = bassScales.filter((s) => s >= 0.7 * gs).length

  if (nBass > 0) {
    return {
      verdict: 'no',
      summary: nTreble ? '멜로디 악보가 아닙니다 (피아노 등 큰보표 악보).' : '멜로디 악보가 아닙니다 (베이스 등 낮은음자리표 악보).',
      details: [
        ...details,
        `1쪽에 낮은음자리표 ${nBass}개${nTreble ? `, 높은음자리표 ${nTreble}개` : ''}가 있습니다.`,
        '이 프로그램은 높은음자리표 한 줄짜리 멜로디 악보만 조옮김합니다.',
      ],
    }
  }
  if (nTreble === 0) {
    return {
      verdict: 'no',
      summary: '멜로디 악보가 아닙니다 (높은음자리표가 없음).',
      details: [...details, '1쪽에서 높은음자리표를 찾지 못했습니다. 드럼 등 다른 악기 악보일 수 있습니다.'],
    }
  }
  details.push(`1쪽에 높은음자리표 오선 ${nTreble}줄이 있습니다.`)

  const akbobada = /akbobada|악보바다/i.test(text) || /악보바다/.test(name)
  if (!akbobada) {
    return {
      verdict: 'warn',
      summary: '악보바다 표기가 없습니다. 결과가 맞지 않을 수 있습니다.',
      details: [...details, '1쪽에서 akbobada.com 표기를 찾지 못했습니다. Finale로 만든 다른 곳 악보일 수 있습니다.'],
    }
  }
  details.push('1쪽에 akbobada.com 표기가 있습니다.')
  return { verdict: 'yes', summary: '악보바다 멜로디 악보입니다. 조옮김할 수 있습니다.', details }
}
