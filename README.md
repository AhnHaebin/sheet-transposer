# 악보 키 변환기 (React)

악보바다 형식(Finale/Maestro 폰트)과 뮤직스코어(www.musicscore.co.kr) 멜로디 악보 PDF를 원하는 조로 옮긴 사본을 만든다.
원본 Python 프로그램(`악보키변환`)의 로직을 그대로 TypeScript로 옮긴 것이며, 백엔드 없이 브라우저 안에서 모두 처리한다.

## 실행

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # dist/ 에 정적 파일 생성 (아무 정적 서버에 올리면 됨)
```

### 링크로 열기 (구글 드라이브)

구글 드라이브 공유 링크로 열려면 Google API 키가 필요하다(구글이 키 없는 브라우저 다운로드를 막는다).

1. 구글 클라우드 콘솔에서 프로젝트를 만들고 **Google Drive API**를 사용 설정한다.
2. 사용자 인증 정보 → API 키를 만든다. 키 제한은 HTTP 리퍼러(이 앱 주소)와 Google Drive API로 거는 것을 권장한다.
3. `.env.example`을 `.env`로 복사해 `VITE_GOOGLE_API_KEY=키`를 넣고 개발 서버를 다시 시작한다(빌드 시에는 결과물에 키가 들어간다).

열 수 있는 파일: "링크가 있는 모든 사용자"에게 공유되고 소유자가 다운로드를 허용한 PDF.
소유자가 다운로드를 막은 파일은 열지 않고 그렇다고 안내한다.
드라이브가 아닌 PDF 주소도 넣을 수 있지만, 그 서버가 브라우저 요청(CORS)을 허용해야 한다.

명령줄(엔진 검증용, cli.py와 같은 출력):

```bash
npm run cli -- "백예린 - Antifreeze.pdf"            # 원래 조와 선택 가능한 조
npm run cli -- "백예린 - Antifreeze.pdf" E -o out.pdf
npm run cli -- "백예린 - Antifreeze.pdf" +2
```

## 구조

| 파일 | 원본 | 역할 |
|---|---|---|
| `src/engine/contentStream.ts` | pikepdf parse/unparse | PDF 콘텐츠 스트림 해석·직렬화 |
| `src/engine/pdfscore.ts` | `pdfscore.py` | 폰트 정보, 아이템 분해, 재작성 |
| `src/engine/theory.ts` | `transposer.py` 앞부분 | 음악 이론, 조옮김 계획(Plan) |
| `src/engine/transposer.ts` | `transposer.py` | 악보 구조 분석과 변환 |
| `src/engine/py.ts` | — | Python round/%/정렬 등 동작을 그대로 흉내 |
| `src/engine/glyphsBravura.ts` | `glyphs_bravura.py` | Bravura 임시표 윤곽선 (OFL-Bravura.txt) |
| `src/engine/omr/` | — | 뮤직스코어 그림 악보 읽기 (아래 설명) |
| `src/engine/worker.ts` | GUI 작업 스레드 | 분석·변환을 Web Worker에서 실행 |
| `src/App.tsx`, `src/PdfPreview.tsx` | `gui.pyw` | MUI 화면, pdf.js 미리보기 |

원본과 다른 점

- 폴더 열기 대신 PDF 여러 개 선택 또는 끌어다 놓기. 저장은 브라우저 다운로드로 하고, 저장한 파일은 목록에도 추가된다.
- `gui.pyw`의 `note_name` import 누락 버그를 고쳤다.
- 바꿀 조는 곡 중간에 조가 바뀌지 않아도 반음 단위(올리기 +1~+11 / 내리기 -1~-11)로 고른다. 조 이름은 조표가 적은 쪽(같으면 원래 조와 같은 ♯/♭ 쪽)으로 자동으로 정해지며, 방향은 부호로 정해지므로 '음 높이' 선택은 없앴다.
- 미리보기는 폭 맞춤이 아니라 페이지 맞춤(한 페이지 전체가 보이게)으로 보여 주며, 한쪽/두쪽/세쪽 보기를 고를 수 있다.
- 조를 바꾼 PDF의 1쪽 제목(가운데 정렬된 부제가 있으면 부제) 바로 밑 가운데에 `+6 Key (A Major) by 노가리잇` 형식의 문구를 넣는다
  (`Transposer.label_text`, 이름은 `src/engine/transposer.ts`의 `LABEL_BY`). 글꼴은 나눔고딕(OFL)에서
  ASCII·♯♭→·노가리잇만 뽑은 부분 글꼴(`src/engine/labelFont.ts`, 약 15KB, fontTools subset)이다.
  다른 한글을 넣으려면 그 글자를 포함해 부분 글꼴을 다시 만들어야 한다(없는 글자는 빠진다).
- 조옮김 가능 여부 빠른 판정을 추가했다 (`src/engine/precheck.ts`). 파일을 열면 파일 이름·폰트·1쪽만 보고(수십 ms)
  가능/주의/불가를 악보 목록 아이콘과 왼쪽 카드로 먼저 보여 준다. 불가(악보바다·뮤직스코어 형식이 아님, 다른 스캔본, 편집이 제한된 PDF,
  베이스·피아노·드럼 등 멜로디 악보가 아님)면 전체 분석을 하지 않는다. 판정은 별도 Worker에서 해서 변환이 돌고 있어도 밀리지 않는다.
- 뮤직스코어 악보를 조옮김할 수 있다. 이 악보는 쪽 전체가 그림이라 글자·음표 정보가 없으므로 `src/engine/omr/` 에서
  그림을 읽어(`raster` → `staff`·`match` → `recognize`) 엔진이 읽을 수 있는 벡터 PDF로 바꾼 뒤(`vectorize`) 기존 엔진으로 조를 옮긴다.
  - 판정(`identify.ts`): 1쪽에서 사이트 주소를 찾고, 모든 오선이 높은음자리표 한 줄인지 본다. 낮은음자리표·타악기·타브면 불가, 여러 줄이 이어져 있으면 주의.
  - 편집이 제한된(암호화된) PDF는 제한을 풀지 않고 불가로 안내한다.
  - 음표·임시표는 Bravura 윤곽선으로 다시 그리고, 가사·쉼표 등은 원본 그림 조각을 그대로 쓴다.
- 링크로 열기(구글 드라이브 공유 링크)를 추가했다.
  소유자가 다운로드를 막은 파일은 드라이브 미리보기로 **보기만** 한다(조 바꾸기·저장 불가).
  세로(드라이브 그대로 세로 스크롤) / 가로(한쪽·두쪽·세쪽, 버튼·방향키·휠로 좌우 넘김)를 고를 수 있고, 처음에는 가로 두쪽으로 보인다.
  가로에서는 전체 쪽 수를 알 수 없어 마지막 쪽을 넘기면 빈 칸이 보인다.

## 배포 (GitHub Pages)

- 저장소: https://github.com/AhnHaebin/sheet-transposer , 주소: https://ahnhaebin.github.io/sheet-transposer/
- `npm run deploy` : 이 PC에서 빌드해 `dist` 를 `gh-pages` 브랜치에 올린다 (`scripts/deploy.mjs`).
  구글 API 키는 로컬 `.env` 에서 빌드에 들어가므로 저장소에는 `.env` 를 올리지 않는다.
- 구글 클라우드의 "Transposer Drive" 키 허용 주소에 `https://ahnhaebin.github.io/*` 가 있어야 배포본에서 링크로 열기가 된다.
