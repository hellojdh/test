// 테스트와 로컬 체험용 가짜 GitHub Enterprise. OAuth 와 REST API 중 이 서비스가 쓰는 부분만 흉내 낸다.
import http from 'node:http';

const SHA_MAIN = 'a'.repeat(40);
const SHA_FEATURE = 'b'.repeat(40);
const SHA_SECRET = 'c'.repeat(40);

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

// EUC-KR 로 저장된 "안녕" (C5 C8 B3 E7)
const EUCKR_HTML = Buffer.concat([
  Buffer.from('<html><head><meta charset="euc-kr"><title>t</title></head><body>'),
  Buffer.from([0xc5, 0xc8, 0xb3, 0xe7]),
  Buffer.from('</body></html>'),
]);

function siteTree() {
  return {
    'index.html': Buffer.from('<!doctype html><html><head><link rel="stylesheet" href="docs/style.css"></head><body><h1>홈</h1></body></html>'),
    'docs/index.html': Buffer.from('<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><h1>문서</h1><img src="../img/a.png"></body></html>'),
    'docs/style.css': Buffer.from('h1 { color: tomato; }'),
    'docs/data.json': Buffer.from('{"ok":true}'),
    'docs/app.js': Buffer.from('document.title = "loaded";'),
    'docs/한글 파일.html': Buffer.from('<p>한글</p>'),
    'img/a.png': PNG_1PX,
    'reports/r1.html': Buffer.from('<p>r1</p>'),
    'reports/r2.html': Buffer.from('<p>r2</p>'),
    'euckr.html': EUCKR_HTML,
    'big.html': Buffer.alloc(1024 * 1024 + 10, 0x61), // 1MB 초과 → raw 로 받아야 함
    'big2.html': Buffer.alloc(1024 * 1024 + 20, 0x62),
    'lfs.bin': lfsPointer('abc', 123), // 미디어 호스트에 실제 내용이 없음
    'lfs.png': lfsPointer('def', PNG_1PX.length), // 미디어 호스트에서 실제 PNG 를 준다
    'lfs2.png': lfsPointer('ghi', PNG_1PX.length), // 일시 장애 테스트용
    'lfs-big.mp4': lfsPointer('jkl', 2 * 1024 * 1024), // 포인터는 작지만 실제 내용은 2MB
    [`docs/${'한글'.normalize('NFD')}.html`]: Buffer.from('<p>nfd</p>'), // macOS 에서 커밋된 자모 분리 이름
    'legacy.txt': Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]), // 표시 없는 EUC-KR "한글"
    'video.mp4': Buffer.from('0123456789'),
    'doc.pdf': Buffer.from('%PDF-1.4\n%%EOF\n'),
    'versions/2.3/index.html': Buffer.from('<p>v2.3 docs</p>'),
    'versions/latest': { symlink: '2.3' }, // 폴더를 가리키는 심볼릭 링크
    'versions/escape': { symlink: '../../../etc' }, // 저장소 밖
  };
}

function lfsPointer(oid, size) {
  return Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${size}\n`);
}

// LFS 실제 내용 (repo@sha:path → bytes)
const LFS_OBJECTS = {
  [`org/site@${'a'.repeat(40)}:lfs.png`]: PNG_1PX,
  [`org/site@${'a'.repeat(40)}:lfs2.png`]: PNG_1PX,
  [`org/site@${'a'.repeat(40)}:lfs-big.mp4`]: Buffer.alloc(2 * 1024 * 1024, 1),
};

export function createMockGhe({ users, repos } = {}) {
  const state = {
    users: users || {
      'tok-alice': { id: 1, login: 'alice' },
      'tok-bob': { id: 2, login: 'bob' },
      'tok-svc': { id: 99, login: 'svc-bot' },
    },
    // 다음 /login/oauth/authorize 에서 로그인된 것으로 볼 사용자 토큰
    currentUserToken: 'tok-alice',
    repos: repos || {
      'org/site': {
        defaultBranch: 'main',
        readers: new Set([1, 2, 99]),
        refs: { main: SHA_MAIN, 'feature/x': SHA_FEATURE, 'v1.0': SHA_MAIN },
        trees: {
          [SHA_MAIN]: siteTree(),
          [SHA_FEATURE]: { 'index.html': Buffer.from('<p>feature</p>'), 'docs/a.html': Buffer.from('<p>feature docs</p>') },
        },
      },
      'org/secret': {
        defaultBranch: 'main',
        readers: new Set([1]), // alice 만
        refs: { main: SHA_SECRET },
        trees: { [SHA_SECRET]: { 'index.html': Buffer.from('<p>TOP SECRET</p>'), 'secret.json': Buffer.from('{"secret":42}') } },
      },
    },
    requests: [],
    codes: new Map(),
    revoked: [],
    // true 면 2022년 이전 GHES 처럼 1MB 넘는 파일의 JSON 요청에 403 too_large 를 준다
    oldGhesTooLarge: false,
    // 남은 횟수만큼 API 요청에 429 (Retry-After: 30)
    rateLimitNext: 0,
    // 남은 횟수만큼 LFS 미디어 요청에 503
    mediaFailNext: 0,
    // API 응답 지연(ms)
    delayMs: 0,
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://mock');
    // raw: 정규화되기 전의 요청 경로 (dot-segment 가 새어 나가는지 확인용)
    state.requests.push({ method: req.method, raw: req.url, path: url.pathname, search: url.search, accept: req.headers.accept, auth: req.headers.authorization });
    if (state.delayMs > 0 && url.pathname.startsWith('/api/v3/')) await new Promise((r) => setTimeout(r, state.delayMs));
    if (state.rateLimitNext > 0 && url.pathname.startsWith('/api/v3/')) {
      state.rateLimitNext--;
      res.writeHead(429, { 'Retry-After': '30', 'Content-Type': 'text/html' });
      return res.end('<html>Too Many Requests</html>');
    }
    try {
      await handle(req, res, url);
    } catch (err) {
      res.writeHead(500);
      res.end(String(err));
    }
  });

  function json(res, status, body, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
    res.end(JSON.stringify(body));
  }

  function userOf(req) {
    const m = /^(?:token|bearer)\s+(\S+)$/i.exec(req.headers.authorization || '');
    return m ? state.users[m[1]] || null : null;
  }

  async function readBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return Buffer.concat(chunks).toString('utf8');
  }

  async function handle(req, res, url) {
    const p = url.pathname;

    if (p === '/login/oauth/authorize') {
      const code = `code-${Math.random().toString(36).slice(2)}`;
      state.codes.set(code, state.currentUserToken);
      const back = new URL(url.searchParams.get('redirect_uri'));
      back.searchParams.set('code', code);
      back.searchParams.set('state', url.searchParams.get('state'));
      res.writeHead(302, { Location: back.href });
      return res.end();
    }

    if (p === '/login/oauth/access_token' && req.method === 'POST') {
      const body = new URLSearchParams(await readBody(req));
      const token = state.codes.get(body.get('code'));
      state.codes.delete(body.get('code'));
      if (!token || body.get('client_id') !== 'cid' || body.get('client_secret') !== 'csecret') {
        return json(res, 200, { error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' });
      }
      return json(res, 200, { access_token: token, token_type: 'bearer', scope: 'repo' });
    }

    // LFS 미디어 호스트 흉내: /media/{owner}/{repo}/{sha}/{path}
    if (p.startsWith('/media/')) {
      if (state.mediaFailNext > 0) {
        state.mediaFailNext--;
        res.writeHead(503);
        return res.end('media temporarily unavailable');
      }
      const [o, r, sha, ...rest] = p.slice('/media/'.length).split('/').map(decodeURIComponent);
      const user = userOf(req);
      const repo = state.repos[`${o}/${r}`.toLowerCase()];
      const bytes = LFS_OBJECTS[`${o}/${r}`.toLowerCase() + `@${sha}:${rest.join('/')}`];
      if (!user || !repo || !repo.readers.has(user.id) || !bytes) {
        res.writeHead(404);
        return res.end('not found');
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length });
      return res.end(bytes);
    }

    if (!p.startsWith('/api/v3/')) {
      res.writeHead(404);
      return res.end('not found');
    }
    const segs = p.slice('/api/v3/'.length).split('/').map(decodeURIComponent);

    // 토큰 폐기: DELETE /applications/{client_id}/token (Basic client_id:client_secret)
    if (segs[0] === 'applications' && segs[2] === 'token' && req.method === 'DELETE') {
      const basic = Buffer.from(`${segs[1]}:csecret`).toString('base64');
      if (req.headers.authorization !== `Basic ${basic}`) return json(res, 404, { message: 'Not Found' });
      const { access_token: t } = JSON.parse(await readBody(req) || '{}');
      if (!state.users[t]) return json(res, 404, { message: 'Not Found' });
      state.revoked.push(t);
      delete state.users[t];
      res.writeHead(204);
      return res.end();
    }

    const user = userOf(req);
    if (req.headers.authorization && !user) return json(res, 401, { message: 'Bad credentials' });

    if (segs[0] === 'user' && segs.length === 1) {
      if (!user) return json(res, 401, { message: 'Requires authentication' });
      return json(res, 200, { id: user.id, login: user.login });
    }

    if (segs[0] !== 'repos' || segs.length < 3) return json(res, 404, { message: 'Not Found' });
    // dot-segment 가 들어오면 실제 GitHub 처럼 정규화되어 다른 엔드포인트로 갈 수 있다. 테스트에서 감지할 수 있게 표시.
    if (segs.includes('..') || segs.includes('.')) return json(res, 400, { message: 'DOT SEGMENT REACHED UPSTREAM' });
    const key = `${segs[1]}/${segs[2]}`.toLowerCase();
    const repo = state.repos[key];
    if (!repo || !user || !repo.readers.has(user.id)) return json(res, 404, { message: 'Not Found' });

    if (segs.length === 3) {
      return json(res, 200, { full_name: key, default_branch: repo.defaultBranch, private: true });
    }

    if (segs[3] === 'git' && segs[4] === 'matching-refs') {
      const kind = segs[5];
      const prefix = segs.slice(6).join('/');
      const names = kind === 'heads' ? Object.keys(repo.refs).filter((n) => !n.startsWith('v') && n.startsWith(prefix)) : Object.keys(repo.refs).filter((n) => n.startsWith('v') && n.startsWith(prefix));
      return json(res, 200, names.map((n) => ({ ref: `refs/${kind}/${n}`, object: { sha: repo.refs[n], type: 'commit' } })));
    }

    if (segs[3] === 'commits') {
      const ref = segs.slice(4).join('/');
      // 실제 GitHub 처럼 짧은(4자 이상) SHA 도 받아 준다
      const abbrev = /^[0-9a-f]{4,40}$/.test(ref) ? Object.keys(repo.trees).filter((s) => s.startsWith(ref)) : [];
      const sha = repo.refs[ref] || (abbrev.length === 1 ? abbrev[0] : null);
      if (!sha) return json(res, 422, { message: `No commit found for SHA: ${ref}` });
      if ((req.headers.accept || '').includes('application/vnd.github.sha')) {
        res.writeHead(200, { 'Content-Type': 'application/vnd.github.sha; charset=utf-8' });
        return res.end(sha);
      }
      return json(res, 200, { sha });
    }

    if (segs[3] === 'contents') {
      const ref = url.searchParams.get('ref');
      const tree = repo.trees[ref];
      if (!tree) return json(res, 404, { message: 'No commit found for the ref' });
      const path = segs.slice(4).filter(Boolean).join('/');
      if (path in tree) {
        const bytes = tree[path];
        const name = path.split('/').pop();
        // 파일이 아닌 곳(폴더)을 가리키는 심볼릭 링크: { symlink: '대상' }
        if (!Buffer.isBuffer(bytes)) return json(res, 200, { type: 'symlink', name, path, target: bytes.symlink, size: bytes.symlink.length });
        if ((req.headers.accept || '').includes('raw')) {
          res.writeHead(200, { 'Content-Type': 'application/vnd.github.raw', 'Content-Length': bytes.length });
          return res.end(bytes);
        }
        const big = bytes.length > 1024 * 1024;
        if (big && state.oldGhesTooLarge) {
          return json(res, 403, { message: 'This API returns blobs up to 1 MB in size. The requested blob is too large to fetch via the API, but you can use the Git Data API to request blobs up to 100 MB in size.', errors: [{ resource: 'Blob', field: 'data', code: 'too_large' }] });
        }
        return json(res, 200, {
          type: 'file',
          name,
          path,
          size: bytes.length,
          encoding: big ? 'none' : 'base64',
          content: big ? '' : bytes.toString('base64'),
          download_url: `http://${req.headers.host}/media/${segs[1]}/${segs[2]}/${ref}/${segs.slice(4).map(encodeURIComponent).join('/')}`,
        });
      }
      // 디렉터리 목록
      const prefix = path ? `${path}/` : '';
      const entries = new Map();
      for (const f of Object.keys(tree)) {
        if (!f.startsWith(prefix)) continue;
        const rest = f.slice(prefix.length);
        const [head, ...more] = rest.split('/');
        const type = more.length ? 'dir' : Buffer.isBuffer(tree[f]) ? 'file' : 'symlink';
        if (!entries.has(head)) entries.set(head, { name: head, path: prefix + head, type, size: more.length ? 0 : tree[f].length || 0 });
      }
      if (entries.size === 0) return json(res, 404, { message: 'Not Found' });
      return json(res, 200, [...entries.values()]);
    }

    return json(res, 404, { message: 'Not Found' });
  }

  return {
    state,
    server,
    SHA_MAIN,
    SHA_FEATURE,
    SHA_SECRET,
    listen(port = 0) {
      return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
    },
    close() {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
