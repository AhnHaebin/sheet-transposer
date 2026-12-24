/**
 * 명령줄 사용법 (cli.py 포팅, 엔진 검증용):
 *   npm run cli -- 입력.pdf                 -> 원래 조와 선택 가능한 조 목록 표시
 *   npm run cli -- 입력.pdf Dm [-o 출력.pdf] [--dir up|down|auto] [--minor yes|no]
 *   npm run cli -- 입력.pdf +2              -> 반음 단위 이동
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { parse, extname, join, dirname } from 'node:path'
import { Transposer } from '../src/engine/transposer.ts'
import { Plan, target_options, offset_options, LETTERS, type Direction } from '../src/engine/theory.ts'
import { pmod } from '../src/engine/py.ts'
import { engineBytes } from '../src/engine/omr/index.ts'
import { setPdfjsLoader } from '../src/engine/omr/raster.ts'

setPdfjsLoader(() => import('pdfjs-dist/legacy/build/pdf.mjs'))

function parseTarget(t0: string, tr: Transposer): [string, number, Direction | null] {
  const t = t0.trim().replaceAll('♭', 'b').replaceAll('♯', '#')
  if ('+-'.includes(t.slice(0, 1)) && /^\d+$/.test(t.slice(1))) {
    const st = pmod(parseInt(t, 10), 12)
    const opts = target_options(tr.src_fifths, tr.minor).filter((o) => o[4] === st)
    const [, L, a] = opts[0]
    const v = parseInt(t, 10)
    return [L, a, v > 0 ? 'up' : v < 0 ? 'down' : 'auto']
  }
  const L = t[0].toUpperCase()
  if (!LETTERS.includes(L)) throw new Error(`알 수 없는 조: ${t}`)
  let rest = t.slice(1)
  let a = 0
  if (rest.startsWith('#')) {
    a = 1
    rest = rest.slice(1)
  } else if (rest.startsWith('b')) {
    a = -1
    rest = rest.slice(1)
  }
  return [L, a, null]
}

async function main() {
  const argv = process.argv.slice(2)
  const pos: string[] = []
  let out: string | undefined
  let dir: Direction = 'auto'
  let minorArg: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-o' || a === '--out') out = argv[++i]
    else if (a === '--dir') dir = argv[++i] as Direction
    else if (a === '--minor') minorArg = argv[++i]
    else pos.push(a)
  }
  const [pdf, target] = pos
  const src = await engineBytes(new Uint8Array(readFileSync(pdf)))
  const tr = await Transposer.load(src.bytes)
  if (minorArg) tr.minor = minorArg === 'yes'
  const info = tr.info()
  console.log(`원래 조: ${info.key}  (오선 ${info.staves}줄, 음표 ${info.notes}개)`)
  for (const w of [...src.warnings, ...tr.warnings]) console.log('  경고:', w)
  if (!target) {
    if (tr.multi_key) {
      console.log('곡 중간에 조가 바뀝니다. 반음 수로 고르세요 (예: +2, -3):')
      for (const [, label] of offset_options(tr.key_sections, tr.minor)) console.log('  ', label)
      return
    }
    console.log('선택 가능한 조:')
    for (const [label] of target_options(tr.src_fifths, tr.minor)) console.log('  ', label)
    return
  }
  const t = target.trim()
  let plan: Plan
  if (tr.multi_key && '+-'.includes(t.slice(0, 1)) && /^\d+$/.test(t.slice(1))) {
    plan = Plan.by_offset(tr.key_sections, tr.minor, parseInt(t, 10))
  } else {
    const [L, a, d] = parseTarget(target, tr)
    plan = Plan.create(tr.src_fifths, tr.minor, L, a, d ?? dir)
    plan = plan.expanded(tr.key_sections)
  }
  const p = parse(pdf)
  const outPath = out ?? join(dirname(pdf), `${p.name} (${plan.file_tag()})${extname(pdf)}`)
  writeFileSync(outPath, await tr.transpose(plan))
  console.log(plan.describe())
  console.log('저장:', outPath)
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
