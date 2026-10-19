// 서비스 자체 화면. 스크립트 없이 HTML/CSS 만 쓴다 (CSP 로 스크립트를 전부 막는다).

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

const STYLE = `
:root { --bg:#f6f8fa; --fg:#1f2328; --muted:#59636e; --card:#fff; --line:#d1d9e0; --accent:#0969da; --err:#d1242f; --code:#eff2f5; }
@media (prefers-color-scheme: dark) { :root { --bg:#0d1117; --fg:#e6edf3; --muted:#9198a1; --card:#151b23; --line:#3d444d; --accent:#4493f8; --err:#f85149; --code:#212830; } }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans KR","Apple SD Gothic Neo","Malgun Gothic",sans-serif; }
main { max-width: 760px; margin: 0 auto; padding: 40px 16px 64px; }
header { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-bottom: 24px; }
h1 { font-size: 22px; margin: 0; }
h2 { font-size: 16px; margin: 28px 0 8px; }
p { margin: 8px 0; }
a { color: var(--accent); }
.muted { color: var(--muted); font-size: 13px; }
.card { background:var(--card); border:1px solid var(--line); border-radius:8px; padding:20px; }
form.open { display:flex; gap:8px; flex-wrap:wrap; }
input[type=url], input[type=text] { flex:1 1 320px; min-width:0; padding:10px 12px; font-size:15px; border:1px solid var(--line); border-radius:6px; background:var(--bg); color:var(--fg); }
button { padding:10px 16px; font-size:15px; border:1px solid var(--line); border-radius:6px; background:var(--accent); color:#fff; cursor:pointer; }
button.link { background:none; color:var(--muted); border:none; padding:0; font-size:13px; text-decoration:underline; }
code { background:var(--code); padding:1px 5px; border-radius:4px; font-size:13px; word-break:break-all; }
ol { padding-left: 20px; } li { margin: 6px 0; }
.error { border-color: var(--err); }
.error h1 { color: var(--err); }
.bm { display:inline-block; padding:4px 10px; border:1px dashed var(--line); border-radius:6px; text-decoration:none; }
table { width:100%; border-collapse: collapse; }
td { padding:6px 8px; border-top:1px solid var(--line); }
td.size { text-align:right; color:var(--muted); font-size:13px; white-space:nowrap; }
.crumbs { word-break: break-all; }
`;

function layout(title, body) {
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>${STYLE}</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

function userBar(user) {
  if (!user) return '';
  return `<form method="post" action="/_/logout" class="muted">${esc(user.login)} 로 로그인됨 · <button class="link" type="submit">로그아웃</button></form>`;
}

export function landingPage({ cfg, user, error = '', value = '' }) {
  const example = `${cfg.gheUrl}/org/repo/blob/main/docs/index.html`;
  const swapped = `${cfg.publicUrl}/org/repo/blob/main/docs/index.html`;
  const bookmarklet = `javascript:location.href=${JSON.stringify(cfg.publicUrl + '/?url=')}+encodeURIComponent(location.href)`;
  return layout(
    'GHE HTML Viewer',
    `
<header><h1>GHE HTML Viewer</h1>${userBar(user)}</header>
<div class="card${error ? ' error' : ''}">
  <form class="open" method="get" action="/">
    <input type="text" inputmode="url" name="url" required autofocus placeholder="${esc(example)}" value="${esc(value)}" aria-label="GHE 파일 주소">
    <button type="submit">열기</button>
  </form>
  ${error ? `<p style="color:var(--err)">${esc(error)}</p>` : ''}
  <p class="muted">GitHub Enterprise 에 올린 HTML 파일 주소를 붙여넣으면 텍스트가 아니라 웹페이지로 보여줍니다. 같은 폴더의 CSS·JS·이미지도 함께 불러옵니다.</p>
</div>

<h2>더 빠르게 여는 방법</h2>
<ol>
  <li><b>주소의 호스트만 바꾸기</b><br>
    <code>${esc(example)}</code><br>→ <code>${esc(swapped)}</code></li>
  <li><b>go 링크</b><br>
    <code>${esc(cfg.goLink)}/org/repo/blob/main/docs/index.html</code> 처럼 GHE 주소의 <code>${esc(cfg.gheHost)}</code> 뒤 경로를 그대로 붙이면 됩니다.
    <span class="muted">(go 링크 대상이 <code>${esc(cfg.publicUrl)}</code> 이고 뒤 경로를 이어 붙이도록 등록되어 있어야 합니다)</span></li>
  <li><b>북마클릿</b> — 아래 버튼을 북마크바로 끌어다 놓고, GHE 에서 HTML 파일을 보고 있을 때 누르세요.<br>
    <a class="bm" href="${esc(bookmarklet)}">HTML로 보기</a></li>
</ol>

<h2>알아두기</h2>
<ul class="muted">
  <li>폴더 주소(<code>/tree/</code>)를 열면 <code>index.html</code> 을 보여주고, 없으면 파일 목록을 보여줍니다.</li>
  <li>열린 페이지는 그때의 커밋에 고정됩니다. 새로 고침·페이지 안 링크·뒤로 가기는 같은 커밋을 보여주고, 최신 내용은 GHE 주소나 go 링크로 <b>다시 열면</b> 나옵니다 (푸시 후 최대 20초).</li>
  <li>페이지 안의 파일 참조는 상대 경로(<code>./style.css</code>, <code>img/a.png</code>)여야 합니다. <code>/</code> 로 시작하는 절대 경로는 동작하지 않습니다.</li>
  <li>보안을 위해 페이지는 샌드박스에서 실행됩니다. 스크립트·차트는 동작하지만 <code>localStorage</code>, 쿠키는 쓸 수 없습니다.</li>
  <li>링크를 공유할 때는 브라우저 주소창의 <code>/_c/…</code> 주소 말고 GHE 주소나 위 형태의 주소를 공유하세요. <code>/_c/…</code> 주소는 몇 시간 동안 그 커밋의 저장소 전체를 읽을 수 있는 열쇠입니다.</li>
</ul>
`,
  );
}

export function errorPage({ status, title, message, actions = [] }) {
  const links = actions
    .map((a) => `<a href="${esc(a.href)}"${a.newWindow ? ' target="_blank" rel="noopener"' : ''}>${esc(a.label)}</a>`)
    .join(' · ');
  return layout(
    `${status} ${title}`,
    `
<div class="card error">
  <h1>${esc(title)}</h1>
  <p>${esc(message)}</p>
  ${links ? `<p>${links}</p>` : ''}
  <p class="muted">HTTP ${status}</p>
</div>`,
  );
}

// 폴더에 index.html 이 없을 때 보여주는 목록. 상대 경로 링크라서 /_c/<토큰>/ 아래에서 그대로 동작한다.
export function directoryPage({ owner, repo, ref, pathSegments, entries, gheUrl, shareUrl, latestHref = '' }) {
  const sorted = [...entries].sort((a, b) => {
    const ad = a.type === 'dir' ? 0 : 1;
    const bd = b.type === 'dir' ? 0 : 1;
    return ad - bd || a.name.localeCompare(b.name);
  });
  const rows = sorted
    .map((e) => {
      const isDir = e.type === 'dir';
      const href = encodeURIComponent(e.name) + (isDir ? '/' : '');
      const label = e.name + (isDir ? '/' : '');
      const size = isDir ? '' : formatSize(e.size);
      return `<tr><td><a href="${esc(href)}">${esc(label)}</a></td><td class="size">${size}</td></tr>`;
    })
    .join('');
  const up = pathSegments.length > 0 ? `<tr><td><a href="../">../</a></td><td></td></tr>` : '';
  const where = [owner + '/' + repo, ...pathSegments].join(' / ');
  return layout(
    `${where} @ ${ref}`,
    `
<header><h1 class="crumbs">${esc(where)}</h1></header>
<p class="muted">브랜치@커밋 <code>${esc(ref)}</code>${latestHref ? ` · <a href="${esc(latestHref)}">최신 커밋으로 다시 열기</a>` : ''} · <a href="${esc(gheUrl)}" target="_blank" rel="noopener">GHE 에서 보기</a> · 공유용 주소 <code>${esc(shareUrl)}</code></p>
${entries.length >= 1000 ? '<p class="muted">GHE API 제한으로 목록이 1,000개까지만 보입니다.</p>' : ''}
<div class="card"><table>${up}${rows || '<tr><td class="muted">빈 폴더입니다.</td></tr>'}</table></div>`,
  );
}

function formatSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}
