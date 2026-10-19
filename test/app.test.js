import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { resolveRelative, startStack } from './helpers.js';

const capOf = (url) => /\/_c\/([^/?]+)/.exec(url)?.[1];

describe('OAuth 모드', () => {
  let s;
  before(async () => {
    s = await startStack({ mode: 'oauth' });
  });
  after(() => s.close());

  async function login(user = 'tok-alice') {
    s.mock.state.currentUserToken = user;
    const b = s.browser();
    const r = await b.follow(`${s.origin}/org/site/blob/main/index.html`);
    assert.equal(r.status, 200, r.text);
    return b;
  }

  test('첫 화면: 스크립트 금지 CSP 와 프레임 금지', async () => {
    const r = await s.browser().request(`${s.origin}/`);
    assert.equal(r.status, 200);
    assert.match(r.headers['content-security-policy'], /default-src 'none'/);
    // form-action 을 두면 GHE → 사내 IdP(SAML) 로 가는 폼 리다이렉트가 막힌다
    assert.doesNotMatch(r.headers['content-security-policy'], /form-action/);
    assert.equal(r.headers['x-frame-options'], 'DENY');
    assert.equal(r.headers['cross-origin-opener-policy'], 'same-origin');
    assert.match(r.text, /type="text" inputmode="url"/);
    assert.match(r.text, /GHE HTML Viewer/);
  });

  test('?url= 로 붙여넣은 GHE 주소를 변환한다', async () => {
    const b = s.browser();
    const r = await b.request(`${s.origin}/?url=${encodeURIComponent(`${s.gheOrigin}/org/site/blob/main/docs/index.html`)}`);
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, '/org/site/blob/main/docs/index.html');
    const bad = await b.request(`${s.origin}/?url=${encodeURIComponent('https://evil.example/o/r/blob/main/a.html')}`);
    assert.equal(bad.status, 400);
    assert.match(bad.text, /주소만 열 수 있습니다/);
  });

  test('로그인 전에는 GHE 로그인으로 보낸다', async () => {
    const b = s.browser();
    const r = await b.request(`${s.origin}/org/site/blob/main/index.html`);
    assert.equal(r.status, 302);
    const loc = new URL(r.headers.location);
    assert.equal(loc.origin, s.gheOrigin);
    assert.equal(loc.pathname, '/login/oauth/authorize');
    assert.equal(loc.searchParams.get('client_id'), 'cid');
    assert.equal(loc.searchParams.get('scope'), 'repo');
    assert.equal(loc.searchParams.get('redirect_uri'), `${s.origin}/_/oauth/callback`);
    assert.ok(loc.searchParams.get('state'));
    assert.match(r.headers['set-cookie'].join(';'), /hv_login=.*HttpOnly.*SameSite=Lax/);
  });

  test('로그인 → 커밋 고정 링크 → HTML 이 샌드박스로 렌더링된다', async () => {
    const b = s.browser();
    s.mock.state.currentUserToken = 'tok-alice';
    const r = await b.follow(`${s.origin}/org/site/blob/main/docs/index.html`);
    assert.equal(r.status, 200);
    assert.match(r.url, /\/_c\/[A-Za-z0-9_-]+\/docs\/index\.html$/);
    assert.equal(r.headers['content-type'], 'text/html; charset=utf-8');
    const csp = r.headers['content-security-policy'];
    assert.match(csp, /^sandbox allow-scripts/);
    assert.doesNotMatch(csp, /allow-same-origin/);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['referrer-policy'], 'no-referrer');
    assert.equal(r.headers['access-control-allow-origin'], '*');
    assert.match(r.text, /<h1>문서<\/h1>/);
    const sessionCookie = r.headers['set-cookie'];
    assert.equal(sessionCookie, undefined, '/_c/ 응답은 쿠키를 설정하지 않는다');
    // 로그인 과정에서 세션 쿠키가 생겼다
    assert.ok([...b.cookiesFor(new URL(s.origin).host).keys()].includes('hv_session'));

    // 샌드박스 문서는 하위 리소스 요청에 쿠키를 보내지 않는다 → 토큰만으로 열려야 한다
    const css = await b.request(resolveRelative(r.url, 'style.css'), { dest: 'style', cookies: false });
    assert.equal(css.status, 200);
    assert.equal(css.headers['content-type'], 'text/css; charset=utf-8');
    const img = await b.request(resolveRelative(r.url, '../img/a.png'), { dest: 'image', cookies: false });
    assert.equal(img.status, 200);
    assert.equal(img.headers['content-type'], 'image/png');
    const data = await b.request(resolveRelative(r.url, 'data.json'), { dest: 'empty', cookies: false, headers: { origin: 'null' } });
    assert.equal(data.status, 200);
    assert.equal(data.headers['access-control-allow-origin'], '*');
    assert.equal(data.text, '{"ok":true}');
  });

  test('폴더: index.html 이 있으면 보여주고, 없으면 목록', async () => {
    const b = await login();
    const docs = await b.follow(`${s.origin}/org/site/tree/main/docs`);
    assert.equal(docs.status, 200);
    assert.match(docs.url, /\/docs\/$/);
    assert.match(docs.text, /<h1>문서<\/h1>/);

    const reports = await b.follow(`${s.origin}/org/site/tree/main/reports`);
    assert.equal(reports.status, 200);
    assert.match(reports.text, /href="r1\.html"/);
    assert.match(reports.text, /href="r2\.html"/);
    assert.match(reports.headers['content-security-policy'], /^sandbox .*default-src 'none'/);

    // blob 으로 폴더를 열어도 끝에 / 를 붙여 준다
    const blobDir = await b.follow(`${s.origin}/org/site/blob/main/reports`);
    assert.match(blobDir.url, /\/reports\/$/);

    // 저장소 루트 → 기본 브랜치
    const root = await b.follow(`${s.origin}/org/site`);
    assert.equal(root.status, 200);
    assert.match(root.text, /<h1>홈<\/h1>/);
    assert.ok(root.chain.some((c) => c.location === '/org/site/tree/main'));
  });

  test('브랜치 이름에 / 가 있거나 태그·커밋 SHA 로 열기', async () => {
    const b = await login();
    const feat = await b.follow(`${s.origin}/org/site/blob/feature/x/docs/a.html`);
    assert.equal(feat.status, 200);
    assert.match(feat.text, /feature docs/);
    const tag = await b.follow(`${s.origin}/org/site/blob/v1.0/docs/data.json`);
    assert.equal(tag.text, '{"ok":true}');
    const sha = await b.follow(`${s.origin}/org/site/blob/${s.mock.SHA_MAIN}/docs/data.json`);
    assert.equal(sha.text, '{"ok":true}');
  });

  test('없는 브랜치 / 없는 저장소 / 없는 파일', async () => {
    const b = await login();
    const nob = await b.follow(`${s.origin}/org/site/blob/nope/a.html`);
    assert.equal(nob.status, 404);
    assert.match(nob.text, /브랜치를 찾을 수 없습니다/);
    const nor = await b.follow(`${s.origin}/org/nothing/blob/main/a.html`);
    assert.equal(nor.status, 404);
    assert.match(nor.text, /저장소를 찾을 수 없습니다/);
    const nof = await b.follow(`${s.origin}/org/site/blob/main/missing.html`);
    assert.equal(nof.status, 404);
    assert.match(nof.text, /파일이 없습니다/);
  });

  test('권한 없는 사용자는 private repo 를 볼 수 없다', async () => {
    const bob = await login('tok-bob');
    const r = await bob.follow(`${s.origin}/org/secret/blob/main/index.html`);
    assert.equal(r.status, 404);
    assert.doesNotMatch(r.text, /TOP SECRET/);
  });

  test('복사한 /_c/ 링크를 다른 사람이 열면 본인 권한으로 다시 확인한다', async () => {
    const alice = await login('tok-alice');
    const a = await alice.follow(`${s.origin}/org/secret/blob/main/index.html`);
    assert.match(a.text, /TOP SECRET/);
    const leaked = a.url;

    // bob 이 주소창에 붙여넣음 → 원래 주소로 돌려보내져서 404
    const bob = await login('tok-bob');
    const first = await bob.request(leaked);
    assert.equal(first.status, 302);
    assert.equal(first.headers.location, '/org/secret/blob/main/index.html');
    const final = await bob.follow(leaked);
    assert.equal(final.status, 404);
    assert.doesNotMatch(final.text, /TOP SECRET/);

    // 로그인하지 않은 사람이 주소창에 붙여넣음 → 원래 주소 → 로그인
    const anon = s.browser();
    const r = await anon.request(leaked);
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, '/org/secret/blob/main/index.html');
  });

  test('변조되거나 다른 서버 키로 만든 토큰은 거부', async () => {
    const b = await login();
    const r = await b.follow(`${s.origin}/org/site/blob/main/index.html`);
    const cap = capOf(r.url);
    const flipped = cap.slice(0, 30) + (cap[30] === 'A' ? 'B' : 'A') + cap.slice(31);
    const t = await b.request(`${s.origin}/_c/${flipped}/index.html`, { dest: 'script', cookies: false });
    assert.equal(t.status, 404);
    const other = await startStack({ mode: 'oauth', env: { SESSION_SECRET: 'another-secret-'.padEnd(48, 'y') } });
    try {
      const x = await b.request(`${other.origin}/_c/${cap}/index.html`, { dest: 'script', cookies: false });
      assert.equal(x.status, 404);
    } finally {
      await other.close();
    }
  });

  test('dot-segment·인코딩된 슬래시로 다른 API 에 닿지 못한다', async () => {
    const b = await login();
    const r = await b.follow(`${s.origin}/org/site/blob/main/docs/index.html`);
    const cap = capOf(r.url);
    const before = s.mock.state.requests.length;
    for (const evil of [
      `/_c/${cap}/docs/../../../../user`,
      `/_c/${cap}/docs/%2e%2e/%2e%2e/x`,
      `/_c/${cap}/..%2f..%2fuser`,
      `/_c/${cap}/docs%5c..%5cx`,
      `/org/site/blob/main/../../secret/blob/main/index.html`,
      `/org/site/blob/main/%2e%2e/x`,
    ]) {
      const x = await b.request(s.origin + evil, { dest: 'script', cookies: evil.startsWith('/org') });
      assert.equal(x.status, 400, evil);
    }
    // 조작된 경로는 GHE 에 한 번도 닿지 않아야 한다 (mock 은 정규화 전 원본 경로를 기록)
    assert.deepEqual(s.mock.state.requests.slice(before).map((q) => q.raw), []);
  });

  test('한글·공백 파일 이름', async () => {
    const b = await login();
    const r = await b.follow(`${s.origin}/org/site/blob/main/docs/${encodeURIComponent('한글 파일.html')}`);
    assert.equal(r.status, 200);
    assert.match(r.text, /한글/);
  });

  test('EUC-KR 문서에는 charset 을 붙이지 않는다', async () => {
    const b = await login();
    const r = await b.follow(`${s.origin}/org/site/blob/main/euckr.html`);
    assert.equal(r.headers['content-type'], 'text/html');
  });

  test('1MB 넘는 파일은 raw 로 받고, LFS 포인터는 안내한다', async () => {
    const b = await login();
    const big = await b.follow(`${s.origin}/org/site/blob/main/big.html`);
    assert.equal(big.status, 200);
    assert.equal(big.body.length, 1024 * 1024 + 10);
    assert.ok(s.mock.state.requests.some((q) => q.path.endsWith('/contents/big.html') && /raw/.test(q.accept)));
    const lfs = await b.follow(`${s.origin}/org/site/blob/main/lfs.bin`);
    assert.equal(lfs.status, 415);
    assert.match(lfs.text, /LFS/);
  });

  test('ETag 304, Range 206, HEAD, 캐시', async () => {
    const b = await login();
    const r = await b.follow(`${s.origin}/org/site/blob/main/video.mp4`);
    assert.equal(r.status, 200);
    const etag = r.headers.etag;
    assert.ok(etag);
    const cached = await b.request(r.url, { dest: 'video', cookies: false, headers: { 'if-none-match': etag } });
    assert.equal(cached.status, 304);
    const part = await b.request(r.url, { dest: 'video', cookies: false, headers: { range: 'bytes=2-5' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers['content-range'], 'bytes 2-5/10');
    assert.equal(part.text, '2345');
    const head = await b.request(r.url, { dest: 'video', cookies: false, method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers['content-length'], '10');
    assert.equal(head.body.length, 0);

    const count = () => s.mock.state.requests.filter((q) => q.path.endsWith('/contents/video.mp4')).length;
    const n = count();
    await b.request(r.url, { dest: 'video', cookies: false });
    assert.equal(count(), n, '두 번째부터는 캐시에서');
  });

  test('쿼리 문자열은 유지하고 GHE 의 ?plain=1 은 버린다', async () => {
    const b = await login();
    const r = await b.request(`${s.origin}/org/site/blob/main/index.html?tab=2&plain=1&q=a+b`);
    assert.equal(r.status, 302);
    assert.match(r.headers.location, /\/index\.html\?tab=2&q=a\+b$/);
  });

  test('go 링크에 GHE 전체 주소를 이어 붙인 경우', async () => {
    const b = s.browser();
    const r = await b.request(`${s.origin}/${s.gheOrigin}/org/site/blob/main/index.html`);
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, '/org/site/blob/main/index.html');
    // GHE 가 인코딩해 둔 #, ?, % 는 다시 풀지 않는다
    const enc = await b.request(`${s.origin}/${s.gheOrigin}/org/site/blob/main/C%23%20notes.html`);
    assert.equal(enc.headers.location, '/org/site/blob/main/C%23%20notes.html');
    const pct = await b.request(`${s.origin}/${s.gheOrigin}/org/site/blob/main/100%25.html`);
    assert.equal(pct.headers.location, '/org/site/blob/main/100%25.html');
    // 스킴 없이 호스트부터 붙인 경우, 스킴까지 인코딩된 경우
    const host = new URL(s.gheOrigin).host;
    const bare = await b.request(`${s.origin}/${host}/org/site/blob/main/index.html`);
    assert.equal(bare.headers.location, '/org/site/blob/main/index.html');
    const encoded = await b.request(`${s.origin}/${encodeURIComponent(`${s.gheOrigin}/org/site/blob/main/index.html`)}`);
    assert.equal(encoded.headers.location, '/org/site/blob/main/index.html');
  });

  test('구형 GHES: 1MB 넘는 파일의 JSON 요청이 403 too_large 면 raw 로 다시 받는다', async () => {
    const b = await login();
    s.mock.state.oldGhesTooLarge = true;
    try {
      const r = await b.follow(`${s.origin}/org/site/blob/main/big2.html`);
      assert.equal(r.status, 200);
      assert.equal(r.body.length, 1024 * 1024 + 20);
      assert.ok(s.mock.state.requests.some((q) => q.path.endsWith('/contents/big2.html') && /raw/.test(q.accept)));
    } finally {
      s.mock.state.oldGhesTooLarge = false;
    }
  });

  test('폴더를 가리키는 심볼릭 링크는 따라가고, 저장소 밖이면 거부', async () => {
    const b = await login();
    const r = await b.follow(`${s.origin}/org/site/tree/main/versions/latest`);
    assert.equal(r.status, 200);
    assert.match(r.url, /\/versions\/2\.3\/$/);
    assert.match(r.text, /v2\.3 docs/);
    const esc = await b.follow(`${s.origin}/org/site/blob/main/versions/escape`);
    assert.equal(esc.status, 415);
  });

  test('폴더는 index.html 을 직접 찾는다 (목록 API 를 거치지 않음)', async () => {
    const b = await login();
    const before = s.mock.state.requests.length;
    const r = await b.follow(`${s.origin}/org/site/tree/main/versions/2.3`);
    assert.equal(r.status, 200);
    assert.match(r.text, /v2\.3 docs/);
    const listing = s.mock.state.requests.slice(before).filter((q) => /\/contents\/versions\/2\.3$/.test(q.path));
    assert.equal(listing.length, 0, '폴더 목록은 요청하지 않음');
  });

  test('없는 폴더의 404 화면은 상위 폴더로 링크', async () => {
    const b = await login();
    const r = await b.follow(`${s.origin}/org/site/tree/main/nope`);
    assert.equal(r.status, 404);
    assert.match(r.text, /href="\.\.\/"/);
  });

  test('GHE 가 429 를 주면 Retry-After 를 전달하고 풀릴 때까지 다시 묻지 않는다', async () => {
    const t = await startStack({ mode: 'token' });
    try {
      t.mock.state.rateLimitNext = 1;
      const r = await t.browser().follow(`${t.origin}/org/site/blob/main/index.html`);
      assert.equal(r.status, 429);
      assert.equal(r.headers['retry-after'], '30');
      const before = t.mock.state.requests.length;
      const again = await t.browser().follow(`${t.origin}/org/site/blob/main/docs/index.html`);
      assert.equal(again.status, 429);
      assert.equal(t.mock.state.requests.length, before, '한도가 풀리기 전에는 GHE 를 다시 두드리지 않음');
    } finally {
      await t.close();
    }
  });

  test('16진수처럼 보이는 브랜치 이름(aaaa/x)은 짧은 SHA 보다 브랜치로 먼저 푼다', async () => {
    const b = await login();
    s.mock.state.repos['org/site'].refs['aaaa/x'] = s.mock.SHA_FEATURE;
    const r = await b.follow(`${s.origin}/org/site/blob/aaaa/x/docs/a.html`);
    assert.equal(r.status, 200);
    assert.match(r.text, /feature docs/);
  });

  test('원래 주소를 <script>/fetch 로 부르는 것은 막고, 이미지는 허용', async () => {
    const b = await login();
    const script = await b.request(`${s.origin}/org/site/blob/main/docs/app.js`, { dest: 'script' });
    assert.equal(script.status, 403);
    const fetchReq = await b.request(`${s.origin}/org/site/blob/main/docs/data.json`, { dest: 'empty' });
    assert.equal(fetchReq.status, 403);
    const img = await b.follow(`${s.origin}/org/site/blob/main/img/a.png`, { dest: 'image' });
    assert.equal(img.status, 200);
    assert.equal(img.headers['content-type'], 'image/png');
    // 쿠키 없는 <img> (샌드박스 문서 등) 는 로그인을 시작하지 않고 401
    const anonImg = await s.browser().request(`${s.origin}/org/site/blob/main/img/a.png`, { dest: 'image' });
    assert.equal(anonImg.status, 401);
    assert.equal(anonImg.headers['set-cookie'], undefined);
  });

  test('만료된 링크: 하위 리소스는 403, 문서는 원래 주소로', async () => {
    const b = await login();
    const r = await b.follow(`${s.origin}/org/site/blob/main/docs/index.html`);
    const saved = s.clock.t;
    try {
      s.clock.t += (s.cfg.capTtlSec + 5) * 1000;
      const css = await b.request(resolveRelative(r.url, 'style.css'), { dest: 'style', cookies: false });
      assert.equal(css.status, 403);
      const doc = await b.request(r.url);
      assert.equal(doc.status, 302);
      assert.equal(doc.headers.location, '/org/site/blob/main/docs/index.html');
    } finally {
      s.clock.t = saved;
    }
  });

  test('세션이 만료되면 다시 로그인한다', async () => {
    const b = await login();
    const saved = s.clock.t;
    try {
      s.clock.t += (s.cfg.sessionTtlSec + 5) * 1000;
      const r = await b.request(`${s.origin}/org/site/blob/main/index.html`);
      assert.equal(r.status, 302);
      assert.match(r.headers.location, /\/login\/oauth\/authorize/);
    } finally {
      s.clock.t = saved;
    }
  });

  test('GHE 가 토큰을 거부하면(401) 세션을 지우고 다시 로그인', async () => {
    s.mock.state.users['tok-temp'] = { id: 7, login: 'temp' };
    s.mock.state.repos['org/site'].readers.add(7);
    const b = await login('tok-temp');
    delete s.mock.state.users['tok-temp'];
    // (main 은 방금 캐시되었으니 아직 캐시되지 않은 브랜치로 요청)
    const r = await b.request(`${s.origin}/org/site/blob/feature/x/index.html`);
    assert.equal(r.status, 302);
    assert.match(r.headers.location, /\/login\/oauth\/authorize/);
    assert.match([].concat(r.headers['set-cookie']).join(';'), /hv_session=;/);
  });

  test('로그인 후 돌아갈 주소는 이 서비스 안으로만', async () => {
    const b = s.browser();
    s.mock.state.currentUserToken = 'tok-alice';
    const r = await b.follow(`${s.origin}/_/login?next=${encodeURIComponent('//evil.example/x')}`);
    assert.equal(r.status, 200);
    assert.equal(new URL(r.url).origin, s.origin);
    assert.equal(new URL(r.url).pathname, '/');
  });

  test('OAuth callback: state 위조·만료·nonce 불일치', async () => {
    const b = s.browser();
    const bad = await b.request(`${s.origin}/_/oauth/callback?code=x&state=forged`);
    assert.equal(bad.status, 400);

    // 정상 state 를 받아 두고 nonce 쿠키를 다른 값으로 바꿔치기
    const start = await b.request(`${s.origin}/org/site/blob/main/index.html`);
    const authorize = await b.request(start.headers.location, { dest: 'document' });
    const callback = authorize.headers.location;
    b.cookiesFor(new URL(s.origin).host).set('hv_login', 'X'.repeat(24));
    const r = await b.request(callback);
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, '/org/site/blob/main/index.html');
    assert.ok(!(r.headers['set-cookie'] || []).some((c) => c.startsWith('hv_session=') && !c.startsWith('hv_session=;')));

    // 쿠키 없이 callback → 쿠키 안내
    const noCookie = await s.browser().request(callback);
    assert.equal(noCookie.status, 400);
    assert.match(noCookie.text, /쿠키/);

    // GHE/IdP 로그인에 10분 넘게 걸림 → 만료 안내 + 원래 주소로 다시 시도
    const b2 = s.browser();
    const start2 = await b2.request(`${s.origin}/org/site/blob/main/docs/index.html`);
    const cb2 = (await b2.request(start2.headers.location)).headers.location;
    const saved = s.clock.t;
    try {
      s.clock.t += 601 * 1000;
      const late = await b2.request(cb2);
      assert.equal(late.status, 400);
      assert.match(late.text, /만료/);
      assert.match(late.text, /href="\/org\/site\/blob\/main\/docs\/index\.html"/);
    } finally {
      s.clock.t = saved;
    }
  });

  test('동시에 두 탭에서 로그인해도 둘 다 성공', async () => {
    s.mock.state.currentUserToken = 'tok-alice';
    const b = s.browser();
    const a1 = await b.request(`${s.origin}/org/site/blob/main/index.html`);
    const a2 = await b.request(`${s.origin}/org/site/blob/main/docs/index.html`);
    const cb1 = (await b.request(a1.headers.location)).headers.location;
    const cb2 = (await b.request(a2.headers.location)).headers.location;
    const r1 = await b.request(cb1);
    const r2 = await b.request(cb2);
    assert.equal(r1.headers.location, '/org/site/blob/main/index.html');
    assert.equal(r2.headers.location, '/org/site/blob/main/docs/index.html');
  });

  test('PUBLIC_URL 과 다른 호스트로 들어오면 PUBLIC_URL 에서 로그인을 시작', async () => {
    const port = new URL(s.origin).port;
    const r = await s.browser().request(`${s.origin}/org/site/blob/main/index.html`, { headers: { host: `localhost:${port}` } });
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, `${s.origin}/_/login?next=${encodeURIComponent('/org/site/blob/main/index.html')}`);
    assert.equal(r.headers['set-cookie'], undefined, '다른 호스트에 nonce 쿠키를 심지 않는다');
  });

  test('위키 iframe 안에서 로그인이 필요하면 새 창 안내', async () => {
    const r = await s.browser().request(`${s.origin}/org/site/blob/main/index.html`, { dest: 'iframe' });
    assert.equal(r.status, 401);
    assert.match(r.text, /target="_blank"/);
    assert.equal(r.headers['x-frame-options'], undefined);
    assert.doesNotMatch(r.headers['content-security-policy'], /frame-ancestors/);
  });

  test('로그아웃은 POST 만, GHE 토큰도 폐기한다', async () => {
    s.mock.state.users['tok-carol'] = { id: 3, login: 'carol' };
    s.mock.state.repos['org/site'].readers.add(3);
    const b = await login('tok-carol');
    const get = await b.request(`${s.origin}/_/logout`);
    assert.equal(get.status, 405);
    const post = await b.request(`${s.origin}/_/logout`, { method: 'POST' });
    assert.equal(post.status, 303);
    assert.ok(!b.cookiesFor(new URL(s.origin).host).has('hv_session'));
    for (let i = 0; i < 50 && !s.mock.state.revoked.includes('tok-carol'); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(s.mock.state.revoked.includes('tok-carol'));
  });

  test('로그아웃 POST 는 다른 사이트(사용자 페이지 폼 포함)에서 오면 거부', async () => {
    const b = await login();
    const cross = await b.request(`${s.origin}/_/logout`, { method: 'POST', headers: { 'sec-fetch-site': 'cross-site', origin: 'null' }, dest: null });
    assert.equal(cross.status, 403);
    assert.ok(b.cookiesFor(new URL(s.origin).host).has('hv_session'));
    // 오래된 브라우저(Sec-Fetch 없음)에서 다른 출처
    const old = await b.request(`${s.origin}/_/logout`, { method: 'POST', headers: { origin: 'https://evil.example' }, dest: null });
    assert.equal(old.status, 403);
  });

  test('첫 화면의 로그아웃 버튼(같은 출처, Origin: null 이어도)은 동작', async () => {
    s.mock.state.users['tok-dave'] = { id: 4, login: 'dave' };
    s.mock.state.repos['org/site'].readers.add(4);
    const b = await login('tok-dave');
    const r = await b.request(`${s.origin}/_/logout`, { method: 'POST', headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', origin: 'null' }, dest: null });
    assert.equal(r.status, 303);
    s.mock.state.currentUserToken = 'tok-alice';
  });

  test('/_c/ 의 오류 응답에도 CORS 헤더가 있다 (fetch 가 상태 코드를 볼 수 있게)', async () => {
    const b = await login();
    const r = await b.follow(`${s.origin}/org/site/blob/main/docs/index.html`);
    const miss = await b.request(resolveRelative(r.url, 'nope.json'), { dest: 'empty', cookies: false });
    assert.equal(miss.status, 404);
    assert.equal(miss.headers['access-control-allow-origin'], '*');
    const bad = await b.request(`${s.origin}/_c/garbage-token-garbage-token-garbage-token-xx/a.js`, { dest: 'script', cookies: false });
    assert.equal(bad.status, 404);
    assert.equal(bad.headers['access-control-allow-origin'], '*');
  });

  test('PDF 는 기본적으로 내려받기 + 샌드박스', async () => {
    const b = await login();
    const r = await b.follow(`${s.origin}/org/site/blob/main/doc.pdf`);
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'application/pdf');
    assert.equal(r.headers['content-disposition'], `attachment; filename="doc.pdf"; filename*=UTF-8''doc.pdf`);
    assert.match(r.headers['content-security-policy'], /^sandbox /);
  });

  test('Git LFS 파일은 미디어 호스트에서 실제 내용을 받는다', async () => {
    const b = await login();
    const r = await b.follow(`${s.origin}/org/site/blob/main/lfs.png`);
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'image/png');
    assert.equal(r.body[1], 0x50); // PNG 시그니처
  });

  test('NFD 로 커밋된 한글 파일명도 찾는다', async () => {
    const b = await login();
    const r = await b.follow(`${s.origin}/org/site/blob/main/docs/${encodeURIComponent('한글.html'.normalize('NFC'))}`);
    assert.equal(r.status, 200);
    assert.match(r.text, /nfd/);
  });

  test('콜백이 아닌 주소에 온 OAuth code+state 는 떼어 낸다', async () => {
    const b = await login();
    const code = '0123456789abcdef0123';
    const r = await b.request(`${s.origin}/org/site/blob/main/index.html?x=1&code=${code}&state=def`);
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, '/org/site/blob/main/index.html?x=1');
    const c = await b.request(`${s.origin}/_c/whatever/a.html?code=${code}&state=def`, { dest: 'document' });
    assert.equal(c.headers.location, '/_c/whatever/a.html');
    const evil = await b.request(`${s.origin}//evil.example/?code=${code}&state=2`);
    assert.equal(evil.status, 400);
    // 공격자는 state 를 빼고 보낼 수 있다: GitHub code 형식(16진수 20자)이면 state 없이도 뗀다
    const one = await b.request(`${s.origin}/org/site/blob/main/index.html?code=${code}`);
    assert.equal(one.headers.location, '/org/site/blob/main/index.html');
    const twice = await b.request(`${s.origin}/org/site/blob/main/index.html?code=&code=${code}&state=x`);
    assert.equal(twice.headers.location, '/org/site/blob/main/index.html');
    // 평범한 짧은 값(?state=CA&code=94105)은 그대로 둔다
    const plain = await b.request(`${s.origin}/org/site/blob/main/index.html?state=CA&code=94105`);
    assert.match(plain.headers.location, /\/_c\/.*\?state=CA&code=94105$/);
    // 점 세그먼트가 정리되며 //evil 이 되는 경우는 거부 (IE 처럼 정규화하지 않는 클라이언트)
    const dot = await b.request(`${s.origin}/%2e//evil.example/x?code=${code}&state=x`);
    assert.equal(dot.status, 400);
  });

  test('preflight OPTIONS 와 기타 메서드', async () => {
    const b = await login();
    const r = await b.follow(`${s.origin}/org/site/blob/main/docs/data.json`);
    const opt = await b.request(r.url, { method: 'OPTIONS', dest: 'empty', cookies: false, headers: { 'access-control-request-headers': 'x-foo' } });
    assert.equal(opt.status, 204);
    assert.equal(opt.headers['access-control-allow-origin'], '*');
    const post = await b.request(r.url, { method: 'POST', dest: 'empty' });
    assert.equal(post.status, 405);
  });

  test('접근 로그에 토큰과 OAuth code 가 남지 않는다', async () => {
    await login();
    const joined = s.logs.join('\n');
    assert.match(joined, /\/_c\/…\//);
    assert.doesNotMatch(joined, /\/_c\/[A-Za-z0-9_-]{40,}/);
    assert.doesNotMatch(joined, /code=code-/);
  });
});

describe('리뷰에서 나온 문제들', () => {
  test('한글이 들어간 next= 로 로그인해도 500 이 나지 않는다', async () => {
    const s = await startStack({ mode: 'oauth' });
    try {
      const next = `/org/site/blob/main/docs/${'한글 파일.html'}`;
      const r = await s.browser().follow(`${s.origin}/_/login?next=${encodeURIComponent(next)}`);
      assert.equal(r.status, 200, r.text);
      assert.match(r.text, /한글/);
    } finally {
      await s.close();
    }
  });

  test('동시에 메모리에 들고 있는 파일 총량을 넘으면 503', async () => {
    const s = await startStack({ mode: 'token', env: { MAX_INFLIGHT_MB: '1' } });
    try {
      const r = await s.browser().follow(`${s.origin}/org/site/blob/main/big.html`);
      assert.equal(r.status, 503);
      assert.equal(r.headers['retry-after'], '5');
      const small = await s.browser().follow(`${s.origin}/org/site/blob/main/index.html`);
      assert.equal(small.status, 200, '작은 파일은 그대로 된다 (한도가 새지 않음)');
    } finally {
      await s.close();
    }
  });

  test('없는 브랜치를 깊은 경로로 요청해도 GHE 호출은 몇 번뿐', async () => {
    const s = await startStack({ mode: 'token' });
    try {
      const before = s.mock.state.requests.length;
      const r = await s.browser().follow(`${s.origin}/org/site/blob/x1/a/b/c/d/e/f/g/h/i/j.html`);
      assert.equal(r.status, 404);
      assert.ok(s.mock.state.requests.length - before <= 3, `calls=${s.mock.state.requests.length - before}`);
      // 저장소가 없으면 더 빨리 끝난다
      const b2 = s.mock.state.requests.length;
      const r2 = await s.browser().follow(`${s.origin}/org/nothing/blob/x/a/b/c.html`);
      assert.equal(r2.status, 404);
      assert.match(r2.text, /저장소를 찾을 수 없습니다/);
      assert.ok(s.mock.state.requests.length - b2 <= 2);
    } finally {
      await s.close();
    }
  });

  test('/ 가 많이 들어간 브랜치 이름도 찾는다', async () => {
    const s = await startStack({ mode: 'token' });
    try {
      const deep = 'team/a/b/c/d/e/f/g/h/i/j';
      s.mock.state.repos['org/site'].refs[deep] = s.mock.SHA_FEATURE;
      const r = await s.browser().follow(`${s.origin}/org/site/blob/${deep}/docs/a.html`);
      assert.equal(r.status, 200);
      assert.match(r.text, /feature docs/);
    } finally {
      await s.close();
    }
  });

  test('REF_CACHE_SECONDS=0 이면 매번 최신 커밋', async () => {
    const s = await startStack({ mode: 'token', env: { REF_CACHE_SECONDS: '0' } });
    try {
      const b = s.browser();
      const a = await b.follow(`${s.origin}/org/site/blob/main/index.html`);
      assert.match(a.text, /홈/);
      s.mock.state.repos['org/site'].refs.main = s.mock.SHA_FEATURE;
      const c = await b.follow(`${s.origin}/org/site/blob/main/index.html`);
      assert.match(c.text, /feature/);
    } finally {
      await s.close();
    }
  });
});

// 응답이 정해진 시간 안에 오지 않으면 실패 (GHE 슬롯 누수로 서비스가 멈추는지 확인)
function within(ms, p) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`no response within ${ms}ms (hang)`)), ms))]);
}

describe('2차 리뷰에서 나온 문제들', () => {
  test('구형 GHES 대체 경로에서 메모리 한도로 거절해도 GHE 슬롯이 새지 않는다', async () => {
    const s = await startStack({ mode: 'token', env: { MAX_INFLIGHT_MB: '1', GHE_CONCURRENCY: '1' } });
    try {
      s.mock.state.oldGhesTooLarge = true;
      for (let i = 0; i < 3; i++) {
        const r = await within(5000, s.browser().follow(`${s.origin}/org/site/blob/main/big.html`));
        assert.equal(r.status, 503);
      }
      const ok = await within(5000, s.browser().follow(`${s.origin}/org/site/blob/main/index.html`));
      assert.equal(ok.status, 200);
    } finally {
      await s.close();
    }
  });

  test('LFS 실제 크기만큼 메모리 한도를 예약한다', async () => {
    const s = await startStack({ mode: 'token', env: { MAX_INFLIGHT_MB: '1' } });
    try {
      const r = await s.browser().follow(`${s.origin}/org/site/blob/main/lfs-big.mp4`);
      assert.equal(r.status, 503);
      assert.ok(!s.mock.state.requests.some((q) => q.path.startsWith('/media/') && q.path.endsWith('lfs-big.mp4')), '내려받기 전에 거절');
    } finally {
      await s.close();
    }
  });

  test('LFS 미디어 서버의 일시 장애는 캐시되지 않는다', async () => {
    const s = await startStack({ mode: 'token' });
    try {
      s.mock.state.mediaFailNext = 1;
      const first = await s.browser().follow(`${s.origin}/org/site/blob/main/lfs2.png`);
      assert.equal(first.status, 502);
      const again = await s.browser().follow(`${s.origin}/org/site/blob/main/lfs2.png`);
      assert.equal(again.status, 200);
      assert.equal(again.headers['content-type'], 'image/png');
    } finally {
      await s.close();
    }
  });

  test('429 를 받은 뒤에는 줄 서 있던 요청도 GHE 를 두드리지 않는다', async () => {
    const s = await startStack({ mode: 'token', env: { GHE_CONCURRENCY: '1' } });
    try {
      const b = s.browser();
      const r = await b.follow(`${s.origin}/org/site/blob/main/docs/index.html`);
      const before = s.mock.state.requests.filter((q) => q.path.startsWith('/api/v3/')).length;
      s.mock.state.rateLimitNext = 1000;
      s.mock.state.delayMs = 50;
      const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
      const results = await Promise.all(names.map((n) => b.request(resolveRelative(r.url, `${n}.json`), { dest: 'empty', cookies: false })));
      assert.ok(results.every((x) => x.status === 429));
      const calls = s.mock.state.requests.filter((q) => q.path.startsWith('/api/v3/')).length - before;
      assert.ok(calls <= 2, `GHE calls after 429: ${calls}`);
    } finally {
      await s.close();
    }
  });

  test('링크 토큰 속 GHE 토큰이 죽어도 리소스 요청은 보는 사람의 세션을 지우지 않는다', async () => {
    const s = await startStack({ mode: 'oauth' });
    try {
      s.mock.state.users['tok-carol'] = { id: 3, login: 'carol' };
      s.mock.state.repos['org/site'].readers.add(3);
      s.mock.state.currentUserToken = 'tok-carol';
      const carol = s.browser();
      const page = await carol.follow(`${s.origin}/org/site/blob/main/docs/index.html`);
      delete s.mock.state.users['tok-carol']; // carol 의 토큰 폐기
      s.mock.state.currentUserToken = 'tok-alice';
      const alice = s.browser();
      await alice.follow(`${s.origin}/org/site/blob/main/index.html`);
      // 같은 사이트의 다른 페이지가 <img src=carol의 링크> 로 alice 를 로그아웃시키려는 시도
      const img = await alice.request(resolveRelative(page.url, 'not-cached-yet.png'), { dest: 'image' });
      assert.equal(img.status, 401);
      assert.equal(img.headers['set-cookie'], undefined);
      assert.ok(alice.cookiesFor(new URL(s.origin).host).has('hv_session'));
    } finally {
      await s.close();
    }
  });

  test('없는 파일 화면은 커밋을 보여주고 최신 커밋으로 다시 여는 링크를 준다', async () => {
    const s = await startStack({ mode: 'token' });
    try {
      const r = await s.browser().follow(`${s.origin}/org/site/blob/main/reports/r9.html`);
      assert.equal(r.status, 404);
      assert.match(r.text, /main@aaaaaaa/);
      assert.match(r.text, /href="\/org\/site\/blob\/main\/reports\/r9\.html"[^>]*>최신 커밋에서 다시 열기/);
      const dir = await s.browser().follow(`${s.origin}/org/site/tree/main/reports`);
      assert.match(dir.text, /main@aaaaaaa/);
      assert.match(dir.text, /최신 커밋으로 다시 열기/);
    } finally {
      await s.close();
    }
  });

  test('이미 로그인된 상태로 /_/login 에 오면 GHE 에 다녀오지 않는다 (토큰 낭비 방지)', async () => {
    const s = await startStack({ mode: 'oauth' });
    try {
      const b = s.browser();
      await b.follow(`${s.origin}/org/site/blob/main/index.html`);
      const exchanges = () => s.mock.state.requests.filter((q) => q.path === '/login/oauth/access_token').length;
      const n = exchanges();
      const port = new URL(s.origin).port;
      for (let i = 0; i < 3; i++) {
        // 짧은 호스트로 들어옴 → PUBLIC_URL 의 /_/login → 이미 로그인되어 있으니 바로 돌아감
        // (짧은 호스트에는 쿠키가 없으므로 쿠키 없이 보낸다)
        const r1 = await b.request(`${s.origin}/org/site/blob/main/index.html`, { headers: { host: `localhost:${port}` }, cookies: false });
        assert.match(r1.headers.location, /\/_\/login\?next=/);
        const r2 = await b.request(r1.headers.location);
        assert.equal(r2.headers.location, '/org/site/blob/main/index.html');
      }
      assert.equal(exchanges(), n);
    } finally {
      await s.close();
    }
  });

  test('https 주소인데 앞단이 http 로 넘기면 https 로 보낸다 (Secure 쿠키가 버려지지 않게)', async () => {
    const s = await startStack({ mode: 'oauth', env: { PUBLIC_URL: 'https://htmlview.example.com' } });
    try {
      const r = await s.browser().request(`${s.origin}/org/site/blob/main/index.html`, { headers: { host: 'htmlview.example.com', 'x-forwarded-proto': 'http' } });
      assert.equal(r.status, 302);
      assert.equal(r.headers.location, 'https://htmlview.example.com/org/site/blob/main/index.html');
      const secure = await s.browser().request(`${s.origin}/org/site/blob/main/index.html`, { headers: { host: 'htmlview.example.com', 'x-forwarded-proto': 'https' } });
      assert.match(secure.headers.location, /\/login\/oauth\/authorize/);
      assert.match(secure.headers['set-cookie'].join(';'), /__Host-hv_login=.*Secure/);
    } finally {
      await s.close();
    }
  });

  test('접근 로그는 어느 경로든 code·state 값을 가린다', async () => {
    const { redactUrl } = await import('../src/app.js');
    assert.equal(redactUrl('/_/oauth/callback/x?code=a1b2c3d4e5f6a7b8c9d0&state=xyz'), '/_/oauth/callback/x?code=…&state=…');
    assert.equal(redactUrl('/org/site/blob/main/index.html?a=1&code=abc&state=def#h'), '/org/site/blob/main/index.html?a=1&code=…&state=…#h');
  });
});

describe('보안 헤더 일괄 점검 (모든 경로·상태 코드)', () => {
  // 사용자 바이트가 담길 수 있는 HTML 응답은 반드시 sandbox CSP 이거나, 스크립트를 전부 막는 서비스 화면 CSP 여야 한다.
  function assertSafe(label, r) {
    const ct = r.headers['content-type'] || '';
    const csp = r.headers['content-security-policy'] || '';
    assert.equal(r.headers['x-content-type-options'], 'nosniff', `${label}: nosniff`);
    if (/\/_c\//.test(r.url)) {
      for (const h of ['cross-origin-opener-policy', 'cross-origin-resource-policy', 'cross-origin-embedder-policy', 'x-frame-options']) {
        assert.equal(r.headers[h], undefined, `${label}: /_c/ 응답에 ${h} 가 있으면 안 됨`);
      }
      assert.equal(r.headers['access-control-allow-origin'], '*', `${label}: ACAO`);
    }
    if (/html|svg|xml/.test(ct)) {
      assert.ok(csp.startsWith('sandbox ') || /default-src 'none'/.test(csp), `${label}: HTML 인데 안전한 CSP 가 없음 (${csp})`);
      if (!csp.startsWith('sandbox')) {
        assert.doesNotMatch(csp, /script-src/, `${label}: 서비스 화면에서 스크립트 허용`);
        assert.equal(r.headers['cross-origin-opener-policy'], 'same-origin', `${label}: 서비스 화면 COOP`);
        assert.equal(r.headers['x-frame-options'], 'DENY', `${label}: 서비스 화면 XFO`);
      } else {
        assert.equal(r.headers['cross-origin-opener-policy'], undefined, `${label}: sandbox + COOP 는 네트워크 오류`);
      }
    }
    if ([301, 302, 303, 307, 308].includes(r.status)) {
      assert.equal(r.headers['cache-control'], 'no-store', `${label}: 리다이렉트는 캐시 금지`);
      assert.doesNotMatch(r.headers.location || '', /[^\x21-\x7e]/, `${label}: Location 은 ASCII`);
    }
  }

  test('모든 응답이 규칙을 지킨다', async () => {
    const s = await startStack({ mode: 'oauth' });
    try {
      const b = s.browser();
      s.mock.state.currentUserToken = 'tok-alice';
      const home = await b.follow(`${s.origin}/org/site/blob/main/docs/index.html`);
      const cap = capOf(home.url);
      const c = (p) => `${s.origin}/_c/${cap}/${p}`;
      const cases = [
        ['첫 화면', `${s.origin}/`],
        ['잘못된 url', `${s.origin}/?url=${encodeURIComponent('https://evil.example/<script>')}`],
        ['헬스체크', `${s.origin}/_/healthz`],
        ['robots', `${s.origin}/robots.txt`],
        ['favicon', `${s.origin}/favicon.ico`],
        ['없는 내부 경로', `${s.origin}/_/nope`],
        ['없는 브랜치', `${s.origin}/org/site/blob/%3Cb%3E/a.html`],
        ['없는 저장소', `${s.origin}/org/nothing/blob/main/a.html`],
        ['지원 안 하는 경로', `${s.origin}/org/site/issues/1`],
        ['dot-segment', `${s.origin}/org/site/blob/main/%2e%2e/x`],
        ['너무 긴 주소', `${s.origin}/${'a'.repeat(5000)}`],
        ['콜백 state 위조', `${s.origin}/_/oauth/callback?state=bad&code=1`],
        ['원래 주소 → 리다이렉트', `${s.origin}/org/site/blob/main/docs/${encodeURIComponent('한글 파일.html')}`],
        ['code+state 제거', `${s.origin}/org/site/blob/main/a.html?code=1&state=2`],
        ['토큰 위조', `${s.origin}/_c/${'A'.repeat(60)}/a.html`],
        ['HTML', c('docs/index.html')],
        ['CSS', c('docs/style.css')],
        ['PNG', c('img/a.png')],
        ['JSON', c('docs/data.json')],
        ['폴더 리다이렉트', c('reports')],
        ['폴더 목록', c('reports/')],
        ['없는 파일', c('missing.html')],
        ['LFS 실패', c('lfs.bin')],
        ['PDF', c('doc.pdf')],
        ['EUC-KR', c('euckr.html')],
        ['파일에 슬래시', c('index.html/')],
      ];
      for (const [label, url] of cases) {
        for (const dest of ['document', 'script', null]) {
          const r = await b.request(url, { dest });
          assertSafe(`${label} [${dest}]`, r);
        }
      }
      // 특수 상태 코드
      const etag = (await b.request(c('video.mp4'), { dest: 'video' })).headers.etag;
      assertSafe('304', await b.request(c('video.mp4'), { dest: 'video', headers: { 'if-none-match': etag } }));
      assertSafe('206', await b.request(c('video.mp4'), { dest: 'video', headers: { range: 'bytes=0-1' } }));
      assertSafe('416', await b.request(c('video.mp4'), { dest: 'video', headers: { range: 'bytes=99-' } }));
      assertSafe('HEAD', await b.request(c('docs/index.html'), { method: 'HEAD' }));
      assertSafe('OPTIONS', await b.request(c('docs/data.json'), { method: 'OPTIONS', dest: 'empty' }));
      assertSafe('POST', await b.request(c('docs/data.json'), { method: 'POST', dest: 'empty' }));
      assertSafe('IE 모드', await b.request(c('docs/index.html'), { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Trident/7.0; rv:11.0) like Gecko' } }));
      const saved = s.clock.t;
      s.clock.t += (s.cfg.capTtlSec + 5) * 1000;
      assertSafe('만료 문서', await b.request(c('docs/index.html')));
      assertSafe('만료 리소스', await b.request(c('docs/style.css'), { dest: 'style' }));
      s.clock.t = saved;
      assertSafe('로그인 안 함', await s.browser().request(`${s.origin}/org/site/blob/main/a.html`));
    } finally {
      await s.close();
    }
  });
});

describe('운영 편의', () => {
  let s;
  before(async () => {
    s = await startStack({ mode: 'oauth' });
  });
  after(() => s.close());

  test('같은 사람이 같은 커밋을 다시 열면 같은 링크 토큰 (브라우저 캐시용)', async () => {
    const b = s.browser();
    s.mock.state.currentUserToken = 'tok-alice';
    await b.follow(`${s.origin}/org/site/blob/main/index.html`);
    const a = await b.request(`${s.origin}/org/site/blob/main/docs/index.html`);
    const c = await b.request(`${s.origin}/org/site/blob/main/docs/index.html`);
    assert.equal(capOf(a.headers.location), capOf(c.headers.location));
    // 다른 사람은 다른 토큰
    s.mock.state.currentUserToken = 'tok-bob';
    const bob = s.browser();
    await bob.follow(`${s.origin}/org/site/blob/main/index.html`);
    const d = await bob.request(`${s.origin}/org/site/blob/main/docs/index.html`);
    assert.notEqual(capOf(a.headers.location), capOf(d.headers.location));
    s.mock.state.currentUserToken = 'tok-alice';
  });

  test('IE 모드(Trident)에는 콘텐츠를 보여주지 않는다', async () => {
    const b = s.browser();
    const r = await b.follow(`${s.origin}/org/site/blob/main/index.html`);
    const ie = await b.request(r.url, { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; WOW64; Trident/7.0; rv:11.0) like Gecko' } });
    assert.equal(ie.status, 403);
    assert.match(ie.text, /Edge 또는 Chrome/);
    assert.equal(r.headers['x-content-security-policy'], 'sandbox allow-scripts allow-forms allow-popups');
  });

  test('Sec-Fetch 가 없는 HTML 요청(미리보기 봇 등)은 세션 없으면 원래 주소로, 리소스는 토큰만으로', async () => {
    const b = s.browser();
    const r = await b.follow(`${s.origin}/org/site/blob/main/docs/index.html`);
    const bot = s.browser();
    const page = await bot.request(r.url, { dest: null, headers: { accept: 'text/html,application/xhtml+xml' } });
    assert.equal(page.status, 302);
    assert.equal(page.headers.location, '/org/site/blob/main/docs/index.html');
    const css = await bot.request(resolveRelative(r.url, 'style.css'), { dest: null, headers: { accept: 'text/css,*/*;q=0.1' } });
    assert.equal(css.status, 200);
  });

  test('이미 로그인된 상태에서 쓴 OAuth code 가 다시 오면 그냥 돌려보낸다', async () => {
    const b = s.browser();
    const start = await b.request(`${s.origin}/org/site/blob/main/index.html`);
    const authorize = await b.request(start.headers.location);
    const callback = authorize.headers.location;
    const first = await b.request(callback);
    assert.equal(first.status, 302);
    const again = await b.request(callback);
    assert.equal(again.status, 302);
    assert.equal(again.headers.location, '/org/site/blob/main/index.html');
  });

  test('감사 로그: 누가 어떤 파일을 열었는지 한 줄', async () => {
    const b = s.browser();
    await b.follow(`${s.origin}/org/site/blob/main/reports/r1.html`);
    assert.ok(s.logs.some((l) => /^\[열람\] user=alice repo=org\/site ref=main sha=aaaaaaaaaaaa path=\/reports\/r1\.html$/.test(l)), s.logs.join('\n'));
  });
});

describe('공용 토큰 모드', () => {
  let s;
  before(async () => {
    s = await startStack({ mode: 'token' });
  });
  after(() => s.close());

  test('로그인 없이 바로 열린다', async () => {
    const b = s.browser();
    const r = await b.follow(`${s.origin}/org/site/blob/main/docs/index.html`);
    assert.equal(r.status, 200);
    assert.match(r.text, /<h1>문서<\/h1>/);
    assert.ok(r.chain.every((c) => !c.location || !c.location.includes('/login/oauth')));
    assert.ok(s.mock.state.requests.every((q) => !q.auth || q.auth === 'Bearer tok-svc'));
    // 공용 토큰은 링크 토큰에 들어가지 않는다 (사용자 토큰 없음)
    const css = await b.request(resolveRelative(r.url, 'style.css'), { dest: 'style', cookies: false });
    assert.equal(css.status, 200);
  });

  test('봇이 볼 수 없는 저장소는 404', async () => {
    const r = await s.browser().follow(`${s.origin}/org/secret/blob/main/index.html`);
    assert.equal(r.status, 404);
  });

  test('/_/login 과 callback 은 쓰지 않는다', async () => {
    const b = s.browser();
    assert.equal((await b.request(`${s.origin}/_/login`)).status, 302);
    assert.equal((await b.request(`${s.origin}/_/oauth/callback?code=1&state=2`)).status, 404);
  });
});
