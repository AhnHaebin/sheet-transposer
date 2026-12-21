/**
 * PDF 콘텐츠 스트림 토큰 해석/직렬화.
 * (원본 Python의 pikepdf.parse_content_stream / unparse_content_stream 역할)
 */

export type Operand =
  | { k: 'num'; v: number; src?: string }
  | { k: 'name'; v: string } // 디코딩된 이름(앞의 '/' 제외)
  | { k: 'str'; b: Uint8Array }
  | { k: 'arr'; a: Operand[] }
  | { k: 'dict'; d: [string, Operand][] }
  | { k: 'bool'; v: boolean }
  | { k: 'null' }

export interface Instr {
  operands: Operand[]
  op: string
  /** 인라인 이미지(BI ... EI) 원문 바이트. 있으면 그대로 다시 쓴다. */
  raw?: Uint8Array
}

const WS = new Set([0, 9, 10, 12, 13, 32])
const DELIM = new Set([40, 41, 60, 62, 91, 93, 123, 125, 47, 37]) // ( ) < > [ ] { } / %
const NUM_RE = /^[+-]?(\d+\.?\d*|\.\d+)$/

export const num = (v: number): Operand => ({ k: 'num', v })
export const name = (v: string): Operand => ({ k: 'name', v: v.replace(/^\//, '') })
export const str = (b: Uint8Array): Operand => ({ k: 'str', b })

export function parseContentStream(data: Uint8Array): Instr[] {
  let i = 0
  const n = data.length
  const out: Instr[] = []
  let operands: Operand[] = []
  // 배열/사전 중첩 스택
  const stack: { kind: 'arr' | 'dict'; items: Operand[] }[] = []

  const push = (o: Operand) => {
    if (stack.length) stack[stack.length - 1].items.push(o)
    else operands.push(o)
  }

  const skipWs = () => {
    while (i < n) {
      const c = data[i]
      if (WS.has(c)) i++
      else if (c === 37) {
        // 주석
        while (i < n && data[i] !== 10 && data[i] !== 13) i++
      } else break
    }
  }

  const regularToken = () => {
    const s = i
    while (i < n && !WS.has(data[i]) && !DELIM.has(data[i])) i++
    let t = ''
    for (let k = s; k < i; k++) t += String.fromCharCode(data[k])
    return t
  }

  while (true) {
    skipWs()
    if (i >= n) break
    const c = data[i]
    if (c === 40) {
      // ( literal string )
      i++
      const bytes: number[] = []
      let depth = 1
      while (i < n) {
        const ch = data[i]
        if (ch === 92) {
          i++
          if (i >= n) break
          const e = data[i]
          const map: Record<number, number> = { 110: 10, 114: 13, 116: 9, 98: 8, 102: 12, 40: 40, 41: 41, 92: 92 }
          if (e in map) {
            bytes.push(map[e])
            i++
          } else if (e >= 48 && e <= 55) {
            let v = 0
            let cnt = 0
            while (cnt < 3 && i < n && data[i] >= 48 && data[i] <= 55) {
              v = v * 8 + (data[i] - 48)
              i++
              cnt++
            }
            bytes.push(v & 255)
          } else if (e === 13) {
            i++
            if (data[i] === 10) i++
          } else if (e === 10) {
            i++
          } else {
            bytes.push(e)
            i++
          }
          continue
        }
        if (ch === 40) depth++
        else if (ch === 41) {
          depth--
          if (depth === 0) {
            i++
            break
          }
        }
        if (ch === 13) {
          bytes.push(10)
          i++
          if (data[i] === 10) i++
          continue
        }
        bytes.push(ch)
        i++
      }
      push({ k: 'str', b: Uint8Array.from(bytes) })
      continue
    }
    if (c === 60) {
      if (data[i + 1] === 60) {
        i += 2
        stack.push({ kind: 'dict', items: [] })
        continue
      }
      // <hex string>
      i++
      let hex = ''
      while (i < n && data[i] !== 62) {
        const ch = data[i]
        if (!WS.has(ch)) hex += String.fromCharCode(ch)
        i++
      }
      i++
      if (hex.length % 2) hex += '0'
      const b = new Uint8Array(hex.length / 2)
      for (let k = 0; k < b.length; k++) b[k] = parseInt(hex.substr(k * 2, 2), 16) || 0
      push({ k: 'str', b })
      continue
    }
    if (c === 62 && data[i + 1] === 62) {
      i += 2
      const top = stack.pop()
      if (top) {
        const d: [string, Operand][] = []
        for (let k = 0; k + 1 < top.items.length; k += 2) {
          const key = top.items[k]
          d.push([key.k === 'name' ? key.v : '', top.items[k + 1]])
        }
        push({ k: 'dict', d })
      }
      continue
    }
    if (c === 91) {
      i++
      stack.push({ kind: 'arr', items: [] })
      continue
    }
    if (c === 93) {
      i++
      const top = stack.pop()
      if (top) push({ k: 'arr', a: top.items })
      continue
    }
    if (c === 47) {
      i++
      const t = regularToken()
      push({ k: 'name', v: decodeName(t) })
      continue
    }
    if (c === 123 || c === 125 || c === 41 || c === 62) {
      i++ // 잘못된 구분자: 무시
      continue
    }
    const t = regularToken()
    if (!t) {
      i++
      continue
    }
    if (NUM_RE.test(t)) {
      push({ k: 'num', v: parseFloat(t), src: t })
      continue
    }
    if (t === 'true' || t === 'false') {
      push({ k: 'bool', v: t === 'true' })
      continue
    }
    if (t === 'null') {
      push({ k: 'null' })
      continue
    }
    // 연산자
    stack.length = 0
    if (t === 'BI') {
      const start = i - 2
      // 'ID' 다음의 이진 데이터를 'EI'까지 건너뛴다
      let j = i
      while (j < n - 1) {
        if (data[j] === 73 && data[j + 1] === 68 && WS.has(data[j - 1]) && (j + 2 >= n || WS.has(data[j + 2]))) break
        j++
      }
      j += 3
      while (j < n - 1) {
        if (data[j] === 69 && data[j + 1] === 73 && WS.has(data[j - 1]) && (j + 2 >= n || WS.has(data[j + 2]) || DELIM.has(data[j + 2]))) {
          j += 2
          break
        }
        j++
      }
      i = Math.min(j, n)
      out.push({ operands: [], op: 'BI', raw: data.slice(start, i) })
      operands = []
      continue
    }
    out.push({ operands, op: t })
    operands = []
  }
  return out
}

function decodeName(t: string): string {
  return t.replace(/#([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
}

function encodeName(v: string): string {
  let s = '/'
  for (const ch of v) {
    const c = ch.charCodeAt(0)
    if (c < 33 || c > 126 || ch === '#' || DELIM.has(c)) s += '#' + c.toString(16).padStart(2, '0')
    else s += ch
  }
  return s
}

export function formatNum(v: number): string {
  if (Number.isInteger(v)) return String(v)
  let s = v.toFixed(6)
  s = s.replace(/0+$/, '').replace(/\.$/, '')
  if (s === '-0') s = '0'
  return s
}

function writeOperand(o: Operand, parts: string[]) {
  switch (o.k) {
    case 'num':
      parts.push(o.src ?? formatNum(o.v))
      break
    case 'name':
      parts.push(encodeName(o.v))
      break
    case 'str': {
      let h = '<'
      for (const b of o.b) h += b.toString(16).padStart(2, '0')
      parts.push(h + '>')
      break
    }
    case 'arr': {
      const sub: string[] = []
      o.a.forEach((x) => writeOperand(x, sub))
      parts.push('[' + sub.join(' ') + ']')
      break
    }
    case 'dict': {
      const sub: string[] = []
      for (const [k, v] of o.d) {
        sub.push(encodeName(k))
        writeOperand(v, sub)
      }
      parts.push('<<' + sub.join(' ') + '>>')
      break
    }
    case 'bool':
      parts.push(o.v ? 'true' : 'false')
      break
    case 'null':
      parts.push('null')
      break
  }
}

export function unparseContentStream(instrs: Instr[]): Uint8Array {
  const chunks: Uint8Array[] = []
  let total = 0
  const enc = (s: string) => {
    const b = new Uint8Array(s.length)
    for (let k = 0; k < s.length; k++) b[k] = s.charCodeAt(k) & 255
    return b
  }
  for (const ins of instrs) {
    let b: Uint8Array
    if (ins.raw) {
      const nl = enc('\n')
      b = new Uint8Array(ins.raw.length + 1)
      b.set(ins.raw)
      b.set(nl, ins.raw.length)
    } else {
      const parts: string[] = []
      ins.operands.forEach((o) => writeOperand(o, parts))
      parts.push(ins.op)
      b = enc(parts.join(' ') + '\n')
    }
    chunks.push(b)
    total += b.length
  }
  const out = new Uint8Array(total)
  let p = 0
  for (const c of chunks) {
    out.set(c, p)
    p += c.length
  }
  return out
}
