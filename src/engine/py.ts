/** Python 내장 동작을 그대로 흉내 내는 보조 함수들 (원본 로직과 결과를 맞추기 위함). */

/** Python의 a % b (결과 부호가 b를 따른다) */
export function pmod(a: number, b: number): number {
  const r = a % b
  return r !== 0 && r < 0 !== b < 0 ? r + b : r
}

/** Python의 a // b */
export function floordiv(a: number, b: number): number {
  return Math.floor(a / b)
}

/** Python round(x): 가운데 값은 짝수 쪽으로 */
export function pyRound(x: number): number {
  const f = Math.floor(x)
  const diff = x - f
  if (diff > 0.5) return f + 1
  if (diff < 0.5) return f
  return f % 2 === 0 ? f : f + 1
}

/** Python round(x, n) */
export function pyRoundN(x: number, n: number): number {
  const m = 10 ** n
  return pyRound(x * m) / m
}

/** statistics.median */
export function median(xs: number[]): number {
  if (!xs.length) throw new Error('no median for empty data')
  const s = [...xs].sort((a, b) => a - b)
  const k = s.length >> 1
  return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2
}

export type Key = number | string | Key[]

/** Python 튜플 비교 */
export function cmpKey(a: Key, b: Key): number {
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = cmpKey(a[i], b[i])
      if (c) return c
    }
    return a.length - b.length
  }
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0
  return (a as number) < (b as number) ? -1 : (a as number) > (b as number) ? 1 : 0
}

/** sorted(xs, key=...) (안정 정렬) */
export function sortedBy<T>(xs: T[], key: (x: T) => Key): T[] {
  return xs
    .map((x, i) => ({ x, k: key(x), i }))
    .sort((p, q) => cmpKey(p.k, q.k) || p.i - q.i)
    .map((p) => p.x)
}

/** min(xs, key=...): 같으면 먼저 나온 것. 비어 있으면 dflt */
export function minBy<T>(xs: Iterable<T>, key: (x: T) => Key): T | undefined {
  let best: T | undefined
  let bk: Key | undefined
  for (const x of xs) {
    const k = key(x)
    if (bk === undefined || cmpKey(k, bk) < 0) {
      best = x
      bk = k
    }
  }
  return best
}

/** max(xs, key=...): 같으면 먼저 나온 것 */
export function maxBy<T>(xs: Iterable<T>, key: (x: T) => Key): T | undefined {
  let best: T | undefined
  let bk: Key | undefined
  for (const x of xs) {
    const k = key(x)
    if (bk === undefined || cmpKey(k, bk) > 0) {
      best = x
      bk = k
    }
  }
  return best
}

export function bisectLeft(a: number[], x: number): number {
  let lo = 0
  let hi = a.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (a[mid] < x) lo = mid + 1
    else hi = mid
  }
  return lo
}

export function bisectRight(a: number[], x: number): number {
  let lo = 0
  let hi = a.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (x < a[mid]) hi = mid
    else lo = mid + 1
  }
  return lo
}

export function pyMin(xs: number[], dflt?: number): number {
  if (!xs.length) {
    if (dflt === undefined) throw new Error('min() arg is an empty sequence')
    return dflt
  }
  let m = xs[0]
  for (const x of xs) if (x < m) m = x
  return m
}

export function pyMax(xs: number[], dflt?: number): number {
  if (!xs.length) {
    if (dflt === undefined) throw new Error('max() arg is an empty sequence')
    return dflt
  }
  let m = xs[0]
  for (const x of xs) if (x > m) m = x
  return m
}

/** Python str.strip() 결과가 비어 있지 않은지 */
export function hasNonSpace(s: string): boolean {
  return s.trim().length > 0
}

/** Python 'x in s' (문자열 포함 검사: 빈 문자열도 True) */
export function inStr(s: string, x: string): boolean {
  return s.includes(x)
}
