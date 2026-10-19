# GHE HTML Viewer

GitHub Enterprise(GHE)에 올린 HTML 파일은 GHE에서 열면 소스 텍스트로만 보입니다.
이 서비스는 그 파일을 **웹페이지로 렌더링해서** 보여줍니다. 같은 폴더의 CSS·JS·이미지·JSON도 함께 불러오기 때문에 테스트 리포트, 커버리지 리포트, 차트, 문서 사이트를 그대로 볼 수 있습니다.

- Node.js 22 만 있으면 되고, 외부 npm 패키지는 하나도 쓰지 않습니다 (`npm install` 불필요).
- 보는 사람 본인의 GHE 권한으로 열립니다 (권한 없는 repo 는 안 보임).
- 사용자 HTML 은 샌드박스에서 실행되어, 악성 HTML 이 보는 사람 권한으로 다른 repo 를 읽어 가지 못합니다.

```
https://github.example.com/org/repo/blob/main/reports/index.html     ← GHE 에서는 텍스트로 보임
https://htmlview.example.com/org/repo/blob/main/reports/index.html   ← 호스트만 바꾸면 웹페이지로 보임
go/http/org/repo/blob/main/reports/index.html                        ← 사내 go 링크로도
```

---

## 해야 할 일 한눈에

| 순서 | 할 일 | 누가 | 자세히 |
|---|---|---|---|
| 0 | 내 PC 에서 먼저 해 보기 (선택) | 나 | [1단계](#1-내-pc-에서-먼저-해-보기) |
| 1 | 서버·도메인·HTTPS 인증서 준비 | 인프라·IT팀 | [2단계](#2-준비물) |
| 2 | GHE 에 GitHub App 등록 | GHE 관리자 또는 조직 Owner | [3단계](#3-github-app-등록) |
| 3 | 설정 파일(`.env`) 작성 | 나 | [4단계](#4-설정-파일-env) |
| 4 | 서버에서 실행 | 나 / 인프라팀 | [5단계](#5-서버에서-실행) |
| 5 | 동작 확인 | 나 | [6단계](#6-띄운-뒤-확인) |
| 6 | `go/http` 링크 등록 | go 링크 담당자 | [7단계](#7-go-링크-등록) |
| 7 | Edge IE 모드 사이트 목록에서 이 주소 빼기 | IT팀 | [2단계](#2-준비물) |
| 8 | 사용자에게 공지 | 나 | [8단계](#8-사용법-사용자에게-알릴-내용) |

---

## 1. 내 PC 에서 먼저 해 보기

### (1) 가짜 GHE 로 바로 보기

회사 GHE 없이도 동작을 볼 수 있습니다. 이 저장소를 받은 폴더에서:

```bash
npm run demo
```

- http://127.0.0.1:3000/demo/reports/blob/main/index.html — 차트·CSS·이미지가 있는 예시 리포트
- http://127.0.0.1:3000/demo/reports/blob/main/probe.html — 샌드박스 점검 페이지 (다른 repo 읽기 시도가 모두 막히는지 표로 보여줌)
- http://127.0.0.1:3000/demo/reports/tree/main/assets — 폴더 목록

### (2) 진짜 회사 GHE 로 보기 (내 토큰 사용)

배포 전에 실제 GHE 파일이 잘 보이는지 내 PC 에서 확인하는 방법입니다.

1. GHE 에서 내 토큰을 만듭니다: 프로필 → **Settings → Developer settings → Personal access tokens**
   - Fine-grained 토큰이면 **Contents: Read-only** 만, Classic 토큰이면 `repo` 스코프
2. 이 폴더에 `.env` 파일을 만들고 채웁니다.
   ```
   GHE_URL=https://github.회사.com
   PUBLIC_URL=http://localhost:8080
   GHE_TOKEN=발급받은_토큰
   HOST=127.0.0.1
   ```
3. 실행합니다.
   ```bash
   node --env-file=.env src/server.js
   ```
4. GHE 파일 주소의 호스트만 바꿔서 엽니다: `http://localhost:8080/org/repo/blob/main/파일.html`

> 이 방식은 **내 토큰으로 볼 수 있는 모든 repo 가 이 서버에 접속한 누구에게나 보입니다.** 그래서 `HOST=127.0.0.1` 로 내 PC 에서만 열리게 했습니다. 이 상태로 다른 사람에게 열어 주지 마세요. 사내 CA 오류가 나면 [사내 CA 인증서](#사내-ca-인증서)를 보세요.

---

## 2. 준비물

| 필요한 것 | 누구에게 | 비고 |
|---|---|---|
| 서비스를 띄울 서버 | 인프라팀 | Node.js **22 이상**이 깔린 리눅스 서버, Docker, Kubernetes 중 하나 |
| 도메인 + HTTPS 인증서 | 인프라·IT팀 | 예: `htmlview.회사.com`. 와일드카드 불필요. **https 필수** |
| 서버 → GHE HTTPS 접속 | 네트워크팀 | 방화벽 확인. GHE 인증서가 사내 CA 로 서명되어 있으면 CA 인증서 파일(루트+중간)도 받기 |
| GitHub App 등록 | GHE 관리자 또는 조직 Owner | [3단계](#3-github-app-등록) |
| `go/http` 링크 등록 | go 링크 담당자 | [7단계](#7-go-링크-등록) |
| Edge IE 모드 사이트 목록에서 이 주소 제외 | IT팀 | IE 엔진은 샌드박스를 무시해서, 보안상 IE 모드에서는 일부러 열리지 않게 해 둠 |

---

## 3. GitHub App 등록

### GitHub App (권장, 읽기 전용 권한)

GHE 관리자 또는 조직 Owner 가 진행합니다.

1. 조직(또는 Enterprise) → **Settings → Developer settings → GitHub Apps → New GitHub App**
2. 입력 값
   - **GitHub App name**: 예) `HTML Viewer`
   - **Homepage URL**: `https://htmlview.회사.com`
   - **Callback URL**: `https://htmlview.회사.com/_/oauth/callback` — 하나만, 정확히 이 값
   - **Webhook**: Active 체크 해제
   - **Repository permissions → Contents: Read-only** (Metadata 읽기는 자동으로 붙음)
   - "Expire user authorization tokens" 는 켜 둬도 됩니다 (8시간마다 GHE 로 다시 다녀오지만, GHE 에 로그인되어 있으면 화면 없이 자동)
3. 여러 조직에서 쓰려면 앱을 **인스턴스 안에서 public** 으로 만들거나 **Enterprise 소유**로 만들고, **쓸 조직마다 Install** (All repositories) 합니다.
4. **Client ID** 를 복사하고, **Generate a new client secret** 으로 Client secret 을 만들어 둡니다 → [4단계](#4-설정-파일-env)의 `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET`

> GitHub App 토큰은 **앱이 설치된 곳** ∩ **사용자가 읽을 수 있는 repo** 만 읽습니다. 앱이 설치되지 않은 조직의 repo 는 "저장소를 찾을 수 없습니다 … GitHub App 이 설치되지 않았을 수 있습니다" 로 나옵니다. 개인 repo 까지 보려면 사용자가 각자 설치해야 합니다.

### 다른 방식

- **OAuth App** (간단하지만 권한이 넓음): Settings → Developer settings → OAuth Apps → New OAuth App, Authorization callback URL 은 위와 같습니다. private repo 를 읽으려면 `repo` 스코프(**읽기+쓰기**, 사용자가 접근 가능한 모든 repo)가 필요해서 가능하면 GitHub App 을 쓰세요. GHE Cloud 에서는 조직의 "OAuth app access restrictions" 승인이 필요할 수 있습니다.
- **공용 토큰** (로그인 없음): 봇 계정의 토큰을 `GHE_TOKEN` 에 넣으면 로그인 없이 동작합니다. 사내망의 누구나 그 봇이 읽을 수 있는 모든 repo 를 보게 되므로 공개해도 되는 repo 에만 쓰세요.

> **콜백 URL 주의**: GHES 3.23 이하는 콜백 URL 의 하위 경로·하위 도메인도 `redirect_uri` 로 허용합니다. `htmlview.회사.com` 의 하위 도메인을 다른 팀이 쓰지 않도록 하고, GHES 3.24+ / GHE Cloud 에서는 앱 설정의 redirect URI wildcard matching 을 끄세요.

---

## 4. 설정 파일 (.env)

[.env.example](.env.example) 을 `.env` 로 복사해서 채웁니다. 최소로 필요한 값은 5개입니다.

```
GHE_URL=https://github.회사.com
PUBLIC_URL=https://htmlview.회사.com
SESSION_SECRET=아래_명령으로_만든_값
OAUTH_CLIENT_ID=GitHub_App_의_Client_ID
OAUTH_CLIENT_SECRET=GitHub_App_의_Client_secret
```

- `GHE_URL`: 브라우저에서 GHE 를 열 때의 주소. GHE Cloud 면 `https://github.com`, 데이터 레지던시면 `https://회사.ghe.com`
- `PUBLIC_URL`: 사용자가 이 서비스에 들어올 주소. 도메인만 (경로 불가)
- `SESSION_SECRET`: 32자 이상의 비밀 키. **비밀번호처럼 관리**하고, 서버를 여러 대 띄우면 모두 같은 값이어야 합니다.
  ```bash
  node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"
  ```

필요할 때만 추가하는 값:

| 상황 | 설정 |
|---|---|
| GHE 인증서가 사내 CA 로 서명됨 | `NODE_EXTRA_CA_CERTS=/경로/company-ca.crt` → [사내 CA 인증서](#사내-ca-인증서) |
| meta 태그 없이 EUC-KR 로 저장된 옛 HTML 이 깨짐 | `LEGACY_CHARSET=euc-kr` |
| PDF 를 내려받지 않고 바로 열고 싶음 | `PDF_INLINE=1` (PDF 가 샌드박스 없이 열리는 위험이 있음) |
| 안내 화면에 보일 go 링크 이름이 다름 | `GO_LINK=go/http` |
| GHE 에 닿으려면 프록시를 거쳐야 함 | Node 22.21+ 에서 `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY=…` |

나머지는 기본값으로 충분합니다. 전체 목록은 [설정 항목 전체](#설정-항목-전체).

### 사내 CA 인증서

먼저 필요한지 확인합니다 (주소는 회사 GHE 로):

```bash
node -e "fetch('https://github.회사.com').then(r=>console.log('OK', r.status)).catch(e=>console.log('ERR', e.cause?.code))"
```

- `OK 200` 이면 필요 없습니다.
- `ERR UNABLE_TO_VERIFY_LEAF_SIGNATURE` / `SELF_SIGNED_CERT_IN_CHAIN` 이면 IT팀에 **사내 CA 인증서(루트+중간)** 를 받으세요.

받은 파일(보통 `.crt` 또는 `.cer`)을 메모장으로 열어 봅니다.

- `-----BEGIN CERTIFICATE-----` 로 시작하는 글자가 보이면 (PEM) → 확장자와 상관없이 **그대로 사용**
- 알아볼 수 없는 깨진 글자면 (DER) → PEM 으로 변환
  ```powershell
  certutil -encode company-ca.cer company-ca.pem
  ```
  ```bash
  openssl x509 -inform der -in company-ca.cer -out company-ca.pem
  ```
- `.p7b` (인증서 묶음) → `openssl pkcs7 -print_certs -in company.p7b -out company-ca.pem`
- `.pfx` / `.p12` → 개인 키가 들어 있는 파일이라 **쓰면 안 됩니다.** "공개 CA 인증서만" 다시 요청하세요.
- 루트와 중간 인증서가 따로 있으면 메모장으로 한 파일에 이어 붙여도 됩니다 (`BEGIN`~`END` 블록 여러 개).

지정 방법: Docker `--env-file`, systemd `EnvironmentFile`, Kubernetes `env` 로는 적용되지만, **`node --env-file=.env` 로 넣으면 적용되지 않습니다** (Node 가 시작할 때만 읽음, 시작 로그에 경고가 나옴). Node 로 직접 띄울 때는 [5단계 A](#a-node-로-직접)처럼 명령 앞에 붙이세요. Node 22.15+ 에서 OS 인증서 저장소에 사내 CA 가 이미 설치되어 있다면 `node --use-system-ca …` 도 됩니다.

---

## 5. 서버에서 실행

넷 중 하나를 고릅니다.

### A. Node 로 직접

Node.js **22 이상**이 필요합니다. 리눅스 배포판 기본 패키지는 대개 더 오래된 버전이니 nodejs.org 나 NodeSource 에서 설치하세요.

```bash
node --env-file=.env src/server.js
```

사내 CA 가 필요하면:

```bash
NODE_EXTRA_CA_CERTS=/etc/ssl/company-ca.crt node --env-file=.env src/server.js
```

### B. Docker

```bash
docker build -t ghe-html-viewer .
```

```bash
docker run -d --name htmlview -p 8080:8080 --env-file .env --restart unless-stopped ghe-html-viewer
```

사내 CA 가 필요하면 `-v /etc/ssl/company-ca.crt:/ca.crt:ro -e NODE_EXTRA_CA_CERTS=/ca.crt` 를 추가합니다.

### C. Kubernetes

1. 위 Docker 이미지를 사내 레지스트리에 올립니다.
2. 비밀 값을 Secret 으로 만듭니다.
   ```bash
   kubectl create secret generic htmlview --from-literal=SESSION_SECRET="$(openssl rand -base64 48)" --from-literal=OAUTH_CLIENT_ID=... --from-literal=OAUTH_CLIENT_SECRET=...
   ```
3. [deploy/kubernetes.yaml](deploy/kubernetes.yaml) 에서 이미지 주소, 호스트 이름, TLS 시크릿 이름, `GHE_URL`, `PUBLIC_URL` 을 회사 값으로 바꾼 뒤 적용합니다.
   ```bash
   kubectl apply -f deploy/kubernetes.yaml
   ```

### D. systemd (VM 에 상시 실행)

[deploy/htmlview.service](deploy/htmlview.service) 맨 위 주석에 설치 순서가 있습니다.

### 앞단(Ingress, nginx, LB) 설정

- TLS 는 앞단에서 처리하고 이 서비스는 HTTP 8080 으로 받습니다. **브라우저에서 보이는 주소는 반드시 https**.
- **http → https 리다이렉트**를 켜고 `X-Forwarded-Proto` 헤더를 넘겨 줍니다.
- 앞단이나 보안 미들웨어가 `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy: same-origin`, `Cross-Origin-Embedder-Policy` 를 **전역으로 붙이지 않게** 하세요. 붙으면 페이지가 안 열리거나 CSS·이미지가 막힙니다.

### 운영 참고

- 메모리는 대략 `CACHE_MB + MAX_INFLIGHT_MB + 100MB` (기본값이면 약 600MB).
- 여러 대로 띄울 때는 모두 같은 `SESSION_SECRET` 을 쓰세요. 세션은 암호화된 쿠키라 별도 저장소가 필요 없습니다 (캐시는 인스턴스별 메모리).
- 헬스 체크: `GET /_/healthz`. 종료 신호(SIGTERM)를 받으면 진행 중인 요청을 최대 30초 기다렸다가 끝납니다.
- 로그: 접근 로그 + 문서를 열 때마다 감사 로그 `[열람] user=… repo=… ref=… sha=… path=…` (토큰·OAuth code 는 남기지 않음)
- 사용자가 `http://htmlview` 같은 짧은 이름으로 들어와도 로그인은 `PUBLIC_URL` 로 옮겨서 진행합니다 (짧은 이름을 쓰려면 앞단에 그 호스트 규칙도 필요).

---

## 6. 띄운 뒤 확인

1. `https://htmlview.회사.com/_/healthz` → `ok`
2. 시작 로그에 `[설정 오류]` / `[경고]` 가 없는지 확인. 로그에 찍힌 **OAuth 콜백 URL** 이 GitHub App 의 Callback URL 과 똑같아야 합니다.
3. GHE 의 HTML 파일 주소에서 호스트만 바꿔서 열기 → GHE 로그인 → 페이지가 렌더링되면 성공
4. 권한 없는 repo 주소를 열면 "저장소를 찾을 수 없습니다" 가 나와야 정상

---

## 7. go 링크 등록

목표: `go/http/org/repo/blob/main/a.html` → `https://htmlview.회사.com/org/repo/blob/main/a.html`

`go/http` → `https://htmlview.회사.com/` 로 등록하고 **뒤에 붙는 경로를 이어 붙이는 옵션**을 켭니다. go 링크 시스템마다 방식이 다릅니다.

| 시스템 | 등록 방법 |
|---|---|
| Tailscale golink | `go/http` → `https://htmlview.회사.com/` (끝의 `/` 포함). 뒤 경로와 쿼리가 자동으로 붙음. `{{PathEscape .Path}}` 는 쓰지 말 것 (`/` 가 `%2F` 로 바뀜) |
| GoLinks (golinks.io) | `https://htmlview.회사.com/{*}` — 여러 단계 경로가 넘어가는지 먼저 시험해 보세요 |
| Trotto | 기본 모드는 가변 경로 미지원. 관리자가 `keywords.resolution_mode: alternative` 로 바꾸면 `https://htmlview.회사.com/` (끝의 `/` 필수) |
| 경로를 넘기지 못하는 시스템 (kellegous/go 등) | `go/http` → `https://htmlview.회사.com` 로만 등록하고 첫 화면에 주소를 붙여넣어 쓰기. 쿼리를 넘긴다면 `go/http?url=<GHE 주소>` 도 동작 |

시스템을 모르겠으면 `go/http/org/repo/blob/main/README.md` 를 열어 보고 주소창이 htmlview 의 같은 경로로 바뀌는지 확인하면 됩니다. 경로를 넘기는 시스템이면 GHE 주소를 **통째로** 붙여도 됩니다: `go/http/https://github.회사.com/org/...` 또는 `go/http/github.회사.com/org/...`

> 파일 이름에 `#`, `?`, `%` 가 들어 있으면 go 링크 시스템이 경로를 해석하다 깨질 수 있습니다. 그때는 호스트만 바꾼 주소를 쓰세요.

자주 보는 리포트는 따로 등록하면 편합니다: `go/weekly-report` → `https://htmlview.회사.com/org/repo/blob/main/reports/weekly/index.html` (브랜치 주소이므로 다시 열 때마다 최신)

---

## 8. 사용법 (사용자에게 알릴 내용)

GHE 파일 주소가 `https://github.회사.com/org/repo/blob/main/reports/index.html` 이라면:

| 방법 | 예시 |
|---|---|
| 호스트만 바꾸기 | `https://htmlview.회사.com/org/repo/blob/main/reports/index.html` |
| go 링크 | `go/http/org/repo/blob/main/reports/index.html` |
| go 링크 + GHE 주소 통째로 | `go/http/https://github.회사.com/org/repo/blob/main/reports/index.html` |
| 첫 화면에 붙여넣기 | `go/http` 접속 → 주소 붙여넣기 → 열기 |
| 북마클릿 | 첫 화면의 **HTML로 보기** 버튼을 북마크바로 끌어 두고, GHE 에서 파일을 보다가 클릭 |

- 폴더 주소(`/tree/main/reports`)를 열면 `index.html` 을 보여주고, 없으면 파일 목록을 보여줍니다.
- 브랜치(`feature/login` 처럼 `/` 가 들어간 이름 포함), 태그, 커밋 SHA, Git LFS 파일, 한글 파일명 모두 됩니다.
- `/org/repo` 만 열면 기본 브랜치의 루트를 엽니다.

### 알아둘 제약

| 제약 | 이유 / 대처 |
|---|---|
| 페이지 안 참조는 **상대 경로**여야 함 (`style.css`, `./img/a.png`, `../common.js`). `/static/a.css` 처럼 `/` 로 시작하면 안 됨 | 서비스 루트는 repo 루트가 아니기 때문. 리포트 생성 도구의 base path 옵션을 상대 경로로 |
| 열린 페이지는 **처음 연 커밋에 고정** | 새로 고침·페이지 안 링크·뒤로 가기는 같은 커밋을 보여줌. 푸시한 최신 내용은 GHE 주소나 go 링크로 **다시 열면** 나옴 (푸시 후 최대 20초). 없는 파일·폴더 목록 화면에는 "최신 커밋에서 다시 열기" 링크가 있음 |
| 페이지 JS 에서 `localStorage`, `sessionStorage`, `document.cookie`, `indexedDB.open()`, `new Worker('x.js')`, Service Worker 사용 불가 (예외 발생) | 보안 샌드박스. 차트·표·검색·fetch·ES 모듈 등 일반적인 리포트 JS 는 정상 동작 |
| 같은 repo 의 프레임끼리 `parent.document` 접근, `postMessage` 의 `event.origin` 검사 | 각 문서가 서로 다른 opaque origin(`"null"`)이 됨 |
| 페이지 안에 넣은 다른 사이트 iframe(Grafana, YouTube 등), `<frameset>` 사이의 링크 이동 | 샌드박스는 자식 프레임에도 그대로 걸림 (옛 Javadoc 등) |
| PDF 는 기본적으로 **내려받기** | Chrome 은 샌드박스가 걸린 PDF 를 빈 화면으로 보여줌. 관리자가 `PDF_INLINE=1` 로 바꿀 수 있음 |
| 주소창의 `/_c/…` 주소는 **공유하지 말 것** | 몇 시간 동안 그 커밋의 저장소 전체를 읽을 수 있는 열쇠. GHE 주소나 `go/http/...` 주소를 공유하세요 |
| 서브모듈은 열 수 없음, 파일 하나 50MB 까지 | `MAX_FILE_MB` 로 조절 (GHE API 상한은 100MB) |
| Edge **IE 모드**에서는 열리지 않음 | IE 엔진은 샌드박스를 무시해서 안전하지 않음 |

---

## 동작 방식

```
브라우저                         GHE HTML Viewer                         GitHub Enterprise
   │  GET /org/repo/blob/main/r/index.html │                                  │
   │ ────────────────────────────────────▶ │ (로그인 안 됨) → GHE OAuth 로그인 ─▶ │
   │                                       │ GET /repos/org/repo/commits/main  │
   │                                       │ ────────────────────────────────▶ │  (보는 사람 토큰)
   │                                       │ ◀──────────────────── sha a1b2…   │
   │ ◀─ 302 /_c/<링크토큰>/r/index.html ─── │                                  │
   │  GET /_c/<링크토큰>/r/index.html       │ GET /repos/…/contents/r/index.html│
   │ ────────────────────────────────────▶ │ ────────────────────────────────▶ │
   │ ◀── text/html + CSP sandbox ───────── │ ◀────────────────────── 파일 내용 │
   │  GET /_c/<링크토큰>/r/style.css (상대경로) ─▶ … 같은 방식 (메모리 캐시)      │
```

1. 원래 주소(`/org/repo/blob/브랜치/경로`)는 GHE 와 경로가 같습니다.
2. 브랜치를 그 순간의 **커밋 SHA 로 고정**하고, `(repo, 커밋)` 하나만 열 수 있는 **링크 토큰**을 만들어 `/_c/<토큰>/경로` 로 보냅니다. 페이지의 상대 경로는 이 토큰 아래로 풀리므로 CSS·JS·이미지가 같은 커밋에서 일관되게 나옵니다.
3. 커밋이 고정된 내용은 바뀌지 않으므로 메모리에 캐시합니다 (기본 256MB). 같은 사람이 같은 커밋을 다시 열면 같은 링크 토큰이 나와서 브라우저 캐시도 동작합니다.
4. `feature/x` 처럼 `/` 가 들어간 브랜치는 GHE 의 matching-refs API 로 한 번에 찾습니다 (경로가 깊어도 GHE 호출 몇 번).

### 보안 설계

**문제**: 누구나 repo 에 HTML/JS 를 올릴 수 있습니다. 동료에게 "이 리포트 봐 주세요" 하고 링크를 보내면, 그 페이지의 JS 가 *보는 사람의 로그인 상태로* 이 서비스에 요청을 보내 보는 사람만 접근 가능한 다른 private repo 를 읽어 갈 수 있습니다.

**대응**

| 장치 | 효과 |
|---|---|
| 사용자 콘텐츠에 `Content-Security-Policy: sandbox allow-scripts …` (**allow-same-origin 없음**) | 페이지가 고유한 opaque origin(`null`)에서 실행됨 → 이 서비스의 다른 응답을 읽을 수 없고, 세션 쿠키(SameSite=Lax)가 하위 요청에 실리지 않음, 팝업 내용도 못 읽음 |
| 링크 토큰 (AES-256-GCM 암호화, repo+커밋 하나로 범위 제한, 기본 4시간) | 쿠키 없이도 같은 repo 의 상대 경로 리소스만 열 수 있음. 공격자 페이지가 얻는 토큰은 공격자가 이미 볼 수 있는 repo 에 대한 것뿐 |
| 주소창으로 연 `/_c/` 문서는 세션 사용자 = 토큰 주인일 때만 | 실수로 공유된 토큰 링크를 브라우저로 열면 받는 사람 권한으로 다시 확인 |
| 원래 주소(`/org/repo/blob/…`)는 페이지 이동·이미지·영상으로만 열림 (`Sec-Fetch-*` 검사) | 다른 사이트가 `<script src>` 로 private JS 를 실행시키는 XSSI 차단 |
| `Referrer-Policy: no-referrer`, 접근 로그에서 토큰·OAuth code 가림 | 토큰이 외부 사이트·로그로 새지 않음 |
| 경로의 `.` `..` `%2F` `\` 제어문자 거부, 세그먼트별 인코딩 | GHE API 의 다른 엔드포인트로 경로를 꺾는 공격 차단 (GHE 는 서버에서 `..` 를 정규화하므로 필수) |
| 서비스 자체 화면은 스크립트 전면 금지 CSP, `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy`, 로그아웃은 같은 출처 POST 만 | 사용자 페이지가 서비스 화면을 이용·조작하거나 로그아웃시키지 못함 |
| OAuth `state` 를 암호화 + 브라우저별 nonce 쿠키와 대조, 돌아갈 주소는 서비스 내부 경로만, 콜백이 아닌 주소에 붙어 온 OAuth `code` 는 제거 | 로그인 CSRF·open redirect·OAuth code 가로채기 차단 |
| `allow-popups-to-escape-sandbox` | `target=_blank` 로 연 사내 위키·Jira 가 정상 동작. 사용자 바이트를 내보내는 모든 응답이 스스로 샌드박스를 걸기 때문에 팝업으로 이 서비스를 열어도 안전 (테스트가 모든 경로·상태 코드를 검사) |
| Edge IE 모드(Trident) 거부 + `X-Content-Security-Policy: sandbox` | IE 엔진은 표준 CSP 를 무시하므로 콘텐츠를 아예 보여주지 않음 |
| 메모리·동시성 한도 (`MAX_INFLIGHT_MB`, `GHE_CONCURRENCY`), GHE 429 시 대기 | 큰 파일을 잔뜩 요청하거나 GHE 호출 한도를 소진시키는 공격·사고 완화 |

Edge 155(Chromium)에서 실제로 확인한 결과입니다. `npm run demo` 후 `/demo/reports/blob/main/probe.html` 에서 직접 볼 수 있습니다.

| 시도 | 결과 |
|---|---|
| `self.origin` | `"null"` (opaque) |
| `localStorage` / `document.cookie` / `indexedDB.open()` | SecurityError |
| 상대 경로 CSS·ES 모듈·`fetch('data.json')`·이미지 | 정상 |
| `fetch('/다른/private/repo/...', {credentials:'include'})` | 차단 |
| `<img src="/다른/private/repo/...">` | 실패 (세션 쿠키가 실리지 않음) |
| `window.open()` 으로 다른 repo·서비스 화면을 열고 내용 읽기 | SecurityError |

**남는 위험 (알고 쓰기)**

- **HTTPS 필수**: 브라우저는 https 에만 `Sec-Fetch-*` 헤더를 보냅니다. http 로 운영하면 XSSI 차단이 동작하지 않습니다 (http 이면 시작할 때 경고).
- **`/_c/` 주소 = 열쇠**: 샌드박스 문서의 하위 요청에는 쿠키가 실리지 않으므로 URL 의 토큰이 유일한 인증 수단입니다. 그 주소를 가진 사람은 (브라우저가 아닌 도구로) 그 repo 의 그 커밋 전체를 `LINK_TTL_SECONDS`(기본 4시간) 동안 읽을 수 있습니다. 민감한 repo 가 많다면 이 값을 줄이세요.
- 링크 토큰 안에는 보는 사람의 GHE 토큰이 암호화되어 들어 있습니다 (여러 대로 띄워도 별도 저장소 없이 동작하게 하기 위함). `SESSION_SECRET` 이 새면 토큰도 위험하므로 비밀번호처럼 관리하고, 가능하면 읽기 전용·8시간 만료 토큰을 쓰는 GitHub App 을 쓰세요.
- 사내 도메인 아래에서 보이므로, 악의적인 사용자가 가짜 로그인 폼(피싱)을 올릴 수는 있습니다. 감사 로그는 남습니다.
- `PDF_INLINE=1` 이면 PDF 가 샌드박스 없이 이 서비스 출처에서 열립니다. 브라우저 PDF 뷰어의 안전성에 기대는 것이라 기본값은 끔.

---

## 개발

```bash
npm test
```

가짜 GHE 서버를 띄워 OAuth 로그인(여러 탭, 만료, 재시도), 브랜치 해석(`/` 포함, 태그, SHA), 폴더/index.html, 심볼릭 링크, LFS, 권한, 토큰 위조·만료·공유, 경로 조작, 한글(NFC/NFD) 파일명, EUC-KR, 1MB 이상 파일과 구형 GHES, ETag/Range/HEAD, 캐시, 메모리 한도, GHE 429, GHE 동시 요청 슬롯 누수, 그리고 **모든 경로·상태 코드의 보안 헤더**를 검사합니다 (83개).

| 경로 | 내용 |
|---|---|
| `src/server.js` | 진입점 (Node 버전 확인 후 `main.js` 실행) |
| `src/main.js` | HTTP 서버, 종료 처리 |
| `src/app.js` | 라우팅, OAuth 로그인, 세션, 링크 토큰, 콘텐츠 응답 |
| `src/ghe.js` | GHE REST API 클라이언트 (동시성 제한, 429 대기, LFS) |
| `src/paths.js` | 주소 해석·검증 |
| `src/content.js` | Content-Type·charset 판단, 보안 헤더 |
| `src/crypto.js` / `cache.js` / `pages.js` / `config.js` | 암호화, 캐시, 화면, 설정 |
| `test/` | 테스트, 가짜 GHE (`mock-ghe.js`) |
| `scripts/demo.js` | `npm run demo` |
| `deploy/` | Kubernetes·systemd 예시 |

---

## 설정 항목 전체

| 변수 | 기본값 | 설명 |
|---|---|---|
| `GHE_URL` | (필수) | GHE 주소 |
| `PUBLIC_URL` | (필수) | 브라우저에서 보이는 이 서비스의 주소, 도메인 루트만 (경로 불가). OAuth 콜백 = `PUBLIC_URL/_/oauth/callback`. 로컬은 `http://localhost:8080` |
| `SESSION_SECRET` | (필수, 32자 이상) | 세션·링크 토큰 암호화 키. localhost 로 띄울 때만 생략 가능 |
| `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET` | | 사용자별 로그인 (GitHub App / OAuth App) |
| `OAUTH_SCOPE` | `repo` | OAuth App 스코프 (GitHub App 은 무시) |
| `GHE_TOKEN` | | 공용 토큰 방식 |
| `GHE_API_URL` | 자동 | GHES `GHE_URL/api/v3`, github.com `api.github.com`, `*.ghe.com` `api.*.ghe.com` |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | |
| `GO_LINK` | `go/http` | 안내 화면에 표시할 go 링크 이름 |
| `SESSION_TTL_SECONDS` | `28800` (8시간) | 로그인 유지 시간 |
| `LINK_TTL_SECONDS` | `14400` (4시간) | `/_c/` 링크 토큰 유효 시간 |
| `REF_CACHE_SECONDS` | `20` | 브랜치→커밋 캐시 (`0` 이면 끔) |
| `MAX_FILE_MB` | `50` | 파일 하나 최대 크기 |
| `CACHE_MB` / `CACHE_ENTRY_MAX_MB` | `256` / `MAX_FILE_MB` | 메모리 캐시 |
| `MAX_INFLIGHT_MB` | `256` | 동시에 메모리에 들고 있는 파일 내용 총량. 넘으면 503 |
| `GHE_CONCURRENCY` | `32` | GHE 에 동시에 보내는 요청 수 |
| `MAX_CONNECTIONS` | `2000` | 동시 연결 수 |
| `GHE_TIMEOUT_SECONDS` | `30` | GHE API 타임아웃 |
| `LEGACY_CHARSET` | (없음) | 인코딩 표시 없는 비 UTF-8 텍스트에 붙일 charset (예: `euc-kr`) |
| `PDF_INLINE` | `0` | `1` 이면 PDF 를 내려받기 대신 바로 열기 (샌드박스 없음) |
| `ACCESS_LOG` | `1` | `0` 이면 접근 로그 끔 (토큰은 항상 가려짐) |
| `AUDIT_LOG` | `1` | `0` 이면 열람 감사 로그 끔 |

---

## GitHub Pages 로 하면 안 되나요?

GHES 에도 Pages 가 있지만 용도가 다릅니다.

| | GHE HTML Viewer | GHES Pages |
|---|---|---|
| 아무 repo·브랜치·커밋·PR 의 HTML 바로 보기 | O (설정 없음) | X (repo 마다 켜고, 정해진 브랜치/폴더 하나만 배포) |
| 보는 사람의 repo 읽기 권한 확인 | O | X (GHES 에는 repo 권한 기반 Pages 접근 제어가 없음. GHE Cloud 의 private Pages 만 가능) |
| 푸시 후 반영 | 다시 열면 최대 20초 | 빌드·배포 필요 |
| repo 끼리 격리 | 샌드박스 | 같은 `pages.HOST` 출처를 경로로만 나눠 씀 |

GHE **Cloud** 를 쓰고 Private Pages 를 쓸 수 있다면, 고정된 문서 사이트는 그쪽이 더 나을 수 있습니다.

---

## 문제 해결

| 증상 | 확인할 것 |
|---|---|
| 시작하자마자 `[설정 오류]` | 메시지에 나온 값을 `.env` 에 채우기 (`GHE_URL`, `PUBLIC_URL`, `SESSION_SECRET`, 인증 방식) |
| 로그인 후 "redirect_uri 가 맞지 않음" | GitHub App 의 Callback URL 이 `PUBLIC_URL/_/oauth/callback` 과 정확히 같은지 |
| 저장소를 찾을 수 없다고 나옴 | 본인 GHE 권한, GitHub App 이 해당 조직에 설치되었는지, OAuth App 조직 승인 |
| "GitHub App 이 … 권한이 없습니다" (403) | 앱은 설치되었지만 Contents 읽기 권한이 없음. 앱 권한 수정 후 조직에서 승인 |
| 푸시했는데 새로 고쳐도 예전 내용 | 열린 페이지는 커밋에 고정됨. GHE 주소·go 링크로 다시 열기 |
| 페이지는 뜨는데 CSS/JS 가 안 붙음 | 페이지가 `/` 로 시작하는 절대 경로를 쓰는지 (상대 경로로 바꿔야 함) |
| JS 오류 `SecurityError: ... localStorage` | 샌드박스 제약. 해당 라이브러리의 저장 기능을 끄거나 try/catch |
| `UNABLE_TO_VERIFY_LEAF_SIGNATURE` 등 TLS 오류 | [사내 CA 인증서](#사내-ca-인증서). `node --env-file` 의 .env 에 넣으면 적용되지 않음 (시작 시 경고) |
| "로그인 확인용 쿠키가 없습니다" | https 주소로 들어왔는지, 앞단의 http → https 리다이렉트 확인 |
| 503 "큰 파일 요청이 많아" | `MAX_INFLIGHT_MB` 와 메모리 한도를 함께 늘리기 |
| 429 "호출 한도를 초과" | GHE 의 API 호출 한도. 공용 토큰 방식이면 사용자별 로그인으로 바꾸는 것을 권장 |
| 페이지가 아예 안 열리고 브라우저 오류 화면 | 앞단 프록시가 COOP 헤더를 붙이는지 확인 |
| IE 모드 안내 화면이 나옴 | IT팀에 IE 모드 사이트 목록에서 이 주소를 빼 달라고 요청 |
| `target=_blank` 링크가 안 열림 | 브라우저 팝업 차단 확인 |
