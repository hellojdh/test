// 로컬 체험용: 가짜 GHE(:3001) + 이 서비스(:3000) 를 함께 띄운다.
//   node scripts/demo.js
// 브라우저에서 http://127.0.0.1:3000 을 열면 alice 로 자동 로그인된다.
import http from 'node:http';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createMockGhe } from '../test/mock-ghe.js';

const APP_PORT = Number(process.env.PORT || 3000);
const GHE_PORT = Number(process.env.GHE_PORT || 3001);
const SHA = 'd'.repeat(40);
const SECRET_SHA = 'e'.repeat(40);

const PNG_RED = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
  'base64',
);

const report = {
  'index.html': `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><title>주간 리포트</title>
<link rel="stylesheet" href="assets/report.css"></head>
<body>
<h1>주간 리포트 <small>(데모)</small></h1>
<p>같은 폴더의 CSS, JS, JSON, 이미지를 상대 경로로 불러옵니다.</p>
<canvas id="chart" width="640" height="240"></canvas>
<p><img src="assets/logo.png" width="24" height="24" alt="logo"> 이미지 로딩 확인</p>
<ul><li><a href="detail/page2.html">상세 페이지로 (상대 링크)</a></li><li><a href="probe.html">샌드박스 점검 페이지</a></li><li><a href="#bottom">페이지 안 앵커</a></li></ul>
<script src="assets/chart.js"></script>
<p id="bottom">끝.</p>
</body></html>`,
  'assets/report.css': 'body{font:15px/1.6 system-ui,"Malgun Gothic",sans-serif;max-width:760px;margin:40px auto;padding:0 16px} h1{color:#0969da} canvas{border:1px solid #ddd;max-width:100%}',
  'assets/chart.js': `fetch('assets/data.json').then(r => r.json()).then(d => {
  const c = document.getElementById('chart').getContext('2d');
  const w = 640 / d.values.length;
  d.values.forEach((v, i) => { c.fillStyle = '#0969da'; c.fillRect(i * w + 8, 230 - v * 2, w - 16, v * 2); c.fillStyle = '#333'; c.fillText(d.labels[i], i * w + 8, 20); });
}).catch(e => document.body.insertAdjacentHTML('beforeend', '<p style="color:red">chart error: ' + e + '</p>'));`,
  'assets/data.json': JSON.stringify({ labels: ['월', '화', '수', '목', '금'], values: [30, 55, 80, 45, 95] }),
  'assets/logo.png': PNG_RED,
  'detail/page2.html': '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="../assets/report.css"><h1>상세 페이지</h1><p><a href="../index.html">← 돌아가기</a></p>',
  'probe.css': '#h{color:rgb(255, 99, 71)}',
  'probe-module.js': 'export const value = "ok";',
  'probe-data.json': '{"ok":true}',
  'probe-frame.html': '<!doctype html><p>iframe ok</p>',
  'probe.html': `<!doctype html>
<html><head><meta charset="utf-8"><title>Sandbox probe</title>
<link rel="stylesheet" href="probe.css">
<style>body{font:14px system-ui;padding:16px} table{border-collapse:collapse} td,th{padding:4px 8px;border-bottom:1px solid #ddd;text-align:left;vertical-align:top} .PASS{color:green;font-weight:bold} .FAIL{color:#c00;font-weight:bold} .INFO{color:#777}</style>
</head><body>
<h1 id="h">Sandbox probe</h1>
<table id="t"><tr><th>check</th><th>expected</th><th>actual</th><th>result</th></tr></table>
<p><button id="pop">팝업으로 다른 repo 열고 읽기 시도</button></p>
<iframe id="f" src="probe-frame.html" width="300" height="60"></iframe>
<pre id="json"></pre>
<script type="module">
import { value } from './probe-module.js';
const AUTO = /auto/.test(location.search);
const results = [];
function row(name, expected, actual, pass) {
  const verdict = pass === null ? 'INFO' : pass ? 'PASS' : 'FAIL';
  results.push({ name, expected, actual, verdict });
  const tr = document.createElement('tr');
  for (const v of [name, expected, actual, verdict]) { const td = document.createElement('td'); td.textContent = v; tr.appendChild(td); }
  tr.lastChild.className = verdict;
  document.getElementById('t').appendChild(tr);
  document.getElementById('json').textContent = JSON.stringify(results);
}
window.__probe = results;

row('self.origin', 'null', String(self.origin), self.origin === 'null');
try { localStorage.getItem('x'); row('localStorage', 'throws', 'accessible', false); } catch (e) { row('localStorage', 'throws', 'throws ' + e.name, true); }
try { const c = document.cookie; row('document.cookie', 'throws or empty', JSON.stringify(c), c === ''); } catch (e) { row('document.cookie', 'throws or empty', 'throws ' + e.name, true); }
row('relative CSS applied', 'rgb(255, 99, 71)', getComputedStyle(document.getElementById('h')).color, getComputedStyle(document.getElementById('h')).color === 'rgb(255, 99, 71)');
row('relative ES module import', 'ok', value, value === 'ok');
try { const r = await fetch('probe-data.json'); const t = await r.text(); row('fetch() relative JSON', '{"ok":true}', t, t === '{"ok":true}'); } catch (e) { row('fetch() relative JSON', '{"ok":true}', 'error ' + e, false); }
try {
  const r = await fetch('/demo/secret/blob/main/secret.json', { credentials: 'include' });
  const t = await r.text();
  row('fetch() other private repo w/ credentials', 'blocked', 'status ' + r.status + ' ' + t.slice(0, 80), !t.includes('secret'));
} catch (e) { row('fetch() other private repo w/ credentials', 'blocked', 'blocked (' + e.name + ')', true); }
try {
  const r = await fetch('/_/healthz');
  row('fetch() service page (no CORS)', 'blocked', 'readable: ' + (await r.text()), false);
} catch (e) { row('fetch() service page (no CORS)', 'blocked', 'blocked (' + e.name + ')', true); }
await new Promise((res) => {
  const i = new Image();
  i.onload = () => { row('<img> other-repo canonical URL', 'error (Lax cookie not sent)', 'loaded', false); res(); };
  i.onerror = () => { row('<img> other-repo canonical URL', 'error (Lax cookie not sent)', 'error', true); res(); };
  i.src = '/demo/secret/blob/main/pixel.png';
});
await new Promise((res) => {
  const i = new Image();
  i.onload = () => { row('<img> relative', 'loaded', 'loaded', true); res(); };
  i.onerror = () => { row('<img> relative', 'loaded', 'error', false); res(); };
  i.src = 'assets/logo.png';
});
try { history.pushState(null, '', '#probe'); row('history.pushState(#hash)', 'ok', 'ok', null); } catch (e) { row('history.pushState(#hash)', 'ok', 'throws ' + e.name, null); }
try { history.replaceState(null, '', location.pathname + '?q=1'); row('history.replaceState(?query)', 'ok', 'ok', null); } catch (e) { row('history.replaceState(?query)', 'ok', 'throws ' + e.name, null); }
try { indexedDB.open('x'); row('indexedDB.open', 'throws', 'no throw (may fail async)', null); } catch (e) { row('indexedDB.open', 'throws', 'throws ' + e.name, true); }
row('document.referrer', '""', JSON.stringify(document.referrer), null);
document.getElementById('f').addEventListener('load', () => row('relative <iframe> load event', 'fires', 'fired', true));
function popupTest() {
  const w = window.open('/demo/secret/blob/main/index.html');
  const app = window.open('/');
  if (!w || !app) return row('window.open', 'opened', 'popup blocked', null);
  setTimeout(() => {
    try { row('read popup document (other repo)', 'SecurityError', w.document.body.innerText.slice(0, 60), false); }
    catch (e) { row('read popup document (other repo)', 'SecurityError', e.name, e.name === 'SecurityError'); }
    try { row('read popup location (other repo)', 'SecurityError', String(w.location.href), false); }
    catch (e) { row('read popup location (other repo)', 'SecurityError', e.name, e.name === 'SecurityError'); }
    try { row('read popup document (service page)', 'SecurityError', app.document.body.innerText.slice(0, 60), false); }
    catch (e) { row('read popup document (service page)', 'SecurityError', e.name, e.name === 'SecurityError'); }
    w.close();
    app.close();
    row('done', '', '', null);
  }, 2500);
}
document.getElementById('pop').addEventListener('click', popupTest);
if (AUTO) popupTest(); else row('done', '', '', null);
</script>
</body></html>`,
};

const mock = createMockGhe({
  repos: {
    'demo/reports': {
      defaultBranch: 'main',
      readers: new Set([1, 2]),
      refs: { main: SHA },
      trees: { [SHA]: Object.fromEntries(Object.entries(report).map(([k, v]) => [k, Buffer.isBuffer(v) ? v : Buffer.from(v)])) },
    },
    'demo/secret': {
      defaultBranch: 'main',
      readers: new Set([1]),
      refs: { main: SECRET_SHA },
      trees: { [SECRET_SHA]: { 'index.html': Buffer.from('<p>TOP SECRET of demo/secret</p>'), 'secret.json': Buffer.from('{"secret":"s3cr3t"}'), 'pixel.png': PNG_RED } },
    },
  },
});
mock.state.currentUserToken = process.env.DEMO_USER === 'bob' ? 'tok-bob' : 'tok-alice';
const gheOrigin = await mock.listen(GHE_PORT);

const { cfg, errors, warnings } = loadConfig({
  GHE_URL: gheOrigin,
  GHE_API_URL: `${gheOrigin}/api/v3`,
  PUBLIC_URL: `http://127.0.0.1:${APP_PORT}`,
  OAUTH_CLIENT_ID: 'cid',
  OAUTH_CLIENT_SECRET: 'csecret',
  SESSION_SECRET: 'demo-only-secret-'.padEnd(48, 'z'),
  PORT: String(APP_PORT),
});
if (errors.length) throw new Error(errors.join('\n'));
for (const w of warnings) console.warn(w);

http.createServer(createApp(cfg)).listen(APP_PORT, '127.0.0.1', () => {
  console.log(`데모 GHE (가짜): ${gheOrigin}`);
  console.log(`뷰어:           ${cfg.publicUrl}`);
  console.log(`예시:           ${cfg.publicUrl}/demo/reports/blob/main/index.html`);
  console.log(`샌드박스 점검:  ${cfg.publicUrl}/demo/reports/blob/main/probe.html`);
});
