/**
 * 악보 키 변환기 - 화면 (gui.pyw 포팅).
 *
 * 악보바다·뮤직스코어 멜로디 악보 PDF를 열어 원하는 조로 옮긴 사본을 저장한다.
 * (원본 파일은 절대 수정하지 않는다. 모든 처리는 브라우저 안에서 한다)
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  AppBar,
  Box,
  Button,
  Checkbox,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  FormControlLabel,
  IconButton,
  List,
  ListItemButton,
  ListItemText,
  Paper,
  Radio,
  RadioGroup,
  Stack,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from '@mui/material'
import FileOpenIcon from '@mui/icons-material/FileOpen'
import SaveAltIcon from '@mui/icons-material/SaveAlt'
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft'
import ChevronRightIcon from '@mui/icons-material/ChevronRight'
import FullscreenIcon from '@mui/icons-material/Fullscreen'
import FullscreenExitIcon from '@mui/icons-material/FullscreenExit'
import PictureAsPdfOutlinedIcon from '@mui/icons-material/PictureAsPdfOutlined'
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline'
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined'
import CheckCircleIcon from '@mui/icons-material/CheckCircle'
import WarningAmberIcon from '@mui/icons-material/WarningAmber'
import BlockIcon from '@mui/icons-material/Block'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import PdfPreview, { loadPdf } from './PdfPreview'
import GoogleDriveIcon from './GoogleDriveIcon'
import { fetchPdfFromLink, ViewOnlyError } from './driveLink'
import DriveViewer, { type ScrollDir } from './DriveViewer'
import { analyze, check, transpose, EngineError } from './engineClient'
import type { CheckResult } from './engine/precheck'
import type { Analysis, PlanSpec } from './engine/worker'
import { Plan, key_label, keys_text, offset_options } from './engine/theory'

const APP_TITLE = '악보보기&조옮김 by 노가리잇'

interface ScoreFile {
  name: string
  bytes: Uint8Array
  /** 다운로드가 막힌 드라이브 파일이면 그 파일 ID (보기만 가능, bytes 는 비어 있음) */
  viewOnly?: string
  /** 보기 전용 파일의 쪽 세로/가로 비율 */
  viewRatio?: number
}

type Mode = 'auto' | 'major' | 'minor'

/** 반음 수 선택지 하나 ('+2', '-3', '+0' 등) */
interface KeyOption {
  s: number
  text: string
}

interface Options {
  multi: boolean
  map: Map<string, KeyOption>
  defaultKey: string
}

/** 조 선택지 만들기: 조가 하나인 곡도 조가 바뀌는 곡처럼 반음 단위(+1~+11, -1~-11)로 고른다.
 * 반음 수마다 조 이름은 조표가 적은 쪽(같으면 원래 조와 같은 ♯/♭ 쪽)으로 자동으로 정해진다. */
function buildOptions(a: Analysis, minor: boolean): Options {
  const map = new Map<string, KeyOption>()
  for (const [s, label] of offset_options(a.key_sections, minor)) {
    map.set(`${s >= 0 ? '+' : ''}${s}`, { s, text: label })
  }
  map.set('+0', { s: 0, text: '0 (원래 조)  ●' })
  return { multi: a.multi_key, map, defaultKey: '+0' }
}

function planSpecOf(a: Analysis, opt: KeyOption, minor: boolean): PlanSpec {
  return { kind: 'offset', sections: a.key_sections, minor, s: opt.s }
}

function makePlan(spec: PlanSpec): Plan {
  return spec.kind === 'offset' ? Plan.by_offset(spec.sections, spec.minor, spec.s) : Plan.create(spec.src_fifths, spec.minor, spec.letter, spec.alter, spec.dir)
}

const toKorean = (s: string) => s.replaceAll(' major', ' 장조').replaceAll(' minor', ' 단조')

function download(bytes: Uint8Array, filename: string) {
  const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/pdf' }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10000)
}

/** 악보 목록의 판정 표시 */
function VerdictIcon({ r }: { r?: CheckResult }) {
  if (!r)
    return (
      <Tooltip title="확인 중…">
        <CircularProgress size={14} sx={{ ml: 0.75, flexShrink: 0 }} />
      </Tooltip>
    )
  const [Icon, color, head] =
    r.verdict === 'yes' ? [CheckCircleIcon, 'success.main', '조옮김 가능'] : r.verdict === 'warn' ? [WarningAmberIcon, 'warning.main', '주의'] : [BlockIcon, 'error.main', '조옮김 불가']
  return (
    <Tooltip title={r.verdict === 'yes' ? head : `${head}: ${r.summary}`}>
      <Icon fontSize="small" sx={{ ml: 0.5, color, flexShrink: 0 }} />
    </Tooltip>
  )
}

export default function App() {
  const [files, setFiles] = useState<ScoreFile[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [analysis, setAnalysis] = useState<Analysis | null>(null)
  const [mode, setMode] = useState<Mode>('auto')
  const [target, setTarget] = useState('')
  const [planText, setPlanText] = useState('')
  const [status, setStatus] = useState('왼쪽 [파일 열기]로 악보 PDF를 고르거나 창에 끌어다 놓으세요.')
  const [origDoc, setOrigDoc] = useState<PDFDocumentProxy | null>(null)
  const [viewDoc, setViewDoc] = useState<PDFDocumentProxy | null>(null)
  const [previewBytes, setPreviewBytes] = useState<Uint8Array | null>(null)
  const [canSave, setCanSave] = useState(false)
  const [showOriginal, setShowOriginal] = useState(false)
  const [page, setPage] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const [scrollDir, setScrollDir] = useState<ScrollDir>('horizontal')
  const [perView, setPerView] = useState(2) // 한 번에 보는 쪽 수 (1·2·3쪽 보기, 기본 두쪽)
  const [panelOpen, setPanelOpen] = useState(true) // 왼쪽 날개(악보 목록·조옮김) 펼침
  const [fullscreen, setFullscreen] = useState(false)
  const viewerRef = useRef<HTMLDivElement>(null)
  const [linkOpen, setLinkOpen] = useState(false)
  const [linkText, setLinkText] = useState('')
  const [linkBusy, setLinkBusy] = useState(false)
  const [linkError, setLinkError] = useState('')
  // 조옮김 가능 여부 빠른 판정 (파일 이름별)
  const [checks, setChecks] = useState<Record<string, CheckResult>>({})
  const checkRef = useRef(new Map<string, Promise<CheckResult>>())
  const jobRef = useRef(0)
  const selRef = useRef(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const linkInputRef = useRef<HTMLInputElement>(null)

  const current = files.find((f) => f.name === selected) ?? null
  const currentCheck = selected ? checks[selected] : undefined

  const putCheck = (name: string, r: CheckResult) => setChecks((prev) => ({ ...prev, [name]: r }))

  /** 빠른 판정 (같은 파일은 한 번만) */
  const getCheck = (file: ScoreFile): Promise<CheckResult> => {
    let p = checkRef.current.get(file.name)
    if (!p) {
      p = file.viewOnly
        ? Promise.resolve<CheckResult>({
            verdict: 'no',
            summary: '다운로드가 막힌 파일이라 보기만 할 수 있습니다.',
            details: ['소유자가 다운로드를 막아 원본 PDF를 받을 수 없으므로 조 바꾸기와 저장을 할 수 없습니다.', '조를 바꾸려면 소유자에게 다운로드 허용을 요청하세요.'],
          })
        : check(file.bytes, file.name)
      p = p.then((r) => {
        if (checkRef.current.get(file.name) === p) putCheck(file.name, r)
        return r
      })
      checkRef.current.set(file.name, p)
    }
    return p
  }

  const forgetCheck = (name: string) => {
    checkRef.current.delete(name)
    setChecks((prev) => {
      if (!(name in prev)) return prev
      const next = { ...prev }
      delete next[name]
      return next
    })
  }
  const minor = analysis ? (mode === 'auto' ? analysis.minor : mode === 'minor') : false
  const options = useMemo(() => (analysis ? buildOptions(analysis, minor) : null), [analysis, minor])

  const keyText = !analysis ? '-' : analysis.multi_key ? keys_text(analysis.key_sections, minor) : toKorean(key_label(analysis.src_fifths, minor))

  // ------------------------------------------------------------ 미리보기
  const refreshPreview = useCallback(
    (file: ScoreFile, a: Analysis, opts: Options, key: string, mnr: boolean) => {
      const opt = opts.map.get(key)
      if (!opt) return
      let spec: PlanSpec
      let plan: Plan
      try {
        spec = planSpecOf(a, opt, mnr)
        plan = makePlan(spec)
      } catch (e) {
        setPlanText(e instanceof Error ? e.message : String(e))
        return
      }
      if (plan.s === 0 && plan.d === 0) {
        setPlanText('원래 조와 같습니다. 다른 조를 고르세요.')
        setViewDoc(null)
        setCanSave(false)
        return
      }
      setPlanText(toKorean(plan.describe()))
      setStatus('변환 중…')
      setCanSave(false)
      const job = ++jobRef.current
      transpose(file.bytes, mnr, spec)
        .then(async (data) => {
          if (job !== jobRef.current) return // 더 최근 요청이 있음
          const doc = await loadPdf(data)
          if (job !== jobRef.current) return
          setPreviewBytes(data)
          setViewDoc(doc)
          setCanSave(true)
          setStatus('미리보기 완료. 마음에 들면 [PDF로 저장]을 누르세요.')
        })
        .catch((e) => {
          if (job !== jobRef.current) return
          setViewDoc(null)
          setStatus('변환 실패: ' + (e instanceof Error ? e.message : String(e)))
          const trace = e instanceof EngineError ? e.trace : e instanceof Error ? e.stack ?? e.message : String(e)
          setError('변환 중 오류가 났습니다.\n\n' + trace.slice(-1500))
        })
    },
    [],
  )

  /** 장/단조가 정해졌을 때 선택지를 다시 만들고 기본(원래 조)을 고른다 (_apply_mode) */
  const applyMode = useCallback(
    (file: ScoreFile, a: Analysis, mnr: boolean) => {
      const opts = buildOptions(a, mnr)
      setTarget(opts.defaultKey)
      refreshPreview(file, a, opts, opts.defaultKey, mnr)
    },
    [refreshPreview],
  )

  // ------------------------------------------------------------ 파일
  const selectFile = useCallback(
    async (file: ScoreFile) => {
      const mySel = ++selRef.current
      jobRef.current++ // 진행 중인 미리보기 무시
      setSelected(file.name)
      setCanSave(false)
      setAnalysis(null)
      setTarget('')
      setViewDoc(null)
      setPreviewBytes(null)
      setPage(0)
      setPlanText('')
      if (file.viewOnly) {
        // 원본 PDF를 받을 수 없으니 분석·변환 없이 드라이브 미리보기만 보여 준다
        getCheck(file)
        setOrigDoc(null)
        setStatus('다운로드가 막힌 파일이라 보기만 할 수 있습니다. 조를 바꾸려면 소유자에게 다운로드 허용을 요청하세요.')
        return
      }
      const docP = loadPdf(file.bytes).catch(() => null)
      // 1) 빠른 판정: 조옮김할 수 없는 악보면 전체 분석을 하지 않는다
      setStatus('조옮김할 수 있는 악보인지 확인 중…')
      const chk = await getCheck(file)
      if (mySel !== selRef.current) return
      if (chk.verdict === 'no') {
        setStatus('조옮김 불가: ' + chk.summary)
        setOrigDoc(await docP)
        return
      }
      // 2) 전체 분석. 그림 악보는 몇 초 걸리므로 원본을 먼저 보여 준다
      setStatus('분석 중…')
      try {
        const orig = await docP
        if (mySel !== selRef.current) return
        setOrigDoc(orig)
        const a = await analyze(file.bytes)
        if (mySel !== selRef.current) return
        setAnalysis(a)
        setMode('auto')
        applyMode(file, a, a.minor)
        let msg = `오선 ${a.info.staves}줄, 음표 ${a.info.notes}개를 찾았습니다.`
        if (a.warnings.length) msg += '  (참고: ' + a.warnings.slice(0, 2).join(' / ') + ')'
        setStatus(msg)
      } catch (e) {
        if (mySel !== selRef.current) return
        setAnalysis(null)
        setTarget('')
        const msg = e instanceof Error ? e.message : String(e)
        setStatus('이 PDF는 처리할 수 없습니다: ' + msg)
        // 빠른 판정은 통과했지만 분석에서 실패: 판정을 '불가'로 고친다
        const r: CheckResult = { verdict: 'no', summary: '분석 중 문제가 있어 조옮김할 수 없습니다.', details: [...chk.details, msg] }
        checkRef.current.set(file.name, Promise.resolve(r))
        putCheck(file.name, r)
        setOrigDoc(await docP)
      }
    },
    [applyMode],
  )

  const addFiles = useCallback(
    async (list: FileList | File[]) => {
      const pdfs = Array.from(list).filter((f) => f.name.toLowerCase().endsWith('.pdf'))
      if (!pdfs.length) {
        setStatus('PDF 파일이 없습니다.')
        return
      }
      const loaded: ScoreFile[] = await Promise.all(pdfs.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })))
      addLoaded(loaded)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectFile],
  )

  /** 읽어 온 파일들을 목록에 넣는다. 한 개면 바로 선택 (원본: 파일 열기 후 그 파일 선택) */
  const addLoaded = (loaded: ScoreFile[]) => {
    // 같은 이름으로 다시 들어온 파일은 판정을 새로 하고, 모든 새 파일을 바로 판정해 목록에 표시한다
    for (const f of loaded) forgetCheck(f.name)
    for (const f of loaded) getCheck(f)
    setFiles((prev) => {
      const m = new Map(prev.map((f) => [f.name, f]))
      for (const f of loaded) m.set(f.name, f)
      return [...m.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    })
    if (loaded.length === 1) selectFile(loaded[0])
  }

  /** 링크(구글 드라이브 공유 링크 등)로 열기 */
  const openLink = async () => {
    const link = linkText.trim()
    if (!link) return
    setLinkBusy(true)
    setLinkError('')
    try {
      const f = await fetchPdfFromLink(link)
      setLinkOpen(false)
      setLinkText('')
      addLoaded([f])
    } catch (e) {
      if (e instanceof ViewOnlyError) {
        // 다운로드가 막힌 파일: 보기 전용으로 목록에 넣는다
        setLinkOpen(false)
        setLinkText('')
        addLoaded([{ name: e.fileName, bytes: new Uint8Array(), viewOnly: e.fileId, viewRatio: e.ratio }])
        return
      }
      setLinkError(e instanceof Error ? e.message : String(e))
    } finally {
      setLinkBusy(false)
    }
  }

  /** 악보 목록에서 빼기 (브라우저에 올린 사본만 지운다. 실제 파일은 그대로) */
  const removeFile = (name: string) => {
    setFiles((prev) => prev.filter((f) => f.name !== name))
    forgetCheck(name)
    if (name === selected) {
      selRef.current++ // 진행 중인 분석 무시
      jobRef.current++ // 진행 중인 미리보기 무시
      setSelected(null)
      setAnalysis(null)
      setTarget('')
      setPlanText('')
      setOrigDoc(null)
      setViewDoc(null)
      setPreviewBytes(null)
      setCanSave(false)
      setPage(0)
    }
    setStatus('목록에서 뺐습니다: ' + name)
  }

  // ------------------------------------------------------------ 조 선택
  const onModeChange = (m: Mode) => {
    setMode(m)
    if (analysis && current) {
      const mnr = m === 'auto' ? analysis.minor : m === 'minor'
      applyMode(current, analysis, mnr)
    }
  }

  const onTarget = (key: string) => {
    setTarget(key)
    if (analysis && current && options) refreshPreview(current, analysis, options, key, minor)
  }


  // ------------------------------------------------------------ 페이지
  const shownDoc = showOriginal || viewDoc === null ? origDoc : viewDoc
  const numPages = shownDoc?.numPages ?? 0
  const pageNo = Math.min(page, Math.max(numPages - 1, 0))

  // 보기 전용(드라이브 미리보기) 파일: 전체 쪽 수를 알 수 없으므로 끝 제한 없이 넘긴다
  const driveHorizontal = !!current?.viewOnly && scrollDir === 'horizontal'
  const turn = useCallback(
    (delta: number) => {
      if (driveHorizontal) {
        setPage((p) => Math.max(0, p + delta * perView))
        return
      }
      if (!numPages) return
      setPage((p) => Math.max(0, Math.min(numPages - 1, Math.min(p, numPages - 1) + delta * perView)))
    },
    [numPages, perView, driveHorizontal],
  )

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return
      if (e.key === 'ArrowLeft') turn(-1)
      else if (e.key === 'ArrowRight') turn(1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [turn])


  // ------------------------------------------------------------ 전체 화면
  useEffect(() => {
    const onFs = () => setFullscreen(document.fullscreenElement !== null && document.fullscreenElement === viewerRef.current)
    document.addEventListener('fullscreenchange', onFs)
    return () => document.removeEventListener('fullscreenchange', onFs)
  }, [])

  const toggleFullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
    else viewerRef.current?.requestFullscreen().catch(() => setStatus('브라우저가 전체 화면을 허용하지 않았습니다. 다시 눌러 보거나 F11을 쓰세요.'))
  }

  // ------------------------------------------------------------ 저장
  const save = () => {
    if (!analysis || !current || !options || !previewBytes) return
    const opt = options.map.get(target)
    if (!opt) return
    const plan = makePlan(planSpecOf(analysis, opt, minor))
    const base = current.name.replace(/\.pdf$/i, '')
    const out = `${base} (${plan.file_tag()}).pdf`
    if (out === current.name) {
      setError('원본 파일에는 덮어쓸 수 없습니다. 다른 이름을 쓰세요.')
      return
    }
    download(previewBytes, out)
    setStatus('저장했습니다: ' + out)
    // 원본: 같은 폴더에 저장하면 목록을 새로 읽는다 -> 저장한 파일을 목록에 넣는다
    const saved = { name: out, bytes: previewBytes.slice() }
    forgetCheck(saved.name)
    getCheck(saved)
    setFiles((prev) => {
      const m = new Map(prev.map((f) => [f.name, f]))
      m.set(saved.name, saved)
      return [...m.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    })
  }

  // ------------------------------------------------------------ 화면
  const planColor = '#1a5fb4'

  return (
    <Box
      sx={{ height: '100vh', display: 'flex', flexDirection: 'column', bgcolor: '#f3f3f3' }}
      onDragOver={(e) => {
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setDragging(false)
        if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files)
      }}
    >
      {/* 맨 위 바 (haebinahn.github.io 와 같은 모양: MUI AppBar 기본 파랑, 높이 40, 가운데 h6) */}
      <AppBar position="static" elevation={4} sx={{ bgcolor: '#1976d2', position: 'relative', zIndex: 1 }}>
        <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center' }}>
          <Typography variant="h6" component="h1" sx={{ fontFamily: 'Roboto, Helvetica, Arial, sans-serif', fontWeight: 500, fontSize: 25, lineHeight: '40px', letterSpacing: '0.0075em' }}>
            악보보기&amp;조옮김 made by 노가리잇
          </Typography>
        </Box>
      </AppBar>

      {/* 상단 */}
      <Stack direction="row" spacing={1} alignItems="center" sx={{ px: 1.5, py: 1, bgcolor: '#fff', borderBottom: '1px solid #ddd' }}>
        <Button variant="outlined" startIcon={<FileOpenIcon />} onClick={() => inputRef.current?.click()}>
          파일 열기…
        </Button>
        <Button
          variant="outlined"
          startIcon={<GoogleDriveIcon />}
          onClick={() => {
            setLinkError('')
            setLinkOpen(true)
          }}
        >
          링크로 열기…
        </Button>
        <input
          ref={inputRef}
          type="file"
          accept=".pdf,application/pdf"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) addFiles(e.target.files)
            e.target.value = ''
          }}
        />
        <Typography variant="body2" sx={{ pl: 1, color: '#ed6c02', fontWeight: 'bold' }}>
          악보바다·뮤직스코어 멜로디악보는 조옮김이 가능합니다.
        </Typography>
      </Stack>

      <Box sx={{ flex: 1, display: 'flex', minHeight: 0, p: 1.25 }}>
        {/* 왼쪽 날개: 파일 목록 + 설정 (접었다 펼 수 있음) */}
        <Box
          aria-hidden={!panelOpen}
          sx={{ width: panelOpen ? 380 : 0, flexShrink: 0, minHeight: 0, overflow: 'hidden', display: 'flex', transition: 'width .25s ease', visibility: panelOpen ? 'visible' : 'hidden', transitionProperty: 'width, visibility' }}
        >
        <Stack spacing={1} sx={{ width: 380, flexShrink: 0, minHeight: 0 }}>
          <Paper variant="outlined" sx={{ flex: 1, minHeight: 140, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <Typography variant="subtitle2" sx={{ px: 1.5, pt: 1, pb: 0.5 }}>
              악보 목록
            </Typography>
            <Divider />
            <List dense sx={{ flex: 1, overflow: 'auto', py: 0 }}>
              {files.length === 0 && (
                <Typography variant="body2" color="text.secondary" sx={{ p: 1.5 }}>
                  아직 연 악보가 없습니다.
                </Typography>
              )}
              {files.map((f) => (
                <ListItemButton
                  key={f.name}
                  selected={f.name === selected}
                  onClick={() => selectFile(f)}
                  sx={{ pr: 1, '&:hover .del-btn': { visibility: 'visible' } }}
                >
                  <PictureAsPdfOutlinedIcon fontSize="small" sx={{ mr: 1, color: 'text.secondary' }} />
                  <ListItemText primary={f.name} primaryTypographyProps={{ noWrap: true, title: f.name }} />
                  {f.viewOnly ? (
                    <Tooltip title="다운로드가 막힌 파일 - 보기만 가능">
                      <VisibilityOutlinedIcon fontSize="small" sx={{ ml: 0.5, color: 'text.secondary' }} />
                    </Tooltip>
                  ) : (
                    <VerdictIcon r={checks[f.name]} />
                  )}
                  <Tooltip title="목록에서 삭제">
                    <IconButton
                      className="del-btn"
                      size="small"
                      aria-label={`${f.name} 목록에서 삭제`}
                      onClick={(e) => {
                        e.stopPropagation()
                        removeFile(f.name)
                      }}
                      sx={{
                        visibility: 'hidden',
                        ml: 0.5,
                        p: '3px',
                        bgcolor: 'error.main',
                        color: '#fff',
                        '&:hover': { bgcolor: 'error.dark' },
                      }}
                    >
                      <DeleteOutlineIcon sx={{ fontSize: 16 }} />
                    </IconButton>
                  </Tooltip>
                </ListItemButton>
              ))}
            </List>
          </Paper>

          {current && (
            <Alert
              severity={!currentCheck ? 'info' : currentCheck.verdict === 'yes' ? 'success' : currentCheck.verdict === 'warn' ? 'warning' : 'error'}
              icon={!currentCheck ? <CircularProgress size={18} /> : undefined}
              sx={{ py: 0.25, '& .MuiAlert-message': { py: 0.75 } }}
            >
              <Typography variant="body2" fontWeight="bold">
                {!currentCheck
                  ? '조옮김할 수 있는지 확인 중…'
                  : currentCheck.verdict === 'yes'
                    ? '조옮김 가능'
                    : (currentCheck.verdict === 'no' ? '조옮김 불가 · ' : '주의 · ') + currentCheck.summary}
              </Typography>
              {currentCheck && currentCheck.verdict !== 'yes' && currentCheck.details.length > 0 && (
                <Box component="ul" sx={{ m: 0, mt: 0.25, pl: 2, fontSize: 12 }}>
                  {currentCheck.details.map((d, i) => (
                    <li key={i}>{d}</li>
                  ))}
                </Box>
              )}
            </Alert>
          )}

          {/* 조옮김 불가면 원래 조·바꿀 조를 숨기고 위의 불가 안내만 보인다 */}
          {currentCheck?.verdict !== 'no' && (
            <>
          <Paper variant="outlined" sx={{ p: 1.5 }}>
            <Typography variant="caption" color="text.secondary">
              원래 조
            </Typography>
            <Typography variant="h6" fontWeight="bold" sx={{ lineHeight: 1.4 }}>
              {keyText}
            </Typography>
            <Stack direction="row" alignItems="center" spacing={1} sx={{ mt: 0.5 }}>
              <Typography variant="body2" sx={{ whiteSpace: 'nowrap' }}>장/단조:</Typography>
              <RadioGroup row value={mode} onChange={(e) => onModeChange(e.target.value as Mode)}>
                {(
                  [
                    ['auto', '자동'],
                    ['major', '장조'],
                    ['minor', '단조'],
                  ] as const
                ).map(([v, t]) => (
                  <FormControlLabel key={v} value={v} control={<Radio size="small" />} label={t} disabled={!analysis} sx={{ mr: 1 }} />
                ))}
              </RadioGroup>
            </Stack>
          </Paper>

          <Paper variant="outlined" sx={{ p: 1.5 }}>
            <Typography variant="caption" color="text.secondary">
              바꿀 조
            </Typography>
            {options && (
              <Typography variant="body2" color="text.secondary" sx={{ mb: 0.5 }}>
                {options.multi ? '곡 중간에 조가 바뀝니다. ' : ''}옮길 반음 수를 고르세요.
              </Typography>
            )}
            {options && (
              <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', columnGap: 0.5, rowGap: 0.25 }}>
                <Typography variant="body2">올리기</Typography>
                <Typography variant="body2">내리기</Typography>
                {Array.from({ length: 11 }, (_, r) => [`+${r + 1}`, `-${r + 1}`])
                  .flat()
                  .map((k) => (
                    <ToggleButton color="primary" key={k} value={k} size="small" selected={target === k} onChange={() => onTarget(k)} sx={{ textTransform: 'none', py: 0.1, fontSize: 12 }}>
                      {options.map.get(k)?.text}
                    </ToggleButton>
                  ))}
                <ToggleButton color="primary" value="+0" size="small" selected={target === '+0'} onChange={() => onTarget('+0')} sx={{ gridColumn: 'span 2', mt: 0.5, textTransform: 'none', py: 0.1, fontSize: 12 }}>
                  {options.map.get('+0')!.text}
                </ToggleButton>
              </Box>
            )}
            {!options && (
              <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                {current ? '분석이 끝나면 선택지가 나옵니다.' : '악보를 고르면 선택지가 나옵니다.'}
              </Typography>
            )}
            {planText && (
              <Typography variant="body2" sx={{ color: planColor, mt: 0.5 }}>
                {planText}
              </Typography>
            )}
          </Paper>
            </>
          )}

          <Button variant="contained" size="large" startIcon={<SaveAltIcon />} disabled={!canSave} onClick={save}>
            PDF로 저장
          </Button>
        </Stack>
        </Box>

        {/* 날개 손잡이 */}
        <Tooltip title={panelOpen ? '악보 목록·조옮김 접기' : '악보 목록·조옮김 펼치기'} placement="right">
          <Box
            component="button"
            type="button"
            onClick={() => setPanelOpen((o) => !o)}
            aria-label={panelOpen ? '왼쪽 패널 접기' : '왼쪽 패널 펼치기'}
            aria-expanded={panelOpen}
            sx={{
              width: panelOpen ? 16 : 28,
              flexShrink: 0,
              ml: panelOpen ? 0.5 : 0,
              mr: 0.5,
              p: 0,
              border: '1px solid',
              borderColor: panelOpen ? '#d6d6d6' : 'primary.light',
              borderRadius: 1,
              bgcolor: panelOpen ? '#fafafa' : '#e8eef8',
              color: panelOpen ? 'text.secondary' : 'primary.main',
              cursor: 'pointer',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 1,
              font: 'inherit',
              '&:hover': { bgcolor: '#dbe5f5', color: 'primary.main', borderColor: 'primary.main' },
            }}
          >
            {panelOpen ? (
              <ChevronLeftIcon sx={{ fontSize: 16 }} />
            ) : (
              <>
                <ChevronRightIcon sx={{ fontSize: 18 }} />
                <Box component="span" sx={{ writingMode: 'vertical-rl', fontSize: 12, fontWeight: 'bold', letterSpacing: 2 }}>
                  악보 목록 · 조옮김
                </Box>
                <ChevronRightIcon sx={{ fontSize: 18 }} />
              </>
            )}
          </Box>
        </Tooltip>

        {/* 오른쪽: 미리보기 */}
        <Paper ref={viewerRef} variant="outlined" sx={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', borderRadius: fullscreen ? 0 : undefined }}>
          <Stack direction="row" alignItems="center" spacing={1} sx={{ px: 1, py: 0.5, borderBottom: '1px solid #e0e0e0' }}>
            <FormControlLabel control={<Checkbox size="small" checked={showOriginal} onChange={(e) => setShowOriginal(e.target.checked)} />} label="원본 보기" disabled={!!current?.viewOnly} />
            <Tooltip title="이전 쪽 (←)">
              <span>
                <IconButton size="small" onClick={() => turn(-1)} disabled={driveHorizontal ? page === 0 : !numPages}>
                  <ChevronLeftIcon />
                </IconButton>
              </span>
            </Tooltip>
            <Typography variant="body2" sx={{ minWidth: 56, textAlign: 'center' }}>
              {driveHorizontal ? `${perView > 1 ? `${page + 1}-${page + perView}` : page + 1}쪽` : numPages ? `${perView > 1 && pageNo + 1 < numPages ? `${pageNo + 1}-${Math.min(pageNo + perView, numPages)}` : pageNo + 1} / ${numPages}` : ''}
            </Typography>
            <Tooltip title="다음 쪽 (→)">
              <span>
                <IconButton size="small" onClick={() => turn(1)} disabled={!driveHorizontal && !numPages}>
                  <ChevronRightIcon />
                </IconButton>
              </span>
            </Tooltip>
            <ToggleButtonGroup size="small" exclusive value={perView} onChange={(_, v) => v && setPerView(v)} disabled={!!current?.viewOnly && !driveHorizontal} sx={{ ml: 1 }}>
              {[1, 2, 3].map((n) => (
                <ToggleButton key={n} value={n} color="primary" sx={{ py: 0.25, px: 1.25 }}>
                  {n === 1 ? '한쪽' : n === 2 ? '두쪽' : '세쪽'}
                </ToggleButton>
              ))}
            </ToggleButtonGroup>
            {current?.viewOnly && (
              <ToggleButtonGroup
                size="small"
                exclusive
                value={scrollDir}
                onChange={(_, v: ScrollDir | null) => {
                  if (!v) return
                  setScrollDir(v)
                  setPage(0)
                }}
                sx={{ ml: 1 }}
              >
                <ToggleButton value="vertical" color="primary" sx={{ py: 0.25, px: 1.25 }}>
                  세로
                </ToggleButton>
                <ToggleButton value="horizontal" color="primary" sx={{ py: 0.25, px: 1.25 }}>
                  가로
                </ToggleButton>
              </ToggleButtonGroup>
            )}
            <Tooltip title={fullscreen ? '전체 화면 끝내기 (Esc)' : '전체 화면으로 보기'}>
              <IconButton size="small" onClick={toggleFullscreen} aria-label={fullscreen ? '전체 화면 끝내기' : '전체 화면으로 보기'} sx={{ ml: 0.5, border: '1px solid rgba(0,0,0,.12)', borderRadius: 1, p: '3px' }}>
                {fullscreen ? <FullscreenExitIcon fontSize="small" /> : <FullscreenIcon fontSize="small" />}
              </IconButton>
            </Tooltip>
            <Box sx={{ flex: 1 }} />
            {current?.viewOnly && (
              <Typography variant="caption" color="warning.main" sx={{ pr: 1, fontWeight: 'bold' }}>
                보기 전용 (다운로드 불가)
              </Typography>
            )}
            {shownDoc && (
              <Typography variant="caption" color="text.secondary" sx={{ pr: 1 }}>
                {shownDoc === origDoc ? '원본' : '변환'}
              </Typography>
            )}
          </Stack>
          {current?.viewOnly ? (
            <DriveViewer
              id={current.viewOnly}
              name={current.name}
              ratio={current.viewRatio ?? Math.SQRT2}
              dir={scrollDir}
              page={page}
              count={perView}
              onTurn={turn}
            />
          ) : (
            <PdfPreview doc={shownDoc} page={pageNo} count={perView} />
          )}
        </Paper>
      </Box>

      {/* 상태 표시줄 */}
      <Box sx={{ px: 1.5, py: 0.5, borderTop: '1px solid #ccc', bgcolor: '#fafafa', display: 'flex', alignItems: 'center', gap: 2 }}>
        <Typography variant="body2" noWrap title={status} sx={{ flex: 1, minWidth: 0 }}>
          {status}
        </Typography>
        <Typography variant="body2" noWrap sx={{ flexShrink: 0 }}>
          상업적 이용 금지, 개인 사용만 허용
        </Typography>
      </Box>

      {dragging && (
        <Box sx={{ position: 'fixed', inset: 0, bgcolor: 'rgba(26,95,180,.12)', border: '3px dashed #1a5fb4', pointerEvents: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <Alert severity="info" icon={<PictureAsPdfOutlinedIcon />}>
            여기에 놓으면 악보 목록에 추가됩니다.
          </Alert>
        </Box>
      )}

      <Dialog
        open={linkOpen}
        onClose={() => !linkBusy && setLinkOpen(false)}
        // 열리는 애니메이션이 끝나면 링크 입력칸에 커서를 둔다 (autoFocus 만으로는 Dialog 포커스 처리에 밀린다)
        TransitionProps={{ onEntered: () => linkInputRef.current?.select() }} maxWidth="sm" fullWidth>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <GoogleDriveIcon /> 링크로 열기
        </DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
            구글 드라이브 공유 링크(링크가 있는 모든 사용자에게 공유, 다운로드 허용)나 PDF 주소를 넣으세요.
          </Typography>
          <TextField
            autoFocus
            inputRef={linkInputRef}
            fullWidth
            size="small"
            placeholder="https://drive.google.com/file/d/…/view?usp=sharing"
            value={linkText}
            disabled={linkBusy}
            onChange={(e) => setLinkText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') openLink()
            }}
          />
          {linkError && (
            <Alert severity="error" sx={{ mt: 1.5 }}>
              {linkError}
            </Alert>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setLinkOpen(false)} disabled={linkBusy}>
            취소
          </Button>
          <Button variant="contained" onClick={openLink} disabled={linkBusy || !linkText.trim()}>
            {linkBusy ? '받는 중…' : '열기'}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={error !== null} onClose={() => setError(null)} maxWidth="md">
        <DialogTitle>{APP_TITLE}</DialogTitle>
        <DialogContent>
          <Typography component="pre" variant="body2" sx={{ whiteSpace: 'pre-wrap', fontFamily: 'Consolas, monospace', fontSize: 12, m: 0 }}>
            {error}
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setError(null)}>확인</Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}
