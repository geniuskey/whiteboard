# 화이트보드 — whiteboard.euiyun.com

회원가입 없이 홈에서 보드를 만들면 고유 링크가 생기고, 그 링크를 받은 사람만 닉네임을 정하고 들어와 같은 보드를 실시간(WebSocket)으로 함께 편집하는 공개 웹앱.
첫 대상은 **학교 조별 과제**(조원 3~6명이 보드 하나를 함께 쓰는 경우)다. 보드는 7일 뒤 만료되며, 편집자가 "7일 연장"을 누르면 그 시점부터 다시 7일로 늘어난다.
프런트엔드·협업 서버·보드 저장소 모두 Cloudflare(Workers Paid) 위에서 동작한다.

### 사용 흐름

1. **홈(`/`)** — 보드 이름(선택)과 내 닉네임을 입력하고 "보드 만들기". Turnstile 확인 후 보드가 만들어지고 바로 보드로 이동하며 초대 링크 창이 열린다.
   JSON 백업 파일로 시작할 수도 있다. 이 브라우저에서 만들거나 들어간 보드는 "최근 보드"에 남는다(IndexedDB. 알고 있는 만료 시각이 지난 보드는 다른 사람이 연장했을 수 있으므로 30일 동안 "만료되었을 수 있음"으로 남긴다).
2. **초대** — 상단 "초대" 버튼에서 초대 링크(편집)를 복사하거나 휴대폰 공유 시트로 보낸다. 보기 전용 링크(발표·선생님용)는 접힌 항목에 있다.
3. **입장(`/s/#<boardId>.<key>`)** — 링크를 연 사람은 보드 이름·현재 참여 인원·만료 시각을 보고 **닉네임을 입력해야** 들어간다.
   잘못되거나 만료된 링크는 이 화면에서 바로 안내한다(`GET /api/boards/:id/info`). 같은 탭에서 새로고침하면 닉네임 화면을 건너뛴다(sessionStorage).
   마지막 닉네임은 다음 입력의 기본값으로 쓴다(localStorage).
4. **함께 편집** — 상단에 보드 이름, 만료(휴대폰에서는 D-n, 누르면 "7일 연장하기"; "더 보기 → 만료 7일 연장"도 있음. 24시간 미만이 남으면 연장 배너), 참가자(누르면 닉네임 목록), 저장 상태. 원격 커서에 닉네임이 표시된다. 닉네임은 "더 보기 → 닉네임 바꾸기"로 바꾼다.

이전 버전(홈 = 이 브라우저에만 저장되는 개인 보드)에서 그린 그림이 브라우저에 남아 있으면 홈에 "이 브라우저에 남아 있는 그림"이 뜨고,
새 보드의 시작 내용으로 쓰거나 JSON으로 내보내거나 지울 수 있다. 이전 버전에서 만든 공유 보드는 "최근 보드"로 옮겨진다.

- 운영: https://whiteboard.euiyun.com (Worker `whiteboard`)
- 미리보기: https://whiteboard-preview.geniuskey.workers.dev (Worker `whiteboard-preview`, 저장소 분리)

---

## 1. 구조

```
브라우저 ──(정적 자산: Worker 실행 없음)──► Workers Static Assets  (/, /s/, /assets/*)
   │
   ├─ 최근 보드·닉네임: IndexedDB / localStorage (서버 호출 없음)
   │
   └─ 보드 만들기·입장 ─► Worker  /api/*, /ws/*  (assets.run_worker_first)
                   ├─ BudgetDO  "global" 1개 : 월간 예산·단계 제한·집계 (SQLite)
                   └─ BoardDO   보드당 1개  : 실시간 전파 + 저장 (SQLite, WebSocket Hibernation)
```

| 경로 | 처리 |
|---|---|
| `/`, `/s/`, `/assets/*`, `robots.txt`, `sitemap.xml` | 정적 자산. Worker 요청이 발생하지 않음 |
| `POST /api/boards` | 보드 생성 `{ title?, doc?, turnstileToken }` (Origin 확인 → IP 속도 제한 → 문서 검증 → **Turnstile 서버 검증** → 예산 승인 → BoardDO 초기화). 제목은 한 줄 텍스트 40자, 없으면 빈 문자열(화면에 "제목 없는 보드") |
| `GET /api/boards/:id/info` | 닉네임 화면용: 제목·역할(edit/view)·만료·현재 접속 인원 (Bearer 키). 보드 내용은 주지 않음. 예산 승인 없음(뒤따르는 접속이 승인됨), 협업 `off`일 때만 거부 |
| `GET /api/boards/:id` | 저장된 스냅샷 읽기 (Authorization: Bearer 키). 참여가 막혔을 때 읽기 전용 표시용 |
| `GET /api/status` | 생성/참여 가능 여부 (현재 화면에서는 호출하지 않음. 생성 실패 시 응답 메시지로 안내) |
| `GET /ws/:id` | WebSocket. 키는 서브프로토콜 `k.<key>`로 전달 |
| `/api/admin/*` | 운영자 API (Bearer `ADMIN_TOKEN`) |

### 소스

| 파일 | 역할 |
|---|---|
| `src/shared/doc.ts` | 문서 형식(v1), 객체 검증, **결정적 적용 규칙** (서버·클라이언트 공용) |
| `src/shared/protocol.ts` | WebSocket 메시지, 종료 코드, 링크/보드 ID 형식 |
| `src/worker/index.ts` | 라우팅, Turnstile, 속도 제한, 링크 키 검증, 예산 승인 |
| `src/worker/board.ts` | BoardDO: 순서 부여, 중복 제거, SQLite 저장, 로그 정리, 만료 알람, 사용량 배치 보고 |
| `src/worker/budget.ts` | BudgetDO: 월간 예산, 단계별 제한, 운영자 설정, 집계 |
| `src/client/editor.ts` | 캔버스 편집기 (펜·지우개·선택/이동/삭제·선·사각형·원·텍스트·색·굵기·확대/축소·이동, 마우스·터치·핀치) |
| `src/client/store.ts` | confirmed + pending 상태, 본인 변경만 실행 취소 |
| `src/client/sync.ts` | WebSocket 클라이언트: 재연결(지수 백오프+지터), 재전송, 상태 표시 |
| `src/client/main.ts` | 라우팅: `/` → 홈, `/s/` → 보드 |
| `src/client/home.ts` | 홈: 보드 만들기(제목·닉네임·Turnstile·JSON 시작), 최근 보드, 이전 개인 보드 안내 |
| `src/client/boardPage.ts` | 보드: 닉네임 화면, 실시간 보드, 참가자 목록, 초대 대화상자, 닉네임 변경, 내보내기, 배너 |
| `src/client/shell.ts` | 보드 화면 틀: 상단 바, 도구 모음, 확대 바, 메뉴·팝오버 |
| `src/client/recent.ts` | 최근 보드(IndexedDB), 닉네임(localStorage), 탭별 입장 기록(sessionStorage) |

### 편집 라이브러리를 쓰지 않은 이유

tldraw는 운영 배포에 라이선스 키가 필요하고, Excalidraw(MIT)는 번들이 크며 자체 협업 모델(요소 전체 버전 비교)이라
"서버 순서 + 작업 ID 재전송 + 진행 중 획 미리보기" 프로토콜에 맞추기 어렵다. 범위(벡터 드로잉+텍스트)가 작아 직접 구현했다.
번들은 JS 약 69 KB(gzip 24 KB). 의존성은 아이콘(lucide, ISC)뿐이다.

---

## 2. 동기화와 저장 규칙

- **문서 형식**: `{ format: "whiteboard", version: 1, objects: [...] }`. 보드 생성 시 시작 내용과 JSON 백업이 같은 형식.
- **보드 메타**: BoardDO `meta.board = { boardId, title, createdAt, expiresAt }`. 제목은 생성 시 정해지고 `welcome`·스냅샷·info에 실린다(제목 도입 전 보드는 `title` 없음 → 빈 문자열).
- **닉네임**: `hello.name`/`name` 메시지. 서버가 제어 문자 제거·공백 정리·24자 자르기를 하고 빈 값이면 "익명". 닉네임 중복은 허용한다(계정 개념 없음).
  객체는 `stroke | line | rect | ellipse | text`, 모두 안정적인 `id`와 `z`를 가진다. 검증은 키 집합까지 엄격하게 한다.
- **작업(op)** = `{ opId, changes: [add | upd | del] }`. 사용자 동작 하나가 op 하나.
- 서버(BoardDO)가 op마다 보드 내 순번 `seq`를 부여하고 **한 트랜잭션으로 SQLite에 기록한 뒤** ack/전파한다
  (DO output gate가 저장 확정 전 전송을 막으므로 ack = 서버 저장 완료).
- **충돌 규칙** (`applyChange`, 서버·클라이언트 동일 코드):
  - 서로 다른 객체 동시 편집 → 모두 유지
  - 같은 객체 동시 수정 → 서버 순서대로 **속성별 마지막 쓰기 우선**
  - 삭제 후 도착한 수정 → 무시 (삭제 우선)
  - 이미 있는 id의 add → 무시 (먼저 도착한 add 우선, 재전송 무해)
  - 타입에 맞지 않는 수정 → 무시
- **중복 제거**: `ops.op_id` UNIQUE. 같은 opId 재전송은 원래 seq로 ack만 돌려준다.
- **재접속**: 클라이언트가 `lastSeq`를 보내면 로그에 남아 있는 범위는 누락 op만, 아니면 전체 스냅샷을 받는다. 미확정 op는 같은 opId로 재전송한다.
  미확정 op는 IndexedDB(`pending:<boardId>`)에도 저장돼 새로고침 후에도 재전송된다.
- **진행 중 획**: 그리는 사람 화면에는 즉시, 원격에는 100 ms 묶음(`draft`)으로 전송. 저장하지 않는다. 확정 op가 오면 미리보기를 대체한다.
  커서는 움직일 때만 120 ms 간격으로 보낸다. 커서·접속 상태는 저장하지 않는다.
- **저장량 상한**: 객체 합계 2 MB(`BOARD_MAX_BYTES`), 5,000개. op 로그는 최근 1,000개·1.5 MB까지만 유지(객체 테이블이 스냅샷).
- **실행 취소**: 본인이 만든 변경만 되돌린다(역연산 op를 새로 보냄).
- 사용자 텍스트는 canvas `fillText`와 `textContent`로만 렌더링한다(HTML로 해석하지 않음).

검증: `test/convergence.test.ts`가 3개 클라이언트·무작위 지연·연결 끊김·재전송·실행 취소를 6개 시드로 돌려 모든 클라이언트가 서버 상태로 수렴하는지 확인한다.

---

## 3. 만료·연장과 링크 권한

- 서버가 `expiresAt = createdAt + 7일`을 정한다. 보드 ID에는 **처음** 만료 시각이 들어 있다:
  `boardId = "1" + base36(처음 expiresAt) + 무작위 22자(132비트)`. 연장할 수 있으므로 이 값은 참고용이며, **링크를 이 값으로 거부하지 않는다.**
- **연장**: 편집 링크로 들어온 참가자가 WebSocket `{t:"extend"}`를 보내면 BoardDO가 `meta.board.expiresAt = 지금 + TTL(7일)`로 바꾸고(1초 안의 반복은 저장하지 않음),
  열린 연결의 attachment 만료 시각도 고친 뒤 모두에게 `{t:"expiry", expiresAt, by}`를 보낸다. 보기 링크는 `err forbidden`.
  알람은 예전 만료 시각에 한 번 깨어나 사용량을 보고하고 새 만료 시각으로 다시 걸린다. 연장 횟수 제한은 없다(누군가 7일 안에 누르면 계속 유지).
  자주 연장되는 보드는 저장소를 계속 차지하므로 `GET /api/admin/usage`의 저장량을 지켜본다.
- 링크: `https://whiteboard.euiyun.com/s/#<boardId>.<key>`. 키는 `HMAC-SHA256(LINK_SECRET, "edit:"|"view:" + boardId)`의 앞 32자.
  - 보기 키와 편집 키는 서로 유도할 수 없다. 편집자에게만 서버가 보기 키를 알려준다.
  - 키는 URL **프래그먼트**에 있어 서버 로그·리퍼러로 전송되지 않는다. WebSocket에서는 서브프로토콜 헤더로, 스냅샷 API에서는 Authorization 헤더로 보낸다.
  - Worker의 invocation log를 끔(`observability.logs.invocation_logs=false`). 코드도 키·보드 내용을 로그에 남기지 않는다.
- 만료 확인: BoardDO가 저장된 만료 시각으로 접속 시·연결 후 모든 메시지마다 확인한다. 알람 실행 여부와 무관하게 만료 후 접근이 차단된다.
  Worker는 ID 형식과 링크 키만 확인한다. 키가 맞는데 보드 데이터가 없으면 "만료 후 정리됨"으로 본다(HTTP 410, WebSocket 4410). 그래서 만료된 링크도 BoardDO 요청 1회가 생긴다.
- 만료 알람: 열린 연결을 `4410`으로 닫고 사용량을 마지막으로 보고한 뒤 `deleteAll()`. 테이블은 `init()`에서만 만들므로 정리된 객체는 다시 깨어나도 비어 있다. 반복 실행해도 안전하다.
- 고객 안내 문구: **"보드는 7일 뒤 만료되고 서버에서 자동으로 정리됩니다. 보드 안에서 언제든 '7일 연장'을 누르면 그때부터 다시 7일로 늘어납니다."**
  SQLite 시점 복구(PITR, 최대 30일) 사본까지 만료 즉시 완전히 지워진다고는 약속하지 않는다.
- `/s/`는 `noindex, nofollow`, `Referrer-Policy: no-referrer` (메타 태그 + `_headers`).
- **`LINK_SECRET`을 바꾸면 기존 공유 링크가 모두 무효가 된다.**

---

## 4. 비용 제어 (월 $5 포함량 안)

### 앱이 집행하는 한도

| 항목 | 값 (운영) | 설정 |
|---|---|---|
| 월간 협업 예산 (추정 DO 요청) | 300,000 | `BUDGET_MONTHLY_DO_REQUESTS` 또는 admin API `monthlyDoRequests` |
| 신규 공유 생성 중지 | 예산의 60% | `createStopAt` |
| 신규 협업 접속 중지 | 80% | `joinStopAt` |
| 기존 세션 신규 편집 중지 | 95% (진행 중 op는 15초 유예) | `editStopAt` |
| 협업 종료 (연결 닫힘) | 100% | — |
| 공유 보드 총 저장량 | 1 GB 초과 시 생성 중지 | `maxStorageBytes` |
| 보드당 동시 연결 | 40 | `MAX_CONNECTIONS_PER_BOARD` |
| 연결당 메시지 빈도 | 초당 25, 버스트 60 (초과분 버림, 300회 초과 시 종료) | `MSG_RATE_PER_SEC`, `MSG_BURST` |
| 메시지 크기 | 256 KB | 코드 |
| 보드 크기 | 2 MB / 5,000 객체 | `BOARD_MAX_BYTES` |
| 보드당 월 메시지 | 200,000 (넘으면 그 보드만 편집 중지) | `BOARD_PERIOD_MSG_CAP` |
| IP당 공유 생성 | 30/분 | `ratelimits` CREATE_RL |
| IP당 WebSocket·스냅샷 | 300/분 | `ratelimits` CONNECT_RL |

- 생성과 접속은 BudgetDO 한 곳에서 승인하므로 동시 요청이 몰려도 설정 용량을 넘겨 승인하지 않는다(통합 테스트로 확인).
- 이미 접속한 사람이 네트워크 문제로 재접속할 때는 서버가 발급한 3시간짜리 재접속 티켓으로 "신규 접속 중지" 단계에서도 돌아올 수 있다.
- 추정 DO 요청 = 생성 3 + 접속 3(닉네임 화면의 info 조회 포함) + 재접속 2 + 스냅샷 2 + 상태 조회 1 + 보드 사용량 보고 2 + 수신 WebSocket 메시지 ÷ 20. ping은 런타임 auto-response로 처리하고 연결 시간으로 추정한다.
- 보드 DO는 메시지 수를 WebSocket attachment에 모았다가 **활동 중 최대 1분에 한 번** BudgetDO에 보고한다(메시지마다 원격 요청·SQLite 쓰기 없음).
  그래서 운영자가 `off`로 바꾸면 열린 보드에는 다음 보고 시점(최대 약 1분)에 반영된다.
- 홈 화면 표시와 PNG/JSON 내보내기는 서버를 쓰지 않는다. 홈에서는 Turnstile 위젯만 미리 띄워 둔다(Worker 요청 없음).

### 계정 사용량 (출시 전 확인, 2026-12-01 ~ 12-10, 계정 전체)

| 항목 | 사용량 | Workers Paid 포함량 |
|---|---|---|
| Workers 요청 | 429,896 (irasutoya-ko 363k, brag 34k, …) | 10,000,000/월 |
| DO 요청 | 30,847 (이 중 `__unknown__` 20,240은 오늘 화이트보드 테스트로 추정) | 1,000,000/월 |
| DO 활성 시간 | 약 640초 (≈ 80 GB-s) | 400,000 GB-s/월 |
| DO SQLite 저장 | 약 2.5 MB | 5 GB-월 |

다른 서비스의 DO 요청은 월 3~4만 수준이므로 화이트보드에 30만을 배정해도 계정 포함량(100만)에 여유가 크다. 필요하면 admin API로 올린다.

### 실측 기준 수용량 (미리보기, 아래 5절)

- 참가자 1명·1시간 ≈ **870~920 추정 DO 요청** (커서 5회/초 + 4~8초마다 1초 획).
- 4인 30분 세션 ≈ 1,800 → 예산 30만 기준 생성 중지(60%)까지 약 **100세션**.
- 28명 30분 수업 ≈ 12,200 → 생성 중지까지 약 **14수업**.
- DO 활성 시간은 세션 길이만큼만 과금(Hibernation)되어 요청 수가 먼저 한도에 닿는다.

### 익명 서비스 보호

- 보드 생성에만 Turnstile(위젯 `whiteboard`, managed 모드, action `share`, 도메인 `whiteboard.euiyun.com`, `whiteboard-preview.geniuskey.workers.dev`) 서버 검증. 입장에는 없음(링크 키가 권한).
- 생성·접속에 IP 속도 제한(학교·회사 공용 IP를 고려해 넉넉하게). 연결 후 메시지는 앱에서 크기·빈도 검증.
- `Origin` 확인(교차 사이트 WebSocket 차단), CSP, `X-Content-Type-Options`, `frame-ancestors 'none'`.
- 브라우저 재연결: 1초→30초 지수 백오프 + 지터. 만료(4410)·권한(4403)·한도(4429)는 자동 재시도하지 않는다.

---

## 5. 테스트 결과

| 테스트 | 위치 | 로컬(wrangler dev) | 미리보기(Cloudflare) | 운영 |
|---|---|---|---|---|
| 단위·수렴 (19) | `test/*.test.ts` | ✅ | — | — |
| 통합: 생성(제목 정리·40자)·info(제목/역할/인원, 키 검사, 내용 미포함)·닉네임 정리·권한·실시간·수렴·재접속 중복 제거·증분 따라잡기·크기/빈도 제한·단계별 제한·동시 생성 상한·admin (17) | `test/integration/collab.test.ts` | ✅ 2026-12-11 | 이전 버전(14개)만 ✅ | — |
| 만료: 단축 TTL에서 열린 연결 종료·재접속 차단·스냅샷 410·저장소 정리, 보드 정원, 연장한 보드는 ID의 만료 시각이 지나도 열리고 새 시각에 만료 | `test/integration/expiry.test.ts` | ✅ (TTL 25초) | ✅ (임시 Worker, TTL 30초, 테스트 후 삭제) | — |
| 브라우저 E2E 24단계: 홈에서 API 호출 없음, 닉네임 필수, 제목 있는 보드 생성 → 초대 링크, 도구(펜·도형·텍스트·색·굵기·선택·지우개·실행 취소·확대/이동), 새로고침 시 닉네임 화면 생략, 다른 브라우저의 닉네임 입장, 실시간 편집, 참가자 닉네임 목록·커서, 닉네임 변경 전파, 휴대폰 입장·터치·핀치·상단 바 배치, 보기 전용 링크, PNG/JSON 내보내기, 최근 보드(만든/참여), JSON으로 새 보드 시작, 이전 개인 보드 안내, 전원 퇴장 후 복원, 잘못된 키·형식·만료 링크 | `test/e2e/ui.mjs` | ✅ 24/24 (2026-12-11) | 이전 버전(17단계)만 ✅ | — |
| 운영 스모크: 정적 자산, `/api/status`, robots/sitemap, `/s/` noindex·no-referrer, 가짜 Turnstile 토큰 거부, WebSocket 거부 코드(잘못된 키 4403, 외부 Origin 4403, 만료 4410), admin 401 | 수동 curl/node | — | — | ✅ |

### 부하 측정 (미리보기, 2026-12-11 KST, 한국에서 접속, 엣지 HKG)

| | 4인 | 28인 |
|---|---|---|
| 시간 | 183초 | 124초 |
| 클라이언트 송신 메시지 | 3,332 (1인 4.55/초) | 15,362 (1인 4.43/초) |
| 서버 집계 메시지 | 3,348 | 15,446 |
| 수신(팬아웃) 메시지 | 10,117 | 414,975 |
| 확정 op | 123 | 551 |
| op 전달 지연 p50 / p95 / 최대 | 125 / 135 / 140 ms | 124 / 138 / 267 ms |
| 진행 중 획 전달 p50 / p95 | 83 / 91 ms | 89 / 131 ms |
| 저장 완료(ack) p50 / p95 | 130 / 135 ms | 129 / 139 ms |
| 전원 접속 완료 | 0.7초 | 1.4초 |
| 비정상 종료·재접속 | 0 | 0 |
| 최종 상태 일치 | ✅ | ✅ |
| 보드 SQLite 크기 | 254 KB (객체 102) | 1.0 MB (객체 465) |
| 추정 DO 요청 | 186 | 837 |

원본: `test/load/results/`. 28명 동시 편집은 **측정 목표이며 출시 보장이 아니다.** 측정은 한 대의 PC에서 28개 연결을 만든 것이라 실제 기기·네트워크 다양성은 반영하지 않는다.
측정 후 운영 한도는 보드당 연결 40, 연결당 25/초로 두었다(28명 + 여유).

### 운영에서 아직 검증이 필요한 항목

1. **실제 브라우저에서 보드 만들기 1회** — 운영 Turnstile은 자동화 브라우저에 체크박스 확인을 요구해 자동 테스트로 통과시키지 않았다.
   사람이 `https://whiteboard.euiyun.com`에서 보드 만들기 → 초대 링크 → 다른 기기에서 닉네임 입력 후 입장을 한 번 해 보면 된다. `HEADED=1 pnpm smoke:prod`도 같은 흐름이다(운영에 보드 1개를 만든다).
2. **실제 휴대폰(iOS Safari, Android Chrome)** 터치·핀치·가상 키보드 텍스트 입력. E2E는 Chromium 모바일 에뮬레이션으로만 확인했다.
3. **4인 30분 연속 세션**과 **실제 28명 수업**의 지연·재접속(측정은 3분/2분).
4. **앱 집계와 Cloudflare 청구 비교** — 1~2주 운영 후 `GET /api/admin/usage`의 `estDoRequests`와 대시보드 DO 요청 수를 비교해 계수를 조정.
5. Search Console / Naver Search Advisor에 `https://whiteboard.euiyun.com/sitemap.xml` 제출.
6. `euiyun.com` 존의 JavaScript 감지(Bot Fight Mode)가 HTML에 인라인 스크립트를 넣는데, 이 앱의 CSP(`script-src 'self' challenges.cloudflare.com`)가 이를 차단한다.
   앱·Turnstile 동작에는 영향이 없고 콘솔 경고만 남는다. 경고를 없애려면 이 호스트에서 JS 감지를 끄거나 CSP에 `'unsafe-inline'`을 추가해야 한다(권장하지 않음).

---

## 6. 실행·빌드·배포

```bash
pnpm install
cp .dev.vars.example .dev.vars     # LINK_SECRET(32자+), Turnstile 테스트 비밀값, ADMIN_TOKEN

pnpm dev            # 빌드 후 wrangler dev --env dev → http://localhost:8787 (로컬 저장소 .wrangler/)
pnpm test           # 단위·수렴 테스트
pnpm typecheck

# 통합 테스트: 로컬 Worker 두 개 (일반 + 단축 TTL)
pnpm vite build --mode development
pnpm wrangler dev --env dev --port 8791 --ip 127.0.0.1 &
pnpm wrangler dev --env dev --port 8792 --ip 127.0.0.1 --persist-to .wrangler/state-short \
  --var SHARE_TTL_SECONDS:25 --var MAX_CONNECTIONS_PER_BOARD:3 &
pnpm test:integration
WB_BASE_URL=http://127.0.0.1:8791 pnpm test:e2e

pnpm deploy:preview # 미리보기 (whiteboard-preview.geniuskey.workers.dev)
pnpm deploy         # 운영 (whiteboard.euiyun.com)
```

- 로컬 `dev`, 미리보기 `preview`, 운영(최상위)은 **각각 다른 Worker**라 Durable Object 저장소가 분리된다.
- `.env.production`·`.env.preview`에는 공개값인 Turnstile site key만 있다.
- 미리보기에서 E2E/통합/부하 테스트를 돌리려면 공유 생성이 자동으로 통과하도록 Turnstile **테스트 키**로 잠시 배포한다:
  ```bash
  VITE_TURNSTILE_SITE_KEY=1x00000000000000000000AA pnpm vite build --mode preview
  echo '{"TURNSTILE_SECRET":"1x0000000000000000000000000000000AA"}' > /tmp/ts.json
  pnpm wrangler deploy --env preview --secrets-file /tmp/ts.json
  # 테스트 후 원래대로: 실제 비밀값으로 되돌리고 pnpm deploy:preview
  pnpm wrangler secret put TURNSTILE_SECRET --env preview
  ```

### 바인딩과 마이그레이션 (`wrangler.jsonc`)

| 바인딩 | 종류 | 비고 |
|---|---|---|
| `ASSETS` | Static Assets (`dist/`) | `run_worker_first: ["/api/*", "/ws/*"]`, `not_found_handling: "404-page"` |
| `BOARD` | Durable Object `BoardDO` | SQLite, 보드당 1개 (`idFromName(boardId)`) |
| `BUDGET` | Durable Object `BudgetDO` | SQLite, `idFromName("global")` 1개 |
| `CREATE_RL`, `CONNECT_RL` | Rate Limiting | namespace 72401/72402(운영), 72411/72412(미리보기), 72421/72422(로컬) |

마이그레이션: `v1` — `new_sqlite_classes: ["BoardDO", "BudgetDO"]`. 클래스 이름을 바꾸거나 지울 때는 새 태그로 `renamed_classes`/`deleted_classes`를 추가한다.

### 비밀값

| 이름 | 용도 |
|---|---|
| `LINK_SECRET` | 링크 키 HMAC (48바이트 무작위). **바꾸면 기존 링크 전부 무효** |
| `TURNSTILE_SECRET` | Turnstile 서버 검증 |
| `ADMIN_TOKEN` | 운영자 API |

운영·미리보기 값은 처음 배포할 때 `--secrets-file`로 올렸고, 사본은 이 폴더의 `secrets.local.txt`(git 제외, 권한 600)에 있다. 이후 배포는 비밀값을 유지한다.
교체: `pnpm wrangler secret put ADMIN_TOKEN` (미리보기는 `--env preview`).

### 도메인

`routes: [{ pattern: "whiteboard.euiyun.com", custom_domain: true }]`로 `pnpm deploy` 때 Workers Custom Domain과 DNS 레코드가 자동 생성됐다
(대시보드: Workers & Pages → whiteboard → Settings → Domains & Routes). `euiyun.com`의 와일드카드 레코드보다 이 레코드가 우선한다.

---

## 7. 운영

### 사용량 확인

```bash
ADMIN=<secrets.local.txt의 production ADMIN_TOKEN>
curl -s -H "Authorization: Bearer $ADMIN" https://whiteboard.euiyun.com/api/admin/usage | jq
```

반환: 현재 단계(`level` 0~4), 설정, 이번 청구 기간 집계(`creates`, `createRejects`, `joins`, `rejoins`, `joinRejects`, `reads`, `msgs`, `bytesIn`, `expiredBoards`, `estDoRequests`, `estWorkerRequests`), 공유 보드 총 저장량, 최근 6개 기간 기록.
보드 하나의 상태(내용 없이 개수만): `GET /api/admin/boards/<boardId>`.

Cloudflare 쪽 실제 값: 대시보드 → Workers & Pages → `whiteboard` → Metrics / Durable Objects 탭, 계정 → Billing → Billable Usage.
Cloudflare 사용량 알림(Notifications → Usage-based billing)은 계정 전체의 보조 수단으로만 쓴다.

### 협업 정지·재개

```bash
# 즉시 (재배포 없음). mode: on | no-create | no-join | read-only | off
curl -s -X POST -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" \
  -d '{"mode":"no-create"}' https://whiteboard.euiyun.com/api/admin/config

# 예산·임계값 조정
curl -s -X POST -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" \
  -d '{"monthlyDoRequests":400000,"createStopAt":0.6,"joinStopAt":0.8,"editStopAt":0.95}' \
  https://whiteboard.euiyun.com/api/admin/config

# 운영자 설정 모두 해제(기본값으로)
curl -s -X POST -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" \
  -d '{"clear":true}' https://whiteboard.euiyun.com/api/admin/config
```

| mode | 효과 |
|---|---|
| `no-create` | 새 보드 생성 중지 |
| `no-join` | + 새 협업 접속 중지 (최근 참가자 재접속은 허용) |
| `read-only` | + 열린 세션의 새 편집 중지 (보기·커서 없음·내보내기 가능) |
| `off` | 협업 연결 종료, 스냅샷 읽기도 중지 |

- 새 생성·접속에는 즉시 반영되고, 이미 열린 보드에는 다음 사용량 보고 때(활동 중 최대 약 1분) 반영된다.
- 대안: `wrangler.jsonc`의 `vars.COLLAB_MODE`를 바꾸고 `pnpm deploy` (배포 변수는 운영자 설정보다 엄격한 쪽만 적용된다).
- 홈 화면과 열린 보드의 PNG/JSON 내보내기는 어떤 모드에서도 동작한다.
- 화면 표시: 생성 중지 시 홈의 만들기 버튼 아래에 서버 메시지, 참여 중지 시 저장된 내용을 읽기 전용으로 표시, 편집 중지·연결 종료 시 이유와 저장 상태(저장 안 된 변경 수)를 배너로 보여 주고 "PNG 내보내기"·"JSON 내보내기"를 제공한다.

---

## 8. 검색·링크 미리보기 (SEO)

- 색인 대상은 홈(`/`) 한 페이지. `/s/`는 `noindex` + `no-referrer`, 사이트맵에 넣지 않는다. `robots.txt`는 `Sitemap:` 한 줄.
- 홈의 소개·사용 단계·자주 묻는 질문은 `index.html`의 **정적 HTML**이다(JavaScript를 실행하지 않는 수집기·미리보기용). 앱은 `#home-col`에 만들기 양식과 최근 보드만 넣는다.
- 메타: title/description(“무료 온라인 화이트보드”, “조별 과제”, “회원가입 없이”), canonical, Open Graph(`og.png` 1200×630, `ko_KR`), `twitter:card`, JSON-LD `WebApplication`.
- 초대 링크(`/s/#…`)를 단톡방에 붙이면 `s/index.html`의 Open Graph(“화이트보드에 초대받았습니다”)가 보인다. 보드 이름은 프래그먼트에 없고 서버로도 가지 않으므로 미리보기에 넣을 수 없다.
- 아이콘: `favicon.ico`(32×32), `favicon.svg`, `apple-touch-icon.png`(180×180). `og.png`·아이콘은 브랜드를 바꾸면 다시 만든다.
- 남은 일: Google Search Console·Naver Search Advisor 소유 확인(확인용 메타 태그나 HTML 파일이 필요) 후 `https://whiteboard.euiyun.com/sitemap.xml` 제출.
