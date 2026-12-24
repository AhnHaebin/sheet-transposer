/// <reference lib="webworker" />
/** 분석/변환을 화면과 별도로 처리하는 Web Worker (원본 GUI의 작업 스레드 역할). */
import { Transposer, type ScoreInfo } from './transposer'
import { Plan, type Direction } from './theory'
import { precheck, type CheckResult } from './precheck'
import { engineBytes } from './omr'
import { setPdfjsLoader } from './omr/raster'

// 그림 악보의 압축을 푸는 pdf.js. Worker 안에서 또 Worker를 만들지 않도록 처리부를 직접 불러 둔다
setPdfjsLoader(async () => {
  const g = globalThis as { pdfjsWorker?: unknown }
  g.pdfjsWorker ??= await import('pdfjs-dist/build/pdf.worker.mjs')
  return import('pdfjs-dist')
})

export type PlanSpec =
  | { kind: 'key'; src_fifths: number; minor: boolean; letter: string; alter: number; dir: Direction }
  | { kind: 'offset'; sections: number[]; minor: boolean; s: number }

export type WorkerRequest =
  | { id: number; type: 'check'; bytes: Uint8Array; name: string }
  | { id: number; type: 'analyze'; bytes: Uint8Array }
  | { id: number; type: 'transpose'; bytes: Uint8Array; minor: boolean; plan: PlanSpec }

export interface Analysis {
  info: ScoreInfo
  warnings: string[]
  key_sections: number[]
  src_fifths: number
  minor: boolean
  multi_key: boolean
}

export type WorkerResponse =
  | { id: number; ok: true; type: 'check'; result: CheckResult }
  | { id: number; ok: true; type: 'analyze'; analysis: Analysis }
  | { id: number; ok: true; type: 'transpose'; bytes: Uint8Array }
  | { id: number; ok: false; error: string; trace: string }

export function buildPlan(spec: PlanSpec): Plan {
  return spec.kind === 'offset'
    ? Plan.by_offset(spec.sections, spec.minor, spec.s)
    : Plan.create(spec.src_fifths, spec.minor, spec.letter, spec.alter, spec.dir)
}

const ctx = self as unknown as DedicatedWorkerGlobalScope

ctx.onmessage = async (e: MessageEvent<WorkerRequest>) => {
  const req = e.data
  try {
    if (req.type === 'check') {
      const result = await precheck(req.bytes, req.name)
      ctx.postMessage({ id: req.id, ok: true, type: 'check', result } satisfies WorkerResponse)
    } else if (req.type === 'analyze') {
      const src = await engineBytes(req.bytes)
      const tr = await Transposer.load(src.bytes)
      const analysis: Analysis = {
        info: tr.info(),
        warnings: [...src.warnings, ...tr.warnings],
        key_sections: tr.key_sections,
        src_fifths: tr.src_fifths,
        minor: tr.minor,
        multi_key: tr.multi_key,
      }
      ctx.postMessage({ id: req.id, ok: true, type: 'analyze', analysis } satisfies WorkerResponse)
    } else {
      // 한 Transposer 객체로는 한 번만 변환한다(새 조마다 새로 만든다)
      const tr = await Transposer.load((await engineBytes(req.bytes)).bytes)
      tr.minor = req.minor
      const out = await tr.transpose(buildPlan(req.plan))
      ctx.postMessage({ id: req.id, ok: true, type: 'transpose', bytes: out } satisfies WorkerResponse, [out.buffer])
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    const trace = err instanceof Error ? err.stack ?? error : error
    ctx.postMessage({ id: req.id, ok: false, error, trace } satisfies WorkerResponse)
  }
}
