// GitHub Pages 배포: 이 PC에서 빌드한 dist 를 저장소의 gh-pages 브랜치에 올린다.
// 구글 API 키는 로컬 .env 에서 빌드에 들어간다(저장소 main 에는 .env 를 올리지 않는다).
// 사용: npm run deploy
import { execSync } from 'node:child_process'
import { writeFileSync, existsSync, rmSync } from 'node:fs'

const run = (cmd, opts = {}) => execSync(cmd, { stdio: 'inherit', ...opts })
const out = (cmd) => execSync(cmd, { encoding: 'utf8' }).trim()

if (!existsSync('.env')) console.warn('주의: .env 가 없어 구글 드라이브 링크로 열기가 배포본에서 동작하지 않습니다.')
const remote = out('git remote get-url origin')
const rev = out('git rev-parse --short HEAD')

run('npm run build')
writeFileSync('dist/.nojekyll', '') // _ 로 시작하는 파일도 그대로 내보낸다

const opt = { cwd: 'dist' }
rmSync('dist/.git', { recursive: true, force: true }) // 지난 배포의 기록은 버리고 매번 새로 올린다
run('git init -q -b gh-pages', opt)
run('git add -A', opt)
run(`git -c core.autocrlf=false commit -q -m "deploy ${rev}"`, opt)
run(`git push -f "${remote}" gh-pages`, opt)
console.log('배포 완료 (gh-pages). GitHub Pages 반영까지 1~2분 걸릴 수 있습니다.')
