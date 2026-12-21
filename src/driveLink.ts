/**
 * 링크로 악보 PDF 열기.
 *
 * 구글 드라이브 공유 링크는 Google Drive API(v3)로 받는다. 구글이 키 없는 브라우저 요청을 막으므로
 * .env 의 VITE_GOOGLE_API_KEY 가 필요하다. 소유자가 다운로드를 막은 파일은 ViewOnlyError 를 던지고,
 * 화면에서는 드라이브 미리보기로 보기만 할 수 있다(조 바꾸기·저장 불가).
 * 드라이브가 아닌 주소는 그대로 받아 본다(그 서버가 브라우저 요청(CORS)을 허용해야 한다).
 */

export class LinkError extends Error {}

const BLOCKED = '소유자가 다운로드를 막은 파일입니다.'

/**
 * 소유자가 다운로드를 막은 드라이브 파일. 원본 PDF는 받을 수 없으므로
 * 구글 드라이브의 미리보기 화면(소유자가 허용한 '보기' 권한)으로만 보여 준다.
 */
export class ViewOnlyError extends LinkError {
  constructor(
    public fileId: string,
    public fileName: string,
    /** 첫 쪽의 세로/가로 비율 (드라이브 썸네일로 잼, 모르면 A4) */
    public ratio: number,
  ) {
    super(BLOCKED)
  }
}

const A4 = Math.SQRT2

/** 드라이브 썸네일(첫 쪽) 크기로 쪽 비율을 잰다. 못 재면 A4 */
function pageRatio(thumb?: string): Promise<number> {
  if (!thumb) return Promise.resolve(A4)
  return new Promise((res) => {
    const img = new Image()
    const done = (v: number) => {
      window.clearTimeout(t)
      res(v)
    }
    const t = window.setTimeout(() => done(A4), 4000)
    img.onload = () => done(img.naturalWidth > 0 ? img.naturalHeight / img.naturalWidth : A4)
    img.onerror = () => done(A4)
    img.src = thumb.replace(/=s\d+$/, '=s1000')
  })
}

/** 드라이브 미리보기(보기 전용) 주소 */
export function drivePreviewUrl(id: string): string {
  return `https://drive.google.com/file/d/${encodeURIComponent(id)}/preview`
}

const API_KEY = (import.meta.env.VITE_GOOGLE_API_KEY as string | undefined)?.trim() ?? ''

/** 드라이브 링크에서 파일 ID를 뽑는다. 드라이브 링크가 아니면 null. */
export function driveFileId(link: string): string | null {
  let u: URL
  try {
    u = new URL(link.trim())
  } catch {
    return null
  }
  const host = u.hostname.toLowerCase()
  if (!['drive.google.com', 'docs.google.com', 'drive.usercontent.google.com'].includes(host)) return null
  // .../file/d/<ID>/view, .../document/d/<ID>/...
  const m = u.pathname.match(/\/d\/([A-Za-z0-9_-]{10,})/)
  if (m) return m[1]
  // open?id=<ID>, uc?id=<ID>, download?id=<ID>
  const id = u.searchParams.get('id')
  if (id && /^[A-Za-z0-9_-]{10,}$/.test(id)) return id
  return null
}

function isPdf(b: Uint8Array): boolean {
  // %PDF 가 앞부분(1KB 안)에 있으면 PDF
  const head = new TextDecoder('latin1').decode(b.subarray(0, 1024))
  return head.includes('%PDF')
}

async function driveError(r: Response): Promise<LinkError> {
  let reason = ''
  let message = ''
  try {
    const j = await r.json()
    reason = j?.error?.errors?.[0]?.reason ?? ''
    message = j?.error?.message ?? ''
  } catch {
    /* JSON이 아님 */
  }
  if (r.status === 404 || reason === 'notFound')
    return new LinkError('파일을 찾을 수 없습니다. 링크가 맞는지, "링크가 있는 모든 사용자"에게 공유되어 있는지 확인하세요.')
  if (reason === 'cannotDownloadFile' || /download/i.test(message))
    return new LinkError(BLOCKED)
  if (reason === 'keyInvalid' || /API key/i.test(message)) return new LinkError('구글 API 키가 올바르지 않습니다. .env 의 VITE_GOOGLE_API_KEY 를 확인하세요.')
  if (/has not been used|is disabled|accessNotConfigured/i.test(message + reason))
    return new LinkError('API 키의 구글 클라우드 프로젝트에서 Google Drive API를 사용 설정하세요.')
  if (r.status === 403) return new LinkError('파일에 접근할 수 없습니다. "링크가 있는 모든 사용자"에게 공유되어 있는지 확인하세요.' + (message ? ` (${message})` : ''))
  return new LinkError(`파일을 받지 못했습니다 (HTTP ${r.status}${message ? ': ' + message : ''}).`)
}

async function fromDrive(id: string): Promise<{ name: string; bytes: Uint8Array }> {
  if (!API_KEY) throw new LinkError('구글 드라이브 링크를 열려면 .env 파일에 VITE_GOOGLE_API_KEY 를 넣어야 합니다. (README 참고)')
  const base = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}`
  const key = `key=${encodeURIComponent(API_KEY)}&supportsAllDrives=true`
  let meta: Response
  try {
    meta = await fetch(`${base}?fields=name,mimeType,thumbnailLink,capabilities(canDownload)&${key}`)
  } catch {
    throw new LinkError('구글 드라이브에 연결하지 못했습니다. 인터넷 연결을 확인하세요.')
  }
  if (!meta.ok) throw await driveError(meta)
  const info = (await meta.json()) as { name?: string; mimeType?: string; thumbnailLink?: string; capabilities?: { canDownload?: boolean } }
  if (info.mimeType && info.mimeType !== 'application/pdf') throw new LinkError(`PDF 파일이 아닙니다 (${info.mimeType}).`)
  let name = info.name || `${id}.pdf`
  if (!name.toLowerCase().endsWith('.pdf')) name += '.pdf'
  if (info.capabilities?.canDownload === false) throw new ViewOnlyError(id, name, await pageRatio(info.thumbnailLink))
  const r = await fetch(`${base}?alt=media&${key}`)
  if (!r.ok) {
    const err = await driveError(r)
    throw err.message === BLOCKED ? new ViewOnlyError(id, name, await pageRatio(info.thumbnailLink)) : err
  }
  const bytes = new Uint8Array(await r.arrayBuffer())
  if (!isPdf(bytes)) throw new LinkError('받은 파일이 PDF가 아닙니다.')
  return { name, bytes }
}

async function fromUrl(link: string): Promise<{ name: string; bytes: Uint8Array }> {
  let u: URL
  try {
    u = new URL(link.trim())
  } catch {
    throw new LinkError('링크 형식이 올바르지 않습니다.')
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new LinkError('http(s) 링크만 열 수 있습니다.')
  let r: Response
  try {
    r = await fetch(u.href)
  } catch {
    throw new LinkError('이 주소의 서버가 브라우저에서 파일을 받는 것을 허용하지 않습니다. 구글 드라이브 공유 링크를 쓰거나 파일을 내려받아 [파일 열기]로 여세요.')
  }
  if (!r.ok) throw new LinkError(`파일을 받지 못했습니다 (HTTP ${r.status}).`)
  const bytes = new Uint8Array(await r.arrayBuffer())
  if (!isPdf(bytes)) throw new LinkError('받은 파일이 PDF가 아닙니다.')
  let name = decodeURIComponent(u.pathname.split('/').pop() || '') || 'download.pdf'
  if (!name.toLowerCase().endsWith('.pdf')) name += '.pdf'
  return { name, bytes }
}

/** 링크(구글 드라이브 공유 링크 또는 PDF 주소)로 파일을 받는다. */
export async function fetchPdfFromLink(link: string): Promise<{ name: string; bytes: Uint8Array }> {
  const id = driveFileId(link)
  return id ? fromDrive(id) : fromUrl(link)
}
