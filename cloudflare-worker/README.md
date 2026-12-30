# DV REVI — Cloudflare Worker (무료) 설치 가이드

Cloudflare Workers **무료 플랜(일 100,000회 호출 · 신용카드 불필요)**으로
대시보드 안에서 클릭 한 번으로 네이버 검색광고 **전체 계정 발견(`discover`)** 및 **성과·비즈머니 수집(`sync`)**을 바로 실행할 수 있습니다.

## 2분 설치 방법 (웹 브라우저만으로 완료)
1. **GitHub Fine-grained 토큰 발급**
   - GitHub → `Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token`
   - Repository access: **Only select repositories → `revisince99/dv_revi`**
   - Repository permissions: **Actions → Read and write** (다른 권한 불필요)
   - 생성된 토큰(`github_pat_...`) 복사
2. **Cloudflare Worker 생성**
   - [dash.cloudflare.com](https://dash.cloudflare.com) 로그인 → 좌측 메뉴 **Workers & Pages → Create → Create Worker**
   - 이름 예: `dv-revi-sync` → **Deploy** 클릭 후 **Edit code**
   - `worker.js` 내용을 전체 붙여넣고 **Deploy** 클릭
3. **Secret 2개 등록**
   - Worker 페이지 → **Settings → Variables and Secrets → Add**
   - `GITHUB_TOKEN` (Type: **Secret**): 1번에서 발급한 `github_pat_...`
   - `TRIGGER_KEY` (Type: **Secret**): 본인이 정한 비밀번호 (예: `revi-sync-2026`)
4. **대시보드에 주소 등록**
   - 생성된 Worker URL (`https://dv-revi-sync.<계정>.workers.dev`)과 `TRIGGER_KEY`를
     DV REVI 대시보드 상단 **데이터 메뉴 → 연동 · 동기화 설정**에 입력하면 끝!
