/** Web Worker 호출을 Promise로 감싼다. */
import type { Analysis, PlanSpec, WorkerRequest, WorkerResponse } from './engine/worker'
import type { CheckResult } from './engine/precheck'

export class EngineError extends Error {
  constructor(
    message: string,
    public trace: string,
  ) {
    super(message)
  }
}

// 'main': 분석·변환, 'check': 빠른 판정 (변환이 오래 걸려도 판정이 밀리지 않게 따로 둔다)
type Slot = 'main' | 'check'
const workers: Partial<Record<Slot, Worker>> = {}
let seq = 0
const pending = new Map<number, { resolve: (v: WorkerResponse) => void }>()

function getWorker(slot: Slot): Worker {
  let w = workers[slot]
  if (!w) {
    w = new Worker(new URL('./engine/worker.ts', import.meta.url), { type: 'module' })
    w.onmessage = (e: MessageEvent<WorkerResponse>) => {
      const p = pending.get(e.data.id)
      if (p) {
        pending.delete(e.data.id)
        p.resolve(e.data)
      }
    }
    workers[slot] = w
  }
  return w
}

type NoId<T> = T extends unknown ? Omit<T, 'id'> : never

function call(req: NoId<WorkerRequest>): Promise<WorkerResponse> {
  const id = ++seq
  return new Promise((resolve) => {
    pending.set(id, { resolve })
    // 원본 바이트는 계속 써야 하므로 복사본을 보낸다
    getWorker(req.type === 'check' ? 'check' : 'main').postMessage({ ...req, id, bytes: req.bytes.slice() } as WorkerRequest)
  })
}

/** 조옮김 가능 여부 빠른 판정 (파일 이름·폰트·1쪽만 본다. 그림 악보는 1쪽 그림을 읽는다) */
export async function check(bytes: Uint8Array, name: string): Promise<CheckResult> {
  const r = await call({ type: 'check', bytes, name })
  if (!r.ok) return { verdict: 'no', summary: '파일을 읽지 못했습니다.', details: [r.error] }
  if (r.type !== 'check') throw new Error('unexpected response')
  return r.result
}

export async function analyze(bytes: Uint8Array): Promise<Analysis> {
  const r = await call({ type: 'analyze', bytes })
  if (!r.ok) throw new EngineError(r.error, r.trace)
  if (r.type !== 'analyze') throw new Error('unexpected response')
  return r.analysis
}

export async function transpose(bytes: Uint8Array, minor: boolean, plan: PlanSpec): Promise<Uint8Array> {
  const r = await call({ type: 'transpose', bytes, minor, plan })
  if (!r.ok) throw new EngineError(r.error, r.trace)
  if (r.type !== 'transpose') throw new Error('unexpected response')
  return r.bytes
}
