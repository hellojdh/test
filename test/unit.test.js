import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCookies, parseRange, redactUrl, requestKind, splitTarget } from '../src/app.js';
import { LruCache } from '../src/cache.js';
import { deriveApiUrl, loadConfig } from '../src/config.js';
import { contentHeaders, contentTypeFor } from '../src/content.js';
import { deriveKeys, seal, unseal } from '../src/crypto.js';
import { canonicalPath, isSafeReturnPath, splitPath, toViewerPath } from '../src/paths.js';

const cfg = { gheHost: 'github.corp.com', publicUrl: 'https://htmlview.corp.com', publicHost: 'htmlview.corp.com' };

test('toViewerPath: GHE 주소 형태별 변환', () => {
  const cases = [
    ['https://github.corp.com/org/repo/blob/main/docs/index.html', '/org/repo/blob/main/docs/index.html'],
    ['github.corp.com/org/repo/blob/main/a.html', '/org/repo/blob/main/a.html'],
    ['https://github.corp.com/org/repo/tree/main/docs', '/org/repo/tree/main/docs/'],
    ['https://github.corp.com/org/repo/raw/main/a.html', '/org/repo/raw/main/a.html'],
    ['https://github.corp.com/raw/org/repo/main/a.html', '/org/repo/blob/main/a.html'],
    ['https://raw.github.corp.com/org/repo/main/a.html?token=ABC', '/org/repo/blob/main/a.html'],
    ['https://github.corp.com/org/repo', '/org/repo'],
    ['https://github.corp.com/org/repo.git', '/org/repo'],
    ['https://github.corp.com/org/repo/blob/main/a.html#L10-L20', '/org/repo/blob/main/a.html'],
    ['https://github.corp.com/org/repo/blob/main/a.html#section', '/org/repo/blob/main/a.html#section'],
    ['https://github.corp.com/org/repo/blame/main/a.html', '/org/repo/blob/main/a.html'],
    ['https://github.corp.com/org/repo/blob/main/%ED%95%9C%EA%B8%80%20a.html', '/org/repo/blob/main/%ED%95%9C%EA%B8%80%20a.html'],
    ['https://htmlview.corp.com/org/repo/blob/main/a.html', '/org/repo/blob/main/a.html'],
    ['/org/repo/blob/main/a.html', '/org/repo/blob/main/a.html'],
  ];
  for (const [input, want] of cases) assert.equal(toViewerPath(input, cfg).path, want, input);
});

test('toViewerPath: 거부해야 하는 주소', () => {
  for (const input of [
    '',
    'https://evil.com/org/repo/blob/main/a.html',
    'https://github.corp.com/org',
    'https://github.corp.com/org/repo/issues/1',
    'https://github.corp.com/org/repo/blob/main/a%2Fb.html',
    'https://htmlview.corp.com/_c/abc/a.html',
    'javascript:alert(1)',
  ]) {
    assert.ok(toViewerPath(input, cfg).error, `should reject: ${input}`);
  }
});

test('github.com / ghe.com 의 raw 호스트와 API 주소', () => {
  const gh = { gheHost: 'github.com', publicUrl: 'https://x', publicHost: 'x' };
  assert.equal(toViewerPath('https://raw.githubusercontent.com/o/r/main/a.html', gh).path, '/o/r/blob/main/a.html');
  assert.equal(deriveApiUrl('https://github.com'), 'https://api.github.com');
  assert.equal(deriveApiUrl('https://acme.ghe.com'), 'https://api.acme.ghe.com');
  assert.equal(deriveApiUrl('https://github.corp.com'), 'https://github.corp.com/api/v3');
});

test('splitPath: dot-segment, 인코딩된 슬래시, 제어문자 거부', () => {
  assert.deepEqual(splitPath('/a/b%20c/'), { segments: ['a', 'b c'], trailingSlash: true });
  assert.deepEqual(splitPath('/'), { segments: [], trailingSlash: true });
  for (const bad of ['/a/../b', '/a/%2e%2e/b', '/a/./b', '/a/%2E/b', '/a//b', '/a/b%2Fc', '/a/b%5Cc', '/a/%00', '/a/%E0%A4%A', 'a/b']) {
    assert.equal(splitPath(bad), null, bad);
  }
});

test('canonicalPath 는 브랜치의 / 를 유지하고 각 부분을 인코딩한다', () => {
  assert.equal(canonicalPath('o', 'r', 'feature/x', ['docs', 'a b.html'], false), '/o/r/blob/feature/x/docs/a%20b.html');
  assert.equal(canonicalPath('o', 'r', 'main', ['docs'], true), '/o/r/tree/main/docs/');
  assert.equal(canonicalPath('o', 'r', 'main', [], true), '/o/r/tree/main');
});

test('isSafeReturnPath: open redirect 방지', () => {
  assert.ok(isSafeReturnPath('/org/repo/blob/main/a.html?x=1'));
  for (const bad of ['//evil.com', '/\\evil.com', 'https://evil.com', 'evil', '', '/a\nb', null]) {
    assert.ok(!isSafeReturnPath(bad), String(bad));
  }
});

test('seal/unseal: 용도가 다르거나 변조되면 열리지 않는다', () => {
  const k = deriveKeys('s'.repeat(40));
  const t = seal(k.cap, 'cap', { a: 1 });
  assert.deepEqual(unseal(k.cap, 'cap', t), { a: 1 });
  assert.equal(unseal(k.cap, 'session', t), null);
  assert.equal(unseal(k.session, 'cap', t), null);
  const flipped = t.slice(0, -2) + (t.at(-2) === 'A' ? 'B' : 'A') + t.at(-1);
  assert.equal(unseal(k.cap, 'cap', flipped), null);
  assert.equal(unseal(k.cap, 'cap', 'garbage'), null);
  assert.equal(unseal(deriveKeys('t'.repeat(40)).cap, 'cap', t), null);
});

test('contentTypeFor: charset 판단', () => {
  assert.equal(contentTypeFor('a.html', Buffer.from('<p>한글</p>')), 'text/html; charset=utf-8');
  assert.equal(contentTypeFor('a.html', Buffer.from('<meta charset="euc-kr"><p>\xc7\xd1</p>', 'latin1')), 'text/html');
  assert.equal(contentTypeFor('a.html', Buffer.from([0xc7, 0xd1, 0xb1, 0xdb])), 'text/html');
  assert.equal(contentTypeFor('a.html', Buffer.from('﻿<p>x</p>')), 'text/html');
  assert.equal(contentTypeFor('a.css', Buffer.from('@charset "euc-kr"; a{}')), 'text/css');
  assert.equal(contentTypeFor('a.svg', Buffer.from('<svg/>')), 'image/svg+xml; charset=utf-8');
  assert.equal(contentTypeFor('a.png', Buffer.from([0x89, 0x50])), 'image/png');
  assert.equal(contentTypeFor('Makefile', Buffer.from('all:\n')), 'text/plain; charset=utf-8');
  assert.equal(contentTypeFor('blob.bin', Buffer.from([0, 1, 2])), 'application/octet-stream');
  assert.equal(contentTypeFor('A.HTML', Buffer.from('x')), 'text/html; charset=utf-8');
  // <head> 가 길어서 1024 바이트 뒤에 meta 가 있어도 문서의 선언을 존중
  const longHead = Buffer.from(`<html><head><title>${'x'.repeat(2000)}</title><meta http-equiv="Content-Type" content="text/html; charset=euc-kr"></head><body>\xc7\xd1</body>`, 'latin1');
  assert.equal(contentTypeFor('a.html', longHead), 'text/html');
  // 주석 안의 meta 나 body 뒤의 meta 는 선언이 아님
  assert.equal(contentTypeFor('a.html', Buffer.from('<!-- <meta charset="euc-kr"> --><p>한글</p>')), 'text/html; charset=utf-8');
  assert.equal(contentTypeFor('a.html', Buffer.from('<body><p>한글</p><meta charset="x">')), 'text/html; charset=utf-8');
  // 표시 없는 EUC-KR: 기본은 charset 없음, LEGACY_CHARSET 이 있으면 그 값
  const euckr = Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]);
  assert.equal(contentTypeFor('a.txt', euckr), 'text/plain');
  assert.equal(contentTypeFor('a.txt', euckr, { legacyCharset: 'euc-kr' }), 'text/plain; charset=euc-kr');
  assert.equal(contentTypeFor('noext', euckr, { legacyCharset: 'euc-kr' }), 'text/plain; charset=euc-kr');
  assert.equal(contentTypeFor('a.html', Buffer.from([0xff, 0xff, 0xff]), { legacyCharset: 'euc-kr' }), 'text/html');
});

test('dropParams 는 나머지 쿼리를 원문대로 둔다', async () => {
  const { dropParams } = await import('../src/app.js');
  assert.equal(dropParams('a=1&code=x&b=%20+&state=y', ['code', 'state']), 'a=1&b=%20+');
  assert.equal(dropParams('c%6Fde=x&a', ['code']), 'a');
  assert.equal(dropParams('', ['code']), '');
});

test('LEGACY_CHARSET 검증', () => {
  const base = { GHE_URL: 'https://g.corp', GHE_TOKEN: 't', SESSION_SECRET: 'x'.repeat(32), PUBLIC_URL: 'http://localhost:8080' };
  assert.equal(loadConfig({ ...base, LEGACY_CHARSET: 'EUC-KR' }).cfg.legacyCharset, 'euc-kr');
  assert.equal(loadConfig({ ...base, LEGACY_CHARSET: 'windows-949' }).cfg.legacyCharset, 'euc-kr');
  assert.ok(loadConfig({ ...base, LEGACY_CHARSET: 'nope' }).errors.length > 0);
});

test('contentHeaders: 샌드박스에 allow-same-origin 이 없고, PDF 는 기본 내려받기', () => {
  const h = contentHeaders('text/html');
  assert.match(h['Content-Security-Policy'], /^sandbox /);
  assert.doesNotMatch(h['Content-Security-Policy'], /allow-same-origin|allow-top-navigation(?!-by-user-activation)|allow-storage-access/);
  assert.match(h['Content-Security-Policy'], /allow-popups-to-escape-sandbox/);
  assert.equal(h['X-Content-Type-Options'], 'nosniff');
  assert.equal(h['Referrer-Policy'], 'no-referrer');
  assert.equal(h['Cross-Origin-Opener-Policy'], undefined, 'sandbox + COOP 는 네트워크 오류가 된다');
  assert.equal(h['Cross-Origin-Resource-Policy'], undefined, 'CORP same-* 는 opaque 문서의 하위 리소스를 막는다');
  assert.equal(contentHeaders('image/svg+xml')['Content-Security-Policy'].startsWith('sandbox'), true);
  const pdf = contentHeaders('application/pdf', { fileName: '보고서 1.pdf' });
  assert.match(pdf['Content-Security-Policy'], /^sandbox /);
  assert.equal(pdf['Content-Disposition'], `attachment; filename="___ 1.pdf"; filename*=UTF-8''%EB%B3%B4%EA%B3%A0%EC%84%9C%201.pdf`);
  assert.equal(contentHeaders('application/octet-stream', { fileName: "a'(b).bin" })['Content-Disposition'], `attachment; filename="a'(b).bin"; filename*=UTF-8''a%27%28b%29.bin`);
  assert.match(h['X-Content-Security-Policy'], /^sandbox /);
  const inline = contentHeaders('application/pdf', { pdfInline: true });
  assert.equal(inline['Content-Security-Policy'], undefined);
  assert.equal(inline['Content-Disposition'], undefined);
});

test('parseRange', () => {
  assert.deepEqual(parseRange('bytes=0-3', 10), [0, 3]);
  assert.deepEqual(parseRange('bytes=5-', 10), [5, 9]);
  assert.deepEqual(parseRange('bytes=-3', 10), [7, 9]);
  assert.deepEqual(parseRange('bytes=8-100', 10), [8, 9]);
  assert.equal(parseRange('bytes=10-', 10), 'invalid');
  assert.equal(parseRange('bytes=5-2', 10), 'invalid');
  assert.equal(parseRange('bytes=0-1,4-5', 10), null);
  assert.equal(parseRange(undefined, 10), null);
});

test('requestKind: Sec-Fetch-* 해석', () => {
  const k = (h) => requestKind({ headers: h });
  assert.equal(k({ 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' }), 'document');
  assert.equal(k({ 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate' }), 'frame');
  assert.equal(k({ 'sec-fetch-dest': 'script', 'sec-fetch-mode': 'no-cors' }), 'subresource');
  assert.equal(k({ 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' }), 'subresource');
  assert.equal(k({ 'sec-fetch-mode': 'navigate' }), 'document');
  assert.equal(k({}), 'unknown');
});

test('splitTarget 은 경로를 정규화하지 않는다', () => {
  assert.deepEqual(splitTarget('/a/../b?x=1'), { rawPath: '/a/../b', search: 'x=1' });
  assert.equal(splitTarget('*'), null);
});

test('parseCookies / redactUrl', () => {
  assert.deepEqual(parseCookies('a=1; b=x=y; a=2'), { a: '1', b: 'x=y' });
  assert.equal(redactUrl('/_c/SECRETTOKEN/docs/a.html?x'), '/_c/…/docs/a.html?x');
  assert.equal(redactUrl('/_/oauth/callback?code=abc&state=def'), '/_/oauth/callback?…');
});

test('LruCache: 바이트 한도와 만료', () => {
  let t = 0;
  const c = new LruCache({ maxBytes: 10, now: () => t });
  c.set('a', 1, { size: 4 });
  c.set('b', 2, { size: 4 });
  c.get('a');
  c.set('c', 3, { size: 4 }); // b 가 가장 오래 안 쓰였으므로 빠진다
  assert.equal(c.get('b'), undefined);
  assert.equal(c.get('a'), 1);
  c.set('d', 4, { size: 1, ttlMs: 5 });
  t = 10;
  assert.equal(c.get('d'), undefined);
  c.set('huge', 5, { size: 11 });
  assert.equal(c.get('huge'), undefined);
});

test('loadConfig: 필수 값 검사', () => {
  assert.ok(loadConfig({}).errors.length > 0);
  const ok = loadConfig({ GHE_URL: 'https://github.corp.com', GHE_TOKEN: 't', SESSION_SECRET: 'x'.repeat(32), PUBLIC_URL: 'https://hv.corp.com' });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.cfg.authMode, 'token');
  assert.equal(ok.cfg.apiUrl, 'https://github.corp.com/api/v3');
  assert.equal(ok.cfg.cookieSecure, true);
  assert.ok(loadConfig({ GHE_URL: 'https://g', OAUTH_CLIENT_ID: 'a', SESSION_SECRET: 'short' }).errors.length >= 2);
  // 0 이면 무한 루프·즉시 실패가 되는 값들은 거부
  const base = { GHE_URL: 'https://g.corp', GHE_TOKEN: 't', SESSION_SECRET: 'x'.repeat(32), PUBLIC_URL: 'http://localhost:8080' };
  for (const k of ['LINK_TTL_SECONDS', 'SESSION_TTL_SECONDS', 'GHE_TIMEOUT_SECONDS', 'MAX_FILE_MB', 'MAX_INFLIGHT_MB']) {
    assert.ok(loadConfig({ ...base, [k]: '0' }).errors.length > 0, k);
  }
  assert.deepEqual(loadConfig({ ...base, REF_CACHE_SECONDS: '0' }).errors, []);
  // 운영(localhost 아님)에서는 SESSION_SECRET 필수, PUBLIC_URL 에 경로 금지, OAuth 는 PUBLIC_URL 필수
  const prod = { GHE_URL: 'https://g.corp', GHE_TOKEN: 't', PUBLIC_URL: 'https://hv.corp' };
  assert.ok(loadConfig(prod).errors.some((e) => /SESSION_SECRET/.test(e)));
  assert.deepEqual(loadConfig({ ...prod, GHE_TOKEN: 't', PUBLIC_URL: 'http://localhost:8080' }).errors, []);
  assert.ok(loadConfig({ ...base, PUBLIC_URL: 'https://tools.corp/htmlview' }).errors.some((e) => /경로/.test(e)));
  assert.deepEqual(loadConfig({ ...base, PUBLIC_URL: 'https://hv.corp/' }).errors, []);
  assert.ok(loadConfig({ GHE_URL: 'https://g.corp', OAUTH_CLIENT_ID: 'a', OAUTH_CLIENT_SECRET: 'b', SESSION_SECRET: 'x'.repeat(32) }).errors.some((e) => /PUBLIC_URL/.test(e)));
  assert.ok(loadConfig({ ...base, PORT: '99999' }).errors.length > 0);
  // 공용 토큰 모드에서도 PUBLIC_URL 은 필수 (안내 화면·북마클릿 주소)
  assert.ok(loadConfig({ GHE_URL: 'https://g.corp', GHE_TOKEN: 't', SESSION_SECRET: 'x'.repeat(32) }).errors.some((e) => /PUBLIC_URL/.test(e)));
});

test('resolveSymlink: 저장소 밖으로 나가면 null', async () => {
  const { resolveSymlink } = await import('../src/app.js');
  assert.deepEqual(resolveSymlink(['docs', 'latest'], '2.3'), ['docs', '2.3']);
  assert.deepEqual(resolveSymlink(['docs', 'latest'], '../v2/./x'), ['v2', 'x']);
  assert.deepEqual(resolveSymlink(['latest'], '.'), []);
  assert.equal(resolveSymlink(['docs', 'latest'], '../../etc'), null);
  assert.equal(resolveSymlink(['docs', 'latest'], '/etc/passwd'), null);
  assert.equal(resolveSymlink(['docs', 'latest'], ''), null);
});
