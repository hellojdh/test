import { LruCache, SingleFlight } from './cache.js';
import { contentHeaders, contentTypeFor, SANDBOX_CSP } from './content.js';
import { deriveKeys, randomId, safeEqual, seal, shortHash, unseal } from './crypto.js';
import { GheClient, GheError } from './ghe.js';
import { directoryPage, errorPage, landingPage } from './pages.js';
import {
  canonicalPath,
  encodePath,
  isSafeReturnPath,
  isSha,
  isValidName,
  isValidSegment,
  parseRepoRoute,
  splitPath,
  toViewerPath,
} from './paths.js';

// 서비스 자체 화면(첫 화면, 오류, 로그인)에 붙는 헤더. 스크립트는 아예 쓰지 않는다.
function appHeaders() {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    // form-action 은 일부러 두지 않는다: 첫 화면 폼 → GHE 로그인 → 사내 IdP(SAML 등) 로 이어지는 리다이렉트에도
    // form-action 이 적용되어 막히기 때문. 이 화면들에는 사용자 마크업도 스크립트도 없다.
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    // no-referrer 면 같은 출처 폼 POST 도 Origin: null 을 보내서 로그아웃 CSRF 검사와 충돌한다.
    'Referrer-Policy': 'same-origin',
    'Cache-Control': 'no-store',
  };
}

// /_c/ 아래에서 서비스가 직접 만든 화면(폴더 목록, 파일 없음 등)
const CONTENT_PAGE_CSP = `${SANDBOX_CSP}; default-src 'none'; style-src 'unsafe-inline'; img-src data:`;

const NO_STORE = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };

export function createApp(cfg, { ghe = new GheClient(cfg), now = () => Date.now(), logger = console } = {}) {
  const keys = deriveKeys(cfg.sessionSecretGenerated ? null : cfg.sessionSecret);
  const contentCache = new LruCache({ maxBytes: cfg.cacheBytes, maxEntries: 20000, now });
  const refCache = new LruCache({ maxBytes: 32 * 1024 * 1024, maxEntries: 20000, now });
  const flights = new SingleFlight();
  const cookiePrefix = cfg.cookieSecure ? '__Host-' : '';
  const SESSION_COOKIE = `${cookiePrefix}hv_session`;
  const NONCE_COOKIE = `${cookiePrefix}hv_login`;
  const redirectUri = `${cfg.publicUrl}/_/oauth/callback`;
  const APP = appHeaders();
  const nowSec = () => Math.floor(now() / 1000);

  // ---------- 응답 헬퍼 ----------

  function send(req, res, status, headers, body) {
    const buf = body === undefined || body === null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body));
    if (buf && headers['Content-Length'] === undefined) headers['Content-Length'] = buf.length;
    if (headers['X-Content-Type-Options'] === undefined) headers['X-Content-Type-Options'] = 'nosniff';
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' ? undefined : buf ?? undefined);
  }

  function sendHtml(req, res, status, html, extra = {}) {
    const headers = { ...APP, ...extra };
    // 서비스 자체 화면은 사용자 페이지가 연 팝업과의 opener 관계를 끊는다 (탭 바꿔치기 방지).
    // sandbox 문서에 COOP 를 붙이면 브라우저가 열지 않으므로 /_c/ 화면에는 붙이지 않는다.
    if (String(headers['Content-Security-Policy']).startsWith('sandbox')) {
      // /_c/ 안의 화면은 같은 repo 페이지의 iframe 안에서도 보여야 한다 (부모가 opaque 라 SAMEORIGIN 도 막힘).
      delete headers['X-Frame-Options'];
    } else {
      headers['Cross-Origin-Opener-Policy'] = 'same-origin';
    }
    send(req, res, status, headers, html);
  }

  function sendError(req, res, status, title, message, actions = [], extra = {}) {
    // /_c/ 아래의 오류 화면은 콘텐츠 영역 규칙(sandbox, COOP·XFO 없음)을 따른다.
    const area = String(req.url).startsWith('/_c/') ? { 'Content-Security-Policy': CONTENT_PAGE_CSP } : {};
    sendHtml(req, res, status, errorPage({ status, title, message, actions }), { ...area, ...extra });
  }

  function redirect(req, res, location, status = 302, extra = {}) {
    send(req, res, status, { Location: location, ...NO_STORE, ...extra });
  }

  function setCookie(res, name, value, maxAge) {
    const parts = [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`];
    if (cfg.cookieSecure) parts.push('Secure');
    const prev = res.getHeader('Set-Cookie');
    res.setHeader('Set-Cookie', [...(Array.isArray(prev) ? prev : prev ? [prev] : []), parts.join('; ')]);
  }

  function clearCookie(res, name) {
    setCookie(res, name, '', 0);
  }

  // 응답을 다 보낼 때까지 메모리에 들고 있는 파일 내용의 총량을 제한한다. 서로 다른 큰 파일을
  // 동시에 잔뜩 요청해서 서버 메모리를 고갈시키는 것을 막는다. 예약은 (GHE 에서 다 받음) 그리고
  // (응답 연결이 닫힘) 둘 다 끝난 뒤에 돌려준다. 연결이 이미 끊긴 요청도 예약에 포함되므로 한도를 우회할 수 없다.
  // (끊겼다고 실패시키지 않는 이유: 같은 파일을 기다리던 다른 요청까지 함께 실패하기 때문)
  let inflightBytes = 0;
  function memoryLease(res) {
    let held = 0;
    let closed = false;
    let settled = false;
    const releaseIfDone = () => {
      if (closed && settled && held > 0) {
        inflightBytes -= held;
        held = 0;
      }
    };
    res.once('close', () => {
      closed = true;
      releaseIfDone();
    });
    return {
      reserve(n) {
        if (n > 0 && inflightBytes + n > cfg.maxInflightBytes) {
          throw new GheError('busy', '지금 큰 파일 요청이 많아 처리할 수 없습니다. 잠시 후 다시 시도하세요.');
        }
        inflightBytes += n;
        held += n;
      },
      settle() {
        settled = true;
        releaseIfDone();
      },
    };
  }

  // 로그인 후 돌아갈 주소: 이 서비스 안의 경로만, 헤더에 넣을 수 있게 퍼센트 인코딩해서.
  function normalizeReturnPath(p) {
    if (!isSafeReturnPath(p)) return null;
    try {
      const u = new URL(p, cfg.publicUrl);
      if (u.origin !== cfg.publicUrl) return null;
      const out = u.pathname + u.search + u.hash;
      // '/.//evil' 처럼 점 세그먼트가 정리되면서 '//evil'(프로토콜 상대 주소)이 될 수 있어 결과를 다시 검사한다.
      return out.length <= 2048 && isSafeReturnPath(out) ? out : null;
    } catch {
      return null;
    }
  }

  // ---------- 세션 ----------

  function readSession(req) {
    if (cfg.authMode === 'token') return { uid: 'service', login: null, token: cfg.serviceToken };
    const raw = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!raw) return null;
    const s = unseal(keys.session, 'session', raw);
    if (!s || typeof s.u !== 'string' || typeof s.t !== 'string' || typeof s.e !== 'number') return null;
    if (s.e <= nowSec()) return null;
    return { uid: s.u, login: s.l, token: s.t };
  }

  function beginLogin(req, res, returnTo, { checkHost = true } = {}) {
    const ret = normalizeReturnPath(returnTo) || '/';
    // PUBLIC_URL 과 다른 호스트(짧은 사내 이름, localhost 등)로 들어왔으면 쿠키가 콜백 호스트에 없어서 로그인이
    // 실패한다. PUBLIC_URL 의 /_/login 으로 한 번 보내서 거기서 시작한다 (/_/login 은 호스트를 다시 검사하지 않아 반복되지 않음).
    const host = String(req.headers.host || '').toLowerCase();
    if (checkHost && host && host !== String(cfg.publicHost).toLowerCase()) {
      return redirect(req, res, `${cfg.publicUrl}/_/login?next=${encodeURIComponent(ret)}`);
    }
    // https 주소인데 앞단이 http 로 넘겨준 요청이면(리다이렉트 설정 누락) Secure 쿠키가 버려져 로그인이 실패한다.
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (checkHost && cfg.cookieSecure && proto && proto !== 'https') return redirect(req, res, cfg.publicUrl + ret);
    let nonce = parseCookies(req.headers.cookie)[NONCE_COOKIE];
    if (!nonce || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) nonce = randomId();
    // 여러 탭이 동시에 로그인해도 서로 덮어쓰지 않도록 기존 값은 그대로 다시 쓴다.
    setCookie(res, NONCE_COOKIE, nonce, 600);
    const state = seal(keys.state, 'state', { n: nonce, r: ret, e: nowSec() + 600 });
    redirect(req, res, ghe.authorizeUrl({ state, redirectUri }));
  }

  async function oauthCallback(req, res, query) {
    const st = unseal(keys.state, 'state', query.get('state') || '');
    if (!st || typeof st.n !== 'string' || typeof st.e !== 'number') {
      return sendError(req, res, 400, '잘못된 로그인 요청입니다', '처음부터 다시 열어 주세요.', [{ href: '/', label: '처음으로' }]);
    }
    const ret = normalizeReturnPath(st.r) || '/';
    if (st.e <= nowSec()) {
      // GHE·사내 IdP 로그인에 10분 넘게 걸린 경우. 원래 보려던 주소로 다시 시작할 수 있게 한다.
      return sendError(req, res, 400, '로그인 요청이 만료되었습니다', '로그인에 시간이 오래 걸렸습니다. 다시 시도해 주세요.', [{ href: ret, label: '다시 시도' }]);
    }
    const nonce = parseCookies(req.headers.cookie)[NONCE_COOKIE];
    if (!nonce) {
      // 로그인을 마친 뒤 뒤로 가기·새로 고침으로 콜백이 다시 온 경우 (nonce 쿠키는 이미 지워짐)
      if (readSession(req)) return redirect(req, res, ret);
      return sendError(req, res, 400, '로그인할 수 없습니다', `로그인 확인용 쿠키가 없습니다. 주소가 ${cfg.publicUrl} 로 시작하는지 확인하고 다시 여세요. 그래도 안 되면 브라우저의 쿠키 차단 설정을 확인하세요.`, [{ href: cfg.publicUrl + ret, label: '다시 시도' }]);
    }
    if (!safeEqual(nonce, st.n)) {
      // 다른 탭의 로그인과 겹쳤거나 위조된 요청. 세션은 만들지 않고 원래 주소로 보내 다시 시작하게 한다.
      return redirect(req, res, ret);
    }
    const oauthError = query.get('error');
    if (oauthError) {
      const detail = query.get('error_description') || oauthError;
      if (oauthError === 'access_denied') {
        return sendError(req, res, 403, '로그인이 취소되었습니다', detail, [{ href: ret, label: '다시 시도' }]);
      }
      logger.error(`[OAuth] ${oauthError}: ${detail}`);
      return sendError(req, res, 502, '로그인 설정에 문제가 있습니다', `${detail} — 관리자에게 알려 주세요.`, [{ href: ret, label: '다시 시도' }]);
    }
    const code = query.get('code');
    if (!code) return sendError(req, res, 400, '잘못된 요청', '로그인 코드가 없습니다.', [{ href: ret, label: '다시 시도' }]);

    let accessToken;
    let expiresIn;
    let user;
    try {
      ({ accessToken, expiresIn } = await ghe.exchangeCode(code, redirectUri));
      user = await ghe.getUser(accessToken);
    } catch (err) {
      if (!(err instanceof GheError)) throw err;
      // 뒤로 가기·새로 고침으로 이미 쓴 code 가 다시 온 경우: 이미 로그인되어 있으면 그냥 돌려보낸다.
      if (err.oauthError === 'bad_verification_code' && readSession(req)) return redirect(req, res, ret);
      logger.error(`[OAuth] ${err.message}`);
      return sendError(req, res, 502, '로그인하지 못했습니다', err.message, [{ href: ret, label: '다시 시도' }]);
    }
    let ttl = cfg.sessionTtlSec;
    if (expiresIn > 120) ttl = Math.min(ttl, expiresIn - 60); // GitHub App 의 만료되는 토큰
    const session = seal(keys.session, 'session', { u: user.id, l: user.login, t: accessToken, e: nowSec() + ttl });
    setCookie(res, SESSION_COOKIE, session, ttl);
    // nonce 쿠키는 지우지 않는다: 동시에 로그인 중인 다른 탭의 콜백이 쓸 수 있게 (10분 뒤 저절로 만료).
    redirect(req, res, ret);
  }

  // ---------- 브랜치 해석 & 링크 토큰 ----------

  // 사용자별로 잠깐 기억하는 GHE 조회 (권한이 사용자마다 다르므로 사용자 id 를 키에 넣는다)
  async function cachedLookup(session, key, fn) {
    const k = `${session.uid}\n${key}`;
    const hit = refCache.get(k);
    if (hit !== undefined) return hit.v;
    const v = await flights.do(`ref\n${k}`, fn);
    if (cfg.refCacheTtlMs > 0) {
      const size = k.length * 2 + 64 + (Array.isArray(v) ? v.reduce((n, s) => n + s.length * 2 + 16, 0) : 96);
      refCache.set(k, { v }, { size, ttlMs: cfg.refCacheTtlMs });
    }
    return v;
  }

  function resolveRefCached(owner, repo, ref, session) {
    return cachedLookup(session, `${owner.toLowerCase()}/${repo.toLowerCase()}\ncommit\n${ref}`, () =>
      ghe.resolveCommit(owner, repo, ref, session.token),
    );
  }

  // 'feature/x/docs/a.html' 처럼 브랜치 이름에 / 가 들어갈 수 있다.
  //   { ref, sha, path } | { missing: 'repo' | 'ref' | 'unknown' }
  async function resolveRefAndPath(owner, repo, rest, session) {
    const first = rest[0];
    // '2024/q1-report' 처럼 첫 칸이 16진수로만 되어 있으면 짧은 커밋 SHA 로 잘못 풀릴 수 있어서, 이름 있는 ref 를 먼저 찾는다.
    const hexLike = /^[0-9a-f]{4,39}$/i.test(first) && rest.length >= 2;
    if (!hexLike) {
      // 대부분은 첫 칸이 브랜치·태그·SHA 다 (main, v1.0, …): GHE 호출 1번.
      const sha = await resolveRefCached(owner, repo, first, session);
      if (sha) return { ref: first, sha, path: rest.slice(1) };
      if (rest.length < 2) return { missing: 'unknown' };
    }
    // 첫 칸으로 시작하는 ref 이름 목록을 한 번에 받아 가장 짧게 맞는 것을 고른다 (깊이와 상관없이 호출 몇 번).
    const names = await cachedLookup(session, `${owner.toLowerCase()}/${repo.toLowerCase()}\nrefs\n${first}`, () =>
      ghe.matchingRefNames(owner, repo, first, session.token),
    );
    if (!names) return { missing: 'repo' };
    const known = new Set(names);
    for (let i = hexLike ? 1 : 2; i <= rest.length; i++) {
      const ref = rest.slice(0, i).join('/');
      if (!known.has(ref)) continue;
      const s = await resolveRefCached(owner, repo, ref, session);
      if (s) return { ref, sha: s, path: rest.slice(i) };
    }
    if (hexLike) {
      const sha = await resolveRefCached(owner, repo, first, session);
      if (sha) return { ref: first, sha, path: rest.slice(1) };
    }
    return { missing: 'ref' };
  }

  // 링크 토큰: (repo, 커밋) 하나에 대한 짧은 기간의 열람권. 쿠키가 전달되지 않는 샌드박스 문서에서도
  // 상대 경로의 CSS/JS/이미지를 불러올 수 있게 URL 경로에 넣는다. 사용자 GHE 토큰을 담고 있어서 암호화한다.
  // 같은 사람·같은 커밋이면 일정 시간(만료 시각을 구간으로 맞춤) 같은 토큰이 나와서, 새로 고쳐도
  // CSS·JS·이미지 주소가 같아 브라우저 캐시가 동작한다.
  function mintCap({ owner, repo, sha, ref, session }) {
    const bucket = Math.min(900, Math.floor(cfg.capTtlSec / 4));
    const e = Math.floor(nowSec() / bucket) * bucket + cfg.capTtlSec;
    const cap = { o: owner, r: repo, s: sha, f: ref, u: session.uid, e };
    if (cfg.authMode === 'oauth') cap.t = session.token;
    return seal(keys.cap, 'cap', cap, { ivKey: keys.capIv });
  }

  function readCap(str) {
    const c = unseal(keys.cap, 'cap', str);
    if (!c) return null;
    if (!isValidName(c.o) || !isValidName(c.r) || !isSha(c.s)) return null;
    if (typeof c.f !== 'string' || !c.f.split('/').every(isValidSegment)) return null;
    if (typeof c.u !== 'string' || typeof c.e !== 'number') return null;
    if (cfg.authMode === 'oauth' && typeof c.t !== 'string') return null;
    return c;
  }

  // ---------- 라우팅 ----------

  async function route(req, res) {
    const target = splitTarget(req.url);
    if (!target) return sendError(req, res, 400, '잘못된 요청', '요청 주소를 해석할 수 없습니다.');
    const { rawPath, search } = target;
    if (rawPath.length > 4096) return sendError(req, res, 414, '주소가 너무 깁니다', '');
    const query = new URLSearchParams(search);

    if (rawPath === '/_/logout') {
      if (req.method !== 'POST') return send(req, res, 405, { Allow: 'POST', ...NO_STORE }, 'Method Not Allowed');
      // 사용자 페이지의 <form method=post> 로 로그아웃시키는 것을 막는다. Sec-Fetch-Site 가 있으면 그것만 보고,
      // 없는 오래된 브라우저에서는 Origin 으로 판단한다.
      const site = req.headers['sec-fetch-site'];
      const origin = req.headers.origin;
      const sameOrigin = site ? site === 'same-origin' || site === 'none' : !origin || origin === cfg.publicUrl;
      if (!sameOrigin) return send(req, res, 403, { 'Content-Type': 'text/plain; charset=utf-8', ...NO_STORE }, 'Forbidden');
      const s = cfg.authMode === 'oauth' ? readSession(req) : null;
      if (s) ghe.revokeToken(s.token).catch(() => {});
      clearCookie(res, SESSION_COOKIE);
      return redirect(req, res, '/', 303);
    }
    if (req.method === 'OPTIONS' && rawPath.startsWith('/_c/')) {
      // 샌드박스 문서의 fetch 가 사용자 정의 헤더를 쓰면 preflight 가 온다.
      return send(req, res, 204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD',
        'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || '*',
        'Access-Control-Max-Age': '600',
      });
    }
    if (rawPath.startsWith('/_c/')) res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return send(req, res, 405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8', ...NO_STORE }, 'Method Not Allowed');
    }

    // OAuth 응답(code+state)이 콜백이 아닌 주소로 들어오면 페이지에 넘기지 않는다. GHES 는 콜백 URL 의
    // 하위 경로도 redirect_uri 로 허용하므로, 혹시 그 검사를 우회해 사용자 페이지로 code 가 흘러드는 경우를 막는다.
    // 공격자는 authorize 요청에서 state 를 빼고 보낼 수 있으므로, GitHub code 형식(16진수 20자)이면 state 가 없어도 뗀다.
    // (?state=CA&code=94105 같은 평범한 쿼리는 그대로 둔다)
    const codes = query.getAll('code');
    const looksLikeOAuth = codes.some((v) => /^[0-9a-f]{20}$/i.test(v) || (query.has('state') && /^[A-Za-z0-9_-]{16,}$/.test(v)));
    if (rawPath !== '/_/oauth/callback' && looksLikeOAuth) {
      const rest = dropParams(search, ['code', 'state']);
      const clean = normalizeReturnPath(rawPath + (rest ? `?${rest}` : ''));
      if (!clean) return sendError(req, res, 400, '잘못된 요청', '');
      return redirect(req, res, clean);
    }

    if (rawPath === '/') return landing(req, res, query);
    if (rawPath === '/_/healthz') return send(req, res, 200, { 'Content-Type': 'text/plain', ...NO_STORE }, 'ok');
    if (rawPath === '/robots.txt') return send(req, res, 200, { 'Content-Type': 'text/plain' }, 'User-agent: *\nDisallow: /\n');
    if (rawPath === '/favicon.ico') return send(req, res, 204, { 'Cache-Control': 'public, max-age=86400' });
    if (rawPath === '/_/login') {
      if (cfg.authMode !== 'oauth') return redirect(req, res, '/');
      // 이미 로그인되어 있으면 GHE 에 다녀오지 않는다 (다녀올 때마다 GHE 토큰이 새로 발급되고, 10개를 넘으면 오래된 것이 폐기됨)
      if (readSession(req)) return redirect(req, res, normalizeReturnPath(query.get('next')) || '/');
      return beginLogin(req, res, query.get('next'), { checkHost: false });
    }
    if (rawPath === '/_/oauth/callback') {
      if (cfg.authMode !== 'oauth') return sendError(req, res, 404, '페이지가 없습니다', '');
      return oauthCallback(req, res, query);
    }
    if (rawPath.startsWith('/_c/')) return serveContent(req, res, rawPath, search);
    if (rawPath.startsWith('/_')) return sendError(req, res, 404, '페이지가 없습니다', '주소를 확인하세요.', [{ href: '/', label: '처음으로' }]);

    // go/http/https://GHE/org/repo/blob/... 또는 go/http/GHE호스트/org/repo/... 처럼 GHE 주소를 통째로 이어 붙인 경우.
    // 경로는 GHE 가 이미 올바르게 인코딩해 둔 것이라 다시 풀지 않는다 (%23, %3F 가 #, ? 로 바뀌면 파일 이름이 잘린다).
    // 스킴까지 인코딩된(https%3A%2F%2F…) 경우만 한 번 푼다. 소유자 이름에는 점이 들어갈 수 없어서 호스트와 헷갈리지 않는다.
    const firstSeg = rawPath.split('/')[1] || '';
    if (/^https?(:|%3A)/i.test(firstSeg) || firstSeg.toLowerCase() === String(cfg.gheHost).toLowerCase()) {
      let pasted = rawPath.slice(1);
      if (/^https?%3A/i.test(pasted)) {
        try {
          pasted = decodeURIComponent(pasted);
        } catch {
          pasted = '';
        }
      } else if (!/^https?:/i.test(pasted)) {
        pasted = `${new URL(cfg.gheUrl).protocol}//${pasted}`;
      }
      pasted = pasted.replace(/^(https?:)\/*/i, '$1//');
      return openPasted(req, res, pasted + (search ? `?${search}` : ''));
    }

    const split = splitPath(rawPath);
    if (!split) return sendError(req, res, 400, '잘못된 주소', '경로에 사용할 수 없는 문자가 있습니다.', [{ href: '/', label: '처음으로' }]);
    const r = parseRepoRoute(split.segments, split.trailingSlash);
    if (!r) {
      return sendError(req, res, 404, '지원하지 않는 주소입니다', `/{조직}/{저장소}/blob/{브랜치}/{파일 경로} 형식이어야 합니다.`, [{ href: '/', label: '처음으로' }]);
    }
    return openCanonical(req, res, r, search);
  }

  function landing(req, res, query) {
    const user = cfg.authMode === 'oauth' ? readSession(req) : null;
    const url = query.get('url');
    if (url !== null) return openPasted(req, res, url, user);
    return sendHtml(req, res, 200, landingPage({ cfg, user }));
  }

  function openPasted(req, res, url, user = cfg.authMode === 'oauth' ? readSession(req) : null) {
    const r = toViewerPath(url, cfg);
    if (r.path) return redirect(req, res, r.path);
    return sendHtml(req, res, 400, landingPage({ cfg, user, error: r.error, value: url }));
  }

  // /{owner}/{repo}/blob/{ref}/{path} → 브랜치를 커밋으로 고정하고 /_c/<토큰>/{path} 로 보낸다.
  async function openCanonical(req, res, r, search) {
    // 다른 사이트가 <script src> 등으로 이 주소를 불러, 보는 사람 권한으로 private 파일을 실행시키는 것을 막는다.
    // (페이지 이동과 이미지·영상 삽입만 허용 — 위키 등에 이미지를 넣는 용도)
    if (cfg.authMode === 'oauth' && !isNavigationOrMedia(req)) {
      return send(req, res, 403, { 'Content-Type': 'text/plain; charset=utf-8', ...NO_STORE }, '이 주소는 페이지 이동으로만 열 수 있습니다.');
    }
    const session = readSession(req);
    if (!session) {
      const kind = requestKind(req);
      // <img> 같은 하위 리소스 요청으로는 로그인을 시작하지 않는다 (OAuth code 낭비, 쿠키 없는 루프 방지)
      if (kind === 'subresource') {
        return send(req, res, 401, { 'Content-Type': 'text/plain; charset=utf-8', ...NO_STORE }, '로그인이 필요합니다.');
      }
      // 위키 등의 iframe 안: GHE 로그인 화면은 프레임 안에 뜨지 않으므로 새 창으로 열도록 안내한다.
      if (kind === 'frame') return framedLoginPage(req, res);
      return beginLogin(req, res, req.url);
    }

    const { owner, repo } = r;
    if (r.rest.length === 0) {
      const info = await ghe.getRepo(owner, repo, session.token);
      if (!info) return repoNotFound(req, res, owner, repo, session);
      return redirect(req, res, canonicalPath(owner, repo, String(info.default_branch), [], true));
    }

    const resolved = await resolveRefAndPath(owner, repo, r.rest, session);
    if (resolved.missing) {
      const exists = resolved.missing === 'repo' ? false : resolved.missing === 'ref' ? true : !!(await ghe.getRepo(owner, repo, session.token));
      if (!exists) return repoNotFound(req, res, owner, repo, session);
      return sendError(req, res, 404, '브랜치를 찾을 수 없습니다', `${owner}/${repo} 에 '${r.rest[0]}' 로 시작하는 브랜치·태그·커밋이 없습니다.`, [
        { href: `${cfg.gheUrl}/${encodePath([owner, repo])}`, label: 'GHE 에서 저장소 열기' },
      ]);
    }

    const cap = mintCap({ owner, repo, sha: resolved.sha, ref: resolved.ref, session });
    if (cfg.auditLog) {
      logger.log(`[열람] user=${session.login || session.uid} repo=${owner}/${repo} ref=${resolved.ref} sha=${resolved.sha.slice(0, 12)} path=/${resolved.path.join('/')}`);
    }
    const dirSlash = r.dir && resolved.path.length > 0 ? '/' : '';
    const qs = dropParams(search, ['plain']);
    return redirect(req, res, `/_c/${cap}/${encodePath(resolved.path)}${dirSlash}${qs ? `?${qs}` : ''}`);
  }

  function framedLoginPage(req, res) {
    const html = errorPage({
      status: 401,
      title: '로그인이 필요합니다',
      message: '이 페이지는 GHE 로그인 후에 볼 수 있습니다.',
      actions: [{ href: cfg.publicUrl + (normalizeReturnPath(req.url) || '/'), label: '새 창에서 열기', newWindow: true }],
    });
    // 프레임 안에 보여야 하므로 frame-ancestors·X-Frame-Options 는 뺀다 (스크립트는 여전히 전부 금지).
    const headers = { ...APP, 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'" };
    delete headers['X-Frame-Options'];
    send(req, res, 401, headers, html);
  }

  function repoNotFound(req, res, owner, repo, session) {
    const who = session.login ? ` (${session.login} 계정)` : '';
    // GitHub App 토큰은 앱이 설치되지 않은 조직의 repo 에 대해 403 이 아니라 404 를 받는다.
    const hint = cfg.authMode === 'oauth' ? ' 권한이 있는데도 이렇게 나오면, 그 조직에 이 서비스의 GitHub App 이 설치되지 않았을 수 있습니다 (관리자 문의).' : '';
    return sendError(req, res, 404, '저장소를 찾을 수 없습니다', `${owner}/${repo} 이 없거나 접근 권한이 없습니다${who}.${hint}`, [
      { href: `${cfg.gheUrl}/${encodePath([owner, repo])}`, label: 'GHE 에서 확인' },
      { href: '/', label: '처음으로' },
    ]);
  }

  // /_c/<토큰>/{path}
  async function serveContent(req, res, rawPath, search) {
    // 오류·리다이렉트 응답에도 붙여서, 페이지의 fetch 가 네트워크 오류 대신 상태 코드를 볼 수 있게 한다.
    res.setHeader('Access-Control-Allow-Origin', '*');
    // Edge 의 IE 모드(Trident)는 CSP sandbox 를 무시해서 사용자 HTML 이 이 서비스 출처에서 그대로 실행된다.
    if (/Trident\//.test(req.headers['user-agent'] || '')) {
      return sendError(req, res, 403, 'Internet Explorer 모드에서는 열 수 없습니다', 'Edge 또는 Chrome 에서 열어 주세요. (IE 모드 사이트 목록에서 이 주소를 빼 달라고 IT 담당자에게 요청하세요)', [], {
        'Content-Security-Policy': CONTENT_PAGE_CSP,
        'X-Content-Security-Policy': 'sandbox',
      });
    }
    const rest = rawPath.slice('/_c/'.length);
    const slash = rest.indexOf('/');
    const capStr = slash === -1 ? rest : rest.slice(0, slash);
    const cap = readCap(capStr);
    if (!cap) {
      return sendError(req, res, 404, '링크가 올바르지 않습니다', '링크가 잘렸거나 서버 키가 바뀌었습니다. 원래 GHE 주소로 다시 열어 주세요.', [{ href: '/', label: '처음으로' }]);
    }
    const qs = search ? `?${search}` : '';
    if (slash === -1) return redirect(req, res, `/_c/${capStr}/${qs}`);

    const split = splitPath(rest.slice(slash));
    if (!split) return sendError(req, res, 400, '잘못된 주소', '경로에 사용할 수 없는 문자가 있습니다.');
    const path = split.segments;
    const wantsDir = split.trailingSlash;
    const canonical = canonicalPath(cap.o, cap.r, cap.f, path, wantsDir) + qs;
    const expired = cap.e <= nowSec();
    const nav = requestKind(req);
    // Sec-Fetch-* 가 없는 요청(오래된 브라우저, http 배포, 채팅 미리보기 봇 등) 중 HTML 을 원하는 것은 문서로 본다.
    const docLike = nav === 'document' || (nav === 'unknown' && /text\/html/i.test(req.headers.accept || ''));

    // 주소창에서 열린 문서는 지금 보는 사람의 세션과 토큰 주인이 같아야 한다. 다르면(링크를 복사해 공유한 경우,
    // 미리보기 봇 등) 원래 주소로 돌려보내 보는 사람 본인의 권한으로 다시 연다. 하위 리소스는 쿠키가 오지 않으므로 토큰만 본다.
    if (cfg.authMode === 'oauth' && nav !== 'subresource') {
      const s = readSession(req);
      const mismatch = s ? s.uid !== cap.u : docLike;
      if (mismatch || (expired && docLike)) return redirect(req, res, canonical);
    }
    if (expired) {
      if (docLike) return redirect(req, res, canonical);
      return send(req, res, 403, { 'Content-Type': 'text/plain; charset=utf-8', ...NO_STORE }, '링크가 만료되었습니다. 페이지를 새로 고치세요.');
    }

    // 커밋에 고정된 파일은 바뀌지 않으므로, 브라우저가 가진 ETag 가 맞으면 GHE 에 묻지 않고 304.
    if (!wantsDir && path.length > 0 && etagMatches(req.headers['if-none-match'], fileEtag(cap, path))) {
      return notModified(req, res, cap, path);
    }

    const token = cfg.authMode === 'oauth' ? cap.t : cfg.serviceToken;
    const lease = memoryLease(res);
    const get = (p) => getContentCached(cap, p, token, lease.reserve);
    const base = `/_c/${capStr}/${encodePath(path)}`;
    try {
      // 폴더는 index.html 을 먼저 직접 찾는다 (목록 API 는 1,000개까지만 주고, 심볼릭 링크 index 도 놓친다).
      if (wantsDir) {
        const index = await get([...path, 'index.html']);
        if (index.kind === 'file') return serveFile(req, res, cap, [...path, 'index.html'], index.bytes);
      }
      const item = await get(path);
      if (item.kind === 'missing') return contentMissing(req, res, cap, path, wantsDir);
      if (item.kind === 'unsupported') {
        return sendError(req, res, 415, '열 수 없는 파일입니다', item.reason, [{ href: gheBlobUrl(cap, path), label: 'GHE 에서 보기' }]);
      }
      if (item.kind === 'symlink') {
        // 저장소 안의 폴더를 가리키는 심볼릭 링크 (예: docs/latest -> 2.3)
        const target = resolveSymlink(path, item.target);
        if (!target) return sendError(req, res, 415, '열 수 없는 링크입니다', '저장소 밖을 가리키는 심볼릭 링크입니다.', [{ href: gheBlobUrl(cap, path), label: 'GHE 에서 보기' }]);
        return redirect(req, res, `/_c/${capStr}/${encodePath(target)}${target.length ? '/' : ''}${qs}`);
      }
      if (item.kind === 'dir') {
        // 상대 경로가 폴더 기준으로 풀리도록 끝에 / 를 붙인다.
        if (!wantsDir && path.length > 0) return redirect(req, res, `${base}/${qs}`);
        const index = item.entries.find((e) => e.type !== 'dir' && /^index\.html?$/i.test(e.name) && e.name !== 'index.html');
        if (index) {
          const file = await get([...path, index.name]);
          if (file.kind === 'file') return serveFile(req, res, cap, [...path, index.name], file.bytes);
        }
        return serveDirectory(req, res, cap, path, item.entries);
      }
      if (wantsDir) return redirect(req, res, `${base}${qs}`);
      return serveFile(req, res, cap, path, item.bytes);
    } catch (err) {
      if (err instanceof GheError && err.kind === 'auth' && cfg.authMode === 'oauth') {
        // 링크 토큰에 든 GHE 토큰이 만료·폐기됨. 보는 사람의 세션 토큰은 쓰지 않았으므로 세션 쿠키는 건드리지 않는다
        // (건드리면 같은 사이트의 아무 페이지가 <img> 하나로 남을 로그아웃시킬 수 있다).
        // 문서는 원래 주소로 보내 다시 발급받게 하고 (세션 토큰도 죽었으면 거기서 로그인으로 이어짐), 리소스는 401.
        if (docLike) return redirect(req, res, canonical);
        return send(req, res, 401, { 'Content-Type': 'text/plain; charset=utf-8', ...NO_STORE }, '링크가 만료되었습니다. 페이지를 새로 고치세요.');
      }
      throw err;
    } finally {
      lease.settle();
    }
  }

  function fileEtag(cap, path) {
    return `"${shortHash(keys.etag, `${cap.o}/${cap.r}@${cap.s}:${path.join('/')}`)}"`;
  }

  function notModified(req, res, cap, path) {
    const name = path[path.length - 1];
    const headers = { ...contentHeaders(contentTypeFor(name, Buffer.alloc(0)), { fileName: name, pdfInline: cfg.pdfInline }), ETag: fileEtag(cap, path) };
    delete headers['Content-Type'];
    return send(req, res, 304, headers);
  }

  // 커밋이 고정된 내용은 바뀌지 않으므로 사용자와 상관없이 공유 캐시한다 (링크 토큰이 그 repo·커밋의 열람권을 증명).
  // 단, '없음'은 권한을 잃은 사용자의 404 일 수도 있어서 사용자별로 잠깐만 기억하고,
  // 동시에 들어온 요청 합치기도 같은 사용자끼리만 한다 (한 사람의 토큰 만료 오류가 남에게 번지지 않게).
  async function getContentCached(cap, path, token, reserve) {
    const key = `${cap.o.toLowerCase()}/${cap.r.toLowerCase()}@${cap.s}:${path.join('/')}`;
    const missKey = `${key}\n${cap.u}`;
    const hit = contentCache.get(key) ?? contentCache.get(missKey);
    if (hit) return hit;
    return flights.do(`c\n${cap.u}\n${key}`, async () => {
      let item = await ghe.getContent(cap.o, cap.r, cap.s, path, token, { reserve });
      if (item.kind === 'missing') {
        // macOS 등에서 커밋된 한글 파일명은 NFD(자모 분리)로 저장되어 있을 수 있다. 브라우저는 NFC 로 보낸다.
        for (const form of ['NFD', 'NFC']) {
          const alt = path.map((s) => s.normalize(form));
          if (alt.every((s, i) => s === path[i]) || !alt.every(isValidSegment)) continue;
          const found = await ghe.getContent(cap.o, cap.r, cap.s, alt, token, { reserve });
          if (found.kind !== 'missing') {
            item = found;
            break;
          }
        }
      }
      if (item.kind === 'missing') {
        contentCache.set(missKey, item, { size: cacheSize(missKey, item), ttlMs: 60_000 });
      } else if (item.kind !== 'file' || item.bytes.length <= cfg.cacheEntryMaxBytes) {
        contentCache.set(key, item, { size: cacheSize(key, item) });
      }
      return item;
    });
  }

  function serveFile(req, res, cap, path, bytes) {
    const name = path[path.length - 1];
    const type = contentTypeFor(name, bytes, { legacyCharset: cfg.legacyCharset });
    const etag = fileEtag(cap, path);
    const headers = { ...contentHeaders(type, { fileName: name, pdfInline: cfg.pdfInline }), ETag: etag, 'Accept-Ranges': 'bytes' };

    if (etagMatches(req.headers['if-none-match'], etag)) return notModified(req, res, cap, path);

    // 동영상 탐색(seek)을 위한 단일 Range 지원
    const range = parseRange(req.headers.range, bytes.length);
    if (range === 'invalid') {
      return send(req, res, 416, { ...headers, 'Content-Range': `bytes */${bytes.length}` });
    }
    if (range) {
      const [start, end] = range;
      return send(req, res, 206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${bytes.length}` }, bytes.subarray(start, end + 1));
    }
    return send(req, res, 200, headers, bytes);
  }

  // 링크는 처음 연 커밋에 고정되어 있으므로 화면에는 브랜치 이름과 함께 커밋을 보여준다.
  function refLabel(cap) {
    return isSha(cap.f) ? cap.f.slice(0, 7) : `${cap.f}@${cap.s.slice(0, 7)}`;
  }

  function serveDirectory(req, res, cap, path, entries) {
    const html = directoryPage({
      owner: cap.o,
      repo: cap.r,
      ref: refLabel(cap),
      pathSegments: path,
      entries,
      gheUrl: `${cfg.gheUrl}/${encodePath([cap.o, cap.r, 'tree', ...cap.f.split('/'), ...path])}`,
      shareUrl: cfg.publicUrl + canonicalPath(cap.o, cap.r, cap.f, path, true),
      latestHref: isSha(cap.f) ? '' : canonicalPath(cap.o, cap.r, cap.f, path, true),
    });
    const headers = { ...contentHeaders('text/html; charset=utf-8'), 'Content-Security-Policy': CONTENT_PAGE_CSP, 'Cache-Control': 'private, no-cache' };
    send(req, res, 200, headers, html);
  }

  function contentMissing(req, res, cap, path, wantsDir) {
    const name = path.join('/') || '/';
    const actions = [
      // 없는 폴더(…/nope/)의 './' 는 자기 자신이라 한 단계 위로 링크한다.
      wantsDir ? { href: '../', label: '상위 폴더 목록' } : { href: './', label: '이 폴더 목록' },
    ];
    // 처음 연 뒤에 푸시된 파일일 수 있다: 브랜치를 다시 풀어서 최신 커밋으로 연다.
    if (!isSha(cap.f)) actions.push({ href: canonicalPath(cap.o, cap.r, cap.f, path, wantsDir), label: '최신 커밋에서 다시 열기' });
    actions.push({ href: gheBlobUrl(cap, path), label: 'GHE 에서 보기' });
    sendError(req, res, 404, '파일이 없습니다', `${cap.o}/${cap.r} 의 이 커밋(${refLabel(cap)})에 '${name}' 이 없습니다.`, actions);
  }

  function gheBlobUrl(cap, path) {
    return `${cfg.gheUrl}/${encodePath([cap.o, cap.r, 'blob', ...cap.f.split('/'), ...path])}`;
  }

  // ---------- 에러 처리 & 로그 ----------

  function handleError(req, res, err) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.removeHeader('Set-Cookie');
    if (err instanceof GheError) {
      if (err.kind === 'auth' && cfg.authMode === 'oauth') {
        clearCookie(res, SESSION_COOKIE);
        const target = splitTarget(req.url);
        if (target && !target.rawPath.startsWith('/_') && requestKind(req) !== 'subresource') return beginLogin(req, res, req.url);
        return send(req, res, 401, { 'Content-Type': 'text/plain; charset=utf-8', ...NO_STORE }, '다시 로그인이 필요합니다.');
      }
      if (err.kind === 'auth') {
        logger.error('[GHE] GHE_TOKEN 이 거부되었습니다 (401). 토큰을 확인하세요.');
        return sendError(req, res, 502, '서버 설정 오류', 'GHE 공용 토큰이 만료되었거나 잘못되었습니다. 관리자에게 알려 주세요.');
      }
      const retry = normalizeReturnPath(req.url) || '/';
      if (err.kind === 'sso') {
        if (cfg.authMode === 'token') {
          // 공용 토큰의 SSO 승인은 토큰 주인만 할 수 있다.
          logger.error(`[GHE] GHE_TOKEN 에 SAML SSO 승인이 필요합니다: ${err.ssoUrl || '(URL 없음)'}`);
          return sendError(req, res, 403, 'SSO 승인이 필요합니다', '서비스 공용 토큰이 이 조직의 SSO 승인을 받지 않았습니다. 관리자에게 알려 주세요.');
        }
        const actions = err.ssoUrl ? [{ href: err.ssoUrl, label: 'SSO 승인하기', newWindow: true }] : [];
        return sendError(req, res, 403, 'SSO 승인이 필요합니다', `${err.message} 승인한 뒤 다시 시도하세요.`, [...actions, { href: retry, label: '다시 시도' }]);
      }
      const status = { rate: 429, toolarge: 413, forbidden: 403, busy: 503 }[err.kind] || 502;
      const title = { rate: '잠시 후 다시 시도하세요', toolarge: '파일이 너무 큽니다', forbidden: '권한이 없습니다', busy: '잠시 후 다시 시도하세요' }[err.kind] || 'GHE 오류';
      if (status === 502) logger.error(`[GHE] ${err.message}`);
      if (status === 503) logger.warn?.(`[메모리/동시성] ${err.message}`);
      if (status === 429) logger.warn?.(`[GHE] 호출 한도 초과, ${err.retryAfter || '?'}초 뒤 재시도`);
      const extra = status === 503 || status === 429 ? { 'Retry-After': String(err.retryAfter || 5) } : {};
      return sendError(req, res, status, title, err.message, [{ href: retry, label: '다시 시도' }], extra);
    }
    logger.error(err);
    return sendError(req, res, 500, '서버 오류', '잠시 후 다시 시도하세요.');
  }

  return async function handler(req, res) {
    const started = now();
    if (cfg.accessLog) {
      res.on('finish', () => logger.log(`${new Date().toISOString()} ${req.method} ${redactUrl(req.url)} ${res.statusCode} ${now() - started}ms`));
    }
    try {
      await route(req, res);
    } catch (err) {
      try {
        handleError(req, res, err);
      } catch (e2) {
        logger.error(e2);
        res.destroy();
      }
    }
  };
}

// ---------- 순수 함수들 ----------

// 심볼릭 링크의 대상(링크 위치 기준 상대 경로)을 저장소 안의 경로로 푼다. 저장소 밖을 가리키면 null.
export function resolveSymlink(linkPath, target) {
  if (typeof target !== 'string' || !target || target.startsWith('/')) return null;
  const out = linkPath.slice(0, -1);
  for (const seg of target.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    if (!isValidSegment(seg)) return null;
    out.push(seg);
  }
  return out;
}

// 캐시 항목이 실제로 차지하는 메모리(대략). 키와 폴더 목록의 이름들까지 센다.
function cacheSize(key, item) {
  let n = key.length * 2 + 128;
  if (item.kind === 'file') n += item.bytes.length;
  else if (item.kind === 'dir') for (const e of item.entries) n += (e.name.length + e.type.length) * 2 + 64;
  else if (item.kind === 'unsupported') n += item.reason.length * 2;
  else if (item.kind === 'symlink') n += String(item.target).length * 2;
  return n;
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k && !(k in out)) out[k] = part.slice(i + 1).trim();
  }
  return out;
}

// 요청 대상을 그대로 둔 채(점 세그먼트 정규화 없이) 경로와 쿼리로 나눈다.
export function splitTarget(url) {
  if (typeof url !== 'string') return null;
  let s = url;
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      s = u.pathname + u.search;
    } catch {
      return null;
    }
  }
  if (!s.startsWith('/')) return null;
  const q = s.indexOf('?');
  return q === -1 ? { rawPath: s, search: '' } : { rawPath: s.slice(0, q), search: s.slice(q + 1) };
}

// 'document'  : 주소창/링크로 연 최상위 페이지
// 'frame'     : iframe 안에서 연 페이지
// 'subresource': 이미지·스크립트·fetch 등
// 'unknown'   : Sec-Fetch-* 헤더가 없음 (오래된 브라우저, curl 등)
export function requestKind(req) {
  const dest = req.headers['sec-fetch-dest'];
  if (dest === 'document') return 'document';
  if (dest === 'iframe' || dest === 'frame') return 'frame';
  if (dest) return 'subresource';
  const mode = req.headers['sec-fetch-mode'];
  if (mode === 'navigate') return 'document';
  if (mode === 'nested-navigate') return 'frame';
  if (mode) return 'subresource';
  return 'unknown';
}

function isNavigationOrMedia(req) {
  const mode = req.headers['sec-fetch-mode'];
  if (!mode || mode === 'navigate' || mode === 'nested-navigate') return true;
  const dest = req.headers['sec-fetch-dest'];
  return dest === 'image' || dest === 'video' || dest === 'audio';
}

// 쿼리 문자열의 다른 부분은 원문 그대로 두고 지정한 이름의 파라미터만 뺀다.
export function dropParams(search, names) {
  if (!search) return '';
  return search
    .split('&')
    .filter((p) => {
      if (!p) return false;
      let key = p.split('=')[0].replace(/\+/g, ' ');
      try {
        key = decodeURIComponent(key);
      } catch {}
      return !names.includes(key);
    })
    .join('&');
}

function etagMatches(header, etag) {
  if (!header) return false;
  if (header.trim() === '*') return true;
  return header.split(',').some((t) => t.trim().replace(/^W\//, '') === etag);
}

export function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null; // 여러 구간 등은 무시하고 전체를 보낸다
  let start;
  let end;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0) return 'invalid';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return 'invalid';
  return [start, end];
}

export function redactUrl(url) {
  return String(url)
    .replace(/^\/_c\/[^/?]+/, '/_c/…')
    .replace(/^(\/_\/oauth\/callback)\?.*$/, '$1?…')
    .replace(/([?&](?:code|state)=)[^&#]*/g, '$1…');
}
