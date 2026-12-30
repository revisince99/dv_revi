# DV REVI · 업체별 네이버 검색광고 성과 대시보드

Google 스프레드시트의 **업체별 탭** 데이터를 조회해 전체 업체 비교, 업체별 상세(캠페인·광고그룹), **매일 아침 이슈 브리핑 알림**, **공유 캘린더**를 제공하는 웹·데스크톱(Windows 트레이 상주) 대시보드입니다.

## 연동된 Google 스프레드시트
- [DV REVI - 업체별 네이버 검색광고 성과 DB](https://docs.google.com/spreadsheets/d/1-U3s2YgSANLccnyXG3TcVxRcgcXJEH60iTACPy6-VuI/edit)
- 탭 구성
  - `_설정`: 업체명, 시트탭명, 목표ROAS(%), 일예산(원), 담당자, 상태, 알림활성, 메모
  - `_캘린더`: 대시보드 캘린더 양방향 동기화
  - `_알림로그`: 아침 이슈 브리핑 발송/감지 이력
  - `샘플업체A`, `샘플업체B`: 업체별 네이버 검색광고 일별 데이터 예시 탭 (복제하여 업체 추가)
  - `사용안내`: 운영 가이드

## 구조
```
dv_revi/
├── index.html                        # 단일 파일 대시보드 (GitHub Pages 배포용)
├── apps-script/
│   └── Code.gs                       # Google Apps Script 백엔드 (시트 조회·캘린더·아침 트리거)
├── desktop-app/                      # Electron Windows 트레이 상주 알림 앱
│   ├── main.js
│   ├── preload.js
│   ├── popup.html
│   ├── package.json
│   └── assets/ (icon.png, icon.ico)
└── .github/workflows/
    └── build-windows.yml             # Windows .exe 자동 빌드 및 GitHub Release 게시
```

## 연결 및 배포 방법
1. **Apps Script 웹 앱 배포**
   - 스프레드시트 상단 메뉴 **[확장 프로그램] → [Apps Script]** 열기
   - `apps-script/Code.gs` 내용을 붙여넣고 저장
   - **[배포] → [새 배포] → 웹 앱** 선택 (실행 사용자: 나, 액세스 권한: 모든 사용자)
   - 생성된 `.../exec` URL을 대시보드 우측 상단 **[연동 · 설정]**에 입력 후 저장
2. **매일 아침 자동 알림 (선택: 이메일 / 웹훅)**
   - Apps Script 좌측 **[트리거]**에서 `sendMorningBriefingTrigger`를 매일 오전 8~9시 시간 기반 트리거로 등록
   - 스크립트 속성에 `ALERT_EMAIL`(이메일) 또는 `ALERT_WEBHOOK_URL`(Slack/Dooray/Discord 등)을 설정하면 자동 발송됩니다.
3. **GitHub Pages 배포**
   - 저장소 Settings → Pages → Source: `Deploy from a branch` (`main` / `/ (root)`) 선택
   - 배포 주소: `https://revisince99.github.io/dv_revi/`
4. **Windows 데스크톱 앱 (.exe)**
   - `main` 브랜치에 `desktop-app/` 변경이 반영되거나 GitHub Actions에서 `Build DV REVI Windows App (.exe)` 워크플로를 수동 실행하면 `DV-REVI-Setup.exe` / `DV-REVI-Portable.exe`가 Releases(`desktop-latest`)에 자동 업로드됩니다.
5. **매일 아침 네이버 검색광고 데이터 자동 최신화 (30~40개 업체 일괄 수집)**
   - [sync-naver-ads.yml](.github/workflows/sync-naver-ads.yml)이 매일 오전 **07:30 KST**(22:30 UTC)에 [sync_naver_ads.py](scripts/sync_naver_ads.py)를 실행해 최근 3일치(전환 소급 반영) 데이터를 각 업체 탭에 자동 `upsert` 합니다.
   - **시트 설정 (`_설정` 탭)**:
     - I열 `CUSTOMER_ID`에 광고주 숫자 ID 입력
     - J열 `자동수집`을 `TRUE`로 설정한 업체만 수집 (수집할 30~40개 업체만 시트에서 관리, 저장소에 노출되지 않음)
     - 아직 탭이 없는 업체도 자동으로 새 탭이 생성됩니다.
   - **GitHub Secrets 등록** (`Settings → Secrets and variables → Actions`):
     - `NAVER_API_KEY`: 운영/대행사 계정 액세스 라이선스
     - `NAVER_SECRET_KEY`: 운영/대행사 계정 비밀키
     - `GAS_WEBAPP_URL`: Apps Script 웹 앱 URL (`.../exec`)
     - `SYNC_SECRET` *(선택)*: Apps Script 스크립트 속성에 동일 값을 넣으면 외부 무단 적재를 차단합니다.
